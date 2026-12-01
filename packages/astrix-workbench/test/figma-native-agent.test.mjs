import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createWorkbenchApplication} from '../../../网页端/workbench/server/application.mjs';
import {createFigmaNativeAgent} from '../../../网页端/workbench/server/figma-native-agent.mjs';
import {normalizeFigmaWorkspaceURL} from '../../../网页端/workbench/server/figma-workspace.mjs';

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
  assert.deepEqual(writes,[{projectId:1,fileKey:'FixtureFigmaKey',nodeId:'1:2',nodes:[{id:'1:2',name:'验收文字'}]}]);
  assert.equal((await f.agent.inspect(1,'1:2')).nodes[0].characters,value);
  assert.equal(f.requests.length,2);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:3',name:'other'}]}),/不一致/);
  await assert.rejects(scope.forRole(true).call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'read only'}]}),/未授权/);
  f.applyChanges(false);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'no receipt'}]}),/未确认/);
  assert.equal(writes.length,1);
});

test('native chat reads and writes the branch even when its main file has the same node ID',async()=>{
  const main=fixture(),branch=fixture();
  const url='https://www.figma.com/design/MainFileKey123/branch/BranchFileKey456/Review?node-id=1-2';
  const binding={projectId:1,...normalizeFigmaWorkspaceURL(url)};
  const agent=createFigmaNativeAgent({workspaceService:{get:async()=>binding},mcp:{
    use:request=>({MainFileKey123:main,BranchFileKey456:branch})[request.fileKey].mcp.use(request),
  }});
  const context=await agent.inspect(1,'1:2');
  const scope=await agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true});
  const result=await scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',text:'Branch only'}]});
  assert.equal(result.fileKey,'BranchFileKey456');
  assert.equal(branch.node.characters,'Branch only');
  assert.equal(main.node.characters,'初始文字');
  assert.equal(main.requests.length,0);
  binding.fileKey='MainFileKey123';
  assert.equal(await agent.inspect(1,'1:2'),null);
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

test('an empty official Figma page exposes image placement only for current attachments',async()=>{
  const f=fixture();
  f.node.type='PAGE';
  f.mcp.prepareAssetUpload=()=>assert.fail('an unverified image may not reach Figma');
  const context=await f.agent.inspect(1,'1:2');
  assert.equal(context.targetKind,'page');
  assert.deepEqual(context.targetNodeIds,[]);
  assert.equal(context.pageId,'1:2');
  const options={projectId:1,context,allowWrite:true,canWrite:()=>true};
  const noImage=await f.agent.createScope(options);
  const pageTools=['figma_get_context','figma_read_layers','figma_get_design_system','figma_create_layout','figma_update_design_system'];
  assert.deepEqual(noImage.tools.map(tool=>tool.function.name),pageTools);
  const attached=[{id:'fixture-image',name:'Fixture.png',contentType:'image/png'}];
  const scope=await f.agent.createScope({...options,images:attached});
  assert.deepEqual(scope.tools.map(tool=>tool.function.name),[...pageTools,'figma_place_image']);
  assert.deepEqual((await scope.call('figma_get_context')).images,attached);
  await assert.rejects(scope.call('figma_place_image',{imageId:'another-image'}),/当前任务/);
  await assert.rejects(scope.forRole(true).call('figma_place_image',{imageId:attached[0].id}),/未授权/);
  await assert.rejects(f.agent.createScope({...options,context:{...context,targetKind:'selection',targetNodeIds:[context.pageId]}}),/无法验证/);
});

test('native page layout checks an explicit confirmation, the live target and the Figma receipt',async()=>{
  const f=fixture();
  f.node.type='PAGE';
  const context=await f.agent.inspect(1,'1:2');
  const originalUse=f.mcp.use;
  let writes=0;
  f.mcp.use=async request=>{
    if(!request.description.includes('原生图层'))return originalUse(request);
    await request.beforeCall();
    writes++;
    return {rootParentId:'1:2',nodes:[{id:'4:1',parentId:'1:2',type:'FRAME',name:'Native card'}]};
  };
  const approvals=[],resultLinks=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,
    canWrite:()=>true,confirmWrite:async details=>approvals.push(details),
    onWrite:details=>resultLinks.push(details.nodes.map(({id,name})=>({id,name})))});
  const args={destination:'page',nodes:[{type:'FRAME',name:'Native card',width:120,height:80}]};
  await assert.rejects(scope.forRole(true).call('figma_create_layout',args),/未授权/);
  assert.deepEqual((await scope.call('figma_create_layout',args)).data.nodes.map(node=>node.id),['4:1']);
  await scope.call('figma_create_layout',args);
  assert.equal(writes,1);
  assert.deepEqual(resultLinks,[[{id:'4:1',name:'Native card'}]]);
  assert.match(approvals[0].targets[0].changes.join(' '),/Native card/);
  f.select('1-3');
  await assert.rejects(scope.call('figma_create_layout',args),/链接已变化/);
});

function subtreeFixture(){
  const f=fixture();
  Object.assign(f.node,{type:'FRAME',parent:{id:'0:1',type:'PAGE'}});
  const originalUse=f.mcp.use;
  let writes=0;
  const receipt={rootId:'1:2',results:[
    {id:'1:3',type:'TEXT',name:'Title',applied:['fontSize']},
    {id:'1:4',type:'RECTANGLE',name:'Button',applied:['cornerRadius']},
  ]};
  f.mcp.use=async request=>{
    if(request.description.includes('图层树')){
      return {pageId:'0:1',root:{id:'1:2',type:'FRAME',name:'Frame',depth:0,parentId:null},layers:[
        {id:'1:3',type:'TEXT',name:'Title',depth:1,parentId:'1:2'},
        {id:'1:4',type:'RECTANGLE',name:'Button',depth:1,parentId:'1:2'},
      ],truncated:false};
    }
    if(!request.description.includes('批量修改'))return originalUse(request);
    await request.beforeCall();
    writes++;
    return receipt;
  };
  return {...f,receipt,get writeCount(){return writes;}};
}

test('the subtree tool grants a single batch only for descendants from this scope',async()=>{
  const f=subtreeFixture();
  const context=await f.agent.inspect(1,'1:2');
  const approvals=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,
    canWrite:()=>true,confirmWrite:async details=>{
      approvals.push(details);
      f.select('0-1');
    }});
  const args={updates:[{nodeId:'1:3',fontSize:24},{nodeId:'1:4',cornerRadius:12}]};
  await assert.rejects(scope.call('figma_edit_subtree',args),/先读取/);
  await scope.call('figma_read_layers');
  await assert.rejects(scope.forRole(true).call('figma_edit_subtree',args),/未授权/);
  await assert.rejects(scope.call('figma_edit_subtree',{updates:[{nodeId:'2:1',fontSize:24}]}),/先读取/);
  const receipt=await scope.call('figma_edit_subtree',args);
  assert.deepEqual(receipt.data.updates.map(update=>update.nodeId),['1:3','1:4']);
  assert.deepEqual(approvals.map(approval=>approval.targets.map(target=>target.name)),[['Title','Button']]);
  assert.equal(f.writeCount,1);
  f.select('1-4');
  await assert.rejects(scope.call('figma_edit_subtree',args),/链接已变化/);
});

test('a partly confirmed subtree refreshes the active page and blocks any further writes in the turn',async()=>{
  const f=subtreeFixture();
  f.receipt.results[1].applied=[];
  const context=await f.agent.inspect(1,'1:2');
  const feedback=[],approvals=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true,
    confirmWrite:async change=>{approvals.push(change);f.select('0-1');},onWrite:value=>feedback.push(value)});
  const args={updates:[{nodeId:'1:3',fontSize:24},{nodeId:'1:4',cornerRadius:12}]};
  await scope.call('figma_read_layers');
  const result=await scope.call('figma_edit_subtree',args);
  assert.equal(result.acknowledged,false);
  assert.equal(result.status,'partial');
  assert.deepEqual(result.data.updates.map(update=>update.nodeId),['1:3']);
  assert.deepEqual(result.data.unconfirmed,[{nodeId:'1:4',name:'Button',confirmedProperties:[],unconfirmedProperties:['圆角']}]);
  assert.match(result.message,/已确认全部指定改动的图层有 「Title」（1:3）/);
  assert.match(result.message,/「Button」（1:4） 待核对 圆角/);
  assert.deepEqual(feedback,[{projectId:1,fileKey:'FixtureFigmaKey',nodeId:'0:1',status:'partial',
    message:result.message,nodes:[{id:'1:3',name:'Title'}]}]);
  assert.deepEqual(await scope.call('figma_edit_subtree',args),result);
  assert.deepEqual((await scope.call('figma_read_layers')).layers.map(layer=>layer.id),['1:3','1:4']);
  await assert.rejects(scope.call('figma_edit_subtree',{updates:[args.updates[0]]}),/待确认/);
  assert.equal(f.writeCount,1);
  assert.equal(approvals.length,1);
});

test('the linked image can resize without re-uploading and keeps its aspect ratio for one dimension',async()=>{
  const f=fixture();
  const fills=[{type:'IMAGE',imageHash:'source-fixture-hash'}];
  Object.assign(f.node,{type:'RECTANGLE',width:400,height:240,x:24,y:48,fills,resize(){}});
  const context=await f.agent.inspect(1,'1:2');
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true});
  const first=await scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',width:320}]});
  assert.deepEqual([first.data.width,first.data.height],[320,192]);
  const second=await scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',width:640,height:360}]});
  assert.deepEqual([second.data.width,second.data.height],[640,360]);
  assert.deepEqual([f.node.x,f.node.y,f.node.fills],[24,48,fills]);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'1:2',width:0}]}),/宽高/);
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

  const base='http://127.0.0.1:'+server.address().port;
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSXYAAAAASUVORK5CYII=','base64');
  const upload=await fetch(base+'/__local/chat-images?projectId='+project.id,{
    method:'POST',headers:{'content-type':'image/png','x-astrix-file-name':'fixture.png'},body:bytes,
  });
  assert.equal(upload.status,201);
  const item=await upload.json();
  const image=await fetch(base+item.url);
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),bytes);
  const alternate=application.api.createProject({mode:'spark',projectName:'Alternate'});
  assert.equal((await fetch(base+item.url.replace('projectId='+project.id,'projectId='+alternate.id))).status,404);
});
