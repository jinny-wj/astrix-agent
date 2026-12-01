import {createFigmaCatalog,createLocalFigmaDrafts,figmaCatalogInput,figmaCatalogError,figmaCatalogDesignRoute,requestFigmaCatalogOpen,desktopFigmaDraftURL,bindDesktopFigmaDraft} from './figma-catalog-model.mjs';

export function createHomeFigmaDraft({native,request,origin,navigate,isHome,onChange}) {
  let draftURL=null,operation=null,phase='idle',message='',failed=false;
  const snapshot=()=>({phase,message,failed,canResume:Boolean(draftURL)});
  function status(next,notice,error=false){phase=next;message=notice;failed=error;onChange(snapshot());}
  const owns=controller=>operation===controller&&!controller.signal.aborted&&isHome();
  async function restore() {
    if(typeof native.getPendingDraft!=='function'||operation||!isHome())return;
    const controller=new AbortController();operation=controller;
    status('restoring','正在检查是否有待打开的设计稿…');
    try{
      const pending=await native.getPendingDraft();
      if(!owns(controller))return;
      draftURL=pending?desktopFigmaDraftURL(pending):null;
      status('idle',draftURL?'已在 Figma 创建，点击“继续打开”。':'');
    }catch(error){
      if(owns(controller))status('idle',error?.message||'未能检查待打开的设计稿，请重试。',true);
    }finally{
      if(operation===controller){operation=null;if(!isHome())status('idle','');}
    }
  }
  async function start() {
    if(operation||!isHome())return;
    const controller=new AbortController();operation=controller;
    try{
      if(!draftURL){
        status('creating','正在 Figma 中新建设计稿…');
        const created=await native.createDraft();
        if(!owns(controller))return;
        draftURL=desktopFigmaDraftURL(created);
      }
      if(!owns(controller))return;
      status('opening','设计稿已创建，正在 Astrix 打开…');
      const route=await bindDesktopFigmaDraft(draftURL,{request,origin,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
      if(!owns(controller))return;
      navigate(route);
      draftURL=null;
      status('idle','');
      return true;
    }catch(error){
      if(!owns(controller))return;
      status('idle',draftURL?'设计稿已在 Figma 创建。点击“继续打开”重试。':error?.message||'暂时无法在 Figma 新建设计稿，请重试。',true);
    }finally{
      if(operation===controller){operation=null;if(!isHome())status('idle','');}
    }
  }
  return {snapshot,restore,start,cancel(){
    if(!operation)return;
    operation.abort();
    operation=null;
    status('idle','');
  }};
}

export function installHomeFigmaCatalog({request=window.fetch.bind(window),navigate=url=>location.assign(url),now=()=>Date.now()}={}) {
  if(window.__astrixFigmaCatalogInstalled)return;
  window.__astrixFigmaCatalogInstalled=true;
  let host=null,controls=null,latest=null,queued=false,active=true,wasHome=false,opening=null,dialog=null,returnFocus=null;
  const isHome=()=>['/','/home','/home/'].includes(location.pathname);
  const home=()=>isHome()&&document.visibilityState!=='hidden';
  const desktop=window.m0LocalDesktop?.isDesktop===true;
  const native=desktop&&window.m0LocalFigma;
  const draft=typeof native?.createDraft==='function'?createHomeFigmaDraft({native,request,navigate,origin:location.origin,isHome:()=>active&&isHome(),onChange:renderDraft}):null;
  const localDrafts=desktop?createLocalFigmaDrafts({request,navigate,origin:location.origin,
    isHome:()=>active&&isHome(),onChange:renderLocalDrafts}):null;
  const store=createFigmaCatalog({request,now,onChange:state=>{latest=state;if(opening&&(state.authenticated===false||state.accountId&&opening.accountId&&state.accountId!==opening.accountId)){opening.controller.abort();opening=null;}render();}});
  latest=store.snapshot();
  const dateFormat=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric'});
  const matchingFiles=(files,query)=>files.filter(file=>file.name.toLocaleLowerCase().includes(query));
  const searchQuery=()=>controls.search.value.trim().toLocaleLowerCase();
  function catalogError(code){
    if(desktop&&code===401)return '点击“授权读取文件”，即可验证并读取可访问的 Figma 设计稿。';
    if(desktop&&code===503)return '文件列表授权尚未配置。点击“授权读取文件”查看说明。';
    return figmaCatalogError(code);
  }
  function feedback(text){if(controls)controls.notice.textContent=text;}
  function renderDraft(state=draft?.snapshot()){
    if(!state||!controls?.create||!host?.isConnected)return;
    const pending=state.phase!=='idle';
    controls.create.disabled=pending;
    controls.grid.inert=pending;
    if(controls.localGrid)controls.localGrid.inert=pending;
    controls.notice.hidden=pending;
    controls.create.textContent={restoring:'检查中…',creating:'正在新建…',opening:'正在打开…'}[state.phase]||
      (state.canResume?'继续打开':'新建设计稿');
    controls.draftNotice.textContent=state.message;controls.draftNotice.dataset.kind=state.failed?'error':'info';
  }
  async function openFile(file,button){
    if(opening||localDrafts?.snapshot().opening||(draft&&draft.snapshot().phase!=='idle'))return;
    const operation={controller:new AbortController(),accountId:latest.accountId,message:'正在打开“'+file.name+'”…'};opening=operation;
    button.disabled=true;feedback(operation.message);
    try{
      const response=await requestFigmaCatalogOpen(file.url,{request,open:window.open.bind(window),desktop,signal:AbortSignal.any([operation.controller.signal,AbortSignal.timeout(25000)])});
      if(!response.ok){if(response.status===401)store.unauthorized();throw Error(catalogError(response.status));}
      const result=await response.json();
      if(!active||!isHome()||opening!==operation||operation.controller.signal.aborted)return;
      navigate(figmaCatalogDesignRoute(result.route,location.origin));
    }catch(error){if(!operation.controller.signal.aborted)feedback(error.message||'暂时无法打开设计稿，请重试。');}
    finally{if(opening===operation)opening=null;button.disabled=false;}
  }
  function card(file,local=false){
    const button=document.createElement('button');button.type='button';button.className='figma-file-card';
    button.setAttribute('aria-label',(local?'打开本机草稿：':'打开设计稿：')+file.name);
    if(local){button.classList.add('catalog-native-draft');button.dataset.draftProjectId=file.projectId;}
    const cover=document.createElement('span');cover.className='figma-file-cover';
    const fallback=()=>{cover.replaceChildren();const icon=document.createElement('span');icon.className='figma-file-no-preview';icon.innerHTML='<svg viewBox="0 0 32 40" aria-hidden="true"><path d="M7 2h12l8 8v27H7z"/><path d="M19 2v9h8M12 20h10M12 26h10"/></svg>';const label=document.createElement('span');label.textContent=file.name;icon.appendChild(label);cover.appendChild(icon);};
    if(file.thumbnailUrl){const image=document.createElement('img');image.src=file.thumbnailUrl;image.alt='';image.loading='lazy';image.decoding='async';image.referrerPolicy='no-referrer';image.onerror=fallback;cover.appendChild(image);}else fallback();
    const copy=document.createElement('span');copy.className='figma-file-copy';
    const name=document.createElement('strong');name.textContent=file.name;name.title=file.name;
    const meta=document.createElement('span');meta.className='figma-file-meta';
    const source=local?'本机草稿':file.localOnly?'本地绑定 · 待验证':{saved:'已添加',workspace:'工作区',team:'团队'}[file.source];
    const updated=local?file.updatedAt:file.lastModified;
    meta.textContent=[source,updated?'更新于 '+dateFormat.format(new Date(updated)):null].filter(Boolean).join(' · ')||'Figma 设计稿';
    copy.append(name,meta);button.append(cover,copy);
    button.onclick=()=>{
      if(!local)return void openFile(file,button);
      if(!opening&&(!draft||draft.snapshot().phase==='idle'))return void localDrafts.open(file);
    };
    return button;
  }
  function renderRefresh(){
    const cloudBusy=['loading','adding'].includes(latest.phase);
    const busy=cloudBusy&&(!localDrafts||localDrafts.snapshot().phase==='loading');
    controls.refresh.disabled=busy;
    controls.refresh.textContent=busy?'刷新中…':'刷新';
  }
  function renderLocalDrafts(state=localDrafts?.snapshot()){
    if(!state||!controls?.localGrid||!host?.isConnected)return;
    const query=searchQuery(),files=matchingFiles(state.drafts,query);
    const cards=files.map(file=>{const button=card(file,true);button.disabled=Boolean(state.opening);return button;});
    controls.localGrid.replaceChildren(...cards);
    controls.localGrid.setAttribute('aria-busy',String(state.phase==='loading'));
    const {opening:projectId,openError,phase}=state;
    controls.localNotice.textContent=projectId?'正在打开本机草稿…':openError||
      (phase==='error'?'本机草稿列表暂不可用，请刷新后重试。':'');
    controls.localNotice.dataset.kind=openError||phase==='error'?'error':'info';
    controls.localEmpty.hidden=files.length>0||phase==='error';
    controls.localEmpty.textContent=phase==='loading'?'正在读取本机草稿…':
      query?'没有找到匹配的本机草稿。':'暂无本机草稿。';
    renderRefresh();
  }
  function render(){
    if(!controls||!host?.isConnected)return;
    const state=latest,busy=['loading','adding'].includes(state.phase),query=searchQuery();
    controls.grid.setAttribute('aria-busy',String(busy));controls.team.disabled=busy;controls.team.hidden=!state.teamConfigured;controls.add.disabled=state.phase==='adding';
    renderRefresh();
    controls.count.textContent=state.files.length?'· '+state.files.length:'';
    const catalogAuth=state.phase==='unauthorized'?401:state.phase==='unconfigured'?503:null;
    controls.notice.textContent=opening?.message||(desktop&&catalogAuth?catalogError(catalogAuth):state.message);
    controls.notice.dataset.kind=state.phase==='error'||state.phase==='unconfigured'?'error':'info';
    const files=matchingFiles(state.files,query);
    controls.grid.replaceChildren(...files.map(file=>card(file)));
    controls.empty.hidden=files.length>0;
    controls.empty.textContent=desktop&&catalogAuth?'授权后可查看有权限访问的设计稿。':busy&&!state.files.length?'正在读取设计稿…':state.phase==='unauthorized'?'连接 Figma 后，添加你有权限访问的设计稿。':state.phase==='unconfigured'?'请先通过顶部“连接 Figma”配置授权。':query?'没有找到匹配的设计稿。':state.phase==='error'?'列表暂不可用，可点击刷新重试。':'添加 Figma 链接，即可在这里打开真实设计稿。';
  }
  function ensureDialog(){
    if(dialog)return;
    dialog=document.createElement('dialog');dialog.className='figma-catalog-dialog';dialog.setAttribute('aria-labelledby','figma-catalog-dialog-title');
    dialog.innerHTML='<form><header><div><h2 id="figma-catalog-dialog-title">添加设计稿或来源</h2><p>粘贴设计稿、团队、项目或文件夹的 Figma 链接。</p></div><button type="button" class="catalog-close" aria-label="关闭">×</button></header><label for="figma-catalog-url">Figma 链接</label><input id="figma-catalog-url" type="url" required autocomplete="off" placeholder="https://www.figma.com/design/…"><p class="catalog-dialog-note">只添加当前账号有权访问的真实文件；来源同步受 Figma 目录权限限制。</p><p class="catalog-dialog-feedback" role="status" aria-live="polite"></p><footer><button type="button" class="catalog-cancel">取消</button><button type="submit" class="catalog-primary">添加设计稿</button></footer></form>';
    document.body.appendChild(dialog);
    const input=dialog.querySelector('input'),form=dialog.querySelector('form'),submit=dialog.querySelector('[type=submit]'),note=dialog.querySelector('[role=status]');
    const close=()=>dialog.close();dialog.querySelector('.catalog-close').onclick=close;dialog.querySelector('.catalog-cancel').onclick=close;
    input.oninput=()=>{note.textContent='';try{submit.textContent=figmaCatalogInput(input.value).kind==='source'?'添加并同步来源':'添加设计稿';}catch{submit.textContent='添加设计稿';}};
    dialog.addEventListener('close',()=>{if(['adding','loading'].includes(latest.phase))store.cancel();input.value='';note.textContent='';input.disabled=false;submit.disabled=false;returnFocus?.focus();});
    form.onsubmit=async event=>{
      event.preventDefault();if(submit.disabled)return;
      note.textContent='正在验证链接与访问权限…';input.disabled=true;submit.disabled=true;
      try{const kind=await store.add(input.value);if(dialog.open){dialog.close();feedback(kind==='source'?'来源已添加；列表仅显示实际有权限读取的设计稿。':'设计稿已添加。');}}
      catch(error){if(dialog.open)note.textContent=error.name==='AbortError'?'连接状态已变化，请检查后重试。':error.status?catalogError(error.status):error.message;}
      finally{input.disabled=false;submit.disabled=false;}
    };
  }
  function mount(next){
    host=next;host.classList.add('astrix-figma-catalog');
    const localSection=localDrafts?'<section class="figma-local-drafts" data-astrix-local-figma-drafts aria-label="本机草稿"><h3 class="figma-catalog-section-title">本机草稿</h3><p class="figma-catalog-notice figma-local-draft-notice" role="status" aria-live="polite"></p><div class="figma-catalog-grid figma-local-draft-grid"></div><p class="figma-catalog-empty figma-local-draft-empty"></p></section>':'';
    const count='<span class="figma-catalog-count"></span>';
    const heading=localDrafts?'<h2>Figma 设计稿</h2>':`<h2>Figma 设计稿 ${count}</h2><p>当前账号可访问的已连接文件</p>`;
    const cloudHeading=localDrafts?`<h3 class="figma-catalog-section-title">账号设计稿 ${count}</h3>`:'';
    host.innerHTML=`<div class="figma-catalog-head"><div class="figma-catalog-heading">${heading}</div><div class="figma-catalog-actions"><input type="search" aria-label="搜索设计稿" placeholder="搜索设计稿"><button type="button" class="catalog-team" hidden>同步来源</button><button type="button" class="catalog-refresh">刷新</button><button type="button" class="catalog-add catalog-primary">添加设计稿</button></div></div>${localSection}<section aria-label="账号设计稿">${cloudHeading}<p class="figma-catalog-notice figma-cloud-catalog-notice" role="status" aria-live="polite"></p><div class="figma-catalog-grid figma-cloud-catalog-grid"></div><p class="figma-catalog-empty figma-cloud-catalog-empty"></p></section>`;
    controls={search:host.querySelector('input'),team:host.querySelector('.catalog-team'),refresh:host.querySelector('.catalog-refresh'),
      add:host.querySelector('.catalog-add'),count:host.querySelector('.figma-catalog-count'),notice:host.querySelector('.figma-cloud-catalog-notice'),
      grid:host.querySelector('.figma-cloud-catalog-grid'),empty:host.querySelector('.figma-cloud-catalog-empty'),
      localNotice:host.querySelector('.figma-local-draft-notice'),localGrid:host.querySelector('.figma-local-draft-grid'),
      localEmpty:host.querySelector('.figma-local-draft-empty')};
    if(desktop){
      const oauthMount=document.createElement('span');
      oauthMount.dataset.astrixFigmaOauthMount='';
      controls.refresh.before(oauthMount);
    }
    if(draft){
      const create=document.createElement('button'),draftNotice=document.createElement('p');
      create.type='button';create.className='catalog-create catalog-primary';
      draftNotice.className='figma-catalog-notice';draftNotice.setAttribute('role','status');draftNotice.setAttribute('aria-live','polite');
      controls.add.classList.remove('catalog-primary');controls.add.before(create);host.querySelector('.figma-catalog-head').after(draftNotice);
      controls.create=create;controls.draftNotice=draftNotice;
      create.onclick=async()=>{
        if(opening||localDrafts?.snapshot().opening)return;
        const opened=await draft.start();
        if(!opened&&active&&home())window.dispatchEvent(new Event('astrix-figma-web-refresh'));
      };
      renderDraft();
    }
    controls.search.oninput=()=>{renderLocalDrafts();render();};
    controls.refresh.onclick=()=>{void localDrafts?.refresh();void store.refresh({force:true});};
    controls.team.onclick=()=>void store.refresh({force:true,team:true});
    controls.add.onclick=()=>{ensureDialog();returnFocus=controls.add;dialog.showModal();dialog.querySelector('input').focus();};
    renderLocalDrafts();void localDrafts?.refresh();
    render();void store.resume();
  }
  function syncDraftRoute(){
    const atHome=active&&isHome();
    if(atHome===wasHome)return;
    wasHome=atHome;
    if(atHome){
      void draft?.restore();
      if(host?.isConnected){void localDrafts?.refresh();void store.resume();}
    }else{
      opening?.controller.abort();opening=null;
      draft?.cancel();
      localDrafts?.suspend();
      if(active)store.suspend();
    }
  }
  function reconcile(){queued=false;syncDraftRoute();if(!active||!isHome())return;const next=document.querySelector('[data-astrix-figma-catalog]');if(next&&next!==host)mount(next);}
  function schedule(){if(!queued){queued=true;requestAnimationFrame(reconcile);}}
  new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true});
  const canRefresh=()=>active&&home()&&host?.isConnected&&!opening&&(!draft||draft.snapshot().phase==='idle');
  const passive=()=>{if(canRefresh())void store.refresh();};
  const returning=()=>{if(canRefresh())void store.resume();};
  addEventListener('astrix-figma-session',event=>{store.setSession(event.detail,{refresh:active&&home()&&Boolean(host?.isConnected)});});
  addEventListener('focus',returning);document.addEventListener('visibilitychange',returning);addEventListener('popstate',()=>{syncDraftRoute();schedule();});
  const poll=setInterval(passive,60000);
  addEventListener('pagehide',()=>{active=false;syncDraftRoute();opening?.controller.abort();opening=null;dialog?.close();store.suspend();});
  addEventListener('pageshow',()=>{active=true;syncDraftRoute();schedule();if(home()&&host?.isConnected)void store.resume();});
  reconcile();
  return {store,refresh:()=>Promise.all([store.refresh({force:true}),localDrafts?.refresh()]),
    dispose(){active=false;clearInterval(poll);store.dispose();opening?.controller.abort();draft?.cancel();localDrafts?.suspend();dialog?.remove();}};
}
