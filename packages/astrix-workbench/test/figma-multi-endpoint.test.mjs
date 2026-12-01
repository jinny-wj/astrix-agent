import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {createFigmaBridge} from '../../../网页端/workbench/server/figma-bridge.mjs';
import {createPluginHarness,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const FILE='MultiEndpointFile_123',delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const canonicalOrigin=value=>{const url=new URL(value);if(url.hostname==='localhost')url.hostname='127.0.0.1';return url.origin;};
async function until(action){for(let count=0;count<200;count++){const value=await action();if(value)return value;await delay(5);}throw Error('Multi-endpoint fixture did not settle');}
async function endpoint(t,projectId,otherProjects=[]){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-bridge-endpoint-')),projects=new Map();
  for(const id of [projectId,...otherProjects]){
    const projectPath=path.join(directory,'project-'+id);
    await fs.mkdir(projectPath);
    projects.set(String(id),{id,projectPath});
  }
  let service;
  const server=http.createServer(async(req,res)=>{if(!await service.handle(req,res,new URL(req.url,'http://127.0.0.1'))){res.statusCode=404;res.end();}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port,origin='http://127.0.0.1:'+port;
  const start=()=>new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  const stop=()=>server.listening&&new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  service=createFigmaBridge({dataDir:path.join(directory,'data'),port,resolveProject:id=>projects.get(String(id)),commandTimeoutMs:3000});
  t.after(async()=>{service.close();await stop();await fs.rm(directory,{recursive:true,force:true});});
  async function request(route,body,token){const response=await fetch(origin+'/__local/figma/bridge/'+route,{method:body?'POST':'GET',headers:{...(body?{'content-type':'application/json'}:{}),...(token?{origin:'null',authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});return {status:response.status,data:await response.json()};}
  async function code(id=projectId){return (await request('pair',{action:'create',projectId:id})).data.code;}
  const context=(plugin,id=projectId)=>service.getContext({projectId:id,fileKey:FILE,sessionId:plugin.id}).catch(()=>null);
  return {origin,port,projectId,directory,service,request,code,context,start,stop};
}

test('prepared plugin allows only the two fixed loopback services and its current custom port',async t=>{
  const one=await endpoint(t,1),prepared=await one.service.preparePlugin();
  const expected=[4317,5273,one.port];
  const manifest=JSON.parse(await fs.readFile(prepared.manifestPath,'utf8'));
  assert.deepEqual(manifest.networkAccess.allowedDomains,['none']);
  assert.deepEqual(manifest.networkAccess.devAllowedDomains,expected.map(port=>'http://localhost:'+port));
  const template=JSON.parse(await fs.readFile(new URL('../../../网页端/workbench/figma-plugin-bridge/manifest.json',import.meta.url),'utf8'));
  assert.deepEqual(template.networkAccess.allowedDomains,['none']);assert.deepEqual(template.networkAccess.devAllowedDomains,['http://localhost:4317','http://localhost:5273']);
  assert.deepEqual(prepared.endpoints,expected.map(port=>'http://127.0.0.1:'+port));
  const html=await fs.readFile(path.join(prepared.pluginDirectory,'ui.html'),'utf8');
  assert.ok(html.includes('globalThis.__ASTRIX_BRIDGE_ENDPOINTS__='+JSON.stringify(prepared.endpoints)));
  assert.equal(html.includes('<!-- ASTRIX_BRIDGE_ENDPOINTS -->'),false);
  assert.throws(()=>createFigmaBridge({dataDir:one.directory,port:'443/remote.example'}),/local port/);
});

test('one plugin independently pairs two projects and fans out the same real fixture selection',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE);
  const ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin]});
  const wrong=await two.request('pair',{code:await one.code(),fileKey:FILE,sessionId:plugin.id});assert.equal(wrong.status,403);
  await ui.pair(await one.code());await ui.pair(await two.code(),{endpoint:two.origin});
  const initial=await until(async()=>{const contexts=await Promise.all([one.context(plugin),two.context(plugin)]);return contexts.every(Boolean)&&contexts;});
  assert.equal(initial[0].projectId,'1');assert.equal(initial[1].projectId,'2');assert.equal(initial[0].sessionId,initial[1].sessionId);
  plugin.page.selection=[plugin.frame];plugin.publish();
  const current=await until(async()=>{const contexts=await Promise.all([one.context(plugin),two.context(plugin)]);return contexts.every(context=>context?.nodes[0]?.id===plugin.frame.id)&&contexts;});
  assert.equal(current[0].selectionRevision,current[1].selectionRevision);
  const saved=plugin.storage.get('astrix-figma-bridge-pairings-v2');assert.equal(saved.version,2);assert.deepEqual(Object.keys(saved.endpoints).sort(),[one.origin,two.origin].sort());
  assert.ok(ui.requests.length>0&&ui.requests.every(value=>new URL(value).hostname==='localhost'),'actual HTTP transport must match the development manifest, while stored origins remain compatible');
  assert.notEqual(saved.endpoints[one.origin].token,saved.endpoints[two.origin].token);
  const leaked=await two.request('pull?'+new URLSearchParams({fileKey:FILE,sessionId:plugin.id}),undefined,saved.endpoints[one.origin].token);assert.equal(leaked.status,403);
  assert.ok(!ui.log.includes(saved.endpoints[one.origin].token));assert.equal(ui.errors.length,0);
  const reopened=createPluginHarness(FILE,{storage:plugin.storage});
  const resumed=await createPluginUiHarness({plugin:reopened,baseUrl:one.origin,endpoints:[one.origin,two.origin]});
  await until(async()=>(await one.context(reopened))&&(await two.context(reopened)));
  const restored=await until(()=>{
    const stored=plugin.storage.get('astrix-figma-bridge-pairings-v2');
    return [one.origin,two.origin].every(origin=>stored?.endpoints[origin]?.sessionId===reopened.id)&&stored;
  });
  assert.deepEqual(Object.keys(restored.endpoints).sort(),[one.origin,two.origin].sort());
  assert.equal(restored.endpoints[one.origin].sessionId,reopened.id);assert.equal(restored.endpoints[two.origin].sessionId,reopened.id);assert.equal(resumed.errors.length,0);
});

test('saved pairing reconnects automatically after its loopback service returns',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE);
  const endpoints=[one.origin,two.origin];
  const original=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints});
  await original.pair(await one.code());
  await original.pair(await two.code(),{endpoint:two.origin});
  const storageKey='astrix-figma-bridge-pairings-v2';
  const pairing=()=>plugin.storage.get(storageKey)?.endpoints[one.origin];
  const saved=await until(pairing);
  await one.stop();

  let now=Date.now();
  const reopened=createPluginHarness(FILE,{storage:plugin.storage});
  const ui=await createPluginUiHarness({plugin:reopened,baseUrl:one.origin,endpoints,now:()=>now});
  await until(()=>ui.status.includes('自动连接'));
  assert.equal(pairing().sessionId,plugin.id);
  await until(()=>two.context(reopened));
  reopened.page.selection=[reopened.frame];reopened.publish();
  await until(async()=>(await two.context(reopened))?.nodes[0]?.id===reopened.frame.id);

  await one.start();
  const resumes=()=>ui.requests.filter(url=>canonicalOrigin(url)===one.origin&&new URL(url).pathname.endsWith('/pair')).length;
  assert.equal(resumes(),1);
  now+=2999;
  await ui.tick();
  assert.equal(resumes(),1);
  assert.equal(await one.context(reopened),null);
  now++;
  await ui.tick();
  assert.equal(resumes(),2);
  assert.match(ui.status,/^已配对/);
  assert.equal((await one.context(reopened)).nodes[0]?.id,reopened.frame.id);
  const current=await until(()=>pairing()?.sessionId===reopened.id&&pairing());
  assert.equal(current.pairingId,saved.pairingId);
  assert.equal(current.token,saved.token);

  const context={projectId:1,fileKey:FILE,sessionId:reopened.id};
  const command=await one.request('commands',{...context,type:'get-node',nodeId:reopened.frame.id});
  assert.equal(command.status,202);
  await ui.tick();
  const receipt=await until(async()=>{
    const result=await one.request('results/'+command.data.id+'?'+new URLSearchParams(context));
    return result.data.status==='completed'&&result.data;
  });
  assert.equal(receipt.result.ok,true);
  assert.equal(receipt.result.data.content.document.id,reopened.frame.id);
  assert.equal(ui.errors.length,0);
  assert.equal(reopened.undos,0);
});

test('a revoked saved pairing asks for a new code and stays disconnected',async t=>{
  const service=await endpoint(t,1),plugin=createPluginHarness(FILE);
  const original=await createPluginUiHarness({plugin,baseUrl:service.origin});
  await original.pair(await service.code());
  const record=await until(()=>plugin.storage.get('astrix-figma-bridge-pairings-v2')?.endpoints[service.origin]);
  assert.equal((await service.request('pair',{action:'revoke',projectId:1,pairingId:record.pairingId})).status,200);
  let now=Date.now();
  const reopened=createPluginHarness(FILE,{storage:plugin.storage});
  const ui=await createPluginUiHarness({plugin:reopened,baseUrl:service.origin,now:()=>now});
  await until(()=>ui.status.includes('请重新配对'));
  assert.match(ui.status,/^恢复连接失败/);
  now+=10000;
  await ui.tick();
  assert.equal(ui.requests.length,1);
  assert.equal(await service.context(reopened),null);
});

test('a rejected initial selection does not complete pairing and a new plugin session can reconnect',async t=>{
  const one=await endpoint(t,1,[3]),two=await endpoint(t,2),plugin=createPluginHarness(FILE);
  const endpoints=[one.origin,two.origin];
  const ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints});
  await ui.pair(await one.code());
  await ui.pair(await two.code(),{endpoint:two.origin});
  const storageKey='astrix-figma-bridge-pairings-v2';
  const initial=await until(()=>one.context(plugin));
  const savedPairing=plugin.storage.get(storageKey).endpoints[one.origin];
  const successCount=()=>ui.log.split('\n').filter(line=>line.includes('已绑定当前真实 Figma 文件')).length;
  const before=successCount(),requestIndex=ui.requests.length;

  await ui.pair(await one.code(3));
  assert.match(ui.status,/配对未完成.*断开此端.*重新运行插件.*新的配对码/);
  assert.match(ui.log,/该插件会话已绑定其他项目/);
  assert.equal(successCount(),before);
  assert.equal(plugin.storage.get(storageKey).endpoints[one.origin].pairingId,savedPairing.pairingId);
  assert.deepEqual(await one.context(plugin),initial);
  assert.equal(await one.context(plugin,3),null);
  const previousPull=await one.request('pull?'+new URLSearchParams({fileKey:FILE,sessionId:plugin.id}),undefined,savedPairing.token);
  assert.equal(previousPull.status,200);

  plugin.page.selection=[plugin.frame];
  plugin.publish();
  await until(async()=>(await two.context(plugin))?.nodes[0]?.id===plugin.frame.id);
  await ui.tick();
  const firstRoutes=ui.requests.slice(requestIndex).filter(url=>canonicalOrigin(url)===one.origin).map(url=>new URL(url).pathname.split('/').at(-1));
  assert.deepEqual(firstRoutes,['pair','selection']);
  assert.match(ui.statusFor(two.origin),/^已配对/);

  await ui.disconnect();
  await until(()=>!plugin.storage.get(storageKey).endpoints[one.origin]);
  const reopened=createPluginHarness(FILE,{storage:plugin.storage});
  const reconnected=await createPluginUiHarness({plugin:reopened,baseUrl:one.origin,endpoints});
  await reconnected.pair(await one.code(3));
  assert.match(reconnected.status,/^已配对/);
  assert.equal((await one.context(reopened,3)).projectId,'3');
  assert.equal(await one.context(reopened),null);
  await until(()=>two.context(reopened));
  assert.equal(ui.errors.length,0);
  assert.equal(reconnected.errors.length,0);
});

test('each endpoint pull and acknowledgement returns only to its originating local service',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE),traffic=[];
  const ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin],fetchImpl:async(url,options)=>{const target=new URL(url);if(target.pathname.endsWith('/ack'))traffic.push({origin:canonicalOrigin(target),ids:JSON.parse(options.body).results.map(result=>result.id)});return fetch(url,options);}});
  await ui.pair(await one.code());await ui.pair(await two.code(),{endpoint:two.origin});await until(async()=>(await one.context(plugin))&&(await two.context(plugin)));
  const first=one.service.execute({projectId:1,fileKey:FILE,sessionId:plugin.id,type:'get-node',nodeId:plugin.text.id}),second=two.service.execute({projectId:2,fileKey:FILE,sessionId:plugin.id,type:'get-node',nodeId:plugin.frame.id});
  const results=Promise.all([first,second]);await delay(5);await ui.tick();const [a,b]=await results;
  assert.equal(a.ok,true);assert.equal(b.ok,true);
  assert.ok(traffic.some(item=>item.origin===one.origin&&item.ids.includes(a.id)));
  assert.ok(traffic.some(item=>item.origin===two.origin&&item.ids.includes(b.id)));
  assert.ok(traffic.every(item=>item.ids.every(id=>item.origin===one.origin?id!==b.id:id!==a.id)));
  assert.equal(ui.errors.length,0);
});

test('a blocked endpoint does not hold another endpoint selection, pull or receipt',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE);let block=false,release;
  const blocked=new Promise(resolve=>release=resolve);
  t.after(()=>release());
  const ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin],fetchImpl:async(url,options)=>{if(block&&canonicalOrigin(url)===one.origin)await blocked;return fetch(url,options);}});
  await ui.pair(await one.code());await ui.pair(await two.code(),{endpoint:two.origin});await until(async()=>(await one.context(plugin))&&(await two.context(plugin)));
  block=true;plugin.page.selection=[plugin.frame];plugin.publish();
  await until(async()=>{const current=await two.context(plugin);return current?.nodes[0]?.id===plugin.frame.id;});
  const promise=two.service.execute({projectId:2,fileKey:FILE,sessionId:plugin.id,type:'get-node',nodeId:plugin.frame.id});
  await delay(5);const tick=ui.tick();
  const completed=await Promise.race([promise,delay(750).then(()=>{throw Error('Healthy endpoint was blocked by its peer');})]);
  assert.equal(completed.ok,true);release();await tick;assert.equal(ui.errors.length,0);
});

test('old single-endpoint storage resumes into v2 without replacing an independent second pairing',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),storage=new Map(),first=createPluginHarness(FILE,{storage});
  const paired=await one.request('pair',{code:await one.code(),fileKey:FILE,sessionId:first.id});assert.equal(paired.status,200);
  storage.set('m0-local-figma-bridge-v1',{...paired.data,base:one.origin,fileKey:FILE,sessionId:first.id});
  const plugin=createPluginHarness(FILE,{storage}),ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin]});
  await until(()=>one.context(plugin));await ui.pair(await two.code(),{endpoint:two.origin});await until(()=>two.context(plugin));
  const migrated=storage.get('astrix-figma-bridge-pairings-v2');assert.equal(migrated.version,2);assert.deepEqual(Object.keys(migrated.endpoints).sort(),[one.origin,two.origin].sort());
  await ui.disconnect({endpoint:one.origin});await until(()=>!storage.get('astrix-figma-bridge-pairings-v2').endpoints[one.origin]);assert.ok(storage.get('astrix-figma-bridge-pairings-v2').endpoints[two.origin]);
  const fresh=createPluginHarness(FILE,{storage}),reopened=await createPluginUiHarness({plugin:fresh,baseUrl:one.origin,endpoints:[one.origin,two.origin]});
  await until(()=>two.context(fresh));assert.equal(await one.context(fresh),null);assert.equal(reopened.errors.length,0);
});

test('plugin startup, pairing and selection fanout never write document metadata or scene nodes',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE);
  const scene=()=>JSON.stringify([...plugin.nodes.values()].map(node=>({id:node.id,type:node.type,name:node.name,characters:node.characters,x:node.x,y:node.y,width:node.width,height:node.height,fills:node.fills,children:node.children.map(child=>child.id)})));
  const before=scene();assert.deepEqual(plugin.documentWrites,{relaunchData:0,createFrame:0,createText:0,commitUndo:0});
  const ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin]});
  await ui.pair(await one.code());await ui.pair(await two.code(),{endpoint:two.origin});plugin.publish();
  await until(async()=>(await one.context(plugin))&&(await two.context(plugin)));await ui.tick();
  assert.deepEqual(plugin.documentWrites,{relaunchData:0,createFrame:0,createText:0,commitUndo:0});assert.equal(scene(),before);assert.equal(plugin.page.selection[0].id,plugin.text.id);
});

test('identical command IDs from different origins do not share their cached execution result',async()=>{
  const plugin=createPluginHarness(FILE),command={id:'same-id',fileKey:FILE,sessionId:plugin.id,type:'get-node'};
  for(const [connectionId,dispatchId,nodeId] of [['http://127.0.0.1:4317','one',plugin.text.id],['http://127.0.0.1:5273','two',plugin.frame.id]])await plugin.figma.ui.onmessage({type:'apply-commands',connectionId,dispatchId,commands:[{...command,nodeId}]});
  const receipts=plugin.messages.filter(message=>message.type==='ack-results');
  assert.equal(receipts[0].results[0].data.content.document.id,plugin.text.id);assert.equal(receipts[1].results[0].data.content.document.id,plugin.frame.id);
  assert.equal(receipts[0].connectionId,'http://127.0.0.1:4317');assert.equal(receipts[1].connectionId,'http://127.0.0.1:5273');
});

test('disconnect cancels its queued scene batch while the other origin still completes',async()=>{
  const plugin=createPluginHarness(FILE),snapshot=plugin.snapshot(),getNode=plugin.figma.getNodeByIdAsync;let release,started=false;
  const gate=new Promise(resolve=>release=resolve);
  plugin.figma.getNodeByIdAsync=async id=>{if(id===plugin.text.id&&!started){started=true;await gate;}return getNode(id);};
  const base={fileKey:FILE,sessionId:plugin.id},one='http://127.0.0.1:4317',two='http://127.0.0.1:5273';
  const running=plugin.figma.ui.onmessage({type:'apply-commands',connectionId:one,dispatchId:'running',commands:[{...base,id:'read-before-disconnect',type:'get-node',nodeId:plugin.text.id}]});
  await until(()=>started);
  const cancelled=plugin.figma.ui.onmessage({type:'apply-commands',connectionId:one,dispatchId:'cancelled',commands:[{...base,id:'must-not-write',type:'patch-nodes',selectionRevision:snapshot.revision,targets:[{nodeId:plugin.text.id,expectedType:'TEXT',patches:[{kind:'replace-text',value:'Must not execute'}]}]}]});
  const independent=plugin.figma.ui.onmessage({type:'apply-commands',connectionId:two,dispatchId:'independent',commands:[{...base,id:'independent-read',type:'get-node',nodeId:plugin.frame.id}]});
  await plugin.figma.ui.onmessage({type:'cancel-connection',connectionId:one});release();await Promise.all([running,cancelled,independent]);
  const skipped=plugin.messages.find(message=>message.dispatchId==='cancelled'),receipt=plugin.messages.find(message=>message.dispatchId==='independent');
  assert.equal(skipped.results.length,0);assert.equal(receipt.results[0].ok,true);assert.equal(plugin.text.characters,'Initial');assert.equal(plugin.undos,0);
});

test('official top-frame envelopes pair both services and fan out the actual fixture selection',async t=>{
  const one=await endpoint(t,1),two=await endpoint(t,2),plugin=createPluginHarness(FILE),ui=await createPluginUiHarness({plugin,baseUrl:one.origin,endpoints:[one.origin,two.origin],hostEnvelope:'top'});
  assert.equal(ui.elements.get('document-status').textContent,'Real file fixture');
  await ui.pair(await one.code());await ui.pair(await two.code(),{endpoint:two.origin});
  await until(async()=>(await one.context(plugin))&&(await two.context(plugin)));
  plugin.page.selection=[plugin.frame];plugin.publish();
  await until(async()=>{const contexts=await Promise.all([one.context(plugin),two.context(plugin)]);return contexts.every(context=>context?.nodes[0]?.id===plugin.frame.id);});
  assert.equal(ui.errors.length,0);assert.deepEqual(plugin.documentWrites,{relaunchData:0,createFrame:0,createText:0,commitUndo:0});
});

test('a top sender needs the exact official origin and that origin never substitutes for window identity',async t=>{
  const one=await endpoint(t,1),plugin=createPluginHarness(FILE),ui=await createPluginUiHarness({plugin,baseUrl:one.origin,hostEnvelope:'top'});await ui.pair(await one.code());
  const initial=await until(()=>one.context(plugin)),spoof={...plugin.snapshot(),documentName:'Must not replace the document',nodes:[{id:plugin.frame.id,type:'FRAME'}]};
  for(const sender of [{sender:'top',origin:'https://www.figma.com.evil.invalid'},{sender:'top',origin:'https://figma.com'},{sender:'top',origin:'null'},{sender:'other',origin:'https://www.figma.com'},{sender:'null',origin:'https://www.figma.com'}])assert.doesNotThrow(()=>ui.deliver({type:'selection-snapshot',snapshot:spoof},sender));
  await ui.tick();const current=await one.context(plugin);assert.equal(current.selectionRevision,initial.selectionRevision);assert.equal(current.nodes[0].id,plugin.text.id);assert.equal(ui.elements.get('document-status').textContent,'Real file fixture');assert.equal(ui.errors.length,0);
});

test('malformed trusted wrappers and selection schemas cannot crash the UI or replace live context',async t=>{
  const one=await endpoint(t,1),plugin=createPluginHarness(FILE),ui=await createPluginUiHarness({plugin,baseUrl:one.origin,hostEnvelope:'top'});await ui.pair(await one.code());const initial=await until(()=>one.context(plugin));
  for(const value of [null,undefined,[],{},'invalid',{pluginMessage:null},{pluginMessage:[]},{pluginMessage:'invalid'},{pluginMessage:{type:7}}])assert.doesNotThrow(()=>ui.deliver(value,{wrapped:false}));
  const valid={...plugin.snapshot(),documentName:'Must not replace the document'};
  for(const snapshot of [null,[],{}, {...valid,nodes:{}},{...valid,sessionId:8},{...valid,revision:-1},{...valid,revision:1.5},{...valid,revision:Number.MAX_SAFE_INTEGER+1},{...valid,fileKey:{}}])assert.doesNotThrow(()=>ui.deliver({type:'selection-snapshot',snapshot}));
  await ui.tick();const current=await one.context(plugin);assert.equal(current.selectionRevision,initial.selectionRevision);assert.equal(current.nodes[0].id,plugin.text.id);assert.equal(ui.elements.get('document-status').textContent,'Real file fixture');assert.equal(ui.errors.length,0);
});
