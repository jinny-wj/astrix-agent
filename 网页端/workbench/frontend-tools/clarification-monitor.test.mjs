import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('./clarification-monitor.js',import.meta.url),'utf8');
const events = values => values.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
const sse = values => new Response(events(values),{headers:{'content-type':'text/event-stream'}});
const pending = (sessionId = 'session-one',projectId = '1') => ({id:'question-one',taskId:'task-one',sessionId,projectId,status:'awaiting_user',originalRequest:'把原标题改成新标题',questions:[{id:'title',prompt:'新标题改成什么？',required:true,options:['秋日活动','本周战报']}]});
const snapshot = (status = 'awaiting_user',sessionId = 'session-one',projectId = '1') => ({sessionId,projectId,taskId:'task-one',status,originalRequest:'把原标题改成新标题',pending:status === 'awaiting_user' ? pending(sessionId,projectId) : null,messages:[{id:'original',role:'user',content:'把原标题改成新标题'}]});
const exactSnapshot = (call,value) => Response.json({...value,requestId:call.url.searchParams.get('requestId')});
function harness({stored = new Map(),url = 'http://127.0.0.1:5273/aicode-v2?id=1',responder} = {}) {
  const elements = [], calls = [], listeners = new Map();
  function element(tag) {
    const item = {tag,children:[],textContent:'',hidden:false,disabled:false,value:'',dataset:{},attributes:{},
      setAttribute(name,value){this.attributes[name] = value;},append(...items){this.children.push(...items);},replaceChildren(...items){this.children = [...items];},remove(){this.removed = true;},focus(){this.focused = true;}};
    elements.push(item); return item;
  }
  const location = {href:url,get origin(){return new URL(this.href).origin;}}, document = {head:element('head'),body:element('body'),createElement:element,readyState:'complete'};
  const history = {pushState(_state,_title,next){if(next)location.href = new URL(next,location.href).href;},replaceState(_state,_title,next){if(next)location.href = new URL(next,location.href).href;}};
  let handler = responder || (() => sse([]));
  const window = {ReadableStream,crypto:{randomUUID:()=> 'request-proof'},fetch:async(input,init) => {const target = new URL(input instanceof Request ? input.url : String(input),location.href);const call = {url:target,pathname:target.pathname,init,body:typeof init?.body === 'string' ? JSON.parse(init.body) : null};calls.push(call);return handler(call);}};
  vm.runInNewContext(source,{window,document,Response,Request,ReadableStream,TextDecoder,URL,AbortSignal,location,history,localStorage:{getItem:key=>stored.get(key) || null,setItem:(key,value)=>stored.set(key,value)},structuredClone,setTimeout:callback=>setImmediate(callback),addEventListener:(name,callback)=>listeners.set(name,callback)});
  const settle = async() => {for(let i = 0;i < 8;i++)await new Promise(resolve=>setImmediate(resolve));};
  return {window,document,elements,calls,stored,location,history,settle,dispatch:(name,event)=>listeners.get(name)?.(event),
    setResponder:fn=>{handler = fn;},
    button:label=>elements.filter(item=>item.tag === 'button' && item.textContent === label).at(-1),
    field:()=>elements.filter(item=>item.tag === 'textarea').at(-1),
    panel:()=>elements.find(item=>item.tag === 'section'),
    heading:()=>elements.find(item=>item.tag === 'strong'),
    state:()=>window.astrixClarification.getState(),
  };
}
async function openPending(h,sessionId = 'session-one',projectId = '1') {
  h.setResponder(call => call.pathname === '/__local/chat' ? sse([{type:'RUN_STARTED',threadId:sessionId},{type:'CUSTOM',name:'local-clarification',value:pending(sessionId,projectId)},{type:'RUN_FINISHED',threadId:sessionId}]) : new Response(JSON.stringify(snapshot('awaiting_user',sessionId,projectId))));
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId,projectId,message:'把原标题改成新标题'})})).text();
  assert.equal(h.state().status,'awaiting_user');
}

test('observes clarification without altering SSE bytes or original response headers',async() => {
  const values = [{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-clarification',value:pending()},{type:'RUN_FINISHED'}];
  const h = harness({responder:()=>sse(values)});
  const response = await h.window.fetch('/api/agent/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:1,message:'改标题'})});
  assert.equal(await response.text(),events(values));
  assert.match(response.headers.get('content-type'),/event-stream/);
  assert.equal(h.heading().textContent,'等待你补充需求');assert.equal(h.field().attributes['aria-label'],'新标题改成什么？');
  assert.deepEqual(JSON.parse(h.stored.get('astrix-clarification-session:1')),{sessionId:'session-one',projectId:1});
});

test('required answers block submission; options fill editable fields',async() => {
  const h = harness();await openPending(h);
  const count = h.calls.length;h.button('补充并继续').onclick();await h.settle();assert.equal(h.calls.length,count);assert.equal(h.field().focused,true);
  h.button('秋日活动').onclick();assert.equal(h.field().value,'秋日活动');
});

test('answer continues original session once and ready never claims execution',async() => {
  const h = harness();await openPending(h);
  h.setResponder(call => call.pathname.endsWith('/session-one') ? new Response(JSON.stringify(snapshot('ready'))) : sse([{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('running')},{type:'TEXT_MESSAGE_CONTENT',delta:'需求已补齐，尚未配置模型。'},{type:'CUSTOM',name:'local-conversation',value:snapshot('ready')},{type:'RUN_FINISHED',threadId:'session-one'}]));
  h.field().value = '秋日活动';h.field().oninput();h.button('补充并继续').onclick();h.button('补充并继续')?.onclick();await h.settle();
  const requests = h.calls.filter(call=>call.body?.clarificationAnswer);assert.equal(requests.length,1);
  assert.deepEqual(requests[0].body,{sessionId:'session-one',projectId:'1',requestId:'request-proof',message:'新标题改成什么？：秋日活动',clarificationAnswer:{id:'question-one',answers:{title:'秋日活动'}}});
  assert.equal(h.state().status,'ready');assert.equal(h.state().pending,null);assert.match(h.heading().textContent,/等待配置模型/);assert.doesNotMatch(h.heading().textContent,/完成/);
  assert.equal(h.state().messages[0].content,'把原标题改成新标题');
});

test('Figma selection clarification waits for the current project to verify a layer',async() => {
  const pick={...pending(),questions:[{id:'selection',prompt:'请在 Figma 中选中要操作的图层。',required:true}]};
  const h=harness({responder:()=>sse([{type:'CUSTOM',name:'local-clarification',value:pick},{type:'RUN_FINISHED'}])});
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:pick.sessionId,projectId:pick.projectId})})).text();
  let selected=null;
  h.window.__astrixFigmaChatContext=()=>selected;
  h.button('补充并继续').onclick();
  await h.settle();
  assert.equal(h.calls.length,1);
  assert.ok(h.elements.some(item=>item.textContent.includes('等图层名称显示在聊天框后再继续')));

  const layer={source:'native-link',projectId:'1',fileKey:'test',pageId:'0:1',targetKind:'selection',targetNodeIds:['2:3'],writeMode:'deny'};
  selected={...layer,projectId:'2'};
  h.button('补充并继续').onclick();
  await h.settle();
  assert.equal(h.calls.length,1);

  selected=layer;
  h.setResponder(call=>call.pathname==='/__local/chat' ? sse([{type:'RUN_FINISHED'}]) : Response.json(snapshot('completed')));
  h.button('补充并继续').onclick();
  await h.settle();
  const reply=h.calls.find(call=>call.body?.clarificationAnswer);
  assert.deepEqual(reply.body.figmaContext,layer);
  assert.equal(reply.body.figmaWriteMode,'deny');
  assert.deepEqual(reply.body.clarificationAnswer.answers,{selection:'已选中'});
  assert.equal(h.state().status,'completed');
});

test('clarification retains the current write restriction while the Figma target is unavailable',async() => {
  const h=harness({stored:new Map([['m0-figma-permission-mode','ask_each_time']])});
  await openPending(h);
  h.setResponder(call=>call.pathname==='/__local/chat' ? sse([{type:'RUN_FINISHED'}]) : Response.json(snapshot('completed')));
  h.field().value='秋日活动';
  h.button('补充并继续').onclick();
  await h.settle();
  const response=h.calls.find(call=>call.body?.clarificationAnswer);
  assert.equal(response.body.figmaWriteMode,'ask_each_time');
  assert.equal(response.body.figmaContext,undefined);
});

function figmaApprovalHarness(){
  const streams=new Map();
  const h=harness({stored:new Map([['m0-figma-permission-mode','ask_each_time']]),responder:call=>{
    if(call.pathname.endsWith('/figma-approval'))return Response.json({ok:true});
    if(call.pathname!=='/__local/chat')return new Response('{}',{status:404});
    if(streams.has(call.body.sessionId))return new Response('{}',{status:409});
    return new Response(new ReadableStream({start(controller){streams.set(call.body.sessionId,controller);}}),{
      headers:{'content-type':'text/event-stream'},
    });
  }});
  const start=(sessionId='session-one')=>h.window.fetch('/__local/chat',{
    method:'POST',body:JSON.stringify({sessionId,projectId:'1'}),
  });
  async function receiveApproval(reader,sessionId='session-one'){
    const value={id:'approval-'+sessionId,sessionId,projectId:'1',targets:[{name:'Frame 1',changes:['修改填色']}]};
    streams.get(sessionId).enqueue(new TextEncoder().encode(events([{type:'RUN_STARTED',threadId:sessionId},{type:'CUSTOM',name:'local-figma-approval',value}])));
    await reader.read();
    return h.elements.find(item=>item.attributes['aria-label']==='Figma 写入确认');
  }
  return {...h,start,receiveApproval,submissions:()=>h.calls.filter(call=>call.pathname.endsWith('/figma-approval'))};
}

for(const trigger of ['permission event','another window','approval click']){
  test('pending Figma approval honors deny via '+trigger,async()=>{
    const h=figmaApprovalHarness();
    const reader=(await h.start()).body.getReader();
    const card=await h.receiveApproval(reader);
    const allow=h.button('允许这次修改');
    assert.ok(allow);
    h.stored.set('m0-figma-permission-mode','deny');
    if(trigger==='permission event')h.dispatch('m0-figma-permission-mode-change');
    if(trigger==='another window')h.dispatch('storage',{key:'m0-figma-permission-mode'});
    if(trigger!=='approval click')assert.equal(card.removed,true);
    allow.onclick();
    allow.onclick();
    await h.settle();
    assert.equal(card.removed,true);
    assert.deepEqual(h.submissions().map(call=>call.body.approved),[false]);
    await reader.cancel();
  });
}

test('an approval that arrives after deny is rejected without showing a card',async()=>{
  const h=figmaApprovalHarness();
  const reader=(await h.start()).body.getReader();
  h.stored.set('m0-figma-permission-mode','deny');
  assert.equal(await h.receiveApproval(reader),undefined);
  assert.deepEqual(h.submissions().map(call=>call.body.approved),[false]);
  await reader.cancel();
});

test('a same-project chat in another session rejects the previous approval',async()=>{
  const h=figmaApprovalHarness();
  const first=(await h.start()).body.getReader();
  const card=await h.receiveApproval(first);
  const oldAllow=h.button('允许这次修改');
  const second=(await h.start('session-two')).body.getReader();
  oldAllow.onclick();
  assert.equal(card.removed,true);
  assert.deepEqual(h.submissions().map(call=>[call.pathname,call.body.approved]),[
    ['/__local/conversations/session-one/figma-approval',false],
  ]);
  await second.cancel();
  await first.cancel();
});

test('a late approval in the previous project is rejected after navigation',async()=>{
  const h=figmaApprovalHarness();
  const reader=(await h.start()).body.getReader();
  h.history.pushState({},'','/aicode-v2?id=2&sessionId=session-two');
  assert.equal(await h.receiveApproval(reader),undefined);
  assert.deepEqual(h.submissions().map(call=>[call.body.projectId,call.body.approved]),[['1',false]]);
  await reader.cancel();
});

test('setting the URL to the current chat and repeating its request preserves its approval',async()=>{
  const h=figmaApprovalHarness();
  const reader=(await h.start()).body.getReader();
  const card=await h.receiveApproval(reader);
  h.history.pushState({},'','/aicode-v2?id=1&sessionId=session-one');
  assert.equal((await h.start()).status,409);
  assert.equal(card.removed,undefined);
  h.button('允许这次修改').onclick();
  await h.settle();
  assert.deepEqual(h.submissions().map(call=>call.body.approved),[true]);
  await reader.cancel();
});

test('refresh restores pending task and transcript with identifiers only in local storage',async() => {
  const stored = new Map([['astrix-clarification-session:1',JSON.stringify({sessionId:'session-one',projectId:'1'})]]);
  const h = harness({stored,responder:call => {assert.equal(call.pathname,'/__local/conversations/session-one');assert.equal(call.url.searchParams.get('projectId'),'1');return new Response(JSON.stringify(snapshot()));}});
  await h.settle();assert.equal(h.state().status,'awaiting_user');assert.equal(h.field().attributes['aria-label'],'新标题改成什么？');
  assert.doesNotMatch([...stored.values()].join(''),/原任务|原标题|附件/);assert.equal(h.state().messages.length,1);
});

test('refresh after answers shows ready state and the saved original task',async() => {
  const stored = new Map([['astrix-clarification-session:1',JSON.stringify({sessionId:'session-one',projectId:'1'})]]);
  const h = harness({stored,responder:()=>new Response(JSON.stringify(snapshot('ready')))});
  await h.settle();assert.equal(h.state().status,'ready');assert.equal(h.panel().hidden,false);assert.match(h.heading().textContent,/等待配置模型/);assert.equal(h.state().originalRequest,'把原标题改成新标题');
});

test('refresh keeps interrupted tasks visible with their original request',async()=>{
  const stored=new Map([['astrix-clarification-session:1',JSON.stringify({sessionId:'session-one',projectId:'1'})]]);
  const h=harness({stored,responder:()=>new Response(JSON.stringify({...snapshot('interrupted'),error:'连接中断，原任务已保留'}))});
  await h.settle();assert.equal(h.panel().hidden,false);assert.match(h.heading().textContent,/原任务已保留/);assert.equal(h.state().originalRequest,'把原标题改成新标题');
});

test('right chat with an incomplete stream reads through backend recovery and shows the saved receipt',async()=>{
  const received=[{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('running')}];
  const receipt='Figma 已确认写入 新标题（2:3）。';
  let reads=0;
  const h=harness({responder:call=>{
    if(call.pathname==='/__local/chat')return sse(received);
    assert.equal(call.pathname,'/__local/conversations/session-one');
    assert.equal(call.url.searchParams.get('projectId'),'1');
    assert.equal(call.url.searchParams.get('requestId'),'request-proof');
    assert.notEqual(call.init?.method,'POST');
    if(++reads===1)return new Response('{}',{status:503});
    if(reads===2)return exactSnapshot(call,snapshot('running'));
    return exactSnapshot(call,{...snapshot('interrupted'),error:receipt,messages:[{id:'saved-result',role:'assistant',content:receipt}]});
  }});
  const response=await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:'1'})});
  assert.equal(await response.text(),events(received));
  await h.settle();
  assert.equal(reads,3);
  assert.equal(h.calls.filter(call=>call.init?.method==='POST').length,1);
  assert.equal(h.state().status,'interrupted');
  assert.equal(h.state().messages[0].content,receipt);
  assert.equal(h.panel().hidden,false);
});

test('normal chat verifies the exact submitted request when the response headers are lost',async()=>{
  const h=harness({responder:call=>{
    if(call.pathname==='/api/agent/chat'){
      assert.equal(call.body.requestId,'request-proof');
      assert.equal(call.body.context.sessionId,'session-one');
      throw TypeError('Failed to fetch');
    }
    assert.equal(call.pathname,'/__local/conversations/session-one');
    assert.equal(call.url.searchParams.get('requestId'),'request-proof');
    return exactSnapshot(call,snapshot('completed'));
  }});
  const request=new Request('http://127.0.0.1:5273/api/agent/chat',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({context:{sessionId:'session-one'},projectId:1,message:'改标题'}),
  });
  await assert.rejects(h.window.fetch(request),/Failed to fetch/);
  await h.settle();
  assert.equal(h.state().status,'completed');
  assert.equal(h.calls.length,2);
});

test('a different origin is outside local chat recovery',async()=>{
  const h=harness({responder:()=>new Response('{}',{status:503})});
  const body={sessionId:'session-one',projectId:'1',message:'测试'};
  await h.window.fetch('https://example.com/api/agent/chat',{method:'POST',body:JSON.stringify(body)});
  await h.settle();
  assert.deepEqual(h.calls.map(call=>call.body),[body]);
  assert.equal(h.state(),null);
});

test('chat submitted through the desktop route adapter retains request verification',async()=>{
  const h=harness({responder:call=>call.url.origin==='https://example.com'
    ? sse([]) : exactSnapshot(call,snapshot('interrupted'))});
  h.window.__astrixLocalChatRoute=()=>'/__local/chat';
  const body={sessionId:'session-one',projectId:'1',message:'测试'};
  await(await h.window.fetch('https://example.com/api/agent/chat',{method:'POST',body:JSON.stringify(body)})).text();
  await h.settle();
  assert.equal(h.calls[0].body.requestId,'request-proof');
  assert.equal(h.calls[1].url.searchParams.get('requestId'),'request-proof');
  assert.equal(h.state().status,'interrupted');
});

test('an unacknowledged stream ignores snapshots from another request until the exact request exists',async()=>{
  let checks=0;
  const h=harness({responder:call=>{
    if(call.pathname==='/__local/chat'){
      assert.equal(call.body.requestId,'caller-request');
      return sse([]);
    }
    assert.equal(call.url.searchParams.get('requestId'),'caller-request');
    if(++checks===1)return Response.json({...snapshot(),requestId:'other-request'});
    return exactSnapshot(call,snapshot('interrupted'));
  }});
  const response=await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({
    sessionId:'session-one',projectId:1,requestId:'caller-request',message:'改标题',
  })});
  assert.equal(await response.text(),'');
  await h.settle();
  assert.equal(checks,2);
  assert.equal(h.state().status,'interrupted');
  assert.equal(h.state().pending,null);
  assert.equal(h.calls.filter(call=>call.init?.method==='POST').length,1);
});

test('an unreserved chat never restores a previous task in the same session',async()=>{
  const h=harness();
  await openPending(h);
  h.setResponder(call=>call.pathname==='/__local/chat'
    ? new Response('{}',{status:503}) : new Response('{}',{status:404}));
  const response=await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({
    sessionId:'session-one',projectId:1,requestId:'never-reserved',message:'另一个任务',
  })});
  assert.equal(response.status,503);
  await h.settle();
  assert.equal(h.state().status,'unverified');
  assert.equal(h.state().originalRequest,undefined);
  assert.equal(h.state().pending,null);
  assert.equal(h.calls.filter(call=>call.url.searchParams.get('requestId')==='never-reserved').length,4);
});

test('an accepted clarification with a reset stream recovers completion without restoring the old question',async()=>{
  const h=harness();
  await openPending(h);
  let upstream,reads=0;
  h.setResponder(call=>{
    if(call.pathname==='/__local/chat')return new Response(new ReadableStream({start(controller){upstream=controller;}}),{headers:{'content-type':'text/event-stream'}});
    return Response.json(snapshot(++reads===1?'awaiting_user':'completed'));
  });
  h.field().value='秋日活动';
  h.button('补充并继续').onclick();
  await h.settle();
  upstream.enqueue(new TextEncoder().encode(events([{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('running')}])));
  await h.settle();
  upstream.error(Error('connection reset'));
  await h.settle();
  assert.equal(reads,2);
  assert.equal(h.calls.filter(call=>call.body?.clarificationAnswer).length,1);
  assert.equal(h.state().status,'completed');
  assert.equal(h.state().pending,null);
});

test('an unanswered clarification stays recoverable after the status read budget expires',async()=>{
  const h=harness();
  await openPending(h);
  let reads=0;
  h.setResponder(call=>{
    if(call.pathname==='/__local/chat')throw Error('failed to fetch');
    return ++reads<=4?new Response('{}',{status:503}):Response.json(snapshot());
  });
  h.field().value='秋日活动';
  h.field().oninput();
  h.button('补充并继续').onclick();
  await h.settle();
  assert.equal(reads,4);
  assert.equal(h.state().status,'unverified');
  assert.equal(h.state().pending,null);
  h.button('重新检查任务状态').onclick();
  await h.settle();
  assert.equal(h.state().status,'awaiting_user');
  assert.equal(h.field().value,'秋日活动');
  assert.equal(h.calls.filter(call=>call.body?.clarificationAnswer).length,1);
});

test('a task status read after disconnect cannot take over a newly opened conversation',async()=>{
  let finishOld;
  const h=harness({responder:call=>{
    if(call.pathname==='/__local/chat')return sse([{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('running')}]);
    if(call.pathname.endsWith('/session-one'))return new Promise(resolve=>{finishOld=resolve;});
    return Response.json(snapshot('awaiting_user','session-two','2'));
  }});
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:'1'})})).text();
  await h.settle();
  assert.equal(h.state().status,'checking');
  h.history.pushState({},'','/aicode-v2?id=2&sessionId=session-two');
  await h.settle();
  finishOld(Response.json({...snapshot('interrupted'),requestId:'request-proof'}));
  await h.settle();
  assert.equal(h.state().status,'awaiting_user');
  assert.equal(h.state().sessionId,'session-two');
});

test('recovery does not show another window’s newer task as the disconnected task',async()=>{
  const h=harness({responder:call=>call.pathname==='/__local/chat'
    ? sse([{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('running')}])
    : exactSnapshot(call,{...snapshot('completed'),taskId:'task-two',originalRequest:'另外打开的新任务'})});
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:'1'})})).text();
  await h.settle();
  assert.equal(h.state().status,'unverified');
  assert.equal(h.state().taskId,'task-one');
  assert.equal(h.state().originalRequest,'把原标题改成新标题');
});

test('project and same-project conversation navigation hide stale tasks',async() => {
  const h = harness();await openPending(h);
  h.setResponder(()=>new Response('{}',{status:404}));
  h.history.pushState({},'','/aicode-v2?id=2');await h.settle();assert.equal(h.panel().hidden,true);assert.equal(h.state(),null);
  h.history.pushState({},'','/aicode-v2?id=1&sessionId=other-session');await h.settle();assert.equal(h.panel().hidden,true);assert.equal(h.state(),null);
  assert.equal(h.calls.at(-1).pathname,'/__local/conversations/other-session');
});

test('a late stream cannot replace the newer conversation task',async() => {
  let upstream;
  const h = harness({responder:()=>new Response(new ReadableStream({start(controller){upstream = controller;}}),{headers:{'content-type':'text/event-stream'}})});
  const old = await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'old-session',projectId:'1',message:'旧任务'})}), reader = old.body.getReader();
  const oldUpstream = upstream;
  await openPending(h,'new-session');
  oldUpstream.enqueue(new TextEncoder().encode(events([{type:'RUN_STARTED',threadId:'old-session'},{type:'CUSTOM',name:'local-clarification',value:pending('old-session')}])));await reader.read();
  assert.equal(h.state().sessionId,'new-session');await reader.cancel();
});

test('cancel is a task operation and starting new task flags only the next chat',async() => {
  const h = harness();await openPending(h);
  h.setResponder(call => call.pathname.endsWith('/cancel') ? new Response(JSON.stringify(snapshot('cancelled'))) : sse([{type:'RUN_STARTED',threadId:'session-one'},{type:'CUSTOM',name:'local-conversation',value:snapshot('ready')},{type:'RUN_FINISHED'}]));
  await h.button('开始新任务').onclick();assert.equal(h.state().status,'cancelled');
  assert.equal(h.calls.at(-1).pathname,'/__local/conversations/session-one/cancel');
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:'1',message:'新的任务'})})).text();
  assert.equal(h.calls.at(-1).body.newTask,true);
  await (await h.window.fetch('/__local/chat',{method:'POST',body:JSON.stringify({sessionId:'session-one',projectId:'1',message:'继续'})})).text();
  assert.equal(h.calls.at(-1).body.newTask,undefined);
});

test('cancelling the wrapped stream propagates to upstream',async() => {
  let reason;
  const h = harness({responder:()=>new Response(new ReadableStream({cancel(value){reason = value;}}),{headers:{'content-type':'text/event-stream'}})});
  const response = await h.window.fetch('/__local/chat',{method:'POST',body:'{}'});await response.body.cancel('user-stopped-proof');assert.equal(reason,'user-stopped-proof');
});

test('prepare script injects and copies the shared monitor for both Workbench hosts',() => {
  const prepare = fs.readFileSync(new URL('./prepare-frontend.mjs',import.meta.url),'utf8');
  assert.match(prepare,/<script src="\/clarification-monitor\.js" defer><\/script>/);
  assert.match(prepare,/copyFile\(path\.join\(here, 'clarification-monitor\.js'\), path\.join\(publicRoot, 'clarification-monitor\.js'\)\)/);
});
