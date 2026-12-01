import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createFigmaBridge} from '../../../网页端/workbench/server/figma-bridge.mjs';
import {createFigmaWorkspace} from '../../../网页端/workbench/server/figma-workspace.mjs';
import {createFigmaAgentScope,createFigmaMcpGateway} from '../../../网页端/workbench/server/figma-agent.mjs';
import {createFigmaWebCapture} from '../../../网页端/workbench/server/figma-web-capture.mjs';
import {createPluginHarness,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';
import {createChatService} from '../../../网页端/workbench/server/chat.mjs';
import {createWorkflowService} from '../../../网页端/workbench/server/workflow.mjs';
import {createOriginalOpenCode,originalBinary} from '../../../网页端/workbench/server/opencode.mjs';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<150;i++){const v=await fn();if(v)return v;await pause(5);}throw Error('Figma fixture timed out');}
async function fixture(t,{initialSelection,prototype=false,images=false,imageFills,vectors=false,...options}={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'m0-figma-agent-')),project={id:1,projectPath:directory};
  const bridge=createFigmaBridge({dataDir:path.join(directory,'data'),port:4317,resolveProject:id=>String(id)==='1'?project:null,commandTimeoutMs:3000,...options});
  const server=http.createServer(async(req,res)=>{try{if(!await bridge.handle(req,res,new URL(req.url,'http://127.0.0.1'))){res.statusCode=404;res.end();}}catch(e){res.statusCode=e.status||500;res.end(JSON.stringify({error:e.message}));}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
  const plugin=createPluginHarness(undefined,{prototype,images,vectors});
  if(initialSelection==='page')plugin.page.selection=[];
  if(initialSelection==='frame')plugin.page.selection=[plugin.frame];
  if(initialSelection==='instance-sublayer'){
    plugin.nodes.delete(plugin.text.id);
    plugin.text.id='I5:10;20:30;40:50';
    plugin.nodes.set(plugin.text.id,plugin.text);
    plugin.frame.type='INSTANCE';
    plugin.frame.appendChild(plugin.text);
  }
  if(imageFills)plugin.page.selection[0].fills=structuredClone(imageFills);
  const ui=await createPluginUiHarness({plugin,baseUrl:origin});
  const code=await(await fetch(origin+'/__local/figma/bridge/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'create',projectId:1})})).json();await ui.pair(code.code);
  const live=await until(async()=>{try{return await bridge.getContext({projectId:1,fileKey:plugin.figma.fileKey,sessionId:plugin.id})}catch{}});
  const workspaceService=createFigmaWorkspace({bridge,api:{findProject:()=>project,save(){}},canvas:{target:async id=>({projectId:Number(id),files:{}})},port:4317});
  await workspaceService.set(1,{url:'https://www.figma.com/design/'+plugin.figma.fileKey+'/Fixture'});
  let pumping=false,paused=false;const timer=setInterval(async()=>{if(pumping||paused)return;pumping=true;try{await ui.tick()}finally{pumping=false}},8);
  t.after(async()=>{clearInterval(timer);while(pumping)await pause(5);bridge.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(directory,{recursive:true,force:true});});
  const context={...live,targetNodeIds:live.nodes.map(n=>n.id),...(initialSelection&&{targetKind:initialSelection==='page'?'page':'selection'})};
  return {directory,bridge,workspaceService,project,plugin,ui,context,origin,async pausePump(){paused=true;while(pumping)await pause(2);},resumePump(){paused=false;},scope:allowWrite=>createFigmaAgentScope({bridge,workspaceService,projectId:1,context,allowWrite})};
}
async function model(t,handler){const requests=[],server=http.createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks));requests.push(body);let message;try{message=await handler(body)}catch(error){message={role:'assistant',content:'test error: '+error.message};}res.writeHead(200,{'content-type':body.stream?'text/event-stream':'application/json'});const base={id:'figma-test',object:'chat.completion',created:1,model:body.model,usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}};if(body.stream){res.end('data: '+JSON.stringify({...base,choices:[{index:0,delta:message,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:message.tool_calls?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');}else res.end(JSON.stringify({...base,choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});return {requests,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',mode:'compatible',model:'figma-test',allowWriteTools:false,allowFigmaWriteTools:true};}
const tool=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:'call-'+Math.random(),type:'function',function:{name,arguments:JSON.stringify(args)}}]});

const replaceImageTool='figma_replace_image_fill';
const importSvgTool='figma_import_svg';
const chatRaster={
  id:'11111111-1111-4111-8111-111111111111',name:'封面.png',contentType:'image/png',
  bytes:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64'),
};
const chatSvg={
  id:'33333333-3333-4333-8333-333333333333',name:'图标素材.svg',contentType:'image/svg+xml',
  bytes:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24" viewBox="0 0 32 24"><path d="M0 0L32 0L24 24Z" fill="#347fee"/></svg>'),
};
const croppedImagePaint={type:'IMAGE',imageHash:'a'.repeat(40),scaleMode:'CROP',opacity:.45,
  imageTransform:[[.9,0,.1],[0,.8,.2]],filters:{contrast:.2}};

test('Bridge Agent replaces one explicit image fill from the scoped attachment and links the same layer',async t=>{
  const imageFills=[{type:'SOLID',color:{r:1,g:0,b:0}},croppedImagePaint,
    {...croppedImagePaint,imageHash:'b'.repeat(40),scaleMode:'FIT'}];
  const f=await fixture(t,{initialSelection:'frame',images:true,imageFills}),approvals=[],writes=[];
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    images:[chatRaster],confirmWrite:async summary=>approvals.push(summary),
    onWrite:(receipt,authorship)=>writes.push({receipt,authorship}),
  });
  const node=f.plugin.frame,id=node.id;
  assert.deepEqual(scope.context.nodes[0].imageFillIndices,[1,2]);
  assert.deepEqual((await scope.call('figma_get_context')).images,[
    {id:chatRaster.id,name:chatRaster.name,contentType:'image/png',size:chatRaster.bytes.length},
  ]);
  await assert.rejects(scope.call(replaceImageTool,{imageId:chatRaster.id}),/多个图片填充/);
  await assert.rejects(scope.call(replaceImageTool,{imageId:'22222222-2222-4222-8222-222222222222',fillIndex:1}),/当前任务/);
  await assert.rejects(scope.call(replaceImageTool,{imageId:chatRaster.id,fillIndex:1,nodeId:'not-the-selected-layer'}),/当前选区/);
  await assert.rejects(scope.forRole(true).call(replaceImageTool,{imageId:chatRaster.id,fillIndex:1}),/只允许/);
  assert.equal(f.plugin.undos,0);
  assert.equal(approvals.length,0);

  const result=await scope.call(replaceImageTool,{imageId:chatRaster.id,fillIndex:1});
  assert.equal(result.acknowledged,true);
  assert.equal(result.data.content.id,id);
  assert.equal(result.data.content.bytesVerified,true);
  const imageHash=createHash('sha1').update(chatRaster.bytes).digest('hex');
  assert.deepEqual(JSON.parse(JSON.stringify(node.fills)),[
    imageFills[0],{...croppedImagePaint,imageHash},imageFills[2],
  ]);
  assert.deepEqual(f.plugin.imageCreations[0].bytes,chatRaster.bytes);
  assert.deepEqual(approvals[0].targets,[{name:node.name,changes:['将第 2 个填充中的图片替换为「封面.png」']}]);
  assert.deepEqual(writes,[{receipt:{projectId:1,fileKey:f.context.fileKey,nodes:[{id,name:node.name}]},
    authorship:{operation:'edit',nodeIds:[id]}}]);
  assert.deepEqual(await scope.call(replaceImageTool,{imageId:chatRaster.id,fillIndex:1}),result);
  assert.equal(f.plugin.undos,1);
  assert.equal(approvals.length,1);
});

test('Bridge Agent keeps image tools scoped and refuses to replay a possibly executed replacement',async t=>{
  const f=await fixture(t,{initialSelection:'frame',images:true,imageFills:[croppedImagePaint]});
  const options={bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,images:[chatRaster]};
  const readOnly=await createFigmaAgentScope(options);
  assert.equal(readOnly.tools.some(entry=>entry.function.name===replaceImageTool),false);
  const noRaster=await createFigmaAgentScope({...options,images:[{...chatRaster,contentType:'image/svg+xml'}],allowWrite:true});
  assert.equal(noRaster.tools.some(entry=>entry.function.name===replaceImageTool),false);

  let reported=0;
  const scope=await createFigmaAgentScope({...options,allowWrite:true,onWrite:()=>reported++});
  const getImage=f.plugin.figma.getImageByHash;
  f.plugin.figma.getImageByHash=hash=>({...getImage(hash),async getBytesAsync(){throw Error('readback lost');}});
  await assert.rejects(scope.call(replaceImageTool,{imageId:chatRaster.id}),/核对.*原稿/);
  assert.notEqual(f.plugin.frame.fills[0].imageHash,croppedImagePaint.imageHash);
  await assert.rejects(scope.call(replaceImageTool,{imageId:chatRaster.id}),/已尝试写入/);
  assert.equal(f.plugin.undos,1);
  assert.equal(reported,0);
});

test('Bridge Agent imports a verified SVG as editable layers on its captured page and deduplicates the request',async t=>{
  const f=await fixture(t,{initialSelection:'page',vectors:true}),approvals=[],writes=[];
  const options={bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,
    images:[chatSvg,chatRaster],confirmWrite:async summary=>approvals.push(summary),
    onWrite:(receipt,authorship)=>writes.push({receipt,authorship})};
  const readOnly=await createFigmaAgentScope(options);
  assert.equal(readOnly.tools.some(entry=>entry.function.name===importSvgTool),false);
  const scope=await createFigmaAgentScope({...options,allowWrite:true});
  assert.equal(scope.context.supportsSvgImport,true);
  assert.match(scope.prompt,/figma_import_svg/);
  await assert.rejects(scope.call(importSvgTool,{imageId:chatRaster.id}),/SVG 附件/);
  await assert.rejects(scope.call(importSvgTool,{imageId:chatSvg.id,parentId:f.plugin.frame.id}),/唯一选中/);
  await assert.rejects(scope.call(importSvgTool,{imageId:chatSvg.id,url:'https://example.invalid/icon.svg'}),/核对参数/);
  assert.equal(f.plugin.undos,0);
  assert.equal(approvals.length,0);

  const result=await scope.call(importSvgTool,{imageId:chatSvg.id});
  assert.equal(result.acknowledged,true);
  const {id,name,parentId,vectorCount,assetId}=result.data.content;
  const root=f.plugin.nodes.get(id);
  assert.strictEqual(root.parent,f.plugin.page);
  assert.equal(parentId,f.plugin.page.id);
  assert.equal(root.children[0].type,'VECTOR');
  assert.equal(root.children[0].vectorPaths[0].data,'M0 0L32 0L24 24Z');
  assert.equal(vectorCount,1);
  assert.equal(assetId,createHash('sha256').update(chatSvg.bytes).digest('hex'));
  assert.deepEqual(approvals[0].targets,[{name:f.context.pageName,changes:['导入可编辑 SVG 图层「图标素材.svg」']}]);
  assert.deepEqual(writes,[{receipt:{projectId:1,fileKey:f.context.fileKey,nodes:[{id,name}]},
    authorship:{operation:'create',nodeIds:[id]}}]);
  assert.deepEqual(await scope.call(importSvgTool,{imageId:chatSvg.id}),result);
  assert.equal(f.plugin.vectorCreations.length,1);
  assert.deepEqual(f.plugin.page.selection,[]);
});

test('Bridge Agent imports SVG inside an explicitly captured frame and blocks a retry after unverified readback',async t=>{
  const f=await fixture(t,{initialSelection:'frame',vectors:true}),writes=[];
  const bridge={...f.bridge,async execute(command,dispatch){
    const ack=await f.bridge.execute(command,dispatch);
    if(command.type==='import-svg'&&ack.result?.data?.content)ack.result.data.content.vectorCount=0;
    return ack;
  }};
  const scope=await createFigmaAgentScope({bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,
    images:[chatSvg],allowWrite:true,onWrite:receipt=>writes.push(receipt)});
  const args={imageId:chatSvg.id,parentId:f.plugin.frame.id};
  await assert.rejects(scope.call(importSvgTool,args),/未确认.*原稿/);
  assert.strictEqual(f.plugin.vectorCreations[0].root.parent,f.plugin.frame);
  await assert.rejects(scope.call(importSvgTool,args),/本轮已尝试导入/);
  assert.equal(f.plugin.vectorCreations.length,1);
  assert.equal(writes.length,0);
});

test('Bridge Agent lists unconverted WebP as reference and never sends its raw bytes to Figma',async t=>{
  const f=await fixture(t,{initialSelection:'frame',images:true,imageFills:[croppedImagePaint]});
  const webp={
    id:'44444444-4444-4444-8444-444444444444',name:'横幅.webp',contentType:'image/webp',
    bytes:Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoHAAUAAUAmJaACdAFAAAD+72SRV6vMq//DlP/8OU//w5T/hfwAAA==','base64'),
  };
  const options={bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true};
  const reference=await createFigmaAgentScope({...options,images:[webp]});
  assert.equal(reference.tools.some(entry=>entry.function.name===replaceImageTool),false);
  assert.deepEqual((await reference.call('figma_get_context')).images,[
    {id:webp.id,name:webp.name,contentType:webp.contentType,size:webp.bytes.length,referenceOnly:true},
  ]);
  const editable=await createFigmaAgentScope({...options,images:[{...webp,contentType:'image/png',bytes:chatRaster.bytes}]});
  const result=await editable.call(replaceImageTool,{imageId:webp.id});
  assert.equal(result.acknowledged,true);
  assert.deepEqual(f.plugin.imageCreations[0].bytes,chatRaster.bytes);
});

test('Agent writes use native receipts, continue after their own revision and reject changed user selection',async t=>{
  const f=await fixture(t),scope=await f.scope(true);
  const first=await scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'第一步真实插件场景修改',fill:'#3355EE'}]});assert.equal(first.acknowledged,true);assert.equal(f.plugin.text.characters,'第一步真实插件场景修改');assert.equal(f.plugin.undos,1);
  await scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',width:310,height:80}]});assert.equal(f.plugin.text.width,310);assert.equal(f.plugin.undos,2);
  await assert.rejects(scope.forRole(true).call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'forbidden'}]}),/只允许/);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',name:'outside capture'}]}),/不属于/);
  f.plugin.page.selection=[f.plugin.frame];f.plugin.figma.ui.postMessage({type:'selection-snapshot',snapshot:f.plugin.snapshot()});await pause(20);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'stale write'}]}),/选区已变化/);assert.equal(f.plugin.text.characters,'第一步真实插件场景修改');
  const read=await scope.call('figma_get_node',{nodeId:'1:1'});assert.equal(read.acknowledged,true);
  await f.workspaceService.set(1,{url:'https://www.figma.com/design/OtherFile_456'});await assert.rejects(scope.call('figma_get_context',{}),/切换 Figma/);
});

test('AI edit provenance excludes same-value assignments and includes actual Bridge edits',async t=>{
  const f=await fixture(t),authorship=[];
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    onWrite:(_receipt,record)=>authorship.push(record),
  });
  const id=f.plugin.text.id;
  await scope.call('figma_update_nodes',{updates:[{nodeId:id,text:f.plugin.text.characters}]});
  await scope.call('figma_update_nodes',{updates:[{nodeId:id,text:'Edited through the Agent'}]});
  assert.deepEqual(authorship,[undefined,{operation:'edit',nodeIds:[id]}]);
});

test('a repeated native selection notification does not discard a confirmed creation revision',async t=>{
  const f=await fixture(t,{initialSelection:'frame'}),scope=await f.scope(true);
  const created=await scope.call('figma_create_text',{text:'First draft',x:24,y:32});
  const id=created.data.nodeId;
  assert.equal(f.plugin.page.selection[0].id,id);

  // The native due-to-selection notification can arrive after the operation
  // already published this selection and the server acknowledged creation.
  f.plugin.publish();
  await f.ui.tick();
  const live=await f.bridge.getContext(f.context);
  assert.equal(live.selectionRevision,created.data.selectionRevision);
  const updated=await scope.call('figma_update_nodes',{updates:[{nodeId:id,text:'Second draft'}]});
  assert.equal(updated.acknowledged,true);
  assert.equal(f.plugin.nodes.get(id).characters,'Second draft');
  assert.equal(f.plugin.undos,2);
});

test('creation locators come from the Bridge receipt and navigation selects the exact generated layer',async t=>{
  const f=await fixture(t,{initialSelection:'page'}),writes=[],authorship=[];
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    onWrite:(receipt,record)=>{writes.push(receipt);authorship.push(record);},
  });
  const result=await scope.call('figma_create_layout',{nodes:[
    {type:'FRAME',name:'新画框',width:160,height:120},
    {type:'TEXT',name:'结果标题',text:'测试',parentIndex:0},
  ]});
  const nodes=result.data.content.nodes.map(({id,name})=>({id,name}));
  assert.deepEqual(writes,[{projectId:1,fileKey:f.context.fileKey,nodes}]);
  assert.deepEqual(authorship,[{operation:'create',nodeIds:nodes.map(({id})=>id)}]);
  assert.notEqual(nodes[1].id,'1:1');

  const locating=await f.bridge.execute({...f.context,type:'select-node',nodeId:nodes[1].id});
  assert.equal(locating.ok,true);
  assert.equal(locating.result.data.content.selectedNodeId,nodes[1].id);
  assert.equal(f.plugin.page.selection[0].id,nodes[1].id);
});

const publicWebsite={url:'https://example.com/',title:'Example Domain',width:1024,height:448,fill:'#f0f0f2',warnings:[],nodes:[{
  type:'FRAME',name:'Content',x:212,y:80,width:600,height:272,fill:'#ffffff',cornerRadius:8,children:[
    {type:'TEXT',name:'Heading',text:'Example Domain',x:32,y:24,width:520,height:40,fontSize:32,fontWeight:'bold',fill:'#212121'},
    {type:'RECTANGLE',name:'Rule',x:32,y:90,width:540,height:2,fill:'#dddddd'},
  ],
}]};

test('the verified web preview imports an editable hierarchy through the real Bridge plugin once',async t=>{
  const f=await fixture(t,{initialSelection:'frame'});
  const capture=createFigmaWebCapture({workspaceService:f.workspaceService,bridge:f.bridge});
  const target={...f.context,source:'bridge'};
  const plan=await capture.preview('1',{capture:publicWebsite,target});
  assert.equal(plan.totalLayers,4);
  assert.equal(plan.nodes[0].children[0].text,'Example Domain');
  assert.equal(f.plugin.undos,0);
  await assert.rejects(capture.importPreview('2',{previewId:plan.id}),/不属于当前项目/);
  const writing=capture.importPreview('1',{previewId:plan.id});
  await assert.rejects(capture.importPreview('1',{previewId:plan.id}),/已提交/);
  const receipt=await writing;
  assert.equal(receipt.acknowledged,true);
  assert.equal(receipt.fileKey,target.fileKey);
  assert.equal(receipt.pageId,target.pageId);
  const root=f.plugin.nodes.get(receipt.rootId);
  assert.equal(root.type,'FRAME');
  assert.equal(root.parent,f.plugin.page);
  assert.equal(root.children[0].parent,root);
  const [heading,rule]=root.children[0].children;
  assert.equal(heading.type,'TEXT');
  assert.equal(heading.characters,'Example Domain');
  assert.equal(heading.x,32);
  assert.equal(rule.type,'RECTANGLE');
  assert.deepEqual(receipt.nodes.map(node=>node.id),[root.id,root.children[0].id,heading.id,rule.id]);
  assert.deepEqual(await capture.importPreview('1',{previewId:plan.id}),receipt);
  assert.equal(f.plugin.undos,1);
  assert.equal(f.plugin.text.characters,'Initial');
  await f.workspaceService.set(1,{url:'https://www.figma.com/design/OtherFile_456'});
  await assert.rejects(capture.importPreview('1',{previewId:plan.id}),/原导入回执属于另一个稿件/);
});

test('invalid capture geometry and changed selection prevent any Bridge write',async t=>{
  const f=await fixture(t,{initialSelection:'frame'});
  const capture=createFigmaWebCapture({workspaceService:f.workspaceService,bridge:f.bridge});
  const target={...f.context,source:'bridge'};
  const invalid=structuredClone(publicWebsite);
  invalid.nodes[0].children[0].x=Infinity;
  await assert.rejects(capture.preview('1',{capture:invalid,target}),/尺寸或位置无效/);
  const plan=await capture.preview('1',{capture:publicWebsite,target});
  f.plugin.page.selection=[f.plugin.text];
  f.plugin.publish();
  await until(async()=> (await f.bridge.getContext(f.context)).nodes[0]?.id===f.plugin.text.id);
  await assert.rejects(capture.importPreview('1',{previewId:plan.id}),/选区已变化/);
  await assert.rejects(capture.importPreview('1',{previewId:plan.id}),/已提交/);
  assert.equal(f.plugin.undos,0);
});

test('a webpage crop sends only in-range image layers and preserves independent Figma image fills',async t=>{
  const f=await fixture(t,{initialSelection:'frame',images:true});
  const capture=createFigmaWebCapture({workspaceService:f.workspaceService,bridge:f.bridge});
  const target={...f.context,source:'bridge'};
  const base64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC';
  const image={id:createHash('sha256').update(Buffer.from(base64,'base64')).digest('hex'),contentType:'image/png',width:1,height:1,base64};
  const picture={type:'RECTANGLE',name:'Web picture',x:320,y:190,width:80,height:90,imageId:image.id,imageScaleMode:'FILL'};
  const measured={...publicWebsite,images:[image],nodes:[...publicWebsite.nodes,picture,{...picture,name:'Outside',x:860}]};
  await assert.rejects(capture.preview('1',{capture:{...measured,images:[]},target}),/缺少对应的已验证素材/);
  await assert.rejects(capture.preview('1',{capture:measured,target:{...target,source:'native-link'}}),/运行新版 Astrix Bridge/);
  const whole=await capture.preview('1',{capture:measured,target});
  const withoutPictures=await capture.region('1',{previewId:whole.id,region:{x:230,y:96,width:80,height:38}});
  assert.equal(withoutPictures.images,undefined);
  const crop=await capture.region('1',{previewId:whole.id,region:{x:348,y:195,width:40,height:45}});
  assert.deepEqual(crop.images,[image]);
  assert.equal(f.plugin.undos,0);
  const result=await capture.importPreview('1',{previewId:crop.id});
  const root=f.plugin.nodes.get(result.rootId);
  assert.deepEqual([root.clipsContent,root.width,root.height],[true,40,45]);
  const reported=result.nodes.filter(node=>node.imageId);
  assert.equal(reported.length,1);
  const raster=f.plugin.nodes.get(reported[0].id);
  assert.equal(raster.parent,root);
  assert.deepEqual([raster.type,raster.x,raster.width],['RECTANGLE',-28,80]);
  assert.deepEqual([raster.fills[0].type,raster.fills[0].scaleMode,raster.fills[0].imageHash],['IMAGE','FILL',reported[0].imageHash]);
  assert.equal(f.plugin.imageCreations.length,1);
  assert.equal(f.plugin.imageCreations[0].bytes.toString('base64'),base64);
  assert.equal(f.plugin.undos,1);
  await assert.rejects(capture.importPreview('1',{previewId:whole.id}),/已提交/);
});

test('the native web import uses the verified page and accepts only a complete same-file receipt',async()=>{
  const target={source:'native-link',projectId:1,fileKey:'VerifiedDraft',targetKind:'selection',targetNodeIds:['1:4'],pageId:'0:1',
    url:'https://www.figma.com/design/VerifiedDraft/Test?node-id=1-4'};
  let livePage=target.pageId;
  let deliveries=0;
  let lastNodes;
  const capture=createFigmaWebCapture({workspaceService:{get:async()=>target},nativeAgent:{
    async inspect(projectId,nodeId){
      assert.equal(projectId,'1');
      assert.equal(nodeId,'1:4');
      return {...target,pageId:livePage};
    },
    async createScope({context,allowWrite}){
      assert.deepEqual(context,target);
      assert.equal(allowWrite,true);
      return {context,async call(tool,args){
        deliveries++;
        assert.equal(tool,'figma_create_layout');
        assert.equal(args.destination,'page');
        lastNodes=args.nodes;
        return {acknowledged:true,fileKey:target.fileKey,data:{nodes:args.nodes.map(({type,name},i)=>({type,name,id:'42:'+i}))}};
      }};
    },
  }});
  const stale=await capture.preview('1',{capture:publicWebsite,target});
  livePage='0:2';
  await assert.rejects(capture.importPreview('1',{previewId:stale.id}),/页面或选区已变更/);
  assert.equal(deliveries,0);
  livePage='0:1';
  const ready=await capture.preview('1',{capture:publicWebsite,target});
  const receipt=await capture.importPreview('1',{previewId:ready.id});
  assert.deepEqual([receipt.fileKey,receipt.pageId,receipt.source,receipt.rootId],['VerifiedDraft','0:1','native-link','42:0']);
  assert.equal(lastNodes[0].x,undefined);
  assert.deepEqual(lastNodes[2],{type:'TEXT',name:'Heading',x:32,y:24,width:520,height:40,fill:'#212121',
    text:'Example Domain',fontSize:32,parentIndex:1,fontStyle:'Bold'});
  assert.equal(deliveries,1);
});

test('a write approval cannot retarget a layer after the live selection changes',async t=>{
  const f=await fixture(t);
  let shown,approve;
  const awaiting=new Promise(resolve=>{shown=resolve;});
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    confirmWrite:change=>new Promise(resolve=>{approve=resolve;shown(change);}),
  });
  const writing=scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'approved but stale'}]});
  const rejected=assert.rejects(writing,/选区已变化/);
  const plan=await awaiting;
  assert.equal(plan.targets[0].name,f.plugin.text.name);
  assert.equal(f.plugin.text.characters,'Initial');
  f.plugin.page.selection=[f.plugin.frame];
  f.plugin.figma.ui.postMessage({type:'selection-snapshot',snapshot:f.plugin.snapshot()});
  await until(async()=> (await f.bridge.getContext(f.context)).nodes[0]?.id===f.plugin.frame.id);
  approve();
  await rejected;
  assert.equal(f.plugin.text.characters,'Initial');
  assert.equal(f.plugin.undos,0);
});

test('Agent uses real prototype receipts and requires explicit approval to replace a link',async t=>{
  const f=await fixture(t,{prototype:true});
  const first=f.plugin.frame,second=f.plugin.figma.createFrame();
  first.name='Details';
  second.name='Settings';
  const prompts=[];
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    confirmWrite:async change=>prompts.push(change),
  });
  assert.equal(scope.tools.some(({function:{name}})=>name==='figma_set_prototype_link'),true);
  await assert.rejects(scope.call('figma_set_prototype_link',{destinationId:first.id}),/先查看/);
  const inspected=await scope.call('figma_get_prototype_links');
  assert.deepEqual(inspected.data.content.frames.map(frame=>frame.id),[first.id,second.id]);
  await assert.rejects(scope.forRole(true).call('figma_set_prototype_link',{destinationId:first.id}),/只允许读取/);
  const added=await scope.call('figma_set_prototype_link',{destinationId:first.id});
  assert.equal(added.acknowledged,true);
  assert.equal(f.plugin.text.reactions[0].actions[0].destinationId,first.id);
  assert.match(prompts[0].targets[0].changes[0],/点击后跳转至Details/);

  await assert.rejects(scope.call('figma_set_prototype_link',{destinationId:second.id}),/替换已有/);
  const replaced=await scope.call('figma_set_prototype_link',{destinationId:second.id,expectedClickDestinationId:first.id});
  assert.equal(replaced.data.content.destination.id,second.id);
  assert.equal(f.plugin.text.reactions[0].actions[0].destinationId,second.id);
  assert.match(prompts[1].targets[0].changes[0],/替换现有点击跳转.*Settings/);
  assert.equal(f.plugin.undos,2);
});

test('automatic prototyping requires a unique destination and cannot replace existing links',async t=>{
  const f=await fixture(t,{prototype:true}),a=f.plugin.frame,b=f.plugin.figma.createFrame();
  a.name=b.name='Settings';
  const scope=await f.scope(true);
  await scope.call('figma_get_prototype_links',{destinationName:'Settings'});
  await assert.rejects(scope.call('figma_set_prototype_link',{destinationId:a.id}),/同名画框/);
  assert.deepEqual(f.plugin.text.reactions,[]);

  b.name='Details';
  await scope.call('figma_get_prototype_links');
  await scope.call('figma_set_prototype_link',{destinationId:a.id});
  await assert.rejects(scope.call('figma_set_prototype_link',{destinationId:b.id,expectedClickDestinationId:a.id}),/每次确认/);
  assert.equal(f.plugin.text.reactions[0].actions[0].destinationId,a.id);
  assert.equal(f.plugin.undos,1);
});

test('Agent creates a native overlay and changes it to Back only after comparing and approving the existing action',async t=>{
  const f=await fixture(t,{prototype:true}),destinationId=f.plugin.frame.id;
  const prompts=[];
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    confirmWrite:async change=>prompts.push(change.targets[0].changes[0]),
  });
  await assert.rejects(scope.call('figma_set_prototype_link',{action:'BACK'}),/先查看/);
  await scope.call('figma_get_prototype_links');
  const overlay={action:'OVERLAY',destinationId};
  const added=await scope.call('figma_set_prototype_link',overlay);
  assert.equal(added.data.content.action,'OVERLAY');
  assert.equal(f.plugin.text.reactions[0].actions[0].navigation,'OVERLAY');
  await assert.rejects(scope.call('figma_set_prototype_link',{action:'BACK'}),/每次确认/);
  await assert.rejects(scope.call('figma_set_prototype_link',{
    action:'BACK',expectedClickAction:{action:'NAVIGATE',destinationId},
  }),/动作已变化/);
  const back=await scope.call('figma_set_prototype_link',{action:'BACK',expectedClickAction:overlay});
  assert.equal(back.acknowledged,true);
  assert.equal(back.data.content.action,'BACK');
  assert.equal(back.data.content.destination,null);
  assert.equal(f.plugin.text.reactions[0].actions[0].type,'BACK');
  assert.match(prompts[0],/打开浮层/);
  assert.match(prompts[1],/替换现有浮层.*返回上一屏/);
  assert.equal(f.plugin.undos,2);
});

test('revoking Figma write permission while waiting for approval prevents plugin execution',async t=>{
  const f=await fixture(t);
  let allowed=true,shown,approve;
  const awaiting=new Promise(resolve=>{shown=resolve;});
  const scope=await createFigmaAgentScope({
    bridge:f.bridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:true,
    canWrite:()=>allowed,confirmWrite:()=>new Promise(resolve=>{approve=resolve;shown();}),
  });
  const writing=scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'revoked'}]});
  const rejected=assert.rejects(writing,/写入权限已关闭/);
  await awaiting;
  allowed=false;
  approve();
  await rejected;
  assert.equal(f.plugin.text.characters,'Initial');
});

test('read-only MCP exposes only real read tools and rejects browser calls, missing capability and forged writes',async t=>{
  const f=await fixture(t),scope=await f.scope(false),gateway=await createFigmaMcpGateway(scope);t.after(()=>gateway.close());const config=gateway.config.m0_figma;
  const request=(method,params={},headers=config.headers)=>fetch(config.url,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  assert.equal((await request('tools/list',{},{})).status,403);assert.equal((await request('tools/list',{},{...config.headers,origin:'null'})).status,403);
  const listed=await(await request('tools/list')).json();assert.equal(listed.result.tools.length,3);assert.ok(listed.result.tools.every(t=>!t.name.includes('update')&&!t.name.includes('create')));
  const denied=await(await request('tools/call',{name:'figma_update_nodes',arguments:{updates:[{nodeId:'1:1',text:'forged'}]}})).json();assert.equal(denied.result.isError,true);assert.equal(f.plugin.text.characters,'Initial');
  const read=await(await request('tools/call',{name:'figma_get_node',arguments:{nodeId:'1:1'}})).json();assert.equal(read.result.isError,false);assert.match(read.result.content[0].text,/acknowledged/);
});

test('compatible chat uses attached real Figma context and returns plugin ack to the model',async t=>{
  const f=await fixture(t),config=await model(t,body=>body.messages.some(m=>m.role==='tool')?{role:'assistant',content:'插件已确认修改。'}:tool('figma_update_nodes',{updates:[{nodeId:'1:1',text:'AI → HTTP → Plugin API fixture'}]}));
  const chat=createChatService({getModelConfig:()=>config,getWorkspace:()=>f.directory,dataDir:path.join(f.directory,'chat'),getFigmaIntegration:()=>({bridge:f.bridge,workspaceService:f.workspaceService})});
  const answer=await chat.respond('修改选中的文字',[],()=>{},undefined,{projectId:1,figmaContext:f.context,workspace:f.directory});assert.match(answer,/插件已确认/);assert.equal(f.plugin.text.characters,'AI → HTTP → Plugin API fixture');
  assert.ok(config.requests[0].tools.some(t=>t.function.name==='figma_update_nodes'));assert.ok(!config.requests[0].tools.some(t=>t.function.name==='write_file'));
  assert.match(config.requests[1].messages.find(m=>m.role==='tool').content,/"acknowledged":true/);
});

test('right-side chat writes and locates a selected component instance sublayer',async t=>{
  const f=await fixture(t,{initialSelection:'instance-sublayer'});
  const id=f.plugin.text.id,content='Text override inside the component instance';
  const config=await model(t,body=>body.messages.some(message=>message.role==='tool')
    ?{role:'assistant',content:'已确认实例文本写入。'}
    :tool('figma_update_nodes',{updates:[{nodeId:id,text:content}]}));
  const chat=createChatService({getModelConfig:()=>config,getWorkspace:()=>f.directory,
    dataDir:path.join(f.directory,'chat'),getFigmaIntegration:()=>({bridge:f.bridge,workspaceService:f.workspaceService})});
  const writes=[];
  await chat.respond('修改选中的实例文本',[],()=>{},undefined,{projectId:1,figmaContext:f.context,
    workspace:f.directory,onFigmaWrite:value=>writes.push(value)});
  assert.equal(f.plugin.text.characters,content);
  assert.equal(f.plugin.text.parent.type,'INSTANCE');
  assert.deepEqual(writes.map(value=>value.nodes.map(node=>node.id)),[[id]]);

  const result=await f.bridge.execute({...f.context,type:'select-node',nodeId:id});
  assert.equal(result.result.data.content.selectedNodeId,id);
  await assert.rejects(f.bridge.execute({...f.context,type:'select-node',nodeId:'I5:10;invalid'}),/nodeId 无效/);
});

const layoutNodes=[
  {type:'FRAME',name:'Campaign card',x:80,y:90,width:480,height:300,fill:'#FFFFFF'},
  {type:'RECTANGLE',parentIndex:0,name:'Background',x:16,y:16,width:448,height:160,fill:'#3355EE',cornerRadius:12},
  {type:'TEXT',parentIndex:0,name:'Title',x:24,y:196,text:'Astrix layout fixture',fontSize:24,fill:'#112233'},
];

test('right-side chat creates a native layout on the captured page when no layer is selected',async t=>{
  const f=await fixture(t,{initialSelection:'page'});
  assert.equal(f.context.pageId,f.plugin.page.id);
  assert.deepEqual(f.context.targetNodeIds,[]);
  const config=await model(t,body=>body.messages.some(message=>message.role==='tool')
    ?{role:'assistant',content:'插件已确认创建布局。'}
    :tool('figma_create_layout',{nodes:layoutNodes}));
  const chat=createChatService({getModelConfig:()=>config,getWorkspace:()=>f.directory,dataDir:path.join(f.directory,'chat'),getFigmaIntegration:()=>({bridge:f.bridge,workspaceService:f.workspaceService})});
  const answer=await chat.respond('在当前页面创建一张活动卡片',[],()=>{},undefined,{projectId:1,figmaContext:f.context,workspace:f.directory});
  assert.match(answer,/插件已确认创建布局/);
  const tools=config.requests[0].tools.map(item=>item.function.name);
  assert.ok(tools.includes('figma_create_layout'));
  assert.ok(!tools.some(name=>['figma_update_nodes','figma_get_node','figma_export_node'].includes(name)));
  const receipt=JSON.parse(config.requests[1].messages.find(message=>message.role==='tool').content);
  assert.equal(receipt.acknowledged,true);
  assert.equal(receipt.fileKey,f.context.fileKey);
  assert.ok(receipt.commandId);

  const root=f.plugin.page.children.find(node=>node.name==='Campaign card');
  assert.equal(root?.type,'FRAME');
  assert.deepEqual([root.x,root.y,root.width,root.height],[80,90,480,300]);
  assert.deepEqual(root.children.map(node=>[node.type,node.name]),[['RECTANGLE','Background'],['TEXT','Title']]);
  assert.equal(root.children[0].cornerRadius,12);
  const {r,g,b}=root.children[0].fills[0].color;
  assert.deepEqual([r,g,b],[0x33/255,0x55/255,0xEE/255]);
  assert.equal(root.children[1].characters,'Astrix layout fixture');
  assert.equal(root.children[1].fontSize,24);
  assert.deepEqual(f.plugin.page.children.map(node=>node.id),[f.plugin.text.id,f.plugin.frame.id,root.id]);
  assert.equal(f.plugin.text.characters,'Initial');
  assert.equal(f.plugin.undos,1);
  assert.deepEqual(f.ui.errors,[]);
});

test('layout creation accepts only the captured frame as its existing parent',async t=>{
  const f=await fixture(t,{initialSelection:'frame'});
  const scope=await f.scope(true);
  const other=f.plugin.figma.createFrame();
  other.name='Untargeted container';
  await assert.rejects(scope.call('figma_create_layout',{parentId:other.id,nodes:layoutNodes}),/选中.*画框/);
  assert.deepEqual(other.children,[]);
  assert.equal(f.plugin.undos,0);

  const beforeIds=[...f.plugin.nodes.keys()];
  const createText=f.plugin.figma.createText;
  f.plugin.figma.createText=()=>{throw Error('Fixture text creation failed');};
  try {
    await assert.rejects(scope.call('figma_create_layout',{parentId:f.plugin.frame.id,nodes:layoutNodes}),/Fixture text creation failed/);
  } finally {
    f.plugin.figma.createText=createText;
  }
  assert.deepEqual([...f.plugin.nodes.keys()],beforeIds);
  assert.deepEqual(f.plugin.frame.children,[]);
  assert.equal(f.plugin.undos,0);

  const receipt=await scope.call('figma_create_layout',{parentId:f.plugin.frame.id,nodes:layoutNodes});
  assert.equal(receipt.acknowledged,true);
  assert.deepEqual(f.plugin.frame.children.map(node=>node.name),['Campaign card']);
  const root=f.plugin.frame.children[0];
  assert.equal(root.parent,f.plugin.frame);
  assert.deepEqual(root.children.map(node=>node.name),['Background','Title']);
  assert.equal(f.plugin.page.children.some(node=>node.name==='Campaign card'),false);
  assert.equal(f.plugin.undos,1);
  assert.deepEqual(f.ui.errors,[]);
});

test('layout creation rejects a page capture after the user selects and deselects a layer on that page',async t=>{
  const f=await fixture(t,{initialSelection:'page'});
  const scope=await f.scope(true);
  const before=f.plugin.page.children.map(node=>node.id);
  f.plugin.page.selection=[f.plugin.text];
  f.plugin.publish();
  f.plugin.page.selection=[];
  const snapshot=f.plugin.snapshot();
  f.plugin.figma.ui.postMessage({type:'selection-snapshot',snapshot});
  const fresh=await until(async()=>{
    const current=await f.bridge.getContext(f.context);
    return current.selectionRevision===snapshot.revision&&current;
  });
  assert.ok(fresh.selectionRevision>f.context.selectionRevision);
  assert.equal(fresh.pageId,f.context.pageId);
  assert.deepEqual(fresh.nodes,[]);

  await assert.rejects(scope.call('figma_create_layout',{nodes:layoutNodes}),/选区|过期|页面|变化/);
  assert.deepEqual(f.plugin.page.children.map(node=>node.id),before);
  assert.equal(f.plugin.documentWrites.createFrame,0);
  assert.equal(f.plugin.undos,0);
});

test('an acknowledged native creation authorizes only that new node for later writes in the same run',async t=>{
  const f=await fixture(t),scope=await f.scope(true),created=await scope.call('figma_create_frame',{name:'Agent-created frame',x:80,y:90,width:360,height:240,fill:'#3355EE'});
  assert.equal(created.acknowledged,true);const nodeId=created.data.nodeId;assert.ok(nodeId);assert.equal(f.plugin.page.selection[0].id,nodeId);assert.equal(f.plugin.undos,1);
  const updated=await scope.call('figma_update_nodes',{updates:[{nodeId,name:'Updated own frame',width:480,height:320,x:100}]});assert.equal(updated.acknowledged,true);assert.equal(f.plugin.nodes.get(nodeId).name,'Updated own frame');assert.equal(f.plugin.nodes.get(nodeId).width,480);assert.equal(f.plugin.nodes.get(nodeId).height,320);assert.equal(f.plugin.nodes.get(nodeId).x,100);assert.equal(f.plugin.undos,2);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',name:'Unselected old frame'}]}),/不属于|不在/);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:1',text:'Previously selected but no longer selected'}]}),/不属于|不在/);
  assert.equal(f.plugin.frame.name,'FRAME');assert.equal(f.plugin.text.characters,'Initial');assert.equal(f.plugin.undos,2);
  const read=await scope.forRole(true).call('figma_get_node',{nodeId});assert.equal(read.acknowledged,true);assert.equal(read.data.content.document.id,nodeId);
});

test('multi-Agent workflow enforces each task write policy and carries actual native receipts into the final summary',async t=>{
  const f=await fixture(t),scope=await f.scope(true),roles=new Map(),receipts=[];
  const plan={planDesc:'实际 Figma 设计修改、后续编码任务及只读复核',taskList:[
    {id:'design',name:'真实设计修改',task:'修改锁定文本并保留插件回执',agent:'m0-design-agent',readOnly:false,dependsOn:[]},
    {id:'code',name:'后续编码角色检查与调整',task:'读取设计产物后调整当前节点尺寸，保留插件回执',agent:'coding-core-agent',readOnly:false,dependsOn:['design']},
    {id:'read',name:'独立读取',task:'只读核对当前节点，不修改',agent:'explorer',readOnly:true,dependsOn:['code']},
  ]};
  const config=await model(t,body=>{
    const role=/\[M0_LOCAL_WORKFLOW_ROLE:([^\]]+)\]/.exec(body.messages.find(message=>message.role==='system')?.content||'')?.[1];assert.ok(role,'every request must identify its real workflow role');
    const requests=roles.get(role)||[];requests.push(body);roles.set(role,requests);const tools=body.messages.filter(message=>message.role==='tool'),names=(body.tools||[]).map(tool=>tool.function.name),writes=names.includes('figma_update_nodes');
    if(role==='summarizer'){
      assert.equal(names.length,0);const input=JSON.parse(body.messages.at(-1).content);assert.ok(input.outputs.find(output=>output.taskId==='design').output.includes('"acknowledged":true'));assert.ok(input.outputs.find(output=>output.taskId==='code').output.includes('"acknowledged":true'));assert.match(input.review,/只读/);
      return {role:'assistant',content:'设计与编码任务均收到真实插件成功回执；规划、探索与复核保持只读。'};
    }
    if(role==='m0-design-agent'||role==='coding-core-agent'){
      assert.equal(writes,true,'write tasks may use the separately enabled Figma tools regardless of business role name');
      if(!tools.length)return tool('figma_update_nodes',{updates:[role==='m0-design-agent'?{nodeId:'1:1',text:'Multi-Agent design → actual plugin receipt'}:{nodeId:'1:1',width:420,height:100}]});
      const acknowledged=JSON.parse(tools.at(-1).content);assert.equal(acknowledged.acknowledged,true);receipts.push({role,receipt:acknowledged});return {role:'assistant',content:role+' 实际产物 '+JSON.stringify(acknowledged)};
    }
    assert.ok(['planner','explorer','reviewer'].includes(role));assert.equal(writes,false,'read-only roles must not advertise native write tools');
    if(!tools.length)return tool('figma_update_nodes',{updates:[{nodeId:'1:1',text:'Forbidden '+role}]});
    assert.match(tools[0].content,/只允许|没有.*权限/,'forged model calls must be denied by the scoped executor');
    if(tools.length===1)return tool('figma_get_node',{nodeId:'1:1'});
    assert.equal(JSON.parse(tools[1].content).acknowledged,true);
    if(role==='planner')return {role:'assistant',content:JSON.stringify(plan)};
    return {role:'assistant',content:role+' 已只读核对真实 Figma 节点和回执，没有进行写入。'};
  });
  config.allowWriteTools=true;config.workflowMaxTasks=3;config.workflowMaxSteps=24;
  const service=createWorkflowService({getModelConfig:()=>config,getWorkspace:()=>f.directory,dataDir:path.join(f.directory,'workflow')});const steps=[],tools=[];
  const answer=await service.respond({prompt:'协作修改选中节点并分工检查',sessionId:'multi-figma-real-receipts',workspace:f.directory,figmaScope:scope,onStep:step=>steps.push({...step}),onTool:tool=>tools.push(tool)});
  assert.match(answer,/真实插件成功回执/);assert.equal(f.plugin.text.characters,'Multi-Agent design → actual plugin receipt');assert.equal(f.plugin.text.width,420);assert.equal(f.plugin.text.height,100);assert.equal(f.plugin.undos,2);assert.equal(receipts.length,2);assert.notEqual(receipts[0].receipt.commandId,receipts[1].receipt.commandId);
  for(const role of ['planner','m0-design-agent','coding-core-agent','explorer','reviewer','summarizer'])assert.ok(roles.has(role),role+' must really call the configured model');
  const run=service.getRun(service.listRuns({sessionId:'multi-figma-real-receipts'})[0].runId);assert.equal(run.status,'completed');assert.equal(run.steps.length,6);for(const step of run.steps)assert.equal(step.readOnly,!['m0-design-agent','coding-core-agent'].includes(step.role));assert.ok(run.outputs.filter(output=>['design','code'].includes(output.taskId)).every(output=>output.output.includes('"acknowledged":true')));assert.equal(f.ui.errors.length,0);
});

test('closing a scoped MCP gateway cancels its pending native write before resumed UI polling can mutate Figma',async t=>{
  const f=await fixture(t,{leaseMs:5}),scope=await f.scope(true),gateway=await createFigmaMcpGateway(scope.forRole(false));t.after(()=>gateway.close());await f.pausePump();
  const config=gateway.config.m0_figma,request=fetch(config.url,{method:'POST',headers:{'content-type':'application/json',...config.headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'figma_update_nodes',arguments:{updates:[{nodeId:'1:1',text:'Must never execute after gateway close'}]}}})}).then(response=>response.json()).catch(error=>({networkError:error.message}));
  const saved=[...f.plugin.storage.values()][0],credentials=saved.version===2?saved.endpoints[f.origin]:saved,query=new URLSearchParams({fileKey:f.context.fileKey,sessionId:f.context.sessionId});
  // Observe the actual queued command without delivering it to the plugin
  // scene. The short lease expires before UI polling is resumed below.
  const command=await until(async()=>{const response=await fetch(f.origin+'/__local/figma/bridge/pull?'+query,{headers:{origin:'null',authorization:'Bearer '+credentials.token}});return (await response.json()).commands?.[0];});
  const resultURL=f.origin+'/__local/figma/bridge/results/'+command.id+'?'+new URLSearchParams({projectId:1,fileKey:f.context.fileKey,sessionId:f.context.sessionId});assert.equal((await(await fetch(resultURL)).json()).status,'pending');
  await gateway.close();await request;const cancelled=await(await fetch(resultURL)).json();assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.result,undefined);await pause(10);f.resumePump();await pause(40);await f.ui.tick();assert.equal(f.plugin.text.characters,'Initial');assert.equal(f.plugin.undos,0);assert.equal(f.ui.errors.length,0);
});

test('large export tool data explicitly marks its bounded preview as truncated instead of implying a complete SVG',async t=>{
  const f=await fixture(t),data={nodeId:'1:1',format:'SVG',mimeType:'image/svg+xml',encoding:'utf-8',content:'<svg>'+('x'.repeat(70000))+'</svg>'},calls=[];
  const mockBridge={getContext:f.bridge.getContext,async execute(command){calls.push(command);return {id:'large-export-receipt',ok:true,result:{ok:true,data}};}};
  const scope=await createFigmaAgentScope({bridge:mockBridge,workspaceService:f.workspaceService,projectId:1,context:f.context,allowWrite:false}),exported=await scope.call('figma_export_node',{nodeId:'1:1',format:'SVG'});
  assert.equal(exported.acknowledged,true);assert.equal(exported.commandId,'large-export-receipt');assert.equal(exported.data.truncated,true);assert.equal(exported.data.format,'SVG');assert.equal(exported.data.mimeType,'image/svg+xml');assert.equal(exported.data.nodeId,'1:1');assert.equal(exported.data.originalCharacters,JSON.stringify(data).length);assert.equal(exported.data.preview.length,32000);assert.equal(exported.data.content,undefined);assert.match(exported.data.message,/不完整/);assert.match(exported.data.message,/下载原始导出/);assert.equal(calls[0].type,'export-node');assert.equal(calls[0].fileKey,f.context.fileKey);assert.equal(calls[0].sessionId,f.context.sessionId);
});

test('recovered OpenCode discovers authenticated MCP tools and executes the real plugin bridge', {skip:process.platform!=='darwin'||process.arch!=='arm64'||!existsSync(originalBinary),timeout:45000},async t=>{
  const f=await fixture(t),scope=await f.scope(true),gateway=await createFigmaMcpGateway(scope);t.after(()=>gateway.close());
  const config=await model(t,body=>{const name=body.tools?.find(t=>t.function.name.includes('figma_update_nodes'))?.function.name;if(name&&!body.messages.some(m=>m.role==='tool'))return tool(name,{updates:[{nodeId:'1:1',text:'Recovered OpenCode MCP → Plugin fixture'}]});return {role:'assistant',content:'原版引擎收到插件执行回执。'};});
  const engine=createOriginalOpenCode({dataDir:path.join(f.directory,'engine'),getWorkspace:()=>f.directory,timeoutMs:35000});
  const answer=await engine.run({config,agentPrompt:scope.prompt,mcpConfig:gateway.config,prompt:'修改锁定选区文字',sessionId:'figma-mcp-native'});assert.match(answer,/插件执行回执/);
  assert.ok(config.requests.some(r=>r.tools?.some(t=>t.function.name.includes('figma_update_nodes'))),'native engine must discover MCP tools');assert.equal(f.plugin.text.characters,'Recovered OpenCode MCP → Plugin fixture');assert.equal(f.plugin.undos,1);
  assert.ok(config.requests.some(r=>r.messages?.some(m=>m.role==='tool'&&JSON.stringify(m.content).includes('acknowledged'))));
});
