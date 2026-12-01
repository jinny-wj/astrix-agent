import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {parseFigmaFilePath} from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import \{parseFigmaFilePath\} from .*;\n/m,'');
const fileKey='PrototypeFixture123';
const fileURL='https://www.figma.com/design/'+fileKey;
const sessionId='fixture-session';
const sourceNode={id:'1:2',name:'开始按钮',type:'RECTANGLE',supports:{prototype:true}};
const frames=[{id:'1:3',name:'详情页',type:'FRAME'},{id:'1:4',name:'完成页',type:'FRAME'}];

function fixture(extraSupports={}, {embedded=false}={}){
  const elements=new Map(),requests=[],commandRoutes=[],bridgeReads=[],hostRequests=[];
  const selected={...sourceNode,supports:{...sourceNode.supports,...extraSupports}};
  let content,selection={pageId:'0:1',revision:5,nodes:[selected]};
  let statusResponse;
  const window={},location=new URL('http://localhost:4317/figma-workspace.html?projectId=12');
  const parent=embedded?{postMessage(message){if(message.type==='host-request')hostRequests.push(message.payload);}}:window;
  const scope={
    window,parent,location,URL,URLSearchParams,structuredClone,parseFigmaFilePath,AbortController,AbortSignal,
    Option:class {constructor(text,value){this.text=text;this.value=value;}},
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{
          dataset:{},classList:{toggle(){}},showModal(){this.open=true;},
          replaceChildren(...items){this.items=items;this.value=items[0]?.value||'';},
        });
        return elements.get(id);
      },
      createElement:tag=>({tag,textContent:''}),
      querySelectorAll:()=>[],
    },
    fetch(url,options){
      const parsed=new URL(url,location),route=parsed.pathname.split('/').at(-1);
      if(route==='session')return Response.json({configured:false,authenticated:false});
      if(route==='commands'||route==='manual-commands'){
        requests.push(JSON.parse(options.body));
        commandRoutes.push(route);
        return Response.json({commandId:'fixture-command'});
      }
      if(route==='fixture-command')return Response.json({result:{ok:true,fileKey,sessionId,data:{content}}});
      if(route==='status'){
        const request={fileKey:parsed.searchParams.get('fileKey'),signal:options.signal};
        bridgeReads.push(request);
        return statusResponse?.(request)??Response.json({sessions:[{fileKey,sessionId,online:true,selection:{...selection,fileKey,sessionId}}]});
      }
      assert.fail('Unexpected route '+route);
    },
    setTimeout:()=>0,clearTimeout(){},addEventListener(){},dispatchEvent(){},CustomEvent:class {},
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
    state.ready=true;
    if(parent!==window){
      state.native=true;
      setTargetURL(${JSON.stringify(fileURL)});
      savedURL=state.url;
    }
    state.fileKey='PrototypeFixture123';
    state.sessionId='fixture-session';
    state.sessions=[{fileKey:state.fileKey,sessionId:state.sessionId,online:true}];
    state.online=true;
    globalThis.updateSelection=selection=>{state.selection=selection;renderSelection();};
    globalThis.serviceStatus=applyDesktopServiceStatus;
    globalThis.readToolContext=context;
    globalThis.refreshBridge=poll;
    globalThis.openFile=key=>setTargetURL('https://www.figma.com/design/'+key);
    globalThis.updateHost=updateHostStatus;
  `,scope);
  scope.updateSelection(selection);
  return {
    elements,requests,commandRoutes,bridgeReads,hostRequests,
    receipt(value){content={source:selected,pageId:'0:1',...value};},
    select(nodes){selection={...selection,revision:selection.revision+1,nodes};scope.updateSelection(selection);},
    serviceStatus:scope.serviceStatus,
    readToolContext:scope.readToolContext,
    refreshBridge:scope.refreshBridge,
    openFile:scope.openFile,
    updateHost:scope.updateHost,
    setStatus(respond){statusResponse=respond;},
  };
}

function onlineSession(key,id,node){
  return {fileKey:key,sessionId:id,online:true,selection:{fileKey:key,sessionId:id,pageId:'0:1',revision:1,nodes:[{...sourceNode,id:node}]}};
}

test('switching drafts cancels a stalled read and ignores its late reply after the new selection is ready',async()=>{
  const f=fixture(),next='NewDraft456';
  let completeOld;
  f.setStatus(request=>request.fileKey===fileKey
    ? new Promise(resolve=>{completeOld=resolve;})
    : Response.json({sessions:[onlineSession(next,'new-session','1:8')]}));
  const loadingOld=f.refreshBridge();
  f.openFile(next);
  assert.equal(f.bridgeReads[0].signal.aborted,true);
  assert.equal(f.readToolContext().fileKey,'');
  await f.refreshBridge();
  assert.equal(f.bridgeReads[1].fileKey,next);
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:8']);
  completeOld(Response.json({sessions:[onlineSession(fileKey,sessionId,'1:2')]}));
  await loadingOld;
  assert.equal(f.readToolContext().fileKey,next);
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:8']);
  assert.equal(f.bridgeReads.length,2);
});

test('same-file plugin sessions require a choice and immediately clear the old context on change',async()=>{
  const f=fixture(),next='NewDraft456',select=f.elements.get('session-select');
  const response=()=>Response.json({sessions:[onlineSession(next,'session-one','1:7'),onlineSession(next,'session-two','1:8')]});
  f.openFile(next);
  f.setStatus(response);
  await f.refreshBridge();
  assert.equal(f.elements.get('edit-selection').disabled,true);
  assert.equal(select.value,'');
  assert.equal(select.hidden,false);
  assert.match(f.elements.get('selection-title').textContent,/请选择当前 Figma 会话/);

  select.value='session-two';
  select.onchange();
  await f.refreshBridge();
  assert.equal(f.readToolContext().sessionId,'session-two');
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:8']);

  select.value='session-one';
  select.onchange();
  assert.equal(f.readToolContext().fileKey,'');
  assert.equal(f.elements.get('edit-selection').disabled,true);
  await f.refreshBridge();
  assert.equal(f.readToolContext().sessionId,'session-one');
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:7']);
});

test('reopening the same draft with a canvas load error preserves its live Bridge selection and pairing',async()=>{
  const f=fixture({}, {embedded:true});
  const pairingId='original-pairing';
  const live={...onlineSession(fileKey,sessionId,'1:2'),pairingId};
  f.setStatus(()=>Response.json({sessions:[live]}));
  await f.refreshBridge();

  await f.elements.get('open-form').onsubmit({preventDefault(){}});
  const [open]=f.hostRequests;
  assert.equal(open.action,'show');
  assert.equal(open.url,fileURL);
  assert.equal(f.elements.get('bridge-status').textContent,'写入插件已连接');
  f.updateHost({available:true,projectId:'12',fileKey,url:fileURL,workspaceOpenId:open.workspaceOpenId,error:'HTTP 403'});
  await f.refreshBridge();
  assert.match(f.elements.get('host-status').textContent,/HTTP 403/);
  assert.equal(f.elements.get('bridge-status').textContent,'写入插件已连接');
  assert.equal(f.readToolContext().sessionId,sessionId);
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:2']);

  f.setStatus(()=>Response.json({sessions:[{...live,online:false}]}));
  await f.refreshBridge();
  assert.equal(f.readToolContext().sessionId,'');
  assert.match(f.elements.get('session-select').items[0].text,/原会话离线/);

  f.setStatus(()=>Response.json({sessions:[
    {...onlineSession(fileKey,'unrelated-session','1:8'),pairingId:'different-pairing'},
    {...onlineSession(fileKey,'resumed-session','1:9'),pairingId},
  ]}));
  await f.refreshBridge();
  assert.equal(f.readToolContext().sessionId,'resumed-session');
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:9']);
});

test('reads one selected prototype source and uses explicit compare-and-swap for add and replacement',async()=>{
  const f=fixture();
  await f.elements.get('edit-selection').onclick();
  assert.equal(f.elements.get('prototype-actions').hidden,false);
  assert.equal(f.elements.get('prototype-action-choice').hidden,true);
  f.receipt({click:{kind:'none'},frames});
  await f.elements.get('prototype-refresh').onclick();
  assert.deepEqual(f.requests[0],{
    projectId:'12',fileKey,sessionId,selectionRevision:5,type:'get-prototype-links',nodeId:'1:2',pageId:'0:1',
  });
  const select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  assert.deepEqual(select.items.slice(1).map(option=>option.value),['1:3','1:4']);
  assert.equal(save.disabled,true);
  select.value='1:3';select.onchange();
  assert.equal(save.disabled,false);

  f.receipt({destination:frames[0],changed:true,trigger:'ON_CLICK',navigation:'NAVIGATE'});
  await save.onclick();
  assert.deepEqual(f.requests[1],{
    ...f.requests[0],type:'set-prototype-link',destinationId:'1:3',expectedClickDestinationId:null,
  });
  assert.match(f.elements.get('prototype-feedback').textContent,/Figma 已确认/);
  assert.match(f.elements.get('prototype-current').textContent,/详情页/);
  assert.equal(save.textContent,'替换点击跳转');

  select.value='1:4';select.onchange();
  f.receipt({destination:frames[1],changed:true,trigger:'ON_CLICK',navigation:'NAVIGATE'});
  await save.onclick();
  assert.equal(f.requests[2].expectedClickDestinationId,'1:3');
  assert.equal(f.requests[2].destinationId,'1:4');
  assert.deepEqual(f.commandRoutes,['commands','manual-commands','manual-commands']);
});

test('an updated Bridge exposes overlay and back with the whole previous action as the replacement condition',async()=>{
  const f=fixture({prototypeActions:true});
  await f.elements.get('edit-selection').onclick();
  f.receipt({click:{kind:'simple',action:'NAVIGATE',destinationId:'1:3'},frames});
  await f.elements.get('prototype-refresh').onclick();
  assert.equal(f.elements.get('prototype-action-choice').hidden,false);
  const action=f.elements.get('prototype-action'),select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  action.value='OVERLAY';select.value='1:3';action.onchange();
  assert.equal(save.disabled,false);
  f.receipt({destination:frames[0],changed:true,trigger:'ON_CLICK',navigation:'OVERLAY',action:'OVERLAY'});
  await save.onclick();
  assert.deepEqual(f.requests[1],{
    ...f.requests[0],type:'set-prototype-link',action:'OVERLAY',destinationId:'1:3',
    expectedClickAction:{action:'NAVIGATE',destinationId:'1:3'},
  });
  assert.match(f.elements.get('prototype-current').textContent,/打开浮层/);

  action.value='BACK';action.onchange();
  assert.equal(select.hidden,true);
  assert.equal(save.disabled,false);
  f.receipt({destination:null,changed:true,trigger:'ON_CLICK',navigation:null,action:'BACK'});
  await save.onclick();
  assert.deepEqual(f.requests[2],{
    ...f.requests[0],type:'set-prototype-link',action:'BACK',expectedClickAction:{action:'OVERLAY',destinationId:'1:3'},
  });
  assert.match(f.elements.get('prototype-feedback').textContent,/确认写入返回上一屏/);
});

test('annotation panel reads existing notes and only shows append success for the exact saved label',async()=>{
  const f=fixture({annotations:true});
  await f.elements.get('edit-selection').onclick();
  assert.equal(f.elements.get('annotation-actions').hidden,false);
  const prior={labelMarkdown:'<b>现有 Markdown</b>'};
  f.receipt({annotations:[prior],total:1});
  await f.elements.get('annotation-refresh').onclick();
  assert.equal(f.requests[0].type,'get-annotations');
  assert.equal(f.elements.get('annotation-list').items[0].textContent,prior.labelMarkdown);
  const textbox=f.elements.get('annotation-label'),append=f.elements.get('annotation-append'),label='输入错误时显示提示';
  textbox.value=' '+label+' ';textbox.oninput();
  assert.equal(append.disabled,false);

  f.receipt({annotations:[prior],total:1,annotation:{label:'不匹配'},changed:true});
  await append.onclick();
  assert.match(f.elements.get('annotation-feedback').textContent,/尚未确认/);
  assert.notEqual(textbox.value,'');

  const annotation={label};
  f.receipt({annotations:[prior,annotation],total:2,annotation,changed:true});
  await append.onclick();
  assert.deepEqual(f.requests[2],{...f.requests[0],type:'append-annotation',label});
  assert.match(f.elements.get('annotation-feedback').textContent,/已确认添加标注/);
  assert.equal(textbox.value,'');
  assert.equal(f.elements.get('annotation-list').items[1].textContent,label);
  assert.deepEqual(f.commandRoutes,['commands','manual-commands','manual-commands']);
});

test('manual layer edits use the current page and manual route, while export keeps the read route',async()=>{
  const f=fixture();
  await f.elements.get('edit-selection').onclick();
  f.elements.set('fill-value',{value:'#336699'});
  f.elements.get('apply-fill').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.commandRoutes,['manual-commands']);
  assert.deepEqual(f.requests[0],{projectId:'12',fileKey,sessionId,selectionRevision:5,pageId:'0:1',
    type:'patch-nodes',executionMode:'atomic',targets:[{nodeId:'1:2',expectedType:'RECTANGLE',
      patches:[{kind:'set-fill-color',color:{r:0.2,g:0.4,b:0.6,a:1}}]}]});
  assert.match(f.elements.get('notice').textContent,/已收到插件真实执行回执/);
  f.elements.get('export-json').onclick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.commandRoutes,['manual-commands','commands']);
  assert.equal(f.requests[1].type,'export-node');
});

test('backend outage clears old Figma scope and disables edits until a fresh Bridge read',async()=>{
  const f=fixture({annotations:true});
  await f.elements.get('edit-selection').onclick();
  f.serviceStatus({state:'recovering'});
  assert.equal(f.readToolContext().targetNodeIds.length,0);
  assert.equal(f.elements.get('edit-selection').disabled,true);
  assert.equal(f.elements.get('refresh-selection').disabled,true);
  assert.equal(f.elements.get('annotation-actions').hidden,true);
  assert.match(f.elements.get('bridge-status').textContent,/恢复本地连接/);
  f.serviceStatus({state:'failed'});
  assert.match(f.elements.get('bridge-status').textContent,/本地服务不可用/);
  f.serviceStatus({state:'ready'});
  assert.equal(f.readToolContext().targetNodeIds.length,0);
  for(let step=0;step<4;step++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:2']);
});

test('blocks complex click replacement and invalidates the editor when the source selection changes',async()=>{
  const f=fixture();
  await f.elements.get('edit-selection').onclick();
  f.receipt({click:{kind:'complex'},frames});
  await f.elements.get('prototype-refresh').onclick();
  const select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  select.value='1:3';select.onchange();
  assert.equal(save.disabled,true);
  await save.onclick();
  assert.equal(f.requests.length,1);
  assert.match(f.elements.get('prototype-current').textContent,/已有复杂点击交互/);

  f.select([{...sourceNode,id:'1:9'}]);
  assert.equal(f.elements.get('prototype-actions').hidden,true);
  await f.elements.get('prototype-refresh').onclick();
  assert.equal(f.requests.length,1);
});
