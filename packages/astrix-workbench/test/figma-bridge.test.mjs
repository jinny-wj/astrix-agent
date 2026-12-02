import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import * as zlib from 'node:zlib';
import {createPluginHarness as plugin,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';
import {createFigmaBridge,normalizeLayoutNodes} from '../../../网页端/workbench/server/figma-bridge.mjs';
import {captureImageAssetFromBytes} from '../../../网页端/workbench/server/web-capture-images.mjs';
import {serializeCaptureVector} from '../../../网页端/workbench/frontend-tools/web-capture-vector.mjs';

const FILE='FigmaFile_123',OTHER='OtherFile_456',SESSION='figma-session-one';
const selected={id:'1:1',name:'Text',type:'TEXT',supports:{text:true,fill:true,resize:true},characters:'Initial'};
function snapshot(fileKey=FILE,sessionId=SESSION,revision=1){return {fileKey,sessionId,revision,documentName:'Fixture',pageId:'0:1',pageName:'Page',nodes:[selected]};}
async function fixture(t,options={}){
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'m0-figma-bridge-')),projects=new Map([['1',{id:1,projectPath:path.join(dataDir,'project-one')}],['2',{id:2,projectPath:path.join(dataDir,'project-two')}]]);for(const project of projects.values())await fs.mkdir(project.projectPath);
  const config={dataDir,port:4888,resolveProject:id=>projects.get(String(id)),...options};let service=createFigmaBridge(config);
  const server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://127.0.0.1'))){res.statusCode=404;res.end();}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{service.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(dataDir,{recursive:true,force:true});});
  async function request(route,body,{plugin=false,token,method=body?'POST':'GET',headers={}}={}){const response=await fetch(origin+'/__local/figma/bridge/'+route,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(plugin?{origin:'null'}:{}),...(token?{authorization:'Bearer '+token}:{}),...headers},body:body?JSON.stringify(body):undefined});return {status:response.status,data:response.status===204?null:await response.json(),headers:response.headers};}
  async function pair({fileKey=FILE,sessionId=SESSION,projectId=1,selection=snapshot(fileKey,sessionId)}={}){const created=await request('pair',{action:'create',projectId});assert.equal(created.status,200,JSON.stringify(created.data));const paired=await request('pair',{code:created.data.code,fileKey,sessionId},{plugin:true});assert.equal(paired.status,200);assert.equal((await request('selection',{fileKey,sessionId,snapshot:selection},{plugin:true,token:paired.data.token})).status,200);return paired.data;}
  const command=(input={})=>request('commands',{projectId:1,fileKey:FILE,sessionId:SESSION,type:'patch-nodes',selectionRevision:1,targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'Changed'}]}],...input});
  const pull=pair=>request('pull?'+new URLSearchParams({fileKey:pair.fileKey,sessionId:pair.sessionId}),undefined,{plugin:true,token:pair.token});
  return {request,pair,command,pull,dataDir,projects,origin,get service(){return service},async restart(){service.close();service=createFigmaBridge(config)}};
}
function receipt(command,values={}){return {id:command.id,ok:true,fileKey:command.fileKey,sessionId:command.sessionId,changedNodeIds:['1:1'],...values};}

async function pullCommand(f,pair){
  for(let attempt=0;attempt<30;attempt++){
    const response=await f.pull(pair);
    assert.equal(response.status,200);
    if(response.data.commands.length)return response.data.commands[0];
    await new Promise(resolve=>setTimeout(resolve,1));
  }
  assert.fail('No Bridge command queued');
}

function geometryInput(snapshot,options={}){
  return {projectId:1,type:'get-authorship-geometry',fileKey:snapshot.fileKey,sessionId:snapshot.sessionId,
    pageId:snapshot.pageId,selectionRevision:snapshot.revision,scope:'page',nodeIds:[],...options};
}

function viewportInput(snapshot,options={}){
  return {projectId:1,type:'get-authorship-viewport',fileKey:snapshot.fileKey,sessionId:snapshot.sessionId,
    pageId:snapshot.pageId,...options};
}

function submitAck(f,pair,result){
  return f.request('ack',{fileKey:pair.fileKey,sessionId:pair.sessionId,results:[result]},{plugin:true,token:pair.token});
}

function manualPatch(state,targets,overrides={}){
  return {projectId:1,fileKey:state.fileKey,sessionId:state.sessionId,pageId:state.pageId,
    selectionRevision:state.revision,type:'patch-nodes',executionMode:'atomic',targets,...overrides};
}

async function refreshBridgeSnapshot(f,p,pair){
  const state=p.snapshot();
  assert.equal((await f.request('selection',{fileKey:state.fileKey,sessionId:state.sessionId,snapshot:state},
    {plugin:true,token:pair.token})).status,200);
  return state;
}

function pngBytes({pad=0,suffix=0}={}){
  const base=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  if(!pad)return base;
  const text=Buffer.concat([Buffer.from(`Fixture ${suffix}\0`),Buffer.alloc(pad,65)]);
  const typeAndData=Buffer.concat([Buffer.from('tEXt'),text]);
  const size=Buffer.alloc(4),crc=Buffer.alloc(4);
  size.writeUInt32BE(text.length);
  crc.writeUInt32BE(zlib.crc32?.(typeAndData)??0);
  return Buffer.concat([base.subarray(0,-12),size,typeAndData,crc,base.subarray(-12)]);
}

function pngAsset(options){
  return captureImageAssetFromBytes(pngBytes(options),'image/png');
}

function imageLayout(assets,rectangles=assets.map(asset=>asset.id)){
  return {type:'create-layout',pageId:'0:1',imageAssets:assets,nodes:[
    {type:'FRAME',name:'网页区域',width:120,height:80,clipsContent:true},
    ...rectangles.map((imageId,index)=>({type:'RECTANGLE',parentIndex:0,name:`网页图片 ${index+1}`,x:index*8,y:0,width:40,height:30,
      cornerRadius:3,imageId,imageScaleMode:index%2?'FIT':'FILL'})),
  ]};
}

const captureVector={viewBox:[-1,0,20,16],children:[
  {tag:'g',attrs:{transform:'translate(1 2)'},children:[
    {tag:'path',attrs:{d:'M0 0L5 0L5 4Z',fill:'#3467ab'}},
  ]},
  {tag:'circle',attrs:{cx:8,cy:7,r:3,fill:'none',stroke:'#0055aa','stroke-width':0.5}},
]};

function vectorLayout(vector=captureVector){
  return [{type:'FRAME',name:'网页布局',width:220,height:140},
    {type:'FRAME',parentIndex:0,name:'网页 SVG',x:25.25,y:11.5,width:42.125,height:24,
      fill:{r:1,g:1,b:1},cornerRadius:9,vector}];
}

test('webpage SVG requires internal authorization, rejects raw input, and enforces capture limits',async t=>{
  const f=await fixture(t),legacy=await f.pair();
  const input={projectId:1,fileKey:FILE,sessionId:legacy.sessionId,selectionRevision:1,pageId:'0:1',
    type:'create-layout',nodes:vectorLayout()};
  await assert.rejects(f.service.execute(input,{allowVectors:true}),/支持网页 SVG/);
  await assert.rejects(f.service.execute(input),error=>error.status===403);
  assert.equal((await f.command({...input,allowVectors:true})).status,403);
  const badVector={...captureVector,children:[{tag:'path',attrs:{d:'M0 0L1 1',href:'https://outside.invalid/logo'}}]};
  assert.throws(()=>normalizeLayoutNodes(vectorLayout(badVector),{allowVectors:true}),/不支持的矢量数据/);
  const raw=vectorLayout();
  const {vector,...safe}=raw[1];
  raw[1]={...safe,vectorSvg:'<svg/>',vectorId:'f'.repeat(64)};
  assert.throws(()=>normalizeLayoutNodes(raw,{allowVectors:true}),error=>error.status===403);
  const container=vectorLayout();
  container.push({type:'RECTANGLE',name:'Not part of SVG',parentIndex:1,width:10,height:10});
  assert.throws(()=>normalizeLayoutNodes(container,{allowVectors:true}),/父容器/);
  const [page,icon]=vectorLayout();
  assert.throws(()=>normalizeLayoutNodes([page,...Array.from({length:13},()=>icon)],{allowVectors:true}),error=>error.status===413);
  const path={tag:'path',attrs:{d:'M 0 0 '+ 'L 9 9 '.repeat(1250),fill:'#3467ab'}};
  const big={...icon,vector:{viewBox:[0,0,20,16],children:Array.from({length:8},()=>path)}};
  assert.throws(()=>normalizeLayoutNodes([page,...Array.from({length:7},()=>big)],{allowVectors:true}),error=>error.status===413);
  assert.deepEqual((await f.pull(legacy)).data.commands,[]);
});

test('approved webpage SVG writes editable leaves and requires a scoped geometry and hash receipt',async t=>{
  const f=await fixture(t),p=plugin(FILE,{vectors:true}),state=p.snapshot();
  assert.equal(state.supportsLayoutVectors,true);
  const pair=await f.pair({sessionId:p.id,selection:state});
  const input={projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:state.revision,pageId:p.page.id,
    type:'create-layout',nodes:vectorLayout()};
  const pending=f.service.execute(input,{allowVectors:true});
  const command=await pullCommand(f,pair),spec=command.nodes[1];
  assert.equal(spec.vectorSvg,serializeCaptureVector(captureVector,{width:spec.width,height:spec.height}));
  assert.equal(spec.vectorId,createHash('sha256').update(spec.vectorSvg).digest('hex'));
  assert.equal(spec.vector,undefined);
  assert.equal(spec.fill,undefined);
  assert.equal(spec.cornerRadius,undefined);

  const output=await p.execute(command);
  assert.equal(output.ok,true,output.message);
  assert.equal(p.vectorCreations.length,1);
  const [layout,svg]=output.data.content.nodes;
  assert.deepEqual(svg,{id:p.vectorCreations[0].root.id,name:spec.name,type:'FRAME',parentId:layout.id,
    vectorId:spec.vectorId,vectorNodeCount:2,width:42.125,height:24});
  const frame=p.nodes.get(svg.id);
  assert.deepEqual([frame.x,frame.y,frame.width,frame.height,frame.cornerRadius],[25.25,11.5,42.125,24,0]);
  assert.equal(frame.fills.length,0);
  assert.deepEqual(frame.children.map(child=>child.type),['VECTOR','VECTOR']);
  assert.equal(p.undos,1);
  for(const override of [{vectorId:'0'.repeat(64)},{vectorNodeCount:0},{vectorNodeCount:1.2},
    {width:50},{parentId:p.page.id},{type:'RECTANGLE'}]){
    const faulty={...output,data:{...output.data,content:{nodes:[layout,{...svg,...override}]}}};
    assert.equal((await submitAck(f,pair,faulty)).status,409);
  }
  const ignoredRaw={...output,data:{...output.data,content:{nodes:[layout,{...svg,vectorSvg:spec.vectorSvg}]}}};
  assert.equal((await submitAck(f,pair,ignoredRaw)).status,200);
  const receipt=await pending;
  assert.equal(receipt.ok,true);
  assert.deepEqual(receipt.result.data.content.nodes,[layout,svg]);
});

test('the Figma plug-in refuses active SVG markup and rolls back noneditable or mis-sized imports',async()=>{
  const p=plugin(FILE,{vectors:true}),state=p.snapshot();
  const original=p.page.children.map(node=>node.id),originalSelection=p.page.selection.map(node=>node.id);
  const nodes=normalizeLayoutNodes(vectorLayout(),{allowVectors:true});
  const command={fileKey:FILE,sessionId:p.id,pageId:p.page.id,selectionRevision:state.revision,type:'create-layout',nodes};
  const unsafe={...nodes[1],vectorSvg:nodes[1].vectorSvg.replace('</svg>','<image href="https://outside.invalid/image"/></svg>')};
  const rejected=await p.execute({...command,id:'svg-unsafe',nodes:[nodes[0],unsafe]});
  assert.equal(rejected.ok,false);
  assert.equal(p.vectorCreations.length,0);

  const importSvg=p.figma.createNodeFromSvg;
  p.figma.createNodeFromSvg=markup=>{
    const frame=importSvg(markup);
    frame.children[0].fills=[{type:'IMAGE',imageHash:'fixture'}];
    return frame;
  };
  const flattened=await p.execute({...command,id:'svg-flattened'});
  assert.equal(flattened.ok,false);
  assert.match(flattened.message,/栅格化/);
  p.figma.createNodeFromSvg=markup=>{
    const frame=importSvg(markup);
    frame.resize(frame.width+10,frame.height);
    return frame;
  };
  const misSized=await p.execute({...command,id:'svg-dimensions'});
  assert.equal(misSized.ok,false);
  assert.match(misSized.message,/尺寸/);
  assert.deepEqual(p.page.children.map(node=>node.id),original);
  assert.deepEqual(p.page.selection.map(node=>node.id),originalSelection);
  assert.equal(p.undos,0);
  assert.ok(p.vectorCreations.every(({root})=>root.removed));
});

test('authorship geometry reads translated boxes from one page and filters the selection and visible ancestors',async t=>{
  const f=await fixture(t),p=plugin(FILE,{geometry:true});
  p.frame.name='Top-level frame';
  Object.assign(p.frame,{x:700,y:500,width:420,height:330});
  Object.assign(p.text,{name:'AI title',x:30,y:55,width:95,height:25});
  p.frame.appendChild(p.text);
  const top=p.figma.createRectangle();
  Object.assign(top,{name:'Unselected vertical line',x:-10,y:-80,width:0,height:30});
  const hidden=p.figma.createFrame();
  hidden.visible=false;
  const hiddenChild=p.figma.createRectangle();
  hidden.appendChild(hiddenChild);
  const transparent=p.figma.createFrame();
  transparent.opacity=0;
  const transparentChild=p.figma.createRectangle();
  transparent.appendChild(transparentChild);
  const outside=p.figma.createRectangle();
  p.page.children=p.page.children.filter(node=>node!==outside);
  outside.parent={id:'0:2',type:'PAGE'};
  const noBox=p.figma.createRectangle();
  Object.defineProperty(noBox,'absoluteBoundingBox',{value:null});
  p.page.selection=[p.frame];
  const snapshot=p.snapshot();
  const paired=await f.pair({sessionId:p.id,selection:snapshot});
  assert.equal((await f.service.getContext(geometryInput(snapshot))).selection.supportsAuthorshipGeometry,true);
  const baseline={...p.documentWrites};
  p.figma.viewport.scrollAndZoomIntoView=()=>assert.fail('Geometry must leave the Figma viewport alone');
  const nodeIds=[p.text.id,p.frame.id,top.id,hiddenChild.id,transparentChild.id,outside.id,noBox.id,'87:9'];
  async function read(scope){
    const result=f.service.execute(geometryInput(snapshot,{scope,nodeIds}));
    const command=await pullCommand(f,paired);
    const pluginResult=await p.execute(command);
    assert.deepEqual(pluginResult.changedNodeIds,[]);
    assert.equal((await submitAck(f,paired,pluginResult)).status,200);
    const ack=await result;
    assert.equal(ack.ok,true);
    assert.equal(ack.result.data.format,'AUTHORSHIP_GEOMETRY');
    return ack.result.data.content;
  }
  const selection=await read('selection');
  assert.deepEqual(selection,{pageId:p.page.id,pageName:p.page.name,bounds:{x:700,y:500,width:420,height:330},truncated:false,
    anchors:[{id:p.frame.id,name:'Top-level frame',x:700,y:500,width:420,height:330}],
    nodes:[{id:p.text.id,name:'AI title',x:730,y:555,width:95,height:25},
      {id:p.frame.id,name:'Top-level frame',x:700,y:500,width:420,height:330}],
  });
  const page=await read('page');
  assert.deepEqual(page.anchors.map(node=>node.id),[p.frame.id,top.id]);
  assert.deepEqual(page.nodes.map(node=>node.id),[p.text.id,p.frame.id,top.id]);
  assert.equal(page.nodes[2].width,0);
  assert.deepEqual(page.bounds,{x:-10,y:-80,width:1130,height:910});
  assert.equal(p.figma.currentPage,p.page);
  assert.deepEqual(p.page.selection.map(node=>node.id),[p.frame.id]);
  assert.deepEqual(p.documentWrites,baseline);
});

test('authorship geometry rejects old plugins, unscoped commands, stale contexts and malformed receipts',async t=>{
  const f=await fixture(t),legacy=await f.pair();
  await assert.rejects(f.service.execute(geometryInput(snapshot())),/支持 AI 热区/);
  const p=plugin(FILE,{geometry:true}),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  assert.notEqual(pair.token,legacy.token);
  const query=geometryInput(state,{scope:'selection',nodeIds:[p.text.id]});
  assert.equal((await f.request('commands',query)).status,403);
  for(const invalid of [
    {pageId:'0:2'},{selectionRevision:state.revision+1},{sessionId:undefined},{scope:'document'},
    {nodeIds:[p.text.id,p.text.id]},{nodeIds:Array.from({length:121},(_,i)=>'9:'+i)},
  ])await assert.rejects(f.service.execute({...query,...invalid}),error=>[400,409].includes(error.status));
  const pending=f.service.execute(query);
  const command=await pullCommand(f,pair),actual=await p.execute(command);
  const content=actual.data.content;
  for(const invalid of [
    {...actual,changedNodeIds:[p.text.id]},
    {...actual,selectionRevision:state.revision+1},
    {...actual,data:{...actual.data,content:{...content,pageId:'0:2'}}},
    {...actual,data:{...actual.data,content:{...content,anchors:[{...content.anchors[0],id:p.frame.id}]}}},
    {...actual,data:{...actual.data,content:{...content,nodes:[{...content.nodes[0],id:'7:9'}]}}},
    {...actual,data:{...actual.data,content:{...content,nodes:[{...content.nodes[0],x:NaN}]}}},
    {...actual,data:{...actual.data,content:{...content,bounds:{...content.bounds,width:1}}}},
  ])assert.equal((await submitAck(f,pair,invalid)).status,409);
  assert.equal((await submitAck(f,pair,actual)).status,200);
  assert.equal((await pending).ok,true);
});

test('authorship geometry is withheld if the plugin changes selection during lookup or before acknowledgement',async t=>{
  const f=await fixture(t),p=plugin(FILE,{geometry:true}),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const readStarted=Promise.withResolvers(),continueRead=Promise.withResolvers();
  const lookup=p.figma.getNodeByIdAsync;
  p.figma.getNodeByIdAsync=async id=>{readStarted.resolve();await continueRead.promise;return lookup(id);};
  const pending=f.service.execute(geometryInput(state,{scope:'selection',nodeIds:[p.text.id]}));
  const command=await pullCommand(f,pair),execution=p.execute(command);
  await readStarted.promise;
  p.page.selection=[p.frame];
  continueRead.resolve();
  const failed=await execution;
  assert.equal(failed.ok,false);
  assert.equal(failed.data,undefined);
  assert.match(failed.message,/选区已变化/);
  assert.equal((await submitAck(f,pair,failed)).status,200);
  assert.equal((await pending).ok,false);
  p.figma.getNodeByIdAsync=lookup;

  async function publishCurrent(){
    const selection=p.snapshot();
    assert.equal((await f.request('selection',{fileKey:FILE,sessionId:p.id,snapshot:selection},{plugin:true,token:pair.token})).status,200);
    return selection;
  }
  const selected=await publishCurrent();
  const second=f.service.execute(geometryInput(selected,{nodeIds:[p.frame.id]}));
  const measured=await p.execute(await pullCommand(f,pair));
  assert.equal(measured.ok,true);
  p.page.selection=[p.text];
  await publishCurrent();
  assert.equal((await submitAck(f,pair,measured)).status,200);
  const stale=await second;
  assert.equal(stale.ok,false);
  assert.equal(stale.result.data,undefined);
  assert.match(stale.result.message,/选区已变化/);
});

test('authorship anchors cap at 80 while bounds include requested layers, and empty pages stay empty',async()=>{
  const p=plugin(FILE,{geometry:true});
  const first=p.snapshot();
  p.text.visible=false;
  p.frame.visible=false;
  p.page.selection=[];
  const state=p.snapshot();
  assert.ok(state.revision>first.revision);
  const empty=await p.execute({id:'empty',...geometryInput(state,{nodeIds:[p.text.id]})});
  assert.deepEqual(empty.data.content,{pageId:p.page.id,pageName:p.page.name,bounds:null,anchors:[],nodes:[],truncated:false});
  let last;
  for(let index=0;index<81;index++){
    last=p.figma.createRectangle();
    Object.assign(last,{x:index*120+5,y:20,width:80,height:20});
  }
  const capped=await p.execute({id:'capped',...geometryInput(state,{nodeIds:[last.id]})});
  assert.equal(capped.data.content.anchors.length,80);
  assert.equal(capped.data.content.truncated,true);
  assert.deepEqual(capped.data.content.nodes.map(node=>node.id),[last.id]);
  assert.deepEqual(capped.data.content.bounds,{x:5,y:20,width:9680,height:20});
});

test('authorship activity is opt-in, capability-gated, and included in the checked geometry bounds',async t=>{
  const f=await fixture(t),p=plugin(FILE,{geometry:true}),base=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:base});
  const request=geometryInput(base,{includeActivity:true});
  await assert.rejects(f.service.execute(request),/支持作图活动/);
  const selection={...base,supportsAuthorshipActivity:true};
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:p.id,snapshot:selection},
    {plugin:true,token:pair.token})).status,200);
  assert.equal((await f.request('commands',request)).status,403);
  const pending=f.service.execute(request),command=await pullCommand(f,pair);
  assert.equal(command.includeActivity,true);
  const observed={id:'55:8',name:'Changed in the page',x:100,y:120,width:50,height:90};
  const content={pageId:base.pageId,pageName:base.pageName,anchors:[],nodes:[],truncated:false,
    bounds:{x:observed.x,y:observed.y,width:observed.width,height:observed.height}};
  const ack=(command,content)=>receipt(command,{changedNodeIds:[],selectionRevision:base.revision,
    data:{format:'AUTHORSHIP_GEOMETRY',content}});
  for(const invalid of [
    content,{...content,activity:[observed,observed]}, {...content,activity:[{...observed,x:NaN}]},
    {...content,activity:[observed],bounds:null},
    {...content,activity:Array.from({length:61},(_,i)=>({...observed,id:'90:'+i}))},
  ])assert.equal((await submitAck(f,pair,ack(command,invalid))).status,409);
  assert.equal((await submitAck(f,pair,ack(command,{...content,activity:[observed]}))).status,200);
  assert.deepEqual((await pending).result.data.content.activity,[observed]);
  const unrequested=f.service.execute(geometryInput(base)),plain=await pullCommand(f,pair);
  assert.equal(plain.includeActivity,undefined);
  assert.equal((await submitAck(f,pair,ack(plain,{...content,activity:[observed]}))).status,409);
  assert.equal((await submitAck(f,pair,ack(plain,{...content,bounds:null}))).status,200);
  assert.equal((await unrequested).ok,true);
});

test('manual commands record only actual atomic changes from the paired plugin, once per command',async t=>{
  const writes=[],f=await fixture(t,{onManualWrite:value=>writes.push(value)}),p=plugin();
  let state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const targets=value=>[{nodeId:p.text.id,expectedType:'TEXT',name:'Spoofed request name',patches:[{kind:'replace-text',value}]}];
  const first=manualPatch(state,targets('Generic assignment'),{manual:true,source:'bridge',operation:'manual'});
  assert.equal((await f.request('commands',first)).status,202);
  assert.equal((await submitAck(f,pair,await p.execute(await pullCommand(f,pair)))).status,200);
  assert.deepEqual(writes,[]);
  state=await refreshBridgeSnapshot(f,p,pair);

  const actual=manualPatch(state,targets('Manual write'));
  for(const override of [
    {type:'create-layout'}, {type:'get-node'}, {executionMode:'best-effort'}, {lock:'nodes'},
    {pageId:'0:2'}, {selectionRevision:state.revision-1}, {sessionId:undefined},
    {type:'set-prototype-link',nodeId:p.text.id,destinationId:p.frame.id},
  ])assert.ok([400,409].includes((await f.request('manual-commands',{...actual,...override})).status));
  assert.equal((await f.request('manual-commands',actual,{plugin:true,token:pair.token})).status,403);
  assert.equal((await f.request('manual-commands',actual,{headers:{origin:'https://other.invalid'}})).status,403);
  const queued=await f.request('manual-commands',actual);
  assert.equal(queued.status,202);
  assert.equal(queued.data.id,queued.data.commandId);
  assert.deepEqual(writes,[]);
  const command=await pullCommand(f,pair),result=await p.execute(command);
  assert.equal(command.lock,'selection');
  assert.equal(command.manual,undefined);
  assert.equal(result.pageId,p.page.id);
  assert.deepEqual(result.actualChangedNodeIds,[p.text.id]);
  assert.equal(p.text.characters,'Manual write');
  for(const invalid of [{...result,pageId:'0:2'},{...result,actualChangedNodeIds:['7:9']},
    {...result,actualChangedNodeIds:[p.text.id,p.text.id]},{...result,executionMode:'best-effort'}])
    assert.equal((await submitAck(f,pair,invalid)).status,409);
  assert.deepEqual(writes,[]);
  assert.equal((await submitAck(f,pair,result)).status,200);
  assert.equal((await submitAck(f,pair,result)).status,200);
  assert.deepEqual(writes,[{projectId:'1',fileKey:FILE,source:'bridge',operation:'manual',nodes:[{id:p.text.id,name:p.text.name}]}]);

  state=await refreshBridgeSnapshot(f,p,pair);
  assert.equal((await f.request('manual-commands',manualPatch(state,targets('Manual write')))).status,202);
  const noOp=await p.execute(await pullCommand(f,pair));
  assert.deepEqual(noOp.changedNodeIds,[p.text.id],'keeps historical assignment outcome for callers');
  assert.deepEqual(noOp.actualChangedNodeIds,[]);
  assert.equal((await submitAck(f,pair,noOp)).status,200);
  assert.equal(writes.length,1);

  state=await refreshBridgeSnapshot(f,p,pair);
  assert.equal((await f.request('manual-commands',manualPatch(state,targets('Old plugin write')))).status,202);
  const {actualChangedNodeIds,pageId,...legacy}=await p.execute(await pullCommand(f,pair));
  assert.equal((await submitAck(f,pair,legacy)).status,200);
  assert.equal(writes.length,1,'a legacy assignment receipt is not evidence of change');

  p.page.selection=[p.text,p.frame];
  state=await refreshBridgeSnapshot(f,p,pair);
  const mixed=manualPatch(state,[...targets('Old plugin write'),
    {nodeId:p.frame.id,expectedType:'FRAME',patches:[{kind:'resize',width:{mode:'absolute',value:200}}]},
  ]);
  assert.equal((await f.request('manual-commands',mixed)).status,202);
  const changed=await p.execute(await pullCommand(f,pair));
  assert.deepEqual(changed.changedNodeIds,[p.text.id,p.frame.id]);
  assert.deepEqual(changed.actualChangedNodeIds,[p.frame.id]);
  assert.equal((await submitAck(f,pair,changed)).status,200);
  assert.deepEqual(writes[1].nodes,[{id:p.frame.id,name:p.frame.name}]);
});

test('manual provenance excludes late and rolled-back receipts',async t=>{
  const writes=[],f=await fixture(t,{onManualWrite:value=>writes.push(value),commandTimeoutMs:1000}),p=plugin();
  p.page.selection=[p.text,p.frame];
  const state=p.snapshot(),pair=await f.pair({sessionId:p.id,selection:state});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const mutate=manualPatch(state,[
    {nodeId:p.text.id,expectedType:'TEXT',patches:[{kind:'replace-text',value:'Will roll back'}]},
    {nodeId:p.frame.id,expectedType:'FRAME',patches:[{kind:'resize',width:{mode:'absolute',value:350}}]},
  ]);
  const originalResize=p.frame.resize;
  p.frame.resize=function(width,height){if(width===350)throw Error('Fixture Figma rejected resize');originalResize.call(this,width,height);};
  assert.equal((await f.request('manual-commands',mutate)).status,202);
  const rolledBack=await p.execute(await pullCommand(f,pair));
  assert.equal(rolledBack.ok,false);
  assert.deepEqual(rolledBack.changedNodeIds,[]);
  assert.equal(p.text.characters,'Initial');
  assert.equal((await submitAck(f,pair,rolledBack)).status,200);
  assert.deepEqual(writes,[]);
  p.frame.resize=originalResize;

  assert.equal((await f.request('manual-commands',mutate)).status,202);
  const late=await p.execute(await pullCommand(f,pair));
  assert.equal(late.ok,true);
  now+=1001;
  const wrongFile=await f.request('ack',{fileKey:OTHER,sessionId:p.id,results:[late]},{plugin:true,token:pair.token});
  assert.equal(wrongFile.status,403);
  assert.equal((await submitAck(f,pair,late)).status,200);
  assert.deepEqual(writes,[]);
});

test('manual annotation and prototype provenance follows confirmed changes, ignoring repeated assignments',async t=>{
  const writes=[],f=await fixture(t,{onManualWrite:value=>writes.push(value)}),p=plugin(FILE,{prototype:true,annotations:true});
  let state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  async function manual(command){
    const queued=await f.request('manual-commands',{projectId:1,fileKey:FILE,sessionId:p.id,pageId:state.pageId,
      selectionRevision:state.revision,nodeId:p.text.id,...command});
    assert.equal(queued.status,202);
    const result=await p.execute(await pullCommand(f,pair));
    assert.equal(result.ok,true,result.message);
    assert.equal((await submitAck(f,pair,result)).status,200);
    state=await refreshBridgeSnapshot(f,p,pair);
    return result;
  }
  const annotation={type:'append-annotation',label:'Manual comment'};
  assert.equal((await manual(annotation)).data.content.changed,true);
  assert.equal((await manual(annotation)).data.content.changed,false);
  const action={action:'NAVIGATE',destinationId:p.frame.id};
  assert.equal((await manual({type:'set-prototype-link',...action,expectedClickAction:null})).data.content.changed,true);
  assert.equal((await manual({type:'set-prototype-link',...action,expectedClickAction:action})).data.content.changed,false);
  const row={projectId:'1',fileKey:FILE,source:'bridge',operation:'manual',nodes:[{id:p.text.id,name:p.text.name}]};
  assert.deepEqual(writes,[row,row]);
});

test('generic patch acknowledgements validate optional actual change IDs and accept legacy replies',async t=>{
  const f=await fixture(t),p=plugin(),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const target=value=>[{nodeId:p.text.id,expectedType:'TEXT',patches:[{kind:'replace-text',value}]}];
  const request={projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:state.revision,type:'patch-nodes',
    executionMode:'atomic',targets:target('Generic change')};
  const pending=f.service.execute(request),command=await pullCommand(f,pair),result=await p.execute(command);
  assert.equal(command.pageId,undefined);
  assert.equal(result.pageId,undefined);
  assert.deepEqual(result.actualChangedNodeIds,[p.text.id]);
  for(const counterfeit of [
    {...result,actualChangedNodeIds:[p.frame.id]},
    {...result,actualChangedNodeIds:[p.text.id,p.text.id]},
    {...result,actualChangedNodeIds:null},
    {...result,ok:false},
  ])assert.equal((await submitAck(f,pair,counterfeit)).status,409);
  assert.equal((await submitAck(f,pair,result)).status,200);
  assert.deepEqual((await pending).result.actualChangedNodeIds,[p.text.id]);

  const current=await refreshBridgeSnapshot(f,p,pair);
  const legacy=f.service.execute({...request,selectionRevision:current.revision,targets:target('Legacy change')});
  const {actualChangedNodeIds,...legacyResult}=await p.execute(await pullCommand(f,pair));
  assert.equal((await submitAck(f,pair,legacyResult)).status,200);
  assert.equal((await legacy).ok,true);
});

test('the paired viewport API returns independent screen and canvas coordinates without editing or publishing selection',async t=>{
  const f=await fixture(t),p=plugin(FILE,{viewport:true}),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  assert.equal((await f.service.getContext(viewportInput(state))).selection.supportsAuthorshipViewport,true);
  assert.equal((await f.request('commands',viewportInput(state))).status,403);
  await assert.rejects(f.service.execute(viewportInput(state,{sessionId:undefined})),/明确的 Figma 插件会话/);
  await assert.rejects(f.service.execute(viewportInput(state,{pageId:'0:2'})),/当前页面已变化/);

  const before={...p.documentWrites},messageCount=p.messages.length;
  p.figma.viewport.scrollAndZoomIntoView=()=>assert.fail('Sampling must never move the Figma viewport');
  p.figma.viewport.bounds={x:-250,y:82,width:500,height:400};
  p.figma.viewport.zoom=1.75;
  p.figma.ui.getPosition=()=>({windowSpace:{x:205,y:130},canvasSpace:{x:-285,y:35}});
  const pending=f.service.execute(viewportInput(state));
  const command=await pullCommand(f,pair);
  const sampled=await p.execute(command);
  assert.equal(sampled.selectionRevision,state.revision);
  assert.deepEqual(sampled.changedNodeIds,[]);
  const {sampledAt,...content}=sampled.data.content;
  assert.ok(Number.isSafeInteger(sampledAt)&&sampledAt>0);
  assert.deepEqual(content,{pageId:'0:1',zoom:1.75,bounds:{x:-250,y:82,width:500,height:400},
    windowSpace:{x:205,y:130},canvasSpace:{x:-285,y:35}});
  p.page.selection=[p.frame];
  const changed=p.snapshot();
  assert.ok(changed.revision>state.revision);
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:p.id,snapshot:changed},{plugin:true,token:pair.token})).status,200);
  assert.equal((await submitAck(f,pair,sampled)).status,200);
  const ack=await pending;
  assert.equal(ack.ok,true);
  assert.equal(ack.result.data.format,'AUTHORSHIP_VIEWPORT');
  assert.deepEqual(p.documentWrites,before);
  assert.equal(p.messages.length,messageCount);
  assert.equal(p.figma.currentPage,p.page);
});

test('viewport sampling rejects unsupported plugins, invalid vectors and stale page responses',async t=>{
  const f=await fixture(t),old=await f.pair();
  await assert.rejects(f.service.execute(viewportInput(snapshot())),/支持视口定位/);
  assert.equal((await f.pull(old)).data.commands.length,0);
  const p=plugin(FILE,{viewport:true}),state=p.snapshot(),pair=await f.pair({sessionId:p.id,selection:state});
  const pending=f.service.execute(viewportInput(state));
  const command=await pullCommand(f,pair),sampled=await p.execute(command);
  const content=sampled.data.content;
  for(const invalid of [
    {...sampled,changedNodeIds:[p.text.id]},
    {...sampled,ok:false},
    {...sampled,data:{...sampled.data,format:'AUTHORSHIP_GEOMETRY'}},
    ...[{pageId:'0:2'},{zoom:0},{zoom:Infinity},{windowSpace:{x:0,y:'1'}},{canvasSpace:{x:1e10,y:1}},
      {bounds:{...content.bounds,width:0}},{sampledAt:Date.now()+10000},{sampledAt:1}].map(change=>
      ({...sampled,data:{...sampled.data,content:{...content,...change}}})),
  ])assert.equal((await submitAck(f,pair,invalid)).status,409);

  const {sampledAt,...compatible}=content;
  assert.equal((await submitAck(f,pair,{...sampled,data:{...sampled.data,content:compatible}})).status,200);
  assert.equal((await pending).ok,true);
  const another=f.service.execute(viewportInput(state));
  const next=await pullCommand(f,pair),beforeSwitch=await p.execute(next);
  p.figma.currentPage={...p.page,id:'0:2',selection:[]};
  const changed=p.snapshot();
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:p.id,snapshot:changed},{plugin:true,token:pair.token})).status,200);
  assert.equal((await submitAck(f,pair,beforeSwitch)).status,200);
  const stale=await another;
  assert.equal(stale.ok,false);
  assert.equal(stale.result.data,undefined);
  assert.match(stale.result.message,/当前页面已变化/);
  const tooLate=await p.execute({...command,id:'now-on-another-page'});
  assert.equal(tooLate.ok,false);
  assert.equal(tooLate.data,undefined);
});

test('repeated internal viewport requests accelerate only their live session and release when idle',async t=>{
  const f=await fixture(t),p=plugin(FILE,{viewport:true}),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const other=await f.pair({fileKey:OTHER,sessionId:'other-session',projectId:2});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  async function command(){
    const pending=f.service.execute(viewportInput(state));
    const pulled=await f.pull(pair);
    const result=pulled.data.commands[0]??await pullCommand(f,pair);
    const ack=await p.execute(result);
    assert.equal((await submitAck(f,pair,ack)).status,200);
    await pending;
    return (await f.pull(pair)).data;
  }
  assert.equal((await command()).pollAfterMs,undefined);
  now+=1000;
  assert.equal((await command()).pollAfterMs,150);
  assert.equal((await f.pull(other)).data.pollAfterMs,undefined);
  // Refreshing the selection heartbeat on the same page retains the lease.
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:p.id,snapshot:state},{plugin:true,token:pair.token})).status,200);
  assert.equal((await f.pull(pair)).data.pollAfterMs,150);
  now+=3001;
  assert.equal((await f.pull(pair)).data.pollAfterMs,undefined);
});

test('the plugin iframe consumes an authenticated viewport lease and keeps its normal log quiet',async t=>{
  const f=await fixture(t),p=plugin(FILE,{viewport:true}),state=p.snapshot();
  const ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin});
  const created=(await f.request('pair',{action:'create',projectId:1})).data;
  await ui.pair(created.code);
  t.after(()=>ui.disconnect());
  const initialLog=ui.log;
  async function withRegularPoll(){
    const pending=f.service.execute(viewportInput(state,{signal:AbortSignal.timeout(1500)}));
    await new Promise(resolve=>setTimeout(resolve,10));
    await ui.tick();
    return pending;
  }
  assert.equal((await withRegularPoll()).ok,true);
  assert.equal((await withRegularPoll()).ok,true);
  // Once tracking starts, this response arrives without another 1 s tick.
  const next=await f.service.execute(viewportInput(state,{signal:AbortSignal.timeout(950)}));
  assert.equal(next.ok,true);
  assert.equal(ui.log,initialLog);
  assert.deepEqual(ui.errors,[]);
});

test('opaque plugin pairs once with a local owner code, persisted tokens are hashes and owner status contains no secrets',async t=>{
  const f=await fixture(t),created=await f.request('pair',{action:'create',projectId:1});assert.equal(created.status,200);assert.match(created.data.code,/^[A-F0-9]{12}$/);
  const manifest=JSON.parse(await fs.readFile(path.join(created.data.pluginDirectory,'manifest.json'),'utf8'));assert.deepEqual(manifest.networkAccess.allowedDomains,['none']);assert.deepEqual(manifest.networkAccess.devAllowedDomains,['http://localhost:4317','http://localhost:5273','http://localhost:4888']);
  const pair=await f.request('pair',{code:created.data.code,fileKey:FILE,sessionId:SESSION},{plugin:true});assert.equal(pair.status,200);assert.equal(pair.headers.get('access-control-allow-origin'),'null');
  assert.equal((await f.request('pair',{code:created.data.code,fileKey:OTHER,sessionId:'other'},{plugin:true})).status,403);
  const persisted=await fs.readFile(path.join(f.dataDir,'figma-bridge/pairings.json'),'utf8');assert.ok(!persisted.includes(pair.data.token));assert.match(persisted,/[a-f0-9]{64}/);
  const status=await f.request('status?projectId=1');assert.ok(!JSON.stringify(status.data).includes(pair.data.token));assert.ok(!JSON.stringify(status.data).includes('tokenHash'));
  assert.equal((await f.request('commands',{projectId:1},{plugin:true})).status,403);assert.equal((await f.request('pair',{action:'create',projectId:1},{headers:{origin:'https://evil.example'}})).status,403);
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:snapshot()},{plugin:true})).status,401);
});

test('a bound project code remains usable in the right file after a wrong-file attempt',async t=>{
  const f=await fixture(t,{resolveProjectFileKey:projectId=>{
    assert.equal(projectId,'1');
    return FILE;
  }});
  const created=await f.request('pair',{action:'create',projectId:1,fileKey:OTHER});
  assert.equal(created.status,200);
  const redeem=(fileKey,sessionId)=>f.request('pair',{code:created.data.code,fileKey,sessionId},{plugin:true});
  const wrong=await redeem(OTHER,'other-fixture');
  assert.equal(wrong.status,409);
  assert.equal(wrong.data.code,'PAIRING_WRONG_FILE');
  const otherUi=await createPluginUiHarness({plugin:plugin(OTHER),baseUrl:f.origin});
  await otherUi.pair(created.data.code);
  assert.match(otherUi.status,/同一配对码仍可使用/);
  const accepted=await redeem(FILE,SESSION);
  assert.equal(accepted.status,200);
  assert.equal(accepted.data.fileKey,FILE);
  assert.equal((await redeem(FILE,SESSION)).status,403);
});

test('pairing revalidates the current file binding before accepting a code',async t=>{
  let fileKey=FILE;
  const f=await fixture(t,{resolveProjectFileKey:()=>fileKey});
  const mint=async()=>{
    const response=await f.request('pair',{action:'create',projectId:1});
    assert.equal(response.status,200);
    return response.data.code;
  };
  const redeem=(code,key)=>f.request('pair',{code,fileKey:key,sessionId:SESSION},{plugin:true});
  const oldCode=await mint();
  fileKey=OTHER;
  for(const key of [FILE,OTHER]){
    const stale=await redeem(oldCode,key);
    assert.equal(stale.status,409);
    assert.equal(stale.data.code,'PAIRING_BINDING_CHANGED');
  }
  assert.equal((await redeem(await mint(),OTHER)).status,200);
  fileKey=null;
  assert.equal((await redeem(await mint(),FILE)).status,200);
});

test('overlapping redemptions can consume a bound code only once',async t=>{
  let checks=0,release;
  const pending=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{resolveProjectFileKey:async()=>{
    checks++;
    if(checks===1)return FILE;
    if(checks===3)release();
    await pending;
    return FILE;
  }});
  const created=await f.request('pair',{action:'create',projectId:1});
  assert.equal(created.status,200);
  const results=await Promise.all([SESSION,'figma-session-two'].map(sessionId=>
    f.request('pair',{code:created.data.code,fileKey:FILE,sessionId},{plugin:true})
  ));
  assert.deepEqual(results.map(result=>result.status).sort(),[200,403]);
});

test('every queued write, pull and acknowledgement is bound to its paired file, project and session',async t=>{
  const f=await fixture(t),one=await f.pair(),two=await f.pair({fileKey:OTHER,sessionId:'other-session',projectId:2});
  assert.equal((await f.command({fileKey:OTHER})).status,409);assert.equal((await f.command({projectId:2})).status,409);assert.equal((await f.command({selectionRevision:0})).status,409);assert.equal((await f.command({targets:[{nodeId:'outside',expectedType:'TEXT',patches:[{kind:'rename',value:'wrong'}]}]})).status,409);
  const queued=await f.command();assert.equal(queued.status,202);assert.deepEqual((await f.pull(two)).data.commands,[]);const command=(await f.pull(one)).data.commands[0];assert.equal(command.id,queued.data.commandId);
  const forged=await f.request('ack',{fileKey:OTHER,sessionId:two.sessionId,results:[receipt(command)]},{plugin:true,token:two.token});assert.equal(forged.status,403);
  assert.equal((await f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,{sessionId:'wrong'})]},{plugin:true,token:one.token})).status,403);
  const send=result=>f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[result]},{plugin:true,token:one.token});
  const complete={succeededCount:1,failedCount:0,partial:false,nodeResults:[{
    nodeId:'1:1',ok:true,status:'success',patchCount:1,changedPatchKinds:['replace-text'],
  }]};
  assert.equal((await send(receipt(command))).status,409);
  assert.equal((await send(receipt(command,{...complete,changedNodeIds:[]}))).status,409);
  assert.equal((await send(receipt(command,{...complete,nodeResults:[{...complete.nodeResults[0],changedPatchKinds:['rename']}]}))).status,409);
  assert.equal((await send(receipt(command,complete))).status,200);
  const result=await f.request('results/'+command.id+'?projectId=1&fileKey='+FILE+'&sessionId='+SESSION);assert.equal(result.data.status,'completed');assert.equal(result.data.result.ok,true);
  assert.equal((await f.request('results/'+command.id+'?projectId=2&fileKey='+FILE+'&sessionId='+SESSION)).status,404);
});

test('Bridge will not complete a creation without the actual created layer ID',async t=>{
  const f=await fixture(t),paired=await f.pair();
  const queued=await f.command({type:'create-text',characters:'Actual layer'});
  const command=(await f.pull(paired)).data.commands[0];
  assert.equal(command.id,queued.data.commandId);
  const send=values=>f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,values)]},{plugin:true,token:paired.token});
  assert.equal((await send({changedNodeIds:[]})).status,409);
  assert.equal((await send({nodeId:'1:2'})).status,409);
  assert.equal((await send({nodeId:'1:2',changedNodeIds:['1:2']})).status,200);
});

test('cropped layouts require a capable Bridge and a receipt with the exact clipped frame size',async t=>{
  const f=await fixture(t),paired=await f.pair();
  const args={type:'create-layout',pageId:'0:1',nodes:[{type:'FRAME',name:'Web crop',width:120,height:80,clipsContent:true}]};
  const oldPlugin=await f.command(args);
  assert.equal(oldPlugin.status,409);
  assert.match(oldPlugin.data.error,/重新运行最新版/);
  assert.deepEqual((await f.pull(paired)).data.commands,[]);
  const selection={...snapshot(FILE,SESSION,2),supportsLayoutClipping:true};
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:selection},{plugin:true,token:paired.token})).status,200);
  assert.equal((await f.command({...args,selectionRevision:2})).status,202);
  const [command]=(await f.pull(paired)).data.commands;
  assert.equal(command.nodes[0].clipsContent,true);
  const send=node=>f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,{
    nodeId:'12:1',changedNodeIds:['12:1'],data:{content:{nodes:[{id:'12:1',type:'FRAME',...node}]}}
  })]},{plugin:true,token:paired.token});
  assert.equal((await send({width:120,height:80})).status,409);
  assert.equal((await send({width:121,height:80,clipsContent:true})).status,409);
  assert.equal((await send({width:120,height:80,clipsContent:true})).status,200);
});

test('image layouts require exact validated assets and a fresh image-capable Bridge before enqueue',async t=>{
  const f=await fixture(t),asset=pngAsset(),args=imageLayout([asset]);
  const paired=await f.pair({selection:{...snapshot(),supportsLayoutClipping:true}});
  assert.match((await f.command(args)).data.error,/重新运行最新版.*网页图片/);
  assert.deepEqual((await f.pull(paired)).data.commands,[]);
  const selection={...snapshot(FILE,SESSION,2),supportsLayoutClipping:true,supportsLayoutImages:true};
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:selection},{plugin:true,token:paired.token})).status,200);
  for(const invalid of [
    {imageAssets:undefined},
    {imageAssets:[{...asset,width:2}]},
    {imageAssets:[{...asset,id:'a'.repeat(64)}]},
    {imageAssets:[{...asset,contentType:'image/svg+xml'}]},
    {imageAssets:[asset,asset]},
    {nodes:[args.nodes[0],{...args.nodes[1],imageScaleMode:'CROP'}]},
    {nodes:[args.nodes[0],{...args.nodes[1],type:'FRAME'}]},
  ]){
    assert.ok((await f.command({...args,selectionRevision:2,...invalid})).status>=400);
  }
  assert.deepEqual((await f.pull(paired)).data.commands,[]);
});

test('one layout stages image fills once per asset, keeps editable nodes, and only confirms exact parent and paint receipts',async t=>{
  const f=await fixture(t),p=plugin(FILE,{images:true}),asset=pngAsset();
  const selection=p.snapshot();
  assert.equal(selection.supportsLayoutImages,true);
  const paired=await f.pair({sessionId:p.id,selection});
  const queued=await f.command({...imageLayout([asset],[asset.id,asset.id]),sessionId:p.id,selectionRevision:selection.revision});
  assert.equal(queued.status,202);
  const [command]=(await f.pull(paired)).data.commands;
  assert.equal(command.imageAssets.length,1);
  const actual=await p.execute(command);
  assert.equal(actual.ok,true,actual.message);
  const [root,first,second]=actual.data.content.nodes;
  assert.equal(root.parentId,p.page.id);
  assert.equal(root.clipsContent,true);
  assert.equal(first.parentId,root.id);
  assert.equal(second.parentId,root.id);
  assert.equal(first.imageId,asset.id);
  assert.equal(second.imageId,asset.id);
  assert.equal(first.imageHash,second.imageHash);
  assert.equal(first.imageScaleMode,'FILL');
  assert.equal(second.imageScaleMode,'FIT');
  assert.equal(p.nodes.get(first.id).type,'RECTANGLE');
  assert.equal(p.nodes.get(first.id).cornerRadius,3);
  assert.deepEqual(JSON.parse(JSON.stringify(p.nodes.get(first.id).fills)),[{type:'IMAGE',imageHash:first.imageHash,scaleMode:'FILL'}]);
  assert.equal(p.imageCreations.length,1);
  assert.equal(p.imageCreations[0].bytes.toString('base64'),asset.base64);
  assert.equal(p.undos,1);
  assert.deepEqual(await p.execute(command),actual);
  assert.equal(p.imageCreations.length,1);

  const send=(result)=>f.request('ack',{fileKey:FILE,sessionId:p.id,results:[result]},{plugin:true,token:paired.token});
  const changeNode=(position,fields)=>({ ...actual,data:{...actual.data,content:{nodes:actual.data.content.nodes.map((node,index)=>
    index===position?{...node,...fields}:node)}} });
  for(const forged of [changeNode(1,{parentId:p.page.id}),changeNode(1,{imageHash:''}),changeNode(1,{imageId:'a'.repeat(64)}),
    changeNode(1,{imageScaleMode:'FIT'}),changeNode(2,{imageHash:'different-asset-hash'})]){
    assert.equal((await send(forged)).status,409);
  }
  assert.equal((await send({...actual,imageAssets:[asset],data:{...actual.data,raw:asset.base64}})).status,200);
  const result=await f.request('results/'+command.id+'?'+new URLSearchParams({projectId:1,fileKey:FILE,sessionId:p.id}));
  assert.deepEqual(result.data.result,actual);
  assert.ok(!JSON.stringify(result.data).includes(asset.base64));
  assert.deepEqual((await f.pull(paired)).data.commands,[]);
});

test('GIF layout advertises its capability and uses one original animated asset for editable fills',async()=>{
  const p=plugin(FILE,{images:true}),legacy=plugin(FILE,{images:true,gif:false});
  assert.equal(p.snapshot().supportsLayoutGif,true);
  assert.equal(legacy.snapshot().supportsLayoutImages,true);
  assert.equal(legacy.snapshot().supportsLayoutGif,undefined);
  legacy.publish();
  assert.equal(legacy.messages.at(-1).snapshot.supportsLayoutGif,undefined);
  assert.equal(plugin(FILE).snapshot().supportsLayoutGif,false);

  // Two 1×1 frames, each with its own color, and a looping extension.
  const base64='R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQABQAAACwAAAAAAQABAAACAkQBACH5BAAFAAAALAAAAAABAAEAAAICTAEAOw==';
  const bytes=Buffer.from(base64,'base64');
  const asset={id:createHash('sha256').update(bytes).digest('hex'),contentType:'image/gif',width:1,height:1,base64};
  const execute=(id,image)=>p.execute({...imageLayout([image],[asset.id,asset.id]),id,fileKey:FILE,
    sessionId:p.id,selectionRevision:p.snapshot().revision});
  for(const [index,invalid] of [
    {...asset,base64:pngAsset().base64},
    {...asset,base64:bytes.subarray(0,-1).toString('base64')},
    {...asset,width:2},
  ].entries()){
    const rejected=await execute(`invalid-gif-${index}`,invalid);
    assert.equal(rejected.ok,false);
    assert.match(rejected.message,/GIF 数据或尺寸无效/);
  }
  assert.equal(p.imageCreations.length,0);
  assert.equal(p.documentWrites.createFrame,0);
  const result=await execute('animated-gif',asset);
  assert.equal(result.ok,true,result.message);
  const [root,...pictures]=result.data.content.nodes;
  assert.deepEqual(pictures.map(node=>node.imageScaleMode),['FILL','FIT']);
  assert.ok(pictures.every(node=>node.type==='RECTANGLE'&&node.parentId===root.id&&node.imageId===asset.id&&
    node.imageHash===p.imageCreations[0].hash));
  assert.equal(p.imageCreations.length,1);
  assert.deepEqual(p.imageCreations[0].bytes,bytes);
  assert.deepEqual(Buffer.from(await p.figma.getImageByHash(pictures[0].imageHash).getBytesAsync()),bytes);
  assert.equal(p.undos,1);
});

test('a native image fill mismatch removes the whole staging tree and leaves the existing page intact',async()=>{
  const p=plugin(FILE,{images:true}),asset=pngAsset();
  const createRectangle=p.figma.createRectangle;
  let rectangles=0;
  p.figma.createRectangle=()=>{
    const node=createRectangle();
    if(++rectangles===2){
      const fills=node.fills;
      Object.defineProperty(node,'fills',{get(){return fills;},set(){}});
    }
    return node;
  };
  const command={...imageLayout([asset],[asset.id,asset.id]),id:'image-mismatch',fileKey:FILE,sessionId:p.id,selectionRevision:p.snapshot().revision};
  const failed=await p.execute(command);
  assert.equal(failed.ok,false);
  assert.match(failed.message,/未应用网页图片填充/);
  assert.deepEqual(failed.changedNodeIds,[]);
  assert.deepEqual(p.page.children.map(node=>node.id),[p.text.id,p.frame.id]);
  assert.equal(p.nodes.size,2);
  assert.equal(p.imageCreations.length,1);
  assert.equal(p.undos,0);
});

test('image-heavy pulls stay within the encoded batch budget and release capacity after acknowledgement',async t=>{
  const f=await fixture(t),assets=Array.from({length:4},(_,suffix)=>pngAsset({pad:510*1024,suffix}));
  const paired=await f.pair({selection:{...snapshot(),supportsLayoutClipping:true,supportsLayoutImages:true}});
  const commands=[];
  for(let n=0;n<4;n++){
    const queued=await f.command(imageLayout(assets));
    assert.equal(queued.status,202);
    commands.push(queued.data.commandId);
  }
  assert.equal((await f.command(imageLayout(assets))).status,429);
  const first=await f.pull(paired);
  assert.deepEqual(first.data.commands.map(command=>command.id),commands.slice(0,1));
  assert.ok(Buffer.byteLength(JSON.stringify(first.data))<=4*1024*1024);
  const [command]=first.data.commands;
  assert.equal((await f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,{ok:false,changedNodeIds:[]})]},
    {plugin:true,token:paired.token})).status,200);
  assert.equal((await f.command(imageLayout(assets))).status,202);
  const second=await f.pull(paired);
  assert.deepEqual(second.data.commands.map(command=>command.id),commands.slice(1,2));
  assert.ok(Buffer.byteLength(JSON.stringify(second.data))<=4*1024*1024);
});

test('prototype bridge validates a single selected source and requires an exact applied link receipt',async t=>{
  const f=await fixture(t);
  const paired=await f.pair({selection:{...snapshot(),nodes:[{...selected,supports:{prototype:true}}]}});
  const args={type:'set-prototype-link',pageId:'0:1',nodeId:selected.id,destinationId:'1:2',expectedClickDestinationId:null};
  assert.equal((await f.command({...args,nodeId:'1:3'})).status,409);
  assert.equal((await f.command({...args,pageId:'0:9'})).status,409);
  assert.equal((await f.command({...args,destinationId:selected.id})).status,400);
  assert.equal((await f.command({...args,selectionRevision:0})).status,409);
  assert.equal((await f.command({...args,selectionRevision:0,type:'get-prototype-links'})).status,409);
  const {expectedClickDestinationId,...write}=args;
  for(const extended of [{action:'OVERLAY'},{action:'NAVIGATE'},{expectedClickAction:null}]){
    assert.equal((await f.command({...write,...extended})).status,409);
  }
  assert.deepEqual((await f.pull(paired)).data.commands,[]);
  const queued=await f.command(args);
  assert.equal(queued.status,202);
  const [command]=(await f.pull(paired)).data.commands;
  assert.equal(command.expectedClickDestinationId,null);
  const send=values=>f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,values)]},{
    plugin:true,token:paired.token,
  });
  const content={
    source:{id:command.nodeId,name:'Button',type:'TEXT'},destination:{id:command.destinationId,name:'Details',type:'FRAME'},
    pageId:command.pageId,previousDestinationId:null,changed:true,trigger:'ON_CLICK',navigation:'NAVIGATE',
  };
  const values={nodeId:command.nodeId,data:{format:'PROTOTYPE_LINKS',content}};
  assert.equal((await send({nodeId:command.nodeId})).status,409);
  assert.equal((await send({...values,changedNodeIds:[command.destinationId]})).status,409);
  assert.equal((await send({...values,data:{...values.data,content:{...content,previousDestinationId:'1:8'}}})).status,409);
  assert.equal((await send(values)).status,200);
  const result=await f.request('results/'+queued.data.id+'?projectId=1&fileKey='+FILE+'&sessionId='+SESSION);
  assert.deepEqual(result.data.result.data.content,content);
});

test('prototype bridge requires a capability and a mode-specific receipt for Back',async t=>{
  const f=await fixture(t);
  const paired=await f.pair({selection:{...snapshot(),nodes:[{...selected,supports:{
    prototype:true,prototypeActions:true,
  }}]}});
  const context=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:SESSION});
  assert.equal(context.nodes[0].supports.prototypeActions,true);
  const previous={action:'OVERLAY',destinationId:'1:2'};
  const args={type:'set-prototype-link',pageId:'0:1',nodeId:selected.id,action:'BACK',expectedClickAction:previous};
  assert.equal((await f.command({...args,destinationId:'1:2'})).status,400);
  assert.equal((await f.command({...args,expectedClickDestinationId:'1:2'})).status,400);
  const queued=await f.command(args);
  assert.equal(queued.status,202);
  const [command]=(await f.pull(paired)).data.commands;
  assert.equal(command.action,'BACK');
  assert.equal('destinationId' in command,false);
  assert.deepEqual(command.expectedClickAction,previous);

  const send=(content)=>f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,{
    nodeId:command.nodeId,data:{format:'PROTOTYPE_LINKS',content},
  })]},{plugin:true,token:paired.token});
  const content={
    source:{id:command.nodeId,name:'Button',type:'TEXT'},destination:null,pageId:command.pageId,
    previousDestinationId:previous.destinationId,changed:true,trigger:'ON_CLICK',navigation:null,
  };
  assert.equal((await send(content)).status,409);
  assert.equal((await send({...content,action:'NAVIGATE',previousClickAction:previous})).status,409);
  assert.equal((await send({...content,action:'BACK',previousClickAction:{...previous,action:'NAVIGATE'}})).status,409);
  assert.equal((await send({...content,action:'BACK',previousClickAction:previous})).status,200);
});

test('service execute waits for the adapted plugin VM receipt, preserves native undo and returns real export data',async t=>{
  const f=await fixture(t),p=plugin(),snap=p.snapshot(),pair=await f.pair({sessionId:p.id,selection:snap});
  const context=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:p.id});assert.equal(context.selectionRevision,snap.revision);assert.equal(context.nodes[0].id,'1:1');
  const promise=f.service.execute({projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:snap.revision,type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'Actually executed in Plugin API fixture'}]}]});
  await new Promise(resolve=>setTimeout(resolve,5));const cmd=(await f.pull(pair)).data.commands[0],result=await p.execute(cmd);assert.equal(p.text.characters,'Actually executed in Plugin API fixture');assert.equal(p.undos,1);
  await f.request('ack',{fileKey:FILE,sessionId:p.id,results:[result]},{plugin:true,token:pair.token});const completed=await promise;assert.equal(completed.ok,true);assert.equal(completed.result.fileKey,FILE);
  for(const [type,format] of [['get-node',undefined],['export-node','PNG'],['export-node','SVG'],['export-node','JSON_REST_V1'],['export-schema',undefined]]){
    const queued=await f.command({sessionId:p.id,type,nodeId:'1:1',format});assert.equal(queued.status,202);const next=(await f.pull(pair)).data.commands.find(command=>command.id===queued.data.id),value=await p.execute(next);assert.equal(value.ok,true);assert.ok(value.data);if(type==='export-schema')assert.equal(value.data.nodeTree.nodeType,'text');else assert.equal(value.data.format,format||'JSON_REST_V1');
    assert.equal((await f.request('ack',{fileKey:FILE,sessionId:p.id,results:[value]},{plugin:true,token:pair.token})).status,200);
  }
});

test('plugin guards missing or wrong binding, changed selection and old generic writes before changing nodes',async()=>{
  const p=plugin(),snap=p.snapshot(),command={id:'bound',fileKey:FILE,sessionId:p.id,type:'patch-nodes',selectionRevision:snap.revision,targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'Must not write'}]}]};
  await assert.rejects(p.execute({...command,fileKey:OTHER}),/不匹配/);await assert.rejects(p.execute({...command,sessionId:'different'}),/不匹配/);
  p.page.selection=[p.frame];p.snapshot();const stale=await p.execute(command);assert.equal(stale.ok,false);assert.match(stale.summary,/未修改/);assert.equal(p.text.characters,'Initial');
  const legacy=await p.execute({...command,id:'legacy',type:'set-characters',nodeId:'1:1',characters:'No'});assert.equal(legacy.ok,false);assert.equal(p.text.characters,'Initial');
  const noKey=plugin(undefined);noKey.figma.fileKey=undefined;await assert.rejects(noKey.execute({...command,sessionId:noKey.id}),/fileKey/);
});

test('atomic preflight prevents partial writes and duplicate command IDs execute only once',async()=>{
  const p=plugin(),snap=p.snapshot(),command={id:'atomic',fileKey:FILE,sessionId:p.id,selectionRevision:snap.revision,type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'Safe'}]},{nodeId:'1:2',expectedType:'FRAME',patches:[{kind:'replace-text',value:'Invalid'}]}]};p.page.selection=[p.text,p.frame];
  const result=await p.execute(command);assert.equal(result.ok,false);assert.equal(p.text.characters,'Initial');assert.equal(p.undos,0);
  const next={...command,id:'once',targets:command.targets.slice(0,1)},success=await p.execute(next);assert.equal(success.ok,true);assert.equal(p.undos,1);p.text.characters='Peer later';const retry=await p.execute(next);assert.equal(retry.ok,true);assert.equal(p.text.characters,'Peer later');assert.equal(p.undos,1);
});

test('schema exports complex appearance as actual PNG assets and keeps simple view/text structure',async()=>{
  const p=plugin();p.frame.fills=[{type:'IMAGE',imageHash:'existing-pixels',scaleMode:'FILL'}];
  const value=await p.execute({id:'schema',fileKey:FILE,sessionId:p.id,type:'export-schema',nodeId:p.frame.id});assert.equal(value.ok,true);assert.equal(value.data.nodeTree.nodeType,'image');const asset=value.data.imageMap[value.data.nodeTree.imageId];assert.equal(asset.fileName,'figma-1-2.png');assert.ok(Buffer.from(asset.dataURL.split(',')[1],'base64').subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));assert.ok(value.data.metadata.notes.length);
});

test('timeouts never report success, abort prevents undispatched writes and revoked sessions cannot pull or ack',async t=>{
  const f=await fixture(t,{commandTimeoutMs:35}),pair=await f.pair();
  const pending=f.service.execute({projectId:1,fileKey:FILE,sessionId:SESSION,type:'get-node',nodeId:'1:1'});await assert.rejects(pending,error=>error.status===504);
  const controller=new AbortController(),cancelled=f.service.execute({projectId:1,fileKey:FILE,sessionId:SESSION,selectionRevision:1,type:'create-frame',signal:controller.signal});await new Promise(resolve=>setTimeout(resolve,1));controller.abort();await assert.rejects(cancelled,error=>error.status===499);assert.deepEqual((await f.pull(pair)).data.commands,[]);
  assert.equal((await f.request('pair',{action:'revoke',projectId:1,pairingId:pair.pairingId})).status,200);assert.equal((await f.pull(pair)).status,403);
});

test('persistent pairing resumes only its file with a new session after restart and invalidates the old session',async t=>{
  const f=await fixture(t),paired=await f.pair();await f.restart();assert.equal((await f.request('status?projectId=1')).data.sessions.length,0);
  const wrong=await f.request('pair',{token:paired.token,fileKey:OTHER,sessionId:'resumed'},{plugin:true});assert.equal(wrong.status,403);
  const resumed=await f.request('pair',{token:paired.token,fileKey:FILE,sessionId:'resumed'},{plugin:true});assert.equal(resumed.status,200);
  assert.equal((await f.pull(paired)).status,403);const current=resumed.data;assert.equal((await f.request('selection',{fileKey:FILE,sessionId:'resumed',snapshot:snapshot(FILE,'resumed')},{plugin:true,token:current.token})).status,200);assert.equal((await f.service.getContext({projectId:1,fileKey:FILE})).sessionId,'resumed');
});

test('a live plugin re-publishes its current selection on the first poll after a backend restart',async t=>{
  const f=await fixture(t),p=plugin(),routes=[];
  const ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin,fetchImpl:(url,options)=>{
    routes.push(new URL(url).pathname.split('/').at(-1));
    return fetch(url,options);
  }});
  const code=(await f.request('pair',{action:'create',projectId:1})).data.code;
  await ui.pair(code);
  await ui.tick();
  const binding={projectId:1,fileKey:FILE,sessionId:p.id};
  const before=await f.service.getContext(binding);
  await f.restart();
  await assert.rejects(f.service.getContext(binding),/未在线/);
  routes.length=0;

  await ui.tick();
  const after=await f.service.getContext(binding);
  assert.deepEqual(routes,['pull','selection','pull']);
  assert.equal(after.selectionRevision,before.selectionRevision);
  assert.equal(after.nodes[0].id,p.text.id);
  assert.equal(p.undos,0);
  assert.deepEqual(ui.errors,[]);
});

test('project directory changes and symlink materialization cannot silently redirect a pairing',async t=>{
  const f=await fixture(t),pair=await f.pair();f.projects.set('1',{id:1,projectPath:f.projects.get('2').projectPath});assert.equal((await f.pull(pair)).status,409);await assert.rejects(f.service.getContext({projectId:1,fileKey:FILE}),error=>error.status===409);
  const file=path.join(f.dataDir,'figma-plugin','code.js');await fs.unlink(file);await fs.symlink(path.join(f.dataDir,'untouched'),file);await assert.rejects(f.service.preparePlugin(),/符号链接/);await assert.rejects(fs.access(path.join(f.dataDir,'untouched')));
});

test('repeated metadata reads do not rewrite watched plugin files or trigger needless hot reloads',async t=>{
  const f=await fixture(t),first=await f.service.preparePlugin(),file=path.join(first.pluginDirectory,'code.js'),before=await fs.stat(file);
  await new Promise(resolve=>setTimeout(resolve,5));await Promise.all([f.service.preparePlugin(),f.service.preparePlugin(),f.request('metadata')]);const after=await fs.stat(file);assert.equal(after.ino,before.ino);assert.equal(after.mtimeMs,before.mtimeMs);
});

test('a user Figma-assigned manifest ID survives repeated preparation and a new service port without needless rewrites',async t=>{
  const f=await fixture(t),prepared=await f.service.preparePlugin(),manifestPath=prepared.manifestPath,manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'));
  assert.equal(manifest.id,'m0-local-figma-bridge');manifest.id='1234567890123456789';await fs.writeFile(manifestPath,JSON.stringify(manifest,null,2)+'\n');const before=await fs.stat(manifestPath),codeBefore=await fs.stat(path.join(prepared.pluginDirectory,'code.js'));
  await new Promise(resolve=>setTimeout(resolve,5));await f.service.preparePlugin();await f.request('metadata');const same=await fs.stat(manifestPath);assert.equal(same.ino,before.ino);assert.equal(same.mtimeMs,before.mtimeMs);assert.equal(JSON.parse(await fs.readFile(manifestPath,'utf8')).id,manifest.id);
  const restarted=createFigmaBridge({dataDir:f.dataDir,port:4999,resolveProject:id=>f.projects.get(String(id))});t.after(()=>restarted.close());await restarted.preparePlugin();
  const changed=JSON.parse(await fs.readFile(manifestPath,'utf8'));assert.equal(changed.id,manifest.id);assert.deepEqual(changed.networkAccess.allowedDomains,['none']);assert.deepEqual(changed.networkAccess.devAllowedDomains,['http://localhost:4317','http://localhost:5273','http://localhost:4999']);assert.match(await fs.readFile(path.join(prepared.pluginDirectory,'ui.html'),'utf8'),/http:\/\/127\.0\.0\.1:4999/);const codeAfter=await fs.stat(path.join(prepared.pluginDirectory,'code.js'));assert.equal(codeAfter.ino,codeBefore.ino);assert.equal(codeAfter.mtimeMs,codeBefore.mtimeMs);
  const portChanged=await fs.stat(manifestPath);await new Promise(resolve=>setTimeout(resolve,5));await Promise.all([restarted.preparePlugin(),restarted.preparePlugin()]);const stable=await fs.stat(manifestPath);assert.equal(stable.ino,portChanged.ino);assert.equal(stable.mtimeMs,portChanged.mtimeMs);
});

test('actual plugin UI pairs, polls the local HTTP queue, executes the VM scene and posts a native receipt',async t=>{
  const f=await fixture(t),p=plugin(),ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin}),created=(await f.request('pair',{action:'create',projectId:1})).data;await ui.pair(created.code);
  async function until(action){for(let count=0;count<100;count++){const value=await action();if(value)return value;await new Promise(resolve=>setTimeout(resolve,2));}throw Error('Plugin UI timeout: '+ui.log)}
  const context=await until(async()=>{try{return await f.service.getContext({projectId:1,fileKey:FILE,sessionId:p.id})}catch{}});assert.match(ui.status,/已配对/);
  const promise=f.service.execute({projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:context.selectionRevision,type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'UI → HTTP → Plugin → ack'}]}]});await new Promise(resolve=>setTimeout(resolve,2));await ui.tick();const result=await promise;assert.equal(result.ok,true);assert.equal(p.text.characters,'UI → HTTP → Plugin → ack');assert.equal(p.undos,1);assert.equal(ui.errors.length,0);assert.ok(p.storage.size);
  const fresh=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:p.id});assert.ok(fresh.selectionRevision>context.selectionRevision,'selection upload precedes final ack');
  assert.equal(result.result.selectionRevision,fresh.selectionRevision);
  const next=f.service.execute({projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:result.result.selectionRevision,type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'resize',width:{mode:'absolute',value:240},height:{mode:'absolute',value:120}},{kind:'move',x:{mode:'absolute',value:50},y:{mode:'delta',value:15}}]}]});await new Promise(resolve=>setTimeout(resolve,2));await ui.tick();const resized=await next;assert.equal(resized.ok,true);assert.equal(p.text.width,240);assert.equal(p.text.height,120);assert.equal(p.text.x,50);assert.equal(p.text.y,35);assert.equal(p.undos,2);assert.ok(resized.result.selectionRevision>result.result.selectionRevision);
  const saved=[...p.storage.values()][0],persisted=saved.version===2?saved.endpoints[f.origin]:saved;assert.equal(persisted.fileKey,FILE);assert.ok(!ui.log.includes(persisted.token));
});

test('native creation, explicit selection and context commands use the bound current file and revision',async()=>{
  const p=plugin();let current=p.snapshot();const frame=await p.execute({id:'frame-create',fileKey:FILE,sessionId:p.id,selectionRevision:current.revision,type:'create-frame',name:'Created frame',width:320,height:240,x:20,y:30});assert.equal(frame.ok,true);assert.equal(p.nodes.get(frame.nodeId).width,320);assert.equal(p.undos,1);
  current=p.snapshot();const text=await p.execute({id:'text-create',fileKey:FILE,sessionId:p.id,selectionRevision:current.revision,type:'create-text',name:'Created text',characters:'真实文本',fontSize:24,parentId:frame.nodeId});assert.equal(text.ok,true);assert.equal(p.nodes.get(text.nodeId).characters,'真实文本');assert.equal(p.nodes.get(text.nodeId).parent.id,frame.nodeId);assert.equal(p.undos,2);
  const select=await p.execute({id:'select',fileKey:FILE,sessionId:p.id,type:'select-node',nodeId:'1:1'});assert.equal(select.ok,true);assert.equal(p.page.selection[0].id,'1:1');const context=await p.execute({id:'context',fileKey:FILE,sessionId:p.id,type:'read-context'});assert.equal(context.data.content.nodes[0].id,'1:1');assert.equal(context.data.content.fileKey,FILE);
});

test('a lost acknowledgement response retries only the receipt before the command lease expires',async t=>{
  const f=await fixture(t,{leaseMs:8000,commandTimeoutMs:1000}),p=plugin(),ackBodies=[];
  const ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin,fetchImpl:async(url,options)=>{
    const response=await fetch(url,options);
    if(!String(url).endsWith('/ack'))return response;
    ackBodies.push(JSON.parse(options.body));
    if(ackBodies.length===1){await response.text();throw new TypeError('simulated lost acknowledgement response');}
    return response;
  }});
  const code=(await f.request('pair',{action:'create',projectId:1})).data.code;
  await ui.pair(code);
  const context=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:p.id});
  const promise=f.service.execute({projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:context.selectionRevision,
    type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'Only one write'}]}]});
  await new Promise(resolve=>setTimeout(resolve,5));
  await ui.tick();
  const result=await promise;
  for(let count=0;count<50&&ackBodies.length<2;count++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(ackBodies.length,2);
  assert.deepEqual(ackBodies[0],ackBodies[1]);
  assert.equal(ui.requests.filter(url=>new URL(url).pathname.endsWith('/pull')).length,1);
  assert.equal(p.undos,1);
  assert.equal(p.text.characters,'Only one write');
  const saved=(await f.request(`results/${result.id}?projectId=1&fileKey=${FILE}&sessionId=${p.id}`)).data;
  assert.equal(saved.status,'completed');
  assert.equal(saved.lateResult,undefined);
});

test('a lost receipt can still be recovered on command lease redelivery after a direct retry fails',async t=>{
  const f=await fixture(t,{leaseMs:5}),p=plugin();let lost=2;const ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin,fetchImpl:async(url,options)=>{if(String(url).endsWith('/ack')&&lost>0){lost--;return new Response(JSON.stringify({error:'simulated lost receipt'}),{status:502,headers:{'content-type':'application/json'}})}return fetch(url,options)}});
  const code=(await f.request('pair',{action:'create',projectId:1})).data.code;await ui.pair(code);await new Promise(resolve=>setTimeout(resolve,5));const context=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:p.id});
  const promise=f.service.execute({projectId:1,fileKey:FILE,sessionId:p.id,selectionRevision:context.selectionRevision,type:'patch-nodes',targets:[{nodeId:'1:1',expectedType:'TEXT',patches:[{kind:'replace-text',value:'First execution'}]}]});await new Promise(resolve=>setTimeout(resolve,2));await ui.tick();await new Promise(resolve=>setTimeout(resolve,10));assert.equal(p.undos,1);p.text.characters='Peer change after execution';await ui.tick();const result=await promise;assert.equal(result.ok,true);assert.equal(p.undos,1);assert.equal(p.text.characters,'Peer change after execution');assert.match(ui.log,/回执提交失败/);
});

test('a scoped write rejected at first Bridge delivery never reaches the old plugin',async t=>{
  const f=await fixture(t),p=plugin(),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const project=f.projects.get('1');
  project.figmaKey=FILE;
  const attempts=[];
  const pending=f.service.execute(manualPatch(state,[{nodeId:p.text.id,expectedType:'TEXT',
    patches:[{kind:'replace-text',value:'Astrix pending write'}]}]),{
    beforeDispatch({redelivery}){
      attempts.push(redelivery);
      if(project.figmaKey!==FILE)throw Error('当前项目已切换 Figma 文件');
    },
  });
  const rejected=assert.rejects(pending,error=>error.status===409&&/切换 Figma 文件/.test(error.message));
  project.figmaKey=OTHER;
  for(let attempt=0;attempt<30&&!attempts.length;attempt++){
    assert.deepEqual((await f.pull(pair)).data.commands,[]);
  }
  assert.deepEqual(attempts,[false]);
  await rejected;
  assert.equal(p.text.characters,'Initial');
  assert.equal(p.undos,0);

  const queuedRead=await f.command({sessionId:p.id,type:'get-node',nodeId:p.text.id});
  const pulled=await f.pull(pair);
  assert.deepEqual(pulled.data.commands.map(({id})=>id),[queuedRead.data.id]);
});

test('a scoped write that cannot be redelivered keeps late receipts without reporting the first delivery as cancelled',async t=>{
  const f=await fixture(t,{leaseMs:5}),p=plugin(),state=p.snapshot();
  const pair=await f.pair({sessionId:p.id,selection:state});
  const attempts=[];
  let stillBound=true;
  const pending=f.service.execute(manualPatch(state,[{nodeId:p.text.id,expectedType:'TEXT',
    patches:[{kind:'replace-text',value:'Previously delivered'}]}]),{
    beforeDispatch({redelivery}){
      attempts.push(redelivery);
      if(!stillBound)throw Error('Figma 文件已变化，本次修改没有执行');
    },
  });
  const rejected=assert.rejects(pending,error=>{
    assert.equal(error.status,409);
    assert.match(error.message,/上次发送的结果尚未确认/);
    assert.doesNotMatch(error.message,/没有执行/);
    return true;
  });
  const command=await pullCommand(f,pair),pluginReceipt=await p.execute(command);
  assert.equal(pluginReceipt.ok,true);
  assert.equal(p.text.characters,'Previously delivered');
  stillBound=false;
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual((await f.pull(pair)).data.commands,[]);
  assert.deepEqual(attempts,[false,true]);
  await rejected;
  assert.equal((await submitAck(f,pair,pluginReceipt)).status,200);
  const response=await f.request('results/'+command.id+'?'+new URLSearchParams({projectId:1,fileKey:FILE,sessionId:p.id}));
  assert.equal(response.data.status,'rejected');
  assert.equal(response.data.result.ok,false);
  assert.equal(response.data.lateResult.ok,true);
  assert.equal(p.undos,1);
});

test('a scoped write stopped during its asynchronous delivery check is never leased',async t=>{
  const f=await fixture(t),pair=await f.pair();
  const controller=new AbortController();
  let markEntered,finishCheck,checking=false;
  const entered=new Promise(resolve=>{markEntered=resolve;});
  const check=new Promise(resolve=>{finishCheck=resolve;});
  const pending=f.service.execute(manualPatch(snapshot(),[{nodeId:selected.id,expectedType:'TEXT',
    patches:[{kind:'replace-text',value:'Cancelled operation'}]}],{signal:controller.signal}),{
    beforeDispatch(){
      checking=true;
      markEntered();
      return check;
    },
  });
  const rejected=assert.rejects(pending,error=>error.status===499);
  const pulling=(async()=>{
    for(let attempt=0;attempt<30;attempt++){
      const response=await f.pull(pair);
      if(checking)return response;
    }
    assert.fail('Expected a scoped write to reach the delivery check');
  })();
  await Promise.race([entered,pulling]);
  controller.abort();
  finishCheck();
  await rejected;
  assert.deepEqual((await pulling).data.commands,[]);
});

test('cancelled in-flight commands keep late native receipts separate and never resurrect a successful promise',async t=>{
  const f=await fixture(t),pair=await f.pair(),controller=new AbortController(),promise=f.service.execute({projectId:1,fileKey:FILE,sessionId:SESSION,type:'get-node',nodeId:'1:1',signal:controller.signal});await new Promise(resolve=>setTimeout(resolve,2));const command=(await f.pull(pair)).data.commands[0];controller.abort();await assert.rejects(promise,error=>error.status===499);
  assert.equal((await f.request('ack',{fileKey:FILE,sessionId:SESSION,results:[receipt(command,{changedNodeIds:[],data:{format:'JSON_REST_V1',content:{document:{id:'1:1'}}}})]},{plugin:true,token:pair.token})).status,200);
  const result=(await f.request('results/'+command.id+'?projectId=1&fileKey='+FILE+'&sessionId='+SESSION)).data;assert.equal(result.status,'cancelled');assert.equal(result.result,undefined);assert.equal(result.lateResult.ok,true);
});

const bridgeMotionTracks=[{field:'OPACITY',keyframes:[
  {time:0,value:0,easing:'LINEAR'},
  {time:0.45,value:1,easing:'EASE_OUT'},
]}];
const motionSelection=()=>({...snapshot(),nodes:[{...selected,supports:{...selected.supports,motion:true}}]});
function motionInput(state,type,overrides={}){
  const nodeId=state.nodes[0].id;
  return {projectId:1,fileKey:state.fileKey,sessionId:state.sessionId,pageId:state.pageId,selectionRevision:state.revision,
    targetNodeIds:[nodeId],nodeId,type,...overrides};
}
function motionState(overrides={}){
  return {status:'ready',id:selected.id,name:selected.name,type:selected.type,parentId:'1:10',
    timeline:{id:'1:10',duration:0.2},tracks:[],trackIdentity:[],blocked:[],styleCount:0,
    canAnimate:true,locked:false,writeCapable:true,...overrides};
}
function motionResult(command,content,overrides={}){
  return receipt(command,{nodeId:command.nodeId,pageId:command.pageId,selectionRevision:command.selectionRevision,
    data:{encoding:'json',mimeType:'application/json',nodeId:command.nodeId,content},changedNodeIds:[],...overrides});
}

test('only the bounded internal motion entry accepts a verified single native motion selection',async t=>{
  const f=await fixture(t);
  const selection=motionSelection();
  const pair=await f.pair({selection});
  for(const type of ['get-motion','apply-motion']){
    for(const route of ['commands','manual-commands']){
      assert.equal((await f.request(route,motionInput(selection,type))).status,403);
    }
  }
  assert.deepEqual((await f.pull(pair)).data.commands,[]);
  await assert.rejects(f.service.execute(motionInput(selection,'get-motion',{targetNodeIds:[]})),/唯一选区/);
  await assert.rejects(f.service.execute(motionInput(selection,'get-motion',{pageId:'0:9'})),/动效选区已变化/);
  await assert.rejects(f.service.execute(motionInput(selection,'apply-motion',{preset:[],expected:'[]'})),/轨道无效/);
  const unsupported=snapshot(FILE,SESSION,selection.revision+1);
  assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:unsupported},{plugin:true,token:pair.token})).status,200);
  await assert.rejects(f.service.execute(motionInput(unsupported,'get-motion')),/未开放插件动效/);
});

test('native motion read and write receipts must match the original scope and requested tracks',async t=>{
  const f=await fixture(t,{leaseMs:5,commandTimeoutMs:3000});
  const selection=motionSelection(),pair=await f.pair({selection});
  const reading=f.service.execute(motionInput(selection,'get-motion'));
  const readCommand=await pullCommand(f,pair);
  const inspected=motionState();
  assert.equal((await submitAck(f,pair,motionResult(readCommand,inspected,{pageId:'0:9'}))).status,409);
  assert.equal((await submitAck(f,pair,motionResult(readCommand,inspected,{changedNodeIds:[selected.id]}))).status,409);
  assert.equal((await submitAck(f,pair,motionResult(readCommand,inspected))).status,200);
  assert.deepEqual((await reading).result.data.content,inspected);

  const applying=f.service.execute(motionInput(selection,'apply-motion',{preset:bridgeMotionTracks,expected:'[]'}));
  const applyCommand=await pullCommand(f,pair);
  assert.equal(applyCommand.expectedType,selected.type);
  assert.deepEqual(applyCommand.preset,bridgeMotionTracks);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual((await f.pull(pair)).data.commands,[],'A possibly executed write is never leased again');
  const applied=motionState({tracks:bridgeMotionTracks,trackIdentity:[['OPACITY','track',null,['before','after']]],
    timeline:{id:'1:10',duration:0.45},applied:true,mutatedNodeIds:[selected.id,'1:10']});
  const confirmation={changedNodeIds:[selected.id],selectionRevisionAfter:selection.revision+1};
  const unmatching=motionState({...applied,tracks:[{...bridgeMotionTracks[0],keyframes:[
    ...bridgeMotionTracks[0].keyframes.slice(0,1),{...bridgeMotionTracks[0].keyframes[1],value:0.6},
  ]}]});
  assert.equal((await submitAck(f,pair,motionResult(applyCommand,unmatching,confirmation))).status,409);
  assert.equal((await submitAck(f,pair,motionResult(applyCommand,applied,{...confirmation,selectionRevisionAfter:selection.revision+2}))).status,409);
  assert.equal((await submitAck(f,pair,motionResult(applyCommand,applied,{...confirmation,changedNodeIds:[selected.id,'1:10']}))).status,409);
  assert.equal((await submitAck(f,pair,motionResult(applyCommand,applied,confirmation))).status,200);
  const verified=await applying;
  assert.equal(verified.result.selectionRevisionAfter,selection.revision+1);
  assert.deepEqual(verified.result.data.content,applied);
});

test('a motion write rechecks the latest paired selection after an asynchronous dispatch guard',async t=>{
  const f=await fixture(t),selection=motionSelection(),pair=await f.pair({selection});
  let calls=0;
  const applying=f.service.execute(motionInput(selection,'apply-motion',{preset:bridgeMotionTracks,expected:'[]'}),{
    async beforeDispatch(){
      calls++;
      const moved={...selection,revision:selection.revision+1,pageId:'0:9'};
      assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:moved},{plugin:true,token:pair.token})).status,200);
    },
  });
  const rejected=assert.rejects(applying,error=>error.status===409&&/选区已变化/.test(error.message));
  for(let attempt=0;attempt<30&&!calls;attempt++){
    assert.deepEqual((await f.pull(pair)).data.commands,[]);
  }
  await rejected;
  assert.equal(calls,1);
});

function imageFillSelection(indices=[2]){
  return {...snapshot(),nodes:[{id:'1:2',type:'RECTANGLE',name:'原图层',supports:{imageFill:true},imageFillIndices:indices}]};
}

function imageFillInput(state,overrides={}){
  return motionInput(state,'replace-image-fill',{imageAsset:{contentType:'image/png',base64:pngBytes().toString('base64')},...overrides});
}

function imageFillResult(command,contentOverrides={},overrides={}){
  const {nodeId,pageId,selectionRevision,expectedType,fillIndex,imageAsset}=command;
  return receipt(command,{nodeId,pageId,selectionRevision,changedNodeIds:[nodeId],data:{
    nodeId,format:'IMAGE_FILL',encoding:'json',mimeType:'application/json',
    content:{id:nodeId,type:expectedType,name:'原图层',fillIndex,scaleMode:'CROP',changed:true,
      imageHash:'native-image',assetId:imageAsset.id,bytesVerified:true,...contentOverrides},
  },...overrides});
}

test('image fill replacement is limited to the internal entry, explicit matching paints and valid local raster bytes',async t=>{
  const f=await fixture(t),selection=imageFillSelection([0,2]),pair=await f.pair({selection});
  const route=imageFillInput(selection,{fillIndex:2});
  assert.equal((await f.request('commands',route)).status,403);
  assert.equal((await f.request('manual-commands',route)).status,403);
  await assert.rejects(f.service.execute(imageFillInput(selection)),/多个图片填充/);
  await assert.rejects(f.service.execute({...route,fillIndex:1}),/序号无效/);
  await assert.rejects(f.service.execute({...route,fillIndex:null}),/序号无效/);
  await assert.rejects(f.service.execute({...route,selectionRevision:selection.revision+1}),/选区版本已改变/);
  await assert.rejects(f.service.execute({...route,targetNodeIds:[route.nodeId,'1:3']}),/唯一选区/);
  await assert.rejects(f.service.execute({...route,imageAsset:{...route.imageAsset,contentType:'image/jpeg'}}),error=>error.status===415);
  await assert.rejects(f.service.execute({...route,imageAsset:{contentType:'image/png',url:'https://outside.invalid/image.png'}}),
    /来自本地附件/);
  const malformed={...selection,revision:selection.revision+1,nodes:[{...selection.nodes[0],imageFillIndices:[2,2]}]};
  const send=state=>f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:state},{plugin:true,token:pair.token});
  assert.equal((await send(malformed)).status,200);
  const context=await f.service.getContext({projectId:1,fileKey:FILE,sessionId:SESSION});
  assert.equal(context.nodes[0].supports.imageFill,undefined);
  assert.equal(context.nodes[0].imageFillIndices,undefined);
  await assert.rejects(f.service.execute(imageFillInput(malformed,{fillIndex:2})),/没有可替换/);
  assert.deepEqual((await f.pull(pair)).data.commands,[]);
});

test('a full-size attachment gets one lease and only a receipt proving the expected bytes and target confirms it',async t=>{
  const f=await fixture(t,{leaseMs:5,commandTimeoutMs:3000});
  const selection=imageFillSelection(),pair=await f.pair({selection});
  const bytes=pngBytes({pad:3*1024*1024-pngBytes().length-22});
  assert.equal(bytes.length,3*1024*1024);
  const imageAsset={contentType:'image/png',base64:bytes.toString('base64')};
  await assert.rejects(f.service.execute(imageFillInput(selection,{imageAsset:{...imageAsset,base64:imageAsset.base64+'AAAA'}})),
    error=>error.status===413);
  const applying=f.service.execute(imageFillInput(selection,{imageAsset}));
  const command=await pullCommand(f,pair);
  assert.equal(command.fillIndex,2);
  assert.equal(command.imageAsset.width,1);
  assert.equal(command.imageAsset.height,1);
  assert.equal(command.imageAsset.id,createHash('sha256').update(bytes).digest('hex'));
  assert.equal(command.imageAsset.base64,imageAsset.base64);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual((await f.pull(pair)).data.commands,[]);
  for(const bad of [
    imageFillResult(command,{bytesVerified:false}),
    imageFillResult(command,{assetId:'wrong'}),
    imageFillResult(command,{fillIndex:1}),
    imageFillResult(command,{changed:false}),
    imageFillResult(command,{}, {pageId:'0:9'}),
    imageFillResult(command,{}, {selectionRevisionAfter:selection.revision+2}),
  ])assert.equal((await submitAck(f,pair,bad)).status,409);
  const matching=imageFillResult(command,{extraBase64:'omit'},{selectionRevisionAfter:selection.revision+1});
  assert.equal((await submitAck(f,pair,matching)).status,200);
  const verified=await applying;
  assert.equal(verified.result.selectionRevisionAfter,selection.revision+1);
  assert.equal(verified.result.data.content.assetId,command.imageAsset.id);
  assert.equal(verified.result.data.content.extraBase64,undefined);
  assert.equal((await submitAck(f,pair,matching)).status,200,'A retried receipt does not need retained image bytes');
});

test('image fill writes revalidate the exact selection after an asynchronous dispatch guard',async t=>{
  const f=await fixture(t),selection=imageFillSelection(),pair=await f.pair({selection});
  let calls=0;
  const applying=f.service.execute(imageFillInput(selection),{
    async beforeDispatch(){
      calls++;
      const moved={...selection,revision:selection.revision+1,pageId:'0:9'};
      assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:moved},{plugin:true,token:pair.token})).status,200);
    },
  });
  const rejected=assert.rejects(applying,error=>error.status===409&&/图片填充选区已变化/.test(error.message));
  for(let attempt=0;attempt<30&&!calls;attempt++)assert.deepEqual((await f.pull(pair)).data.commands,[]);
  await rejected;
  assert.equal(calls,1);
});

const svgMarkup='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 16"><path d="M0 0H20V16Z" /></svg>';
const svgFrame={id:'1:2',type:'FRAME',name:'Design frame'};

function svgImportInput(state,overrides={}){
  return {projectId:1,type:'import-svg',fileKey:state.fileKey,sessionId:state.sessionId,pageId:state.pageId,
    selectionRevision:state.revision,targetNodeIds:state.nodes.map(node=>node.id),
    svgAsset:{base64:Buffer.from(svgMarkup).toString('base64'),name:'Brand icon.svg'},...overrides};
}

function svgImportResult(command,contentOverrides={},overrides={}){
  const nodeId=contentOverrides.id||'1:10';
  return receipt(command,{nodeId,pageId:command.pageId,selectionRevision:command.selectionRevision,changedNodeIds:[nodeId],
    data:{nodeId,format:'SVG_IMPORT',encoding:'json',mimeType:'application/json',
      content:{id:nodeId,name:command.name,type:'FRAME',pageId:command.pageId,parentId:command.parentId||command.pageId,
        width:20,height:16,vectorCount:1,assetId:command.vectorAsset.id,...contentOverrides}},...overrides});
}

test('SVG attachment imports require internal authorization, bounded static bytes and exact captured scope',async t=>{
  const f=await fixture(t),state={...snapshot(),nodes:[svgFrame]},pair=await f.pair({selection:state});
  const send=snapshot=>f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot},{plugin:true,token:pair.token});
  const forbidden=svgImportInput(state);
  for(const route of ['commands','manual-commands'])assert.equal((await f.request(route,forbidden)).status,403);
  await assert.rejects(f.service.execute(forbidden),error=>error.status===409&&/未开放 SVG 导入/.test(error.message));

  const enabled={...state,revision:state.revision+1,supportsSvgImport:true};
  assert.equal((await send(enabled)).status,200);
  assert.equal((await f.service.getContext({projectId:1,fileKey:FILE,sessionId:SESSION})).selection.supportsSvgImport,true);
  for(const overrides of [{sessionId:undefined},{pageId:'0:9'},{targetNodeIds:[]},{parentId:'1:3'}])
    await assert.rejects(f.service.execute(svgImportInput(enabled,overrides)),error=>error.status===409);
  await assert.rejects(f.service.execute(svgImportInput(enabled,{targetNodeIds:[svgFrame.id,svgFrame.id]})),/重复图层/);
  await assert.rejects(f.service.execute(svgImportInput(enabled,{svgAsset:{...forbidden.svgAsset,url:'https://outside.invalid/vector.svg'}})),
    /已上传的 SVG 附件/);
  await assert.rejects(f.service.execute(svgImportInput(enabled,{svgAsset:{base64:forbidden.svgAsset.base64+' '}})),/编码无效/);
  await assert.rejects(f.service.execute(svgImportInput(enabled,{svgAsset:{base64:'A'.repeat(4*1024*1024+4)}})),
    error=>error.status===413);
  for(const markup of ['<svg><use href="https://outside.invalid/a.svg#a"/></svg>','<svg><image href="data:image/png;base64,AAAA"/></svg>',
    '<svg><script/></svg>']){
    await assert.rejects(f.service.execute(svgImportInput(enabled,{svgAsset:{base64:Buffer.from(markup).toString('base64')}})),
      error=>error.status===415);
  }
  const truncated={...enabled,revision:enabled.revision+1,selectionTruncated:true};
  assert.equal((await send(truncated)).status,200);
  await assert.rejects(f.service.execute(svgImportInput(truncated)),error=>error.status===409);
  const locked={...enabled,revision:truncated.revision+1,nodes:[{...svgFrame,locked:true}]};
  assert.equal((await send(locked)).status,200);
  await assert.rejects(f.service.execute(svgImportInput(locked,{parentId:svgFrame.id})),error=>error.status===409);
  assert.deepEqual((await f.pull(pair)).data.commands,[]);
});

test('SVG imports lease once and accept only the native receipt for a new editable frame in the captured container',async t=>{
  const f=await fixture(t,{leaseMs:5,commandTimeoutMs:3000});
  const state={...snapshot(),supportsSvgImport:true,nodes:[svgFrame]},pair=await f.pair({selection:state});
  const importing=f.service.execute(svgImportInput(state,{parentId:svgFrame.id}));
  const command=await pullCommand(f,pair);
  const assetId=createHash('sha256').update(svgMarkup).digest('hex');
  assert.equal(command.parentId,svgFrame.id);
  assert.deepEqual(command.targetNodeIds,[svgFrame.id]);
  assert.deepEqual(command.vectorAsset,{id:assetId,markup:svgMarkup});
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual((await f.pull(pair)).data.commands,[],'A possibly applied SVG import must never be redelivered');
  for(const result of [
    svgImportResult(command,{id:svgFrame.id}),
    svgImportResult(command,{parentId:command.pageId}),
    svgImportResult(command,{assetId:'wrong'}),
    svgImportResult(command,{vectorCount:0}),
    svgImportResult(command,{type:'RECTANGLE'}),
    svgImportResult(command,{},{pageId:'0:9'}),
    svgImportResult(command,{},{changedNodeIds:['1:10',svgFrame.id]}),
    svgImportResult(command,{},{selectionRevisionAfter:state.revision+2}),
  ])assert.equal((await submitAck(f,pair,result)).status,409);
  const result=svgImportResult(command,{markup:'must not be returned'},{selectionRevisionAfter:state.revision+1});
  assert.equal((await submitAck(f,pair,result)).status,200);
  const verified=(await importing).result;
  assert.deepEqual(verified.data.content,{
    id:'1:10',name:'Brand icon.svg',type:'FRAME',pageId:'0:1',parentId:svgFrame.id,width:20,height:16,vectorCount:1,assetId,
  });
  assert.equal((await submitAck(f,pair,result)).status,200,'A retried receipt needs only retained digest metadata');
});

test('an SVG page import retains an empty selection and revalidates after asynchronous dispatch guards',async t=>{
  const f=await fixture(t),state={...snapshot(),supportsSvgImport:true,nodes:[]},pair=await f.pair({selection:state});
  const creating=f.service.execute(svgImportInput(state));
  const command=await pullCommand(f,pair);
  assert.equal(command.parentId,undefined);
  assert.deepEqual(command.targetNodeIds,[]);
  assert.equal((await submitAck(f,pair,svgImportResult(command))).status,200);
  assert.equal((await creating).result.data.content.parentId,state.pageId);

  let calls=0;
  const rejected=assert.rejects(f.service.execute(svgImportInput(state),{
    async beforeDispatch(){
      calls++;
      const moved={...state,revision:state.revision+1,pageId:'0:9'};
      assert.equal((await f.request('selection',{fileKey:FILE,sessionId:SESSION,snapshot:moved},{plugin:true,token:pair.token})).status,200);
    },
  }),error=>error.status===409&&/SVG 导入页面或选区已变化/.test(error.message));
  for(let attempt=0;attempt<30&&!calls;attempt++)assert.deepEqual((await f.pull(pair)).data.commands,[]);
  await rejected;
  assert.equal(calls,1);
});

test('the materialized plugin imports an attachment through its HTTP UI and confirms a native editable frame',async t=>{
  const f=await fixture(t,{commandTimeoutMs:3000});
  const {pluginDirectory}=await f.service.preparePlugin();
  const sourceCode=await fs.readFile(path.join(pluginDirectory,'code.js'),'utf8');
  const p=plugin(FILE,{sourceCode,vectors:true});
  const ui=await createPluginUiHarness({plugin:p,baseUrl:f.origin});
  const {code}=(await f.request('pair',{action:'create',projectId:1})).data;
  await ui.pair(code);
  const binding={projectId:1,fileKey:FILE,sessionId:p.id};
  const {selection}=await f.service.getContext(binding);
  assert.equal(selection.supportsSvgImport,true);
  const importing=f.service.execute(svgImportInput(selection));
  for(let attempt=0;attempt<30&&!p.vectorCreations.length;attempt++){
    await ui.tick();
    await new Promise(resolve=>setTimeout(resolve,2));
  }
  const {result}=await importing;
  assert.equal(result.ok,true,result.message);
  const {nodeId}=result;
  assert.equal(result.data.content.vectorCount,1);
  assert.equal(p.vectorCreations.length,1);
  assert.equal(p.nodes.get(nodeId).name,'Brand icon.svg');
  assert.equal(p.nodes.get(nodeId).parent.id,p.page.id);
  assert.deepEqual(p.nodes.get(nodeId).children.map(child=>child.type),['VECTOR']);
  assert.deepEqual(p.page.selection.map(node=>node.id),[p.text.id]);
  assert.equal(p.text.characters,'Initial');
  assert.equal(p.undos,1);
  assert.equal((await f.service.getContext(binding)).selectionRevision,result.selectionRevisionAfter);
  assert.deepEqual(ui.errors,[]);
});
