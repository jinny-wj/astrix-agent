import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {parseFigmaFilePath} from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const projectId='12',fileKey='HeatmapFixture123',sessionId='heatmap-bridge',pageId='1:1';
const bounds={x:-400,y:80,width:800,height:400};
const first={id:'3:2',name:'页头',operation:'create',actions:['create'],x:-400,y:80,width:120,height:60};
const mixed={id:'3:4',name:'标题 <img>',operation:'edit',actions:['create','edit'],x:-200,y:280,width:240,height:40};
const line={id:'3:6',name:'分隔线',operation:'write',actions:['write'],x:80,y:270,width:0,height:40};
const payload=(overrides={})=>({projectId,fileKey,pageId,pageName:'实验页面',scope:'page',source:'bridge',bounds,
  anchors:[{id:'3:1',name:'画板',...bounds}],nodes:[first,mixed,line],truncated:false,...overrides});
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import \{parseFigmaFilePath\} from .*;\n/m,'');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(){
  const elements=new Map(),reads=[],commands=[];
  function createElement(tag){
    const attributes=new Map();
    return {tag,textContent:'',value:'',style:{},dataset:{},children:[],clientWidth:620,clientHeight:316,
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      setAttribute(name,value){attributes.set(name,value);},getAttribute(name){return attributes.get(name);},
      showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}};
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
      const route=new URL(url,location);
      assert.equal(route.searchParams.get('projectId'),projectId);
      if(route.pathname==='/__local/figma/authorship/heatmap'){
        assert.equal(options.method,'POST');
        return new Promise(resolve=>reads.push({body:JSON.parse(options.body),signal:options.signal,
          reply:value=>resolve(Response.json(value))}));
      }
      if(route.pathname.endsWith('/commands')){
        commands.push(JSON.parse(options.body));
        return Response.json({commandId:'locate'});
      }
      if(route.pathname.endsWith('/results/locate'))return Response.json({result:{ok:true,fileKey,sessionId,
        data:{content:{selectedNodeId:commands.at(-1).nodeId}}}});
      if(route.pathname.endsWith('/status'))return Response.json({sessions:[]});
      assert.fail(`Unexpected route ${route.pathname}`);
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
state.ready=true;
globalThis.openFile=key=>setTargetURL('https://www.figma.com/design/'+key);
openFile('${fileKey}');
globalThis.select=(pageId,ids=[])=>{
  state.online=true;
  state.sessionId='${sessionId}';
  state.sessions=[{sessionId:state.sessionId,fileKey:state.fileKey,online:true}];
  state.selection={pageId,pageName:'实验页面',revision:(state.selection?.revision||0)+1,nodes:ids.map(id=>({id,name:id,type:'FRAME'}))};
  renderSelection();
};
globalThis.hide=value=>{document.hidden=value;renderHeatmapControls();};
globalThis.useReadOnlyNative=()=>{
  state.online=false;state.native=true;
  state.url='https://www.figma.com/design/${fileKey}?node-id=1-1';
  state.host={available:true,projectId:'${projectId}',mode:'remote-figma-web',url:state.url,fileKey:'${fileKey}',nodeId:'1:1'};
  nativeProbe={fileKey:'${fileKey}',nodeId:'1:1',context:{source:'native-link',projectId:'${projectId}',fileKey:'${fileKey}',
    url:state.url,targetKind:'page',pageId:'1:1',pageName:'只读页面',targetNodeIds:[],nodes:[],readOnly:true}};
  renderSelection();
};`,scope);
  scope.select(pageId,[first.id]);
  return {get,reads,commands,select:scope.select,openFile:scope.openFile,hide:scope.hide,native:scope.useReadOnlyNative,
    open:()=>get('open-figma-heatmap').onclick(),refresh:()=>get('figma-heatmap-refresh').onclick(),
    stage:()=>get('figma-heatmap-viewport').children[0],list:()=>get('figma-heatmap-list').children};
}

test('displays exact Figma geometry with uniform scale and filters by confirmed actions before keyboard location',async()=>{
  const f=fixture(),open=f.open();
  await tick();
  assert.equal(f.reads[0].body.scope,'page');
  assert.equal(f.reads[0].body.target.source,'bridge');
  assert.equal(f.reads[0].body.target.targetKind,'selection');
  assert.deepEqual(f.reads[0].body.target.targetNodeIds,[first.id]);
  f.reads[0].reply(payload({truncated:true}));
  await open;
  assert.equal(f.get('figma-heatmap-result').hidden,false);
  assert.equal(f.stage().style.width,'600px');
  assert.equal(f.stage().style.height,'300px');
  const [anchor,titleMarker, ,lineMarker]=f.stage().children;
  assert.equal(anchor.style.width,'100%');
  assert.equal(titleMarker.style.left,'25%');
  assert.equal(titleMarker.style.top,'50%');
  assert.equal(titleMarker.dataset.action,'edit');
  assert.equal(lineMarker.dataset.lineX,'true');
  assert.match(f.get('figma-heatmap-bounds').textContent,/X -400 · Y 80 · 800 × 400 px/);
  assert.match(f.get('figma-heatmap-feedback').textContent,/3 个图层.*截取/);

  const filter=f.get('figma-heatmap-filter');
  filter.value='create';filter.onchange();
  assert.deepEqual(f.list().map(row=>row.children[0].children[0].textContent),['页头','标题 <img>']);
  assert.ok(f.list().every(row=>row.dataset.action==='create'));
  filter.value='edit';filter.onchange();
  assert.equal(f.list().length,1);
  assert.equal(f.reads.length,1);
  await f.list()[0].children[0].onclick();
  assert.equal(f.get('figma-heatmap-dialog').open,false);
  assert.deepEqual(f.commands,[{projectId,fileKey,sessionId,type:'select-node',nodeId:mixed.id}]);
});

test('scope and target changes abort late data, and a different target waits for an explicit refresh',async()=>{
  const f=fixture(),page=f.open();
  await tick();
  const scope=f.get('figma-heatmap-scope');
  scope.value='selection';
  const selection=scope.onchange();
  await tick();
  assert.equal(f.reads[0].signal.aborted,true);
  assert.equal(f.reads[1].body.scope,'selection');
  assert.deepEqual(f.reads[1].body.target.targetNodeIds,[first.id]);
  f.reads[0].reply(payload());
  await page;
  assert.equal(f.get('figma-heatmap-result').hidden,true);

  f.select(pageId,[mixed.id]);
  assert.equal(f.reads[1].signal.aborted,true);
  f.reads[1].reply(payload({scope:'selection',nodes:[first]}));
  await selection;
  assert.equal(f.reads.length,2);
  assert.equal(f.list().length,0);
  const latest=f.refresh();
  await tick();
  assert.deepEqual(f.reads[2].body.target.targetNodeIds,[mixed.id]);
  f.reads[2].reply(payload({scope:'selection',nodes:[mixed]}));
  await latest;
  assert.equal(f.list().length,1);
  f.openFile('AnotherHeatmap456');
  assert.equal(f.get('figma-heatmap-result').hidden,true);
  assert.equal(f.list().length,0);
  assert.equal(f.get('figma-heatmap-page').textContent,'');
  assert.equal(f.reads.length,3);
});

test('clear and hide remove overlays without a Figma command or a background reload',async()=>{
  const f=fixture(),opening=f.open();
  await tick();
  f.get('figma-heatmap-clear').onclick();
  assert.equal(f.reads[0].signal.aborted,true);
  f.reads[0].reply(payload());
  await opening;
  assert.equal(f.list().length,0);
  assert.match(f.get('figma-heatmap-feedback').textContent,/已清除热区显示/);

  const fresh=f.refresh();
  await tick();
  f.reads[1].reply(payload());
  await fresh;
  assert.equal(f.list().length,3);
  f.hide(true);
  assert.equal(f.stage(),undefined);
  assert.equal(f.list().length,0);
  f.hide(false);
  assert.equal(f.reads.length,2);
  assert.equal(f.get('figma-heatmap-refresh').disabled,false);
  assert.equal(f.commands.length,0);
});

test('read-only verified Figma pages support heatmap reads, with no spots for unknown or mismatched geometry',async()=>{
  const f=fixture();
  f.native();
  const wrong=f.open();
  await tick();
  assert.equal(f.reads[0].body.target.readOnly,true);
  assert.equal(f.get('figma-heatmap-selection-option').disabled,true);
  f.reads[0].reply(payload({source:'native-link',pageId:'5:0'}));
  await wrong;
  assert.equal(f.get('figma-heatmap-result').hidden,true);
  assert.match(f.get('figma-heatmap-feedback').textContent,/无法核对/);

  const empty=f.refresh();
  await tick();
  f.reads[1].reply(payload({source:'native-link',bounds:null,anchors:[],nodes:[]}));
  await empty;
  assert.equal(f.stage(),undefined);
  assert.equal(f.list().length,0);
  assert.match(f.get('figma-heatmap-feedback').textContent,/暂无带可核实坐标的已确认写入/);
});
