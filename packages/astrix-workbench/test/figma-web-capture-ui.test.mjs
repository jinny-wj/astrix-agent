import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {parseFigmaFilePath} from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const projectId='12',fileKey='CaptureFixture123',sessionId='live-capture',pageId='1:1';
const title='Demo <script>window.executed=true</script>';
const literalText='<img src="https://example.com/image" onerror="window.executed=true">';
const capture={url:'https://example.com/final',title,width:1280,height:420,fill:'#eeffee',
  nodes:[{type:'FRAME',name:'Section',x:24,y:16,width:720,height:390,fill:'#ffffff',children:[
    {type:'TEXT',name:'Headline',x:12,y:8,width:520,height:35,text:literalText,fontSize:24,fontWeight:'bold',
      fill:'url(https://example.com/hidden)'},
  ]}],warnings:['网页包含未导入的图片。']};
const rootId='9:1';
const receipt={acknowledged:true,source:'bridge',projectId,fileKey,pageId,rootId,
  nodes:[{id:rootId,name:'网页 · Demo',type:'FRAME'},{id:'9:2',name:'Section',type:'FRAME'},{id:'9:3',name:'Headline',type:'TEXT'}]};
const preview=(details={})=>({...capture,id:'approved-preview',pageName:'验收页面',totalLayers:3,expiresAt:Date.now()+10000,...details});
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import \{parseFigmaFilePath\} from .*;\n/m,'');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture({embedded=false,holdCancel=false}={}){
  const elements=new Map(),listeners=new Map(),measures=[],cancelled=[],cancelAcks=[],reads=[],writes=[],commands=[];
  function createElement(tag){
    const element={tag,textContent:'',value:'',style:{},dataset:{},children:[],clientWidth:642,
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      get innerHTML(){throw Error('Preview must use DOM nodes');},set innerHTML(_){throw Error('Preview must use DOM nodes');},
      setAttribute(){},classList:{toggle(){}},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}};
    return element;
  }
  function get(id){
    if(!elements.has(id))elements.set(id,createElement(id));
    return elements.get(id);
  }
  const webCapture={
    measure(input){return new Promise(resolve=>measures.push({...input,reply:resolve}));},
    async cancel(id){
      cancelled.push(id);
      if(holdCancel)await new Promise(resolve=>cancelAcks.push(resolve));
    },
  };
  const location=new URL(`http://localhost:4317/figma-workspace.html?projectId=${projectId}`);
  const window=embedded?{}:{m0LocalDesktop:{webCapture}};
  const parent=embedded?{m0LocalDesktop:{webCapture},postMessage(message){
    if(message.payload?.action==='suspend')queueMicrotask(()=>send('host-action',{requestId:message.payload.requestId}));
  }}:window;
  function send(type,payload){return listeners.get('message')({origin:location.origin,source:parent,
    data:{source:'m0-local-figma-parent',type,payload}});}
  const scope={window,parent,location,URL,URLSearchParams,AbortController,AbortSignal,parseFigmaFilePath,
    crypto:{randomUUID},Option:class {},CustomEvent:class {},addEventListener(type,fn){listeners.set(type,fn);},dispatchEvent(){},
    setTimeout:()=>0,clearTimeout(){},
    document:{getElementById:get,createElement,querySelectorAll:()=>[],querySelector:()=>[...elements.values()].find(element=>element.open)},
    fetch(url,options){
      const route=new URL(url,location);
      assert.equal(route.searchParams.get('projectId'),projectId);
      const queue=route.pathname==='/__local/figma/web-capture/preview'?reads:
        route.pathname==='/__local/figma/web-capture/import'?writes:null;
      if(queue){
        assert.equal(options.method,'POST');
        return new Promise(resolve=>queue.push({body:JSON.parse(options.body),signal:options.signal,
          reply:(body,status=200)=>resolve(Response.json(body,{status}))}));
      }
      if(route.pathname.endsWith('/commands')){
        commands.push(JSON.parse(options.body));
        return Response.json({commandId:'capture-locate'});
      }
      if(route.pathname.endsWith('/results/capture-locate'))return Response.json({result:{ok:true,fileKey,sessionId,
        data:{content:{selectedNodeId:commands.at(-1).nodeId}}}});
      if(route.pathname.endsWith('/status'))return Response.json({sessions:[]});
      assert.fail(`Unexpected route ${route.pathname}`);
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
state.ready=true;
setTargetURL('https://www.figma.com/design/${fileKey}');
globalThis.bridgePage=(pageId,ids=[])=>{
  state.online=true;
  state.sessionId='${sessionId}';
  state.sessions=[{sessionId:state.sessionId,fileKey:state.fileKey,online:true}];
  state.selection={pageId,pageName:'验收页面',revision:(state.selection?.revision||0)+1,
    nodes:ids.map(id=>({id,name:'现有图层',type:'FRAME'}))};
  renderSelection();
};
globalThis.nativePage=(readOnly=false)=>{
  state.online=false;
  state.native=true;
  state.url='https://www.figma.com/design/${fileKey}?node-id=1-1';
  state.host={available:true,projectId:'${projectId}',mode:'remote-figma-web',url:state.url,fileKey:state.fileKey,nodeId:'1:1'};
  nativeProbe={fileKey:state.fileKey,nodeId:'1:1',context:{source:'native-link',projectId:'${projectId}',fileKey:state.fileKey,
    url:state.url,targetKind:'page',pageId:'1:1',pageName:'验收页面',targetNodeIds:[],nodes:[],readOnly}};
  renderSelection();
};`,scope);
  scope.bridgePage(pageId);
  const open=async()=>{
    if(embedded){send('open-web-capture',{});await tick();}
    else await get('open-web-capture').onclick();
    get('figma-web-capture-url').value='https://example.com/start';
  };
  return {get,measures,cancelled,cancelAcks,reads,writes,commands,open,bridgePage:scope.bridgePage,nativePage:scope.nativePage,
    submit:()=>get('figma-web-capture-form').onsubmit({preventDefault(){}}),
    import:()=>get('figma-web-capture-import').onclick()};
}

test('the Design entry renders inert nested layers, imports once and locates the confirmed root frame',async()=>{
  const f=fixture({embedded:true});
  await f.open();
  assert.equal(f.get('figma-web-capture-dialog').open,true);
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  const loading=f.submit();
  const measure=f.measures[0];
  assert.match(measure.id,/^[\da-f-]{36}$/);
  assert.equal(measure.width,1280);
  assert.equal(measure.url,'https://example.com/start');
  measure.reply(capture);
  await tick();
  assert.deepEqual(f.reads[0].body,{capture,target:{source:'bridge',projectId,fileKey,sessionId,pageId,
    selectionRevision:1,targetNodeIds:[],nodes:[],targetKind:'page'}});
  f.reads[0].reply(preview());
  await loading;
  assert.equal(f.writes.length,0);
  const stage=f.get('figma-web-capture-viewport').children[0];
  const [frame]=stage.children,[text]=frame.children;
  assert.equal(f.get('figma-web-capture-page-title').textContent,title);
  assert.equal(stage.style.width,'640px');
  assert.equal(frame.style.left,'12px');
  assert.equal(text.style.left,'6px');
  assert.equal(text.textContent,literalText);
  assert.equal(text.style.color,'#1b2432');
  assert.equal(text.style.fontWeight,'700');
  assert.equal(f.get('figma-web-capture-warnings').children[0].textContent,capture.warnings[0]);

  const writing=f.import();
  await f.import();
  assert.deepEqual(f.writes.map(write=>write.body),[{previewId:'approved-preview'}]);
  assert.equal(f.get('figma-web-capture-close').disabled,true);
  let escapePrevented=false;
  f.get('figma-web-capture-dialog').oncancel({preventDefault(){escapePrevented=true;}});
  assert.equal(escapePrevented,true);
  f.get('figma-web-capture-close').onclick();
  f.bridgePage('1:2',['1:3']);
  assert.equal(f.get('figma-web-capture-dialog').open,true);
  assert.equal(f.writes[0].signal.aborted,false);
  f.writes[0].reply(receipt);
  await writing;
  assert.match(f.get('figma-web-capture-feedback').textContent,/Figma 已确认.*验收页面.*网页 · Demo.*3 个图层/);
  await f.get('figma-web-capture-locate').onclick();
  assert.equal(f.get('figma-web-capture-dialog').open,false);
  assert.deepEqual(f.commands,[{type:'select-node',projectId,fileKey,sessionId,nodeId:rootId}]);
});

test('a new preview cancels desktop measurement and changing page or closing aborts live preview reads',async()=>{
  const f=fixture({holdCancel:true});
  await f.open();
  const old=f.submit(),queued=f.submit(),latest=f.submit();
  await tick();
  assert.deepEqual(f.cancelled,[f.measures[0].id]);
  assert.equal(f.measures.length,1);
  f.cancelAcks[0]();
  await tick();
  f.measures[0].reply(capture);
  f.measures[1].reply(capture);
  await tick();
  assert.equal(f.reads.length,1);
  f.bridgePage('1:2',['1:8']);
  assert.equal(f.reads[0].signal.aborted,true);
  f.reads[0].reply(preview());
  await Promise.all([old,queued,latest]);
  assert.equal(f.get('figma-web-capture-output').hidden,true);
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  assert.match(f.get('figma-web-capture-feedback').textContent,/页面或选区已变化/);

  const closing=f.submit();
  f.measures[2].reply(capture);
  await tick();
  assert.deepEqual(f.reads[1].body.target.targetNodeIds,['1:8']);
  assert.equal(f.reads[1].body.target.pageId,'1:2');
  f.get('figma-web-capture-close').onclick();
  assert.equal(f.reads[1].signal.aborted,true);
  f.reads[1].reply(preview());
  await closing;
  assert.equal(f.get('figma-web-capture-output').hidden,true);
  assert.equal(f.writes.length,0);
});

test('requires a verified writable native context and does not retry an unmatched import receipt',async()=>{
  const f=fixture();
  f.nativePage(true);
  await f.open();
  assert.equal(f.get('figma-web-capture-preview').disabled,true);
  await f.submit();
  assert.equal(f.measures.length,0);
  f.nativePage(false);
  const loading=f.submit();
  f.measures[0].reply(capture);
  await tick();
  assert.equal(f.reads[0].body.target.source,'native-link');
  assert.equal(f.reads[0].body.target.pageId,pageId);
  f.reads[0].reply(preview());
  await loading;
  const writing=f.import();
  f.writes[0].reply({...receipt,source:'native-link',pageId:'8:8'});
  await writing;
  await f.import();
  assert.equal(f.writes.length,1);
  assert.equal(f.get('figma-web-capture-locate').hidden,true);
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  assert.match(f.get('figma-web-capture-feedback').textContent,/先到原稿核对/);
});
