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
  let query='?node-id=1-2';
  let available=true;
  let receipt=true;
  let beforeDispatch=()=>{};
  const node={id:'1:2',name:'验收文字',type:'TEXT',characters:'初始文字',fontName:{family:'Inter',style:'Regular'}};
  const requests=[];
  const workspaceService={get:async()=>({projectId:1,fileKey:'FixtureFigmaKey',
    url:'https://www.figma.com/design/FixtureFigmaKey/Test'+query})};
  const mcp={use:async request=>{
    if(!available)throw Error('Figma MCP 尚未授权');
    if(request.beforeCall){
      await beforeDispatch();
      await request.beforeCall();
    }
    requests.push(request);
    const result=await runInNewContext('(async()=>{'+request.code+'})()',{
      figma:{currentPage:node.parent,getNodeByIdAsync:async id=>id===node.id?node:null,loadFontAsync:async()=>{},mixed:Symbol()},
      $fig:{get:()=>({set:properties=>{if(receipt)Object.assign(node,properties);}}),done:async()=>{}},
    });
    return JSON.parse(JSON.stringify(result));
  }};
  return {agent:createFigmaNativeAgent({workspaceService,mcp}),mcp,node,requests,
    select:value=>{query='?node-id='+value;},link:value=>{query=value;},setAvailable:value=>{available=value;},applyChanges:value=>{receipt=value;},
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

test('explicit revalidation skips the live Figma node cache',async()=>{
  const f=fixture();
  assert.equal((await f.agent.inspect(1,'1:2')).nodes[0].name,'验收文字');
  f.node.name='重新读取的名称';
  assert.equal((await f.agent.inspect(1,'1:2')).nodes[0].name,'验收文字');
  assert.equal((await f.agent.inspect(1,'1:2',undefined,{fresh:true})).nodes[0].name,'重新读取的名称');
  assert.equal((await f.agent.inspect(1,'1:2')).nodes[0].name,'重新读取的名称');
  assert.equal(f.requests.length,2);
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

test('an explicit page-only link requires a real page even when its numeric ID belongs to a layer',async()=>{
  const f=fixture();
  f.link('?page-id=1-2');
  assert.equal(await f.agent.inspect(1,'1:2'),null);
  f.node.type='PAGE';
  const live=await f.agent.inspect(1,'1:2');
  assert.equal(live.targetKind,'page');
  assert.equal(live.pageId,'1:2');
  assert.deepEqual(live.targetNodeIds,[]);
  const options={projectId:1,context:live,allowWrite:true,canWrite:()=>true};
  const nativeScope=await f.agent.createScope(options);
  assert.ok(nativeScope.tools.some(tool=>tool.function.name==='figma_create_layout'));
  await assert.rejects(nativeScope.call('figma_update_nodes',{updates:[{nodeId:'1:2',name:'wrong'}]}),/不一致/);

  const preview=await f.agent.inspect(1,'1:2',undefined,{previewOnly:true,resolveNode:async(binding,id,signal,options)=>{
    assert.equal(id,'1:2');
    assert.deepEqual(options,{allowPage:true});
    return {id,name:'REST page',type:'PAGE'};
  }});
  assert.equal(preview.pageName,'REST page');
  assert.equal(preview.readOnly,true);
  const readScope=await f.agent.createScope({...options,context:preview,readPreview:preview});
  assert.deepEqual(readScope.tools.map(tool=>tool.function.name),['figma_get_context']);
  f.link('?node-id=broken&page-id=1-2');
  assert.equal(await f.agent.inspect(1,'1:2'),null);
});

test('an exact instance descendant receives readable and editable scope without structural writes',async()=>{
  const f=fixture(),id='I7:8;9:10;11:12';
  f.node.id=id;
  f.node.parent={id:'0:1',type:'PAGE'};
  f.link('?node-id=I7-8%3B9-10%3B11-12&page-id=0-1');
  const context=await f.agent.inspect(1,id);
  assert.deepEqual(context.targetNodeIds,[id]);
  assert.equal(context.pageId,'0:1');
  const options={projectId:1,context,allowWrite:true,canWrite:()=>true};
  const scope=await f.agent.createScope(options);
  assert.equal((await scope.call('figma_read_layers')).root.id,id);
  await assert.rejects(f.agent.createScope({...options,context:{...context,pageId:'0:2'}}),/无法验证/);
  await assert.rejects(f.agent.createScope({...options,context:{...context,url:context.url.replace('page-id=0-1','page-id=0-2')}}),/无法验证/);
  await assert.rejects(scope.call('figma_manage_layer',{nodeId:id,action:'duplicate'}),/未授权/);
  await assert.rejects(scope.call('figma_create_layout',{destination:'selection',nodes:[{type:'TEXT',name:'test'}]}),/容器/);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:'7:8',text:'wrong'}]}),/不一致/);
  const result=await scope.call('figma_update_nodes',{updates:[{nodeId:id,text:'实例文字已更新'}]});
  assert.deepEqual(result.data,{nodeId:id,changes:{text:'实例文字已更新'}});
  assert.equal(f.node.characters,'实例文字已更新');
  f.node.parent={id:'0:2',type:'PAGE'};
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:id,text:'moved node'}]}),/离开原 Figma 页面/);
  f.node.parent={id:'0:1',type:'PAGE'};
  f.link('?node-id=I7-8%3B9-10%3B11-12&page-id=0-2');
  assert.equal(await f.agent.inspect(1,id),null);
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:id,text:'wrong page'}]}),/链接已变化/);
  assert.equal(f.node.characters,'实例文字已更新');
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
  const pageTools=['figma_get_context','figma_read_layers','figma_get_design_system','figma_update_nodes','figma_create_layout','figma_update_design_system'];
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
  const approvals=[],resultLinks=[],authorship=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,
    canWrite:()=>true,confirmWrite:async details=>approvals.push(details),
    onWrite:(details,record)=>{
      resultLinks.push(details.nodes.map(({id,name})=>({id,name})));
      authorship.push(record);
    }});
  const args={destination:'page',nodes:[{type:'FRAME',name:'Native card',width:120,height:80}]};
  await assert.rejects(scope.forRole(true).call('figma_create_layout',args),/未授权/);
  assert.deepEqual((await scope.call('figma_create_layout',args)).data.nodes.map(node=>node.id),['4:1']);
  await scope.call('figma_create_layout',args);
  assert.equal(writes,1);
  assert.deepEqual(resultLinks,[[{id:'4:1',name:'Native card'}]]);
  assert.deepEqual(authorship,[{operation:'create',nodeIds:['4:1']}]);
  assert.match(approvals[0].targets[0].changes.join(' '),/Native card/);
  f.select('1-3');
  await assert.rejects(scope.call('figma_create_layout',args),/链接已变化/);
});

function sameTurnLayoutFixture(){
  const fileKey='FixtureFigmaKey';
  const fileUrl='https://www.figma.com/design/'+fileKey+'/Fixture';
  const page={id:'0:1',type:'PAGE',name:'Original page',children:[]};
  const document={id:'0:0',type:'DOCUMENT',children:[page]};
  page.parent=document;
  const neighbor={id:'1:1',type:'TEXT',name:'Existing text',characters:'Existing',parent:page};
  page.children.push(neighbor);
  const nodes=new Map([[page.id,page],[neighbor.id,neighbor]]);
  let nextNode=2;
  const attach=(parent,node)=>{
    if(node.parent)node.parent.children=node.parent.children.filter(child=>child!==node);
    parent.children.push(node);
    node.parent=parent;
  };
  const build=(type,options,children=[])=>{
    const node={id:'1:'+nextNode++,type,children:[],...options,fontName:{family:'Inter',style:'Regular'}};
    nodes.set(node.id,node);
    if(type==='PAGE')attach(document,node);
    for(const child of children)attach(node,child.node);
    return {node,set:change=>Object.assign(node,change)};
  };
  const figma={currentPage:page,getNodeByIdAsync:async id=>nodes.get(id),loadFontAsync:async()=>{},mixed:Symbol(),
    async setCurrentPageAsync(next){this.currentPage=next;}};
  const $fig={page:(options,children)=>build('PAGE',options,children),frame:(options,children)=>build('FRAME',options,children),
    text:options=>build('TEXT',options),done:async()=>{},get:id=>({
      append:child=>attach(nodes.get(id),child.node),set:change=>Object.assign(nodes.get(id),change),
    })};
  const binding={projectId:1,fileKey,url:fileUrl+'?page-id=0-1'};
  const requests=[];
  const mcp={async use(request){
    assert.equal(request.fileKey,fileKey);
    await request.beforeCall?.();
    requests.push(request);
    const result=await runInNewContext('(async()=>{'+request.code+'})()',{figma,$fig});
    return JSON.parse(JSON.stringify(result));
  }};
  const agent=createFigmaNativeAgent({workspaceService:{get:async()=>binding},mcp});
  return {mcp,agent,binding,fileUrl,page,nodes,neighbor,requests,attach};
}

const cardLayout={destination:'page',nodes:[
  {type:'FRAME',name:'Card'},{type:'TEXT',name:'Title',parentIndex:0,text:'Draft title'},
]};
const editText=(nodeId,text)=>({updates:[{nodeId,text}]});

test('a native turn can read and edit only its confirmed new layers on the original page',async()=>{
  const f=sameTurnLayoutFixture(),approvals=[],writes=[];
  const context=await f.agent.inspect(1,f.page.id);
  let changeSelectionOnApproval=false;
  const options={projectId:1,context,allowWrite:true,canWrite:()=>true,
    confirmWrite:async details=>{
      approvals.push(details);
      if(changeSelectionOnApproval)f.binding.url=f.fileUrl+'?node-id=1-1&page-id=0-1';
    },
    onWrite:(details,authorship)=>writes.push({details,authorship}),
  };
  const scope=await f.agent.createScope(options);
  await assert.rejects(scope.call('figma_update_nodes',editText('1:3','Before create')),/不一致/);
  const args={...cardLayout,nodes:[...cardLayout.nodes,
    {type:'PAGE',name:'Other page'},{type:'TEXT',name:'Other title',parentIndex:2,text:'On another page'},
  ]};
  const created=await scope.call('figma_create_layout',args);
  const [frame,title,newPage,otherTitle]=created.data.nodes;
  const read=await scope.call('figma_read_layers',{nodeId:title.id,depth:0});
  assert.deepEqual([read.pageId,read.root.id,read.root.characters],[f.page.id,title.id,'Draft title']);
  const dispatched=f.requests.length;
  for(const id of [f.neighbor.id,newPage.id,otherTitle.id]){
    await assert.rejects(scope.call('figma_read_layers',{nodeId:id}),/本轮确认/);
    await assert.rejects(scope.call('figma_update_nodes',editText(id,'Outside')),/不一致/);
  }
  await assert.rejects(scope.forRole(true).call('figma_update_nodes',editText(title.id,'Read-only role')),/未授权/);
  assert.equal(f.requests.length,dispatched);
  assert.equal(approvals.length,1);

  const update=await scope.call('figma_update_nodes',editText(title.id,'Revised title'));
  assert.equal(update.acknowledged,true);
  assert.equal(f.nodes.get(title.id).characters,'Revised title');
  assert.equal(f.neighbor.characters,'Existing');
  assert.equal(approvals[1].targets[0].name,'Title');
  assert.deepEqual(writes.at(-1),{
    details:{projectId:1,fileKey:f.binding.fileKey,nodeId:f.page.id,nodes:[{id:title.id,name:'Title'}]},
    authorship:{operation:'edit',nodeIds:[title.id]},
  });

  const nextTurn=await f.agent.createScope(options);
  await assert.rejects(nextTurn.call('figma_update_nodes',editText(title.id,'Next turn')),/不一致/);
  const use=f.mcp.use;
  f.mcp.use=async request=>{
    await request.beforeCall();
    return {rootParentId:f.page.id,nodes:[{id:f.page.id,parentId:f.page.id,type:'FRAME',name:'Invalid receipt'}]};
  };
  await assert.rejects(scope.call('figma_create_layout',{destination:'page',nodes:[{type:'FRAME',name:'Invalid receipt'}]}),/未确认/);
  f.mcp.use=use;
  await assert.rejects(scope.call('figma_update_nodes',{updates:[{nodeId:f.page.id,name:'Invalid receipt'}]}),/不一致/);
  f.attach(f.page,f.nodes.get(title.id));
  await assert.rejects(scope.call('figma_update_nodes',editText(title.id,'Moved')),/离开创建时/);
  await assert.rejects(scope.call('figma_read_layers',{nodeId:title.id}),/有效读取结果/);
  f.attach(f.nodes.get(frame.id),f.nodes.get(title.id));
  changeSelectionOnApproval=true;
  const beforeSwitch=f.requests.length;
  await assert.rejects(scope.call('figma_update_nodes',editText(title.id,'Switched selection')),/链接已变化/);
  assert.equal(f.requests.length,beforeSwitch);
  assert.equal(f.nodes.get(title.id).characters,'Revised title');
});

test('right-side chat creates, checks and edits its new native Figma layer without Bridge',async t=>{
  const f=sameTurnLayoutFixture();
  const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-native-follow-up-'));
  const dataDir=path.join(temporary,'data');
  const application=createWorkbenchApplication({surface:'desktop',dataDir,
    workspaceRoot:path.join(temporary,'projects'),figmaCodexMcp:f.mcp});
  const tool=(name,args)=>({content:null,tool_calls:[{
    id:name,type:'function',function:{name,arguments:JSON.stringify(args)},
  }]});
  const results=[];
  const model=http.createServer(async(req,res)=>{
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const {messages}=JSON.parse(raw);
    let message;
    if(messages[0].content.includes('需求预检器'))message={content:'{"ready":true,"questions":[]}'};
    else{
      const output=messages.filter(item=>item.role==='tool').map(item=>JSON.parse(item.content));
      const titleId=output[0]?.data?.nodes?.find(node=>node.type==='TEXT')?.id;
      if(output.length)results.push(output.at(-1));
      if(!output.length)message=tool('figma_create_layout',cardLayout);
      else if(output.length===1)message=tool('figma_read_layers',{nodeId:titleId,depth:0});
      else if(output.length===2)message=tool('figma_update_nodes',{updates:[
        {nodeId:titleId,name:'Final title',text:'Final text'},
      ]});
      else message={content:'已核对新卡片的标题。'};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',...message}}]}));
  });
  const server=http.createServer(application.handle);
  await Promise.all([model,server].map(service=>new Promise(resolve=>service.listen(0,'127.0.0.1',resolve))));
  t.after(async()=>{
    await application.close();
    await Promise.all([model,server].map(service=>new Promise(resolve=>{
      service.closeAllConnections();
      service.close(resolve);
    })));
    await fs.rm(temporary,{recursive:true,force:true});
  });
  application.model.set({mode:'compatible',model:'fixture',baseUrl:`http://127.0.0.1:${model.address().port}/v1`,
    allowFigmaWriteTools:true});
  const project=application.api.createProject({projectName:'Native follow-up'},{figmaDraft:{
    url:f.binding.url,fileKey:f.binding.fileKey,
  }});
  const sessionId='native-follow-up';
  application.api.createSession({sessionId,projectId:project.id});
  const base=`http://127.0.0.1:${server.address().port}`;
  const native=await fetch(base+`/__local/figma/native-agent?projectId=${project.id}&nodeId=0:1`).then(response=>response.json());
  assert.equal(native.context.targetKind,'page');
  const response=await fetch(base+'/agent/chat',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({sessionId,projectId:project.id,requestId:'native-create-and-edit',figmaContext:native.context,
      message:'在 Figma 新建卡片，再把刚创建的标题改成 Final text 并核对'})});
  assert.equal(response.status,200);
  const events=(await response.text()).split('\n\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
  assert.ok(events.some(event=>event.type==='RUN_FINISHED'));
  assert.equal(results.length,3);
  const titleId=results[0].data.nodes.find(node=>node.type==='TEXT').id;
  assert.equal(results[1].root.id,titleId);
  assert.equal(results[1].root.characters,'Draft title');
  assert.equal(results[2].acknowledged,true);
  assert.equal(results[2].data.nodeId,titleId);
  assert.equal(f.nodes.get(titleId).characters,'Final text');
  const writeEvents=events.filter(event=>event.name==='local-figma-result');
  assert.deepEqual(writeEvents.at(-1).value.nodes,[{id:titleId,name:'Final title'}]);
  const stored=JSON.parse(await fs.readFile(path.join(dataDir,'conversation-tasks',sessionId+'.json'),'utf8'));
  assert.ok(stored.task.confirmedFigma.nodes.some(node=>node.id===titleId&&node.name==='Final title'));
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
  f.receipt.results[0].changed=['fontSize'];
  f.receipt.results[1].applied=[];
  f.receipt.results[1].changed=['cornerRadius'];
  const context=await f.agent.inspect(1,'1:2');
  const feedback=[],approvals=[],authorship=[];
  const scope=await f.agent.createScope({projectId:1,context,allowWrite:true,canWrite:()=>true,
    confirmWrite:async change=>{approvals.push(change);f.select('0-1');},
    onWrite:(value,record)=>{feedback.push(value);authorship.push(record);}});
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
  assert.deepEqual(authorship,[{operation:'edit',nodeIds:['1:3']}]);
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

test('authorship accepts only changed, verified chat writes and keeps their project and file isolated',async t=>{
  const f=fixture();
  const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-figma-authorship-'));
  let nextText=f.node.characters;
  const writes=[];
  const model=http.createServer(async(req,res)=>{
    let input='';
    for await(const bytes of req)input+=bytes;
    const {messages}=JSON.parse(input);
    let message;
    if(messages[0].content.includes('需求预检器'))message={content:JSON.stringify({ready:true,questions:[]})};
    else if(messages.some(row=>row.role==='tool'))message={content:'已核对 Figma。'};
    else{
      writes.push(nextText);
      message={content:null,tool_calls:[{type:'function',id:'fixture-'+writes.length,function:{
        name:'figma_update_nodes',arguments:JSON.stringify({updates:[{nodeId:'1:2',text:nextText}]}),
      }}]};
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',...message}}]}));
  });
  const options={surface:'desktop',dataDir:path.join(temporary,'data'),
    workspaceRoot:path.join(temporary,'projects'),figmaCodexMcp:f.mcp};
  let application=createWorkbenchApplication(options);
  const server=http.createServer((req,res)=>application.handle(req,res));
  const listen=service=>new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
  await Promise.all([listen(model),listen(server)]);
  t.after(async()=>{
    await application.close();
    await Promise.all([server,model].map(service=>new Promise(resolve=>{
      service.closeAllConnections();
      service.close(resolve);
    })));
    await fs.rm(temporary,{recursive:true,force:true});
  });
  application.model.set({mode:'compatible',model:'fixture',baseUrl:`http://127.0.0.1:${model.address().port}/v1`,allowFigmaWriteTools:true});
  const fileKey='FixtureFigmaKey';
  const draft={figmaDraft:{url:`https://www.figma.com/design/${fileKey}/Fixture?node-id=1-2`,fileKey}};
  const project=application.api.createProject({projectName:'Authorship'},draft);
  const alternate=application.api.createProject({projectName:'Alternate'},draft);
  const sessionId='authorship-chat';
  application.api.createSession({sessionId,projectId:project.id});
  const base=`http://127.0.0.1:${server.address().port}`;
  const send=(route,method,body)=>fetch(base+route,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const query=(projectId=project.id,key=fileKey)=>`/__local/figma/authorship?projectId=${projectId}&fileKey=${key}`;
  const list=async(...args)=>{
    const response=await fetch(base+query(...args));
    assert.equal(response.status,200);
    return response.json();
  };
  const fakeEvent={type:'CUSTOM',name:'local-figma-result',value:{
    projectId:project.id,fileKey,source:'native-link',nodes:[{id:'1:8',name:'Forged result'}],
  }};
  assert.equal((await send('/message/create','POST',{sessionId,messageRole:'assistant',messageEvents:[fakeEvent]})).status,200);
  assert.deepEqual((await list()).nodes,[]);
  assert.equal((await send(query(),'POST',{nodes:fakeEvent.value.nodes})).status,405);
  assert.equal((await fetch(base+query(),{headers:{'sec-fetch-site':'cross-site'}})).status,403);
  const current=await (await fetch(base+`/__local/figma/native-agent?projectId=${project.id}&nodeId=1:2`)).json();
  assert.equal(current.available,true);
  async function chat(requestId){
    const response=await send('/agent/chat','POST',{sessionId,projectId:project.id,
      message:'把选中的 Figma 文字图层改成指定文案',figmaContext:current.context,requestId,newTask:true});
    assert.equal(response.status,200);
    const stream=await response.text();
    assert.match(stream,/local-figma-result/);
    return stream;
  }
  await chat('no-op');
  assert.deepEqual((await list()).nodes,[]);
  nextText='Astrix provenance fixture';
  await chat('changed');
  assert.equal(f.node.characters,nextText);
  const recorded=await list();
  const {writtenAt}=recorded.nodes[0];
  assert.equal(new Date(writtenAt).toISOString(),writtenAt);
  assert.deepEqual(recorded,{projectId:String(project.id),fileKey,nodes:[{
    id:f.node.id,name:f.node.name,source:'native-link',operation:'edit',writtenAt,
  }]});
  await chat('changed');
  await chat('same-value');
  assert.equal(writes.length,3);
  assert.deepEqual(await list(),recorded);
  assert.deepEqual((await list(alternate.id)).nodes,[]);
  assert.equal((await fetch(base+query(project.id,'OtherFixture'))).status,409);
  assert.equal((await fetch(base+query()+'&fileKey=OtherFixture')).status,400);

  await application.close();
  application=createWorkbenchApplication(options);
  assert.deepEqual(await list(),recorded);
  const rebind=path=>send(`/__local/figma/workspace?projectId=${project.id}`,'PUT',{url:`https://www.figma.com/design/${path}`});
  assert.equal((await rebind(fileKey+'/branch/OtherFixture')).status,200);
  assert.equal((await fetch(base+query())).status,409);
  assert.deepEqual((await list(project.id,'OtherFixture')).nodes,[]);
  assert.equal((await rebind(fileKey)).status,200);
  assert.deepEqual(await list(),recorded);
});
