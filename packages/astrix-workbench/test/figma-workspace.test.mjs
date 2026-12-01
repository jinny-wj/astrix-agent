import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {createFigmaBridge} from '../../../网页端/workbench/server/figma-bridge.mjs';
import {createFigmaWorkspace,normalizeFigmaWorkspaceURL} from '../../../网页端/workbench/server/figma-workspace.mjs';
import {createCanvasService} from '../../../网页端/workbench/server/canvas.mjs';
import {createPluginHarness,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const FILE='FigmaFile_123',OTHER='AnotherFile_456';
const VALID_PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(action){for(let count=0;count<100;count++){const value=await action();if(value)return value;await delay(2);}throw Error('Workspace fixture timeout');}
async function pumpUi(ui,operation){
  let settled=false,value,error;
  const completion=Promise.resolve(operation).then(result=>{value=result;settled=true;},reason=>{error=reason;settled=true;});
  const deadline=Date.now()+5000;
  while(!settled&&Date.now()<deadline){await ui.tick();await delay(5);}
  if(!settled)throw Error('Workspace fixture polling timed out');
  await completion;if(error)throw error;return value;
}
async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'m0-figma-workspace-')),dataDir=path.join(directory,'data'),projects=[{id:1,name:'One',projectPath:path.join(directory,'one')},{id:2,name:'Two',projectPath:path.join(directory,'two')}];for(const project of projects)await fs.mkdir(project.projectPath);
  let saved=0,active=projects[0].projectPath;const api={state:{projects},findProject:id=>projects.find(project=>String(project.id)===String(id)),save(){saved++}};
  const canvas=createCanvasService({api,getWorkspace:()=>active}),bridge=createFigmaBridge({dataDir,resolveProject:api.findProject,commandTimeoutMs:2000});const workspace=createFigmaWorkspace({api,canvas,bridge,port:4317,dataDir});
  const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://127.0.0.1');if(await bridge.handle(req,res,url))return;let body='';for await(const chunk of req)body+=chunk;const parsed=body?JSON.parse(body):{};let value;
      if(url.pathname==='/workspace')value=req.method==='PUT'?await workspace.set(url.searchParams.get('projectId'),parsed):await workspace.get(url.searchParams.get('projectId'));
      else if(url.pathname==='/generate')value=await workspace.generate(url.searchParams.get('projectId'),parsed);
      else throw Object.assign(Error('Not found'),{status:404});res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));
    }catch(error){res.writeHead(error.status||400,{'content-type':'application/json'});res.end(JSON.stringify({error:error.message}));}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{bridge.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(directory,{recursive:true,force:true});});
  const request=async(route,body,method=body?'POST':'GET')=>{const r=await fetch(origin+route,{method,headers:body?{'content-type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};};
  async function connect({fileKey=FILE,projectId=1,node='text',image=false}={}){
    await workspace.set(projectId,{url:'https://www.figma.com/design/'+fileKey+'/Fixture'});
    const plugin=createPluginHarness(fileKey);if(node==='frame')plugin.page.selection=[plugin.frame];if(image)plugin.frame.fills=[{type:'IMAGE',imageHash:'fixture-existing-image',scaleMode:'FILL'}];
    const ui=await createPluginUiHarness({plugin,baseUrl:origin}),pair=await request('/__local/figma/bridge/pair',{action:'create',projectId});await ui.pair(pair.data.code);
    const context=await until(async()=>{try{return await bridge.getContext({projectId,fileKey,sessionId:plugin.id})}catch{}});
    const captured={projectId,fileKey,sessionId:plugin.id,selectionRevision:context.selectionRevision,targetNodeIds:[context.nodes[0].id]};return {plugin,ui,context,captured};
  }
  return {directory,dataDir,projects,api,canvas,bridge,workspace,request,connect,origin,setActive:value=>active=value,get saved(){return saved;}};
}

test('Figma workspace URLs normalize canonical HTTPS links and reject other origins, credentials and invalid keys',()=>{
  const input=' https://figma.com/design/Abc_123-xyz/My%20File?node-id=1-2&tracking=secret#section ',normalized=normalizeFigmaWorkspaceURL(input);assert.equal(normalized.fileKey,'Abc_123-xyz');assert.equal(normalized.url,'https://www.figma.com/design/Abc_123-xyz/My%20File?node-id=1-2');
  assert.deepEqual(normalizeFigmaWorkspaceURL('https://figma.new/?tracking=x'),{url:'https://figma.new/',fileKey:null});assert.equal(normalizeFigmaWorkspaceURL('https://www.figma.com/files').fileKey,null);
  for(const value of ['http://www.figma.com/design/key','https://www.figma.com.evil.example/design/key','https://name:pass@www.figma.com/design/key','https://www.figma.com:444/design/key','https://www.figma.com/design/%2Fescape','file:///tmp/figma','javascript:alert(1)','https://www.figma.com/account'])assert.throws(()=>normalizeFigmaWorkspaceURL(value),undefined,value);
});

test('Figma workspace recovers branch identity from existing links and never falls back to the main file',async t=>{
  const f=await fixture(t);
  const url='https://www.figma.com/design/MainFileKey123/branch/BranchFileKey456/Review?node-id=1-2';
  Object.assign(f.projects[0],{figmaUrl:url,figmaKey:'MainFileKey123'});
  assert.deepEqual(await f.workspace.get(1),{projectId:1,url,fileKey:'BranchFileKey456'});
  await f.workspace.set(1,{url});
  assert.equal(f.projects[0].figmaKey,'BranchFileKey456');
  for(const suffix of ['', '/','/%2Fescape']){
    assert.throws(()=>normalizeFigmaWorkspaceURL('https://figma.com/design/MainFileKey123/branch'+suffix));
  }
});

test('project file bindings persist through the project store and captured selections require the exact live scope',async t=>{
  const f=await fixture(t),live=await f.connect(),captured=await f.workspace.capture(1,live.captured);assert.equal(captured.nodes[0].id,'1:1');assert.ok(f.saved>0);assert.equal((await f.workspace.get(1)).fileKey,FILE);
  await assert.rejects(f.workspace.capture(2,live.captured),error=>error.status===409);await assert.rejects(f.workspace.capture(1,{...live.captured,fileKey:OTHER}),error=>error.status===409);await assert.rejects(f.workspace.capture(1,{...live.captured,sessionId:'wrong-session'}),error=>error.status===409);await assert.rejects(f.workspace.capture(1,{...live.captured,targetNodeIds:['outside']}),error=>error.status===409);
  live.plugin.page.selection=[live.plugin.frame];
  const next=live.plugin.snapshot(),saved=[...live.plugin.storage.values()][0],credentials=saved.version===2?saved.endpoints[f.origin]:saved;await fetch(f.origin+'/__local/figma/bridge/selection',{method:'POST',headers:{origin:'null','content-type':'application/json',authorization:'Bearer '+credentials.token},body:JSON.stringify({fileKey:FILE,sessionId:live.plugin.id,snapshot:next})});
  await assert.rejects(f.workspace.capture(1,live.captured),error=>error.status===409);await f.workspace.set(1,{url:'https://www.figma.com/design/'+OTHER});await assert.rejects(f.workspace.capture(1,{...live.captured,selectionRevision:next.revision}),error=>error.status===409);
});

test('native HTML export reads the bound Figma branch node and escapes real text without external requests',async t=>{
  const f=await fixture(t);
  await f.workspace.set(1,{url:'https://www.figma.com/design/MainFileKey123/branch/'+FILE+'/Fixture?node-id=1-2'});
  const payload={source:'native-link',fileKey:FILE,nodeId:'1:2'};
  const resolveNode=async(binding,nodeId)=>{
    assert.equal(binding.fileKey,FILE);
    assert.equal(nodeId,'1:2');
    return {id:nodeId,name:'Export </title>',type:'FRAME',absoluteBoundingBox:{x:50,y:100,width:120,height:48},
      fillGeometry:[{path:'M0 0 L120 0 L120 48 Z'}],
      effects:[{type:'DROP_SHADOW'}],children:[{id:'1:3',name:'Quote " &',type:'TEXT',
        fillGeometry:[{path:'M0 0 L98 0 L98 30 Z'}],
        characters:'Figma <img src=https://example.invalid/> & 你好',absoluteBoundingBox:{x:62,y:106,width:98,height:30}}]};
  };
  const result=await f.workspace.exportHTML(1,payload,undefined,{resolveNode});
  assert.equal(result.fileKey,FILE);
  assert.equal(result.nodeId,'1:2');
  assert.match(result.html,/^<!doctype html>/);
  assert.match(result.html,/Content-Security-Policy/);
  assert.match(result.html,/Figma &lt;img src=https:\/\/example.invalid\/&gt; &amp; 你好/);
  assert.match(result.html,/translate\(12 6\)/);
  assert.doesNotMatch(result.html,/<(?:script|img|iframe)\b/i);
  assert.ok(result.warnings.some(warning=>/阴影/.test(warning)));
  assert.deepEqual(await fs.readdir(f.projects[0].projectPath),[]);
  await assert.rejects(f.workspace.exportHTML(1,{...payload,nodeId:'1:3'},undefined,{resolveNode}),error=>error.status===409);
  await assert.rejects(f.workspace.exportHTML(1,{...payload,fileKey:'MainFileKey123'},undefined,{resolveNode}),error=>error.status===409);
  await assert.rejects(f.workspace.exportHTML(1,{...payload,projectId:2},undefined,{resolveNode}),error=>error.status===409);
  await assert.rejects(f.workspace.exportHTML(1,payload,undefined,{resolveNode:async(...args)=>{
    const node=await resolveNode(...args);
    await f.workspace.set(1,{url:'https://www.figma.com/design/'+FILE+'/Fixture?node-id=1-3'});
    return node;
  }}),error=>error.status===409);
});

test('native export binds the full instance descendant and rejects page-only or changed page hints',async t=>{
  const f=await fixture(t),nodeId='I7:8;9:10;11:12',linked='https://www.figma.com/design/'+FILE+'/Fixture';
  const url=linked+'?node-id=I7-8%3B9-10%3B11-12&page-id=0-1';
  await f.workspace.set(1,{url});
  const payload={source:'native-link',fileKey:FILE,nodeId};
  const resolveNode=async(binding,id)=>{
    assert.equal(binding.url,url);
    assert.equal(id,nodeId);
    return {id,name:'Instance descendant',type:'TEXT',characters:'Editable text',
      absoluteBoundingBox:{x:0,y:0,width:120,height:48}};
  };
  const result=await f.workspace.exportHTML(1,payload,undefined,{resolveNode});
  assert.equal(result.nodeId,nodeId);
  assert.match(result.html,/Editable text/);
  await assert.rejects(f.workspace.exportHTML(1,{...payload,nodeId:'11:12'},undefined,{resolveNode}),{status:409});
  await assert.rejects(f.workspace.exportHTML(1,payload,undefined,{resolveNode:async(...args)=>{
    const node=await resolveNode(...args);
    await f.workspace.set(1,{url:url.replace('page-id=0-1','page-id=0-2')});
    return node;
  }}),{status:409});
  await f.workspace.set(1,{url:linked+'?page-id=0-1'});
  await assert.rejects(f.workspace.exportHTML(1,{...payload,nodeId:'0:1'},undefined,{resolveNode}),{status:409});
  await assert.rejects(f.workspace.exportAsset(1,{...payload,nodeId:'0:1',format:'PNG'},undefined,{
    resolveAsset:()=>assert.fail('page-only is not an exportable layer'),
  }),{status:409});
});

test('Bridge HTML export verifies the plugin schema and keeps a rendered PNG inline',async t=>{
  const f=await fixture(t),live=await f.connect({node:'frame',image:true});
  const payload={source:'bridge',...live.captured,nodeId:live.plugin.frame.id};
  const result=await pumpUi(live.ui,f.workspace.exportHTML(1,payload));
  assert.equal(result.fileKey,FILE);
  assert.equal(result.nodeId,live.plugin.frame.id);
  assert.match(result.html,/<image href="data:image\/png;base64,iVBORw0KGgo/);
  assert.ok(result.warnings.some(warning=>/真实 Figma PNG/.test(warning)));
  assert.deepEqual(await fs.readdir(f.projects[0].projectPath),[]);
  assert.equal(live.ui.errors.length,0);
  await assert.rejects(f.workspace.exportHTML(1,{...payload,selectionRevision:0}),error=>error.status===409);
});

test('Bridge PNG and SVG downloads use the captured layer and actual plugin payloads',async t=>{
  const f=await fixture(t),live=await f.connect();
  const payload={source:'bridge',...live.captured,nodeId:live.plugin.text.id};
  const originalExport=live.plugin.text.exportAsync.bind(live.plugin.text);
  live.plugin.text.exportAsync=async settings=>settings.format==='PNG'?Buffer.from(VALID_PNG,'base64'):originalExport(settings);
  live.plugin.text.name='Updated while same layer is selected';
  live.plugin.publish();
  await until(async()=>{
    await live.ui.tick();
    const context=await f.bridge.getContext(live.captured);
    return context.selectionRevision>payload.selectionRevision;
  });
  const png=await pumpUi(live.ui,f.workspace.exportAsset(1,{...payload,format:'PNG'}));
  assert.deepEqual(png,{fileKey:FILE,nodeId:live.plugin.text.id,format:'PNG',contentType:'image/png',
    name:live.plugin.text.name,content:VALID_PNG});
  const svg=await pumpUi(live.ui,f.workspace.exportAsset(1,{...payload,format:'SVG'}));
  assert.equal(svg.contentType,'image/svg+xml');
  assert.match(Buffer.from(svg.content,'base64').toString(),/<rect width="100" height="80"\/>/);
  await assert.rejects(f.workspace.exportAsset(1,{...payload,format:'SVG',selectionRevision:0}),error=>error.status===409);
  await assert.rejects(f.workspace.exportAsset(1,{...payload,format:'PNG',nodeId:live.plugin.frame.id}),error=>error.status===409);
  await assert.rejects(f.workspace.exportAsset(1,{...payload,format:['PNG']}),error=>error.status===400);
  live.plugin.text.exportAsync=originalExport;
  await assert.rejects(pumpUi(live.ui,f.workspace.exportAsset(1,{...payload,format:'PNG'})),error=>error.status===502&&/完整/.test(error.message));
  live.plugin.text.exportAsync=async()=>'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  await assert.rejects(pumpUi(live.ui,f.workspace.exportAsset(1,{...payload,format:'SVG'})),error=>error.status===502);
  assert.deepEqual(await fs.readdir(f.projects[0].projectPath),[]);
});

test('native asset downloads preserve embedded raster SVG bytes and discard a changed selection',async t=>{
  const f=await fixture(t);
  const url='https://www.figma.com/design/MainFileKey123/branch/'+FILE+'/Fixture?node-id=1-2';
  await f.workspace.set(1,{url});
  const payload={source:'native-link',fileKey:FILE,nodeId:'1:2',format:'SVG'};
  const svg='<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'+
    '<mask id="m1" style="mask-type:alpha" maskUnits="userSpaceOnUse"><rect width="100" height="80"/></mask>'+
    '<image width="100" height="80" mask="url(#m1)" xlink:href="data:image/png;base64,'+VALID_PNG+'"/></svg>';
  const resolveAsset=async(binding,nodeId,format)=>{
    assert.equal(binding.fileKey,FILE);
    assert.deepEqual([nodeId,format],['1:2','SVG']);
    return {nodeId,format,name:'素材',bytes:Buffer.from(svg)};
  };
  const output=await f.workspace.exportAsset(1,payload,undefined,{resolveAsset});
  assert.equal(output.name,'素材');
  assert.equal(Buffer.from(output.content,'base64').toString(),svg);
  await assert.rejects(f.workspace.exportAsset(2,payload,undefined,{resolveAsset}),error=>error.status===409);
  await assert.rejects(f.workspace.exportAsset(1,{...payload,nodeId:'1:3'},undefined,{resolveAsset}),error=>error.status===409);
  await assert.rejects(f.workspace.exportAsset(1,payload,undefined,{resolveAsset:async(...args)=>{
    const rendered=await resolveAsset(...args);
    await f.workspace.set(1,{url:url.replace('1-2','1-3')});
    return rendered;
  }}),error=>error.status===409);
});

test('actual plugin schema export runs the recovered KRN generator and saves matching PNG bytes and SHA in only its project',async t=>{
  const f=await fixture(t),live=await f.connect({node:'frame',image:true}),generation=f.request('/generate?projectId=1',{...live.captured,nodeId:'1:2'});const response=await pumpUi(live.ui,generation);assert.equal(response.status,200,JSON.stringify(response.data));const value=response.data;
  assert.equal(value.engine,'recovered-original-krn');assert.equal(value.fileKey,FILE);assert.equal(value.assets.length,1);assert.equal(value.projectId,1);assert.equal(value.assets[0].path,value.directory+'/assets/figma-1-2.png');
  const image=await fs.readFile(path.join(f.projects[0].projectPath,value.assets[0].path));assert.ok(image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));assert.equal(createHash('sha256').update(image).digest('hex'),value.assets[0].sha256);assert.equal(image.length,value.assets[0].size);
  const app=await fs.readFile(path.join(f.projects[0].projectPath,value.directory,'App.tsx'),'utf8');assert.match(app,/react-native/);assert.match(app,/figma-1-2\.png/);assert.ok(value.files.every(file=>file.path.startsWith(value.directory+'/')));assert.deepEqual(await fs.readdir(f.projects[1].projectPath),[]);assert.equal(live.ui.errors.length,0);
});

test('stale selections and a file binding changed during native export cannot save generated output',async t=>{
  const f=await fixture(t),live=await f.connect();await assert.rejects(f.workspace.generate(1,{...live.captured,selectionRevision:0,nodeId:'1:1'}),error=>error.status===409);
  const generation=f.workspace.generate(1,{...live.captured,nodeId:'1:1'});const rejection=assert.rejects(generation,error=>error.status===409&&/切换/.test(error.message));await delay(10);await f.workspace.set(1,{url:'https://www.figma.com/design/'+OTHER});await pumpUi(live.ui,rejection);assert.deepEqual(await fs.readdir(f.projects[0].projectPath),[]);
});

test('switching the application active project does not redirect a captured project export',async t=>{
  const f=await fixture(t),live=await f.connect(),generation=f.workspace.generate(1,{...live.captured,nodeId:'1:1'});await delay(10);f.setActive(f.projects[1].projectPath);const value=await pumpUi(live.ui,generation);assert.equal(value.projectId,1);assert.ok((await fs.readdir(f.projects[0].projectPath)).includes('generated'));assert.deepEqual(await fs.readdir(f.projects[1].projectPath),[]);
});
