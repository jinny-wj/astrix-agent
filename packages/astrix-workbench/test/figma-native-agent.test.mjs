import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createWorkbenchApplication} from '../../../网页端/workbench/server/application.mjs';
import {createFigmaNativeAgent} from '../../../网页端/workbench/server/figma-native-agent.mjs';

function fixture(){
  let nodeId='1-2';
  let available=true;
  let receipt=true;
  let beforeDispatch=()=>{};
  const node={id:'1:2',name:'验收文字',type:'TEXT',characters:'初始文字',fontName:{family:'Inter',style:'Regular'}};
  const requests=[];
  const workspaceService={get:async()=>({projectId:1,fileKey:'FixtureFigmaKey',
    url:'https://www.figma.com/design/FixtureFigmaKey/Test?node-id='+nodeId})};
  const mcp={use:async request=>{
    if(!available)throw Error('Figma MCP 尚未授权');
    if(request.beforeCall){
      await beforeDispatch();
      await request.beforeCall();
    }
    requests.push(request);
    const result=await runInNewContext('(async()=>{'+request.code+'})()',{
      figma:{getNodeByIdAsync:async id=>id===node.id?node:null,loadFontAsync:async()=>{},mixed:Symbol()},
      $fig:{get:()=>({set:properties=>{if(receipt)Object.assign(node,properties);}}),done:async()=>{}},
    });
    return JSON.parse(JSON.stringify(result));
  }};
  return {agent:createFigmaNativeAgent({workspaceService,mcp}),mcp,node,requests,
    select:value=>{nodeId=value;},setAvailable:value=>{available=value;},applyChanges:value=>{receipt=value;},
    prepareWrite:callback=>{beforeDispatch=callback;}};
}

test('a verified Figma canvas link locks one node and verifies the change from the real-tool result',async()=>{
  const f=fixture();
  const context=await f.agent.inspect(1,'1:2');
  assert.equal(context.source,'native-link');
  assert.deepEqual(context.targetNodeIds,['1:2']);
  assert.equal(context.nodes[0].name,'验收文字');
  const writes=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true,onWrite:state=>writes.push(state)});
  const value='新文案 "quoted"\n下一行';
  const result=await scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:value}]});
  assert.equal(f.node.characters,value);
  assert.equal(result.acknowledged,true);
  assert.equal(f.requests.at(-1).fileKey,'FixtureFigmaKey');
  assert.deepEqual(writes,[{projectId:1,fileKey:'FixtureFigmaKey',nodeId:'1:2'}]);
  assert.equal((await f.agent.inspect(1,'1:2')).nodes[0].characters,value);
  assert.equal(f.requests.length,2);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:3',name:'other'}]}),/不一致/);
  await assert.rejects(scope.forRole(true).call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'read only'}]}),/未授权/);
  f.applyChanges(false);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'no receipt'}]}),/未确认/);
  assert.equal(writes.length,1);
});

test('selecting another Figma node during a write confirmation leaves the old layer intact',async()=>{
  const f=fixture();
  const context=await f.agent.inspect(1,'1:2');
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true,confirmWrite:async()=>f.select('1-3')});
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'stale'}]}),/链接已变化/);
  assert.equal(f.requests.length,1);
  assert.equal(f.node.characters,'初始文字');
});

test('changing the linked node while the official tool starts prevents dispatch',async()=>{
  const f=fixture();
  const context=await f.agent.inspect(1,'1:2');
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true});
  f.prepareWrite(()=>f.select('1-3'));
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'late selection change'}]}),/链接已变化/);
  assert.equal(f.requests.length,1);
  assert.equal(f.node.characters,'初始文字');
});

test('an unavailable official tool or missing target does not advertise a native Figma context',async()=>{
  const f=fixture();
  f.setAvailable(false);
  await assert.rejects(f.agent.inspect(1,'1:2'),/尚未授权/);
  assert.equal(f.requests.length,0);
  f.setAvailable(true);
  f.select('1-3');
  assert.equal(await f.agent.inspect(1,'1:2'),null);
  assert.equal(await f.agent.inspect(1,'1:3'),null);
});

test('a REST preview never unlocks a write tool and must be verified again in chat',async()=>{
  const f=fixture();
  f.setAvailable(false);
  const context=await f.agent.inspect(1,'1:2',undefined,{resolveNode:async()=>f.node});
  assert.equal(context.readOnly,true);
  const options={projectId:1,context,allowWrite:true,canWrite:()=>true};
  await assert.rejects(f.agent.createScope(options),/无法验证/);
  const scope=await f.agent.createScope({...options,readPreview:context});
  assert.deepEqual(scope.tools.map(tool=>tool.function.name),['figma_get_context']);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'unverified'}]}),/未授权/);
  assert.equal(f.requests.length,0);
});

test('the desktop context endpoint accepts only the layer linked in the current project',async t=>{
  const f=fixture();
  const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-figma-native-'));
  const application=createWorkbenchApplication({surface:'desktop',dataDir:path.join(temporary,'data'),
    workspaceRoot:path.join(temporary,'projects'),figmaCodexMcp:f.mcp});
  const server=http.createServer(application.handle);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await application.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await fs.rm(temporary,{recursive:true,force:true});
  });
  const project=application.api.createProject({mode:'spark',projectName:'Link integration fixture'},{figmaDraft:{
    url:'https://www.figma.com/design/FixtureFigmaKey/Fixture?node-id=1-2',fileKey:'FixtureFigmaKey',
  }});
  const endpoint='http://127.0.0.1:'+server.address().port+'/__local/figma/native-agent?projectId='+project.id;
  const denied=await (await fetch(endpoint+'&nodeId=1-3')).json();
  assert.deepEqual(denied,{available:false});
  assert.equal(f.requests.length,0);
  const accepted=await (await fetch(endpoint+'&nodeId=1:2')).json();
  assert.equal(accepted.available,true);
  assert.equal(accepted.context.fileKey,'FixtureFigmaKey');
  assert.deepEqual(accepted.context.targetNodeIds,['1:2']);
});
