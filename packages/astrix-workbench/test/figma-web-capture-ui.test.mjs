import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';
import * as captureVector from '../../../网页端/workbench/frontend-tools/web-capture-vector.mjs';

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
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'')
  .replace("import('./web-capture-vector.mjs')",'Promise.resolve(captureVector)');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture({embedded=false,holdCancel=false}={}){
  const elements=new Map(),listeners=new Map(),measures=[],cancelled=[],cancelAcks=[],reads=[],regions=[],writes=[],commands=[];
  function createElement(tag){
    const element={tag,textContent:'',value:'',style:{},dataset:{},children:[],clientWidth:642,
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      getBoundingClientRect(){
        const viewport=get('figma-web-capture-viewport');
        return {left:100-(viewport.scrollLeft||0),top:100-(viewport.scrollTop||0),
          width:parseFloat(this.style.width),height:parseFloat(this.style.height)};
      },
      setPointerCapture(id){this.captured=id;},hasPointerCapture(id){return this.captured===id;},releasePointerCapture(){this.captured=null;},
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
  const scope={window,parent,location,URL,URLSearchParams,AbortController,AbortSignal,...figmaFilePath,captureVector,
    crypto:{randomUUID},Option:class {},CustomEvent:class {},addEventListener(type,fn){listeners.set(type,fn);},dispatchEvent(){},
    setTimeout:()=>0,clearTimeout(){},
    document:{getElementById:get,createElement,querySelectorAll:()=>[],querySelector:()=>[...elements.values()].find(element=>element.open)},
    fetch(url,options){
      const route=new URL(url,location);
      assert.equal(route.searchParams.get('projectId'),projectId);
      const queue=route.pathname==='/__local/figma/web-capture/preview'?reads:
        route.pathname==='/__local/figma/web-capture/region'?regions:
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
globalThis.openFile=key=>setTargetURL('https://www.figma.com/design/'+key);
openFile('${fileKey}');
globalThis.bridgePage=(pageId,ids=[],supportsLayoutImages=false,supportsLayoutVectors=false,supportsLayoutGif=false)=>{
  state.online=true;
  state.sessionId='${sessionId}';
  state.sessions=[{sessionId:state.sessionId,fileKey:state.fileKey,online:true}];
  state.selection={pageId,pageName:'验收页面',revision:(state.selection?.revision||0)+1,supportsLayoutImages,supportsLayoutVectors,supportsLayoutGif,
    nodes:ids.map(id=>({id,name:'现有图层',type:'FRAME'}))};
  renderSelection();
};
globalThis.nativePage=(readOnly=false)=>{
  state.online=false;
  state.native=true;
  state.url='https://www.figma.com/design/${fileKey}?node-id=1-1';
  state.host={available:true,projectId:'${projectId}',mode:'remote-figma-web',url:state.url,fileKey:state.fileKey,nodeId:'1:1'};
  nativeProbe={...nativeLocation(state.url,state.fileKey),context:{source:'native-link',projectId:'${projectId}',fileKey:state.fileKey,
    url:state.url,targetKind:'page',pageId:'1:1',pageName:'验收页面',targetNodeIds:[],nodes:[],readOnly}};
  renderSelection();
};`,scope);
  scope.bridgePage(pageId);
  const open=async()=>{
    if(embedded){send('open-web-capture',{});await tick();}
    else await get('open-web-capture').onclick();
    get('figma-web-capture-url').value='https://example.com/start';
  };
  return {get,measures,cancelled,cancelAcks,reads,regions,writes,commands,open,
    bridgePage:scope.bridgePage,nativePage:scope.nativePage,openFile:scope.openFile,
    submit:()=>get('figma-web-capture-form').onsubmit({preventDefault(){}}),
    import:()=>get('figma-web-capture-import').onclick()};
}

test('the Design entry renders inert nested layers, imports once and locates the confirmed root frame',async()=>{
  const f=fixture({embedded:true});
  await f.open();
  assert.equal(f.get('figma-web-capture-dialog').open,true);
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  assert.equal(f.get('figma-web-capture-images').disabled,true);
  const loading=f.submit();
  const measure=f.measures[0];
  assert.match(measure.id,/^[\da-f-]{36}$/);
  assert.equal(measure.width,1280);
  assert.equal(measure.url,'https://example.com/start');
  assert.equal(measure.includeImages,undefined);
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

test('a capable Bridge previews image bytes locally and requires the Figma image receipt',async()=>{
  const f=fixture();
  f.bridgePage(pageId,[],true);
  await f.open();
  const option=f.get('figma-web-capture-images');
  assert.equal(option.disabled,false);
  assert.equal(option.checked,true);
  assert.doesNotMatch(f.get('figma-web-capture-image-note').textContent,/GIF/);
  const asset={id:'1'.repeat(64),contentType:'image/png',width:1,height:1,
    base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC'};
  const picture={type:'RECTANGLE',name:'Illustration',x:10,y:40,width:160,height:100,imageId:asset.id,imageScaleMode:'FIT'};
  const measured={...capture,images:[asset],nodes:[capture.nodes[0],picture]};
  const loading=f.submit();
  assert.equal(f.measures[0].includeImages,true);
  assert.equal(f.measures[0].includeGif,undefined);
  f.measures[0].reply(measured);
  await tick();
  f.reads[0].reply(preview({...measured,totalLayers:4}));
  await loading;
  const image=f.get('figma-web-capture-viewport').children[0].children[1].children[0];
  assert.equal(image.tag,'img');
  assert.equal(image.src,`data:image/png;base64,${asset.base64}`);
  assert.equal(image.style.objectFit,'contain');
  const writing=f.import();
  f.writes[0].reply({...receipt,nodes:[...receipt.nodes,{id:'9:4',name:picture.name,type:'RECTANGLE',imageId:asset.id,imageScaleMode:'FIT'}]});
  await writing;
  assert.match(f.get('figma-web-capture-feedback').textContent,/未收到与当前导入目标匹配的图层回执/);
  assert.equal(f.get('figma-web-capture-locate').hidden,true);

  option.checked=false;
  option.oninput();
  const retry=f.submit();
  assert.equal(f.measures[1].includeImages,undefined);
  f.measures[1].reply(capture);
  await tick();
  f.reads[1].reply(preview());
  await retry;
  assert.equal(f.get('figma-web-capture-import').disabled,false);
});

test('GIF capability enables original animated bytes in the full and cropped capture previews',async()=>{
  const f=fixture();
  f.bridgePage(pageId,[],true,false,true);
  await f.open();
  assert.match(f.get('figma-web-capture-image-note').textContent,/GIF（保留原始动图）/);
  const base64='R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQABQAAACwAAAAAAQABAAACAkQBACH5BAAFAAAALAAAAAABAAEAAAICTAEAOw==';
  const asset={id:createHash('sha256').update(Buffer.from(base64,'base64')).digest('hex'),contentType:'image/gif',width:1,height:1,base64};
  const picture={type:'RECTANGLE',name:'Animated illustration',x:10,y:40,width:160,height:100,imageId:asset.id,imageScaleMode:'FILL'};
  const measured={...capture,images:[asset],nodes:[picture]};
  const loading=f.submit();
  assert.equal(f.measures[0].includeImages,true);
  assert.equal(f.measures[0].includeGif,true);
  f.measures[0].reply(measured);
  await tick();
  f.reads[0].reply(preview({...measured,totalLayers:2}));
  await loading;
  const full=f.get('figma-web-capture-viewport').children[0].children[0].children[0];
  assert.equal(full.src,`data:image/gif;base64,${base64}`);
  assert.equal(full.style.objectFit,'cover');

  const form=f.get('figma-web-capture-region-form'),region={x:12,y:42,width:8,height:8};
  f.get('figma-web-capture-region-mode').onclick();
  for(const [field,value] of Object.entries(region))f.get('figma-web-capture-region-'+field).value=String(value);
  form.oninput();
  const pending=form.onsubmit({preventDefault(){}});
  assert.deepEqual(f.regions[0].body,{previewId:'approved-preview',region});
  f.regions[0].reply(regionPreview(region,{images:[asset],nodes:[{...picture,x:-2,y:-2}]}));
  await pending;
  const regionLayer=f.get('figma-web-capture-region-viewport').children[0].children[0];
  assert.equal(regionLayer.style.left,'-2px');
  assert.equal(regionLayer.children[0].src,full.src);
  assert.equal(regionLayer.children[0].style.objectFit,'cover');
  const writing=f.import();
  assert.deepEqual(f.writes[0].body,{previewId:'region-approved'});
  f.writes[0].reply({...receipt,nodes:[receipt.nodes[0],{id:'9:2',name:picture.name,type:'RECTANGLE',
    imageId:asset.id,imageScaleMode:picture.imageScaleMode,imageHash:'figma-image-hash'}]});
  await writing;
  assert.match(f.get('figma-web-capture-feedback').textContent,/Figma 已确认.*1 个图片图层/);

  const option=f.get('figma-web-capture-images');
  option.checked=false;
  option.oninput();
  const disabled=f.submit();
  assert.equal(f.measures[1].includeImages,undefined);
  assert.equal(f.measures[1].includeGif,undefined);
  f.measures[1].reply(capture);
  await tick();
  f.reads[1].reply(preview());
  await disabled;
});

function captureIcon(){
  const node={type:'FRAME',name:'SVG Icon',x:10,y:40,width:24,height:24,vector:{viewBox:[0,0,24,24],
    children:[{tag:'path',attrs:{d:'M 2 2 L 22 22',stroke:'#0044aa'}}]}};
  const svg=captureVector.serializeCaptureVector(node.vector,node);
  return {...node,vectorId:createHash('sha256').update(svg).digest('hex')};
}

test('SVG preview uses an inert image and requires a vector ID at the exact layer with an editable child',async()=>{
  const f=fixture();
  f.bridgePage(pageId,[],true,true);
  await f.open();
  const option=f.get('figma-web-capture-images');
  assert.equal(option.disabled,false);
  assert.equal(option.checked,true);
  assert.match(f.get('figma-web-capture-image-note').textContent,/PNG、JPEG.*SVG.*可编辑/);
  const icon=captureIcon();
  const screenshot={...capture,nodes:[capture.nodes[0],icon]};
  const iconReceipt={id:'9:4',type:'FRAME',name:icon.name,vectorId:icon.vectorId,vectorNodeCount:1};
  const cases=[
    {...receipt,nodes:[...receipt.nodes,{...iconReceipt,vectorId:'0'.repeat(64)}]},
    {...receipt,nodes:[...receipt.nodes,{...iconReceipt,vectorNodeCount:0}]},
    {...receipt,nodes:[receipt.nodes[0],iconReceipt,receipt.nodes[1],receipt.nodes[2]]},
    {...receipt,nodes:[...receipt.nodes,iconReceipt]},
  ];
  for(const [index,result] of cases.entries()){
    const loading=f.submit();
    assert.equal(f.measures[index].includeImages,true);
    assert.equal(f.measures[index].includeVectors,true);
    f.measures[index].reply(screenshot);
    await tick();
    f.reads[index].reply(preview({...screenshot,totalLayers:4}));
    await loading;
    const viewport=f.get('figma-web-capture-viewport'),zoom=f.get('figma-web-capture-zoom');
    const layer=viewport.children[0].children[1],image=layer.children[0];
    assert.equal(image.tag,'img');
    assert.equal(image.draggable,false);
    assert.equal(decodeURIComponent(image.src.split(',')[1]),captureVector.serializeCaptureVector(icon.vector,icon));
    assert.equal(layer.style.width,'12px');
    zoom.value='2';
    zoom.onchange();
    assert.equal(viewport.children[0].children[1].children[0].src,image.src);
    assert.equal(viewport.children[0].children[1].style.width,'48px');

    const writing=f.import();
    f.writes[index].reply(result);
    await writing;
    const feedback=f.get('figma-web-capture-feedback').textContent;
    if(index<cases.length-1){
      assert.match(feedback,/未收到与当前导入目标匹配的图层回执/);
      assert.equal(f.get('figma-web-capture-locate').hidden,true);
    }else{
      assert.match(feedback,/Figma 已确认.*1 个可编辑 SVG/);
      assert.equal(f.get('figma-web-capture-locate').hidden,false);
    }
  }

  option.checked=false;
  option.oninput();
  const optOut=f.submit();
  assert.equal(f.measures.at(-1).includeImages,undefined);
  assert.equal(f.measures.at(-1).includeVectors,undefined);
  f.measures.at(-1).reply(capture);
  await tick();
  f.reads.at(-1).reply(preview());
  await optOut;
});

test('a vector-only Bridge prepares a new inert SVG preview when cropping, keeping its original dimensions',async()=>{
  const f=fixture();
  f.bridgePage(pageId,[],false,true);
  await f.open();
  const icon=captureIcon();
  const loading=f.submit();
  const measure=f.measures[0];
  assert.equal(measure.includeImages,undefined);
  assert.equal(measure.includeVectors,true);
  measure.reply({...capture,nodes:[icon]});
  await tick();
  f.reads[0].reply(preview({nodes:[icon],totalLayers:2}));
  await loading;
  const form=f.get('figma-web-capture-region-form');
  const region={x:12,y:42,width:8,height:8};
  f.get('figma-web-capture-region-mode').onclick();
  for(const [field,value] of Object.entries(region))f.get('figma-web-capture-region-'+field).value=String(value);
  form.oninput();
  const pending=form.onsubmit({preventDefault(){}});
  assert.deepEqual(f.regions[0].body,{previewId:'approved-preview',region});
  f.regions[0].reply(regionPreview(region,{nodes:[{...icon,x:-2,y:-2}]}));
  await pending;
  const layer=f.get('figma-web-capture-region-viewport').children[0].children[0];
  assert.equal(layer.style.left,'-2px');
  assert.equal(layer.style.width,'24px');
  assert.equal(layer.children[0].tag,'img');
  assert.equal(f.get('figma-web-capture-import').disabled,false);
  const writing=f.import();
  assert.deepEqual(f.writes[0].body,{previewId:'region-approved'});
  f.writes[0].reply({...receipt,nodes:[receipt.nodes[0],{id:'9:2',type:'FRAME',name:icon.name,
    vectorId:icon.vectorId,vectorNodeCount:1}]});
  await writing;
  assert.match(f.get('figma-web-capture-feedback').textContent,/Figma 已确认.*1 个可编辑 SVG/);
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

async function openFullPreview(f){
  await f.open();
  const loading=f.submit();
  f.measures[0].reply(capture);
  await tick();
  f.reads[0].reply(preview());
  await loading;
}

function regionPreview(region,overrides={}){
  return preview({id:'region-approved',region,width:region.width,height:region.height,totalLayers:2,
    nodes:[{type:'RECTANGLE',name:'Selected block',x:0,y:0,width:region.width,height:region.height,fill:'#2467e8'}],...overrides});
}

test('dragging on a zoomed and scrolled preview submits original CSS pixels and imports only the approved crop',async()=>{
  const f=fixture();
  await openFullPreview(f);
  f.get('figma-web-capture-region-mode').onclick();
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  const viewport=f.get('figma-web-capture-viewport'),zoom=f.get('figma-web-capture-zoom');
  zoom.value='2';zoom.onchange();
  viewport.scrollTop=490;
  viewport.scrollLeft=200;
  const stage=viewport.children[0],outline=stage.children.at(-1);
  assert.equal(stage.style.width,'2560px');
  const pointer=(clientX,clientY)=>({clientX,clientY,button:0,pointerId:1,isPrimary:true,preventDefault(){}});
  stage.onpointerdown(pointer(240,230));
  viewport.scrollTop=500;
  viewport.onscroll();
  stage.onpointermove(pointer(160,140));
  assert.equal(outline.hidden,false);
  assert.equal(outline.style.left,'10.15625%');
  const pending=stage.onpointerup(pointer(160,140));
  const region={x:130,y:270,width:40,height:40};
  assert.deepEqual(f.regions[0].body,{previewId:'approved-preview',region});
  assert.equal(f.get('figma-web-capture-import').disabled,true);
  await f.import();
  assert.equal(f.writes.length,0);

  f.regions[0].reply(regionPreview(region));
  await pending;
  assert.equal(outline.dataset.approved,'true');
  assert.equal(f.get('figma-web-capture-region-output').hidden,false);
  assert.match(f.get('figma-web-capture-region-meta').textContent,/40 × 40 px.*2 个图层/);
  assert.equal(f.get('figma-web-capture-region-viewport').children[0].children[0].style.width,'40px');
  const writing=f.import();
  f.get('figma-web-capture-full-mode').onclick();
  await f.import();
  assert.deepEqual(f.writes.map(write=>write.body),[{previewId:'region-approved'}]);
  assert.equal(f.get('figma-web-capture-region-x').disabled,true);
  f.writes[0].reply({...receipt,nodes:[receipt.nodes[0],{id:'9:2',name:'Selected block',type:'RECTANGLE'}]});
  await writing;
  assert.match(f.get('figma-web-capture-feedback').textContent,/Figma 已确认.*2 个图层/);
  assert.equal(f.get('figma-web-capture-import').disabled,true);
});

test('numeric regions retain the full preview when switching modes and reject stale or mismatched results',async()=>{
  const f=fixture();
  await openFullPreview(f);
  const regionMode=f.get('figma-web-capture-region-mode');
  const fullMode=f.get('figma-web-capture-full-mode');
  const form=f.get('figma-web-capture-region-form');
  const setBox=box=>{
    for(const [key,value] of Object.entries(box))f.get(`figma-web-capture-region-${key}`).value=String(value);
    form.oninput();
  };
  const submitBox=()=>form.onsubmit({preventDefault(){}});
  regionMode.onclick();
  setBox({x:1280,y:0,width:1,height:1});
  assert.equal(f.get('figma-web-capture-region-preview').disabled,true);
  await submitBox();
  assert.equal(f.regions.length,0);

  const region={x:0,y:0,width:1,height:1};
  setBox(region);
  const stale=submitBox();
  assert.deepEqual(f.regions[0].body,{previewId:'approved-preview',region});
  fullMode.onclick();
  assert.equal(f.regions[0].signal.aborted,true);
  assert.equal(f.get('figma-web-capture-import').disabled,false);
  f.regions[0].reply(regionPreview(region));
  await stale;
  assert.equal(f.get('figma-web-capture-region-output').hidden,true);

  regionMode.onclick();
  const wrong=submitBox();
  assert.deepEqual(f.regions[1].body,{previewId:'approved-preview',region});
  f.regions[1].reply(regionPreview({...region,y:1}));
  await wrong;
  assert.match(f.get('figma-web-capture-feedback').textContent,/不匹配/);
  assert.equal(f.get('figma-web-capture-import').disabled,true);

  const switched=submitBox();
  f.openFile('NextCaptureFile456');
  assert.equal(f.regions[2].signal.aborted,true);
  f.regions[2].reply(regionPreview(region));
  await switched;
  assert.equal(f.get('figma-web-capture-output').hidden,true);
  assert.equal(f.get('figma-web-capture-region-x').value,'');
  assert.equal(f.get('figma-web-capture-import').disabled,true);
});
