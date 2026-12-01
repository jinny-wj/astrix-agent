/* A local clarification card for both Workbench hosts. Observe SSE without
 * changing the recovered chat bytes; the server owns tasks and their context. */
(() => {
  'use strict';
  if (!window.ReadableStream || window.__ASTRIX_CLARIFICATION_MONITOR__) return;
  window.__ASTRIX_CLARIFICATION_MONITOR__ = true;
  const sourceFetch = window.fetch.bind(window);
  const storagePrefix = 'astrix-clarification-session:';
  const figmaWriteModeKey = 'm0-figma-permission-mode';
  const recoveryDelays = [0,250,650,1300];
  let panel, heading, content, statusLine, toggle, current = null, context = null;
  let generation = 0, restoring = 0, busy = false, route = '', nextNewTask = false;
  const drafts = new Map();
  let figmaApproval=null;
  const project = () => {
    const query = new URL(location.href).searchParams;
    return query.get('id') || query.get('projectId') || '';
  };
  const scope = () => project() || 'unbound:' + new URL(location.href).pathname;
  const sameProject = value => !value?.projectId || String(value.projectId) === project();
  const session = value => typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : '';
  const receiptToken = value => typeof value === 'string' && /^[-a-zA-Z0-9_]{1,128}$/.test(value) ? value : '';
  const isFigmaSelection = question => question.id === 'selection' && /Figma/i.test(question.prompt);
  const requestId = () => window.crypto?.randomUUID?.() || 'answer-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  function remember(snapshot) {
    if (!snapshot?.sessionId || !sameProject(snapshot)) return;
    try { localStorage.setItem(storagePrefix + scope(), JSON.stringify({sessionId:snapshot.sessionId,projectId:snapshot.projectId})); } catch {}
  }
  function create() {
    if (panel) return;
    const style = document.createElement('style');
    style.textContent = '.astrix-clarification{position:fixed;right:24px;bottom:64px;width:min(370px,calc(100vw - 48px));max-height:calc(100vh - 90px);overflow:auto;z-index:2147483601;color:#343344;background:#fff;border:1px solid #ded9f0;border-radius:12px;box-shadow:0 8px 35px #30254a24;font:13px -apple-system,BlinkMacSystemFont,sans-serif}.astrix-clarification header{display:flex;gap:8px;align-items:center;padding:13px 15px}.astrix-clarification header strong{flex:1}.astrix-clarification button{font:inherit;cursor:pointer;border-radius:7px;padding:7px 10px;border:1px solid #ded9ef;background:#fff;color:#6651a0}.astrix-clarification button:disabled{opacity:.5;cursor:wait}.astrix-clarification header button{border:0;padding:2px;background:none}.astrix-clarification main{padding:0 15px 15px}.astrix-clarification p{line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}.astrix-clarification .astrix-question{display:block;margin-top:13px}.astrix-clarification textarea{box-sizing:border-box;display:block;width:100%;min-height:65px;resize:vertical;border:1px solid #dcd8e9;border-radius:7px;padding:8px;margin-top:6px;color:inherit;background:#fff;font:inherit}.astrix-clarification .astrix-options{display:flex;gap:5px;flex-wrap:wrap;margin-top:5px}.astrix-clarification .astrix-options button{font-size:12px;padding:4px 7px}.astrix-clarification .astrix-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}.astrix-clarification .astrix-primary{background:#7962c7;color:#fff;border-color:#7962c7}.astrix-clarification .astrix-status{margin:0;color:#787287;font-size:12px}.astrix-clarification .astrix-error{color:#ac3434}.astrix-clarification summary{cursor:pointer;color:#786697;margin-top:13px}.astrix-clarification .astrix-records{max-height:170px;overflow:auto;font-size:12px}.astrix-clarification .astrix-records p{padding-top:8px;border-top:1px solid #eeeaf5}';
    document.head.append(style);
    panel = document.createElement('section'); panel.className = 'astrix-clarification';
    panel.setAttribute('role','region'); panel.setAttribute('aria-label','需求澄清与任务续接');
    const header = document.createElement('header'); heading = document.createElement('strong');
    toggle = document.createElement('button'); toggle.type = 'button'; toggle.textContent = '收起';
    toggle.onclick = () => { content.hidden = !content.hidden; toggle.textContent = content.hidden ? '展开' : '收起'; };
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '隐藏';
    close.onclick = () => { panel.hidden = true; };
    content = document.createElement('main'); statusLine = document.createElement('p'); statusLine.className = 'astrix-status';
    header.append(heading,toggle,close); panel.append(header,content); document.body.append(panel);
  }
  function message(text, className) {
    const item = document.createElement('p'); item.textContent = String(text || ''); if(className)item.className = className; return item;
  }
  function render() {
    if (!current || !sameProject(current)) { if(panel)panel.hidden = true; return; }
    if (!current.pending && !current.display) { if(panel)panel.hidden = true; return; }
    create(); panel.hidden = false;
    const labels = {awaiting_user:'等待你补充需求',running:'继续原任务…',checking:'正在核对任务状态…',unverified:'任务状态待确认',ready:'需求已补齐 · 等待配置模型',completed:'原任务本轮已结束',cancelled:'当前任务已取消',interrupted:'连接已中断 · 原任务已保留',error:'任务未完成'};
    heading.textContent = labels[current.status] || '需求澄清';
    content.replaceChildren();
    if (current.originalRequest) content.append(message('原任务：' + current.originalRequest));
    statusLine.textContent = current.status === 'ready' ? '需求已保存，尚未调用模型或执行任务。' : current.status === 'awaiting_user' ? '原任务与附件已保留，补充后将继续同一个任务。' : current.status === 'running' ? '正在处理补充信息，请勿重复提交。' : '';
    statusLine.className = 'astrix-status'; content.append(statusLine);
    const pending = current.pending;
    if (pending && current.status === 'awaiting_user') {
      const fields = new Map();
      for (const question of pending.questions || []) {
        const label = document.createElement('label'); label.className = 'astrix-question';
        label.append(message(question.prompt || question.label || question.id));
        const field = document.createElement('textarea'); field.setAttribute('aria-label',question.prompt || question.id); field.required = question.required !== false;
        const key = current.sessionId + ':' + pending.id + ':' + question.id;
        field.value = drafts.get(key) || ''; field.oninput = () => drafts.set(key,field.value);
        label.append(field); fields.set(question.id,field);
        if (Array.isArray(question.options) && question.options.length) {
          const options = document.createElement('div'); options.className = 'astrix-options';
          for (const option of question.options) { const button = document.createElement('button'); button.type = 'button'; button.textContent = typeof option === 'string' ? option : option.label || option.value || ''; button.onclick = () => { field.value = button.textContent; drafts.set(key,field.value); }; options.append(button); }
          label.append(options);
        }
        content.append(label);
      }
      const actions = document.createElement('div'); actions.className = 'astrix-actions';
      const submit = document.createElement('button'); submit.type = 'button'; submit.className = 'astrix-primary'; submit.textContent = '补充并继续'; submit.disabled = busy;
      submit.onclick = () => {
        const answers = {};
        for (const question of pending.questions || []) {
          const field = fields.get(question.id);
          const value = field.value.trim() || (isFigmaSelection(question) ? '已选中' : '');
          if (question.required !== false && !value) {
            statusLine.textContent = '请补充所有必填问题。';
            statusLine.className = 'astrix-status astrix-error';
            field.focus?.();
            return;
          }
          if (value) answers[question.id] = value;
        }
        void answer(current,pending,answers);
      };
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '取消当前任务'; cancel.disabled = busy; cancel.onclick = () => void cancelTask(current);
      const fresh = document.createElement('button'); fresh.type = 'button'; fresh.textContent = '开始新任务'; fresh.disabled = busy; fresh.onclick = async () => { const previous = current; await cancelTask(previous); if(current?.sessionId === previous.sessionId && current.status === 'cancelled'){nextNewTask = true;current.output = '请在原聊天框输入新需求，将作为新任务处理。';render();} };
      actions.append(submit,cancel,fresh); content.append(actions);
    }
    if (current.output) content.append(message(current.output));
    if (current.error) content.append(message(current.error,'astrix-error'));
    if (current.status === 'unverified' && context?.sessionId === current.sessionId) {
      const requestContext = context;
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重新检查任务状态';
      retry.onclick = () => void reconcile(requestContext);
      content.append(retry);
    }
    if (Array.isArray(current.messages) && current.messages.length) {
      const details = document.createElement('details'), summary = document.createElement('summary'), records = document.createElement('div'); summary.textContent = '查看当前会话记录'; records.className = 'astrix-records';
      for (const item of current.messages.slice(-30)) records.append(message((item.role === 'user' ? '你：' : 'Astrix：') + String(item.content || '')));
      details.append(summary,records); content.append(details);
    }
  }
  function accept(snapshot, requestContext) {
    if (!snapshot || !sameProject(snapshot) || requestContext && requestContext !== context) return;
    const id = session(snapshot.sessionId); if(!id)return;
    if (requestContext && id===requestContext.sessionId && !requestContext.taskId) requestContext.taskId = session(snapshot.taskId);
    const retained = current?.sessionId === id ? current : {};
    current = {...retained,...snapshot,sessionId:id,display:retained.display || Boolean(snapshot.pending) || ['ready','interrupted','error'].includes(snapshot.status) || Boolean(requestContext?.direct)};
    remember(current); render();
  }
  function closeFigmaApproval(id,requestContext) {
    if(!figmaApproval||(id&&figmaApproval.id!==id)||(requestContext&&figmaApproval.requestContext!==requestContext))return;
    figmaApproval.element.remove();
    figmaApproval=null;
  }
  async function postFigmaApproval(approval,approved) {
    const response=await sourceFetch('/__local/conversations/'+encodeURIComponent(approval.sessionId)+'/figma-approval',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:approval.id,projectId:approval.projectId,approved})
    });
    if(response.ok||response.status===409)return;
    const error=await response.json().catch(()=>({}));
    throw Error(error.error||'提交结果失败');
  }
  const figmaWriteDenied=()=>localStorage.getItem(figmaWriteModeKey)==='deny';
  function rejectFigmaApproval(approval=figmaApproval?.approval) {
    if(!approval)return;
    const submitting=figmaApproval?.id===approval.id&&figmaApproval.submitting;
    closeFigmaApproval(approval.id);
    if(!submitting)void postFigmaApproval(approval,false).catch(()=>{});
  }
  function rejectOtherSessionApproval(sessionId) {
    if(sessionId&&figmaApproval&&figmaApproval.approval.sessionId!==sessionId)rejectFigmaApproval();
  }
  function showFigmaApproval(approval,requestContext) {
    if(figmaApproval?.id===approval.id)return;
    closeFigmaApproval();
    const panel=document.createElement('section'),title=document.createElement('strong'),changes=document.createElement('ul');
    panel.className='astrix-figma-approval';
    panel.setAttribute('aria-label','Figma 写入确认');
    panel.setAttribute('role','region');
    title.textContent='确认修改 Figma';
    for(const target of approval.targets||[]){
      const row=document.createElement('li');
      row.textContent=target.name+' · '+(target.changes||[]).join('、');
      changes.append(row);
    }
    const notice=message('');
    notice.setAttribute('role','status');
    const actions=document.createElement('div');
    actions.className='astrix-figma-approval-actions';
    const reject=document.createElement('button'),allow=document.createElement('button');
    reject.type=allow.type='button';
    reject.textContent='拒绝';
    allow.textContent='允许这次修改';
    const card={id:approval.id,approval,element:panel,requestContext,submitting:false};
    async function answer(approved) {
      if(figmaApproval!==card||card.submitting)return;
      if(approved&&figmaWriteDenied()){rejectFigmaApproval(approval);return;}
      card.submitting=true;
      reject.disabled=allow.disabled=true;
      try{
        await postFigmaApproval(approval,approved);
        closeFigmaApproval(approval.id);
      }catch(error){
        card.submitting=false;
        notice.textContent=error.message;
        reject.disabled=allow.disabled=false;
      }
    }
    reject.onclick=()=>void answer(false);
    allow.onclick=()=>void answer(true);
    actions.append(reject,allow);
    panel.append(title);
    if(approval.document)panel.append(message(approval.document));
    panel.append(changes);
    if(approval.more>0)panel.append(message('另有 '+approval.more+' 个图层'));
    panel.append(notice,actions);
    figmaApproval=card;
    document.body.append(panel);
  }
  function receive(event, requestContext) {
    if (event.type === 'CUSTOM' && event.name === 'local-figma-written') {
      const {projectId,fileKey,nodeId}=event.value||{};
      if(projectId!=null&&String(projectId)===project()&&String(projectId)===String(requestContext.projectId)&&
        typeof fileKey==='string'&&typeof nodeId==='string'){
        window.dispatchEvent(new CustomEvent('m0-local-figma-written',{detail:{projectId,fileKey,nodeId}}));
      }
      return;
    }
    if (event.type === 'CUSTOM' && event.name === 'local-figma-approval') {
      const approval=event.value;
      if(!approval?.id||!approval.sessionId)return;
      const sameSession=requestContext===context||approval.sessionId===context?.sessionId;
      if(!sameSession||!sameProject(approval)||figmaWriteDenied())rejectFigmaApproval(approval);
      else showFigmaApproval(approval,requestContext);
      return;
    }
    if (event.type === 'CUSTOM' && event.name === 'local-figma-approval-closed') {
      if(event.value?.id)closeFigmaApproval(event.value.id,requestContext);
      return;
    }
    if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR')closeFigmaApproval(null,requestContext);
    if (requestContext !== context || !sameProject(requestContext)) return;
    if (event.type === 'RUN_FINISHED') { requestContext.finished = true;return; }
    if (event.type === 'RUN_STARTED') {
      requestContext.sessionId = event.threadId || requestContext.sessionId;
      requestContext.started = true;
      rejectOtherSessionApproval(requestContext.sessionId);
      return;
    }
    if (event.type === 'CUSTOM' && event.name === 'local-clarification') {
      const pending = event.value; accept({...pending,sessionId:pending.sessionId || requestContext.sessionId,projectId:requestContext.projectId,status:'awaiting_user',pending,display:true},requestContext); return;
    }
    if (event.type === 'CUSTOM' && event.name === 'local-conversation') { accept({...event.value,projectId:event.value?.projectId ?? requestContext.projectId},requestContext); return; }
    if (event.type === 'TEXT_MESSAGE_CONTENT' && current?.sessionId === requestContext.sessionId && requestContext.direct) { current.output = (current.output || '') + String(event.delta || ''); current.display = true; render(); }
    if (event.type === 'RUN_ERROR') {
      requestContext.finished = true;
      if (current?.sessionId === requestContext.sessionId) { current.error = String(event.message || '请求未完成，请重试。'); if(current.status === 'running')current.status = 'error'; render(); }
    }
  }
  function observe(response, requestContext) {
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
    const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', cancelled = false;
    const release = () => { try { reader.releaseLock(); } catch {} };
    const consume = chunk => { try { buffer += decoder.decode(chunk,{stream:true}); let index; while((index = buffer.indexOf('\n')) >= 0){const line = buffer.slice(0,index).replace(/\r$/,'');buffer = buffer.slice(index+1);if(line.startsWith('data:'))try{receive(JSON.parse(line.slice(5).trim()),requestContext);}catch{}} if(buffer.length > 1024*1024)buffer = ''; }catch{} };
    function disconnected() {
      closeFigmaApproval(null,requestContext);
      if (requestContext.trackedChat && !requestContext.direct &&
          (requestContext.requestId || requestContext.started) && !requestContext.finished) {
        void reconcile(requestContext);
      }
    }
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const result = await reader.read();
          if (cancelled) return;
          if (result.done) { disconnected(); controller.close(); release(); return; }
          consume(result.value); controller.enqueue(result.value);
        } catch (error) {
          if (cancelled) return;
          disconnected(); controller.error(error); release();
        }
      },
      async cancel(reason) {
        cancelled = true; closeFigmaApproval(null,requestContext);
        try { await reader.cancel(reason); } finally { release(); }
      }
    });
    const wrapped = new Response(stream,{status:response.status,statusText:response.statusText,headers:response.headers});
    for(const key of ['url','redirected','type'])Object.defineProperty(wrapped,key,{value:response[key]});
    return wrapped;
  }
  async function answer(snapshot,pending,answers) {
    if (busy || snapshot !== current || !sameProject(snapshot)) return;
    const liveTarget = window.__astrixFigmaChatContext?.();
    const figmaContext = liveTarget && String(liveTarget.projectId) === String(snapshot.projectId) ? liveTarget : null;
    if (pending.questions?.some(isFigmaSelection) &&
        (figmaContext?.targetKind !== 'selection' || !figmaContext.targetNodeIds?.length)) {
      statusLine.textContent = '请在 Figma 中选择图层，等图层名称显示在聊天框后再继续。';
      statusLine.className = 'astrix-status astrix-error';
      return;
    }
    const mode = figmaContext?.writeMode || localStorage.getItem(figmaWriteModeKey);
    const figmaWriteMode = ['deny','ask_each_time','allow_all'].includes(mode) ? mode : undefined;
    busy = true;
    const id = requestId(), requestContext = {sessionId:snapshot.sessionId,projectId:snapshot.projectId,taskId:snapshot.taskId,direct:true,pendingId:pending.id,generation:++generation}; context = requestContext;
    current = {...current,status:'running',output:'',error:'',display:true}; render();
    let knownRejection = false;
    try {
      const text = (pending.questions || []).map(q => q.prompt + '：' + (answers[q.id] || '')).join('\n');
      const response = await sourceFetch('/__local/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
        sessionId:snapshot.sessionId,projectId:snapshot.projectId,requestId:id,message:text,
        clarificationAnswer:{id:pending.id,answers},...(figmaContext&&{figmaContext}),figmaWriteMode,
      })});
      if (!response.ok) {
        knownRejection = response.status >= 400 && response.status < 500;
        const result = await response.json().catch(() => ({}));
        throw Error(result.error?.message || result.error || '提交补充信息失败');
      }
      const reader = observe(response,requestContext).body.getReader(); while(!(await reader.read()).done){}
      if (requestContext.finished) {
        if (context === requestContext) await restore(snapshot.sessionId,requestContext.projectId);
      } else {
        await reconcile(requestContext);
      }
    } catch (error) {
      await reconcile(requestContext,knownRejection ? error.message : '');
    } finally {
      if (context === requestContext) { busy = false; render(); }
    }
  }
  async function cancelTask(snapshot) {
    if(busy || snapshot !== current)return;closeFigmaApproval();busy = true;render();const token = ++generation;context = null;
    try {const response = await sourceFetch('/__local/conversations/' + encodeURIComponent(snapshot.sessionId) + '/cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({projectId:snapshot.projectId})});const result = await response.json();if(!response.ok)throw Error(result.error?.message || result.error || '取消任务失败');if(token === generation && sameProject(snapshot))accept({...result,display:true,pending:null});}
    catch(error){if(token === generation && current){current.error = error.message;render();}}
    finally{busy = false;if(token === generation)render();}
  }
  async function readConversation(id,projectId,signal,receiptId) {
    let query = projectId ? '?projectId=' + encodeURIComponent(projectId) : '';
    if (receiptId) query += '&requestId=' + encodeURIComponent(receiptId);
    const response = await sourceFetch('/__local/conversations/' + encodeURIComponent(id) + query,{signal});
    if (!response.ok) return null;
    const snapshot = await response.json();
    return snapshot?.sessionId === id && (!projectId || String(snapshot.projectId) === String(projectId)) &&
      (!receiptId || snapshot.requestId === receiptId) ? snapshot : null;
  }
  async function reconcile(requestContext,rejection = '') {
    const id = session(requestContext?.sessionId);
    const isCurrent = () => Boolean(id && requestContext === context && sameProject(requestContext));
    if (!isCurrent() || requestContext.recovering) return;
    requestContext.recovering = true;
    ++restoring;
    const existing = current?.sessionId === id &&
      (!requestContext.requestId || requestContext.taskId && current.taskId === requestContext.taskId) ? current : {};
    current = {...existing,sessionId:id,projectId:requestContext.projectId,status:'checking',pending:null,error:'',display:true};
    render();
    try {
      // The POST may have taken effect before its stream disconnected.
      for (const [index,delay] of recoveryDelays.entries()) {
        if (delay) await new Promise(resolve => setTimeout(resolve,delay));
        if (!isCurrent()) return;
        const snapshot = await readConversation(id,requestContext.projectId,AbortSignal.timeout(1200),requestContext.requestId).catch(() => null);
        if (!isCurrent()) return;
        if (!snapshot || snapshot.status === 'running' || requestContext.taskId && snapshot.taskId !== requestContext.taskId) continue;
        const wasPending = requestContext.pendingId && snapshot.pending?.id === requestContext.pendingId;
        if (wasPending && !rejection && index < recoveryDelays.length - 1) continue;
        accept(wasPending && rejection ? {...snapshot,error:rejection} : snapshot,requestContext);
        return;
      }
      current = {...current,status:'unverified',error:'暂时无法核对这次操作，请检查任务状态后再继续。'};
      render();
    } finally {
      requestContext.recovering = false;
    }
  }
  async function restore(id, projectId = project()) {
    if (!session(id)) return;
    const token = ++restoring, observedGeneration = generation, observedScope = scope();
    try {
      const snapshot = await readConversation(id,projectId);
      if (snapshot && token === restoring && observedGeneration === generation && observedScope === scope()) accept(snapshot);
    }
    catch{/* A failed optional restore cannot interfere with the existing chat. */}
  }
  function routeChanged() {
    const query = new URL(location.href).searchParams;
    const storageScope = scope();
    let id = session(query.get('sessionId') || query.get('threadId'));
    const next = storageScope + '|' + id;
    if(next === route)return;
    route = next;
    if(figmaApproval&&(!sameProject(figmaApproval.approval)||id!==figmaApproval.approval.sessionId))rejectFigmaApproval();
    if(id&&context?.sessionId===id&&sameProject(context))return;
    generation++;context = null;current = null;busy = false;nextNewTask = false;if(panel)panel.hidden = true;
    if(!id)try{const saved = JSON.parse(localStorage.getItem(storagePrefix + storageScope) || 'null');if(saved && (!saved.projectId || String(saved.projectId) === project()))id = session(saved.sessionId);}catch{}
    if(id)void restore(id);
  }
  const monitored = async(input,init) => {
    let requestContext;
    try {
      const url = new URL(input instanceof Request ? input.url : String(input),location.href);
      const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const pathname = url.origin === location.origin ? url.pathname : window.__astrixLocalChatRoute?.(input) || '';
      if(method === 'POST' && /(?:\/agent\/chat|\/__local\/chat|\/__local\/workflow\/run)$/.test(pathname)){
        routeChanged();const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : null);let body;
        if(typeof raw === 'string')try{body = JSON.parse(raw);}catch{}
        if(!body || typeof body !== 'object' || Array.isArray(body))body = null;
        const sessionId = session(body?.sessionId || body?.threadId || body?.context?.sessionId);
        const projectId = body?.projectId ?? project();
        const supportedChat = ['/api/agent/chat','/__local/chat'].includes(pathname);
        let receiptId = '';
        if(body && supportedChat && projectId && receiptToken(sessionId)){
          receiptId = body.requestId===undefined ? requestId() : receiptToken(body.requestId);
          if(receiptId)body.requestId = receiptId;
        }
        requestContext = {sessionId,projectId,requestId:receiptId,direct:false,trackedChat:!pathname.endsWith('/workflow/run'),generation:++generation};context = requestContext;busy = false;
        rejectOtherSessionApproval(requestContext.sessionId);
        if(nextNewTask && body){body.newTask = true;nextNewTask = false;init = {...init,body:JSON.stringify(body)};}
        else if(receiptId)init = {...init,body:JSON.stringify(body)};
        if(current?.sessionId === requestContext.sessionId){current.output = '';current.error = '';}
      }
    } catch{}
    let response;
    try{
      response = await sourceFetch(input,init);
    }catch(error){
      const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
      if(requestContext?.requestId && error?.name!=='AbortError' && (!signal?.aborted || signal.reason?.name==='TimeoutError')){
        void reconcile(requestContext);
      }
      throw error;
    }
    if(requestContext?.requestId && (response.status===408 || response.status>=500)){
      void reconcile(requestContext);
    }
    return requestContext ? observe(response,requestContext) : response;
  };
  window.fetch = monitored;window.nativeFetch = monitored;
  window.astrixClarification = Object.freeze({restore:()=>{const id = current?.sessionId;if(current?.status === 'unverified')return reconcile(context);if(id&&!context?.recovering)return restore(id,current.projectId);},getState:()=>current ? structuredClone(current) : null});
  addEventListener('m0-figma-permission-mode-change',()=>{if(figmaWriteDenied())rejectFigmaApproval();});
  addEventListener('storage',event=>{if(event.key===figmaWriteModeKey&&figmaWriteDenied())rejectFigmaApproval();});
  addEventListener('popstate',routeChanged);addEventListener('hashchange',routeChanged);
  for(const method of ['pushState','replaceState']){const original = history[method];history[method] = function(...args){const result = original.apply(this,args);routeChanged();return result;};}
  if(document.readyState === 'loading')addEventListener('DOMContentLoaded',routeChanged,{once:true});else routeChanged();
})();
