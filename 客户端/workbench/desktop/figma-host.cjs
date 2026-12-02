'use strict';
// Authored remote-web host. The WebContentsView layout approach was informed by
// jinny-wj/astrix-agent, commit 8da3e5b6bf8b3981f50a5e22b26d9484846795bf
// (客户端/desktop/main.ts); no recovered main/preload or login data is imported.
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { FigmaNativeHeatmap } = require('./figma-native-heatmap.cjs');
const { createFigmaHeatmapOverlay } = require('./figma-heatmap-overlay.cjs');
const { parseFigmaFilePath, parseFigmaTarget, canonicalizeFigmaTargetParameters } = require('../../../网页端/workbench/frontend-tools/figma-file-path.mjs');
const PARTITION = 'persist:m0-figma';
const DEFAULT_URL = 'https://www.figma.com/files';
const FILES_URL = 'https://www.figma.com/files/recent';
const NEW_DRAFT_URL = 'https://figma.new/';
const DRAFT_SIGN_IN_MAX_AGE_MS = 120_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const DRAFT_VIEW_HANDOFF_MS = 30_000;
const PASSIVE_PARAMETERS = new Set(['p', 't']);
const DRAFT_PARAMETERS = new Set(['node-id', 'page-id', 'mode', 'viewport', 'scaling', 'content-scaling', 'hide-ui']);
const WEB_PREFERENCES = Object.freeze({ partition: PARTITION, nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false });
const under = (candidate, root) => candidate === root || candidate.startsWith(root + path.sep);

function privateHost(host) {
  host=host.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if(!host||host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||!host.includes('.')&&!net.isIP(host))return true;
  if(net.isIPv4(host)){const[a,b]=host.split('.').map(Number);return a===0||a===10||a===127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a>=224;}
  if(net.isIPv6(host)){if(host==='::'||host==='::1'||/^f[cd]/i.test(host)||/^fe[89ab]/i.test(host))return true;const mapped=/^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);return mapped?privateHost(mapped[1]):/^::ffff:/i.test(host);}
  return false;
}
function publicHTTPS(value){try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&!privateHost(u.hostname)?u:null;}catch{return null;}}
function officialFigmaURL(value) {
  const url = publicHTTPS(value);
  return url && ['www.figma.com', 'figma.com'].includes(url.hostname) ? url : null;
}
function figmaAccountState(value) {
  const pathname = officialFigmaURL(value)?.pathname || '';
  if (/^\/files(?:\/|$)/.test(pathname)) return 'signed-in';
  if (/^\/(?:login|signup)(?:\/|$)/.test(pathname)) return 'signed-out';
  return 'unknown';
}
function draftFromURL(value) {
  const url = officialFigmaURL(value);
  if (!url) return null;
  const [, kind, fileKey, route] = url.pathname.split('/');
  if (!['design', 'file'].includes(kind) || !/^[a-zA-Z0-9]{12,128}$/.test(fileKey || '') || route === 'branch') return null;
  url.hostname = 'www.figma.com';
  url.pathname = url.pathname.replace(/^\/file\//, '/design/');
  canonicalizeFigmaTargetParameters(url);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (!DRAFT_PARAMETERS.has(key)) url.searchParams.delete(key);
  return { url: url.href, fileKey };
}

function waitForMainPage(popup, contents, url, match, { timeoutMs, timeoutMessage, probe, failureHint = '请重新打开后重试' }) {
  return new Promise((resolve, reject) => {
    let settled = false, checking = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (interval) clearInterval(interval);
      popup.removeListener('closed', closed);
      contents.removeListener('did-navigate', navigate);
      contents.removeListener('did-navigate-in-page', navigateInPage);
      contents.removeListener('did-fail-load', loadFailed);
      contents.removeListener('render-process-gone', rendererGone);
      contents.removeListener('destroyed', closed);
      if (error) reject(error);
      else resolve(result);
    }
    function visit(location) {
      try {
        const result = match(location);
        if (result) finish(null, result);
      } catch (error) {
        finish(error);
      }
    }
    function fail(message) { finish(new Error(`${message}。${failureHint}`)); }
    function navigate(_event, location, status) {
      if (status >= 400) fail(`Figma 页面加载失败（HTTP ${status}）`);
      else visit(location);
    }
    function navigateInPage(_event, location, isMainFrame) {
      if (isMainFrame) visit(location);
    }
    function loadFailed(_event, code, _description, _url, mainFrame) {
      if (mainFrame && code !== -3) fail(`Figma 页面加载失败（${code}）`);
    }
    function rendererGone() { fail('Figma 网页进程已退出'); }
    function closed() { fail('Figma 窗口已关闭'); }
    function loadRejected(error) {
      if (error?.code !== 'ERR_ABORTED') fail('Figma 页面未能打开');
    }
    async function checkSession() {
      if (checking || settled) return;
      checking = true;
      try {
        const status = await probe();
        if (status.state === 'signed-in') finish(null, status);
      } finally { checking = false; }
    }
    const timeout = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);
    const interval = probe ? setInterval(() => { void checkSession().catch(() => {}); }, 1500) : null;
    popup.once('closed', closed);
    contents.on('did-navigate', navigate);
    contents.on('did-navigate-in-page', navigateInPage);
    contents.on('did-fail-load', loadFailed);
    contents.once('render-process-gone', rendererGone);
    contents.once('destroyed', closed);
    try { void contents.loadURL(url).catch(loadRejected); }
    catch (error) { loadRejected(error); }
  });
}

function probeFigmaAccount(net, session) {
  return new Promise(resolve => {
    // Electron's fetch Response can omit the final URL. Observe redirects
    // directly using the cookie jar belonging to the editor's partition.
    let location = FILES_URL, redirects = 0, settled = false;
    const request = net.request({
      url: location, session, useSessionCookies: true, redirect: 'manual', cache: 'no-store',
    });
    function finish(state = 'unknown') {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ state });
      request.abort();
    }
    const timeout = setTimeout(finish, 8000);
    request.on('redirect', (_status, _method, destination) => {
      if (!officialFigmaURL(destination) || ++redirects > 5) return finish();
      if (figmaAccountState(destination) === 'signed-out') return finish('signed-out');
      location = destination;
      request.followRedirect();
    });
    request.on('response', response => {
      response.on('error', () => finish());
      finish(response.statusCode >= 200 && response.statusCode < 300 ? figmaAccountState(location) : 'unknown');
    });
    request.on('error', () => finish());
    request.end();
  });
}
// Only previews in the local Workbench renderer use this exception. It does
// not grant remote scripts, XHR, frames or the native Figma view new access.
function allowsFigmaThumbnailRequest(details){
  if(details?.resourceType!=='image'||typeof details.url!=='string')return false;
  const u=publicHTTPS(details.url),authority=/^https:\/\/([^/?#]+)/i.exec(details.url)?.[1];
  // Inspect the original authority as URL normalizes an explicit :443 away.
  return Boolean(u&&authority&&!/[:@\\]/.test(authority)&&/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*figma\.com$/.test(u.hostname));
}
function isFigmaNavigation(value){const u=publicHTTPS(value);return Boolean(u&&(u.hostname==='figma.new'||u.hostname==='figma.com'||u.hostname.endsWith('.figma.com')));}
function normalizeFigmaURL(value){const u=publicHTTPS(value);if(!u||!['figma.new','figma.com','www.figma.com'].includes(u.hostname))throw new Error('请使用官方 Figma HTTPS 文件或首页链接');if(u.hostname==='figma.new'){if(u.pathname!=='/')throw new Error('figma.new 链接无效');}else if(!/^\/(?:$|(?:design|file|proto|board|slides|draw|make|files)(?:\/|$))/.test(u.pathname))throw new Error('请使用 Figma 文件、项目首页或 figma.new 链接');return u.href;}
function allowsRemoteRequest(value){try{const u=new URL(value);if(['data:','blob:'].includes(u.protocol))return true;return ['https:','wss:'].includes(u.protocol)&&!u.username&&!u.password&&!u.port&&!privateHost(u.hostname);}catch{return false;}}
const BRIDGE_METHODS=Object.freeze({pair:'POST',selection:'POST',pull:'GET',ack:'POST'});
function bridgeEndpoint(value,baseURL){
  try{
    const url=new URL(value),base=new URL(baseURL);
    // The development manifest uses localhost for the plugin's HTTP requests.
    if(url.protocol!=='http:'||!['127.0.0.1','localhost'].includes(url.hostname)||url.port!==base.port||url.username||url.password||url.hash)return null;
    const route=url.pathname.match(/^\/__local\/figma\/bridge\/(pair|selection|pull|ack)$/)?.[1];
    return route?BRIDGE_METHODS[route]:null;
  }catch{return null;}
}
function opaqueChildFrame(frame,contents){try{return Boolean(frame&&contents&&!frame.detached&&frame!==contents.mainFrame&&frame.top===contents.mainFrame&&frame.origin==='null');}catch{return false;}}
function ownsRequest(details,contents){return Boolean(contents&&(details.webContents===contents||Number.isInteger(contents.id)&&details.webContentsId===contents.id));}
function allowsBridgeRequest(details,baseURL,contents){const expected=bridgeEndpoint(details.url,baseURL);return Boolean(expected&&ownsRequest(details,contents)&&isFigmaNavigation(contents.getURL())&&opaqueChildFrame(details.frame,contents)&&(details.method===expected&&details.resourceType==='xhr'||details.method==='OPTIONS'&&['xhr','other'].includes(details.resourceType)));}
function allowsBridgeHeaders(details,baseURL,contents){if(!allowsBridgeRequest(details,baseURL,contents))return false;const headers=Object.fromEntries(Object.entries(details.requestHeaders||{}).map(([k,v])=>[k.toLowerCase(),v]));if(headers.origin!=='null')return false;if(details.method==='OPTIONS'){if(headers['access-control-request-method']!==bridgeEndpoint(details.url,baseURL))return false;if(String(headers['access-control-request-headers']||'').split(',').some(name=>name.trim()&&!['authorization','content-type'].includes(name.trim().toLowerCase())))return false;}return true;}
function contextFromURL(value){
  try{
    const u=new URL(value);
    if(!isFigmaNavigation(value))return{fileKey:null,nodeId:null};
    const fileKey=parseFigmaFilePath(u.pathname)?.fileKey||null;
    const nodeId=fileKey?parseFigmaTarget(u)?.targetId||null:null;
    return{fileKey,nodeId};
  }catch{return{fileKey:null,nodeId:null};}
}
function normalizeProjectId(value){if(value===undefined||value===null||value==='')return null;if(!['string','number'].includes(typeof value)||!/^[A-Za-z0-9_-]{1,128}$/.test(String(value)))throw new Error('Figma 项目标识无效');return String(value);}
function normalizeBounds(value){if(!value||!['x','y','width','height'].every(k=>typeof value[k]==='number'&&Number.isFinite(value[k])&&Math.abs(value[k])<=100000))throw new Error('Figma 容器需要有限 CSS 像素矩形');return Object.fromEntries(['x','y','width','height'].map(k=>[k,Math.round(value[k])]));}
function permitsGesturePermission(permission,{trusted=false,visible=false,recentGesture=false,isMainFrame=false}={}){return trusted&&visible&&recentGesture&&isMainFrame&&['clipboard-read','clipboard-sanitized-write','fullscreen'].includes(permission);}
function isTrustedLocalMainFrame(event,window,baseURL){try{const u=new URL(event.senderFrame?.url||'');return Boolean(window&&!window.isDestroyed()&&event.sender===window.webContents&&event.senderFrame===window.webContents.mainFrame&&u.origin===new URL(baseURL).origin&&!u.username&&!u.password);}catch{return false;}}

function sameLoadTarget(left, right, { ignoreHash = false } = {}) {
  if (!left || !right) return false;
  function target(value) {
    const url = new URL(value);
    if (officialFigmaURL(value)) {
      url.hostname = 'www.figma.com';
      const design = /^\/(?:design|file)\/([A-Za-z0-9_-]{1,128})(?:\/([^/]+))?\/?$/.exec(url.pathname);
      if (design && design[2] !== 'branch') url.pathname = '/design/' + design[1];
      canonicalizeFigmaTargetParameters(url,{includeHash:!ignoreHash});
    }
    for (const key of PASSIVE_PARAMETERS) url.searchParams.delete(key);
    url.searchParams.sort();
    if (ignoreHash) url.hash = '';
    return url.href;
  }
  return target(left) === target(right);
}

function ownerAllowsFigma(value, baseURL, projectId) {
  try {
    const url = new URL(value);
    if (url.origin !== baseURL.origin || url.username || url.password) return false;
    const projectParam = url.pathname === '/aicode-v2' ? 'id' :
      url.pathname === '/figma-workspace.html' ? 'projectId' : null;
    if (!projectParam) return false;
    const shownProject = url.searchParams.get(projectParam);
    return !shownProject || shownProject === projectId;
  } catch {
    return false;
  }
}

class FigmaHostManager {
  constructor({window,root,baseURL,onStatus=()=>{},onHeatmapStatus=()=>{},electron,fetch:fetcher=globalThis.fetch,navigationTimeoutMs=NAVIGATION_TIMEOUT_MS}){
    this.electron=electron||require('electron');this.window=window;this.ownerContents=window.webContents;this.root=root;this.baseURL=new URL(baseURL);this.fetch=fetcher;this.onStatus=onStatus;this.view=null;this.visible=false;this.loading=false;this.url=null;this.projectId=null;this.bounds=null;this.title='Figma';this.error=null;this.disposed=false;this.authWindows=new Set();this.gestures=new WeakMap();this.initialized=false;this.navigationGeneration=0;
    this.draftSignInUntil = 0;
    this.draftAuthRevision = 0;
    this.pendingDraft = null;
    this.pendingDraftView = null;
    this.navigationTimeoutMs = navigationTimeoutMs;
    this.ownerNavigationURL = null;
    this.ownerNavigationGeneration = 0;
    this.ownerNavigationResume = null;
    this.viewAttached = false;
    this.recovering = false;
    this.canceledNavigation = false;
    this.lastRendererRecovery = -Infinity;
    this.heatmap=new FigmaNativeHeatmap({
      getHost:()=>this.heatmapHost(),
      overlay:createFigmaHeatmapOverlay({electron:this.electron,window,onStatus:status=>this.heatmap?.overlayChanged(status)}),
      read:(target,options)=>this.readHeatmapViewport(target,options),
      onStatus:onHeatmapStatus,
    });
    this.resize = () => this.applyBounds();
    this.navigation = (details,url,inPlace,mainFrame) => {
      if (!(details?.isMainFrame ?? mainFrame) || (details?.isSameDocument ?? inPlace)) return;
      if (!this.ownerNavigationURL && this.visible) {
        const frame=this.ownerContents.mainFrame;
        this.ownerNavigationResume = {url:this.ownerContents.getURL(),frame,frameURL:frame?.url,projectId:this.projectId,view:this.view};
      }
      this.ownerNavigationGeneration++;
      this.ownerNavigationURL = details?.url || url;
      this.hide({retainOwnerNavigation:true});
      this.updateDraftWindowVisibility();
    };
    this.navigated = () => {
      this.ownerNavigationURL = null;
      this.hide();
      this.updateDraftWindowVisibility();
    };
    this.ownerInPage = (_event,url,mainFrame) => {
      if (!mainFrame) return;
      if (!ownerAllowsFigma(url,this.baseURL,this.projectId)) this.hide();
      this.updateDraftWindowVisibility();
    };
    this.ownerLoadFailed = (_event,_code,_description,url,mainFrame) => {
      if (mainFrame) this.restoreFailedOwnerNavigation(url);
    };
    this.ownerLoadStopped = () => {
      const url=this.ownerNavigationURL,generation=this.ownerNavigationGeneration;
      if (!url) return;
      // A cancelled provisional navigation can stop without any failure event.
      setImmediate(()=>{
        if (!this.disposed && !this.ownerContents.isDestroyed() && generation===this.ownerNavigationGeneration &&
            !this.ownerContents.isLoadingMainFrame()) this.restoreFailedOwnerNavigation(url);
      });
    };
    window.on('resize',this.resize);
    this.ownerContents.on('did-start-navigation',this.navigation);
    this.ownerContents.on('did-navigate',this.navigated);
    this.ownerContents.on('did-navigate-in-page',this.ownerInPage);
    this.ownerContents.on('did-fail-load',this.ownerLoadFailed);
    this.ownerContents.on('did-fail-provisional-load',this.ownerLoadFailed);
    this.ownerContents.on('did-stop-loading',this.ownerLoadStopped);
  }
  restoreFailedOwnerNavigation(url) {
    if (url !== this.ownerNavigationURL || this.disposed || this.window.isDestroyed() || this.ownerContents.isDestroyed()) return;
    const resume = this.ownerNavigationResume;
    this.ownerNavigationURL = null;
    this.ownerNavigationResume = null;
    if (resume && !this.closeAttempt && !this.ownerContents.isCrashed?.() && this.ownerContents.mainFrame === resume.frame &&
        resume.frame?.url === resume.frameURL && this.ownerContents.getURL() === resume.url &&
        ownerAllowsFigma(resume.url,this.baseURL,resume.projectId) &&
        this.projectId === resume.projectId && this.view === resume.view) {
      this.visible = true;
      this.applyBounds();
      this.emit();
    }
    this.updateDraftWindowVisibility();
  }
  status(){return{available:!this.disposed,mode:'remote-figma-web',visible:this.viewAttached,loading:this.loading,recovering:this.recovering,canceledNavigation:this.canceledNavigation,url:this.url,...contextFromURL(this.url),title:this.title,error:this.error,projectId:this.projectId,bounds:(this.hasLivePage()?this.view.getBounds():null)||this.bounds};}
  emit(){if(!this.disposed)this.onStatus(this.status());}
  heatmapHost(){
    const contents=this.view?.webContents;
    if(this.disposed||this.loading||this.error||this.ownerNavigationURL||!this.hasLivePage()||
      this.committedNavigation!==this.navigationGeneration||this.projectId!==this.committedProject||
      !ownerAllowsFigma(this.ownerContents.getURL(),this.baseURL,this.projectId))return null;
    const {fileKey}=contextFromURL(contents.getURL());
    if(!fileKey||fileKey!==contextFromURL(this.committedURL).fileKey)return null;
    return {ready:true,fileKey,projectId:this.projectId,guestId:contents.id,generation:this.navigationGeneration,
      visible:this.viewAttached&&this.window.isVisible?.()!==false&&!this.window.isMinimized?.(),
      bounds:this.view.getBounds(),zoomFactor:contents.getZoomFactor?.()??1};
  }
  async readHeatmapViewport(target,{scope,includeGeometry,signal}){
    const url=new URL('/__local/figma/authorship/viewport',this.baseURL);
    url.searchParams.set('projectId',target.projectId);
    const response=await this.fetch(url,{
      method:'POST',headers:{'Content-Type':'application/json',Origin:this.baseURL.origin},
      body:JSON.stringify({target,scope,includeGeometry}),redirect:'error',
      signal:AbortSignal.any([signal,AbortSignal.timeout(includeGeometry?6500:3500)]),
    });
    const value=await response.json();
    if(!response.ok)throw new Error(value.error||'无法读取 Figma 画布热区');
    return value;
  }
  observeHeatmapPull(details){
    const contents=this.view?.webContents;
    if(!details.statusCode||details.statusCode<200||details.statusCode>=300||details.method!=='GET'||
      !allowsBridgeRequest(details,this.baseURL,contents))return;
    const url=new URL(details.url);
    if(!url.pathname.endsWith('/pull')||url.searchParams.size!==2||
      url.searchParams.getAll('fileKey').length!==1||url.searchParams.getAll('sessionId').length!==1)return;
    this.heatmap.observePull({fileKey:url.searchParams.get('fileKey'),sessionId:url.searchParams.get('sessionId'),
      guestId:contents.id,generation:this.navigationGeneration});
  }
  async getStatus() {
    if (this.disposed) return { state: 'unknown' };
    this.initializeSession();
    if (!this.accountProbe) {
      const revision = this.draftAuthRevision;
      const accountProbe = probeFigmaAccount(this.electron.net, this.session)
        .catch(() => ({ state: 'unknown' }))
        .then(status => {
          if (revision !== this.draftAuthRevision) {
            return { state: this.draftSignInUntil > Date.now() ? 'signed-in' : 'unknown' };
          }
          if (status.state === 'signed-in') this.draftSignInUntil = Date.now() + DRAFT_SIGN_IN_MAX_AGE_MS;
          else if (status.state === 'signed-out') this.draftSignInUntil = 0;
          return status;
        })
        .finally(() => { if (this.accountProbe === accountProbe) this.accountProbe = null; });
      this.accountProbe = accountProbe;
    }
    return this.accountProbe;
  }
  makeFigmaWindow(title, { show = true, width = 760, height = 860 } = {}) {
    if (this.disposed) throw new Error('Figma 网页宿主已关闭');
    this.initializeSession();
    return new this.electron.BrowserWindow({
      parent: this.window, title, width, height, show,
      webPreferences: { ...WEB_PREFERENCES, session: this.session },
    });
  }
  resumeWorkspaceAfterLogin(projectId, targetURL, signedOutGeneration) {
    if (!targetURL || this.disposed || !this.hasLivePage() || projectId !== this.projectId || targetURL !== this.workspaceTarget) return;
    const currentURL = this.view.webContents.getURL();
    if (figmaAccountState(currentURL) === 'signed-out' ||
        signedOutGeneration === this.navigationGeneration && sameLoadTarget(currentURL, targetURL)) this.navigate(targetURL);
  }
  login() {
    if (this.loginFlight) {
      this.loginWindow?.focus();
      return this.loginFlight;
    }
    this.loginFlight = (async () => {
      const {projectId, workspaceTarget:targetURL, navigationGeneration} = this;
      const status = await this.getStatus();
      if (status.state === 'signed-in') {
        this.resumeWorkspaceAfterLogin(projectId, targetURL);
        return status;
      }
      const popup = this.makeFigmaWindow('登录 Figma 画布');
      this.loginWindow = popup;
      this.secureAuthWindow(popup, { reloadWorkspace: false });
      try {
        // An identity provider can complete in a child window. Check the same
        // official Figma session even if the original window never navigates.
        const result = await waitForMainPage(popup, popup.webContents, FILES_URL, url => (
          figmaAccountState(url) === 'signed-in' ? { state: 'signed-in' } : null
        ), { timeoutMs: 300000, timeoutMessage: '等待 Figma 登录超时，请重试', probe: () => this.getStatus() });
        // A probe started before the login completed can still return the old session.
        this.draftAuthRevision++;
        this.accountProbe = null;
        this.draftSignInUntil = Date.now() + DRAFT_SIGN_IN_MAX_AGE_MS;
        this.resumeWorkspaceAfterLogin(projectId, targetURL, status.state === 'signed-out' ? navigationGeneration : undefined);
        return result;
      } finally {
        this.loginWindow = null;
        if (!popup.isDestroyed()) popup.destroy();
      }
    })().finally(() => { this.loginFlight = null; });
    return this.loginFlight;
  }
  updateDraftWindowVisibility() {
    const popup = this.draftWindow;
    if (!this.draftRevealReady || !popup || popup.isDestroyed()) return;
    let shouldShow = false;
    try {
      const owner = new URL(this.ownerContents.getURL());
      shouldShow = !this.ownerNavigationURL && owner.origin === this.baseURL.origin && ['/', '/home', '/home/'].includes(owner.pathname);
    } catch {}
    if (shouldShow === popup.isVisible()) return;
    if (shouldShow) popup.show();
    else popup.hide();
  }
  getPendingDraft() {
    return this.draftFlight || (this.pendingDraft && this.checkPendingDraftBinding());
  }
  async checkPendingDraftBinding() {
    const draft = this.pendingDraft;
    if (!draft || this.disposed) return draft;
    const url = new URL('/__local/figma/workspace/drafts', this.baseURL);
    url.searchParams.set('fileKey', draft.fileKey);
    try {
      const signal = AbortSignal.timeout(2000);
      const response = await this.fetch(url, {headers:{Origin:this.baseURL.origin},cache:'no-store',redirect:'error',signal});
      if (response.status === 200) {
        const result = await response.json();
        if (!signal.aborted && !this.disposed && this.pendingDraft === draft &&
            result?.fileKey === draft.fileKey && result.bound === true) this.pendingDraft = null;
      }
    } catch { /* Without a persisted binding, keep the exact draft available for retry. */ }
    return this.pendingDraft;
  }
  makeDraftWindow() {
    if (this.disposed) throw new Error('Figma 网页宿主已关闭');
    this.initializeSession();
    const { BaseWindow, WebContentsView } = this.electron;
    const popup = new BaseWindow({ parent: this.window, title: 'Figma 正在创建草稿', width: 760, height: 860, show: false });
    let view;
    try {
      view = new WebContentsView({ webPreferences: { ...WEB_PREFERENCES, session: this.session } });
      popup.contentView.addChildView(view);
      view.setVisible(true);
    } catch (error) {
      popup.destroy();
      if (view && !view.webContents.isDestroyed()) view.webContents.close({waitForBeforeUnload:false});
      throw error;
    }
    const contents = view.webContents;
    const stage = { popup, view, contents, ready: false, failed: false, expiry: null };
    const failStage = () => {
      stage.failed = true;
      if (this.pendingDraftView === stage) setImmediate(() => {
        if (this.pendingDraftView === stage) this.releasePendingDraftView();
      });
    };
    const on = {
      'will-navigate': (event, legacyURL) => {
        if (!officialFigmaURL(event.url ?? legacyURL)) event.preventDefault();
      },
      'will-redirect': event => {
        if (event.isMainFrame && !officialFigmaURL(event.url)) event.preventDefault();
      },
      'did-start-navigation': (details, _url, inPlace, mainFrame) => {
        if ((details?.isMainFrame ?? mainFrame) && !(details?.isSameDocument ?? inPlace)) stage.ready = false;
      },
      'dom-ready': () => { stage.ready = Boolean(draftFromURL(contents.getURL())); },
      'did-navigate': (_event, _url, status) => { if (status >= 400) failStage(); },
      'did-fail-load': (_event, code, _description, _url, mainFrame) => {
        if (mainFrame && code !== -3) failStage();
      },
      'render-process-gone': failStage,
    };
    const resize = () => {
      const [width, height] = popup.getContentSize();
      view.setBounds({x:0,y:0,width,height});
    };
    const closeContents = () => {
      if (!contents.isDestroyed()) contents.close({waitForBeforeUnload:false});
    };
    for (const [event, handler] of Object.entries(on)) contents.on(event, handler);
    popup.on('resize', resize);
    popup.once('closed', closeContents);
    resize();
    contents.setWindowOpenHandler(({ url }) => {
      if (draftFromURL(url)) void contents.loadURL(url).catch(() => {});
      return { action: 'deny' };
    });
    stage.release = ({ keepView = false } = {}) => {
      clearTimeout(stage.expiry);
      for (const [event, handler] of Object.entries(on)) contents.removeListener(event, handler);
      popup.removeListener('resize', resize);
      popup.removeListener('closed', closeContents);
      if (!popup.isDestroyed()) {
        popup.contentView.removeChildView(view);
        popup.destroy();
      }
      if (!keepView) closeContents();
    };
    return stage;
  }
  releasePendingDraftView() {
    const stage = this.pendingDraftView;
    this.pendingDraftView = null;
    stage?.release();
  }
  adoptDraftView(url) {
    const stage = this.pendingDraftView;
    if (!stage || this.hasLivePage() || !sameLoadTarget(url, stage.draft.url)) return false;
    const {contents} = stage;
    const currentURL = contents.isDestroyed() ? null : contents.getURL();
    const currentDraft = draftFromURL(currentURL);
    if (stage.failed || stage.popup.isDestroyed() || !sameLoadTarget(url, currentDraft?.url)) return false;
    this.pendingDraftView = null;
    stage.release({keepView:true});
    if (this.view) this.detachView();
    this.view = stage.view;
    this.bindView();
    const generation = this.beginNavigation(url);
    this.committedURL = currentURL;
    this.url = currentDraft.url;
    this.committedProject = this.projectId;
    this.committedNavigation = generation;
    this.title = contents.getTitle?.() || 'Figma';
    if (stage.ready || !contents.isLoadingMainFrame()) this.finishNavigation();
    else this.applyBounds();
    return true;
  }
  createDraft() {
    if (this.draftFlight) return this.draftFlight;
    this.draftFlight = (async () => {
      const pending = await this.checkPendingDraftBinding();
      if (pending) return pending;
      this.releasePendingDraftView();
      // The editor uses the same cookie partition as the recent account check.
      // Figma still authenticates the draft request and can require sign-in.
      if (this.loginFlight || Date.now() >= this.draftSignInUntil) await this.login();
      const stage = this.makeDraftWindow();
      const {popup,view} = stage;
      this.draftWindow = popup;
      // Normally the official shortcut commits a file immediately. Show Figma's
      // own page if it needs input, for example to choose a Drafts location.
      const reveal = setTimeout(() => {
        this.draftRevealReady = true;
        this.updateDraftWindowVisibility();
      }, 6000);
      try {
        const draft = await waitForMainPage(popup, view.webContents, NEW_DRAFT_URL, url => {
          if (figmaAccountState(url) === 'signed-out') {
            this.draftSignInUntil = 0;
            this.draftAuthRevision++;
            throw new Error('Figma 画布登录已过期。再次点击「新建设计稿」可重新登录。');
          }
          return draftFromURL(url);
        }, {
          timeoutMs: 90000,
          timeoutMessage: 'Figma 尚未返回新草稿，请先检查 Figma 草稿列表',
          failureHint: '请先检查 Figma 草稿列表',
        });
        this.pendingDraft = draft;
        if (!this.hasLivePage() && !this.disposed && !popup.isDestroyed() && !stage.failed) {
          popup.hide();
          stage.draft = draft;
          this.pendingDraftView = stage;
          stage.expiry = setTimeout(() => {
            if (this.pendingDraftView === stage) this.releasePendingDraftView();
          }, DRAFT_VIEW_HANDOFF_MS);
          stage.expiry.unref?.();
        }
        return draft;
      } finally {
        clearTimeout(reveal);
        this.draftRevealReady = false;
        this.draftWindow = null;
        if (this.pendingDraftView !== stage) stage.release();
      }
    })().finally(() => { this.draftFlight = null; });
    return this.draftFlight;
  }
  recent(contents,windowMs=4000){return Date.now()-(this.gestures.get(contents)||0)<windowMs;}
  trackGestures(contents){contents.on('before-input-event',(_event,input)=>{if(input.type==='keyDown'||input.type==='rawKeyDown')this.gestures.set(contents,Date.now());});contents.on('before-mouse-event',(_event,input)=>{if(input.type==='mouseDown')this.gestures.set(contents,Date.now());});}
  bridgeNetworkPermission(contents,name,origin,details){
    // Electron 38 does not expose a target URL on LNA permission requests. Grant
    // only an opaque child of this Figma view. The requesting origin and URL
    // identify that frame, and webRequest checks the exact target host, port,
    // path and method. A null WebContents check is denied.
    try{if(!['local-network-access','loopback-network'].includes(name)||!contents||contents!==this.view?.webContents||!this.visible||!isFigmaNavigation(contents.getURL())||details?.isMainFrame!==false||origin&&origin!=='null')return false;
    return contents.mainFrame.framesInSubtree.some(frame=>opaqueChildFrame(frame,contents)&&(!details.requestingUrl||frame.url===details.requestingUrl));}catch{return false;}
  }
  initializeSession(){
    if(this.initialized)return;this.initialized=true;const {session}=this.electron;this.session=session.fromPartition(PARTITION);
    // Public HTTPS resources and WSS are left to Chromium's web security so
    // Figma CDNs, collaboration and federated login work normally. Loopback,
    // local network literals, file/custom schemes and insecure requests remain
    // unavailable except the four paired-plugin XHR endpoints below. The local
    // application session is unchanged. Origin is checked again before headers
    // leave Chromium; no Origin or Authorization header is synthesized here.
    this.session.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!allowsRemoteRequest(details.url)&&!allowsBridgeRequest(details,this.baseURL,this.view?.webContents)}));
    this.session.webRequest.onBeforeSendHeaders((details,callback)=>{const local=!allowsRemoteRequest(details.url);callback({cancel:local&&!allowsBridgeHeaders(details,this.baseURL,this.view?.webContents),requestHeaders:details.requestHeaders});});
    this.session.webRequest.onCompleted?.({urls:['http://localhost/*','http://127.0.0.1/*']},details=>this.observeHeatmapPull(details));
    const permission=(contents,name,url,details)=>permitsGesturePermission(name,{trusted:contents===this.view?.webContents&&isFigmaNavigation(contents?.getURL())&&isFigmaNavigation(url||''),visible:this.visible,recentGesture:this.recent(contents),isMainFrame:details?.isMainFrame===true});
    this.session.setPermissionRequestHandler((contents,name,callback,details)=>callback(this.bridgeNetworkPermission(contents,name,null,details)||permission(contents,name,details?.requestingUrl||contents?.getURL(),details)));
    this.session.setPermissionCheckHandler((contents,name,origin,details)=>this.bridgeNetworkPermission(contents,name,origin,details)||permission(contents,name,details?.requestingUrl||origin,details));
    this.download=(_event,item,contents)=>{if(this.disposed||contents!==this.view?.webContents||!this.visible||!isFigmaNavigation(contents.getURL())||!this.recent(contents,30000)){_event.preventDefault();return;}item.setSaveDialogOptions?.({title:'保存 Figma 导出',defaultPath:path.join(this.electron.app.getPath('downloads'),path.basename(item.getFilename()||'figma-export')),properties:['showOverwriteConfirmation']});};
    this.session.on('will-download',this.download);
  }
  initialize(){
    if(this.hasLivePage())return;
    if(this.view){
      this.detachView();
      this.view=null;
    }
    this.initializeSession();
    const {WebContentsView}=this.electron;
    this.view=new WebContentsView({webPreferences:{...WEB_PREFERENCES,session:this.session}});
    this.bindView();
  }
  bindView(){
    const view=this.view,contents=view.webContents;
    const current=()=>!this.disposed&&view===this.view;
    view.setBackgroundColor('#f5f5f5');
    view.setVisible(false);
    this.trackGestures(contents);
    contents.on('will-navigate',(event,legacyURL)=>{
      const url=event.url??legacyURL;
      if(current()&&isFigmaNavigation(url)){this.requestedURL=url;return;}
      event.preventDefault();
      if(current()&&publicHTTPS(url)&&this.recent(contents))this.openAuthWindow(url);
    });
    contents.on('will-redirect',details=>{
      // Embedded frames can redirect while the editor is loading.
      if(details.isMainFrame!==true)return;
      if(!current()){details.preventDefault();return;}
      const {url}=details;
      if(isFigmaNavigation(url)){this.requestedURL=url;return;}
      details.preventDefault();
      if(publicHTTPS(url))this.openAuthWindow(url,{resumeLoading:true});
    });
    this.configurePopups(contents,{openFile:url=>{if(current())this.navigate(url);}});
    contents.on('did-start-navigation',(details,url,inPlace,mainFrame)=>{
      if(!current())return;
      if(!(details?.isMainFrame??mainFrame)||(details?.isSameDocument??inPlace))return;
      const next=details?.url||url;
      if(!isFigmaNavigation(next)||this.loading&&sameLoadTarget(next,this.requestedURL))return;
      this.beginNavigation(next);
    });
    const documentReady=()=>{
      if(current()&&this.committedNavigation===this.navigationGeneration&&sameLoadTarget(contents.getURL(),this.committedURL)&&
        (this.loading||this.timedOutNavigation===this.navigationGeneration))this.finishNavigation();
    };
    contents.on('dom-ready',documentReady);
    contents.on('did-finish-load',documentReady);
    const location=(_event,url,httpStatus)=>{
      if(!current()||!this.updateLocation(url))return;
      this.canceledNavigation=false;
      if(httpStatus>=400){
        this.committedNavigation=null;
        this.committedURL=null;
        this.committedProject=null;
        const message=httpStatus===403?'Figma 拒绝了内嵌画布请求（HTTP 403）。可点击「在 Figma 打开」查看当前稿件。':
          httpStatus===429?'Figma 请求过于频繁（HTTP 429）。请稍后重试，或点击「在 Figma 打开」。':
          `Figma 页面加载失败（HTTP ${httpStatus}）。请重新打开或在 Figma 中查看。`;
        this.finishNavigation(message);
        return;
      }
      this.committedURL=url;
      this.committedProject=this.projectId;
      this.committedNavigation=this.navigationGeneration;
      this.applyBounds();
      this.emit();
    };
    contents.on('did-navigate',location);
    contents.on('did-navigate-in-page',(_event,url,isMainFrame)=>{
      if(!current()||!isMainFrame)return;
      const pendingDocument=this.committedNavigation!==this.navigationGeneration;
      if(pendingDocument&&(!sameLoadTarget(url,this.requestedURL)||
        !sameLoadTarget(url,this.committedURL,{ignoreHash:true})))return;
      if(!this.updateLocation(url))return;
      this.canceledNavigation=false;
      this.committedURL=url;
      if(pendingDocument){
        this.committedNavigation=this.navigationGeneration;
        this.finishNavigation();
      }else this.emit();
    });
    contents.on('page-title-updated',(_event,title)=>{if(current()){this.title=String(title).slice(0,200)||'Figma';this.emit();}});
    contents.on('did-fail-load',(_event,code,description,url,mainFrame)=>{
      if(!current()||!mainFrame||code===-3||url&&url!==this.requestedURL&&url!==this.url)return;
      this.finishNavigation(`Figma 加载失败 (${code})：${description}`);
    });
    contents.on('render-process-gone',(_event,details)=>{
      if(current())this.recoverRenderer(view,contents,details?.reason||'unknown');
    });
    contents.on('will-prevent-unload',event=>{
      if(!current()||this.window.isDestroyed())return;
      const choice=this.electron.dialog.showMessageBoxSync(this.window,{type:'question',title:'Figma 请求保留页面',message:'Figma 网页阻止了离开。',detail:'请确认更改已在 Figma 保存后再离开；也可以留在页面继续操作。',buttons:['留在 Figma','仍然离开'],defaultId:0,cancelId:0});
      if(choice===1){event.preventDefault();return;}
      if(this.closeDecision){this.closeDecision(false);return;}
      this.restoreCanceledNavigation(contents);
    });
  }
  restoreCanceledNavigation(contents) {
    if(!this.loading||this.committedNavigation===this.navigationGeneration)return;
    if(!this.committedURL||this.committedProject!==this.projectId||contents.getURL()!==this.committedURL){
      this.finishNavigation('已留在原来的 Figma 页面。请保存编辑后重新打开。');
      return;
    }
    const url=this.committedURL;
    this.committedNavigation=++this.navigationGeneration;
    this.requestedURL=this.initialNavigationURL=this.url=url;
    if(figmaAccountState(url)!=='signed-out')this.workspaceTarget=url;
    this.canceledNavigation=true;
    this.finishNavigation();
  }
  recoverRenderer(view,contents,reason) {
    this.heatmap.reset();
    const error=`Figma 网页进程已退出：${reason}。请重新打开稿件。`;
    if(this.closeAttempt){this.finishNavigation(error);return;}
    const url=this.url,fileKey=contextFromURL(url).fileKey;
    const canRecover=this.visible&&!this.window.isDestroyed()&&!this.ownerContents.isDestroyed()&&
      !this.ownerNavigationURL&&this.projectId&&
      ownerAllowsFigma(this.ownerContents.getURL(),this.baseURL,this.projectId);
    const recoverable=['abnormal-exit','crashed','killed','oom','memory-eviction'].includes(reason);
    const now=Date.now();
    this.detachView();
    this.view=null;
    this.committedNavigation=null;
    if(!canRecover||!recoverable||!fileKey||/^(?:new|create|drafts|files)$/i.test(fileKey)||now-this.lastRendererRecovery<60000){
      this.finishNavigation(error);
      setImmediate(()=>this.releaseExitedRenderer(view,contents));
      return;
    }
    this.lastRendererRecovery=now;
    this.recovering=true;
    this.loading=true;
    this.error=null;
    clearTimeout(this.navigationTimer);
    this.navigationTimer=null;
    const generation=this.navigationGeneration,projectId=this.projectId;
    this.emit();
    setImmediate(()=>{
      this.releaseExitedRenderer(view,contents);
      if(this.disposed||generation!==this.navigationGeneration)return;
      if(!this.visible||this.window.isDestroyed()||this.ownerContents.isDestroyed()||
         this.closeAttempt||this.ownerNavigationURL||this.projectId!==projectId||
         !ownerAllowsFigma(this.ownerContents.getURL(),this.baseURL,projectId)){
        this.finishNavigation(error);
        return;
      }
      try{this.navigate(url,{recovering:true});}
      catch{this.finishNavigation(error);}
    });
  }
  releaseExitedRenderer(view,contents) {
    if(this.view===view||contents.isDestroyed())return;
    try{contents.close({waitForBeforeUnload:false});}catch{/* The exited renderer may already have been released. */}
  }
  configurePopups(contents,{openFile,reloadWorkspace=true}={}) {
    contents.setWindowOpenHandler(({url})=>{
      if(this.disposed)return{action:'deny'};
      if(openFile&&isFigmaNavigation(url)&&contextFromURL(url).fileKey){openFile(url);return{action:'deny'};}
      if(!publicHTTPS(url)||this.authWindows.size>=4)return{action:'deny'};
      return{action:'allow',overrideBrowserWindowOptions:{parent:this.window,width:620,height:820,title:'Figma 登录 · '+new URL(url).hostname,webPreferences:{...WEB_PREFERENCES,session:this.session}}};
    });
    contents.on('did-create-window',popup=>this.secureAuthWindow(popup,{reloadWorkspace}));
  }
  secureAuthWindow(popup,{reloadWorkspace=true,resumeLoading=false}={}) {
    if(this.disposed){popup.destroy();return;}
    this.authWindows.add(popup);
    const contents=popup.webContents;
    const view=this.view,projectId=this.projectId,generation=this.navigationGeneration;
    const targetURL=resumeLoading?this.requestedURL:this.workspaceTarget;
    const workspace=view?.webContents;
    const stillActive=()=>!this.disposed&&this.visible&&!this.ownerNavigationURL&&view===this.view&&
      projectId===this.projectId&&generation===this.navigationGeneration&&workspace&&!workspace.isDestroyed()&&
      !this.ownerContents.isDestroyed()&&ownerAllowsFigma(this.ownerContents.getURL(),this.baseURL,projectId);
    this.trackGestures(contents);
    this.configurePopups(contents,{reloadWorkspace:false});
    const navigation=(event,legacyURL)=>{if(!publicHTTPS(event.url??legacyURL))event.preventDefault();};
    contents.on('will-navigate',navigation);
    contents.on('will-redirect',event=>{if(event.isMainFrame)navigation(event);});
    const title=()=>{try{popup.setTitle('Figma 登录 · '+new URL(contents.getURL()).hostname);}catch{}};
    contents.on('did-navigate',title);
    contents.on('page-title-updated',event=>{event.preventDefault();title();});
    popup.on('closed',()=>{
      this.authWindows.delete(popup);
      if(!reloadWorkspace||!targetURL||!stillActive())return;
      if(!resumeLoading&&figmaAccountState(workspace.getURL())!=='signed-out')return;
      void this.getStatus().then(status=>{
        if(status.state==='signed-in'&&stillActive())this.navigate(targetURL);
      }).catch(()=>{});
    });
  }
  openAuthWindow(url,options) {
    const destination=publicHTTPS(url);
    if(!destination||this.authWindows.size>=4||this.disposed)return;
    const popup=new this.electron.BrowserWindow({parent:this.window,width:620,height:820,title:'Figma 登录 · '+destination.hostname,webPreferences:{...WEB_PREFERENCES,session:this.session}});
    this.secureAuthWindow(popup,options);
    void popup.loadURL(url).catch(()=>{});
  }
  beginNavigation(url,{recovering=false}={}) {
    this.heatmap.reset();
    const generation=++this.navigationGeneration;
    this.previousURL=this.committedURL;
    this.requestedURL=url;
    this.initialNavigationURL=url;
    this.url=url;
    this.loading=true;
    this.recovering=recovering;
    this.canceledNavigation=false;
    this.error=null;
    this.timedOutNavigation=null;
    clearTimeout(this.navigationTimer);
    this.navigationTimer=setTimeout(()=>{
      if(!this.disposed&&generation===this.navigationGeneration&&this.loading){
        this.finishNavigation('Figma 页面加载超时。请检查网络后重新打开，或在 Figma 中查看。',generation);
      }
    },this.navigationTimeoutMs);
    this.navigationTimer.unref?.();
    this.applyBounds();
    this.emit();
    return generation;
  }
  updateLocation(url) {
    const awaitingNavigation=this.loading||this.timedOutNavigation===this.navigationGeneration;
    if(!isFigmaNavigation(url)||awaitingNavigation&&url===this.previousURL&&url!==this.requestedURL)return false;
    const requestedFile=contextFromURL(this.requestedURL).fileKey, actualFile=contextFromURL(url).fileKey;
    if(awaitingNavigation&&requestedFile&&actualFile&&requestedFile!==actualFile)return false;
    this.url=url;
    return true;
  }
  finishNavigation(error=null,timedOutNavigation=null) {
    clearTimeout(this.navigationTimer);
    this.navigationTimer=null;
    this.loading=false;
    this.recovering=false;
    this.error=error;
    this.timedOutNavigation=timedOutNavigation;
    this.applyBounds();
    this.emit();
  }
  navigate(url,{recovering=false}={}) {
    if(this.disposed)throw new Error('Figma 网页宿主已关闭');
    if(!isFigmaNavigation(url))throw new Error('Figma 导航地址无效');
    this.initialize();
    const generation=this.beginNavigation(url,{recovering});
    const contents=this.view.webContents;
    void contents.loadURL(url).catch(error=>{
      if(!this.disposed&&this.view?.webContents===contents&&generation===this.navigationGeneration&&
         this.loading&&error.code!=='ERR_ABORTED'){
        this.finishNavigation(error.message);
      }
    });
  }
  show({url,bounds,projectId,retryFailed=true}={}) {
    if(this.disposed)throw new Error('Figma 网页宿主已关闭');
    if(this.window.isDestroyed()||this.ownerContents.isDestroyed())return this.hide();
    const nextProject = projectId === undefined ? this.projectId : normalizeProjectId(projectId);
    const ownerURL=this.ownerContents.getURL();
    if (this.ownerNavigationURL) return this.status();
    if (!ownerAllowsFigma(ownerURL,this.baseURL,nextProject)) {
      return ownerAllowsFigma(ownerURL,this.baseURL,this.projectId) ? this.status() : this.hide();
    }
    const sameProject = nextProject === this.projectId;
    if(!sameProject)this.heatmap.reset();
    const resumeCurrent = sameProject && url === this.url && isFigmaNavigation(url);
    const nextURL = url ? (resumeCurrent ? url : normalizeFigmaURL(url)) : (sameProject && this.workspaceTarget || DEFAULT_URL);
    const nextBounds = normalizeBounds(bounds || this.bounds);
    this.projectId = nextProject;
    if (!(resumeCurrent && figmaAccountState(nextURL) === 'signed-out')) this.workspaceTarget = nextURL;
    this.visible = true;
    this.bounds = nextBounds;
    if(this.adoptDraftView(nextURL)){this.emit();return this.status();}
    if(sameLoadTarget(nextURL,this.pendingDraftView?.draft.url))this.releasePendingDraftView();
    const reuseView=this.hasLivePage();
    this.initialize();
    const inFlight = reuseView && this.loading && (sameLoadTarget(nextURL,this.initialNavigationURL) || sameLoadTarget(nextURL,this.requestedURL));
    const loaded = reuseView && this.committedNavigation===this.navigationGeneration && sameLoadTarget(nextURL,this.url) && this.view.webContents.getURL();
    const sameFailedTarget=reuseView&&sameProject&&this.error&&
      (sameLoadTarget(nextURL,this.initialNavigationURL)||sameLoadTarget(nextURL,this.requestedURL)||sameLoadTarget(nextURL,this.url));
    if (!inFlight && (!loaded || this.error) && !(sameFailedTarget&&retryFailed===false)) this.navigate(nextURL);
    else {
      if(loaded)this.committedProject=nextProject;
      this.applyBounds();
    }
    this.emit();
    return this.status();
  }
  hide({retainOwnerNavigation=false}={}){
    if(!retainOwnerNavigation)this.ownerNavigationResume=null;
    this.visible=false;this.heatmap.clear();this.detachView();this.emit();return this.status();
  }
  updateBounds(bounds){this.bounds=normalizeBounds(bounds);this.applyBounds();this.emit();return this.status();}
  detachView(){
    this.heatmap.overlay.hide();
    if(!this.viewAttached||!this.view)return;
    this.viewAttached=false;
    if(this.window.isDestroyed())return;
    const contents=this.view.webContents;
    const restoreFocus=contents&&!contents.isDestroyed()&&contents.isFocused?.();
    this.view.setVisible(false);
    this.window.contentView.removeChildView(this.view);
    if(restoreFocus&&!this.ownerContents.isDestroyed())this.ownerContents.focus();
  }
  applyBounds(){
    if(!this.view||!this.bounds||this.disposed||this.window.isDestroyed())return;
    if(!this.hasLivePage()||this.ownerContents.isDestroyed()){
      this.detachView();
      return;
    }
    const [width,height]=this.window.getContentSize();
    const x=Math.max(0,Math.min(width,this.bounds.x)),y=Math.max(0,Math.min(height,this.bounds.y));
    if(!this.visible||this.error||this.ownerNavigationURL||this.committedNavigation!==this.navigationGeneration||
      !ownerAllowsFigma(this.ownerContents.getURL(),this.baseURL,this.projectId)||
      this.bounds.width<=1||this.bounds.height<=1||x>=width||y>=height){
      this.detachView();
      return;
    }
    const nextBounds={x,y,width:Math.min(width-x,this.bounds.width),height:Math.min(height-y,this.bounds.height)};
    const previousBounds=this.viewAttached?this.view.getBounds():null;
    if(previousBounds&&Object.keys(nextBounds).some(key=>nextBounds[key]!==previousBounds[key]))this.heatmap.overlay.hide();
    this.view.setBounds(nextBounds);
    if(!this.viewAttached){
      this.window.contentView.addChildView(this.view);
      this.viewAttached=true;
      this.view.setVisible(true);
    }
  }
  async openExternal(url){const target=normalizeFigmaURL(url||this.url||DEFAULT_URL);await this.electron.shell.openExternal(target);return{opened:true,url:target};}
  async revealBridgePlugin({projectId}={}){
    const id=normalizeProjectId(projectId??this.projectId),url=new URL('/__local/figma/metadata',this.baseURL);if(id!==null)url.searchParams.set('projectId',id);const response=await this.fetch(url,{headers:{Origin:this.baseURL.origin},signal:AbortSignal.timeout(10000)});const metadata=await response.json();if(!response.ok)throw new Error(metadata.error||'Figma 插件元数据不可用');
    if(typeof metadata.pluginDirectory!=='string'||typeof metadata.manifestPath!=='string')throw new Error('Figma 插件尚未生成');if(id!==null&&String(metadata.projectId)!==id)throw new Error('Figma 插件项目上下文不匹配');
    const directory=await fs.realpath(metadata.pluginDirectory),manifest=await fs.realpath(metadata.manifestPath),roots=[path.join(this.root,'.local-data','figma-plugin'),path.join(path.resolve(process.env.M0_LOCAL_DATA_DIR||path.join(this.root,'.local-data')),'figma-plugin')];let allowed=false;for(const root of roots){try{if(under(directory,await fs.realpath(root)))allowed=true;}catch{}}
    if(!allowed||path.basename(manifest)!=='manifest.json'||path.dirname(manifest)!==directory||!(await fs.stat(manifest)).isFile())throw new Error('Figma 插件路径不属于本项目生成目录');this.electron.shell.showItemInFolder(manifest);return{revealed:true,pluginDirectory:directory,manifestPath:manifest,installation:'请在 Figma Desktop 导入此 manifest，或发布团队私有插件后在当前文件运行。'};
  }
  hasLivePage(){
    const contents=this.view?.webContents;
    return Boolean(contents&&!contents.isDestroyed());
  }
  prepareClose({timeoutMs=20000}={}){
    if(this.closeAttempt)return this.closeAttempt;
    if(this.disposed||!this.hasLivePage())return Promise.resolve(true);
    const view=this.view,contents=view.webContents;let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});this.closeAttempt=promise;
    const cleanup=()=>{clearTimeout(timer);contents.removeListener('destroyed',destroyed);if(this.closeAttempt===promise)this.closeAttempt=null;this.closeDecision=null;};
    const destroyed=()=>{cleanup();if(this.view===view){this.detachView();this.view=null;}this.visible=false;this.loading=false;this.emit();resolve(true);};
    const timer=setTimeout(()=>{cleanup();reject(Object.assign(new Error('Figma 页面未完成关闭，窗口已保留；请确认网页状态后重试。'),{code:'FIGMA_CLOSE_FAILED'}));},timeoutMs);
    this.closeDecision=leave=>{if(leave)return;cleanup();resolve(false);};contents.once('destroyed',destroyed);
    try{contents.close({waitForBeforeUnload:true});}catch(error){cleanup();reject(Object.assign(error,{code:'FIGMA_CLOSE_FAILED'}));}
    return promise;
  }
  dispose(){if(this.disposed)return;this.disposed=true;this.visible=false;this.ownerNavigationResume=null;clearTimeout(this.navigationTimer);if(this.draftWindow&&!this.draftWindow.isDestroyed())this.draftWindow.destroy();this.releasePendingDraftView();for(const popup of this.authWindows){try{popup.destroy();}catch{}}this.authWindows.clear();if(this.download)this.session?.removeListener('will-download',this.download);
    const contents=this.view?.webContents;
    this.detachView();
    this.heatmap.dispose();
    this.view=null;
    if(contents&&!contents.isDestroyed())contents.close({waitForBeforeUnload:false});
    this.window.removeListener('resize',this.resize);this.ownerContents.removeListener('did-start-navigation',this.navigation);this.ownerContents.removeListener('did-navigate',this.navigated);this.ownerContents.removeListener('did-navigate-in-page',this.ownerInPage);this.ownerContents.removeListener('did-fail-load',this.ownerLoadFailed);this.ownerContents.removeListener('did-fail-provisional-load',this.ownerLoadFailed);this.ownerContents.removeListener('did-stop-loading',this.ownerLoadStopped);}
}
module.exports={FigmaHostManager,PARTITION,DEFAULT_URL,WEB_PREFERENCES,normalizeFigmaURL,isFigmaNavigation,allowsRemoteRequest,allowsFigmaThumbnailRequest,bridgeEndpoint,allowsBridgeRequest,allowsBridgeHeaders,contextFromURL,draftFromURL,normalizeBounds,normalizeProjectId,permitsGesturePermission,isTrustedLocalMainFrame};
