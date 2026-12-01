import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createPluginHarness,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';
import {createFigmaBridge} from '../../../网页端/workbench/server/figma-bridge.mjs';
import {createFigmaWorkspace} from '../../../网页端/workbench/server/figma-workspace.mjs';
import {createFigmaAgentScope} from '../../../网页端/workbench/server/figma-agent.mjs';

const existing=[
  {label:'Keep checks visible',categoryId:'design-qa',properties:[{type:'width'},{type:'fills'}]},
  {label:'Plain label',labelMarkdown:'**Plain label**\nMore details',categoryId:'handoff'},
];

function pluginFixture(options={annotations:true}){
  const plugin=createPluginHarness(undefined,options);
  let id=0;
  function execute(type,fields={}){
    const snapshot=plugin.snapshot();
    return plugin.execute({
      id:'annotation-'+(++id),type,fileKey:plugin.figma.fileKey,sessionId:plugin.id,
      pageId:plugin.page.id,nodeId:plugin.text.id,selectionRevision:snapshot.revision,...fields,
    });
  }
  return {plugin,execute};
}

test('plugin inserts a native annotation, reads it back and retains categories, pins and rich labels',async()=>{
  const {plugin,execute}=pluginFixture();
  plugin.text.annotations=structuredClone(existing);
  assert.equal(plugin.snapshot().nodes[0].supports.annotations,true);
  const before=await execute('get-annotations');
  assert.equal(before.ok,true);
  assert.deepEqual(before.changedNodeIds,[]);
  assert.equal(before.data.content.total,2);
  assert.equal(before.data.content.annotations[0].propertyCount,2);
  assert.equal(before.data.content.annotations[1].labelMarkdown,existing[1].labelMarkdown);

  const result=await execute('append-annotation',{label:'  验收说明\r\n保持标题  '});
  assert.equal(result.ok,true);
  assert.equal(result.data.format,'ANNOTATIONS');
  assert.equal(result.data.content.source.id,plugin.text.id);
  assert.equal(result.data.content.annotation.label,'验收说明\n保持标题');
  assert.equal(result.data.content.total,3);
  assert.equal(result.data.content.changed,true);
  assert.deepEqual(result.changedNodeIds,[plugin.text.id]);
  assert.deepEqual(structuredClone(plugin.text.annotations),[...existing,{label:'验收说明\n保持标题'}]);

  const repeated=await execute('append-annotation',{label:'验收说明\n保持标题'});
  assert.equal(repeated.data.content.changed,false);
  assert.deepEqual(repeated.changedNodeIds,[]);
  assert.equal(plugin.undos,1);
  assert.equal(plugin.text.annotations.length,3);
});

test('annotation plugin refuses stale targets, unsupported nodes and writebacks it cannot verify',async()=>{
  const {plugin,execute}=pluginFixture();
  for(const args of [{fileKey:'OtherFile123'},{sessionId:'unpaired-session'}])
    await assert.rejects(execute('append-annotation',{label:'Safe annotation',...args}),/文件或插件会话不匹配/);
  const cases=[
    {selectionRevision:0},
    {pageId:'99:3'},{nodeId:plugin.frame.id},{label:'x'.repeat(501)},{label:'bad\u0000note'},
  ];
  for(const args of cases){
    assert.equal((await execute('append-annotation',{label:'Safe annotation',...args})).ok,false);
    assert.deepEqual(plugin.text.annotations,[]);
  }
  plugin.page.selection=[plugin.text,plugin.frame];
  assert.equal((await execute('get-annotations')).ok,false);
  plugin.page.selection=[plugin.text];
  plugin.text.locked=true;
  assert.equal((await execute('append-annotation',{label:'Locked annotation'})).ok,false);
  plugin.text.locked=false;
  Object.defineProperty(plugin.text,'annotations',{get:()=>existing,set(){}});
  const ignored=await execute('append-annotation',{label:'Figma ignores this'});
  assert.equal(ignored.ok,false);
  assert.match(ignored.message,/回读未能确认/);
  assert.equal(plugin.undos,0);

  const unsupported=pluginFixture({annotations:false});
  assert.equal(unsupported.plugin.snapshot().nodes[0].supports.annotations,false);
  assert.equal((await unsupported.execute('get-annotations')).ok,false);
});

async function bridgeFixture(t){
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-annotations-'));
  const plugin=createPluginHarness(undefined,{annotations:true});
  const project={id:1,name:'Figma annotation fixture',projectPath:path.join(dataDir,'project'),
    figmaUrl:'https://www.figma.com/design/'+plugin.figma.fileKey+'/Annotation'};
  await fs.mkdir(project.projectPath);
  const findProject=id=>String(id)==='1'?project:null;
  const bridge=createFigmaBridge({dataDir,resolveProject:findProject,commandTimeoutMs:2500});
  const workspaceService=createFigmaWorkspace({
    api:{findProject},bridge,dataDir,port:4317,
    canvas:{async target(){return {projectId:project.id};}},
  });
  const server=http.createServer(async(req,res)=>{
    if(!await bridge.handle(req,res,new URL(req.url,'http://127.0.0.1')))res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{bridge.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    await fs.rm(dataDir,{recursive:true,force:true});});
  const baseUrl='http://127.0.0.1:'+server.address().port;
  const ui=await createPluginUiHarness({plugin,baseUrl});
  const response=await fetch(baseUrl+'/__local/figma/bridge/pair',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'create',projectId:1}),
  });
  assert.equal(response.ok,true);
  await ui.pair((await response.json()).code);
  const scope={projectId:1,fileKey:plugin.figma.fileKey,sessionId:plugin.id};
  const live=await bridge.getContext(scope);
  const context={...scope,pageId:live.pageId,selectionRevision:live.selectionRevision,targetNodeIds:[plugin.text.id]};
  async function pump(pending){
    let settled=false;
    const promise=Promise.resolve(pending).finally(()=>{settled=true;});
    void promise.catch(()=>{});
    for(let count=0;!settled&&count<400;count++){await ui.tick();await delay(5);}
    assert.equal(settled,true,'Figma annotation command must return a receipt');
    return promise;
  }
  return {bridge,workspaceService,plugin,context,pump,ui};
}

test('paired bridge and Agent read annotations and write the exact approved text to the captured layer',async t=>{
  const f=await bridgeFixture(t);
  const {bridge,workspaceService,context,plugin,pump}=f;
  plugin.text.annotations=structuredClone(existing);
  const base={bridge,workspaceService,context,projectId:1};
  const readonly=await createFigmaAgentScope(base);
  assert.ok(readonly.tools.some(tool=>tool.function.name==='figma_get_annotations'));
  assert.ok(!readonly.tools.some(tool=>tool.function.name==='figma_append_annotation'));
  await assert.rejects(readonly.call('figma_append_annotation',{label:'no'}),/没有这个 Figma 工具权限/);
  const read=await pump(readonly.call('figma_get_annotations'));
  assert.equal(read.acknowledged,true);
  assert.equal(read.data.content.total,2);

  const approvals=[],updates=[];
  const writer=await createFigmaAgentScope({
    ...base,allowWrite:true,canWrite:()=>true,confirmWrite:async value=>{approvals.push(value);},
    onWrite:value=>updates.push(value),
  });
  const label='写清楚标题使用规范';
  const result=await pump(writer.call('figma_append_annotation',{label}));
  assert.equal(result.acknowledged,true);
  assert.equal(result.data.content.annotation.label,label);
  assert.deepEqual(approvals[0].targets,[{name:plugin.text.name,changes:['添加标注 '+label]}]);
  assert.deepEqual(updates[0].nodes,[{id:plugin.text.id,name:plugin.text.name}]);
  assert.deepEqual(structuredClone(plugin.text.annotations),[...existing,{label}]);
  assert.deepEqual(f.ui.errors,[]);

  const fresh=await bridge.getContext(context);
  await assert.rejects(bridge.execute({...context,selectionRevision:fresh.selectionRevision,
    type:'append-annotation',nodeId:plugin.frame.id,label:'wrong'}),
    error=>error.status===409);
  assert.equal(plugin.frame.annotations.length,0);
});

test('Agent roles omit annotation tools when the selected layer does not expose the capability',async()=>{
  const scope=await createFigmaAgentScope({allowWrite:true,workspaceService:{async capture(){
    return {targetKind:'selection',projectId:1,pageId:'0:1',fileKey:'file',sessionId:'session',
      selectionRevision:1,nodes:[{id:'1:1',name:'Unsupported',type:'GROUP'}]};
  }}});
  assert.ok(!scope.tools.some(tool=>tool.function.name.includes('annotation')));
  assert.ok(!scope.forRole(true).tools.some(tool=>tool.function.name.includes('annotation')));
});
