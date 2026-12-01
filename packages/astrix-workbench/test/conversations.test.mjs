import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createChatService} from '../../../网页端/workbench/server/chat.mjs';
import {createM0Api} from '../../../网页端/workbench/server/m0-api.mjs';
import {beginConversationTurn,createConversationStore,conversationSnapshot,knownMissingQuestions,resolvedTaskPrompt} from '../../../网页端/workbench/server/conversations.mjs';
import {createFigmaWorkspace} from '../../../网页端/workbench/server/figma-workspace.mjs';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

async function fixture(t,handler,{mode='compatible',figmaIntegration}={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-conversation-'));
  const workspace=path.join(directory,'workspace'),dataDir=path.join(directory,'state');await fs.mkdir(workspace);
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const requests=[];
  const modelServer=http.createServer(async(req,res)=>{
    let input='';for await(const chunk of req)input+=chunk;
    const body=JSON.parse(input);requests.push(body);
    try{const message=await handler(body);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{role:'assistant',...message}}]}));}
    catch(error){res.writeHead(500);res.end(error.message);}
  });
  await new Promise(resolve=>modelServer.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{modelServer.closeAllConnections();modelServer.close(resolve);}));
  const config={mode,provider:'openai',model:'mock-only',baseUrl:`http://127.0.0.1:${modelServer.address().port}/v1`,allowWriteTools:true,
    allowFigmaWriteTools:Boolean(figmaIntegration)};
  let chat,api;
  function restart(){
    chat?.close();
    chat=createChatService({getModelConfig:()=>config,getWorkspace:()=>workspace,dataDir,getFigmaIntegration:()=>figmaIntegration});
    api=createM0Api({dataDir,workspaceRoot:workspace});
  }
  restart();const project=api.createProject({projectName:'test',projectPath:workspace});
  const server=http.createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://localhost');let raw='';for await(const chunk of req)raw+=chunk;
      const body=raw?JSON.parse(raw):{};
      if(await chat.handleConversationRoute(req,res,url,body,api))return;
      await chat.handle({req,res,url,body,api});
    }catch(error){res.writeHead(error.status||400,{'content-type':'application/json'});res.end(JSON.stringify({error:error.message}));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{chat.close();return new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});});
  const base=`http://127.0.0.1:${server.address().port}`;
  async function post(body){const response=await fetch(base+'/__local/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:'session-a',projectId:project.id,...body})});const raw=await response.text();return {status:response.status,raw,events:raw.split('\n\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)))};}
  async function get(session='session-a',projectId=project.id,requestId){
    const query=new URLSearchParams({projectId,...(requestId!==undefined&&{requestId})});
    const response=await fetch(base+'/__local/conversations/'+session+'?'+query);
    return {status:response.status,data:await response.json()};
  }
  return {post,get,requests,restart,directory,workspace,base,project,config,get api(){return api;}};
}
const assess=body=>body.messages[0].content.includes('需求预检器');
const ready=()=>({content:JSON.stringify({ready:true,questions:[]})});
const question=()=>({content:JSON.stringify({ready:false,questions:[{id:'date',prompt:'活动日期保留还是更新？',required:true}]})});
const write=()=>({content:null,tool_calls:[{id:'write-once',type:'function',function:{name:'write_file',arguments:JSON.stringify({path:'result.txt',content:'mock-task-proof'})}}]});

test('a verified partial Figma receipt appears in chat and history even if the model omits it',async t=>{
  const report='Figma 批量写入只确认了部分修改。\n\n标题（1:3）已确认。按钮（1:4）待核对。';
  const receipt={fileKey:'Fixture',nodeId:'1:2',status:'partial',message:report};
  const partial={...receipt,acknowledged:false};
  let writes=0;
  const nativeAgent={async createScope({projectId,onWrite}){
    return {
      prompt:'Use test Figma scope.',tools:[{type:'function',function:{name:'figma_edit_subtree',parameters:{type:'object',properties:{}}}}],
      async call(){
        writes++;
        onWrite({...receipt,projectId,fileKey:'otherFile',nodes:[{id:'4:9',name:'跨稿件'}]});
        onWrite({...receipt,projectId,status:'unconfirmed',nodes:[{id:'1:4',name:'待核对按钮'}]});
        onWrite({...receipt,projectId,nodes:[{id:'1:3',name:'标题'},{id:'https://example.invalid',name:'损坏的 ID'}]});
        return partial;
      },
    };
  }};
  const f=await fixture(t,body=>{
    if(assess(body))return ready();
    const result=body.messages.find(item=>item.role==='tool');
    if(result){
      assert.deepEqual(JSON.parse(result.content),partial);
      if(body.messages.some(item=>item.role==='user'&&item.content==='修改当前容器的第二批图层'))throw Error('model response failed');
      return {content:'已核对 Figma。'};
    }
    return {content:null,tool_calls:[{id:'subtree-fixture',type:'function',function:{name:'figma_edit_subtree',arguments:'{}'}}]};
  },{figmaIntegration:{nativeAgent}});
  const figmaContext={source:'native-link',projectId:f.project.id,fileKey:receipt.fileKey,targetKind:'selection',targetNodeIds:[receipt.nodeId]};
  const body={figmaContext,message:'修改当前容器的图层',requestId:'subset-fixture'};
  const answer=await f.post(body);
  const content=answer.events.filter(event=>event.type==='TEXT_MESSAGE_CONTENT').map(event=>event.delta).join('');
  assert.equal(content,'已核对 Figma。\n\n'+report);
  assert.deepEqual(answer.events.find(event=>event.name==='local-figma-written').value,{
    projectId:f.project.id,fileKey:receipt.fileKey,nodeId:receipt.nodeId,
  });
  const expectedLayers=[{
    type:'CUSTOM',name:'local-figma-result',value:{
      projectId:f.project.id,fileKey:receipt.fileKey,source:'native-link',nodes:[{id:'1:3',name:'标题'}],
    },
  }];
  assert.deepEqual(answer.events.filter(event=>event.name==='local-figma-result'),expectedLayers);
  assert.equal((await f.get()).data.messages.at(-1).content,content);
  await f.post(body);
  assert.equal(writes,1);

  const failed=await f.post({...body,message:'修改当前容器的第二批图层',requestId:'model-error-fixture'});
  assert.ok(failed.events.find(event=>event.type==='RUN_ERROR').message.includes(report));
  assert.ok((await f.get()).data.error.includes(report));
  f.restart();
  const assistant=f.api.state.messages['session-a'].filter(message=>message.messageRole==='assistant');
  assert.equal(assistant.length,2);
  for(const message of assistant)
    assert.deepEqual(message.messageEvents.filter(event=>event.name==='local-figma-result'),expectedLayers);
  assert.equal(writes,2);
});

test('clarification survives restart and resumes original task before one actual mock write',async t=>{
  let writes=0;
  const f=await fixture(t,body=>{
    if(assess(body)){
      assert.equal(body.tools,undefined);
      const input=JSON.parse(body.messages.at(-1).content);
      assert.equal(input.originalRequest,'整理秋季活动方案并保存 result.txt');
      if(!input.answers.length)return question();
      assert.equal(input.answers[0].answers.date,'日期不变');return ready();
    }
    assert.match(body.messages.at(-1).role==='tool'?body.messages.at(-2).tool_calls[0].function.name:body.messages.at(-1).content,/write_file|秋季活动/);
    if(!body.messages.some(message=>message.role==='tool')){writes++;return write();}
    return {content:'已按原任务保存模拟结果。'};
  });
  const first=await f.post({message:'整理秋季活动方案并保存 result.txt',requestId:'original'});
  const pending=first.events.find(event=>event.name==='local-clarification').value;
  assert.equal(writes,0);assert.equal(first.events.some(event=>event.name==='local-tool'),false);
  await assert.rejects(fs.stat(path.join(f.workspace,'result.txt')),{code:'ENOENT'});
  f.restart();const restored=await f.get();assert.equal(restored.data.pending.id,pending.id);assert.equal(restored.data.status,'awaiting_user');assert.equal(restored.data.messages.length,2);
  const body={message:'日期不变',requestId:'answer',clarificationAnswer:{id:pending.id,answers:{date:'日期不变'}}};
  const second=await f.post(body);assert.equal(second.status,200);assert.equal(writes,1);assert.equal(await fs.readFile(path.join(f.workspace,'result.txt'),'utf8'),'mock-task-proof');
  assert.equal((await f.get()).data.taskId,pending.taskId);assert.equal((await f.get()).data.status,'completed');
  const count=f.requests.length;await f.post(body);assert.equal(f.requests.length,count);assert.equal(writes,1);assert.equal((await f.get()).data.messages.length,4);
});

test('wrong/partial answers, project mismatch and concurrent requests cannot execute',async t=>{
  let release;const gate=new Promise(resolve=>release=resolve);let block=false;
  const f=await fixture(t,async body=>{if(block)await gate;return question();});
  const initial=await f.post({message:'规划活动'});const pending=initial.events.find(event=>event.name==='local-clarification').value;
  const count=f.requests.length;
  assert.equal((await f.post({message:'回答',clarificationAnswer:{id:'wrong',answers:{date:'明天'}}})).status,409);
  assert.equal((await f.post({message:'回答',clarificationAnswer:{id:pending.id,answers:{}}})).status,400);
  assert.equal(f.requests.length,count);assert.equal((await f.get('session-a',999)).status,409);
  block=true;const first=f.post({message:'日期不变'});
  while(f.requests.length===count)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal((await f.post({message:'日期不变'})).status,400);
  release();await first;
});

test('plain replies remain on the original task across more than one clarification',async t=>{
  const f=await fixture(t,body=>{
    if(!assess(body))return {content:'模拟完成'};
    const input=JSON.parse(body.messages.at(-1).content);
    if(!input.answers.length)return question();
    if(input.answers.length===1)return {content:JSON.stringify({ready:false,questions:[{id:'title',prompt:'新的活动名称是什么？'}]})};
    assert.equal(input.answers[0].message,'日期不变');assert.equal(input.answers[1].message,'秋日盛典');return ready();
  });
  const first=await f.post({message:'整理活动文案'});const original=first.events.find(event=>event.name==='local-clarification').value;
  await f.post({message:'日期不变'});const middle=(await f.get()).data;assert.equal(middle.taskId,original.taskId);assert.notEqual(middle.pending.id,original.id);
  await f.post({message:'秋日盛典'});assert.equal((await f.get()).data.status,'completed');assert.equal((await f.get()).data.originalRequest,'整理活动文案');
});

test('demo mode asks deterministic missing input and saves ready state without any model request',async t=>{
  const f=await fixture(t,()=>{throw Error('must not call model');},{mode:'demo'});
  await f.post({message:'给我做一张战报'});assert.equal((await f.get()).data.status,'awaiting_user');
  await f.post({message:'3027'});assert.equal((await f.get()).data.status,'ready');assert.equal(f.requests.length,0);
  const response=await fetch(f.base+'/__local/conversations/session-a/cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({projectId:f.project.id})});assert.equal((await response.json()).status,'cancelled');
});

test('invalid assessment is fail-closed, and a new task replaces pending context explicitly',async t=>{
  const f=await fixture(t,()=>({content:'已准备好，开始执行吧'}));
  const response=await f.post({message:'写入文件'});assert.equal(response.events.some(event=>event.type==='RUN_ERROR'),true);assert.equal(response.events.some(event=>event.name==='local-tool'),false);
  const second=await f.post({message:'讨论新的方向',newTask:true});assert.equal((await f.get()).data.originalRequest,'讨论新的方向');assert.equal(second.events.some(event=>event.type==='RUN_ERROR'),true);
});

test('captured file/selection is not replaced by an answer from a different target',()=>{
  const context={fileKey:'file-a',sessionId:'bridge-a',selectionRevision:1,targetNodeIds:['1:2']};
  const first=beginConversationTurn(null,{sessionId:'a',projectId:1,workspace:'/workspace',prompt:'修改选中图层',body:{figmaContext:context}}).record;
  first.status='awaiting_user';first.pending={id:'pending',questions:[{id:'color',prompt:'什么颜色？',required:true}]};
  assert.throws(()=>beginConversationTurn(first,{sessionId:'a',projectId:1,workspace:'/workspace',prompt:'红色',body:{figmaContext:{...context,fileKey:'file-b'}}}),/选区已变化/);
  assert.equal(first.task.context.figmaContext.fileKey,'file-a');
});

test('an explicit clarification can refresh only the newer revision of the same Bridge target',()=>{
  const context={projectId:1,fileKey:'file-a',sessionId:'bridge-a',pageId:'0:1',targetKind:'selection',
    targetNodeIds:['1:2','1:3'],selectionRevision:4,writeMode:'ask_each_time',
    references:[{id:'1:2',name:'Original reference'}]};
  const options={sessionId:'a',projectId:1,workspace:'/workspace'};
  const first=beginConversationTurn(null,{...options,prompt:'修改选中图层',body:{figmaContext:context}}).record;
  first.status='awaiting_user';
  first.pending={id:'pending',questions:[{id:'color',prompt:'什么颜色？',required:true}]};
  const restored={...context,targetNodeIds:['1:3','1:2'],selectionRevision:6,writeMode:'allow_all',
    references:[{id:'1:2',name:'Changed reference'}]};
  const answer={id:'pending',answers:{color:'红色'}};
  const reply=(figmaContext,clarificationAnswer=answer)=>beginConversationTurn(structuredClone(first),{
    ...options,prompt:'红色',body:{figmaContext,clarificationAnswer},
  });
  const changes=[
    {projectId:2},{fileKey:'file-b'},{sessionId:'bridge-b'},{pageId:'0:2'},{pageId:undefined},
    {targetNodeIds:['1:2']},{targetNodeIds:['1:2','1:4']},{source:'native-link'},
    {selectionRevision:3},{selectionRevision:Number.MAX_SAFE_INTEGER+1},
  ];
  for(const change of changes)assert.throws(()=>reply({...restored,...change}),/选区已变化/);
  const interrupted={...structuredClone(first),status:'interrupted',pending:undefined};
  assert.throws(()=>beginConversationTurn(interrupted,{
    ...options,prompt:'继续',body:{figmaContext:restored},
  }),/选区已变化/);

  const turn=reply(restored);
  assert.equal(turn.refreshedFigmaTarget,true);
  assert.equal(turn.record.task.id,first.task.id);
  assert.deepEqual(turn.record.task.context.figmaContext,{...context,selectionRevision:6});
  assert.equal(turn.record.task.answers.at(-1).answers.color,'红色');

  const plainReply=beginConversationTurn(structuredClone(first),{
    ...options,prompt:'红色',body:{figmaContext:restored},
  });
  assert.equal(plainReply.refreshedFigmaTarget,true);
  assert.equal(plainReply.record.task.id,first.task.id);
  assert.equal(plainReply.record.task.answers.at(-1).answers.color,'红色');
});

test('restoring the original Figma layers resumes a clarification only after checking the live Bridge revision',async t=>{
  const plugin=createPluginHarness();
  const bridge={
    async getContext(binding){
      const live=plugin.snapshot();
      assert.equal(binding.fileKey,live.fileKey);
      assert.equal(binding.sessionId,live.sessionId);
      return {...binding,...live,selectionRevision:live.revision,selection:live};
    },
    execute(){assert.fail('clarification should not execute any Figma write in this test');},
  };
  const scope={bridge};
  const f=await fixture(t,body=>{
    if(assess(body)){
      const input=JSON.parse(body.messages.at(-1).content);
      assert.equal(input.originalRequest,'修改选中的 Figma 图层颜色');
      return input.answers.length?ready():question();
    }
    return {content:'已恢复原任务。'};
  },{figmaIntegration:scope});
  scope.workspaceService=createFigmaWorkspace({
    api:f.api,bridge,canvas:{target:async projectId=>({projectId})},
  });
  const target=()=>{
    const live=plugin.snapshot();
    return {projectId:f.project.id,fileKey:live.fileKey,sessionId:live.sessionId,pageId:live.pageId,
      targetKind:'selection',targetNodeIds:live.nodes.map(node=>node.id),selectionRevision:live.revision,writeMode:'deny'};
  };
  const original=target();
  await scope.workspaceService.set(f.project.id,{url:'https://www.figma.com/design/'+original.fileKey+'/Fixture'});
  const first=await f.post({message:'修改选中的 Figma 图层颜色',figmaContext:original,requestId:'original-figma-selection'});
  const pending=first.events.find(event=>event.name==='local-clarification').value;
  const recordFile=path.join(f.directory,'state','conversation-tasks','session-a.json');
  const saved=await fs.readFile(recordFile,'utf8'),requestCount=f.requests.length;

  plugin.page.selection=[plugin.frame];const different=target();
  plugin.page.selection=[plugin.text];const restored=target();
  assert.deepEqual(original.targetNodeIds,restored.targetNodeIds);
  assert.ok(original.selectionRevision<different.selectionRevision&&different.selectionRevision<restored.selectionRevision);
  const answer={message:'原有内容保留。',requestId:'resume-figma-selection',
    clarificationAnswer:{id:pending.id,answers:{date:'原有内容保留。'}}};
  const forged=await f.post({...answer,figmaContext:{...restored,selectionRevision:restored.selectionRevision+1}});
  assert.equal(forged.status,409);
  assert.match(forged.raw,/Figma 选区已变化/);
  assert.equal(await fs.readFile(recordFile,'utf8'),saved);
  assert.equal(f.requests.length,requestCount);

  const done=await f.post({...answer,figmaContext:restored});
  assert.equal(done.status,200);
  assert.ok(done.events.some(event=>event.type==='RUN_FINISHED'));
  const state=JSON.parse(await fs.readFile(recordFile,'utf8'));
  assert.equal(state.task.id,pending.taskId);
  assert.equal(state.status,'completed');
  assert.equal(state.task.context.figmaContext.selectionRevision,restored.selectionRevision);
  assert.deepEqual(state.task.context.figmaContext.targetNodeIds,original.targetNodeIds);
  assert.equal(state.task.context.figmaContext.writeMode,'deny');
});

test('continuing a Figma task after clarification keeps the stricter write mode',()=>{
  const figmaContext={fileKey:'file-a',sessionId:'bridge-a',selectionRevision:1,targetNodeIds:['1:2'],writeMode:'allow_all'};
  const options={sessionId:'a',projectId:1,workspace:'/workspace',prompt:'修改选中图层'};
  const first=beginConversationTurn(null,{...options,body:{figmaContext}}).record;
  first.status='awaiting_user';
  first.pending={id:'color',questions:[{id:'color',prompt:'什么颜色？',required:true}]};
  const continued=beginConversationTurn(first,{...options,prompt:'红色',body:{figmaWriteMode:'deny'}}).record;
  assert.equal(continued.task.context.figmaContext.writeMode,'deny');
  assert.deepEqual(continued.task.context.figmaContext.targetNodeIds,['1:2']);
  assert.throws(()=>beginConversationTurn(null,{...options,body:{figmaContext,figmaWriteMode:'unexpected'}}),/未知的 Figma 写入模式/);
});

test('an empty Figma page can receive new design, while an existing-layer edit asks for a selection',()=>{
  const page={fileKey:'file-a',sessionId:'bridge-a',pageId:'0:1',targetKind:'page',selectionRevision:1,targetNodeIds:[]};
  const scope={sessionId:'a',projectId:1,workspace:'/workspace'};
  const create=beginConversationTurn(null,{...scope,prompt:'在 Figma 新建一张活动卡，把标题设为「春日」',body:{figmaContext:page}}).record;
  assert.deepEqual(knownMissingQuestions(create.task),[]);
  const edit=beginConversationTurn(null,{...scope,prompt:'把 Figma 里已有的文字图层改成「春日」',body:{figmaContext:page}}).record;
  const questions=knownMissingQuestions(edit.task);
  assert.equal(questions[0].id,'selection');
  edit.status='awaiting_user';
  edit.pending={id:'pick-layer',questions};
  const selection={...page,targetKind:'selection',selectionRevision:2,targetNodeIds:['1:2']};
  assert.throws(()=>beginConversationTurn(edit,{...scope,prompt:'已选中',body:{figmaContext:{...selection,pageId:'0:2'}}}),/选区已变化/);
  const bound=beginConversationTurn(edit,{...scope,prompt:'已选中',body:{figmaContext:selection}}).record;
  assert.deepEqual(bound.task.context.figmaContext,selection);
});

test('restart marks in-flight records interrupted while same process reads remain running',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-conversation-restart-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const store=createConversationStore(directory);
  store.write({sessionId:'running',projectId:1,status:'running',task:{id:'task',context:{figmaContext:{fileKey:'Fixture'}},
    confirmedFigma:{projectId:1,fileKey:'Fixture',nodes:[{id:'2:4',name:'已写入图层'}]}}});
  assert.equal(store.read('running').status,'running');
  const restarted=createConversationStore(directory).read('running');
  assert.equal(restarted.status,'interrupted');
  assert.match(conversationSnapshot(restarted).error,/Figma 已确认写入 已写入图层（2:4）/);
});

test('execution retains original and supplemental attachment metadata across followups',()=>{
  const original={files:[{path:'assets/original.png',kind:'image'}]};
  let record=beginConversationTurn(null,{sessionId:'a',projectId:1,workspace:'/workspace',prompt:'制作活动方案',body:{attachmentContext:original}}).record;
  record.status='awaiting_user';record.pending={id:'pending',questions:[{id:'date',prompt:'日期？',required:true}]};
  record=beginConversationTurn(record,{sessionId:'a',projectId:1,workspace:'/workspace',prompt:'明天',body:{attachmentContext:{files:[{path:'assets/reference.png',kind:'image'}]}}}).record;
  assert.match(resolvedTaskPrompt(record.task),/assets\/original\.png/);assert.match(resolvedTaskPrompt(record.task),/assets\/reference\.png/);
  record.status='completed';
  record=beginConversationTurn(record,{sessionId:'a',projectId:1,workspace:'/workspace',prompt:'再解释一下方案',body:{}}).record;
  assert.equal(record.task.context.attachmentContext.files.length,2);
});

test('empty attachments cannot supply a KV, and consultation does not require an execution target',()=>{
  const task=source=>({originalRequest:source,answers:[],context:{attachmentContext:{attachments:[]}}});
  assert.equal(knownMissingQuestions(task('给我做资源位延展'))[0].id,'source');
  assert.deepEqual(knownMissingQuestions(task('解释如何把 Figma 图层改成红色')),[]);
  assert.deepEqual(knownMissingQuestions(task('资源位延展是什么，给我讲一下实现方式')),[]);
});

test('a disconnected request keeps its original task and cannot replay a reserved request ID',async t=>{
  let arrived,release;
  const started=new Promise(resolve=>arrived=resolve),gate=new Promise(resolve=>release=resolve);
  const f=await fixture(t,async()=>{arrived();await gate;return ready();});
  const body={sessionId:'session-a',projectId:f.project.id,message:'整理活动方案',requestId:'disconnect'};
  const response=await fetch(f.base+'/__local/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  await started;
  let accepted,mismatched,unscoped;
  try {
    accepted=await f.get('session-a',f.project.id,'disconnect');
    mismatched=await f.get('session-a',f.project.id,'missing');
    unscoped=await fetch(f.base+'/__local/conversations/session-a?requestId=disconnect').then(response=>response.status);
  }finally{
    await response.body.cancel();release();
  }
  assert.equal(accepted.status,200);
  assert.equal(accepted.data.status,'running');
  assert.equal(accepted.data.requestId,'disconnect');
  assert.equal(mismatched.status,404);
  assert.equal(unscoped,400);
  let snapshot;
  for(let i=0;i<100;i++){snapshot=(await f.get()).data;if(snapshot.status==='interrupted')break;await new Promise(resolve=>setTimeout(resolve,5));}
  assert.equal(snapshot.status,'interrupted');assert.equal(snapshot.originalRequest,'整理活动方案');
  f.restart();
  const restored=await f.get('session-a',f.project.id,'disconnect');
  assert.equal(restored.status,200);
  assert.equal(restored.data.status,'interrupted');
  assert.equal(restored.data.taskId,accepted.data.taskId);
  assert.equal((await f.get('session-a','other-project','disconnect')).status,409);
  const count=f.requests.length;await f.post(body);assert.equal(f.requests.length,count);
  f.config.mode='demo';await f.post({message:'继续',requestId:'resume-after-disconnect'});
  const resumed=(await f.get()).data;assert.equal(resumed.originalRequest,'整理活动方案');assert.equal(resumed.taskId,snapshot.taskId);assert.equal(resumed.status,'ready');
  assert.equal((await f.get('session-a',f.project.id,'disconnect')).status,404);
  assert.equal((await f.get('session-a',f.project.id,'resume-after-disconnect')).status,200);
  await f.post({message:'另一个任务'});
  assert.equal((await f.get('session-a',f.project.id,'resume-after-disconnect')).status,404);
});

test('a confirmed Figma receipt remains in the task and chat even if the stream ends before the model replies',async t=>{
  let release;
  const waitingForReply=new Promise(resolve=>release=resolve);
  t.after(release);
  const node={id:'7:11',name:'Astrix Recovery Check'};
  const otherNode={id:'4:8',name:'Second file result'};
  let writes=0;
  const nativeAgent={async createScope({projectId,context,onWrite}){
    const {fileKey}=context;
    const nodes=[fileKey==='Fixture'?node:otherNode];
    return {
      prompt:'Figma test scope.',tools:[{type:'function',function:{name:'figma_create_layout',parameters:{type:'object'}}}],
      async call(){
        writes++;
        onWrite({projectId,fileKey,nodeId:'0:1',nodes});
        return {acknowledged:true,fileKey,data:{nodes}};
      },
    };
  }};
  const f=await fixture(t,async body=>{
    if(assess(body))return ready();
    if(body.messages.some(item=>item.role==='tool')){
      await waitingForReply;
      return {content:'Finished after the stream closed.'};
    }
    return {content:null,tool_calls:[{id:'positive-receipt',type:'function',function:{name:'figma_create_layout',arguments:'{}'}}]};
  },{figmaIntegration:{nativeAgent}});
  const body={sessionId:'session-a',projectId:f.project.id,requestId:'persist-figma',message:'在 Figma 当前页面新建画框',
    figmaContext:{projectId:f.project.id,fileKey:'Fixture',source:'native-link',pageId:'0:1',targetKind:'page',targetNodeIds:[]}};
  const stream=await fetch(f.base+'/__local/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const reader=stream.body.getReader(),decoder=new TextDecoder();
  let received='';
  while(!received.includes('local-figma-result')){
    const next=await reader.read();
    assert.equal(next.done,false);
    received+=decoder.decode(next.value,{stream:true});
  }
  const taskFile=path.join(f.directory,'state','conversation-tasks','session-a.json');
  const provisional=JSON.parse(await fs.readFile(taskFile,'utf8'));
  assert.deepEqual(provisional.task.confirmedFigma.nodes,[node]);
  assert.deepEqual(provisional.requests[0].events.find(event=>event.name==='local-figma-result').value.nodes,[node]);
  const inFlight=(await f.get()).data;
  assert.equal(inFlight.status,'running');
  assert.match(inFlight.messages.at(-1).content,/Astrix Recovery Check（7:11）/);

  const liveReplay=await f.post(body);
  assert.equal(liveReplay.status,200);
  assert.deepEqual(liveReplay.events.find(event=>event.name==='local-figma-result').value.nodes,[node]);
  assert.equal(liveReplay.events.find(event=>event.type==='RUN_ERROR').code,'REQUEST_ALREADY_STARTED');
  assert.equal((await f.post({...body,requestId:'another-in-flight'})).status,400);
  assert.equal((await f.post({...body,message:'改另一份稿件'})).status,409);
  assert.equal(writes,1);

  await reader.cancel();
  let snapshot;
  for(let i=0;i<100;i++){
    snapshot=(await f.get()).data;
    if(snapshot.status==='interrupted')break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  release();
  assert.equal(snapshot.status,'interrupted');
  assert.match(snapshot.error,/已确认写入 Astrix Recovery Check（7:11）/);
  assert.doesNotMatch(snapshot.error,/0:1/);
  f.restart();
  const restarted=(await f.get()).data;
  assert.equal(restarted.messages.filter(message=>message.role==='assistant').length,1);
  assert.match(restarted.messages.at(-1).content,/Astrix Recovery Check（7:11）/);
  const replay=await f.post(body);
  assert.deepEqual(replay.events.find(event=>event.name==='local-figma-result').value.nodes,[node]);
  assert.match(replay.events.find(event=>event.type==='RUN_ERROR').message,/Astrix Recovery Check（7:11）/);
  assert.equal(writes,1);
  assert.match(resolvedTaskPrompt(provisional.task),/避免再次执行[\s\S]*7:11/);

  // A recovered task can point to a new file while retaining an older receipt.
  // Old history still belongs to its file, even when the same task continues.
  const rebound=JSON.parse(await fs.readFile(taskFile,'utf8'));
  const nextContext={...body.figmaContext,fileKey:'OtherFixture'};
  rebound.task.context.figmaContext=nextContext;
  await fs.writeFile(taskFile,JSON.stringify(rebound));
  assert.doesNotMatch(resolvedTaskPrompt(rebound.task),/<confirmed-figma>/);
  const continued=await f.post({requestId:'resume-after-rebind',message:'继续',figmaContext:nextContext});
  const nextResult=continued.events.find(event=>event.name==='local-figma-result');
  assert.deepEqual(nextResult.value,{projectId:f.project.id,fileKey:'OtherFixture',source:'native-link',nodes:[otherNode]});
  const saved=JSON.parse(await fs.readFile(taskFile,'utf8'));
  assert.equal(saved.task.id,provisional.task.id);
  assert.deepEqual(saved.task.confirmedFigma,nextResult.value);
  const oldMessage=f.api.state.messages['session-a'].find(message=>message.messageRole==='assistant');
  const previousResult=oldMessage.messageEvents.find(event=>event.name==='local-figma-result');
  assert.equal(previousResult.value.fileKey,'Fixture');
  assert.deepEqual(previousResult.value.nodes,[node]);
});
