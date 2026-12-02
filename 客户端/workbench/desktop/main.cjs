'use strict';

// This entry point runs only our local shell. It never imports the recovered main
// process, preload, updater, or the bundled OpenCode executable.
const { app, BrowserWindow, dialog, ipcMain, session, Menu } = require('electron');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { OriginalEditorManager, registerOriginalEditorSchemes } = require('./original-editor.cjs');
const { navigateAndWait, createLocalNavigationQueue } = require('./local-navigation.cjs');
const { createLocalServiceSupervisor } = require('./local-service-supervisor.cjs');
const { FigmaHostManager, isTrustedLocalMainFrame, allowsFigmaThumbnailRequest } = require('./figma-host.cjs');
const {isOAuthStartURL,createOAuthWindow}=require('./figma-oauth-window.cjs');
const {createWebCaptureRenderer}=require('./web-capture-renderer.cjs');

const {getLayout,getStatePaths}=require('../../../packages/astrix-workbench/layout.cjs');
const layout=getLayout(),projectRoot=layout.desktopRoot;
const profile=process.env.ASTRIX_PROFILE||process.env.M0_LOCAL_PROFILE||'electron';
const statePaths=getStatePaths({surface:'desktop',profile,packaged:app.isPackaged,userData:app.isPackaged?process.env.ASTRIX_DESKTOP_USER_DATA||path.join(app.getPath('userData'),'workbench'):undefined,layout});
const instanceId=process.env.ASTRIX_INSTANCE_ID||randomUUID();
process.env.ASTRIX_INSTANCE_ID=instanceId;
process.env.ASTRIX_SURFACE='desktop';
process.env.ASTRIX_DATA_DIR=statePaths.dataDir;
process.env.M0_LOCAL_DATA_DIR=statePaths.dataDir;
process.env.ASTRIX_WORKSPACE=statePaths.workspaceRoot;
process.env.M0_LOCAL_WORKSPACE=statePaths.workspaceRoot;
process.env.ASTRIX_DIAGNOSTICS_DIR=statePaths.diagnosticsDir;
const smokeTest = process.argv.includes('--smoke-test');
const explicitURL=process.env.ASTRIX_URL||process.env.M0_LOCAL_URL;
const explicitPort=process.env.ASTRIX_PORT||process.env.M0_LOCAL_PORT;
const baseURL = new URL(explicitURL || `http://127.0.0.1:${explicitPort||4317}`);
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
if (baseURL.protocol !== 'http:' || !loopbackHosts.has(baseURL.hostname) || baseURL.username || baseURL.password) {
  throw new Error('M0_LOCAL_URL must be an HTTP loopback URL without credentials.');
}
baseURL.pathname = '/';
baseURL.search = '';
baseURL.hash = '';

app.setName('Astrix');
require('node:fs').mkdirSync(statePaths.profileDir,{recursive:true,mode:0o700});
app.setPath('userData', statePaths.profileDir);
app.setPath('sessionData', statePaths.profileDir);
app.commandLine.appendSwitch('disable-background-networking');
registerOriginalEditorSchemes();

let mainWindow;
const canvasWindows = new Set();
const oauthWindows = new Set();
const renderWebCapture=createWebCaptureRenderer({BrowserWindow,session});
let webCaptureRequest=null;
let serviceStatus = { state: 'starting' };
let originalEditor;
let figmaHost;
let activeSurface = 'none';
let surfaceRequest = 0;
let smokeResultWritten = false;
let quitPrepared = false;
let preparingQuit = false;
let releaseServiceForQuit = null;
let navigationPrepared = false;
let navigationTarget = null;
let shuttingDown = false;
let resumeWorkbenchRenderer;
const diagnostics = { url: baseURL.href, mode: 'local-reconstruction', errors: [], console: [] };
function navigationTrace(step, extra={}) { diagnostics.navigation ||= [];if(diagnostics.navigation.length<80)diagnostics.navigation.push({step,time:Date.now(),...extra}); }

function reportLocalService(status,error) {
  serviceStatus=status;
  if(status.state!=='ready')figmaHost?.heatmap.clear('Astrix 正在恢复本地服务');
  diagnostics.localService ||= [];
  diagnostics.localService.push({...status,time:Date.now(),...(error&&{error:error.message})});
  if(diagnostics.localService.length>30)diagnostics.localService.shift();
  try{
    const contents=mainWindow&&!mainWindow.isDestroyed()?mainWindow.webContents:null;
    if(contents&&!contents.isDestroyed()&&!contents.isCrashed()&&isLocalURL(contents.getURL()))contents.send('m0-local:service-status',status);
  }catch{} // The native renderer can finish closing between the check and send.
  if(status.state==='ready'||status.state==='failed')setImmediate(()=>resumeWorkbenchRenderer?.());
}

const localService=createLocalServiceSupervisor({
  launch:launchLocalServer,probeReady:serverIsReady,onState:reportLocalService,
});

function requireLocalService() {
  if(serviceStatus.state==='recovering'||serviceStatus.state==='failed')
    throw Object.assign(new Error(serviceStatus.message),{code:'LOCAL_SERVICE_UNAVAILABLE'});
}

function holdQuitService(){
  releaseServiceForQuit??=localService.hold();
}
function cancelQuitPreparation(){
  quitPrepared=false;
  preparingQuit=false;
  releaseServiceForQuit?.();
  releaseServiceForQuit=null;
  setImmediate(()=>resumeWorkbenchRenderer?.());
}

function isLocalURL(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'ws:') && url.hostname === baseURL.hostname && url.port === baseURL.port;
  } catch {
    return false;
  }
}

function verifySender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || !isLocalURL(event.senderFrame?.url || '')) {
    throw new Error('Desktop bridge accepts only the local main window.');
  }
}

function verifyFigmaSender(event) {
  verifySender(event);
  if (!isTrustedLocalMainFrame(event,mainWindow,baseURL)) throw new Error('Figma bridge accepts only the local main frame.');
}

function canShowSurface(event) {
  const frame = event.senderFrame;
  return Boolean(mainWindow && !mainWindow.isDestroyed() && frame && !frame.detached &&
    frame === mainWindow.webContents.mainFrame && (!navigationTarget || frame.url === navigationTarget));
}

async function localRPC(namespace, method, args = []) {
  requireLocalService();
  const response = await fetch(new URL('/__local/rpc', baseURL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseURL.origin },
    body: JSON.stringify({ namespace, method, args }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Local API returned HTTP ${response.status}.`);
  return body;
}

async function fetchWebCapturePart(part, body, signal) {
  const response=await fetch(new URL('/__local/figma/web-capture/'+part,baseURL),{
    method:'POST',headers:{'Content-Type':'application/json',Origin:baseURL.origin},body:JSON.stringify(body),signal,
  });
  const value=await response.json();
  if(!response.ok)throw new Error(value.error||'无法读取该网页。');
  return value;
}

function abortWebCapture() {
  webCaptureRequest?.controller.abort();
}

function getInfo() {
  return {
    name: 'Astrix', version: layout.version, originalVersion: '3.9.5', isPackaged: app.isPackaged,
    platform: process.platform, arch: process.arch,
    runtime: { node: process.versions.node, electron: process.versions.electron, chrome: process.versions.chrome, v8: process.versions.v8 },
  };
}

const enqueueLocalPage = createLocalNavigationQueue(async url => {
  requireLocalService();
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Local application window is closed');
  if (mainWindow.webContents.getURL() === url && !mainWindow.webContents.isLoadingMainFrame() &&
      !mainWindow.webContents.isCrashed()) return;
  navigationTrace('local-page-request', { url });
  navigationTarget = url;
  const previousSurface = activeSurface;
  const request = ++surfaceRequest;
  activeSurface = 'none';
  if (originalEditor) originalEditor.allowNavigate = true;
  try {
    await originalEditor?.flush();
    requireLocalService();
    navigationTrace('files-flushed', { url });
    navigationPrepared = true;
    if (originalEditor?.visible) originalEditor.hide();
    await navigateAndWait(mainWindow.webContents, url, { trace: navigationTrace });
    if (activeSurface==='none') mainWindow.webContents.focus();
    navigationTrace('local-page-loaded', { url, actual: mainWindow.webContents.getURL() });
  } catch (error) {
    figmaHost?.restoreFailedOwnerNavigation(url);
    if (request === surfaceRequest && previousSurface === 'figma' && figmaHost?.visible) activeSurface = 'figma';
    navigationTrace('local-page-failed', { url, error: error.message });
    throw error;
  } finally {
    navigationPrepared = false;
    navigationTarget = null;
    if (originalEditor) originalEditor.allowNavigate = false;
    setImmediate(()=>resumeWorkbenchRenderer?.());
  }
});

function openLocalPage(url) {
  if (!isLocalURL(url)) throw new Error('Only local application pages may open');
  return enqueueLocalPage(url);
}

function navigateLocalFromShell(url){
  void openLocalPage(url).catch(error=>{
    diagnostics.errors.push({type:'local-navigation',message:error.message});
    if(!['LOCAL_SERVICE_UNAVAILABLE','LOCAL_RENDERER_GONE'].includes(error.code))dialog.showErrorBox('页面尚未切换',error.message);
  });
}

function openFigmaOAuthWindow(url){
  const window=createOAuthWindow({electron:require('electron'),mainWindow,baseURL,url});
  oauthWindows.add(window);
  window.once('closed',()=>oauthWindows.delete(window));
  return window;
}

function installBridge() {
  ipcMain.handle('m0-local:open-canvas-window', async (event, value) => {
    verifySender(event);
    await openCanvasWindow(value?.invite);
    return { opened: true };
  });
  ipcMain.handle('m0-local:window', async (event, method) => {
    verifySender(event);
    switch (method) {
      case 'getInfo': return getInfo();
      case 'getBaseURL': return baseURL.origin;
      case 'getServiceStatus': return serviceStatus;
      case 'getBounds': return mainWindow.getBounds();
      case 'minimize': mainWindow.minimize(); return true;
      case 'toggleMaximize':
        mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
        return mainWindow.isMaximized();
      case 'close': mainWindow.close(); return true;
      case 'quit': app.quit(); return true;
      case 'relaunch': app.relaunch(); app.quit(); return true;
      default: throw new Error(`Unknown local window operation: ${method}`);
    }
  });
  ipcMain.handle('m0-local:choose-workspace', async (event, initialPath) => {
    verifySender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地项目文件夹',
      ...(typeof initialPath === 'string' && initialPath ? { defaultPath: initialPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { success: true, path: null };
    return localRPC('workspace', 'selectPath', [result.filePaths[0]]);
  });
  ipcMain.handle('m0-local:native-editor', async (event, method, value) => {
    verifySender(event);
    if (method === 'available') return Boolean(originalEditor?.available);
    if (!originalEditor) throw new Error('Original editor is not initialized');
    if (method === 'show') {
      if (!canShowSurface(event)) return originalEditor.status();
      const request = ++surfaceRequest;activeSurface = 'editor';figmaHost?.hide();
      const result = await originalEditor.show({ bounds: value?.bounds });
      if (request !== surfaceRequest || activeSurface !== 'editor') { if(activeSurface!=='editor')originalEditor.hide();return originalEditor.status(); }
      return result;
    }
    if (method === 'hide') { if(activeSurface==='editor'){activeSurface='none';surfaceRequest++;}return originalEditor.hide(); }
    if (method === 'updateBounds') return originalEditor.setBounds(value);
    if (method === 'getStatus') return originalEditor.status();
    if (method === 'marketplaceStatus') return originalEditor.marketplaceStatus();
    if (method === 'openTerminal') return originalEditor.openTerminal();
    if (method === 'showExtensions') return originalEditor.showExtensions();
    if (method === 'installVSIX') {
      const picked = await dialog.showOpenDialog(mainWindow, { title: '安装本地 VSIX 扩展', properties: ['openFile'], filters: [{ name: 'VS Code Extension', extensions: ['vsix'] }] });
      if (picked.canceled || !picked.filePaths[0]) return { success: true, canceled: true };
      return originalEditor.installVSIX(picked.filePaths[0]);
    }
    throw new Error('Unsupported original editor operation');
  });
  ipcMain.handle('m0-local:web-capture', async (event, method, input) => {
    verifyFigmaSender(event);
    const id=method==='cancel'?input:input?.id;
    if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))throw new Error('网页捕获标识无效。');
    if(method==='cancel'){
      const active=webCaptureRequest;
      if(active?.id===id){
        active.controller.abort();
        await active.finished;
      }
      return;
    }
    const senderURL=new URL(event.senderFrame.url);
    if(method!=='measure'||!canShowSurface(event)||!['/aicode-v2','/figma-workspace.html'].includes(senderURL.pathname))throw new Error('请从设计工作区打开网页捕获。');
    const {url,width,includeImages=false,includeVectors=false,includeGif=false}=input;
    if(typeof url!=='string'||url.length>2048||!Number.isInteger(width)||width<320||width>1920)throw new Error('请填写有效的公开网页链接和预览宽度。');
    if(typeof includeImages!=='boolean'||typeof includeVectors!=='boolean'||typeof includeGif!=='boolean'||
       includeGif&&!includeImages)throw new Error('网页图片选项无效。');
    requireLocalService();
    if(webCaptureRequest)throw new Error('另一次网页预览仍在读取，请稍候。');
    let release;
    const request={id,controller:new AbortController(),finished:new Promise(resolve=>{release=resolve;})};
    const signal=AbortSignal.any([request.controller.signal,AbortSignal.timeout(25000)]);
    webCaptureRequest=request;
    try{
      const document=await fetchWebCapturePart('document',{url},signal);
      const captured=await renderWebCapture({...document,width,includeVectors,includeGif},{signal});
      const stylesheetUrls=captured.stylesheetUrls||[];
      const css=stylesheetUrls.length
        ? await fetchWebCapturePart('stylesheets',{url:document.url,urls:stylesheetUrls},signal)
        : {stylesheets:[],skipped:0};
      const styledDocument={...document,stylesheets:css.stylesheets,width,includeVectors,includeGif};
      // External styles can hide earlier image candidates or reveal new ones.
      const styled=css.stylesheets.length?await renderWebCapture(styledDocument,{signal}):captured;
      signal.throwIfAborted();
      const imageUrls=includeImages||includeVectors?styled.imageUrls||[]:[];
      const pictures=imageUrls.length
        ? await fetchWebCapturePart('images',{url:document.url,urls:imageUrls,
          ...(includeVectors&&{includeVectors:true}),...(includeGif&&{includeGif:true})},signal)
        : {images:[],skipped:0};
      const allowedPictures=pictures.images.filter(image=>image.vectorSource!==undefined
        ? includeVectors : includeImages&&(image.contentType!=='image/gif'||includeGif));
      const measured=allowedPictures.length?await renderWebCapture({...styledDocument,images:allowedPictures},{signal}):styled;
      signal.throwIfAborted();
      const {stylesheetUrls:_styles,imageUrls:_images,convertedImages=[],warnings=[],...result}=measured;
      if(includeVectors){
        const vectors=await import(pathToFileURL(path.join(layout.webRoot,'frontend-tools','web-capture-vector.mjs')).href);
        let totalBytes=0,skipped=false;
        const verifyNodes=nodes=>nodes.filter(node=>{
          if(node.vector){
            try{
              const vector=vectors.normalizeCaptureVector(node.vector);
              const bytes=Buffer.byteLength(vectors.serializeCaptureVector(vector,node));
              if(totalBytes+bytes>vectors.maxCaptureVectorTotalBytes)throw new Error('Vector budget reached');
              totalBytes+=bytes;
              node.vector=vector;
            }catch{skipped=true;return false;}
          }
          if(node.children)node.children=verifyNodes(node.children);
          return true;
        });
        result.nodes=verifyNodes(result.nodes);
        if(skipped)warnings.push('部分 SVG 因复杂路径或容量限制未纳入捕获。');
        signal.throwIfAborted();
      }
      const usedImages=new Set();
      function collect(nodes){
        for(const node of nodes){
          if(node.imageId)usedImages.add(node.imageId);
          if(node.children)collect(node.children);
        }
      }
      collect(result.nodes);
      const assets=new Map();
      const webpSources=new Map();
      for(const {url:_source,...image} of allowedPictures){
        if(!usedImages.has(image.id))continue;
        if(image.contentType==='image/webp')webpSources.set(image.id,image);
        else assets.set(image.id,image);
      }
      if(webpSources.size){
        const {captureImageAssetFromBytes,maxCaptureImageBytes,maxCaptureImageCount}=await import(pathToFileURL(path.join(layout.webRoot,'server','web-capture-images.mjs')).href);
        const remapped=new Map();
        for(const {sourceId,contentType,width,height,base64} of convertedImages.slice(0,maxCaptureImageCount)){
          const source=webpSources.get(sourceId);
          if(!source||remapped.has(sourceId)||contentType!=='image/png'||typeof base64!=='string'||
             base64.length>Math.ceil(maxCaptureImageBytes/3)*4)continue;
          try{
            const asset=captureImageAssetFromBytes(Buffer.from(base64,'base64'),contentType);
            if(asset.base64!==base64||asset.width!==width||asset.height!==height||
               width>source.width||height>source.height||
               Math.abs(width*source.height-height*source.width)>Math.max(source.width,source.height))continue;
            assets.set(asset.id,asset);
            remapped.set(sourceId,asset.id);
          }catch{ /* Invalid raster output is discarded below. */ }
        }
        function replaceWebp(nodes){
          return nodes.filter(node=>{
            if(webpSources.has(node.imageId)){
              const id=remapped.get(node.imageId);
              if(!id)return false;
              node.imageId=id;
            }
            if(node.children)node.children=replaceWebp(node.children);
            return true;
          });
        }
        result.nodes=replaceWebp(result.nodes);
        if(remapped.size<webpSources.size)warnings.push('部分 WebP 图片无法转换为 Figma 支持的格式');
        signal.throwIfAborted();
      }
      return {...result,url:document.url,
        ...(assets.size&&{images:[...assets.values()]}),
        warnings:[...warnings,...(css.skipped?['部分网页样式未能读取，预览采用可用样式。']:[]),
          ...(pictures.skipped?['部分网页图片未能读取，预览保留可用图片。']:[])],
      };
    }catch(error){
      if(signal.aborted)throw new Error(signal.reason?.name==='TimeoutError'?'读取网页超时，请重新预览。':'已取消网页预览。');
      throw error;
    }finally{
      if(webCaptureRequest===request)webCaptureRequest=null;
      release();
    }
  });
  ipcMain.handle('m0-local:figma-host', async (event, method, value) => {
    verifyFigmaSender(event);
    if(method==='available')return Boolean(figmaHost&&!figmaHost.disposed);
    if(!figmaHost)throw new Error('Figma host is not initialized');
    if(method==='show'){
      if(!canShowSurface(event))return figmaHost.status();
      const request=++surfaceRequest;activeSurface='figma';
      if(originalEditor?.visible)await originalEditor.flush();
      if(request!==surfaceRequest||activeSurface!=='figma'||!canShowSurface(event))return figmaHost.status();
      if(originalEditor?.visible)originalEditor.hide();
      return figmaHost.show(value);
    }
    if(method==='hide'){if(activeSurface==='figma'){activeSurface='none';surfaceRequest++;}return figmaHost.hide();}
    if(method==='updateBounds')return figmaHost.updateBounds(value);
    if(method==='setHeatmap'){
      if(!canShowSurface(event)||serviceStatus.state!=='ready')
        return {active:false,pending:false,reason:'请先打开 Figma 设计工作区'};
      return figmaHost.heatmap.set(value);
    }
    if(method==='clearHeatmap')return figmaHost.heatmap.clear();
    if(method==='getStatus')return figmaHost.status();
    if(method==='getAccountStatus')return figmaHost.getStatus();
    if(method==='login')return figmaHost.login();
    if(method==='createDraft')return figmaHost.createDraft();
    if(method==='getPendingDraft')return figmaHost.getPendingDraft();
    if(method==='openExternal')return figmaHost.openExternal(typeof value==='string'?value:value?.url);
    if(method==='revealBridgePlugin')return figmaHost.revealBridgePlugin(value||{});
    throw new Error('Unsupported Figma host operation');
  });
  ipcMain.on('authentic-editor:blocked', (event, value) => originalEditor?.recordRendererBlock(event, value));
}

async function serverIdentity(signal) {
  try {
    const timeout=AbortSignal.timeout(700);
    const response = await fetch(new URL('/__local/health', baseURL),{
      signal:signal?AbortSignal.any([signal,timeout]):timeout,
      redirect:'error',
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function matchesDesktopInstance(status){return status?.ok===true&&(status.product||status.app)==='astrix-workbench'&&status.version===layout.version&&(status.surface||status.profile)==='desktop'&&status.instanceId===instanceId;}
async function serverIsReady(signal){return matchesDesktopInstance(await serverIdentity(signal));}
async function availablePort(preferred){
  return new Promise((resolve,reject)=>{const probe=net.createServer();probe.once('error',reject);probe.listen(preferred,'127.0.0.1',()=>{const port=probe.address().port;probe.close(error=>error?reject(error):resolve(port));});});
}

function launchLocalServer(){
  const entry = path.join(layout.webRoot, 'server', 'index.mjs');
  const child = spawn(process.execPath,[entry],{
    cwd:layout.webRoot,
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1',ASTRIX_PORT:baseURL.port||'80',M0_LOCAL_PORT:baseURL.port||'80',PORT:baseURL.port||'80'},
    stdio:['ignore','pipe','pipe'],windowsHide:true,
  });
  child.stdout.on('data',data=>process.stdout.write(`[local server] ${data}`));
  child.stderr.on('data',data=>process.stderr.write(`[local server] ${data}`));
  return child;
}

async function ensureServer() {
  const existing=await serverIdentity();
  if(matchesDesktopInstance(existing)){reportLocalService({state:'ready'});return;}
  if(explicitURL)throw new Error(`指定地址 ${baseURL.origin} 未提供本次 Astrix ${layout.version} 桌面实例；请使用匹配的 ASTRIX_INSTANCE_ID，或移除 ASTRIX_URL / M0_LOCAL_URL 后由客户端启动。`);
  try{await availablePort(Number(baseURL.port)||80);}catch(error){
    if(error.code!=='EADDRINUSE')throw error;
    if(explicitPort)throw new Error(`指定端口 ${baseURL.port} 已被其他服务占用，不能连接旧版或其他 Astrix 实例；请关闭该服务或选择其他 ASTRIX_PORT。`);
    baseURL.port=String(await availablePort(0));
  }
  diagnostics.url=baseURL.href;
  await fs.access(path.join(layout.webRoot,'server','index.mjs'));
  await localService.start();
}

async function writeSmokeResult(extra = {}) {
  if (smokeResultWritten) return;
  smokeResultWritten = true;
  const directory = statePaths.diagnosticsDir;
  await fs.mkdir(directory, { recursive: true });
  if (mainWindow && !mainWindow.isDestroyed()) {
    const screenshot = await mainWindow.webContents.capturePage();
    await fs.writeFile(path.join(directory, 'desktop-smoke.png'), screenshot.toPNG());
  }
  await fs.writeFile(path.join(directory, 'desktop-smoke.json'), JSON.stringify({ ...diagnostics, nativeEditor: originalEditor?.status(), ...extra }, null, 2));
}

function isCanvasInviteURL(value) {
  try {const url=new URL(value);return isLocalURL(value)&&url.pathname==='/local-canvas/index.html'&&/^[A-Za-z0-9_-]{24}$/.test(url.searchParams.get('invite')||'');}catch{return false;}
}

async function openCanvasWindow(invite) {
  if (!/^[A-Za-z0-9_-]{24}$/.test(invite||'')) throw new Error('协作邀请格式无效');
  if (canvasWindows.size>=8) throw new Error('最多同时打开 8 个协作窗口');
  const isolatedSession=session.fromPartition('m0-local-canvas');
  isolatedSession.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  isolatedSession.setPermissionCheckHandler(()=>false);
  isolatedSession.webRequest.onBeforeRequest((details,callback)=>{
    let allowed=/^(data:|blob:|devtools:)/.test(details.url);
    if(isLocalURL(details.url)){const url=new URL(details.url);allowed=url.pathname.startsWith('/local-canvas/')||url.pathname.startsWith('/__local/collaboration/');}
    callback({cancel:!allowed});
  });
  const peer=new BrowserWindow({width:1440,height:940,minWidth:1000,minHeight:680,title:'Astrix · 协作画布',backgroundColor:'#f7f8fb',show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,session:isolatedSession}});
  canvasWindows.add(peer);
  peer.once('closed',()=>canvasWindows.delete(peer));
  peer.once('ready-to-show',()=>peer.show());
  peer.webContents.setWindowOpenHandler(({url})=>{if(isCanvasInviteURL(url))openCanvasWindow(new URL(url).searchParams.get('invite')).catch(error=>dialog.showErrorBox('协作窗口未打开',error.message));return {action:'deny'};});
  peer.webContents.on('will-navigate',(event,legacyURL)=>{if(!isCanvasInviteURL(event.url??legacyURL))event.preventDefault();});
  peer.webContents.on('will-prevent-unload',()=>{
    peer.show();
    if(releaseServiceForQuit)cancelQuitPreparation();
  });
  const url=new URL('/local-canvas/index.html',baseURL);url.searchParams.set('invite',invite);
  try{await peer.loadURL(url.href);}catch(error){peer.destroy();throw error;}
  return peer;
}

async function createWindow() {
  const isolatedSession = session.fromPartition('persist:astrix-workbench');
  isolatedSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  isolatedSession.setPermissionCheckHandler(() => false);
  isolatedSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isLocalURL(details.url) || /^(data:|blob:|devtools:)/.test(details.url) || allowsFigmaThumbnailRequest(details);
    callback({ cancel: !allowed });
  });
  mainWindow = new BrowserWindow({
    width: 1480, height: 940, minWidth: 1000, minHeight: 680,
    title: 'Astrix', backgroundColor: '#f7f7f7',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 17, y: 17 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      session: isolatedSession,
    },
  });
  const window=mainWindow,contents=window.webContents;
  originalEditor = new OriginalEditorManager({ window: mainWindow, root: projectRoot, baseURL: baseURL.href,layout,statePaths });
  figmaHost = new FigmaHostManager({window:mainWindow,root:projectRoot,baseURL:baseURL.href,onStatus:status=>{
    if(!window.isDestroyed()&&!contents.isDestroyed()&&!contents.isCrashed()&&isLocalURL(contents.getURL()))
      contents.send('m0-local:figma-status',status);
  },onHeatmapStatus:status=>{
    if(!window.isDestroyed()&&!contents.isDestroyed()&&!contents.isCrashed()&&isLocalURL(contents.getURL()))
      contents.send('m0-local:figma-heatmap-status',status);
  }});
  // A Node-only reference for the desktop integration test; never exposed to
  // the browser page or to its context bridge.
  mainWindow.originalEditor = originalEditor;
  mainWindow.figmaHost = figmaHost;
  mainWindow.localDiagnostics = diagnostics;
  let closePrepared = false;
  let preparingClose = false;
  let releaseServiceForClose = null;
  const releaseCloseHold=()=>{
    releaseServiceForClose?.();releaseServiceForClose=null;
    setImmediate(()=>resumeWorkbenchRenderer?.());
  };
  let workbenchReady=false,rendererRecoveryURL=null,lastRendererRecovery=-Infinity;
  const closing=()=>shuttingDown||window.isDestroyed()||contents.isDestroyed()||
    closePrepared||preparingClose||Boolean(releaseServiceForClose)||Boolean(releaseServiceForQuit);
  const recoveryProblem=()=>{
    if(closing())return;
    dialog.showErrorBox('工作台页面未能恢复',serviceStatus.state==='failed'
      ? '本地服务尚未恢复，请重新打开 Astrix。'
      : '工作台页面发生故障，可通过「文件 → 工作台首页」重新打开。');
  };
  resumeWorkbenchRenderer=()=>{
    if(!rendererRecoveryURL||closing()||navigationTarget||
       serviceStatus.state==='starting'||serviceStatus.state==='recovering')return;
    const url=rendererRecoveryURL;
    rendererRecoveryURL=null;
    if(!contents.isCrashed())return;
    if(serviceStatus.state==='failed'){recoveryProblem();return;}
    lastRendererRecovery=Date.now();
    navigationTrace('renderer-recovery-start',{url});
    void openLocalPage(url).then(()=>navigationTrace('renderer-recovered',{url}),error=>{
      navigationTrace('renderer-recovery-failed',{url,error:error.message});
      if(error.code==='LOCAL_SERVICE_UNAVAILABLE'&&serviceStatus.state==='recovering'){
        rendererRecoveryURL=url;
        return;
      }
      if(error.code!=='LOCAL_RENDERER_GONE')recoveryProblem();
    });
  };
  contents.on('did-finish-load',()=>{
    if(isLocalURL(contents.getURL()))workbenchReady=true;
  });
  contents.on('render-process-gone',(_event,details)=>{
    diagnostics.errors.push({type:'renderer',...details});
    if(!workbenchReady||window.isDestroyed()||contents.isDestroyed()||shuttingDown)return;
    const url=contents.getURL();
    if(!isLocalURL(url)||!url.startsWith('http:'))return;
    figmaHost?.hide();
    if(!['abnormal-exit','crashed','killed','oom','memory-eviction'].includes(details?.reason)||
       Date.now()-lastRendererRecovery<60000){
      rendererRecoveryURL=null;
      setImmediate(()=>{if(!closing()&&contents.isCrashed())recoveryProblem();});
      return;
    }
    rendererRecoveryURL=url;
    setImmediate(()=>resumeWorkbenchRenderer?.());
  });
  mainWindow.on('close', event => {
    navigationTrace('close-request', { closePrepared, ready: originalEditor?.ready });
    if (closePrepared) return;
    if(!originalEditor?.ready&&!figmaHost?.hasLivePage()){
      releaseServiceForClose??=localService.hold();
      return;
    }
    event.preventDefault();
    if (preparingClose) return;
    preparingClose = true;
    releaseServiceForClose=localService.hold();
    (async()=>{await originalEditor?.flush();return await figmaHost?.prepareClose()!==false;})().then(allowed => {
      if(!allowed){preparingClose=false;releaseCloseHold();navigationTrace('figma-close-cancelled');return;}
      navigationTrace('close-files-flushed');
      closePrepared = true;
      originalEditor.allowClose = true;
      if (!mainWindow.isDestroyed()) mainWindow.close();
    }).catch(error => {
      navigationTrace('close-save-failed', { error: error.message });
      diagnostics.errors.push({ type: 'close-save', message: error.message });
      preparingClose = false;
      releaseCloseHold();
      if(error.code==='FIGMA_CLOSE_FAILED')dialog.showErrorBox('Figma 页面尚未关闭',error.message);
      else dialog.showErrorBox('文件尚未保存', `原版编辑器未能保存文件，窗口已保留。\n${error.message}`);
    });
  });
  mainWindow.webContents.on('will-prevent-unload', event => {
    navigationTrace('main-will-prevent-unload',{closePrepared,quitPrepared,navigationPrepared});
    if (closePrepared || quitPrepared || navigationPrepared) event.preventDefault();
    else if(releaseServiceForClose||releaseServiceForQuit){
      releaseCloseHold();
      cancelQuitPreparation();
    }
  });
  mainWindow.webContents.on('did-start-navigation',details=>{
    if(details.isMainFrame&&!details.isSameDocument)abortWebCapture();
  });
  mainWindow.once('closed', () => { abortWebCapture();resumeWorkbenchRenderer=null;originalEditor?.dispose();figmaHost?.dispose();releaseCloseHold(); });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if(isOAuthStartURL(url,baseURL)){openFigmaOAuthWindow(url);return{action:'deny'};}
    navigationTrace('window-open',{url});
    if (isCanvasInviteURL(url)) {
      openCanvasWindow(new URL(url).searchParams.get('invite')).catch(error => dialog.showErrorBox('协作窗口未打开',error.message));
      return { action: 'deny' };
    }
    // The local settings link uses target="_blank". Keep that usable inside the
    // one local application window without allowing remote popups.
    if (isLocalURL(url)) navigateLocalFromShell(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, legacyURL) => {
    const url=event.url??legacyURL;
    navigationTrace('will-navigate',{url});
    event.preventDefault();
    if (isLocalURL(url)) navigateLocalFromShell(url);
  });
  mainWindow.webContents.on('console-message', (details) => {
    if (diagnostics.console.length < 200) diagnostics.console.push({
      level: details.level, message: details.message, line: details.lineNumber, sourceId: details.sourceId,
    });
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) diagnostics.errors.push({ type: 'load', code, description, url });
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  await mainWindow.loadURL(new URL('/home',baseURL).href);
  if (process.argv.includes('--devtools')) mainWindow.webContents.openDevTools({ mode: 'detach' });
  if (smokeTest) {
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    await writeSmokeResult({ loaded: true, title: mainWindow.getTitle() });
    app.quit();
  }
}

app.on('window-all-closed', () => app.quit());

function installApplicationMenu(){
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'Astrix',submenu:[{role:'about'},{label:'打开原设计界面',click:()=>{app.relaunch({args:[...process.argv.slice(1).filter(argument=>argument!=='--legacy-ui'),'--legacy-ui']});app.quit();}},{type:'separator'},{role:'hide'},{role:'hideOthers'},{role:'unhide'},{type:'separator'},{role:'quit'}]},
    {label:'文件',submenu:[{label:'工作台首页',click:()=>navigateLocalFromShell(new URL('/home',baseURL).href)},{label:'项目与会话',click:()=>navigateLocalFromShell(new URL('/__local/projects',baseURL).href)},{label:'模型与工作区设置',click:()=>navigateLocalFromShell(new URL('/__local/settings',baseURL).href)}]},
    {role:'editMenu'},{role:'viewMenu'},{role:'windowMenu'},
  ]));
}
app.on('before-quit', event => {
  holdQuitService();
  if (!quitPrepared && (originalEditor?.ready || figmaHost?.hasLivePage())) {
    event.preventDefault();
    if (preparingQuit) return;
    preparingQuit = true;
    (async()=>{await originalEditor?.flush();return await figmaHost?.prepareClose()!==false;})().then(allowed => {if(!allowed){cancelQuitPreparation();return;}quitPrepared = true;if(originalEditor)originalEditor.allowClose = true;app.quit();}).catch(error => {
      cancelQuitPreparation();
      if(error.code==='FIGMA_CLOSE_FAILED')dialog.showErrorBox('Figma 页面尚未关闭',error.message);
      else dialog.showErrorBox('文件尚未保存', `原版编辑器未能保存文件，应用已保留。\n${error.message}`);
    });
    return;
  }
});
app.on('will-quit',()=>{
  shuttingDown=true;
  localService.stop();
  originalEditor?.dispose();
  figmaHost?.dispose();
});
process.on('SIGTERM', () => app.quit());

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const window=mainWindow&&!mainWindow.isDestroyed()?mainWindow:[...canvasWindows][0];
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
  });
  app.whenReady().then(async () => {
    if (process.platform === 'darwin' && app.dock) {
      try { app.dock.setIcon(app.isPackaged?path.join(process.resourcesPath,'astrix.icns'):path.join(layout.repositoryRoot,'客户端','build','astrix.icns')); } catch {}
    }
    installBridge();
    installApplicationMenu();
    await ensureServer();
    if(!shuttingDown)await createWindow();
  }).catch(async (error) => {
    if(shuttingDown)return;
    diagnostics.errors.push({ type: 'startup', message: error.message });
    if (smokeTest) await writeSmokeResult({ loaded: false });
    else dialog.showErrorBox('Astrix 启动失败', error.message);
    console.error(error);
    originalEditor?.dispose();
    figmaHost?.dispose();
    localService.stop();
    app.exit(1);
  });
}
