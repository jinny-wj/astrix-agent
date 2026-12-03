import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');
const fileKey='LocalDraft';
const previous='https://www.figma.com/design/LocalDraft/Test?node-id=0-1&viewport=1,1,1&scaling=contain&content-scaling=fixed&mode=design';
const unanchored='https://www.figma.com/design/LocalDraft/Test?viewport=1%2C1%2C1&scaling=contain&content-scaling=fixed&mode=design';
const target='https://www.figma.com/design/LocalDraft/Test?mode=design&node-id=7-2';
const reference={projectId:'12',fileKey,source:'native-link',nodeId:'7:2'};
function host(url,nodeId,overrides={}){
  return {available:true,mode:'remote-figma-web',projectId:'12',fileKey,visible:true,loading:false,url,nodeId,...overrides};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(){
  const elements=new Map(),messages=[],writes=[],reads=[],timers=new Map();
  let now=0,nextId=0;
  const window={},location=new URL('http://localhost:4317/figma-workspace.html?projectId=12');
  const scope={window,location,URL,URLSearchParams,...figmaFilePath,AbortController,AbortSignal,Option:class{},CustomEvent:class{},
    addEventListener(){},dispatchEvent(){},
    parent:{postMessage(message){messages.push(message);}},
    setTimeout(run,delay){const id=++nextId;timers.set(id,{run,at:now+delay});return id;},
    clearTimeout(id){timers.delete(id);},
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{dataset:{},replaceChildren(){},classList:{toggle(){}},hidden:true});
        return elements.get(id);
      },
      querySelectorAll:()=>[],
    },
    async fetch(url,options){
      const path=new URL(url,location);
      if(path.pathname.endsWith('/bridge/status'))return Response.json({sessions:[]});
      if(path.pathname==='/__local/model')return Response.json({allowFigmaWriteTools:true});
      if(path.pathname==='/api/auth/figma/session')return Response.json({configured:false});
      if(path.pathname.endsWith('/workspace')&&options.method==='PUT'){
        const body=JSON.parse(options.body);
        writes.push(body.url);
        return Response.json(body);
      }
      if(path.pathname.endsWith('/native-agent')){
        const nodeId=path.searchParams.get('nodeId');
        reads.push(nodeId);
        return Response.json({available:true,context:{source:'native-link',projectId:'12',fileKey,url:writes.at(-1),
          pageId:'0:1',targetKind:nodeId==='0:1'?'page':'selection',
          targetNodeIds:nodeId==='0:1'?[]:[nodeId],
          nodes:nodeId==='0:1'?[]:[{id:nodeId,name:'Result',type:'TEXT'}]}});
      }
      assert.fail('Unexpected request '+url);
    },
    initial:host(previous,'0:1'),
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
    state.ready=state.native=true;
    state.host=initial;
    setTargetURL(initial.url);
    savedURL=canonicalWorkspaceURL(initial.url);
    globalThis.actions={focusReference,updateHostStatus,currentURL:()=>state.url,service:applyDesktopServiceStatus};
  `,scope);
  async function advance(ms){
    const end=now+ms;
    for(;;){
      const next=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next||next[1].at>end)break;
      const [id,task]=next;
      now=task.at;
      timers.delete(id);
      task.run();
      await flush();
    }
    now=end;
  }
  const request=()=>messages.findLast(msg=>msg.type==='host-request')?.payload;
  return {elements,messages,writes,reads,request,advance,...scope.actions};
}

test('native locator withholds a staged target and reports when the ready editor returns to its old page',async()=>{
  const f=fixture();
  await f.focusReference(reference);
  const request=f.request();
  assert.equal(request.url,target,'Only locator navigation removes prior viewport and scaling');
  assert.deepEqual(f.writes,[unanchored],'The prior write anchor is released before dispatch');
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:request.workspaceOpenId,loading:true,visible:false}));
  f.updateHostStatus(host(target,'7:2'));
  await f.advance(450);
  assert.deepEqual(f.reads,[]);
  assert.deepEqual(f.writes,[unanchored]);

  f.updateHostStatus(host(previous,'0:1'));
  await f.advance(750);
  assert.match(f.elements.get('notice').textContent,/Figma 未定位到该图层/);
  assert.equal(f.currentURL(),previous);
  assert.ok(f.writes.slice(1).every(url=>new URL(url).searchParams.get('node-id')==='0-1'));
  assert.ok(f.reads.every(id=>id==='0:1'));
  assert.ok(f.messages.filter(msg=>msg.type==='context').every(msg=>!msg.payload.targetNodeIds.includes('7:2')));
});

test('native locator persists and publishes only the stable exact committed node for the current draft',async()=>{
  const f=fixture();
  await f.focusReference({...reference,projectId:'35'});
  await f.focusReference({...reference,fileKey:'OtherDraft'});
  assert.equal(f.request(),undefined);
  await f.focusReference(reference);
  const request=f.request();
  f.updateHostStatus(host(target,'7:2',{projectId:'35',workspaceOpenId:request.workspaceOpenId}));
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:request.workspaceOpenId,loading:true}));
  await f.advance(16000);
  assert.deepEqual(f.writes,[unanchored]);
  f.updateHostStatus(host(target,'7:2'));
  await f.advance(750);
  assert.deepEqual(f.writes,[unanchored,target]);
  assert.deepEqual(f.reads,['7:2']);
  const published=f.messages.findLast(msg=>msg.type==='context');
  assert.equal(published.payload.source,'native-link');
  assert.equal(published.payload.targetNodeIds.join(),'7:2');
});

test('native locator discards a changed file and a navigation that never confirms its target',async()=>{
  const f=fixture();
  await f.focusReference(reference);
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:f.request().workspaceOpenId,loading:true}));
  f.updateHostStatus(host(target,'7:2'));
  await f.advance(100);
  f.updateHostStatus(host('https://www.figma.com/design/OtherDraft/Other?node-id=7-2','7:2',{fileKey:'OtherDraft'}));
  assert.match(f.elements.get('notice').textContent,/Figma 未定位到该图层/);
  assert.equal(f.currentURL(),previous);
  await f.advance(750);
  assert.deepEqual(f.writes,[unanchored]);
  assert.deepEqual(f.reads,[]);

  await f.focusReference(reference);
  const openId=f.request().workspaceOpenId;
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:openId,loading:true}));
  await f.advance(45000);
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:openId}));
  await f.advance(750);
  assert.match(f.elements.get('notice').textContent,/Figma 未定位到该图层/);
  assert.equal(f.currentURL(),previous);
  assert.deepEqual(f.writes,[unanchored]);
  assert.deepEqual(f.reads,[]);
});

test('backend recovery does not publish a candidate before the editor has finished locating it',async()=>{
  const f=fixture();
  await f.focusReference(reference);
  f.updateHostStatus(host(target,'7:2',{workspaceOpenId:f.request().workspaceOpenId,loading:true}));
  f.updateHostStatus(host(target,'7:2'));
  await f.advance(100);
  f.service({state:'recovering'});
  await f.advance(1000);
  assert.deepEqual(f.writes,[unanchored]);
  assert.deepEqual(f.reads,[]);
  f.service({state:'ready'});
  await f.advance(400);
  assert.deepEqual(f.writes,[unanchored]);
  assert.deepEqual(f.reads,[]);
  f.updateHostStatus(host(previous,'0:1'));
  await f.advance(750);
  assert.match(f.elements.get('notice').textContent,/Figma 未定位到该图层/);
  assert.ok(f.reads.every(id=>id==='0:1'));
});
