import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as figmaFilePath from './figma-file-path.mjs';
import {figmaCatalogInput,figmaThumbnailUrl,normalizeFigmaCatalog,figmaCatalogError,figmaCatalogWarnings,createFigmaCatalog,figmaCatalogDesignRoute,requestFigmaCatalogOpen,desktopFigmaDraftURL} from './figma-catalog-model.mjs';
import {createHomeFigmaDraft} from './home-figma-catalog.js';
import * as catalogModel from './figma-catalog-model.mjs';
import {patchHomeFigmaCatalog} from './home-catalog-patch.mjs';

const file=(key='realFile',name='真实设计稿')=>({key,name,url:'https://www.figma.com/design/'+key+'/Design?node-id=10-20&page-id=1-2&t=tracking',thumbnailUrl:'https://images.example.test/actual-thumbnail.png',lastModified:'2026-11-08T09:12:00Z',source:'saved'});
const catalog=(files=[file()],id='account-a',extra={})=>({account:{id},files,errors:[],partial:false,team:{configured:false},...extra});
const localDraft=(projectId='12',fileKey='realFile',name='本机示例')=>({projectId,fileKey,name,url:file(fileKey).url,updatedAt:1794134067000});
const settle=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));};

test('opening a Figma URL waits for its own host response and ignores the previous canvas',async()=>{
  const source=fs.readFileSync(new URL('./figma-workspace.js',import.meta.url),'utf8')
    .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');
  const location=new URL('http://127.0.0.1:4317/figma-workspace.html?projectId=12');
  const window={},elements=new Map(),messages=[],saves=[];
  let completeLocate;
  const scope={
    window,parent:{postMessage:message=>messages.push(message)},location,URL,URLSearchParams,AbortController,AbortSignal,...figmaFilePath,
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{dataset:{},replaceChildren(){},classList:{toggle(){}}});
        return elements.get(id);
      },
      querySelectorAll:()=>[],
    },
    addEventListener(){},dispatchEvent(){},
    setTimeout(run,ms){if(ms===750)completeLocate=run;return 0;},clearTimeout(){},CustomEvent:class {},
    fetch(url,options){
      if(url.startsWith('/__local/figma/bridge/status?'))return Response.json({sessions:[]});
      if(url.startsWith('/__local/figma/native-agent?'))return Response.json({available:false});
      assert.match(url,/^\/__local\/figma\/workspace\?/);
      return new Promise(resolve=>saves.push({url:JSON.parse(options.body).url,resolve}));
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
    state.ready=true;
    state.native=true;
    setTargetURL('https://www.figma.com/design/previous/Fixture');
    savedURL=state.url;
    globalThis.workspaceCheck={receive:updateHostStatus,current:()=>state.url,focus:focusReference};
  `,scope);
  const previous='https://www.figma.com/design/previous/Fixture';
  const target='https://www.figma.com/design/current/Fixture?page-id=0-7';
  const oldStatus={projectId:12,available:true,fileKey:'previous',url:previous};
  elements.get('file-url').value=target;
  const opening=elements.get('open-form').onsubmit({preventDefault(){}});
  await settle();
  assert.equal(saves.length,1);
  assert.equal(saves[0].url,target);
  scope.workspaceCheck.receive(oldStatus);
  assert.equal(scope.workspaceCheck.current(),target);
  saves[0].resolve(Response.json({url:target}));
  await opening;
  const message=messages.find(message=>message.payload.action==='show');
  assert.equal(message.payload.url,target);
  assert.equal(typeof message.payload.workspaceOpenId,'number');

  scope.workspaceCheck.receive({...oldStatus,workspaceOpenId:message.payload.workspaceOpenId-1});
  assert.equal(scope.workspaceCheck.current(),target);
  scope.workspaceCheck.receive({...oldStatus,workspaceOpenId:message.payload.workspaceOpenId,url:target,fileKey:'current'});
  await settle();
  assert.equal(scope.workspaceCheck.current(),target);
  assert.equal(saves.length,1);
  assert.equal(messages.filter(message=>message.type==='context').at(-1).payload.chat.checkingNative,false);

  const result={fileKey:'current',projectId:12,nodeId:'I22:3;51:7;I2:8',source:'bridge'};
  await scope.workspaceCheck.focus({...result,projectId:13});
  await scope.workspaceCheck.focus({...result,fileKey:'anotherFile'});
  assert.equal(saves.length,1);
  assert.equal(scope.workspaceCheck.current(),target);

  const focus=scope.workspaceCheck.focus(result);
  await settle();
  const selected='https://www.figma.com/design/current/Fixture?node-id=I22-3%3B51-7%3BI2-8';
  const pendingFile='https://www.figma.com/design/current/Fixture';
  assert.equal(saves[1].url,pendingFile);
  scope.workspaceCheck.receive({...oldStatus,fileKey:'current',url:target});
  assert.equal(scope.workspaceCheck.current(),pendingFile);
  saves[1].resolve(Response.json({url:pendingFile}));
  await focus;
  const focusedRequest=messages.filter(message=>message.payload.action==='show').at(-1);
  assert.equal(focusedRequest.payload.url,selected);
  assert.notEqual(focusedRequest.payload.workspaceOpenId,message.payload.workspaceOpenId);
  const focusedStatus={...oldStatus,fileKey:'current',url:selected,nodeId:result.nodeId,mode:'remote-figma-web',visible:true};
  scope.workspaceCheck.receive({...focusedStatus,workspaceOpenId:focusedRequest.payload.workspaceOpenId,loading:true,visible:false});
  scope.workspaceCheck.receive(focusedStatus);
  assert.equal(saves.length,2);
  assert.equal(typeof completeLocate,'function');
  completeLocate();
  await settle();
  assert.equal(saves[2].url,selected);
  saves[2].resolve(Response.json({url:selected}));
});

test('chat result locators replay validated events, update names and stay inside the active project',()=>{
  const location=new URL('http://127.0.0.1:4317/aicode-v2?id=12');
  const sent=[];
  const frame={getBoundingClientRect:()=>({width:50,height:50}),contentWindow:{postMessage:(message,origin)=>sent.push({message,origin})}};
  const window={open(){},XMLHttpRequest:class{},fetch:async()=>Response.json({})};
  runInNewContext(fs.readFileSync(new URL('./local-runtime.js',import.meta.url),'utf8'),{
    window,location,URL,URLSearchParams,Blob,Request,Headers,structuredClone,navigator:{},
    addEventListener(){},dispatchEvent(){},CustomEvent:class{},
    document:{addEventListener(){},querySelectorAll:()=>[frame]},
    getComputedStyle:()=>({visibility:'visible'}),
    localStorage:{getItem:()=>null,setItem(){}},
  });
  const result=(nodes,more={})=>({type:'CUSTOM',name:'local-figma-result',value:{projectId:12,fileKey:'ResultBranch1',source:'native-link',nodes,...more}});
  const events=[
    result([{id:'2:4',name:'旧名称'},{id:'2:9',name:'次要结果'}]),
    result([{id:'2:4',name:'最新名称'}]),
    result([{id:'3:9',name:'跨项目'}],{projectId:14}),
    result([{id:'3:9',name:'错误来源'}],{source:'unverified'}),
    result([{id:'https://example.invalid',name:'错误节点'}]),
    result([{id:'3:9',name:'错误文件'}],{fileKey:'figma.com/other'}),
  ];
  const links=JSON.parse(JSON.stringify(window.__astrixFigmaResultReferences(events)));
  assert.deepEqual(links.map(link=>[link.nodeId,link.name]),[['2:4','最新名称'],['2:9','次要结果']]);
  window.__astrixFocusFigmaReference(links[0]);
  window.__astrixFocusFigmaReference({...links[0],projectId:'14'});
  assert.equal(sent.length,1);
  assert.equal(sent[0].origin,location.origin);
  assert.equal(sent[0].message.type,'focus-reference');
  assert.deepEqual(sent[0].message.payload,links[0]);
});

test('embedded Figma host keeps explicit opens ahead of old status and retries the same URL',async()=>{
  const location=new URL('http://127.0.0.1:4317/aicode-v2?id=12');
  const origin=location.origin,callbacks=new Map(),messages=[],renderQueue=[],opens=[];
  const previous='https://www.figma.com/design/previous/Fixture';
  const target='https://www.figma.com/design/current/Fixture';
  const bounds={x:0,y:0,width:300,height:300};
  const contentWindow={postMessage:message=>messages.push(message)};
  const frame={
    contentWindow,src:origin+'/figma-workspace.html?projectId=12',isConnected:true,clientLeft:0,clientTop:0,
    getBoundingClientRect:()=>bounds,
    contentDocument:{querySelector:()=>({getBoundingClientRect:()=>bounds})},
  };
  let onStatus,popup,hidden=0;
  const native={
    available:async()=>true,onStatus:fn=>{onStatus=fn;},
    show:request=>new Promise(resolve=>opens.push({request,resolve})),
    updateBounds(){assert.fail('An explicit open should call show even for the current URL');},
    hide:async()=>{hidden++;},
  };
  const window={open(){},fetch:async()=>Response.json({}),XMLHttpRequest:class {},m0LocalDesktop:{figmaHost:native}};
  const source=fs.readFileSync(new URL('./local-runtime.js',import.meta.url),'utf8');
  const instrumentation='  window.__M0_LOCAL_RUNTIME__ = Object.freeze';
  runInNewContext(source.replace(instrumentation,'  window.testInstallFigmaHost=installFigmaHost;\n'+instrumentation),{
    window,location,URL,URLSearchParams,Headers,Request,Blob,structuredClone,navigator:{},
    addEventListener(type,callback){callbacks.set(type,[...(callbacks.get(type)||[]),callback]);},
    document:{
      addEventListener(){},body:{},hidden:false,
      querySelectorAll:selector=>selector==='[data-m0-figma-workspace-frame]'?[frame]:
        selector==='[role="dialog"]'&&popup?[{getBoundingClientRect:()=>popup}]:[],
    },
    getComputedStyle:()=>({visibility:'visible'}),
    localStorage:{getItem:()=>null,setItem(){}},
    MutationObserver:class {observe(){}},ResizeObserver:class {observe(){}},
    requestAnimationFrame:callback=>renderQueue.push(callback),setInterval:()=>0,
  });
  window.testInstallFigmaHost();
  await settle();
  const request=(url,workspaceOpenId)=>Promise.all(callbacks.get('message').map(callback=>callback({
    origin,source:contentWindow,
    data:{source:'m0-local-figma',type:'host-request',payload:{action:'show',url,projectId:12,workspaceOpenId}},
  })));
  const oldStatus={projectId:12,available:true,url:previous,fileKey:'previous'};
  const newStatus={...oldStatus,url:target,fileKey:'current'};
  const runFrame=()=>{void renderQueue.shift()();};

  await request(previous);
  runFrame();
  opens[0].resolve(oldStatus);
  await settle();

  await request(target,1);
  onStatus(oldStatus);
  runFrame();
  assert.equal(opens[1].request.url,target);
  onStatus(oldStatus);
  opens[1].resolve({...newStatus,error:'failed'});
  await settle();
  assert.equal(messages.filter(message=>message.type==='host-status').at(-1).payload.workspaceOpenId,1);

  await request(target,2);
  runFrame();
  assert.equal(opens[2].request.url,target);
  opens[2].resolve(newStatus);
  await settle();
  assert.equal(messages.filter(message=>message.type==='host-status').at(-1).payload.workspaceOpenId,2);

  popup={x:330,y:35,width:75,height:100};
  runFrame();
  await settle();
  assert.equal(hidden,0,'The right-hand chat popup must leave the canvas visible');
  assert.equal(opens.length,3);

  popup={...popup,x:230};
  await Promise.all(callbacks.get('resize').map(callback=>callback()));
  runFrame();
  await settle();
  assert.equal(hidden,1,'A popup that overlaps the native canvas must hide the native view');
});

test('native Figma selection ignores tracking changes and drops results after the real target changes',async()=>{
  const source=fs.readFileSync(new URL('./figma-workspace.js',import.meta.url),'utf8')
    .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');
  const cut=source.indexOf('new ResizeObserver');
  assert.ok(cut>0);
  const location=new URL('http://127.0.0.1:4317/figma-workspace.html?projectId=12');
  const window={},elements=new Map(),requests=[],timers=new Map();
  let nextTimer=0;
  let saved,saves=0;
  const scope={
    window,parent:window,location,URL,URLSearchParams,AbortController,AbortSignal,...figmaFilePath,
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{dataset:{},replaceChildren(){}});
        return elements.get(id);
      },
      querySelectorAll:()=>[],
    },
    addEventListener(){},dispatchEvent(){},CustomEvent:class {},
    setTimeout(callback,delay){const id=++nextTimer;timers.set(id,{callback,delay});return id;},
    clearTimeout(id){timers.delete(id);},
    fetch(url,options){
      if(url.startsWith('/__local/figma/bridge/status?'))return Response.json({sessions:[]});
      if(url.startsWith('/__local/figma/workspace?')){
        saves++;
        saved=JSON.parse(options.body).url;
        return Response.json({url:saved});
      }
      const id=new URL(url,location).searchParams.get('nodeId');
      return new Promise(resolve=>requests.push({id,signal:options.signal,url:saved,resolve}));
    },
  };
  runInNewContext(source.slice(0,cut)+`
state.ready=true;
state.native=true;
globalThis.workspaceCheck={
  receive:status=>updateHostStatus(status),
  current:()=>nativeProbe?.context,
  refresh:receipt=>refreshWrittenLink(receipt),
};`,scope);
  const open=(suffix,nodeId,fileKey='realFile')=>{
    const url='https://www.figma.com/design/'+fileKey+'/Draft'+suffix;
    scope.workspaceCheck.receive({url,fileKey,nodeId,projectId:12,available:true,mode:'remote-figma-web'});
  };
  const reply=(request,{fileKey='realFile',page=false,pageId}={})=>request.resolve(Response.json({
    available:true,context:{
      source:'native-link',fileKey,projectId:12,url:request.url,
      ...(page?{targetKind:'page',pageId:request.id,targetNodeIds:[],nodes:[]}:
        {targetKind:'selection',pageId,targetNodeIds:[request.id],nodes:[{id:request.id,type:'FRAME',name:request.id}]}),
    },
  }));

  open('?node_id=4-2&t=first','4:2');
  // The tracking URL can change before the binding or verification completes.
  open('?node_id=4-2&t=next','4:2');
  await settle();
  assert.equal(requests.length,1);
  assert.equal(new URL(requests[0].url).searchParams.get('node-id'),'4-2');
  assert.equal(new URL(requests[0].url).searchParams.has('t'),false);
  open('?node-id=4-2&t=later','4:2');
  await settle();
  assert.equal(requests.length,1);
  assert.equal(saves,1);
  assert.equal(requests[0].signal.aborted,false);
  reply(requests[0]);
  await settle();
  assert.equal(scope.workspaceCheck.current().nodes[0].id,'4:2');

  open('#location?node-id=4-3','4:3');
  await settle();
  assert.equal(requests.length,2);
  assert.equal(new URL(requests[1].url).searchParams.get('node-id'),'4-3');
  assert.equal(scope.workspaceCheck.current(),null);
  open('?node-id=4-4','4:4');
  await settle();
  assert.equal(requests.length,3);
  assert.equal(requests[1].signal.aborted,true);
  reply(requests[1]);
  await settle();
  assert.equal(scope.workspaceCheck.current(),null);
  reply(requests[2]);
  await settle();
  assert.equal(scope.workspaceCheck.current().nodes[0].id,'4:4');

  open('?page-id=0-1',null);
  await settle();
  assert.equal(requests.length,3);
  assert.equal(scope.workspaceCheck.current(),undefined);
  open('?node-id=4-4','4:4','anotherFile');
  await settle();
  assert.equal(requests.length,4);
  reply(requests[3]); // A response for the old file cannot restore its selection.
  await settle();
  assert.equal(scope.workspaceCheck.current(),null);
  assert.match(elements.get('selection-summary').textContent,/重新选择或刷新选区/);

  open('?node-id=0-1','0:1');
  await settle();
  assert.equal(requests.length,5);
  reply(requests[4],{page:true});
  await settle();
  assert.equal(scope.workspaceCheck.current().pageId,'0:1');
  scope.workspaceCheck.refresh({projectId:12,fileKey:'realFile',nodeId:'4:4'});
  scope.workspaceCheck.refresh({projectId:12,fileKey:'anotherFile',nodeId:'0:1'});
  await settle();
  assert.equal(requests.length,5);
  scope.workspaceCheck.refresh({projectId:12,fileKey:'realFile',nodeId:'0:1'});
  await settle();
  assert.equal(requests.length,6);
  assert.equal(scope.workspaceCheck.current().pageId,'0:1');
  reply(requests[5],{page:true});
  await settle();

  const branch='https://www.figma.com/design/realFile/branch/reviewBranch/Review?node-id=0-1';
  scope.workspaceCheck.receive({url:branch,fileKey:'reviewBranch',nodeId:'0:1',projectId:12,available:true,mode:'remote-figma-web'});
  await settle();
  assert.equal(requests.length,7);
  assert.equal(requests[6].url,branch);
  reply(requests[6],{fileKey:'reviewBranch',page:true});
  await settle();
  assert.equal(scope.workspaceCheck.current().fileKey,'reviewBranch');

  open('?node-id=4-5','4:5');
  await settle();
  requests[7].resolve(Response.json({error:'Temporary service failure'},{status:503}));
  await settle();
  assert.equal(scope.workspaceCheck.current(),null);
  const retry=[...timers].find(([,timer])=>timer.delay===1200);
  assert.ok(retry);
  timers.delete(retry[0]);
  retry[1].callback();
  await settle();
  assert.equal(requests[8].id,'4:5');
  requests[8].resolve(Response.json({available:false}));
  await settle();
  assert.equal([...timers.values()].some(timer=>timer.delay===1200),false);

  open('?node-id=4-6','4:6');
  await settle();
  requests[9].resolve(Response.json({available:false}));
  await settle();
  const obsolete=[...timers].find(([,timer])=>timer.delay===1200);
  assert.ok(obsolete);
  open('?node-id=4-7','4:7');
  await settle();
  assert.equal(timers.has(obsolete[0]),false);
  obsolete[1].callback();
  await settle();
  assert.equal(requests.length,11);
  reply(requests[10]);
  await settle();
  assert.equal(scope.workspaceCheck.current().nodes[0].id,'4:7');

  open('?page-id=0-8','0:8');
  await settle();
  const pageRequest=requests.at(-1);
  assert.equal(pageRequest.id,'0:8');
  assert.equal(new URL(pageRequest.url).search,'?page-id=0-8');
  reply(pageRequest,{pageId:'0:8'});
  await settle();
  assert.equal(scope.workspaceCheck.current(),null,'an explicit page link cannot resolve as a selected layer');

  const instanceId='I22:3;51:7;I2:8';
  open('?node-id=I22-3%3B51-7%3BI2-8&page-id=0-8',instanceId);
  await settle();
  const wrongPage=requests.at(-1);
  assert.equal(wrongPage.id,instanceId);
  reply(wrongPage,{pageId:'0:9'});
  await settle();
  assert.equal(scope.workspaceCheck.current(),null,'a selected layer must match its URL page hint');

  open('?node-id=I22-3%3B51-7%3BI2-8&page-id=0-9',instanceId);
  await settle();
  const correctPage=requests.at(-1);
  assert.notEqual(correctPage,wrongPage);
  reply(correctPage,{pageId:'0:9'});
  await settle();
  assert.equal(scope.workspaceCheck.current().nodes[0].id,instanceId);

  open('#selection?page_id=0-9','0:9');
  await settle();
  const nextPage=requests.at(-1);
  assert.equal(nextPage.id,'0:9');
  assert.equal(new URL(nextPage.url).search,'?page-id=0-9');
  reply(nextPage,{page:true});
  await settle();
  assert.equal(scope.workspaceCheck.current().targetKind,'page');
  assert.equal(scope.workspaceCheck.current().pageId,'0:9');
});

test('Design chat can stage an original image while checking a draft and send only its local reference',async()=>{
  const location=new URL('http://127.0.0.1:4317/aicode-v2?id=12');
  const imageUrl='/__local/chat-images/local_demo-123?projectId=12';
  const calls=[];
  const window={
    open(){},
    XMLHttpRequest:class {},
    fetch:async(url,options)=>{
      calls.push({url,options});
      return url==='/__local/chat-images?projectId=12'
        ? Response.json({id:'local_demo-123',url:imageUrl,name:'附件',contentType:options.headers['content-type'],size:options.body.size})
        : Response.json({});
    },
  };
  const storage=new Map();
  const frame={getBoundingClientRect:()=>({width:50,height:50})};
  const source=fs.readFileSync(new URL('./local-runtime.js',import.meta.url),'utf8');
  const instrumentation='  window.__M0_LOCAL_RUNTIME__ = Object.freeze';
  assert.ok(source.includes(instrumentation));
  runInNewContext(source.replace(instrumentation,'  window.setTestFigmaContext=setFigmaContext;\n'+instrumentation),{
    window,location,URL,URLSearchParams,Blob,Request,Headers,structuredClone,navigator:{},
    addEventListener(){},dispatchEvent(){},CustomEvent:class {},
    document:{addEventListener(){},querySelectorAll:()=>[frame]},
    getComputedStyle:()=>({visibility:'visible'}),
    localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
  });
  const file=new Blob([new Uint8Array([0,1,2])],{type:'image/png'});
  await assert.rejects(window.__astrixUploadChatImage('照片.png',file,file.type),/请先打开/);
  window.setTestFigmaContext(null,frame,{fileOpen:true,checkingNative:true});
  assert.equal(window.__astrixFigmaChatView().canAttachImage,true);
  await assert.rejects(window.__astrixUploadChatImage('文件.pdf',file,'application/pdf'),/静态 WebP/);
  assert.equal(await window.__astrixUploadChatImage('照片.png',file,file.type),imageUrl);
  const upload=calls.at(-1);
  assert.equal(upload.url,'/__local/chat-images?projectId=12');
  assert.equal(upload.options.body,file);
  assert.equal(upload.options.headers['content-type'],'image/png');
  assert.equal(decodeURIComponent(upload.options.headers['x-astrix-file-name']),'照片.png');
  for(const [fileName,contentType] of [['矢量.svg','image/svg+xml'],['照片.webp','image/webp']]){
    const attachment=new Blob(['附件'],{type:contentType});
    assert.equal(await window.__astrixUploadChatImage(fileName,attachment,contentType),imageUrl);
    assert.equal(calls.at(-1).options.body,attachment);
    assert.equal(calls.at(-1).options.headers['content-type'],contentType);
  }

  const branchPage={
    source:'native-link',projectId:12,fileKey:'reviewBranch',url:'https://www.figma.com/design/realFile/branch/reviewBranch/Review?page-id=0-1',
    targetKind:'page',pageId:'0:1',targetNodeIds:[],nodes:[],
  };
  window.setTestFigmaContext({...branchPage,fileKey:'realFile'},frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatContext(),null);
  window.setTestFigmaContext(branchPage,frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatView().targetKind,'page');
  const instanceId='I22:3;51:7;I2:8',instance={...branchPage,targetKind:'selection',
    url:branchPage.url+'&node-id=I22-3%3B51-7%3BI2-8',targetNodeIds:[instanceId],nodes:[{id:instanceId,name:'实例内文字',type:'TEXT'}]};
  window.setTestFigmaContext({...instance,pageId:'0:2'},frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatContext(),null);
  window.setTestFigmaContext({...instance,url:instance.url+'&node-id=9-9'},frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatContext(),null);
  window.setTestFigmaContext({...instance,url:instance.url+'#node-id=9-9'},frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatContext(),null);
  window.setTestFigmaContext(instance,frame,{fileOpen:true,writeState:'allowed'});
  assert.equal(window.__astrixFigmaChatContext().targetNodeIds[0],instanceId);
  window.setTestFigmaContext(branchPage,frame,{fileOpen:true,writeState:'allowed'});
  const external={url:'https://example.test/__local/chat-images/other?projectId=12',fileName:'external.png',contentType:'image/png'};
  await window.fetch('/api/agent/chat',{method:'POST',body:JSON.stringify({humanMessage:'放入图片',attachmentContext:{
    fileList:[{url:imageUrl,fileName:'照片.png',contentType:'image/png',file:{privatePath:'/local-only'}},external],
  }})});
  const request=JSON.parse(calls.at(-1).options.body);
  assert.equal(request.figmaContext.fileKey,'reviewBranch');
  assert.equal(request.figmaContext.pageId,'0:1');
  assert.equal(request.figmaContext.targetKind,'page');
  assert.deepEqual(request.attachmentContext.fileList,[
    {id:'local_demo-123',url:imageUrl,fileName:'照片.png',contentType:'image/png'},external,
  ]);
});

test('catalog normalization uses only real well-formed rows and retains safe node/page targeting',()=>{
  const branch='https://www.figma.com/design/realFile/branch/reviewBranch/Review?node-id=10-20';
  const result=normalizeFigmaCatalog(catalog([file(),file(),{...file('missingName'),name:''},{...file('wrongKey'),url:'https://www.figma.com/design/other'},{...file('unsafe'),url:'javascript:alert(1)'},{...file('badDate'),lastModified:'not-a-date',thumbnailUrl:'data:image/png;base64,fake'},{...file('reviewBranch'),url:branch}]));
  assert.deepEqual(result.files.map(item=>item.key),['realFile','badDate','reviewBranch']);
  const url=new URL(result.files[0].url);assert.equal(url.searchParams.get('node-id'),'10-20');assert.equal(url.searchParams.get('page-id'),'1-2');assert.equal(url.searchParams.has('t'),false);
  assert.equal(result.files[1].lastModified,null);assert.equal(result.files[1].thumbnailUrl,null);
  assert.equal(result.files[2].url,branch);
  assert.throws(()=>normalizeFigmaCatalog({files:{}}));
});

test('file/source input accepts official HTTPS only and matches all supported editor types',()=>{
  for(const type of ['design','file','board','slides','proto','draw','make'])assert.equal(figmaCatalogInput('https://www.figma.com/'+type+'/A_1/title?node-id=2-3&tracking=x#fragment').kind,'file');
  assert.equal(figmaCatalogInput('https://www.figma.com/files/team/123').kind,'source');
  assert.equal(figmaCatalogInput('https://www.figma.com/files/project/123').kind,'source');
  for(const url of ['http://www.figma.com/design/a','https://figma.com.evil.test/design/a','https://user:pass@figma.com/design/a','file:///tmp/file','javascript:alert(1)','https://figma.com:8443/design/a'])assert.throws(()=>figmaCatalogInput(url));
  assert.equal(figmaCatalogInput('https://figma.com/design/'+'a'.repeat(129)).kind,'source');
  const shared='https://www.figma.com/design/realFile/Draft';
  const instance=figmaCatalogInput(shared+'?t=tracking#location?node_id=I22-3%3B51-7&page_id=0-8');
  assert.equal(instance.url,shared+'?node-id=I22-3%3B51-7&page-id=0-8');
  assert.equal(figmaCatalogInput(shared+'#location?page_id=0-8').url,shared+'?page-id=0-8');
  assert.equal(figmaCatalogInput(shared+'?node-id=4-3#location?node_id=4-4&page_id=0-8').url,shared);
});

test('thumbnail accepts genuine absolute HTTPS URLs and never accepts script/data/relative previews',()=>{
  assert.equal(figmaThumbnailUrl('https://images.example.test/a?sig=real'),'https://images.example.test/a?sig=real');
  for(const value of ['http://example.test/a','data:image/png,anything','javascript:alert(1)','/mock-design.png','https://user:pass@example.test/a',null])assert.equal(figmaThumbnailUrl(value),null);
});

test('passive metadata refresh is throttled independently of account polling; manual refresh is explicit',async()=>{
  let time=0;const calls=[];
  const store=createFigmaCatalog({now:()=>time,request:async(url,options)=>{calls.push({url,options});return Response.json(catalog());}});
  await store.refresh();assert.equal(calls.length,1);
  for(let i=0;i<12;i++){time+=5000;store.setSession({authenticated:true,accountId:'account-a'});if(time<60000)await store.refresh();}
  assert.equal(calls.length,1);await store.refresh();assert.equal(calls.length,2);
  await store.refresh({force:true});assert.equal(calls.length,3);assert.ok(calls.every(call=>call.url==='/api/auth/figma/catalog'&&call.options.credentials==='same-origin'&&call.options.cache==='no-store'));
});

test('a recreated home restores verified cards and honors the server cache window even after partial failures',async()=>{
  const calls=[];let time=0;
  const store=createFigmaCatalog({now:()=>time,request:async url=>{
    calls.push(url);
    return url.includes('cached')?Response.json(catalog([file()],'account-a',{partial:true,errors:[{status:429}],refreshAfterMs:20_000}),{status:207}):Response.json(catalog());
  }});
  await store.resume();assert.equal(store.snapshot().files.length,1);assert.match(store.snapshot().message,/频率/);
  await store.resume();time=19_999;await store.resume();assert.deepEqual(calls,['/api/auth/figma/catalog?cached=1']);
  time=20_000;await store.resume();assert.deepEqual(calls,['/api/auth/figma/catalog?cached=1','/api/auth/figma/catalog']);
  const source=fs.readFileSync(new URL('./home-figma-catalog.js',import.meta.url),'utf8');assert.match(source,/addEventListener\('focus',returning\)/);assert.match(source,/addEventListener\('visibilitychange',returning\)/);assert.match(source,/setInterval\(passive,60000\)/);
  assert.match(source,/render\(\);void store\.resume\(\)/);
});

test('a cold home displays current-account bindings while remote verification is pending and clears them on page hide',async()=>{
  const first={...file(),localOnly:true};
  let finish;
  const store=createFigmaCatalog({request:url=>url.includes('cached')?Promise.resolve(Response.json(catalog([first]))):new Promise(resolve=>{finish=resolve;})});
  const loading=store.resume();await settle();
  assert.equal(store.snapshot().files[0].localOnly,true);assert.equal(store.snapshot().phase,'loading');
  store.suspend();assert.deepEqual(store.snapshot().files,[]);assert.equal(store.snapshot().accountId,null);
  finish(Response.json(catalog()));await loading;assert.deepEqual(store.snapshot().files,[]);
});

test('logout aborts a pending catalog and a late authenticated response cannot restore its files',async()=>{
  let finish,signal;const store=createFigmaCatalog({request:(_url,options)=>{signal=options.signal;return new Promise(resolve=>{finish=resolve;});}});
  const pending=store.refresh();store.setSession({authenticated:false});assert.equal(signal.aborted,true);
  finish(Response.json(catalog()));await pending;
  assert.equal(store.snapshot().phase,'unauthorized');assert.equal(store.snapshot().files.length,0);assert.equal(store.snapshot().accountId,null);
});

test('account replacement discards old cards and responses, even when transports ignore abort',async()=>{
  let finish,count=0;
  const store=createFigmaCatalog({request:async()=>++count===1?new Promise(resolve=>{finish=resolve;}):Response.json(catalog([file('newFile','新账号设计稿')],'account-b'))});
  const old=store.refresh();store.setSession({authenticated:false});store.setSession({authenticated:true,accountId:'account-b'});await settle();
  assert.equal(store.snapshot().accountId,'account-b');finish(Response.json(catalog([file('oldFile')],'account-a')));await old;
  assert.deepEqual(store.snapshot().files.map(file=>file.key),['newFile']);assert.equal(store.snapshot().accountId,'account-b');
});

test('401 clears previously loaded account data and focus polling does not infer a fresh authorization',async()=>{
  let count=0;const store=createFigmaCatalog({request:async()=>++count===1?Response.json(catalog()):Response.json({error:'private diagnostic'},{status:401})});
  await store.refresh();await store.refresh({force:true});assert.equal(store.snapshot().files.length,0);assert.equal(store.snapshot().phase,'unauthorized');assert.match(store.snapshot().message,/连接 Figma/);
  await store.refresh();assert.equal(count,2);assert.ok(!store.snapshot().message.includes('private'));
});

test('a response for a different account cannot replace the session-bound catalog',async()=>{
  const store=createFigmaCatalog({request:async()=>Response.json(catalog([file('wrongAccountFile')],'account-a'))});
  store.setSession({authenticated:true,accountId:'account-b'},{refresh:false});await store.refresh({force:true});
  assert.equal(store.snapshot().accountId,'account-b');assert.equal(store.snapshot().files.length,0);assert.match(store.snapshot().message,/账号状态已变化/);
});

test('partial results retain only verified files and explain real permission/rate limits',async()=>{
  const store=createFigmaCatalog({request:async()=>Response.json(catalog([file()],'account-a',{partial:true,errors:[{status:403,action:'reauthorize-library',message:'private detail'},{status:429}],team:{configured:true}}),{status:207})});
  await store.refresh();assert.equal(store.snapshot().files.length,1);assert.equal(store.snapshot().teamConfigured,true);assert.match(store.snapshot().message,/目录权限/);assert.ok(!store.snapshot().message.includes('private'));
  assert.match(figmaCatalogWarnings([{status:404}]),/不可用/);assert.match(figmaCatalogWarnings([{status:429}]),/频率/);assert.match(figmaCatalogError(403),/权限/);
});

test('adding a real file verifies it before refreshing and preserves node-id without requesting team discovery',async()=>{
  const calls=[];const store=createFigmaCatalog({request:async(url,options)=>{calls.push({url,options});return Response.json(url.endsWith('/files')?{file:file()}:catalog());}});
  assert.equal(await store.add('https://www.figma.com/design/realFile/Design?node-id=10-20&t=track'),'file');
  assert.deepEqual(calls.map(call=>call.url),['/api/auth/figma/catalog/files','/api/auth/figma/catalog']);
  const input=JSON.parse(calls[0].options.body);assert.equal(new URL(input.url).searchParams.get('node-id'),'10-20');assert.equal(new URL(input.url).searchParams.has('t'),false);
});

test('team/folder source discovery happens only after explicit source addition or sync',async()=>{
  const calls=[];const store=createFigmaCatalog({request:async(url,options)=>{calls.push({url,options});return Response.json(url.endsWith('/sources')?{source:{kind:'team'}}:catalog());}});
  await store.add('https://www.figma.com/files/team/123');assert.deepEqual(calls.map(call=>call.url),['/api/auth/figma/catalog/sources','/api/auth/figma/catalog?team=1']);
  await store.refresh({force:true});assert.equal(calls.at(-1).url,'/api/auth/figma/catalog');await store.refresh({force:true,team:true});assert.equal(calls.at(-1).url,'/api/auth/figma/catalog?team=1');
});

test('account changes during the post-add refresh reject the old addition instead of reporting success',async()=>{
  let finish,refreshSignal,succeeded=false;
  const store=createFigmaCatalog({request:async(url,options)=>url.endsWith('/files')?Response.json({account:{id:'account-a'},file:file()}):new Promise(resolve=>{finish=resolve;refreshSignal=options.signal;})});
  store.setSession({authenticated:true,accountId:'account-a'},{refresh:false});
  const pending=store.add(file().url).then(value=>{succeeded=true;return value;});await settle();
  assert.equal(typeof finish,'function');
  store.setSession({authenticated:true,accountId:'account-b'},{refresh:false});assert.equal(refreshSignal.aborted,true);
  const rejected=assert.rejects(pending,error=>error.name==='AbortError');
  finish(Response.json(catalog([file('oldAccountFile')],'account-a')));await rejected;
  assert.equal(succeeded,false);assert.equal(store.snapshot().accountId,'account-b');assert.deepEqual(store.snapshot().files,[]);
});

test('leaving during the post-add refresh rejects the addition even when the old request ignores abort',async()=>{
  let finish,refreshSignal,succeeded=false;
  const store=createFigmaCatalog({request:async(url,options)=>url.endsWith('/files')?Response.json({account:{id:'account-a'},file:file()}):new Promise(resolve=>{finish=resolve;refreshSignal=options.signal;})});
  store.setSession({authenticated:true,accountId:'account-a'},{refresh:false});
  const pending=store.add(file().url).then(value=>{succeeded=true;return value;});await settle();
  store.cancel();assert.equal(refreshSignal.aborted,true);
  const rejected=assert.rejects(pending,error=>error.name==='AbortError');
  finish(Response.json(catalog()));await rejected;
  assert.equal(succeeded,false);assert.deepEqual(store.snapshot().files,[]);assert.equal(store.snapshot().phase,'idle');
});

test('failed link validation never creates a card; canceled work cannot update a disposed store',async()=>{
  const store=createFigmaCatalog({request:async()=>Response.json({error:'private diagnostic'},{status:403})});
  await assert.rejects(store.add('https://www.figma.com/design/privateFile'),/权限/);assert.equal(store.snapshot().files.length,0);
  let finish;const pendingStore=createFigmaCatalog({request:()=>new Promise(resolve=>{finish=resolve;})});const pending=pendingStore.refresh();pendingStore.dispose();finish(Response.json(catalog()));await pending;assert.equal(pendingStore.snapshot().files.length,0);
});

test('open route accepts only the existing same-origin Design host and requires a bound project',()=>{
  const origin='http://127.0.0.1:4317',route='/aicode-v2?id=12&mode=spark&autoOpenFigma=true';assert.equal(figmaCatalogDesignRoute(route,origin),route);
  for(const value of ['https://evil.test/aicode-v2?id=1','/__local/settings?id=1','/aicode-v2','javascript:alert(1)',null])assert.throws(()=>figmaCatalogDesignRoute(value,origin));
});

test('web opens official Figma through the safe local redirect synchronously before POST; desktop only binds',async()=>{
  for(const desktop of [false,true]){
    const order=[];let finish;
    const pending=requestFigmaCatalogOpen(file().url,{desktop,open:(...args)=>order.push({action:'popup',args}),request:(url,options)=>{order.push({action:'request',url,options});return new Promise(resolve=>{finish=resolve;});}});
    assert.deepEqual(order.map(item=>item.action),desktop?['request']:['popup','request']);
    if(!desktop){const popup=new URL(order[0].args[0],'http://127.0.0.1:5273');assert.equal(popup.pathname,'/__local/figma/catalog/launch');assert.equal(new URL(popup.searchParams.get('url')).searchParams.get('node-id'),'10-20');assert.deepEqual(order[0].args.slice(1),['_blank','noopener,noreferrer']);}
    assert.equal(order.at(-1).url,'/__local/figma/catalog/open');assert.equal(new URL(JSON.parse(order.at(-1).options.body).url).searchParams.get('node-id'),'10-20');finish(Response.json({route:'/aicode-v2?id=1'}));await pending;
  }
});

test('desktop drafts require a real Figma file URL that matches the native file key',()=>{
  const url=desktopFigmaDraftURL({url:file().url,fileKey:'realFile'});
  assert.equal(new URL(url).searchParams.get('t'),null);
  for(const value of [null,{url:'https://figma.new/',fileKey:'realFile'},{url:'https://www.figma.com/login',fileKey:'realFile'},{url:'https://www.figma.com.evil.test/design/realFile',fileKey:'realFile'},{url:file().url,fileKey:'different'}])assert.throws(()=>desktopFigmaDraftURL(value),/有效的设计稿链接/);
});

test('desktop draft first awaits the native file, then retries only the local binding',async()=>{
  const events=[],routes=[],requests=[];
  let nativeCalls=0,finishNative;
  const draft=createHomeFigmaDraft({
    native:{createDraft:()=>{nativeCalls++;return new Promise(resolve=>{finishNative=resolve;});}},
    origin:'http://127.0.0.1:4317',isHome:()=>true,navigate:route=>routes.push(route),onChange:state=>events.push(state),
    request:async(url,options)=>{requests.push({url,options});return requests.length===1?Response.json({error:'offline'},{status:503}):Response.json({projectId:3,route:'/aicode-v2?id=3&mode=spark&autoOpenFigma=true'});},
  });
  const first=draft.start();await draft.start();
  assert.equal(nativeCalls,1);assert.equal(requests.length,0);assert.equal(events.at(-1).phase,'creating');
  finishNative({url:file().url,fileKey:'realFile'});await first;
  assert.equal(routes.length,0);assert.equal(events.at(-1).canResume,true);assert.match(events.at(-1).message,/继续打开/);
  assert.equal(await draft.start(),true);
  assert.equal(nativeCalls,1);assert.equal(requests.length,2);
  for(const {url,options} of requests){assert.equal(url,'/__local/figma/workspace/open-draft');assert.equal(options.method,'POST');assert.equal(options.credentials,'same-origin');assert.deepEqual(JSON.parse(options.body),{url:desktopFigmaDraftURL({url:file().url,fileKey:'realFile'})});}
  assert.deepEqual(routes,['/aicode-v2?id=3&mode=spark&autoOpenFigma=true']);assert.equal(draft.snapshot().canResume,false);
});

test('a canceled desktop draft binding ignores a late route and an unsafe reply never navigates',async()=>{
  const routes=[];let finish,signal;
  const draft=createHomeFigmaDraft({
    native:{createDraft:async()=>({url:file().url,fileKey:'realFile'})},origin:'http://127.0.0.1:4317',isHome:()=>true,navigate:route=>routes.push(route),onChange:()=>{},
    request:async(_url,options)=>{signal=options.signal;return new Promise(resolve=>{finish=resolve;});},
  });
  const pending=draft.start();await settle();draft.cancel();assert.equal(signal.aborted,true);
  finish(Response.json({projectId:3,route:'/aicode-v2?id=3&mode=spark&autoOpenFigma=true'}));await pending;
  const retry=draft.start();await settle();finish(Response.json({projectId:3,route:'https://external.test/aicode-v2?id=3&autoOpenFigma=true'}));await retry;
  assert.deepEqual(routes,[]);assert.equal(draft.snapshot().canResume,true);
});

test('returning Home offers the draft completed during a renderer change without opening it unasked',async()=>{
  const events=[],routes=[],requests=[];
  let nativeCalls=0,completeDraft,firstHome=true;
  const creating=new Promise(resolve=>{completeDraft=resolve;});
  const native={createDraft:()=>{nativeCalls++;return creating;},getPendingDraft:()=>creating};
  const route='/aicode-v2?id=3&mode=spark&autoOpenFigma=true';
  const options={
    native,origin:'http://127.0.0.1:4317',navigate:next=>routes.push(next),onChange:state=>events.push(state),
    request:async(url,request)=>{requests.push({url,request});return Response.json({projectId:3,route});},
  };
  const first=createHomeFigmaDraft({...options,isHome:()=>firstHome});
  const started=first.start();
  firstHome=false;
  first.cancel();

  const returned=createHomeFigmaDraft({...options,isHome:()=>true});
  const restoring=returned.restore();
  assert.equal(returned.snapshot().phase,'restoring');
  assert.equal(await returned.start(),undefined);
  completeDraft({url:file().url,fileKey:'realFile'});
  await Promise.all([started,restoring]);
  assert.equal(nativeCalls,1);
  assert.deepEqual(routes,[]);
  assert.deepEqual(requests,[]);
  assert.equal(returned.snapshot().canResume,true);
  assert.match(events.at(-1).message,/继续打开/);

  assert.equal(await returned.start(),true);
  assert.equal(nativeCalls,1);
  assert.deepEqual(routes,[route]);
  assert.equal(requests.length,1);
  assert.deepEqual(JSON.parse(requests[0].request.body),{url:desktopFigmaDraftURL({url:file().url,fileKey:'realFile'})});
});

test('returning to the same Home renderer ignores the previous restore after leaving',async()=>{
  const reads=[];
  const draft=createHomeFigmaDraft({
    native:{getPendingDraft:()=>new Promise(resolve=>reads.push(resolve))},
    origin:'http://127.0.0.1:4317',isHome:()=>true,navigate:()=>assert.fail('restore never navigates'),onChange:()=>{},
  });
  const previous=draft.restore();
  draft.cancel();
  const current=draft.restore();
  reads[1](null);
  await current;
  reads[0]({url:file().url,fileKey:'realFile'});
  await previous;
  assert.equal(draft.snapshot().canResume,false);
});

test('the desktop Home keeps native drafts and their pending opens independent of OAuth',async()=>{
  const source=fs.readFileSync(new URL('./home-figma-catalog.js',import.meta.url),'utf8')
    .replace(/^import .*;\n/m,'').replaceAll('export function ','function ');
  const place='http://127.0.0.1:4317',draftsPath='/__local/figma/workspace/drafts',callbacks=new Map(),nodes=new Map();
  function element(){
    const classes=new Set();
    return {children:[],dataset:{},value:'',textContent:'',isConnected:true,
      classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name)},
      setAttribute(name,value){this[name]=value;},replaceChildren(...children){this.children=children;},
      append(...children){this.children.push(...children);},appendChild(child){this.children.push(child);},
      before(child){this.previousSibling=child;},after(){}};
  }
  const get=selector=>{if(!nodes.has(selector))nodes.set(selector,element());return nodes.get(selector);};
  const host={...element(),querySelector:get},reads=[],writes=[],cloudOpens=[],routes=[];
  const local=localDraft('12','realFile','Local Draft'),secondCloud=file('secondFile','Second Cloud');
  let nativeCreates=0;
  const scope={...catalogModel,URL,URLSearchParams,location:new URL(place+'/home'),
    window:{m0LocalDesktop:{isDesktop:true},m0LocalFigma:{async getPendingDraft(){return null;},createDraft(){nativeCreates++;}},open(){assert.fail('Desktop opens in Design');}},
    document:{body:{},querySelector:()=>host,createElement:element,addEventListener(){}},
    addEventListener:(name,callback)=>callbacks.set(name,callback),requestAnimationFrame:fn=>fn(),setInterval:()=>1,clearInterval(){},
    MutationObserver:class{observe(){}},AbortController,AbortSignal,navigate:route=>routes.push(route),
    request(path,options){
      const mocked=path===draftsPath?(options.method==='POST'?writes:reads):path==='/__local/figma/catalog/open'?cloudOpens:null;
      if(mocked)return new Promise(resolve=>mocked.push({options,reply:(value,status=200)=>resolve(Response.json(value,{status}))}));
      assert.match(path,/^\/api\/auth\/figma\/catalog/);
      return Response.json(catalog([file(),secondCloud],'account-a',{refreshAfterMs:60000}));
    },
  };
  runInNewContext(source+'\ninstallHomeFigmaCatalog({request,navigate});',scope);
  const oauth=(authenticated)=>callbacks.get('astrix-figma-session')({detail:{authenticated,accountId:'account-a'}});
  const localGrid=get('.figma-local-draft-grid'),cloudGrid=get('.figma-cloud-catalog-grid'),search=get('input');
  const nativeCreate=get('.catalog-add').previousSibling;
  assert.ok(host.innerHTML.indexOf('data-astrix-local-figma-drafts')<host.innerHTML.indexOf('figma-cloud-catalog-grid'));
  assert.equal(reads[0].options.credentials,'same-origin');
  oauth(false);
  assert.equal(reads[0].options.signal.aborted,false);
  reads[0].reply({drafts:[local]});await settle();
  assert.equal(localGrid.children[0].dataset.draftProjectId,local.projectId);
  assert.match(localGrid.children[0].children[1].children[1].textContent,/本机草稿/);

  oauth(true);await settle();
  assert.equal(cloudGrid.children.length,2);
  assert.ok(cloudGrid.children.every(card=>!card.classList.contains('catalog-native-draft')&&!card.dataset.draftProjectId));
  search.value='  sEcOnD  ';search.oninput();
  assert.equal(localGrid.children.length,0);
  assert.equal(cloudGrid.children.length,1);
  cloudGrid.children[0].onclick();
  assert.equal(JSON.parse(cloudOpens[0].options.body).url.includes('/secondFile/'),true);
  search.value=' local ';search.oninput();
  localGrid.children[0].onclick();
  await nativeCreate.onclick();
  assert.equal(writes.length,0,'local open waits for a pending OAuth card');
  oauth(false);
  assert.equal(cloudOpens[0].options.signal.aborted,true);
  localGrid.children[0].onclick();
  assert.deepEqual(JSON.parse(writes[0].options.body),{projectId:local.projectId,fileKey:local.fileKey});
  oauth(true);await settle();
  search.value='';search.oninput();
  cloudGrid.children[0].onclick();localGrid.children[0].onclick();
  await nativeCreate.onclick();
  assert.equal(cloudOpens.length,1,'OAuth card waits for a pending local open');
  assert.equal(writes.length,1);
  assert.equal(writes[0].options.signal.aborted,false);
  assert.equal(nativeCreates,0);
  cloudOpens[0].reply({route:'/aicode-v2?id=99'});
  writes[0].reply({error:'private diagnostic'},409);
  await settle();
  assert.deepEqual(routes,[]);
  assert.match(get('.figma-local-draft-notice').textContent,/本机草稿.*刷新/);
  const route='/aicode-v2?id=12&mode=spark&autoOpenFigma=true&sessionId=ses_latest';
  localGrid.children[0].onclick();
  writes[1].reply({projectId:'12',route});
  await settle();
  assert.deepEqual(routes,[route]);
});

test('native drafts ignore late list and open responses after Home exit and reject any different project route',async()=>{
  const reads=[],writes=[],routes=[];
  let home=true;
  const {suspend,refresh,open,snapshot}=catalogModel.createLocalFigmaDrafts({
    origin:'http://127.0.0.1:4317',navigate:route=>routes.push(route),isHome:()=>home,onChange(){},
    request(_path,options){return new Promise(resolve=>(options.method==='POST'?writes:reads)
      .push({signal:options.signal,reply:value=>resolve(Response.json(value))}));},
  });
  const oldRead=refresh();
  home=false;suspend();
  assert.equal(reads[0].signal.aborted,true);
  home=true;
  const read=refresh(),draft=localDraft('15');
  reads[1].reply({drafts:[draft,{...localDraft('16'),url:'https://figma.com/design/wrongFile'}]});
  await read;
  reads[0].reply({drafts:[localDraft('13')]});await oldRead;
  assert.deepEqual(snapshot().drafts.map(item=>item.projectId),['15']);
  const wrong=open(draft);
  writes[0].reply({projectId:'15',route:'/aicode-v2?id=16&autoOpenFigma=true'});
  await wrong;
  assert.match(snapshot().openError,/项目不匹配/);
  const stale=open(draft);
  home=false;suspend();
  assert.equal(writes[1].signal.aborted,true);
  assert.deepEqual(snapshot().drafts,[]);
  home=true;
  writes[1].reply({projectId:'15',route:'/aicode-v2?id=15&autoOpenFigma=true'});
  await stale;
  assert.deepEqual(routes,[]);
});

test('the reliable local Vue mount bypasses recovered recent files and is idempotent',()=>{
  const old='Ue.value==="home"&&unref(x)?(openBlock(),createElementBlock("section",_hoisted_35,["enterprise file"])):createCommentVNode("",!0)';
  const next=patchHomeFigmaCatalog(old);assert.equal(patchHomeFigmaCatalog(next),next);assert.throws(()=>patchHomeFigmaCatalog('changed recovered section'));
  const evaluate=new Function('window','x','return '+next.replaceAll('Ue.value','"home"').replaceAll('unref(x)','x').replaceAll('openBlock()','0').replaceAll('_hoisted_35','{}').replaceAll('createCommentVNode("",!0)','null').replaceAll('createElementBlock','make'));
  globalThis.make=(_tag,attrs,children)=>({attrs,children});
  try{const local=evaluate({__M0_LOCAL_RUNTIME__:true},false);assert.ok(Object.hasOwn(local.attrs,'data-astrix-figma-catalog'));assert.equal(local.children,undefined);const original=evaluate({},true);assert.deepEqual(original.children,['enterprise file']);}finally{delete globalThis.make;}
});

test('full and refresh preparation install catalog files, stylesheet and native-fetch module import',()=>{
  const prepare=fs.readFileSync(new URL('./prepare-frontend.mjs',import.meta.url),'utf8'),runtime=fs.readFileSync(new URL('./local-runtime.js',import.meta.url),'utf8');
  for(const file of ['home-figma-catalog.js','figma-catalog-model.mjs','home-figma-catalog.css'])assert.ok(prepare.split(file).length>=3,file);
  assert.match(prepare,/patchHomeFigmaCatalog\(updated\)/);assert.match(prepare,/patchHomeFigmaCatalog\(text\)/);assert.match(runtime,/installHomeFigmaCatalog\(\{request:nativeFetch\}\)/);
});
