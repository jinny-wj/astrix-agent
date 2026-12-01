import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {parseFigmaFilePath} from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const projectId='12',fileKey='Authorship123',sessionId='live-bridge';
const date='2026-12-01T08:00:00.000Z';
const edited={id:'3:2',name:'产品标题',source:'bridge',writtenAt:date,operation:'edit'};
const created={id:'3:4',name:'主画板',source:'native-link',writtenAt:date,operation:'create'};
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import \{parseFigmaFilePath\} from .*;\n/m,'');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(){
  const elements=new Map(),reads=[],commands=[];
  function createElement(tag){
    return {tag,textContent:'',value:'',dataset:{},children:[],
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      setAttribute(){},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}};
  }
  function get(id){
    if(!elements.has(id))elements.set(id,createElement(id));
    return elements.get(id);
  }
  const window={},location=new URL(`http://localhost:4317/figma-workspace.html?projectId=${projectId}`);
  const scope={window,parent:window,location,URL,URLSearchParams,AbortController,AbortSignal,parseFigmaFilePath,
    Option:class {},CustomEvent:class {},addEventListener(){},dispatchEvent(){},
    document:{getElementById:get,createElement,querySelectorAll:()=>[]},
    fetch(url,options){
      const parsed=new URL(url,location);
      assert.equal(parsed.searchParams.get('projectId'),projectId);
      if(parsed.pathname==='/__local/figma/authorship'){
        assert.equal(options.method,undefined);
        return new Promise(resolve=>reads.push({fileKey:parsed.searchParams.get('fileKey'),signal:options.signal,
          reply:value=>resolve(Response.json(value))}));
      }
      if(parsed.pathname.endsWith('/commands')){
        commands.push(JSON.parse(options.body));
        return Response.json({commandId:'locate'});
      }
      if(parsed.pathname.endsWith('/results/locate'))return Response.json({result:{ok:true,fileKey,sessionId,
        data:{content:{selectedNodeId:commands.at(-1).nodeId}}}});
      if(parsed.pathname.endsWith('/status'))return Response.json({sessions:[]});
      assert.fail(`Unexpected route ${parsed.pathname}`);
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
state.ready=true;
globalThis.openFile=key=>setTargetURL('https://www.figma.com/design/'+key);
globalThis.setSelection=ids=>{
  state.online=true;
  state.sessionId='live-bridge';
  state.sessions=[{sessionId:state.sessionId,fileKey:state.fileKey,online:true}];
  state.selection={nodes:ids.map(id=>({id,name:id,type:'FRAME'}))};
  renderSelection();
};`,scope);
  scope.openFile(fileKey);
  scope.setSelection(['3:2']);
  return {get,reads,commands,openFile:scope.openFile,select:scope.setSelection,
    open:()=>get('open-figma-authorship').onclick(),list:()=>get('figma-authorship-list').children};
}

test('shows only confirmed records for the current selection or file and locates the exact Figma node',async()=>{
  const f=fixture();
  const open=f.open();
  await tick();
  assert.equal(f.reads[0].fileKey,fileKey);
  f.reads[0].reply({projectId,fileKey,nodes:[edited,created,{...edited,id:'3:6',source:'unknown'}]});
  await open;
  assert.equal(f.get('figma-authorship-scope').value,'selection');
  assert.deepEqual(f.list().map(row=>row.children[0].children[0].textContent),['产品标题']);
  assert.match(f.list()[0].children[0].children[1].textContent,/编辑 · 写入插件/);

  f.select(['3:6']);
  assert.equal(f.list().length,0);
  assert.match(f.get('figma-authorship-feedback').textContent,/暂无已确认的写入记录/);
  const scope=f.get('figma-authorship-scope');
  scope.value='file';
  scope.onchange();
  assert.deepEqual(f.list().map(row=>row.children[0].children[0].textContent),['产品标题','主画板']);
  assert.match(f.list()[1].children[0].children[1].textContent,/创建 · Figma 官方连接/);
  await f.list()[1].children[1].onclick();
  assert.deepEqual(f.commands,[{projectId,fileKey,sessionId,type:'select-node',nodeId:created.id}]);
  assert.equal(f.get('figma-authorship-dialog').open,false);
});

test('a switched or closed draft aborts the read and cannot display a late response',async()=>{
  const f=fixture(),next='Authorship456';
  const old=f.open();
  await tick();
  f.openFile(next);
  assert.equal(f.reads[0].signal.aborted,true);
  assert.equal(f.get('figma-authorship-dialog').open,false);

  const current=f.open();
  await tick();
  assert.equal(f.reads[1].fileKey,next);
  f.reads[1].reply({projectId,fileKey:next,nodes:[created]});
  await current;
  f.reads[0].reply({projectId,fileKey,nodes:[edited]});
  await old;
  assert.deepEqual(f.list().map(row=>row.children[0].children[0].textContent),['主画板']);
  assert.equal(f.list()[0].children[1].disabled,true);

  const refreshed=f.get('figma-authorship-refresh').onclick();
  await tick();
  f.get('figma-authorship-dialog').close();
  assert.equal(f.reads[2].signal.aborted,true);
  f.reads[2].reply({projectId,fileKey:next,nodes:[created]});
  await refreshed;
  assert.equal(f.list().length,0);
});

test('refuses a response whose file or project does not match the open dialog',async()=>{
  const f=fixture(),open=f.open();
  await tick();
  f.reads[0].reply({projectId:'55',fileKey,nodes:[edited]});
  await open;
  assert.equal(f.list().length,0);
  assert.equal(f.get('figma-authorship-feedback').dataset.error,'true');
  assert.equal(f.get('figma-authorship-refresh').disabled,false);
});
