'use strict';
const {getLayout}=require('../../../packages/astrix-workbench/layout.cjs');
const layout=getLayout();
// Real desktop host and recovered M0 shell. Plugin execution uses an explicitly
// named Plugin API fixture, never an authenticated Figma account.
const {app,dialog,session:electronSession}=require('electron');
const {mkdtempSync,rmSync}=require('node:fs'),os=require('node:os');
const fs=require('node:fs/promises'),path=require('node:path');
const checkDraftOpenRecovery=process.argv.includes('--draft-open-recovery');
const checkNativeChatLocator=process.argv.includes('--native-chat-locator');
const checkDraftHandoff=checkDraftOpenRecovery||checkNativeChatLocator||process.argv.includes('--draft-handoff');
const checkMotionPluginOnly=process.argv.includes('--motion-plugin');
const checkMotionBridgeOnly=checkMotionPluginOnly||process.argv.includes('--motion-bridge');
const checkChatWebpOnly=process.argv.includes('--chat-webp-replacement');
const checkChatSvgOnly=process.argv.includes('--chat-svg-import');
const checkChatImageOnly=checkChatWebpOnly||checkChatSvgOnly||process.argv.includes('--chat-image-replacement');
const checkWorkbenchNavigation=process.argv.includes('--workbench-navigation-recovery');
const root=path.resolve(__dirname,'..'),port=checkWorkbenchNavigation?4365:checkChatImageOnly?4364:checkMotionBridgeOnly?4363:checkDraftHandoff?4362:4361,origin='http://127.0.0.1:'+port;
const checkDesignPanelsOnly=process.argv.includes('--design-panels');
const checkStartupRecoveryOnly=process.argv.includes('--workspace-startup-recovery');
const captureScreenshots=!checkDraftHandoff&&!process.argv.includes('--skip-screenshots');
const checkWebCaptureRegion=process.argv.includes('--web-capture-region');
const checkWebCaptureBackground=process.argv.includes('--web-capture-background');
const checkWebCaptureVectors=process.argv.includes('--web-capture-vectors');
const checkWebCaptureWebp=process.argv.includes('--web-capture-responsive-webp');
const checkWebCaptureGif=process.argv.includes('--web-capture-gif');
const checkWebCaptureImages=checkWebCaptureBackground||checkWebCaptureGif||process.argv.includes('--web-capture-images');
const checkPublicWebCapture=checkWebCaptureRegion||checkWebCaptureImages||checkWebCaptureVectors||checkWebCaptureWebp||process.argv.includes('--web-capture');
process.env.M0_LOCAL_PROFILE='real-figma-integration';process.env.M0_LOCAL_PORT=String(port);
process.env.M0_LOCAL_DATA_DIR=path.join(root,'.local-data/real-figma-integration');process.env.M0_LOCAL_WORKSPACE=path.join(process.env.M0_LOCAL_DATA_DIR,'workspace');delete process.env.M0_LOCAL_URL;
const parentTemporary=process.env.ASTRIX_FIGMA_TEST_TEMP_BASE;
const testTemporary=parentTemporary||os.tmpdir();
const draftTestRoot=checkDraftHandoff?mkdtempSync(path.join(testTemporary,'astrix-draft-handoff-')):null;
const motionTestRoot=checkMotionBridgeOnly?mkdtempSync(path.join(testTemporary,'astrix-motion-bridge-')):null;
const imageTestRoot=checkChatImageOnly?mkdtempSync(path.join(testTemporary,'astrix-chat-image-')):null;
const navigationTestRoot=checkWorkbenchNavigation?mkdtempSync(path.join(testTemporary,'astrix-navigation-recovery-')):null;
const isolatedRoot=draftTestRoot||motionTestRoot||imageTestRoot||navigationTestRoot;
if(isolatedRoot){
  Object.assign(process.env,{ASTRIX_PROFILE:checkWorkbenchNavigation?'navigation-recovery':checkChatImageOnly?'chat-image':checkMotionBridgeOnly?'motion-bridge':'draft-handoff',ASTRIX_PORT:String(port),
    ASTRIX_STATE_ROOT:isolatedRoot,ASTRIX_PROFILE_ROOT:path.join(isolatedRoot,'profiles'),ASTRIX_DATA_DIR:path.join(isolatedRoot,'data'),
    ASTRIX_WORKSPACE:path.join(isolatedRoot,'workspace'),ASTRIX_DIAGNOSTICS_DIR:path.join(isolatedRoot,'diagnostics')});
  delete process.env.ASTRIX_URL;
  delete process.env.ASTRIX_INSTANCE_ID;
  if(!parentTemporary)process.once('exit',()=>{
    for(let attempt=1;attempt<=3;attempt++){
      try{
        rmSync(isolatedRoot,{recursive:true,force:true,maxRetries:2,retryDelay:50});
        return;
      }catch(error){
        // Scan again if an Electron helper wrote a file after the first pass.
        if(error.code==='ENOTEMPTY'&&attempt<3)continue;
        console.warn('Could not clean the isolated Figma test directory:',error.message);
        return;
      }
    }
  });
}
const report={mode:checkChatSvgOnly?'isolated-desktop-chat-svg-import':checkChatWebpOnly?'isolated-desktop-chat-webp-replacement':
  checkChatImageOnly?'isolated-desktop-chat-image-replacement':
  checkWorkbenchNavigation?'isolated-desktop-navigation-recovery':
  checkMotionBridgeOnly?'isolated-desktop-motion-and-bridge-fixture':
  checkDraftHandoff?'signed-in-draft-handoff-fixture':'real-website-desktop-and-plugin-api-fixture',
  assertions:{},steps:[]};let win,finishing=false,pump,ui,plugin,fixtureGuestPull;
let closeMotionFixture,motionMcpCalls=0;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await delay(150);}throw Error(label+' timed out');}
const watchdog=setTimeout(()=>finish(false,Error('Real Figma integration exceeded 180 seconds')),180000);
const request=async(route,body,method=body?'POST':'GET')=>{const response=await fetch(origin+route,{method,headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const value=await response.json();if(!response.ok)throw Error(JSON.stringify(value));return value;};
const main=code=>win.webContents.executeJavaScript(code,true);
const frame=code=>main(`document.querySelector('[data-m0-figma-workspace-frame]').contentWindow.eval(${JSON.stringify(code)})`);

async function startMotionFixture(){
  const {createServer}=require('node:http');
  const {randomUUID}=require('node:crypto');
  const {runInNewContext}=require('node:vm');
  const {createWorkbenchApplication}=await import(path.join(layout.webRoot,'server/application.mjs'));
  const instanceId=randomUUID();
  const figmaCodexMcp={async use({fileKey,code,beforeCall}){
    motionMcpCalls++;
    if(checkMotionPluginOnly)throw Error('Official Figma MCP is intentionally unavailable in the direct Bridge test');
    if(!plugin||fileKey!==plugin.figma.fileKey)throw Error('Motion fixture only accepts the paired test file');
    await beforeCall();
    const result=await runInNewContext('(async()=>{'+code+'})()',{figma:plugin.figma});
    return JSON.parse(JSON.stringify(result));
  }};
  const application=createWorkbenchApplication({port,surface:'desktop',instanceId,figmaCodexMcp,
    dataDir:path.join(motionTestRoot,'data'),workspaceRoot:path.join(motionTestRoot,'workspace')});
  const server=createServer((req,res)=>void application.handle(req,res));
  server.on('upgrade',(req,socket)=>{if(!application.handleUpgrade(req,socket))socket.destroy();});
  closeMotionFixture=async()=>{await application.close();server.closeAllConnections();server.close();};
  await new Promise((resolve,reject)=>{
    server.once('error',reject);server.listen(port,'127.0.0.1',resolve);
  });
  process.env.ASTRIX_URL=origin;
  process.env.ASTRIX_INSTANCE_ID=instanceId;
}

function installDraftFixture(){
  const {PARTITION}=require('../desktop/figma-host.cjs');
  const filesURL='https://www.figma.com/files/recent',shortcutURL='https://figma.new/';
  const fileKey='AstrixDraftHandoffFixture001',draftURL=`https://www.figma.com/design/${fileKey}/Astrix-Test-Draft`;
  const blockedKey='AstrixDraftBlockedFixture002',nextKey='AstrixDraftFollowingFixture003';
  const blockedURL='https://www.figma.com/design/'+blockedKey,nextURL='https://www.figma.com/design/'+nextKey;
  const locatorPreviousURL=draftURL+'?viewport=12%2C18%2C1&scaling=contain&mode=design&node-id=0-1';
  const locatorTargetURL=draftURL+'?mode=design&node-id=7-2';
  const drafts=new Map([[draftURL,'draft']]);
  if(checkDraftOpenRecovery){drafts.set(blockedURL,'blocked');drafts.set(nextURL,'following');}
  const requests=[],navigations=[];
  const fixtureCookie={name:'astrix_draft_fixture',value:'signed-in'};
  let partition;
  function observe(_event,contents){
    contents.on('did-start-navigation',details=>{
      if(details.isMainFrame&&!details.isSameDocument&&/^https:\/\/(?:figma\.new|(?:www\.)?figma\.com)\//.test(details.url)){
        navigations.push({url:details.url,id:contents.id});
      }
    });
  }
  app.on('web-contents-created',observe);
  const ready=app.whenReady().then(async()=>{
    partition=electronSession.fromPartition(PARTITION);
    const deny=()=>new Response(null,{status:403});
    electronSession.defaultSession.protocol.handle('https',deny);
    partition.protocol.handle('https',async incoming=>{
      const {method,url}=incoming;
      const locatorRoute=checkNativeChatLocator&&
        (url===locatorPreviousURL?'locator-page':url===locatorTargetURL?'locator-target':null);
      const route=url===filesURL?'files':url===shortcutURL?'shortcut':locatorRoute||drafts.get(url);
      // The fixture intentionally denies everything else in this isolated partition.
      // A bad route must never reach the network or create a real Figma draft.
      if(!route||method!=='GET')return deny();
      // Electron custom protocol requests do not consistently expose cookie
      // headers. Keep the fixture's sign-in state in the isolated cookie jar.
      const signedIn=route!=='shortcut'&&(await partition.cookies.get({url,name:fixtureCookie.name}))
        .some(cookie=>cookie.value===fixtureCookie.value);
      requests.push({route,method,signedIn});
      const headers={'cache-control':'no-store'};
      if(route==='shortcut'){
        const created=[...drafts.keys()][requests.filter(request=>request.route==='shortcut').length-1];
        return created?new Response(null,{status:302,headers:{...headers,location:created}}):deny();
      }
      if(!signedIn)return new Response(null,{status:401,headers});
      // The staging window receives the committed draft first. The ordinary
      // editor reuses an existing view and receives an HTTP failure on open.
      if(route==='blocked'&&requests.filter(request=>request.route===route).length>1)return deny();
      const title=route==='draft'?'Astrix draft handoff fixture':'Figma signed-in fixture';
      // The first result click loads the requested node URL, then the simulated
      // editor replaces it with the previous page after startup.
      const resetLocator=route==='locator-target'&&requests.filter(request=>request.route===route).length===1;
      const html=`<!doctype html><meta charset="utf-8"><title>${title}</title>
        <link rel="icon" href="data:,"><main data-draft-fixture="${route}">${title}</main>
        ${resetLocator?`<script>addEventListener('load',()=>setTimeout(()=>history.replaceState(null,'',${JSON.stringify(locatorPreviousURL)}),280))</script>`:''}`;
      return new Response(html,{headers:{...headers,'content-type':'text/html; charset=utf-8'}});
    });
    await partition.cookies.set({url:filesURL,...fixtureCookie,path:'/',
      secure:true,httpOnly:true,sameSite:'lax'});
  });
  return {ready,shortcutURL,draftURL,fileKey,blockedKey,nextKey,nextURL,locatorPreviousURL,locatorTargetURL,
    requests,navigations,usesPartition:contents=>contents.session===partition};
}
const draftFixture=checkDraftHandoff?installDraftFixture():null;
if(draftFixture){
  report.draftFixture={requests:draftFixture.requests,navigations:draftFixture.navigations};
  draftFixture.ready.catch(error=>void finish(false,error));
}

async function checkDraftCreationHandoff(){
  await draftFixture.ready;
  const {shortcutURL,draftURL,fileKey,requests,navigations,usesPartition}=draftFixture;
  await until(()=>main(`(()=>{
    const button=document.querySelector('.catalog-create');
    return document.getElementById('astrix-figma-web-status')?.dataset.state==='connected'&&
      button?.offsetWidth>0&&!button.disabled&&button.textContent.trim()==='新建设计稿';
  })()`),'Signed-in Figma fixture and the Home new draft button',15000);
  const host=win.figmaHost;
  report.assertions.homeHadNoFigmaEditor=Boolean(host&&!host.view);
  if(!report.assertions.homeHadNoFigmaEditor)throw Error('Expected a fresh Workbench without an attached Figma editor');
  await main(`document.querySelector('.catalog-create').click();true`);
  const route=await until(()=>{
    const url=new URL(win.webContents.getURL());
    return url.pathname==='/aicode-v2'&&url.searchParams.get('autoOpenFigma')==='true'&&url;
  },'Home creates and opens the Figma draft',18000).catch(async error=>{
    const notice=await main(`document.querySelector('.catalog-create')?.parentElement.parentElement.nextElementSibling?.textContent||''`);
    throw Error(error.message+(notice?' '+notice:''));
  });
  const projectId=route.searchParams.get('id');
  report.projectId=projectId;
  const binding=await request('/__local/figma/workspace?projectId='+encodeURIComponent(projectId||''));
  report.assertions.draftBoundToActualDesignRoute=Boolean(projectId&&route.searchParams.get('mode')==='spark'&&
    String(binding.projectId)===projectId&&binding.fileKey===fileKey&&binding.url===draftURL);
  const remote=await until(async()=>{
    const contents=host.view?.webContents;
    if(!host.status().visible||host.status().projectId!==projectId||!contents||contents.isLoadingMainFrame()||
      contents.getURL()!==draftURL)return null;
    const rendered=await contents.executeJavaScript(`document.querySelector('[data-draft-fixture]')?.dataset.draftFixture==='draft'`);
    return rendered?contents:null;
  },'Astrix displays the committed fixture draft in Design',18000);
  const started=navigations.filter(navigation=>navigation.url===shortcutURL);
  report.draftFixture.adoptedContentsId=remote.id;
  report.assertions.draftReusesStagedContents=started.length===1&&started[0].id===remote.id;
  report.assertions.draftOnlyOneTopLevelLoad=requests.filter(request=>request.route==='shortcut').length===1&&
    requests.filter(request=>request.route==='draft').length===1;
  report.assertions.draftReusesSignedInPartition=usesPartition(remote)&&requests.some(request=>request.route==='files'&&request.signedIn)&&
    requests.some(request=>request.route==='draft'&&request.signedIn)&&
    navigations.every(navigation=>navigation.url===shortcutURL||navigation.url===draftURL);
  const {sessionId}=await request('/api/session/v2/create',{projectId,title:'Astrix 本机草稿回归'});
  const historyMarker='Astrix Local Draft Resume Marker';
  await request('/api/message/create',{sessionId,messageRole:'user',messageContent:historyMarker});
  const initialProjects=await request('/api/project/v2/list');
  await main(`void window.open(${JSON.stringify(origin+'/home')}, '_blank')`);
  await until(()=>win.webContents.getURL()===origin+'/home'&&!win.webContents.isLoadingMainFrame(),'Return to Astrix Home');
  try{
    await until(()=>main(`(()=>{
      const card=[...document.querySelectorAll('.catalog-native-draft')]
        .find(item=>item.dataset.draftProjectId===${JSON.stringify(projectId)});
      return card?.offsetWidth>0&&!card.disabled&&card.textContent.includes('本机草稿');
    })()`),'The original local draft is listed independently of OAuth',15000);
    await main(`[...document.querySelectorAll('.catalog-native-draft')]
      .find(item=>item.dataset.draftProjectId===${JSON.stringify(projectId)}).click()`);
    await until(()=>win.webContents.getURL()!==origin+'/home','The local draft card opens a Design project',12000);
  }catch(error){
    const notice=await main("document.querySelector('.figma-local-draft-notice')?.textContent||''");
    throw Error(error.message+(notice?' '+notice:''));
  }
  await until(()=>main(`document.body.innerText.includes(${JSON.stringify(historyMarker)})`),'The existing chat message reappears in Design',15000);
  const opened=new URL(win.webContents.getURL());
  await until(()=>host.status().projectId===projectId&&host.status().visible&&host.view?.webContents.getURL()===draftURL,
    'The same native Figma file is visible after resuming the local draft',15000);
  const finalProjects=await request('/api/project/v2/list');
  report.assertions.localDraftReopensOriginalChat=opened.pathname==='/aicode-v2'&&opened.searchParams.get('id')===projectId&&
    opened.searchParams.get('autoOpenFigma')==='true'&&opened.searchParams.get('sessionId')===sessionId;
  report.assertions.localDraftDoesNotCreateAnotherProject=finalProjects.length===initialProjects.length&&
    finalProjects.some(project=>String(project.id)===projectId&&project.latestSessionId===sessionId)&&
    requests.filter(request=>request.route==='shortcut').length===1;
  if(!Object.values(report.assertions).every(Boolean))throw Error('A Figma draft handoff assertion failed');
}

async function checkFailedDraftOpenRecovery(){
  const host=win.figmaHost,{blockedKey,nextKey,nextURL,requests}=draftFixture;
  async function startNewDraft(){
    await main(`void window.open(${JSON.stringify(origin+'/home')}, '_blank')`);
    await until(()=>win.webContents.getURL()===origin+'/home'&&!win.webContents.isLoadingMainFrame(),'Return to Astrix Home');
    await until(()=>main(`(()=>{
      const button=document.querySelector('.catalog-create');
      return button?.offsetWidth>0&&!button.disabled&&button.textContent.trim()==='新建设计稿';
    })()`),'The Home button is available for another new draft',15000);
    const listed=await request('/__local/figma/workspace/drafts');
    await main("document.querySelector('.catalog-create').click()");
    return listed.drafts;
  }
  await startNewDraft();
  const failedProject=await until(()=>{
    const state=host.status();
    return state.fileKey===blockedKey&&state.error?.includes('HTTP 403')&&state.projectId;
  },'Simulate a Figma failure after the new draft was saved locally',15000);
  const beforeNext=await startNewDraft();
  await until(()=>host.status().fileKey===nextKey&&host.status().visible&&host.view?.webContents.getURL()===nextURL,
    'A new, distinct Figma draft opens after the previous failure',15000);
  const afterNext=(await request('/__local/figma/workspace/drafts')).drafts;
  report.assertions.failedDraftRemainsInLocalCatalog=beforeNext.some(entry=>entry.fileKey===blockedKey&&entry.projectId===failedProject)&&
    afterNext.some(entry=>entry.fileKey===blockedKey&&entry.projectId===failedProject);
  report.assertions.persistedFailureDoesNotBlockNewDraft=afterNext.length===beforeNext.length+1&&
    afterNext.some(entry=>entry.fileKey===nextKey&&entry.projectId===host.status().projectId)&&
    requests.filter(request=>request.route==='shortcut').length===3;
  if(!Object.values(report.assertions).every(Boolean))throw Error('A Figma draft recovery assertion failed');
}

async function checkNativeChatResultLocator(){
  const {fileKey,locatorPreviousURL,locatorTargetURL,requests}=draftFixture,{projectId}=report;
  const workspacePath='/__local/figma/workspace?projectId='+encodeURIComponent(projectId);
  // The draft fixture has no MCP account. Match the real inspection endpoint
  // using the actually persisted local binding, without bypassing the locator,
  // navigation IPC, local storage or either renderer's context validation.
  await frame(`(()=>{
    const workspacePath=${JSON.stringify(workspacePath)},upstream=window.fetch.bind(window);
    const trace=window.fixtureNativeLocator={reads:[],writes:[],hosts:[]};
    addEventListener('message',event=>{
      if(event.origin!==location.origin||event.source!==parent||event.data?.source!=='m0-local-figma-parent'||
        event.data.type!=='host-status')return;
      const {url,visible,loading}=event.data.payload;
      trace.hosts.push({url,visible,loading});
    });
    window.fetch=async(input,options={})=>{
      const url=new URL(input,location.href);
      if(url.pathname==='/__local/figma/workspace'&&options.method==='PUT'){
        trace.writes.push(JSON.parse(options.body).url);
      }
      if(url.pathname!=='/__local/figma/native-agent')return upstream(input,options);
      const id=url.searchParams.get('nodeId');
      trace.reads.push(id);
      const binding=await upstream(workspacePath,{signal:options.signal}).then(response=>response.json());
      if(new URL(binding.url).searchParams.get('node-id')?.replaceAll('-',':')!==id)
        return Response.json({available:false});
      const page=id==='0:1';
      return Response.json({available:true,context:{source:'native-link',projectId:binding.projectId,
        fileKey:binding.fileKey,url:binding.url,pageId:'0:1',targetKind:page?'page':'selection',
        pageName:'Fixture page',targetNodeIds:page?[]:[id],nodes:page?[]:[{id,name:'Fixture result',type:'TEXT'}]}});
    };
    document.getElementById('file-url').value=${JSON.stringify(locatorPreviousURL)};
    document.getElementById('open-form').requestSubmit();
  })()`);
  const chatTarget=()=>main('window.__astrixFigmaChatContext()');
  await until(async()=>(await chatTarget())?.targetKind==='page','Previous page verified and attached to the composer',10000);
  await main(`(()=>{
    const child=document.querySelector('[data-m0-figma-workspace-frame]').contentWindow;
    window.fixtureNativeLocatorTargets=[];
    addEventListener('message',event=>{
      if(event.origin===location.origin&&event.source===child&&event.data?.source==='m0-local-figma'&&event.data.type==='context'){
        window.fixtureNativeLocatorTargets.push(...(event.data.payload.targetNodeIds||[]));
      }
    });
  })()`);
  const clickReference=()=>main(`(()=>{
    const [reference]=window.__astrixFigmaResultReferences([{name:'local-figma-result',value:{
      projectId:${JSON.stringify(projectId)},fileKey:${JSON.stringify(fileKey)},source:'native-link',
      nodes:[{id:'7:2',name:'Fixture result'}],
    }}]);
    if(!reference)throw Error('Missing fixture chat result');
    window.__astrixFocusFigmaReference(reference);
  })()`);
  const trace=()=>frame('window.fixtureNativeLocator');
  await clickReference();
  await until(()=>frame(`(()=>{
    const notice=document.getElementById('notice');
    return !notice.hidden&&notice.textContent.includes('Figma 未定位到该图层');
  })()`),'Report when Figma returns to the original page instead of locating the result',10000);
  await until(async()=>(await chatTarget())?.targetKind==='page','Original page restored in chat after the failed locator',10000);
  const failed=await trace(),firstBinding=await request(workspacePath),composerTargets=await main('window.fixtureNativeLocatorTargets');
  const unanchored=new URL(locatorPreviousURL);
  unanchored.searchParams.delete('node-id');
  report.assertions.nativeLocatorReleasesPreviousAnchor=
    failed.writes.includes(unanchored.href)&&failed.writes.at(-1)===locatorPreviousURL;
  report.assertions.nativeLocatorWithholdsRemappedResult=firstBinding.url===locatorPreviousURL&&
    failed.hosts.some(host=>host.url===locatorTargetURL&&host.visible&&!host.loading)&&
    !failed.writes.some(url=>new URL(url).searchParams.get('node-id')==='7-2')&&failed.reads.every(id=>id==='0:1')&&
    !composerTargets.includes('7:2');
  if(!report.assertions.nativeLocatorWithholdsRemappedResult||!report.assertions.nativeLocatorReleasesPreviousAnchor)
    console.log('Unconfirmed locator trace: '+JSON.stringify({binding:firstBinding.url,...failed,composerTargets}));

  await clickReference();
  const exact=await until(async()=>{
    const target=await chatTarget();
    return target?.targetNodeIds?.join()==='7:2'?target:null;
  },'Stable exact node is verified and attached to the composer',10000);
  const succeeded=await trace(),finalBinding=await request(workspacePath);
  report.assertions.nativeLocatorConfirmsStableResult=exact.url===locatorTargetURL&&finalBinding.url===locatorTargetURL&&
    succeeded.writes.filter(url=>url===locatorTargetURL).length===1&&
    succeeded.reads.filter(id=>id==='7:2').length===1&&
    requests.filter(request=>request.route==='locator-target'&&request.signedIn).length===2;
  if(!Object.values(report.assertions).every(Boolean))throw Error('A native chat-result locator assertion failed');
}

const designPanels=()=>frame(`(()=>{
  const visible=element=>Boolean(element?.offsetWidth&&element.offsetHeight);
  const skills=document.getElementById('design-skills-panel');
  const catalog=skills?.querySelector('iframe');
  return {
    layersVisible:visible(document.getElementById('design-layers-panel')),
    skillsVisible:visible(skills),
    catalogSrc:catalog?.getAttribute('src')||null,
    catalogReady:catalog?.contentDocument?.readyState==='complete'&&Boolean(catalog.contentDocument.querySelector('#list .item')),
  };
})()`);
async function checkDesignPanelSwitch(host,remote){
  await until(()=>host.visible&&host.view.getVisible(),'Layers view visible before switching');
  const selection=()=>frame(`(()=>{
    const {projectId,fileKey,sessionId,online,selection}=window.m0FigmaWorkspace.getStatus();
    return {projectId,fileKey,sessionId,online,revision:selection?.revision,nodeIds:selection?.nodes.map(node=>node.id)};
  })()`);
  const before=await selection();
  const initial=await designPanels();
  report.assertions.designLayersDefault=initial.layersVisible&&!initial.skillsVisible&&!initial.catalogSrc;

  await frame(`document.getElementById('design-panel-skills').click()`);
  const skills=await until(async()=>{
    const panels=await designPanels();
    return panels.skillsVisible&&!panels.layersVisible&&!host.visible&&!host.view.getVisible()&&panels.catalogReady?panels:null;
  },'Skills catalog visible while native Figma is suspended');
  report.assertions.designSkillsCatalog=skills.catalogSrc==='/__local/skills?embedded=1';

  await frame(`document.getElementById('design-panel-layers').click()`);
  await until(async()=>{
    const panels=await designPanels();
    return host.visible&&host.view.getVisible()&&panels.layersVisible&&!panels.skillsVisible;
  },'Layers and native Figma resume after Skills');
  const after=await selection();
  report.assertions.designLayersRestored=host.view.webContents===remote&&before.online&&before.nodeIds?.length>0&&JSON.stringify(after)===JSON.stringify(before);
}
function selectFixtureLayers(nodes) {
  plugin.page.selection = nodes;
  plugin.figma.ui.postMessage({type:'selection-snapshot', snapshot:plugin.snapshot()});
}

function useStyledWebCaptureFixture({animatedGif=false}={}){
  const url='https://example.com/astrix-styled-capture/';
  const stylesheet=new URL('layout.css',url).href;
  const image=animatedGif?'https://storage.googleapis.com/downloads.webmproject.org/webp/images/dancing-banana.gif':
    'https://www.w3.org/Graphics/PNG/png_48.png';
  const contentType=animatedGif?'image/gif':'image/png';
  const title='Astrix Styled Capture Fixture';
  const heading='Astrix editable heading';
  const html=`<!doctype html><title>${title}</title><link rel="stylesheet" href="layout.css">
    ${Array.from({length:4},(_,index)=>`<img class="suppressed" src="placeholder-${index}.png" width="24" height="24">`).join('')}
    <section id="featured" aria-label="Image card"><h1>${heading}</h1></section>`;
  const css=`body{margin:0}.suppressed{display:none}
    #featured{width:320px;height:160px;background:#eef2ff url("${image}") center / cover no-repeat}
    h1{margin:0;padding:24px;font-size:24px;color:#182a44}`;
  const calls=[];
  const fetchUnmodified=global.fetch;
  global.fetch=(input,options)=>{
    const route=new URL(input instanceof Request?input.url:input);
    const part=route.origin===origin&&route.pathname.match(/^\/__local\/figma\/web-capture\/(document|stylesheets|images)$/)?.[1];
    if(!part||typeof options?.body!=='string')return fetchUnmodified(input,options);
    const body=JSON.parse(options.body);
    if(body.url!==url)return fetchUnmodified(input,options);
    calls.push({part,urls:body.urls,...(animatedGif&&part==='images'&&{includeGif:body.includeGif})});
    if(part==='document')return Promise.resolve(Response.json({url,html}));
    if(part==='stylesheets')return Promise.resolve(Response.json({stylesheets:[{url:stylesheet,css}],skipped:0}));
    // The image request exercises the real local service and public origin.
    return fetchUnmodified(input,options);
  };
  return {url,stylesheet,image,contentType,animatedGif,calls,title,heading,restore:()=>{global.fetch=fetchUnmodified;}};
}

async function checkEditableWebCapture(fixture) {
  const startingNodes=new Set(plugin.page.children.map(node=>node.id));
  const toolbarOpened=await main(`(() => {
    const button=document.querySelector('.figma-web-capture-btn,button[aria-label="网页捕获"]');
    if(!button?.offsetWidth)return false;
    button.click();
    return true;
  })()`);
  if(!toolbarOpened)await frame("document.getElementById('open-web-capture').click()");
  await until(()=>frame("document.getElementById('figma-web-capture-dialog').open"),'The design workbench opens the editable web capture dialog');
  if(checkWebCaptureImages)await until(()=>frame("!document.getElementById('figma-web-capture-images').disabled&&document.getElementById('figma-web-capture-images').checked"),
    'The paired Bridge enables the webpage image option');
  const address=fixture?.url||(checkWebCaptureImages?'https://www.w3.org/Graphics/PNG/':'https://example.com/');
  await frame(`(() => {
    const url=document.getElementById('figma-web-capture-url');
    url.value=${JSON.stringify(address)};
    url.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('figma-web-capture-form').requestSubmit();
  })()`);
  const ready=await until(async()=>{
    const status=await frame(`(() => ({
      enabled:!document.getElementById('figma-web-capture-import').disabled,
      feedback:document.getElementById('figma-web-capture-feedback').textContent,
      texts:[...document.querySelectorAll('#figma-web-capture-viewport [data-text]')].map(element=>element.textContent),
      images:[...document.querySelectorAll('#figma-web-capture-viewport img')].filter(element=>element.naturalWidth>0).map(element=>element.src),
      title:document.getElementById('figma-web-capture-page-title').textContent,
    }))()`);
    return status.enabled&&(!checkWebCaptureImages||status.images.length)?status:null;
  },'Public test page preview is ready for an explicit import',35000).catch(async error=>{
    throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
  });
  report.assertions.publicCapturePreviewWithoutWrite=(fixture
    ? ready.images.length===1&&ready.title===fixture.title&&ready.texts.includes(fixture.heading)
    : checkWebCaptureImages?ready.images.length>0&&/PNG|Portable Network Graphics/i.test(ready.title)
    : ready.texts.some(text=>text.includes('documentation'))&&ready.title==='Example Domain')&&plugin.page.children.length===startingNodes.size;
  if(fixture){
    report.assertions.publicCaptureUsesStyledImageCandidates=JSON.stringify(fixture.calls)===JSON.stringify([
      {part:'document'},
      {part:'stylesheets',urls:[fixture.stylesheet]},
      {part:'images',urls:[fixture.image],...(fixture.animatedGif&&{includeGif:true})},
    ]);
  }
  let region;
  if(checkWebCaptureRegion){
    region=await frame(`(() => {
      document.getElementById('figma-web-capture-region-mode').click();
      const zoom=document.getElementById('figma-web-capture-zoom');
      zoom.value='1';zoom.dispatchEvent(new Event('change',{bubbles:true}));
      const preview=document.getElementById('figma-web-capture-viewport');
      const layer=${checkWebCaptureImages}?preview.querySelector('img'):
        [...preview.querySelectorAll('[data-text]')].find(node=>node.textContent.includes('documentation'));
      if(!layer)return null;
      const stage=preview.firstElementChild.getBoundingClientRect(),box=layer.getBoundingClientRect();
      const region={x:Math.ceil(box.left-stage.left+box.width/3),y:Math.floor(box.top-stage.top),
        width:Math.max(1,Math.floor(box.width/2)),height:Math.max(1,Math.floor(box.height))};
      for(const [field,value] of Object.entries(region)){
        const input=document.getElementById('figma-web-capture-region-'+field);
        input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));
      }
      document.getElementById('figma-web-capture-region-preview').click();
      return region;
    })()`);
    if(!region)throw Error('No visible target layer in the public preview');
    await until(()=>frame("!document.getElementById('figma-web-capture-region-output').hidden&&!document.getElementById('figma-web-capture-import').disabled"),
      'The server confirms the webpage region preview',15000).catch(async error=>{
      throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
    });
    report.assertions.publicCaptureRegionPreviewWithoutWrite=await frame(`document.getElementById('figma-web-capture-region-meta').textContent.includes(${JSON.stringify(`${region.width} × ${region.height}`)})`)&&
      plugin.page.children.length===startingNodes.size;
  }
  await frame("document.getElementById('figma-web-capture-import').click()");
  await until(()=>frame("!document.getElementById('figma-web-capture-locate').hidden"),'Web capture obtains a confirmed layout receipt',15000).catch(async error=>{
    throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
  });
  const root=plugin.page.children.find(node=>!startingNodes.has(node.id));
  const children=root?[...root.children]:[];
  const imported=[];
  while(children.length){const node=children.shift();imported.push(node);children.push(...(node.children||[]));}
  const raster=imported.find(node=>node.type==='RECTANGLE'&&node.fills?.some(paint=>paint.type==='IMAGE'));
  const text=imported.find(node=>node.type==='TEXT'&&node.characters.includes(fixture?.heading||'documentation')&&ready.texts.includes(node.characters));
  report.assertions.publicCaptureRealEditableLayers=root?.type==='FRAME'&&root.parent===plugin.page&&
    Boolean(checkWebCaptureImages?raster:text)&&
    plugin.page.children.length===startingNodes.size+1;
  if(checkWebCaptureImages){
    const paint=raster?.fills.find(paint=>paint.type==='IMAGE');
    const applied=plugin.imageCreations.find(image=>image.hash===paint?.imageHash);
    report.assertions.publicCaptureRasterMatchesPreview=Boolean(applied)&&
      ready.images.includes('data:'+(fixture?.contentType||'image/png')+';base64,'+applied.bytes.toString('base64'));
    if(fixture?.animatedGif){
      const {createHash}=require('node:crypto');
      report.assertions.publicCaptureGifKeepsOriginalAnimation=Boolean(applied)&&
        createHash('sha256').update(applied.bytes).digest('hex')==='6139c5b6d89c7485273e504717c4156a3259997380522567d138d91e4bca24fd';
    }
    if(fixture){
      report.assertions.publicCaptureBackgroundKeepsEditableText=Boolean(raster&&text)&&paint.scaleMode==='FILL'&&
        raster.parent===text.parent&&raster.parent.children.indexOf(raster)<raster.parent.children.indexOf(text);
    }
  }
  if(region){
    const clippedLayer=checkWebCaptureImages?raster:text;
    let relativeX=0;
    for(let node=clippedLayer;node&&node!==root;node=node.parent)relativeX+=node.x;
    report.assertions.publicCaptureRegionClipsGeometry=root?.clipsContent===true&&root.width===region.width&&
      root.height===region.height&&relativeX<0&&clippedLayer?.width>region.width;
  }
  await frame("document.getElementById('figma-web-capture-locate').click()");
  await until(()=>plugin.page.selection[0]?.id===root?.id,'Correct imported Figma frame is selected');
  report.assertions.publicCaptureLocateMatchesReceipt=Boolean(root)&&plugin.page.selection[0].id===root.id;
  console.log('Step: public page capture imported '+imported.length+' editable child layers through the paired fixture');
}

async function checkEditableSvgCapture(){
  const url='https://example.com/astrix-svg-fixture/';
  const cdn='https://cdn.simpleicons.org/git/ee5522';
  const html=`<!doctype html><title>Astrix SVG fixture</title><style>
    body{margin:0} main{width:420px;height:225px;position:relative;background:#edeff8}
    h1{margin:0;padding:14px 48px;font-size:18px}
    .icon{position:absolute;top:62px;display:block;object-fit:contain}
  </style><main><h1>Editable SVG beside text</h1>
    <svg class="icon" style="left:20px;color:#42269b" aria-label="Inline mark" width="96" height="72" viewBox="0 0 24 24"><g>
      <path fill="currentColor" d="M 1 18 L 12 2 L 23 18 Z"/><circle fill="#ffd92f" cx="12" cy="16" r="3"/>
    </g></svg>
    <img class="icon" style="left:160px" src="${cdn}" alt="CDN mark" width="110" height="72">
  </main>`;
  const upstream=global.fetch,calls=[];
  global.fetch=(input,options)=>{
    const route=new URL(input instanceof Request?input.url:input);
    if(route.origin!==origin||typeof options?.body!=='string')return upstream(input,options);
    const part=route.pathname.match(/^\/__local\/figma\/web-capture\/(document|images)$/)?.[1];
    if(!part)return upstream(input,options);
    const body=JSON.parse(options.body);
    if(body.url!==url)return upstream(input,options);
    calls.push({part,...body});
    return part==='document'?Promise.resolve(Response.json({url,html})):upstream(input,options);
  };
  const start=new Set(plugin.page.children.map(node=>node.id));
  try{
    await frame("document.getElementById('open-web-capture').click()");
    await until(()=>frame("document.getElementById('figma-web-capture-dialog').open&&document.getElementById('figma-web-capture-images').checked"),
      'SVG capability enables the existing media control');
    await frame(`(()=>{
      const field=document.getElementById('figma-web-capture-url');
      field.value=${JSON.stringify(url)};field.dispatchEvent(new Event('input',{bubbles:true}));
      document.getElementById('figma-web-capture-form').requestSubmit();
    })()`);
    const svgReady=await until(()=>frame(`(()=>{
      if(document.getElementById('figma-web-capture-import').disabled)return false;
      const preview=document.getElementById('figma-web-capture-viewport');
      const images=[...preview.querySelectorAll('img')].filter(el=>el.naturalWidth>0);
      return images.length===2&&images.every(image=>image.src.startsWith('data:image/svg+xml'))&&
        [...preview.querySelectorAll('[data-text]')].some(node=>node.textContent.includes('Editable SVG beside text'));
    })()`),'Inline and real CDN SVG previews appear without contacting original URLs from Chromium',35000).catch(async error=>{
      throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
    });
    report.assertions.svgPreviewUsesSafeOfflineVectors=svgReady&&plugin.page.children.length===start.size&&
      calls[1]?.part==='images'&&calls[1].includeVectors===true&&calls[1].urls.join()===cdn;

    const bounds={x:44,y:10,width:240,height:150};
    await frame(`(()=>{
      document.getElementById('figma-web-capture-region-mode').click();
      for(const [key,value] of Object.entries(${JSON.stringify(bounds)})){
        const input=document.getElementById('figma-web-capture-region-'+key);
        input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));
      }
      document.getElementById('figma-web-capture-region-preview').click();
    })()`);
    await until(()=>frame("!document.getElementById('figma-web-capture-region-output').hidden&&!document.getElementById('figma-web-capture-import').disabled"),
      'A clipped SVG preview is available');
    await frame("document.getElementById('figma-web-capture-import').click()");
    await until(()=>frame("!document.getElementById('figma-web-capture-locate').hidden"),
      'Figma confirms the editable SVG receipt',15000).catch(async error=>{
      throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
    });
    const imported=plugin.page.children.find(node=>!start.has(node.id));
    const walk=node=>[node,...(node.children||[]).flatMap(walk)];
    const children=imported?walk(imported):[];
    const inline=children.find(node=>node.name==='Inline mark'),external=children.find(node=>node.name==='CDN mark');
    const vectors=node=>node?walk(node).filter(item=>item.type==='VECTOR'):[];
    let inlineX=0;
    for(let node=inline;node&&node!==imported;node=node.parent)inlineX+=node.x;
    report.assertions.svgImportKeepsEditableChildren=vectors(inline).length>0&&vectors(external).length>0&&
      children.some(node=>node.type==='TEXT'&&node.characters.includes('Editable SVG beside text'));
    report.assertions.svgRegionRetainsClippingAndRelativePosition=imported?.clipsContent===true&&imported.width===bounds.width&&
      imported.height===bounds.height&&inlineX<0&&plugin.page.children.length===start.size+1;
    await frame("document.getElementById('figma-web-capture-locate').click()");
    await until(()=>plugin.page.selection[0]?.id===imported?.id,'SVG import result locates its exact Figma frame');
    report.assertions.svgImportLocatorVerified=Boolean(imported);
    console.log('Step: inline and public CDN SVG imported as clipped editable Figma vectors');
  }finally{
    global.fetch=upstream;
  }
}
async function checkResponsiveWebpCapture(){
  const url='https://example.com/astrix-responsive-webp/';
  const small='https://www.gstatic.com/webp/gallery3/1_webp_ll.webp';
  const large='https://www.gstatic.com/webp/gallery/1.webp';
  const html=`<!doctype html><title>Astrix responsive WebP fixture</title>
    <main><h1>Responsive image beside editable text</h1>
      <img alt="Responsive WebP" style="display:block;object-fit:contain" width="320" height="220"
        sizes="(max-width:700px) 120px, 1000px" srcset="${small} 400w, ${large} 550w">
    </main>`;
  const upstream=global.fetch,imageRequests=[];
  global.fetch=(input,options)=>{
    const route=new URL(input instanceof Request?input.url:input);
    if(route.origin!==origin||typeof options?.body!=='string')return upstream(input,options);
    const part=route.pathname.match(/^\/__local\/figma\/web-capture\/(document|images)$/)?.[1];
    if(!part)return upstream(input,options);
    const body=JSON.parse(options.body);
    if(body.url!==url)return upstream(input,options);
    if(part==='document')return Promise.resolve(Response.json({url,html}));
    imageRequests.push(body.urls);
    return upstream(input,options);
  };
  const startingNodes=new Set(plugin.page.children.map(node=>node.id));
  const startingImages=plugin.imageCreations.length;
  try{
    await frame("document.getElementById('open-web-capture').click()");
    await until(()=>frame("document.getElementById('figma-web-capture-dialog').open&&document.getElementById('figma-web-capture-images').checked"),
      'The paired Bridge enables the capture image option');
    async function previewAt(width){
      await frame(`(()=>{
        for(const [id,value] of [['url',${JSON.stringify(url)}],['width',${width}]]){
          const field=document.getElementById('figma-web-capture-'+id);
          field.value=String(value);field.dispatchEvent(new Event('input',{bubbles:true}));
        }
        document.getElementById('figma-web-capture-form').requestSubmit();
      })()`);
      return until(()=>frame(`(()=>{
        const image=document.querySelector('#figma-web-capture-viewport img');
        if(document.getElementById('figma-web-capture-import').disabled||!image?.naturalWidth)return null;
        return {src:image.src,width:image.naturalWidth,height:image.naturalHeight};
      })()`),'Responsive WebP capture preview at '+width+'px',35000).catch(async error=>{
        throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
      });
    }
    const wide=await previewAt(1000);
    const narrow=await previewAt(420);
    report.assertions.responsiveCaptureOnlyDownloadsChosenSources=JSON.stringify(imageRequests)===JSON.stringify([[large],[small]]);
    report.assertions.responsiveCapturePreviewsNormalizedRastersWithoutWrite=
      wide.src.startsWith('data:image/png;base64,')&&narrow.src.startsWith('data:image/png;base64,')&&wide.src!==narrow.src&&
      wide.width<=550&&wide.height<=368&&narrow.width<=400&&narrow.height<=301&&
      plugin.page.children.length===startingNodes.size&&plugin.imageCreations.length===startingImages;
    report.responsiveCaptureSources={imageRequests,wide:[wide.width,wide.height],narrow:[narrow.width,narrow.height]};
    await frame("document.getElementById('figma-web-capture-import').click()");
    await until(()=>frame("!document.getElementById('figma-web-capture-locate').hidden"),
      'The paired plugin confirms the image import',15000).catch(async error=>{
      throw Error(error.message+' '+await frame("document.getElementById('figma-web-capture-feedback').textContent"));
    });
    const root=plugin.page.children.find(node=>!startingNodes.has(node.id));
    const walk=node=>[node,...(node.children||[]).flatMap(walk)];
    const layers=root?walk(root):[];
    const image=layers.find(node=>node.name==='Responsive WebP'&&node.type==='RECTANGLE');
    const hash=image?.fills?.find(paint=>paint.type==='IMAGE')?.imageHash;
    const imported=plugin.imageCreations.slice(startingImages).find(asset=>asset.hash===hash);
    report.assertions.responsiveCaptureWritesPreviewPngAndEditableText=root?.type==='FRAME'&&Boolean(imported)&&
      narrow.src==='data:image/png;base64,'+imported.bytes.toString('base64')&&
      layers.some(node=>node.type==='TEXT'&&node.characters==='Responsive image beside editable text')&&
      plugin.page.children.length===startingNodes.size+1;
    await frame("document.getElementById('figma-web-capture-locate').click()");
    await until(()=>root&&plugin.page.selection[0]?.id===root.id,'Responsive image import locates its exact frame');
    report.assertions.responsiveCaptureLocatorVerified=Boolean(root);
    console.log('Step: previewed public WebP at two widths and confirmed the paired plugin receipt');
  }finally{
    global.fetch=upstream;
  }
}
async function checkChatSelection() {
  const chips = () => main(`[...document.querySelectorAll('.astrix-figma-chip')].map(chip => chip.textContent)`);
  await until(async()=> (await chips()).includes(plugin.text.name), 'Figma text layer appears in the chat composer');
  report.assertions.chatSelectionChip = await main(`document.querySelector('.rich-textarea-placeholder')?.textContent.includes('所选图层')`);
  selectFixtureLayers([plugin.frame]);
  await until(async()=> (await chips()).join() === plugin.frame.name, 'Figma frame replaces the previous chat chip');
  const frameTarget = await main('window.__astrixFigmaChatContext()');
  selectFixtureLayers([]);
  await until(async()=> (await chips()).length === 0 &&
    await main(`document.querySelector('.astrix-figma-selection-label')?.textContent.includes('当前 Figma 页面')`), 'Clearing Figma selection switches chat to the current page');
  const pageTarget = await main('window.__astrixFigmaChatContext()');
  report.assertions.chatUsesPageWithoutSelection = pageTarget?.targetKind==='page' &&
    pageTarget.pageId===plugin.page.id && pageTarget.fileKey===plugin.figma.fileKey &&
    pageTarget.sessionId===frameTarget.sessionId && pageTarget.selectionRevision>frameTarget.selectionRevision &&
    pageTarget.targetNodeIds.length===0 && pageTarget.references.length===0;
  selectFixtureLayers([plugin.text]);
  await until(async()=> (await chips()).join() === plugin.text.name, 'Text layer reselected');
  const textTarget = await main('window.__astrixFigmaChatContext()');
  report.assertions.chatSelectionRevision = frameTarget.targetKind==='selection' && textTarget.targetKind==='selection' &&
    frameTarget.targetNodeIds.join()===plugin.frame.id && textTarget.targetNodeIds.join()===plugin.text.id &&
    textTarget.selectionRevision>pageTarget.selectionRevision;
}
async function checkAssetAndPrototype() {
  const expectedPNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  const originalExport = plugin.text.exportAsync.bind(plugin.text);
  plugin.text.exportAsync = async settings => settings.format === 'PNG' ? new Uint8Array(expectedPNG) : originalExport(settings);
  selectFixtureLayers([plugin.text]);
  await until(async()=>await frame("!document.getElementById('export-figma-assets').disabled")&&
    await main(`window.__astrixFigmaChatContext()?.targetNodeIds.includes(${JSON.stringify(plugin.text.id)})`),
    'Asset export available for the selected layer');
  await frame("document.getElementById('export-figma-assets').click()");
  await until(()=>frame("document.getElementById('figma-assets-dialog').open"),'Asset download dialog');
  await frame(`(() => {
    const create=document.createElement.bind(document);
    const createURL=URL.createObjectURL.bind(URL);
    let exportedBlob;
    URL.createObjectURL=blob=>{exportedBlob=blob;return createURL(blob);};
    document.createElement=(name,...options)=>{
      const node=create(name,...options);
      if(name==='a')node.click=()=>{
        document.createElement=create;
        URL.createObjectURL=createURL;
        window.fixtureAssetDownload=exportedBlob.arrayBuffer().then(bytes=>({
          name:node.download,
          type:exportedBlob.type,
          bytes:Array.from(new Uint8Array(bytes))
        }));
      };
      return node;
    };
    document.getElementById('export-figma-png').click();
  })()`);
  const downloaded=await until(()=>frame('window.fixtureAssetDownload'),'PNG download contains fixture bytes');
  report.assertions.selectedLayerPNG=downloaded.name===plugin.text.name+'.png'&&
    downloaded.type==='image/png'&&Buffer.from(downloaded.bytes).equals(expectedPNG);
  await until(()=>frame("!document.getElementById('figma-assets-dialog').open"),'PNG download closes its dialog');
  console.log('Step: selected fixture layer exported to a valid PNG');

  await frame("document.getElementById('edit-selection').click()");
  await until(()=>frame("document.getElementById('edit-dialog').open&&!document.getElementById('prototype-actions').hidden"),
    'Prototype editing available for the supported selected layer');
  await frame("document.getElementById('prototype-actions').open=true");
  const destination=JSON.stringify(plugin.frame.id);
  await until(()=>frame(`[...document.getElementById('prototype-destination').options].some(option=>option.value===${destination})`),
    'Prototype panel lists the actual same-page destination');
  await frame(`(() => {
    const target=document.getElementById('prototype-destination');
    target.value=${destination};
    target.dispatchEvent(new Event('change',{bubbles:true}));
    document.getElementById('prototype-apply').click();
  })()`);
  await until(()=>frame("document.getElementById('prototype-feedback').textContent.includes('Figma 已确认写入点击跳转')"),
    'Prototype panel shows verified writeback');
  report.assertions.selectedLayerPrototype=plugin.text.reactions.some(reaction=>
    reaction.trigger?.type==='ON_CLICK'&&reaction.actions?.some(action=>
      action.type==='NODE'&&action.navigation==='NAVIGATE'&&action.destinationId===plugin.frame.id));
  await frame(`(() => {
    const action=document.getElementById('prototype-action');
    action.value='OVERLAY';
    action.dispatchEvent(new Event('change',{bubbles:true}));
    document.getElementById('prototype-apply').click();
  })()`);
  await until(()=>frame("document.getElementById('prototype-feedback').textContent.includes('Figma 已确认写入打开浮层')"),
    'Overlay action confirmed by Figma');
  report.assertions.selectedLayerOverlay=plugin.text.reactions.some(reaction=>reaction.actions?.some(action=>
    action.type==='NODE'&&action.navigation==='OVERLAY'&&action.destinationId===plugin.frame.id));
  await frame(`(() => {
    const action=document.getElementById('prototype-action');
    action.value='BACK';
    action.dispatchEvent(new Event('change',{bubbles:true}));
    document.getElementById('prototype-apply').click();
  })()`);
  await until(()=>frame("document.getElementById('prototype-feedback').textContent.includes('Figma 已确认写入返回上一屏')"),
    'Back action confirmed by Figma');
  report.assertions.selectedLayerBack=plugin.text.reactions.some(reaction=>reaction.actions?.some(action=>action.type==='BACK'));

  const oldNote='先确认输入框的状态';
  const newNote='输入无效时显示错误提示';
  plugin.text.annotations=[{label:oldNote}];
  await frame("document.getElementById('annotation-actions').open=true");
  await until(()=>frame(`document.getElementById('annotation-list').textContent.includes(${JSON.stringify(oldNote)})`),
    'Existing Figma annotation is shown in the panel');
  await frame(`(() => {
    const input=document.getElementById('annotation-label');
    input.value=${JSON.stringify(newNote)};
    input.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('annotation-append').click();
  })()`);
  await until(()=>frame("document.getElementById('annotation-feedback').textContent.includes('Figma 已确认添加标注')"),
    'Annotation append is confirmed by Figma');
  report.assertions.selectedLayerAnnotation=plugin.text.annotations.map(note=>note.label).join('|')===oldNote+'|'+newNote;
  await frame("document.getElementById('edit-dialog').close()");
  console.log('Step: paired fixture received navigation, overlay, back and native annotation');
}
function findOwnWorker(){
  const {execFileSync}=require('node:child_process');
  const serverEntry=path.join(layout.webRoot,'server','index.mjs');
  const rows=execFileSync('/bin/ps',['-axww','-o','pid=,ppid=,command='],{encoding:'utf8'}).split('\n');
  const candidates=rows.map(line=>line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(row=>
    row&&Number(row[2])===process.pid&&row[3].endsWith(' '+serverEntry));
  return candidates.length===1?Number(candidates[0][1]):null;
}

async function checkBridgeMotion(host){
  const source=plugin.text;
  const second={...source,id:'1:3',name:'Second motion layer'};
  plugin.nodes.set(second.id,second);
  plugin.frame.appendChild(second);
  plugin.enableMotion(second);
  const timeline=plugin.motionTimeline;
  if(checkMotionPluginOnly){
    const applyTrack=source.applyManualKeyframeTrack;
    source.applyManualKeyframeTrack=function(field,track){
      applyTrack.call(this,field,track);
      // Exercise the case where Figma also publishes a changed selection snapshot.
      this.opacity=0.75;
    };
  }
  const guest=host.view?.webContents;
  const initialText=source.characters;
  const tracked=id=>main(`window.__astrixFigmaChatContext()?.targetNodeIds.join()==='${id}'`);
  const standaloneURL=host.status().url;
  const open=()=>frame("document.getElementById('open-figma-motion').click()");
  const close=()=>frame(`new Promise((resolve,reject)=>{
    const dialog=document.getElementById('figma-motion-dialog');
    if(!dialog.open){reject(Error('Expected an open motion panel'));return;}
    dialog.addEventListener('close',()=>resolve(true),{once:true});
    dialog.close();
  })`);
  const apply=()=>frame("document.getElementById('figma-motion-apply').click()");
  const applyReady=()=>frame(`document.getElementById('figma-motion-dialog').open&&
    Boolean(document.getElementById('figma-motion-preset').value)&&
    !document.getElementById('figma-motion-apply').disabled`);
  await until(async()=>await tracked(source.id)&&await frame(`(() => {
    const status=window.m0FigmaWorkspace.getStatus();
    return status.online&&Boolean(status.selection.nodes[0]?.supports?.motion)===${checkMotionPluginOnly}&&
      !document.getElementById('open-figma-motion').disabled;
  })()`),'Astrix chat and Motion see the same paired layer');
  const originalRevision=await frame('window.m0FigmaWorkspace.getStatus().selection.revision');
  await open();
  await until(applyReady,'Motion inspects the live Bridge selection');
  await apply();
  await until(()=>frame("document.getElementById('figma-motion-feedback').textContent.includes('Figma 已确认写入')"),
    'Motion panel has the native keyframe readback');
  report.assertions.bridgeMotionAppliesToLiveSelection=
    plugin.documentWrites.motion===1&&
    source.manualKeyframeTracks.OPACITY?.keyframes.at(-1)?.timelinePosition===0.45&&
    timeline.duration===0.45&&source.characters===initialText&&Object.keys(second.manualKeyframeTracks).length===0;

  if(checkMotionPluginOnly){
    await until(()=>frame(`window.m0FigmaWorkspace.getStatus().selection.revision===${originalRevision+1}&&
      !document.getElementById('figma-motion-name').disabled`),'Verified motion receipt synchronizes the successor selection');
    report.assertions.bridgeMotionCanCollectFromSuccessor=true;
  }
  const preview='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC';
  await frame(`(() => {
    document.querySelector('.motion-save').open=true;
    const name=document.getElementById('figma-motion-name');
    name.value='Bridge Motion Fixture';
    name.dispatchEvent(new Event('input',{bubbles:true}));
    const transfer=new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(${JSON.stringify(preview)}),s=>s.charCodeAt(0))],
      'motion.png',{type:'image/png'}));
    document.getElementById('figma-motion-preview-file').files=transfer.files;
    document.getElementById('figma-motion-save').click();
  })()`);
  await until(()=>frame("document.getElementById('figma-motion-feedback').textContent.includes('已保存预设')"),
    'Collects native keyframes and the preview without changing the paired layer');
  selectFixtureLayers([second]);
  await until(async()=>await tracked(second.id)&&!await applyReady(),'Changing a Bridge selection invalidates the old panel');
  await close();
  await until(()=>host.status().visible&&host.view?.webContents===guest,'Closing the old panel resumes the same Figma editor');
  await open();
  await until(applyReady,'Motion reads the second paired layer');
  await frame(`(() => {
    const search=document.getElementById('figma-motion-search');
    search.value='Bridge Motion Fixture';
    search.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await until(()=>frame(`document.getElementById('figma-motion-preview-image').naturalWidth>0&&
    document.getElementById('figma-motion-preset').selectedOptions[0]?.textContent==='Bridge Motion Fixture'`),
    'Reloaded project preset retains its preview for reuse');
  await apply();
  await until(()=>frame("document.getElementById('figma-motion-feedback').textContent.includes('Figma 已确认写入')"),
    'Collected preset is applied and read back on the second paired layer');
  report.assertions.bridgeMotionReusesPresetOnSecondSelection=
    plugin.documentWrites.motion===2&&
    second.manualKeyframeTracks.OPACITY?.keyframes.at(-1)?.timelinePosition===0.45;
  await close();
  await until(()=>host.status().visible&&host.view?.webContents===guest,'Motion modal returns to the same Figma editor');
  report.assertions.bridgeMotionPreservesCanvasAndChat=host.status().url===standaloneURL&&await tracked(second.id);
  report.assertions.motionUsedExpectedTransport=checkMotionPluginOnly?motionMcpCalls===0&&plugin.undos===2:motionMcpCalls>0;
  console.log('Step: native motion readback and collected preset reuse both followed the shared Bridge selection');
}

async function checkDesktopRecovery(){
  const backend=findOwnWorker();
  if(!backend)throw Error('Could not identify this isolated Electron process’s own API worker');
  const owner=win.webContents,host=win.figmaHost;
  const before=await request('/__local/health');
  const draft='隔离验收未发送输入';
  await request('/__local/model',{mode:'demo',allowFigmaWriteTools:true},'PUT');
  await frame('window.fixturePreviousWorkspace=true;location.reload()');
  await until(()=>frame(`!window.fixturePreviousWorkspace&&
    window.m0FigmaWorkspace?.getStatus().phase==='ready'&&window.m0FigmaWorkspace.getStatus().aiWrite===true`),
    'Reloaded workspace has the previous write setting');
  await frame(`(() => {
    window.fixtureWorkspaceServicePhases=[];
    addEventListener('message',event=>{
      if(event.data?.source==='m0-local-figma-parent'&&event.data.type==='service-status'){
        window.fixtureWorkspaceServicePhases.push(event.data.payload.state);
      }
    });
  })()`);
  await request('/__local/model',{mode:'demo',allowFigmaWriteTools:false},'PUT');
  await main(`(() => {
    window.fixtureServicePhases=[];
    window.m0LocalDesktop.onServiceStatus(status=>window.fixtureServicePhases.push(status.state));
    document.querySelector('.input-box[contenteditable]').textContent=${JSON.stringify(draft)};
  })()`);
  process.kill(backend,'SIGTERM');
  await until(()=>main("window.fixtureServicePhases.includes('recovering')"),'The desktop notifies the current renderer of backend recovery');
  await until(async()=>{
    const worker=findOwnWorker();
    return worker&&worker!==backend&&await main("window.fixtureServicePhases.at(-1)==='ready'");
  },'The same desktop session gets a new API worker');
  const after=await request('/__local/health');
  report.assertions.backendRecoveryRetainsWindow=before.instanceId===after.instanceId&&win.webContents===owner&&win.figmaHost===host&&
    await main(`document.querySelector('.input-box[contenteditable]').textContent===${JSON.stringify(draft)}`);
  await main("document.querySelector('.input-box[contenteditable]').textContent=''");
  selectFixtureLayers([plugin.text]);
  await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds.includes(${JSON.stringify(plugin.text.id)})`),
    'Bridge selection becomes usable again after backend recovery');
  report.assertions.backendRecoveryRestoresSelection=true;
  try{
    await until(()=>frame("document.getElementById('ai-status').textContent==='聊天写入未开启'"),
      'The restored workspace reads the current write setting without a reload',6000);
  }catch(error){
    const diagnostics=await frame(`({
      phases:window.fixtureWorkspaceServicePhases, label:document.getElementById('ai-status').textContent
    })`);
    const currentSetting=await request('/__local/model').then(model=>model.allowFigmaWriteTools);
    throw Error(error.message+' '+JSON.stringify({...diagnostics,currentSetting}),{cause:error});
  }
  report.assertions.backendRecoveryRefreshesWriteSettings=await frame(`window.m0FigmaWorkspace.getStatus().aiWrite===false&&
    window.fixtureWorkspaceServicePhases?.includes('recovering')&&window.fixtureWorkspaceServicePhases.at(-1)==='ready'`);
  console.log('Step: owned backend recovered with its window, unsent input and paired selection');
}
async function checkWorkspaceStartupRecovery(){
  const worker=findOwnWorker();
  if(!worker)throw Error('Could not identify the isolated API worker for the startup test');
  const owner=win.webContents,host=win.figmaHost,guest=host.view?.webContents;
  const target=host.status();
  if(!guest||target.fileKey!==plugin.figma.fileKey||target.loading||target.error)throw Error('The test draft is not ready');
  const draft='画布模块断开期间保留的输入';
  const filter={urls:[origin+'/figma-workspace.js']};
  const network=owner.session.webRequest;
  let moduleRequests=0;
  network.onBeforeRequest(filter,(_details,callback)=>callback({cancel:++moduleRequests===1}));
  try{
    await main(`(() => {
      window.fixtureStartupFrame=document.querySelector('[data-m0-figma-workspace-frame]');
      window.fixtureStartupPhases=[];
      window.m0LocalDesktop.onServiceStatus(status=>window.fixtureStartupPhases.push(status.state));
      document.querySelector('.input-box[contenteditable]').textContent=${JSON.stringify(draft)};
    })()`);
    await frame('location.reload()');
    await until(async()=>moduleRequests===1&&await frame(`document.readyState==='complete'&&
      Boolean(document.getElementById('figma-native-host'))&&!window.m0FigmaWorkspace`),
      'Workspace HTML loads but startup JavaScript fails');
    process.kill(worker,'SIGTERM');
    await until(()=>main(`window.fixtureStartupPhases.includes('recovering')&&
      window.fixtureStartupPhases.at(-1)==='ready'`),'API recovers after the isolated module load failure');
    await until(()=>frame(`window.m0FigmaWorkspace?.getStatus().phase==='ready'&&
      window.m0FigmaWorkspace.getStatus().online`),'Incomplete workspace reloads and restores its Bridge selection',8000);
    await until(()=>host.status().visible&&host.status().fileKey===target.fileKey,'Same native Figma document is displayed');
    report.assertions.workspaceStartupRecoversOnce=moduleRequests===2;
    report.assertions.workspaceStartupPreservesEditor=win.webContents===owner&&host.view?.webContents===guest&&
      host.status().url===target.url&&await main(`window.fixtureStartupFrame===document.querySelector('[data-m0-figma-workspace-frame]')&&
        document.querySelector('.input-box[contenteditable]').textContent===${JSON.stringify(draft)}`);
    await main("document.querySelector('.input-box[contenteditable]').textContent=''");
    console.log('Step: incomplete workspace restarted once, preserving the draft and the open Figma editor');
  }finally{
    network.onBeforeRequest(filter,null);
  }
}
async function checkFigmaRendererRecovery(host){
  await until(()=>host.visible&&host.view?.webContents&&!host.loading,'Figma workspace is ready for the isolated renderer recovery test');
  const owner=win.webContents;
  const original=host.view.webContents;
  const target=host.status();
  if(target.fileKey!==plugin.figma.fileKey||!original.getOSProcessId()||original.getOSProcessId()===owner.getOSProcessId())
    throw Error('The isolated Figma test must own a separate renderer for its fixture file');
  const deliver=host.onStatus;
  const phases=[];
  host.onStatus=status=>{phases.push(status);deliver(status);};
  try{
    original.forcefullyCrashRenderer();
    await until(()=>host.view?.webContents&&host.view.webContents!==original&&phases.some(status=>status.recovering),
      'Crashed Figma renderer is recreated');
    report.assertions.figmaRendererRecoversSameTarget=host.status().url===target.url&&
      host.status().projectId===target.projectId&&win.webContents===owner&&host.view.webContents.session===host.session;
  }finally{host.onStatus=deliver;}
  console.log('Step: isolated Figma renderer restarted on the same draft without replacing the workbench');
}
async function checkAbortedWorkbenchNavigation(host){
  const owner=win.webContents;
  const ownerURL=owner.getURL(),view=host.view,guestURL=view?.webContents.getURL();
  const draft='切换页面失败后保留的聊天草稿';
  const inputSelector='.input-box[contenteditable]';
  const network=owner.session.webRequest;
  const showErrorBox=dialog.showErrorBox;
  const permitTestUnload=event=>event.preventDefault();
  let navigationError;
  await main(`document.querySelector(${JSON.stringify(inputSelector)}).textContent=${JSON.stringify(draft)}`);
  dialog.showErrorBox=(title,message)=>{
    if(title==='页面尚未切换')navigationError=message;
    else showErrorBox(title,message);
  };
  owner.on('will-prevent-unload',permitTestUnload);
  try{
    for(const queued of [false,true]){
      const destination=origin+'/__fixture_owner_navigation/'+(queued?'queued':'direct');
      const filter={urls:[origin+'/__fixture_owner_navigation/*']};
      let allowRequest,pendingLoad,loadError;
      network.onBeforeRequest(filter,(details,callback)=>{
        if(details.url===destination)allowRequest=callback;
        else callback({});
      });
      try{
        if(queued){
          await main(`void window.open(${JSON.stringify(destination)},'_blank')`);
        }else{
          pendingLoad=owner.loadURL(destination).then(()=>null,error=>{loadError=error;return error;});
        }
        try{
          await until(()=>allowRequest&&!host.status().visible,'Main-frame navigation hides the original native Figma view',7000);
        }catch(error){
          throw Error(error.message+' '+JSON.stringify({queued,held:Boolean(allowRequest),visible:host.status().visible,
            loading:owner.isLoadingMainFrame(),loadError:loadError?.message,navigationError}),{cause:error});
        }
        owner.stop();
        await until(()=>!owner.isLoadingMainFrame(),'The withheld main-frame request stops',6000);
        allowRequest({});
        allowRequest=null;
        if(queued){
          await until(()=>navigationError,'Astrix finishes its local navigation request',6000);
        }else await pendingLoad;
        if(owner.getURL()!==ownerURL)throw Error('The withheld main-frame navigation unexpectedly committed');
        await until(()=>host.status().visible&&win.contentView.children.includes(view),
          'Aborted navigation reattaches the existing native Figma view',6000);
        const sameWorkspace=owner.getURL()===ownerURL&&host.view===view&&view.webContents.getURL()===guestURL&&
          await main(`document.querySelector(${JSON.stringify(inputSelector)}).textContent===${JSON.stringify(draft)}`);
        report.assertions[queued?'abortedAstrixNavigationRetainsFigmaAndChat':'abortedMainNavigationRetainsFigmaAndChat']=sameWorkspace;
      }finally{
        allowRequest?.({});
        network.onBeforeRequest(filter,null);
      }
    }
  }finally{
    owner.removeListener('will-prevent-unload',permitTestUnload);
    dialog.showErrorBox=showErrorBox;
    if(owner.getURL()===ownerURL)await main(`document.querySelector(${JSON.stringify(inputSelector)}).textContent=''`);
  }
  console.log('Step: canceled main and Astrix navigation retained the native Figma canvas and unsent chat');
}
async function checkAuthorshipHeatmap(generated,title,authorshipQuery){
  selectFixtureLayers([generated]);
  await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds.join()===${JSON.stringify(generated.id)}`),
    'The parent frame is selected before heatmap navigation');
  const context=await main('window.__astrixFigmaChatContext()');
  const path='/__local/figma/authorship/heatmap?'+new URLSearchParams({projectId:context.projectId});
  const beforeWriteCount=plugin.undos;
  const heatmap=await request(path,{target:{...context,source:'bridge'},scope:'page'});
  const row=heatmap.nodes.find(node=>node.id===title.id);
  report.assertions.heatmapUsesConfirmedLayerGeometry=row?.actions.includes('create')&&
    row.x===generated.x+title.x&&row.y===generated.y+title.y&&heatmap.anchors.some(node=>node.id===plugin.frame.id)&&
    heatmap.nodes.some(node=>node.id===plugin.text.id&&node.actions.includes('edit'))&&
    !heatmap.nodes.some(node=>node.id===plugin.frame.id)&&plugin.page.selection[0]?.id===generated.id;
  const open=()=>frame("document.getElementById('open-figma-heatmap').click()");
  const marker=`[...document.querySelectorAll('.heatmap-marker')].find(button=>button.getAttribute('aria-label').includes(${JSON.stringify('('+title.id+')')}))`;
  const ready=()=>until(()=>frame('Boolean('+marker+')'),'The confirmed chat layer is drawn at its heatmap location')
    .catch(async error=>{throw Error(error.message+' '+await frame("document.getElementById('figma-heatmap-feedback').textContent"));});
  await open();
  await ready();
  await frame("document.getElementById('figma-heatmap-clear').click()");
  const cleared=await frame("document.getElementById('figma-heatmap-result').hidden");
  const saved=await request('/__local/figma/authorship?'+authorshipQuery);
  report.assertions.clearingHeatmapKeepsWrites=cleared&&saved.nodes.some(node=>node.id===title.id)&&plugin.undos===beforeWriteCount;
  await frame("document.getElementById('figma-heatmap-refresh').click()");
  await ready();
  await frame('('+marker+').click()');
  await until(()=>plugin.page.selection[0]?.id===title.id,'The heatmap selects the exact generated layer');
  await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds.join()===${JSON.stringify(title.id)}`),
    'The workbench receives the new selection before reopening the heatmap');
  report.assertions.heatmapLocatesLayerWithoutWriting=plugin.undos===beforeWriteCount&&
    await frame("!document.getElementById('figma-heatmap-dialog').open");
  console.log('Step: AI heatmap drew and located the layer from the confirmed chat write');
}
async function checkManualAndEditorHeatmap(){
  selectFixtureLayers([plugin.text]);
  const targetId=plugin.text.id;
  const getTarget=()=>main('window.__astrixFigmaChatContext()');
  const target=await until(async()=>{
    const value=await getTarget();
    return value?.targetNodeIds.join()===targetId?value:null;
  },'The manual form shows the exact selected layer');
  const query=new URLSearchParams({projectId:target.projectId,fileKey:target.fileKey});
  const activityURL='/__local/figma/authorship?'+query;
  const previous=await request(activityURL);
  await frame("document.getElementById('edit-selection').click()");
  await until(()=>frame("document.getElementById('edit-dialog').open"),'The manual edit dialog opens');
  await frame(`document.getElementById('text-value').value='Astrix manual provenance fixture';document.getElementById('apply-text').click()`);
  await until(()=>plugin.text.characters==='Astrix manual provenance fixture'&&
    frame("!window.m0FigmaWorkspace.getStatus().commandBusy&&document.getElementById('command-result').textContent.includes('actualChangedNodeIds')"),
    'The UI mutation receives a verified change rather than recording its request');
  await frame("document.getElementById('edit-dialog').close()");
  const beforeUndoCount=plugin.undos;
  plugin.frame.x+=36;
  plugin.emitNodeChanges([{type:'PROPERTY_CHANGE',id:plugin.frame.id,node:plugin.frame,properties:['x']}]);
  const after=await request(activityURL);
  report.assertions.manualAndObservedChangesPreserveAiHistory=JSON.stringify(after)===JSON.stringify(previous);
  const mapURL='/__local/figma/authorship/heatmap?'+new URLSearchParams({projectId:target.projectId});
  const readMap=async scope=>{
    const active=await getTarget();
    return request(mapURL,{scope,target:{...active,source:'bridge'}});
  };
  const page=await readMap('page');
  const manual=page.nodes.find(node=>node.id===targetId);
  const observed=page.nodes.find(node=>node.id===plugin.frame.id);
  const selection=await readMap('selection');
  report.assertions.manualMutationHasDistinctHeatmapSource=manual?.operation==='manual'&&
    manual.actions.includes('manual')&&!manual.actions.includes('activity');
  report.assertions.editorActivityObservesCurrentGeometryAndScope=page.activityAvailable&&observed?.x===plugin.frame.x&&
    observed.actions.join()==='activity'&&selection.nodes.every(node=>node.id!==plugin.frame.id)&&plugin.undos===beforeUndoCount;

  await until(()=>frame(`(()=>{
    const dialog=document.getElementById('figma-heatmap-dialog');
    if(!dialog.open){document.getElementById('open-figma-heatmap').click();return false;}
    return !document.getElementById('figma-heatmap-result').hidden;
  })()`),'The heatmap receives the page activity and manual receipt');
  const filter=value=>frame(`(()=>{
    const input=document.getElementById('figma-heatmap-filter');
    input.value=${JSON.stringify(value)};
    input.dispatchEvent(new Event('change',{bubbles:true}));
    return [...document.querySelectorAll('#figma-heatmap-list li')].map(node=>({
      action:node.dataset.action,label:node.querySelector('button').getAttribute('aria-label')
    }));
  })()`);
  const manualRows=await filter('manual'),activityRows=await filter('activity');
  report.assertions.manualEditorActivityFiltersShowTheirOwnLayers=manualRows.length===1&&manualRows[0].action==='manual'&&
    manualRows[0].label.includes('('+targetId+')')&&activityRows.length===1&&activityRows[0].action==='activity'&&
    activityRows[0].label.includes('('+plugin.frame.id+')');
  await frame("document.getElementById('figma-heatmap-dialog').close()");
  console.log('Step: manual mutation and editor observation stayed separate from AI writes');
}
async function useFixtureGuestPull(contents){
  // Only the synthetic guest is made a transport. The real Figma account
  // and app page have no script injected into them by the feature or test.
  const isolatedFrame=`<script>addEventListener('message',async e=>{
    const port=e.ports[0],{url,authorization}=e.data;
    try{
      const r=await fetch(url,{headers:{authorization}});
      port.postMessage({status:r.status,value:await r.json()});
    }catch(error){port.postMessage({error:error.message});}
  })<\/script>`;
  await contents.executeJavaScript(`new Promise(resolve=>{
    const frame=document.createElement('iframe');
    frame.id='fixture-plugin-transport';
    frame.setAttribute('sandbox','allow-scripts');
    frame.onload=resolve;
    frame.srcdoc=${JSON.stringify(isolatedFrame)};
    document.body.append(frame);
  })`);
  return async (url,options)=>{
    const input={url:String(url),authorization:options.headers.authorization};
    const result=await contents.executeJavaScript(`new Promise((resolve,reject)=>{
      const channel=new MessageChannel();
      const timer=setTimeout(()=>reject(Error('Fixture plugin transport timed out')),2500);
      channel.port1.onmessage=event=>{clearTimeout(timer);channel.port1.close();resolve(event.data);};
      document.getElementById('fixture-plugin-transport').contentWindow.postMessage(${JSON.stringify(input)},'*',[channel.port2]);
    })`);
    if(result.error)throw Error(result.error);
    return Response.json(result.value,{status:result.status});
  };
}
async function checkNativeAuthorshipHeatmap(generated){
  const host=win.figmaHost,contents=host.view.webContents;
  await until(()=>host.heatmapHost()?.visible,'The paired fixture is visible before opening the native heatmap');
  const show=()=>frame("document.getElementById('figma-heatmap-show-on-canvas').click()");
  await until(()=>frame(`(()=>{
    const dialog=document.getElementById('figma-heatmap-dialog');
    if(!dialog.open){document.getElementById('open-figma-heatmap').click();return false;}
    const show=document.getElementById('figma-heatmap-show-on-canvas');
    return !document.getElementById('figma-heatmap-result').hidden&&!show.disabled&&!show.hidden;
  })()`),'The confirmed fixture layers can be requested on the embedded canvas',10000).catch(async error=>{
    throw Error(error.message+' '+await frame("document.getElementById('figma-heatmap-feedback').textContent"));
  });
  await show();
  await until(()=>host.heatmap.request?.status?.pending===true,'An external fixture session is awaiting embedded ownership',5000)
    .catch(async error=>{
      const feedback=await frame("document.getElementById('figma-canvas-heatmap-status').textContent");
      throw Error(error.message+' '+feedback+' '+JSON.stringify({host:host.heatmapHost(),overlay:host.heatmap.overlay.status()}));
    });
  report.assertions.nativeHeatmapRejectsUnobservedSession=host.heatmap.pulls.size===0&&host.heatmap.overlay.status().visible===false;
  await until(()=>host.heatmapHost()?.visible,'The fixture canvas resumes after opening the native heatmap');
  fixtureGuestPull=await useFixtureGuestPull(contents);
  try{
    await until(()=>host.heatmap.overlay.status().visible,'The exact embedded plugin pull enables the transparent heatmap',12000)
      .catch(error=>{throw Error(error.message+' '+JSON.stringify(host.heatmap.request?.status)+' '+(ui.log||''));});
    const banner=()=>frame("document.getElementById('figma-canvas-heatmap-status').dataset.state");
    await until(async()=>(await banner())==='active','An active native heatmap is shown in the workbench');
    const alphaAt=(x,y)=>{
      const overlay=win.getChildWindows().find(child=>child.webContents.getTitle()==='Astrix Heatmap');
      return overlay?.webContents.executeJavaScriptInIsolatedWorld(1126,[{code:`(()=>{
        const canvas=document.querySelector('canvas'),box=canvas.getBoundingClientRect();
        return canvas.getContext('2d').getImageData(
          Math.floor(${x}*canvas.width/box.width),Math.floor(${y}*canvas.height/box.height),1,1).data[3];
      })()`}],false)??0;
    };
    const created=host.heatmap.request.viewport;
    const beforeWrites=plugin.undos;
    const sampleX=(generated.x-30)*2+180,sampleY=(generated.y-40)*2+8;
    const beforeAlpha=await alphaAt(sampleX,sampleY);
    plugin.figma.viewport.zoom=2;
    plugin.figma.viewport.bounds={x:30,y:40,width:440,height:310};
    plugin.figma.ui.getPosition=()=>({windowSpace:{x:20,y:30},canvasSpace:{x:30,y:40}});
    await until(()=>host.heatmap.request?.viewport?.zoom===2&&host.heatmap.overlay.status().visible,
      'The native overlay receives same-page zoom and pan updates');
    await until(async()=>(await alphaAt(sampleX,sampleY))>0,'The overlay paints at the projected native canvas coordinate');
    report.assertions.nativeHeatmapPaintsProjectedPosition=beforeAlpha===0;
    report.assertions.nativeHeatmapFollowsViewport=created.zoom!==2&&host.heatmap.request.viewport.bounds.x===30&&plugin.undos===beforeWrites;
    await frame(`(()=>{
      const filter=document.getElementById('figma-canvas-heatmap-filter');
      filter.value='edit';filter.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await until(()=>host.heatmap.request?.filter==='edit'&&host.heatmap.overlay.status().count===1,
      'Switching to edits keeps the confirmed text edit and hides created-only layers');
    report.assertions.nativeHeatmapSeparatesEditAndCreate=(await alphaAt(sampleX,sampleY))===0;
    await frame("document.getElementById('figma-canvas-heatmap-clear').click()");
    await until(()=>!host.heatmap.request&&host.heatmap.overlay.status().visible===false,'Clearing the heatmap releases native overlay tracking');
    report.assertions.nativeHeatmapClearsWithoutDocumentWrite=plugin.undos===beforeWrites;
    console.log('Step: native click-through overlay tracked the paired guest and released its read loop');
  }finally{
    fixtureGuestPull=null;
  }
}
async function checkChatWrite(sessionId) {
  const {createServer} = require('node:http');
  const frameName = plugin.frame.name;
  const requests = [];
  const layoutName = 'ASTRIX GENERATED LAYOUT';
  const layoutText = 'ASTRIX GENERATED TEXT';
  const layout = {nodes:[
    {type:'FRAME',name:layoutName,x:60,y:80,width:420,height:240,fill:'#EEF2FF'},
    {type:'TEXT',name:'Layout title',parentIndex:0,text:layoutText,x:24,y:24,fontSize:24},
  ]};
  let layoutTools;
  let replacement = '';
  let askForReplacement=false;
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const receipt = body.messages.find(message => message.role === 'tool');
    const canWrite = body.tools?.some(tool => tool.function.name === 'figma_update_nodes');
    let message;
    if (body.messages[0].content.includes('需求预检器')) {
      const verdict=askForReplacement?{ready:false,questions:[{id:'replacement',prompt:'请输入要写入的文字',required:true}]}:
        {ready:true,questions:[]};
      askForReplacement=false;
      message = {role:'assistant',content:JSON.stringify(verdict)};
    } else if (receipt) {
      const confirmed = receipt.content.includes('"acknowledged":true');
      message = {role:'assistant',content:confirmed
        ? replacement===layoutName?'已收到 Figma 布局生成回执。':'已收到 Figma 写入回执。'
        : '写入未确认。'};
    } else if (replacement===layoutName) {
      layoutTools = body.tools?.map(tool=>tool.function.name)||[];
      message = layoutTools.includes('figma_create_layout')
        ? {role:'assistant',content:null,tool_calls:[{id:'layout',type:'function',function:{
          name:'figma_create_layout',arguments:JSON.stringify(layout)
        }}]}
        : {role:'assistant',content:'当前未开放布局生成。'};
    } else if (!canWrite) {
      message = {role:'assistant',content:'当前模式只读。'};
    } else {
      message = {role:'assistant',content:null,tool_calls:[{id:'write',type:'function',function:{
        name:'figma_update_nodes',arguments:JSON.stringify({updates:[{nodeId:plugin.text.id,text:replacement}]})
      }}]};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  async function send(mode,text,prompt='把当前选中的文字图层内容精确改为 '+text+'。'){
    replacement=text;
    await main(`(() => {
      localStorage.setItem('m0-figma-permission-mode',${JSON.stringify(mode)});
      dispatchEvent(new CustomEvent('m0-figma-permission-mode-change',{detail:{mode:${JSON.stringify(mode)}}}));
      const field=document.querySelector('.input-box[contenteditable]');
      field.focus();
      document.execCommand('insertText',false,${JSON.stringify(prompt)});
    })()`);
    await main(`document.querySelector('.input-box[contenteditable]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`);
  }
  const chatHas = text => main(`document.body.innerText.includes(${JSON.stringify(text)})`);
  const consent = () => main("Boolean(document.querySelector('.astrix-figma-approval'))");
  const answer = approved => main(`document.querySelector('.astrix-figma-approval button:${approved?'last-child':'first-child'}').click()`);
  try {
    await request('/__local/model',{mode:'compatible',provider:'openai',engine:'local',workflow:'single',
      baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',model:'figma-chat-fixture',
      allowFigmaWriteTools:true},'PUT');
    await frame('location.reload()');
    await until(async()=>await frame('window.m0FigmaWorkspace?.getStatus().aiWrite===true') &&
      await main(`window.__astrixFigmaChatContext()?.targetNodeIds.includes(${JSON.stringify(plugin.text.id)})`),
      'Workspace reflects the fixture model and restores the selected layer');
    const original = plugin.text.characters;
    await send('deny','ASTRIX READ ONLY');
    await until(()=>chatHas('当前模式只读。'),'Chat returns a read-only response');
    const recordPath=path.join(process.env.M0_LOCAL_DATA_DIR,'conversation-tasks',sessionId+'.json');
    await until(async()=>{
      const record=JSON.parse(await fs.readFile(recordPath,'utf8'));
      const id=record.latestRequestId;
      if(!id||!record.requests.some(item=>item.id===id&&item.state==='finished'))return false;
      const verified=await request('/__local/conversations/'+encodeURIComponent(sessionId)+'?'+
        new URLSearchParams({projectId:record.projectId,requestId:id}));
      return verified.status==='completed'&&verified.requestId===id;
    },'Real right chat gets a verifiable request identity',6000);
    report.assertions.chatStoresVerifiedRequestIdentity=true;
    report.assertions.chatDenyExposesNoWrite = plugin.text.characters===original && !(await consent());
    await send('ask_each_time','ASTRIX REJECTED');
    await until(consent,'Explicit Figma write confirmation is offered');
    report.assertions.chatWaitsForConfirmation = plugin.text.characters===original && plugin.undos===0;
    await answer(false);
    await until(()=>chatHas('写入未确认。'),'Declined write reported');
    report.assertions.chatDeclineDoesNotWrite = plugin.text.characters===original && plugin.undos===0;

    await send('ask_each_time','ASTRIX CONFIRMED');
    await until(consent,'Next write has its own confirmation');
    const beforeWriteRevision=await main('window.__astrixFigmaChatContext()?.selectionRevision');
    await answer(true);
    await until(()=>plugin.text.characters==='ASTRIX CONFIRMED','Confirmed write reaches the selected plugin node');
    await until(()=>chatHas('已收到 Figma 写入回执。'),'Confirmed write returns a receipt');
    await until(()=>main(`window.__astrixFigmaChatContext()?.selectionRevision > ${beforeWriteRevision}`),'Refreshed Figma selection');

    const clarificationRevision=await main('window.__astrixFigmaChatContext()?.selectionRevision');
    askForReplacement=true;
    await send('allow_all','ASTRIX LINK TEST','修改当前选中文字图层，具体内容等我补充。');
    const conversationRoute='/__local/conversations/'+encodeURIComponent(sessionId);
    await until(async()=>(await request(conversationRoute)).status==='awaiting_user','The chat waits for the replacement text');
    selectFixtureLayers([plugin.frame]);
    await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds[0]===${JSON.stringify(plugin.frame.id)}`),
      'The Figma selection changes while the task waits');
    selectFixtureLayers([plugin.text]);
    await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds[0]===${JSON.stringify(plugin.text.id)}&&
      window.__astrixFigmaChatContext()?.selectionRevision>${clarificationRevision}`),'The exact original layer is selected again');
    await send('allow_all','ASTRIX LINK TEST','补充文字是 ASTRIX LINK TEST。');
    await until(()=>plugin.text.characters==='ASTRIX LINK TEST','Automatic mode writes without asking');
    report.assertions.chatResumesAfterReselectingSameLayer=plugin.frame.name===frameName&&plugin.undos===2;
    await until(()=>main(`document.querySelectorAll('.user-message-context').length >= 4`),'Sent messages show their Figma references');
    const history=await request('/api/session/history_message?sessionId='+encodeURIComponent(sessionId));
    report.assertions.chatReferenceHistory = Array.isArray(history) && history.some(message =>
      message.messageRole==='user' && message.messageContext.design_figma?.some(node=>node.value===plugin.text.id));
    report.assertions.chatWriteReceipt = requests.some(body=>body.messages.some(message=>
      message.role==='tool'&&message.content.includes('"acknowledged":true'))) &&
      !(await consent()) && plugin.frame.name === frameName && plugin.undos === 2;

    await until(async()=> (await request('/__local/conversations/'+encodeURIComponent(sessionId))).status==='completed',
      'Selected-layer chat completes before page generation');
    selectFixtureLayers([]);
    await until(()=>main(`window.__astrixFigmaChatContext()?.targetKind==='page' &&
      document.querySelector('.rich-textarea-placeholder')?.textContent.includes('生成的设计')`),
      'Empty selection enables the generation prompt');
    const existingChildCount=plugin.page.children.length;
    await send('allow_all',layoutName,'在当前 Figma 页面新建一个 420×240 的画框 '+layoutName+'，在其中放入文字 '+layoutText+'。');
    const generated=await until(()=>plugin.page.children.find(node=>node.name===layoutName),
      'Design chat generates a layout with no selection');
    await until(()=>chatHas('已收到 Figma 布局生成回执。'),'Page generation returns a plugin receipt');
    report.assertions.chatPageGeneration = layoutTools.includes('figma_create_layout') &&
      !layoutTools.includes('figma_update_nodes') && generated.type==='FRAME' && generated.width===420 &&
      generated.height===240 && generated.children.some(node=>node.type==='TEXT'&&node.characters===layoutText) &&
      plugin.page.children.length===existingChildCount+1 && generated.parent===plugin.page &&
      plugin.text.characters==='ASTRIX LINK TEST' && plugin.frame.name===frameName && plugin.undos===3;

    const generatedTitle=generated.children.find(node=>node.name==='Layout title');
    const locator='.astrix-figma-result-list button[aria-label="定位图层 Layout title"]';
    const locatorQuery='document.querySelector('+JSON.stringify(locator)+')';
    const locate=()=>main(locatorQuery+'.click()');
    await until(()=>main('Boolean('+locatorQuery+')'),'Chat renders the generated Figma layer locator');
    await locate();
    await until(()=>plugin.page.selection[0]?.id===generatedTitle.id,'Clicking the live result selects its exact Figma layer');
    report.assertions.chatResultLocatesGeneratedLayer=true;
    console.log('Step: chat result selected its generated fixture layer');
    const authorshipQuery=await frame(`(() => {
      const {projectId,fileKey}=window.m0FigmaWorkspace.getStatus();
      return new URLSearchParams({projectId,fileKey}).toString();
    })()`);
    const activity=await request('/__local/figma/authorship?'+authorshipQuery);
    report.assertions.authorshipUsesConfirmedChatWrite=activity.nodes.some(node=>
      node.id===generatedTitle.id&&node.source==='bridge'&&node.operation==='create')&&
      activity.nodes.some(node=>node.id===plugin.text.id&&node.source==='bridge'&&node.operation==='edit');
    await until(()=>main(`window.__astrixFigmaChatContext()?.targetNodeIds.join()===${JSON.stringify(generatedTitle.id)}`),
      'The new Figma selection reaches the workbench before opening write history');
    await frame("document.getElementById('open-figma-authorship').click()");
    await until(()=>frame("document.getElementById('figma-authorship-dialog').open&&document.getElementById('figma-authorship-list').textContent.includes('Layout title')"),
      'Confirmed chat layer is displayed in the AI write history');
    report.assertions.authorshipPanelShowsSelectedLayer=await frame("document.getElementById('figma-authorship-scope').value==='selection'&&document.querySelectorAll('#figma-authorship-list li').length===1");
    await frame("document.getElementById('figma-authorship-dialog').close()");
    await checkAuthorshipHeatmap(generated,generatedTitle,authorshipQuery);
    await checkNativeAuthorshipHeatmap(generated);
    await until(async()=>{
      const history=await request('/api/session/history_message?sessionId='+encodeURIComponent(sessionId));
      return history.some(message=>message.messageRole==='assistant'&&message.messageEvents?.some(event=>
        event.name==='local-figma-result'&&event.value.nodes.some(node=>node.id===generatedTitle.id)));
    },'Result locator is in the local assistant history');

    selectFixtureLayers([generated]);
    const sessionURL=win.webContents.getURL();
    const navigate=async url=>{
      // Use the same new-window action as the workbench's local shortcut links.
      // The desktop shell handles it by flushing and replacing the current page.
      await main(`void window.open(${JSON.stringify(url)},'_blank')`);
      await until(()=>win.webContents.getURL()===url&&!win.webContents.isLoadingMainFrame(),
        'Normal local navigation commits '+new URL(url).pathname);
    };
    await navigate(origin+'/home');
    console.log('Step: returned to home before reopening the saved session');
    await navigate(sessionURL);
    await until(()=>main(`Boolean(${locatorQuery})&&window.m0LocalDesktop&&
      window.__astrixFigmaChatContext()?.targetNodeIds.includes(${JSON.stringify(generated.id)})`),
      'Reloaded reply replays the locator from assistant history');
    await locate();
    await until(()=>plugin.page.selection[0]?.id===generatedTitle.id,'Replayed locator still selects the exact generated layer');
    report.assertions.chatResultLocatorSurvivesReload=true;
    console.log('Step: reopened chat result selected its saved fixture layer');
  } finally {
    await request('/__local/model',{mode:'demo',allowFigmaWriteTools:false},'PUT');
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
  }
}

async function checkChatMaterial(projectId,sessionId){
  const {createHash}=require('node:crypto');
  const {createServer}=require('node:http');
  const extension=checkChatSvgOnly?'svg':checkChatWebpOnly?'webp':'png';
  const mediaType=checkChatSvgOnly?'image/svg+xml':'image/'+extension;
  const bytes=checkChatSvgOnly?Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="24" viewBox="0 0 40 24"><path d="M2 2 L38 2 L38 22 L2 22 Z" fill="#1177bb"/><circle cx="12" cy="12" r="5" fill="#fff"/></svg>'):
    Buffer.from(checkChatWebpOnly?'UklGRlgAAABXRUJQVlA4WAoAAAAQAAAABwAABQAAQUxQSA8AAAABB1DAiAgABOF/20RE/0MAVlA4ICIAAABwAQCdASoIAAYAAUAmJZQCdAFAAAD+/DeG0iEGIwzrAAAA':
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  const assetName=(checkChatSvgOnly?'Astrix editable vector.':'Astrix replacement.')+extension;
  const toolName=checkChatSvgOnly?'figma_import_svg':'figma_replace_image_fill';
  const node=plugin.frame;
  node.name='Image fill fixture';
  const oldImage=plugin.figma.createImage(Buffer.from('Original image fixture'));
  const oldPaints=[
    {type:'SOLID',color:{r:0.15,g:0.25,b:0.4},opacity:0.7},
    {type:'IMAGE',imageHash:oldImage.hash,scaleMode:'CROP',opacity:0.6,blendMode:'NORMAL',
      imageTransform:[[0.75,0,0.1],[0,0.8,0.2]],filters:{exposure:0.12}},
  ];
  node.fills=structuredClone(oldPaints);
  const geometry=[node.x,node.y,node.width,node.height,node.parent.id,node.children.length,plugin.nodes.size];
  selectFixtureLayers([node]);
  const initialNodes=new Set(plugin.nodes.keys());
  const assetIDs=[],receipts=[];
  const modelStages=[];
  const provider=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks)),toolResult=body.messages.findLast(message=>message.role==='tool');
    modelStages.push({tool:toolResult?.tool_call_id,offered:body.tools?.some(tool=>tool.function.name===toolName)});
    const toolCall=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:name,type:'function',
      function:{name,arguments:JSON.stringify(args)}}]});
    let message;
    if(body.messages[0].content.includes('需求预检器')){
      message={role:'assistant',content:'{"ready":true,"questions":[]}'};
    }else if(!toolResult){
      message=toolCall('figma_get_context',{});
    }else if(toolResult.tool_call_id==='figma_get_context'){
      const context=JSON.parse(toolResult.content);
      modelStages.at(-1).attachments=context.images?.map(image=>image.name||image.fileName);
      modelStages.at(-1).target=context.targetNodeIds;
      const attachment=context.images?.find(image=>(image.name||image.fileName)===assetName);
      const offered=body.tools?.some(tool=>tool.function.name===toolName);
      if(attachment?.id&&offered){
        assetIDs.push(attachment.id);
        message=toolCall(toolName,{imageId:attachment.id,...(checkChatSvgOnly?{parentId:node.id}:{fillIndex:1})});
      }else message={role:'assistant',content:'图片填充工具或本机附件不可用。'};
    }else{
      const value=JSON.parse(toolResult.content);
      receipts.push(value);
      message={role:'assistant',content:value.acknowledged===true?'已收到替换图片填充回执。':'图片填充未确认。'};
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  try{
    const target=`window.__astrixFigmaChatContext()?.targetNodeIds.join()===${JSON.stringify(node.id)}`;
    await request('/__local/model',{mode:'compatible',provider:'openai',engine:'local',workflow:'single',
      baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',model:'figma-image-fixture',
      allowFigmaWriteTools:true},'PUT');
    await frame('window.fixtureBeforeImageModel=true;location.reload()');
    await until(async()=>await frame(`!window.fixtureBeforeImageModel&&window.m0FigmaWorkspace?.getStatus().aiWrite===true`)&&
      await main(target),'Right chat has current image fill target and permission');
    await main(`(() => {
      localStorage.setItem('m0-figma-permission-mode','ask_each_time');
      dispatchEvent(new CustomEvent('m0-figma-permission-mode-change',{detail:{mode:'ask_each_time'}}));
      const input=document.querySelector('.input-box[contenteditable]');
      input.focus();
      const clipboard=new DataTransfer();
      clipboard.items.add(new File([Uint8Array.from(atob(${JSON.stringify(bytes.toString('base64'))}),char=>char.charCodeAt(0))],
        ${JSON.stringify(assetName)},{type:${JSON.stringify(mediaType)}}));
      input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:clipboard,bubbles:true,cancelable:true}));
    })()`);
    await until(()=>main(`document.body.innerText.includes(${JSON.stringify(assetName)})||
      [...document.querySelectorAll('[title]')].some(node=>node.title===${JSON.stringify(assetName)})`),
      'Pasting an image stages the attachment in the real right chat',8000);
    const attachmentFolder=path.join(imageTestRoot,'data','chat-images',String(projectId));
    const uploadedId=await until(async()=>{
      try{
        const entries=await fs.readdir(attachmentFolder);
        return entries.find(entry=>/^[a-f0-9-]{36}$/.test(entry));
      }catch(error){
        if(error.code!=='ENOENT')throw error;
        return false;
      }
    },'The real composer uploads the pasted attachment to the current project',10000);
    const originalUpload=await fetch(origin+'/__local/chat-images/'+uploadedId+'?projectId='+projectId);
    if(!originalUpload.ok||!Buffer.from(await originalUpload.arrayBuffer()).equals(bytes))throw Error('The attachment bytes changed during upload');
    let expectedBytes=bytes;
    if(checkChatWebpOnly){
      expectedBytes=await until(async()=>{
        try{return await fs.readFile(path.join(attachmentFolder,uploadedId+'.bridge.png'));}
        catch(error){if(error.code==='ENOENT')return false;throw error;}
      },'The real composer stages a Bridge-compatible PNG beside the original WebP');
      report.assertions.chatWebpConversionPreservesPixels=await main(`(async()=>{
        const pixelData=async(base64,type)=>{
          const image=await createImageBitmap(new Blob([Uint8Array.from(atob(base64),s=>s.charCodeAt(0))],{type}));
          try{
            const canvas=document.createElement('canvas');
            canvas.width=image.width;canvas.height=image.height;
            const context=canvas.getContext('2d');
            context.drawImage(image,0,0);
            return [image.width,image.height,...context.getImageData(0,0,image.width,image.height).data];
          }finally{image.close();}
        };
        const source=await pixelData(${JSON.stringify(bytes.toString('base64'))},'image/webp');
        const converted=await pixelData(${JSON.stringify(expectedBytes.toString('base64'))},'image/png');
        return source[0]===8&&source[1]===6&&source.some((value,index)=>index>1&&(index-2)%4===3&&value<255)&&
          source.length===converted.length&&source.every((value,index)=>value===converted[index]);
      })()`);
    }
    const expectedHash=createHash('sha1').update(expectedBytes).digest('hex');
    await main(`(() => {
      const input=document.querySelector('.input-box[contenteditable]');
      input.focus();
      document.execCommand('insertText',false,${JSON.stringify(checkChatSvgOnly?'把这个 SVG 作为可编辑矢量放到当前画框内。':'用这张图片替换当前画框第二项填充，只替换图片。')});
    })()`);
    await main("document.querySelector('.input-box[contenteditable]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
    await until(()=>main("Boolean(document.querySelector('.astrix-figma-approval'))"),
      'Image replacement waits for explicit Figma approval');
    report.assertions.chatImageWaitsForApproval=assetIDs.length===1&&assetIDs[0]===uploadedId&&
      node.fills[1].imageHash===oldImage.hash&&plugin.nodes.size===initialNodes.size&&plugin.undos===0&&
      (await main(`document.querySelector('.astrix-figma-approval').textContent.includes(${JSON.stringify(assetName)})`));
    await main("document.querySelector('.astrix-figma-approval button:last-child').click()");
    await until(()=>receipts.some(receipt=>receipt.acknowledged===true)&&
      (checkChatSvgOnly?node.children.some(layer=>!initialNodes.has(layer.id)):node.fills[1].imageHash===expectedHash),
      'Figma plugin acknowledges the authorized attachment operation');
    const resultLayer=checkChatSvgOnly?node.children.find(layer=>!initialNodes.has(layer.id)):node;
    const expectedPaints=structuredClone(oldPaints);
    expectedPaints[1].imageHash=expectedHash;
    if(checkChatSvgOnly){
      report.assertions.chatSvgCreatesEditableLayersInSelectedFrame=resultLayer.type==='FRAME'&&resultLayer.parent===node&&
        resultLayer.children.length===2&&resultLayer.children.every(layer=>layer.type==='VECTOR')&&
        plugin.vectorCreations.length===1&&JSON.stringify(node.fills)===JSON.stringify(oldPaints)&&plugin.undos===1;
    }else{
      report.assertions.chatImagePreservesFillPropertiesAndLayer=
        JSON.stringify(node.fills)===JSON.stringify(expectedPaints)&&node.name==='Image fill fixture'&&
        JSON.stringify(geometry)===JSON.stringify([node.x,node.y,node.width,node.height,node.parent.id,node.children.length,plugin.nodes.size])&&
        expectedHash!==oldImage.hash&&plugin.undos===1&&plugin.imageCreations.some(image=>image.hash===expectedHash&&image.bytes.equals(expectedBytes));
    }
    await until(async()=>{
      const history=await request('/api/session/history_message?sessionId='+encodeURIComponent(sessionId));
      return history.find(message=>message.messageRole==='user'&&message.messageContext?.attachmentContext?.fileList?.some(
        entry=>entry.id===assetIDs[0]&&entry.url==='/__local/chat-images/'+assetIDs[0]+'?projectId='+projectId))&&
        history.some(message=>message.messageRole==='assistant'&&message.messageEvents?.some(
          event=>event.name==='local-figma-result'&&event.value.nodes.length===1&&event.value.nodes[0].id===resultLayer.id));
    },'Local history keeps the project attachment and exact layer receipt');
    report.assertions.chatImagePersistedOriginalLayerReceipt=true;
    const locator='.astrix-figma-result-list button[aria-label="定位图层 '+resultLayer.name+'"]';
    await until(()=>main(`Boolean(document.querySelector(${JSON.stringify(locator)}))`),'Image replacement reply offers a layer locator');
    selectFixtureLayers([plugin.text]);
    await until(()=>main("window.__astrixFigmaChatContext()?.targetNodeIds.join()==='1:1'"),'Select a different fixture layer before locating');
    await main(`document.querySelector(${JSON.stringify(locator)}).click()`);
    await until(()=>plugin.page.selection[0]?.id===resultLayer.id,'Reply locates the verified Figma result layer');
    report.assertions.chatImageReplyLocatesOriginalLayer=true;
    console.log(checkChatSvgOnly?'Step: right chat pasted an SVG and imported editable vectors into the selected frame':
      'Step: right chat pasted a local image and replaced one fill with verified bytes on the original layer');
  } catch(error) {
    report.chatImageFailure={modelStages,assets:assetIDs.length,receipts,
      screen:await main('document.body.innerText.slice(-1600)').catch(()=>null)};
    throw error;
  } finally {
    provider.closeAllConnections();
    await new Promise(resolve=>provider.close(resolve));
  }
}
async function screenshot(name){if(!captureScreenshots)return;await fs.mkdir(path.join(root,'diagnostics'),{recursive:true});await fs.writeFile(path.join(root,'diagnostics',name+'.png'),(await win.capturePage()).toPNG());}
async function finish(ok,error){
  if(finishing)return;
  finishing=true;
  clearTimeout(watchdog);
  clearInterval(pump);
  report.ok=ok;
  if(error)report.error={message:error.message,stack:error.stack};
  const diagnostics=path.join(isolatedRoot||root,'diagnostics');
  await fs.mkdir(diagnostics,{recursive:true});
  try{
    report.url=win?.webContents.getURL();
    report.host=win?.figmaHost?.status();
    report.text=await main('document.body.innerText.slice(-12000)');
    report.frames=await main('[...document.querySelectorAll("iframe")].map(f=>({src:f.src,width:f.offsetWidth,height:f.offsetHeight}))');
    if(checkMotionBridgeOnly&&!ok)report.motion=await frame(`({
      feedback:document.getElementById('figma-motion-feedback').textContent,
      applyDisabled:document.getElementById('figma-motion-apply').disabled,
      selection:window.m0FigmaWorkspace?.getStatus().selection?.revision
    })`);
    if(win&&!win.isDestroyed())await screenshot('real-figma-final');
    const remote=win?.figmaHost?.view?.webContents;
    if(remote&&!remote.isDestroyed()){
      report.remoteDOM=await remote.executeJavaScript('({readyState:document.readyState,html:document.documentElement.outerHTML.slice(0,12000),text:document.body.innerText.slice(0,5000)})');
      if(captureScreenshots)await fs.writeFile(path.join(diagnostics,'real-figma-remote.png'),(await remote.capturePage()).toPNG());
    }
  }catch{}
  await fs.writeFile(path.join(diagnostics,'real-figma-integration.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({ok,assertions:report.assertions,error:report.error?.message,
    ...(checkDraftHandoff&&{draftFixture:report.draftFixture}),...(report.motion&&{motion:report.motion}),
    ...(report.chatImageFailure&&{chatImageFailure:report.chatImageFailure})}));
  await closeMotionFixture?.();
  app.once('will-quit',event=>{event.preventDefault();app.exit(ok?0:1);});
  app.quit();
  setTimeout(()=>app.exit(ok?0:1),2000).unref();
}
app.once('browser-window-created',(_event,created)=>{win=created;win.webContents.once('did-finish-load',async()=>{try{
  // Electron can finish the home document before its first visible paint.
  // A user can open Design only after the workbench is shown. Navigating the
  // still-hidden test window early can suspend its animation-frame scheduler.
  await until(()=>win.isVisible()&&main(`document.visibilityState==='visible'`),'Visible Astrix home');
  if(checkDraftHandoff){
    await checkDraftCreationHandoff();
    if(checkDraftOpenRecovery)await checkFailedDraftOpenRecovery();
    if(checkNativeChatLocator)await checkNativeChatResultLocator();
    return await finish(true);
  }
  const project=await request('/api/project/v2/create',{projectName:'真实 Figma 接线验收',mode:'design'}),session=await request('/api/session/v2/create',{projectId:project.id});report.projectId=project.id;
  await win.loadURL(origin+'/aicode-v2?id='+project.id+'&mode=spark&autoOpenFigma=true&sessionId='+session.sessionId);
  // The same route used by New Design opens the Design panel itself. Do not
  // click a text match during the recovered shell's own mode transition.
  await until(()=>main(`(()=>{
    const iframe=document.querySelector('[data-m0-figma-workspace-frame]');
    const bounds=iframe?.getBoundingClientRect();
    return document.visibilityState==='visible'&&bounds?.width>20&&bounds.height>20&&getComputedStyle(iframe).visibility==='visible';
  })()`),'Visible initial Design workspace');
  console.log('Step: original Design opened automatically');
  await until(()=>frame(`!!window.m0FigmaWorkspace&&window.m0FigmaWorkspace.getStatus().native`),'Native Figma capability');
  await until(()=>win.figmaHost?.view,'Native Figma view requested');
  await until(()=>!win.figmaHost.view.webContents.isLoadingMainFrame(),'Official Figma load',60000);
  const host=win.figmaHost,remote=host.view.webContents;report.remoteURL=remote.getURL();report.remoteTitle=remote.getTitle();report.remoteText=await until(()=>remote.executeJavaScript('document.body.innerText.length>50?document.body.innerText.slice(0,2000):null'),'Official Figma rendered login',30000);
  console.log('Step: official Figma loaded '+report.remoteURL);
  report.assertions.realOfficialWebsite=/^https:\/\/(www\.)?figma\.com\//.test(report.remoteURL)&&report.remoteText.length>50;
  const prefs=remote.getLastWebPreferences();report.assertions.remoteIsolated=prefs.nodeIntegration===false&&prefs.contextIsolation===true&&prefs.sandbox===true&&!prefs.preload;
  report.assertions.noBridgeInRemote=await remote.executeJavaScript(`typeof window.m0LocalDesktop==='undefined'&&typeof require==='undefined'`);
  report.assertions.nativeBounds=host.visible&&host.status().bounds.width>200&&host.status().bounds.height>200;
  if(captureScreenshots&&!checkPublicWebCapture){
    await fs.mkdir(path.join(root,'diagnostics'),{recursive:true});
    await fs.writeFile(path.join(root,'diagnostics/real-figma-login-native.png'),(await remote.capturePage()).toPNG());
    await screenshot('real-figma-official-site');
  }
  await frame(`document.getElementById('connect-bridge').click()`);
  await until(()=>frame(`document.getElementById('pair-dialog').open`),'Bridge pairing dialog');report.assertions.modalHidesRemote=host.visible===false;
  await frame(`document.getElementById('create-pair').click()`);const code=await until(()=>frame(`/^[A-F0-9]{12}$/.test(document.getElementById('pair-code').textContent)?document.getElementById('pair-code').textContent:null`),'Pairing code');
  const metadata=await request('/__local/figma/metadata?projectId='+project.id);
  const access=JSON.parse(await fs.readFile(metadata.manifestPath,'utf8')).networkAccess;
  report.assertions.materializedPlugin=access.allowedDomains?.length===1&&access.allowedDomains[0]==='none'&&access.devAllowedDomains?.includes('http://localhost:'+port);
  const harness=await import(path.join(layout.webRoot,'figma-plugin-bridge/test-harness.mjs'));
  plugin=harness.createPluginHarness(undefined,{prototype:checkDesignPanelsOnly,annotations:checkDesignPanelsOnly,
    images:checkChatImageOnly||checkWebCaptureImages||checkWebCaptureVectors||checkWebCaptureWebp,vectors:checkChatSvgOnly||checkWebCaptureVectors,
    gif:checkWebCaptureGif,
    geometry:checkDesignPanelsOnly,viewport:checkDesignPanelsOnly,activity:checkDesignPanelsOnly,
    motion:checkMotionBridgeOnly,legacyMotion:checkMotionBridgeOnly&&!checkMotionPluginOnly,
    ...(checkMotionPluginOnly&&{sourceCode:await fs.readFile(path.join(metadata.pluginDirectory,'code.js'),'utf8')})});
  const fixtureFetch=(url,options)=>fixtureGuestPull&&new URL(url).pathname.endsWith('/bridge/pull')
    ?fixtureGuestPull(url,options):fetch(url,options);
  ui=await harness.createPluginUiHarness({plugin,baseUrl:origin,fetchImpl:fixtureFetch});
  await ui.pair(code);
  let busy=false;
  pump=setInterval(async()=>{if(busy)return;busy=true;try{await ui.tick()}catch(error){report.pumpError=error.message}finally{busy=false}},80);
  await frame(`document.getElementById('pair-dialog').close()`);
  await until(()=>host.visible,'Login page resumes after pairing dialog');report.assertions.loginResumesAfterModal=true;
  // The official sign-in page above is real. This disposable draft is paired
  // with the test Plugin API and cannot depend on a made-up key resolving at Figma.
  const fixtureURL='https://www.figma.com/design/'+plugin.figma.fileKey+'/Fixture';
  const partition=host.session;
  partition.protocol.handle('https',request=>request.url===fixtureURL
    ? new Response('<!doctype html><title>Isolated Figma fixture</title><main>Isolated draft for Plugin API tests</main>',{
      headers:{'content-type':'text/html; charset=utf-8'},
    })
    : partition.fetch(request,{bypassCustomProtocolHandlers:true}));
  await request('/__local/figma/workspace?projectId='+project.id,{url:fixtureURL},'PUT');
  await frame(`document.getElementById('file-url').value='https://www.figma.com/design/${plugin.figma.fileKey}/Fixture';document.getElementById('open-form').requestSubmit()`);
  await until(()=>frame(`window.m0FigmaWorkspace.getStatus().online`),'Plugin fixture selected in original UI');
  report.assertions.realSelectionContext=await main(`window.__M0_FIGMA_CONTEXT__?.fileKey===${JSON.stringify(plugin.figma.fileKey)}&&window.__M0_FIGMA_CONTEXT__.targetNodeIds.includes('1:1')`);
  await checkChatSelection();
  await checkDesignPanelSwitch(host,remote);
  if(checkWorkbenchNavigation){
    await checkAbortedWorkbenchNavigation(host);
    if(!Object.values(report.assertions).every(Boolean))throw Error('A workbench navigation recovery assertion failed');
    return await finish(true);
  }
  if(checkMotionBridgeOnly){
    await checkBridgeMotion(host);
    if(!Object.values(report.assertions).every(Boolean))throw Error('A Bridge motion integration assertion failed');
    return await finish(true);
  }
  if(checkChatImageOnly){
    await checkChatMaterial(project.id,session.sessionId);
    if(!Object.values(report.assertions).every(Boolean))throw Error('A chat image replacement integration assertion failed');
    return await finish(true);
  }
  if(checkStartupRecoveryOnly){
    await checkWorkspaceStartupRecovery();
    if(!Object.values(report.assertions).every(Boolean))throw Error('A workspace startup recovery assertion failed');
    return await finish(true);
  }
  if(checkPublicWebCapture){
    if(checkWebCaptureWebp){
      await checkResponsiveWebpCapture();
      if(!Object.values(report.assertions).every(Boolean))throw Error('A responsive WebP capture assertion failed');
      return await finish(true);
    }
    if(checkWebCaptureVectors){
      await checkEditableSvgCapture();
      if(!Object.values(report.assertions).every(Boolean))throw Error('An editable SVG capture assertion failed');
      return await finish(true);
    }
    const fixture=checkWebCaptureBackground||checkWebCaptureGif?useStyledWebCaptureFixture({animatedGif:checkWebCaptureGif}):null;
    try{await checkEditableWebCapture(fixture);}finally{fixture?.restore();}
    if(!Object.values(report.assertions).every(Boolean))throw Error('A public page capture assertion failed');
    return await finish(true);
  }
  if(checkDesignPanelsOnly){
    await checkChatWrite(session.sessionId);
    await checkManualAndEditorHeatmap();
    await checkAssetAndPrototype();
    await checkDesktopRecovery();
    await checkFigmaRendererRecovery(host);
    if(!Object.values(report.assertions).every(Boolean))throw Error('A Design panel integration assertion failed');
    return await finish(true);
  }
  await frame(`document.getElementById('edit-selection').click()`);await until(()=>frame(`document.getElementById('edit-dialog').open`),'Selection dialog');
  await frame(`document.getElementById('text-value').value='M0 UI → Bridge → Plugin fixture';document.getElementById('apply-text').click()`);await until(()=>plugin.text.characters==='M0 UI → Bridge → Plugin fixture','Actual Plugin text mutation');
  await until(()=>frame(`!window.m0FigmaWorkspace.getStatus().commandBusy`),'Native receipt');report.assertions.manualMutationAcknowledged=await frame(`document.getElementById('command-result').textContent.includes('"ok": true')`);
  await frame(`document.getElementById('width-value').value='280';document.getElementById('height-value').value='90';document.getElementById('apply-size').click()`);await until(()=>plugin.text.width===280,'Second native resize');await until(()=>frame(`!window.m0FigmaWorkspace.getStatus().commandBusy`),'Resize receipt');report.assertions.secondMutationUsesOwnReceipt=plugin.undos===2;
  await frame(`document.getElementById('export-svg').click()`);await until(()=>frame(`!document.getElementById('download-result').hidden&&document.getElementById('command-result').textContent.includes('<svg')`),'Native SVG export');report.assertions.realPluginExport=true;
  await screenshot('real-figma-bridge-receipt');await frame(`document.getElementById('edit-dialog').close()`);
  await frame(`document.getElementById('generate-krn').click()`);await until(()=>frame(`document.getElementById('command-result').textContent.includes('generated/figma-')`),'Original KRN conversion');report.assertions.originalKrnFromPluginSchema=true;await frame(`document.getElementById('edit-dialog').close()`);
  const chat=await fetch(origin+'/api/agent/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:session.sessionId,projectId:project.id,humanMessage:'Figma 接线验收：保留原会话'})}).then(r=>r.text());report.assertions.agentChatPreserved=chat.includes('本地界面演示')&&chat.includes('RUN_FINISHED');
  await main(`[...document.querySelectorAll('button,[role="tab"],[role="button"],div,span')].find(e=>e.innerText?.trim()==='代码'&&e.offsetWidth)?.click()`);await until(()=>!host.visible,'Code tab hides remote Design');
  await until(()=>win.originalEditor.ready&&win.originalEditor.visible,'Recovered original editor',45000);report.assertions.originalEditorPreserved=true;report.assertions.exclusiveSurfaces=!host.visible;
  const terminal=await win.originalEditor.openTerminal();report.terminal=terminal.terminal;
  await win.originalEditor.view.webContents.executeJavaScript(`window.devtoolsExport.sendTerminalCommand(${terminal.terminal.id},"pwd; echo FIGMA_SWITCH_TERMINAL_OK")`);
  const terminalText=await until(async()=>{const text=await win.originalEditor.view.webContents.executeJavaScript(`window.devtoolsExport.getTerminalContent(${terminal.terminal.id},120)`);report.terminalText=text;return text.includes('FIGMA_SWITCH_TERMINAL_OK')&&text.replace(/\s/g,'').includes(terminal.workspace.replace(/\s/g,''))?text:null},'Recovered real pty output');report.assertions.originalTerminalPreserved=terminalText.replace(/\s/g,'').includes(terminal.workspace.replace(/\s/g,''));
  if(!Object.values(report.assertions).every(Boolean))throw Error('A Figma desktop integration assertion failed');await finish(true);
}catch(error){await finish(false,error);}});});
if(checkMotionBridgeOnly)void startMotionFixture().then(()=>require('../desktop/main.cjs')).catch(error=>finish(false,error));
else require('../desktop/main.cjs');
