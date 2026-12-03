// Authored host/Plugin-Bridge adapter. It does not execute recovered Figma code.
import {parseFigmaFilePath,parseFigmaTarget,normalizeFigmaNodeId,normalizeFigmaPageId,canonicalizeFigmaTargetParameters} from './figma-file-path.mjs';
const $=id=>document.getElementById(id);
let projectId=new URLSearchParams(location.search).get('projectId')||'';
const state={url:'',fileKey:'',sessions:[],sessionId:'',selection:null,online:false,native:false,host:null,commandBusy:false,snapshot:null,exportData:null,aiWrite:false,ready:false,phase:'loading'};
let chatWriteState='loading',activePairingId='';
let oauthFlight=null,oauthSession={configured:false,authenticated:false,user:null};
let webLoginBusy=false,webLoginState='unknown';
let designPane='layers',switchingPane=false;
let disposed=false,directNative=window.m0LocalDesktop?.figmaHost||null,hostShown=false,hostPending=false,hostWanted=false,noticeTimer,contextKey='',savedURL='',pollFlight=null,directVersion=0,directInFlightVersion=0,persistTail=Promise.resolve();
let nativeProbe=null;
let pendingOpen=null,nativeLocate=null,openSequence=0;
let selectionExport=null,assetDialogTarget=null,exportStatusTimer;
let motionPanel=null,authorshipPanel=null,heatmapPanel=null,webCapturePanel=null,webCaptureCancelFlight=null;
let canvasHeatmap=null,canvasHeatmapSubscription=null;
let inspectedPrototype=null,inspectedAnnotations=null;
let serviceAvailable=true,serviceInitRetried=false,serviceEpoch=0,writeSettingsFlight=null;
const assetFormats=Object.freeze({PNG:'image/png',SVG:'image/svg+xml'});
const prototypeLabels=Object.freeze({NAVIGATE:'点击跳转',OVERLAY:'打开浮层',BACK:'返回上一屏'});
let nextBridgePoll=0;
const nativeProbeTimeout=20000;
const nativeProbeRetryDelay=1200;
// Leave time for the desktop host's 30-second navigation deadline.
const nativeLocateTimeout=45000;
const nativeLocateSettleTime=750;
const hostAcks=new Map();
const query=extra=>{const params=new URLSearchParams(extra);if(projectId)params.set('projectId',projectId);return params.toString();};
async function api(route,options={}){const response=await fetch(route,{...options,headers:{'content-type':'application/json',...options.headers}});const body=await response.json();if(!response.ok)throw Object.assign(Error(body.error?.message||body.error||`HTTP ${response.status}`),{status:response.status});return body;}
const bridge=(route,extra)=>'/__local/figma/bridge/'+route+'?'+query(extra);
const emit=(type,payload={})=>{if(parent!==window)parent.postMessage({source:'m0-local-figma',type,payload:{...payload,projectId}},location.origin);};
function notice(message,error=false){clearTimeout(noticeTimer);$('notice').textContent=message;$('notice').classList.toggle('error',error);$('notice').hidden=false;noticeTimer=setTimeout(()=>$('notice').hidden=true,error?10000:5000);}
function renderWebLogin() {
  const button=$('login-figma-web');
  const signedIn=webLoginState==='signed-in';
  button.hidden=!state.native;
  button.textContent=signedIn?'Figma 已登录':webLoginBusy?'等待 Figma 登录…':'连接 Figma';
  button.disabled=signedIn||webLoginBusy;
}
async function figmaWebAccount(action) {
  if(parent!==window) { emit('host-request',{action});return; }
  const native=window.m0LocalFigma;
  if(!native)return;
  try { applyWebAccount({action,status:await native[action==='login'?'login':'getStatus']()}); }
  catch(error) { applyWebAccount({action,error:error.message}); }
}
function applyWebAccount({action,status,error}) {
  if(action==='login')webLoginBusy=false;
  else if(webLoginBusy)return;
  if(status)webLoginState=status.state;
  renderWebLogin();
  if(error&&action==='login')notice(error,true);
}
$('login-figma-web').onclick=()=>{
  webLoginBusy=true;renderWebLogin();void figmaWebAccount('login');
};
function renderFileAuthorization() {
  const status=$('oauth-status'),connect=$('connect-oauth'),verify=$('verify-oauth');
  if(state.native&&connect.parentElement!==status.parentElement)status.after(connect,verify);
  status.textContent=oauthSession.authenticated?'文件读取已授权'+(oauthSession.user?.name?' · '+oauthSession.user.name:''):oauthSession.configured?'文件读取未授权':'文件授权待配置';
  connect.textContent=state.native?'文件授权':oauthSession.authenticated?'重新授权 Figma':'连接 Figma 账号';
  connect.disabled=!oauthSession.configured;
  verify.hidden=!oauthSession.authenticated;
  verify.disabled=!state.fileKey;
}
async function pollOAuth(){
  if(disposed||!serviceAvailable||oauthFlight)return oauthFlight;
  oauthFlight=(async()=>{try{
    oauthSession=await api('/api/auth/figma/session',{signal:AbortSignal.timeout(5000)});
    renderFileAuthorization();
  }catch{$('oauth-status').textContent='文件授权状态不可用';$('connect-oauth').disabled=true;$('verify-oauth').hidden=true;}
  })();try{return await oauthFlight;}finally{oauthFlight=null;}
}
$('connect-oauth').onclick=()=>{
  if(!oauthSession.configured)return;
  const params=new URLSearchParams({returnTo:'/figma-oauth-complete.html',...(state.native||directNative||(parent!==window&&parent.m0LocalDesktop?.isDesktop)?{handoff:'1'}:{direct:'1'})});
  window.open('/api/auth/figma/start?'+params,'_blank');
  notice('请在浏览器中完成 Figma 授权，连接状态会自动更新。');
};
$('verify-oauth').onclick=async()=>{
  const fileKey=state.fileKey;if(!fileKey||!oauthSession.authenticated)return;
  $('verify-oauth').disabled=true;
  try{const data=await api('/api/auth/figma/file-metadata?keys='+encodeURIComponent(fileKey));const item=data.files?.find(item=>item.key===fileKey);if(!item)throw Error(data.errors?.[0]?.message||'未能读取当前设计稿。');notice('OAuth 只读验证成功：'+item.name+'。设计稿未被修改。');}
  catch(error){notice('OAuth 只读验证失败：'+error.message,true);}finally{$('verify-oauth').disabled=!state.fileKey;}
};
function parseURL(value){
  const url=new URL(value||'https://www.figma.com/files');
  if(url.protocol!=='https:'||url.username||url.password||url.port||!['www.figma.com','figma.com','figma.new'].includes(url.hostname))throw Error('请使用正常的 https://www.figma.com 文件链接。');
  const file=parseFigmaFilePath(url.pathname);
  if(!file&&url.pathname.split('/')[3]==='branch')throw Error('Figma 分支链接不完整或标识无效。');
  return {url:url.href,fileKey:file?.fileKey||''};
}
function nativeLocation(value,fileKey){
  if(!value||!fileKey)return null;
  const url=new URL(value);
  const file=parseFigmaFilePath(url.pathname);
  if(file?.fileKey!==fileKey||!['design','file'].includes(file.kind))return null;
  const target=parseFigmaTarget(url);
  return target?{fileKey,...target}:null;
}
function sameNativeLocation(left,right){
  return Boolean(left&&right&&left.fileKey===right.fileKey&&left.targetId===right.targetId&&
    left.pageId===right.pageId&&left.parameter===right.parameter);
}
function canonicalWorkspaceURL(value){
  const url=new URL(value);
  url.hostname='www.figma.com';
  canonicalizeFigmaTargetParameters(url);
  url.hash='';
  const preserved=new Set(['node-id','page-id','mode','viewport','scaling','content-scaling','hide-ui']);
  for(const key of [...url.searchParams.keys()])if(!preserved.has(key))url.searchParams.delete(key);
  return url.href;
}
function needsBridgeChoice(){return !state.sessionId&&state.sessions.filter(session=>session.online&&session.fileKey===state.fileKey).length>1;}
function nativeLinkTarget(){
  const host=state.host;
  if(disposed||!serviceAvailable||pendingOpen||nativeLocate||!state.native||state.online||needsBridgeChoice()||!host?.available||host.mode!=='remote-figma-web'||host.loading||host.error||
     String(host.projectId)!==String(projectId)||!state.fileKey||host.fileKey!==state.fileKey||host.url!==state.url)return null;
  const target=nativeLocation(host.url,host.fileKey);
  return target&&target.targetId===normalizeFigmaNodeId(host.nodeId)?{...target,url:host.url}:null;
}
function clearNativeLink(){
  const previous=nativeProbe;
  nativeProbe=null;
  if(previous){
    if(previous.retryTimer!==undefined)clearTimeout(previous.retryTimer);
    previous.controller.abort();
  }
  return Boolean(previous);
}
function verifiedNativeContext(value,target){
  if(value?.source!=='native-link'||String(value.projectId)!==String(projectId)||value.fileKey!==target.fileKey||
     !Array.isArray(value.targetNodeIds)||!Array.isArray(value.nodes))return null;
  const parsed=parseURL(value.url);
  if(!sameNativeLocation(nativeLocation(parsed.url,parsed.fileKey),target))return null;
  const pageId=normalizeFigmaPageId(value.pageId);
  if(value.pageId!==undefined&&(!pageId||value.pageId!==pageId)||target.pageId&&target.pageId!==pageId)return null;
  const readOnly=value.readOnly===true?{readOnly:true,writeMessage:typeof value.writeMessage==='string'?value.writeMessage:''}:{};
  const bound={source:'native-link',projectId,fileKey:target.fileKey,url:parsed.url};
  if(value.targetKind==='page'){
    if(value.targetNodeIds.length||value.nodes.length||pageId!==target.targetId)return null;
    return {...bound,targetKind:'page',pageId,pageName:String(value.pageName||'当前页面').slice(0,200),
      targetNodeIds:[],nodes:[],...readOnly};
  }
  if(target.parameter!=='node-id'||value.targetKind!=='selection'||value.targetNodeIds.length!==1||value.targetNodeIds[0]!==target.nodeId||
     value.nodes.length!==1||value.nodes[0]?.id!==target.nodeId)return null;
  const node=value.nodes[0];
  if(typeof node.name!=='string'||typeof node.type!=='string')return null;
  return {
    ...bound,targetKind:'selection',pageId:pageId||undefined,targetNodeIds:[target.nodeId],
    nodes:[{id:node.id,name:node.name,type:node.type,...(typeof node.characters==='string'?{characters:node.characters.slice(0,4000)}:{})}],
    ...readOnly,
  };
}
async function syncNativeLink(force=false,{keepCurrent=false,retried=false}={}){
  const target=nativeLinkTarget();
  if(!target){if(clearNativeLink())renderSelection();return;}
  const sameTarget=sameNativeLocation(nativeProbe,target);
  if(!force&&sameTarget)return;
  const context=keepCurrent&&sameTarget?nativeProbe.context:null;
  clearNativeLink();
  const probe={...target,controller:new AbortController(),context,checking:true,error:''};
  nativeProbe=probe;
  renderSelection();
  const isCurrent=()=>nativeProbe===probe&&sameNativeLocation(nativeLinkTarget(),probe);
  let retryable=false;
  try{
    await persistURL(probe.url);
    if(!isCurrent())return;
    const signal=AbortSignal.any([probe.controller.signal,AbortSignal.timeout(nativeProbeTimeout)]);
    const result=await api('/__local/figma/native-agent?'+query({nodeId:probe.targetId}),{signal});
    if(!isCurrent())return;
    probe.context=result.available===true?verifiedNativeContext(result.context,probe):null;
    if(!probe.context){
      probe.error='无法核对当前 Figma 页面或图层，请重新选择或刷新选区。';
      retryable=result.available===false;
    }
  }catch(error){
    if(isCurrent()&&error.name!=='AbortError'){
      probe.context=null;
      retryable=error.name==='TimeoutError'||error.name==='TypeError'||[502,503,504].includes(error.status);
      probe.error=error.name==='TimeoutError'?'聊天连接检查超时。画布可继续手动编辑，点击「刷新选区」重试。':error.message;
    }
  }
  finally{
    if(isCurrent()&&retryable&&!retried){
      probe.retryTimer=setTimeout(()=>{
        if(isCurrent())void syncNativeLink(true,{keepCurrent,retried:true});
      },nativeProbeRetryDelay);
    }else if(nativeProbe===probe){
      probe.checking=false;
      renderSelection();
    }
  }
}
function refreshWrittenLink(receipt){
  if(!state.ready||designPane!=='layers'||document.hidden||receipt?.projectId==null||String(receipt.projectId)!==String(projectId))return;
  const target=nativeLinkTarget();
  if(target&&receipt.fileKey===target.fileKey&&receipt.nodeId===target.targetId)void syncNativeLink(true,{keepCurrent:true});
}
function context(){
  const selection=state.selection;
  if(pendingOpen||nativeLocate||!serviceAvailable||!state.online||!state.fileKey||!state.sessionId||!Array.isArray(selection?.nodes))return{projectId,fileKey:'',sessionId:'',targetNodeIds:[]};
  return{
    projectId,fileKey:state.fileKey,sessionId:state.sessionId,pageId:selection.pageId,selectionRevision:selection.revision,
    targetNodeIds:selection.nodes.map(node=>node.id||node.nodeId).filter(Boolean),
    nodes:selection.nodes.map(node=>({id:node.id||node.nodeId,name:node.name||'',type:node.type||'',...(node.characters!==undefined?{characters:String(node.characters).slice(0,4000)}:{})})),
  };
}
function selectedExportTarget(){
  if(disposed||!serviceAvailable||pendingOpen||!state.ready||designPane!=='layers'||document.hidden)return null;
  if(state.online){
    const {fileKey,sessionId,selectionRevision,targetNodeIds}=context();
    if(!sessionId||!Number.isInteger(selectionRevision)||targetNodeIds.length!==1)return null;
    return {source:'bridge',projectId,fileKey,sessionId,selectionRevision,targetNodeIds,nodeId:targetNodeIds[0]};
  }
  const target=nativeLinkTarget();
  if(!sameNativeLocation(target,nativeProbe)||nativeProbe.context?.targetKind!=='selection')return null;
  return {source:'native-link',fileKey:target.fileKey,nodeId:target.nodeId};
}
function sameExportTarget(target){
  return target&&JSON.stringify(target)===JSON.stringify(selectedExportTarget());
}
function sameAssetSelection(opened,current=selectedExportTarget()){
  return Boolean(opened&&current&&opened.source===current.source&&opened.fileKey===current.fileKey&&
    opened.sessionId===current.sessionId&&opened.nodeId===current.nodeId);
}
function exportStillMatches(operation,current=selectedExportTarget()){
  return operation.format==='HTML'?JSON.stringify(current)===operation.key:sameAssetSelection(operation.target,current);
}
function renderExportControls(){
  const target=selectedExportTarget();
  if(selectionExport&&!exportStillMatches(selectionExport,target))selectionExport.controller.abort();
  const button=$('copy-figma-html');
  const copying=selectionExport?.format==='HTML';
  button.disabled=!target||Boolean(selectionExport);
  button.textContent=copying?'正在导出…':'复制 HTML';
  button.ariaBusy=String(copying);
  $('export-figma-assets').disabled=button.disabled;
  const matchingAsset=sameAssetSelection(assetDialogTarget,target);
  if(assetDialogTarget&&!matchingAsset)assetStatus('选区已变化，请重新打开导出面板。',true);
  const canDownload=matchingAsset&&!selectionExport;
  $('export-figma-png').disabled=!canDownload;
  $('export-figma-svg').disabled=!canDownload;
}
function publishContext(){
  const pendingTarget=Boolean(pendingOpen||nativeLocate);
  const value=pendingTarget?{projectId,fileKey:'',sessionId:'',targetNodeIds:[]}:
    state.online?context():nativeProbe?.context||context();
  const chat={fileOpen:Boolean(state.fileKey),online:!pendingTarget&&state.online,writeState:chatWriteState,
    chooseBridge:needsBridgeChoice(),
    checkingNative:pendingTarget||!state.online&&nativeProbe?.checking===true,
    nativeError:!state.online&&Boolean(nativeProbe?.error)};
  const key=JSON.stringify([value,chat]);
  if(key===contextKey)return;
  contextKey=key;
  emit('context',{...value,chat});
  dispatchEvent(new CustomEvent('m0-local-figma-context',{detail:value}));
}
function sameSnapshot(){const current=context(),snapshot=state.snapshot;return snapshot&&snapshot.fileKey===current.fileKey&&snapshot.sessionId===current.sessionId&&String(snapshot.selectionRevision)===String(current.selectionRevision)&&JSON.stringify(snapshot.targetNodeIds)===JSON.stringify(current.targetNodeIds);}
function renderSelection(){
  const nodes=state.selection?.nodes||[],linkedContext=state.online?null:nativeProbe?.context;
  const linkedNode=linkedContext?.nodes?.[0],linkedPage=linkedContext?.targetKind==='page';
  const readOnlyLink=linkedContext?.readOnly===true,chooseBridge=needsBridgeChoice();
  const locating=Boolean(nativeLocate);
  $('bridge-status').textContent=state.online?'写入插件已连接':readOnlyLink?'Figma 图层已引用':linkedContext?'Figma 联动已连接':'写入插件未连接';
  $('bridge-status').title=linkedContext?'当前页面或图层已通过 Figma 官方接口验证。':'当前稿件的 Astrix Figma Bridge 连接状态。';
  $('ai-status').title='聊天写入设置适用于已验证的连接。';
  $('selection-title').textContent=locating?'正在定位 Figma 图层':state.online?(nodes.length?`已选择 ${nodes.length} 个图层`:'写入插件已连接 · 尚未选择图层')
    :chooseBridge?'请选择当前 Figma 会话':linkedNode?'已引用链接中的 Figma 图层':linkedPage?'已连接当前 Figma 页面':nativeProbe?.checking?'正在核对 Figma 图层链接':nativeProbe?.error?'当前图层联动未就绪':'当前稿件未连接写入插件';
  $('selection-summary').textContent=locating?'等 Figma 确认目标图层。':state.online?(nodes.map(node=>node.name||node.id||node.nodeId).join(' · ')||'请在真实 Figma 中选择要操作的图层。')
    :chooseBridge?'这份稿件有多个插件连接，请选中当前使用的会话。':linkedNode?[linkedNode.name||linkedNode.id,readOnlyLink&&nativeProbe.context.writeMessage].filter(Boolean).join(' · '):
      linkedPage?'在右侧聊天中创建画框、图层和组件，或导入图片与 SVG。':nativeProbe?.checking?'核对后会显示页面或图层名称。':nativeProbe?.error||'在目标文件运行插件并输入一次性配对码。';
  $('edit-selection').disabled=Boolean(pendingOpen)||locating||!state.online||!nodes.length||!projectId||state.commandBusy;
  $('generate-krn').disabled=Boolean(pendingOpen)||locating||!state.online||nodes.length!==1||!projectId||state.commandBusy;
  renderExportControls();
  renderMotionControls();
  renderAuthorshipControls();
  renderHeatmapControls();
  renderWebCaptureControls();
  const sessions=state.sessions.filter(session=>session.fileKey===state.fileKey&&session.online);
  const stale=!!state.sessionId&&!sessions.some(session=>session.sessionId===state.sessionId),signature=(stale?'stale:'+state.sessionId+'|':chooseBridge?'choose|':'')+sessions.map(session=>session.sessionId).join('|');
  if($('session-select').dataset.signature!==signature){
    $('session-select').replaceChildren(...(stale?[new Option('原会话离线，请选择新会话',state.sessionId)]:chooseBridge?[new Option('选择当前 Figma 会话','')]:[]),...sessions.map(session=>new Option((session.documentName||session.fileKey)+' · '+session.sessionId.slice(0,6),session.sessionId)));
    $('session-select').dataset.signature=signature;
  }
  $('session-select').value=state.sessionId;
  $('session-select').hidden=sessions.length<2&&!stale;
  for(const button of document.querySelectorAll('[data-command]'))button.disabled=state.commandBusy||!sameSnapshot();
  renderPrototypeControls();
  renderAnnotationControls();
  if($('edit-dialog').open&&!sameSnapshot()&&!state.commandBusy)$('command-result').textContent='文件、会话或选区版本已变化。请关闭面板，重新确认选区后再操作。';
  publishContext();
}
function cancelBridgePoll(){
  const previous=pollFlight;
  pollFlight=null;
  previous?.controller.abort();
}
function poll(){
  if(!state.ready||disposed||!serviceAvailable||!state.fileKey)return;
  if(pollFlight)return pollFlight.promise;
  const fileKey=state.fileKey,preferredSession=state.sessionId;
  const flight={controller:new AbortController()};
  const isCurrent=()=>pollFlight===flight&&!disposed&&serviceAvailable&&fileKey===state.fileKey&&preferredSession===state.sessionId;
  pollFlight=flight;
  flight.promise=(async()=>{
    try{
      const signal=AbortSignal.any([flight.controller.signal,AbortSignal.timeout(3000)]);
      const body=await api(bridge('status',{fileKey}),{signal});
      if(!isCurrent())return;
      const sessions=(Array.isArray(body.sessions)?body.sessions:[]).filter(session=>session?.fileKey===fileKey);
      const candidates=sessions.filter(session=>session.online&&typeof session.sessionId==='string'&&session.sessionId&&
        session.selection?.fileKey===fileKey&&session.selection.sessionId===session.sessionId&&
        Number.isSafeInteger(session.selection.revision)&&Array.isArray(session.selection.nodes));
      const successors=activePairingId?candidates.filter(session=>session.pairingId===activePairingId):[];
      const session=preferredSession
        ? candidates.find(candidate=>candidate.sessionId===preferredSession)||(successors.length===1?successors[0]:null)
        : candidates.length===1?candidates[0]:null;
      state.sessions=candidates;
      if(session){state.sessionId=session.sessionId;activePairingId=session.pairingId||'';}
      if(session||needsBridgeChoice())clearNativeLink();
      state.selection=session?.selection||null;
      state.online=Boolean(session);
      renderSelection();
      if(body.pluginDirectory)$('plugin-directory').value=body.pluginDirectory;
    }catch{
      if(isCurrent()){
        state.sessions=[];
        state.online=false;
        state.selection=null;
        renderSelection();
        $('bridge-status').textContent='写入插件状态不可用';
      }
    }finally{
      if(pollFlight===flight){pollFlight=null;void syncNativeLink();}
    }
  })();
  return flight.promise;
}
async function persistURL(url){
  const target=parseURL(url);
  if(!projectId||!target.fileKey)return;
  const selection=nativeLocation(target.url,target.fileKey);
  persistTail=persistTail.catch(()=>{}).then(async()=>{
    const current=nativeLocation(state.url,state.fileKey);
    if(state.url!==url&&!sameNativeLocation(selection,current))return;
    const binding=canonicalWorkspaceURL(state.url);
    if(savedURL===binding)return;
    const saved=await api('/__local/figma/workspace?'+query(),{method:'PUT',body:JSON.stringify({url:binding}),signal:AbortSignal.timeout(5000)});
    savedURL=saved.url||binding;
  });return persistTail;
}
function setTargetURL(value,{persist=false}={}){
  const parsed=parseURL(value),changed=state.fileKey!==parsed.fileKey;
  const cleared=!sameNativeLocation(nativeProbe,nativeLocation(parsed.url,parsed.fileKey))&&clearNativeLink();
  state.url=parsed.url;
  state.fileKey=parsed.fileKey;
  if(document.activeElement!==$('file-url'))$('file-url').value=parsed.url;
  if(changed){cancelBridgePoll();activePairingId='';state.sessions=[];state.sessionId='';state.selection=null;state.online=false;}
  if(changed||cleared)renderSelection();
  $('verify-oauth').disabled=!state.fileKey;
  if(persist)void persistURL(parsed.url).catch(error=>notice(error.message,true));
  return parsed;
}
function saveConfirmedHostURL(){
  const host=state.host;
  if(!serviceAvailable||pendingOpen||nativeLocate||!host?.fileKey||host.url!==state.url||host.loading||host.error)return;
  void persistURL(host.url).catch(error=>{
    if(!disposed&&serviceAvailable&&host.url===state.url)notice(error.message,true);
  });
}
function clearNativeLocate(){
  if(!nativeLocate)return;
  clearTimeout(nativeLocate.timeout);
  clearTimeout(nativeLocate.settleTimer);
  nativeLocate=null;
}
function finishNativeLocate(attempt,failed){
  if(nativeLocate!==attempt)return;
  clearNativeLocate();
  if(pendingOpen?.locate===attempt)pendingOpen=null;
  if(failed&&(attempt.match!==false||state.host?.fileKey!==attempt.fileKey))setTargetURL(attempt.previousURL);
  saveConfirmedHostURL();
  void syncNativeLink();
  renderSelection();
  if(failed)notice('Figma 未定位到该图层，请在左侧画布选中它。',true);
}
function observeNativeLocate(status){
  const attempt=nativeLocate;
  if(!serviceAvailable||!attempt||pendingOpen||String(status?.projectId)!==attempt.projectId)return;
  if(status.error||status.canceledNavigation===true){finishNativeLocate(attempt,true);return;}
  const ready=status.available&&status.mode==='remote-figma-web'&&status.visible===true&&!status.loading&&
    status.url&&status.url===state.url;
  const location=ready?nativeLocation(status.url,status.fileKey):null;
  const match=status.fileKey===attempt.fileKey&&state.fileKey===attempt.fileKey&&
    location?.nodeId===attempt.nodeId&&normalizeFigmaNodeId(status.nodeId)===attempt.nodeId;
  // Loading acknowledgements and intermediate URL changes do not confirm a
  // selection. Give the editor a moment to apply or remap its startup link.
  const next=ready?match:undefined;
  if(next===attempt.match)return;
  attempt.match=next;
  clearTimeout(attempt.settleTimer);
  if(next!==undefined)attempt.settleTimer=setTimeout(()=>finishNativeLocate(attempt,!next),nativeLocateSettleTime);
}
function updateHostStatus(status){
  if(!state.ready||!status||disposed)return;
  if(status.projectId!==undefined&&status.projectId!==null&&String(status.projectId)!==String(projectId))return;
  if(status.workspaceOpenId!==undefined&&status.workspaceOpenId!==pendingOpen?.id)return;
  const acknowledgingOpen=Boolean(pendingOpen);
  const retainedCanvas=status.canceledNavigation===true&&status.visible===true&&!status.loading&&!status.error;
  if(acknowledgingOpen){
    if(status.workspaceOpenId!==pendingOpen.id)return;
    if(status.fileKey&&pendingOpen.fileKey&&status.fileKey!==pendingOpen.fileKey&&!retainedCanvas){
      status={available:status.available,error:'未能打开指定的 Figma 稿件，请重新打开。',projectId};
    }
    pendingOpen=null;
  }
  if(nativeLocate&&status.fileKey&&status.fileKey!==nativeLocate.fileKey){
    state.host=status;
    if(status.visible===true&&!status.loading)finishNativeLocate(nativeLocate,true);
    else observeNativeLocate(status);
    return;
  }
  const previousError=state.host?.error;
  state.host=status;
  if(status.url&&status.fileKey&&!status.loading&&!status.error&&!['new','drafts','create'].includes(status.fileKey)){
    try{
      const previousFile=state.fileKey;
      const input=$('file-url');
      const didCancelInput=retainedCanvas&&input.value.trim()===state.url;
      setTargetURL(status.url);
      saveConfirmedHostURL();
      if(didCancelInput)input.value=state.url;
      if(state.fileKey!==previousFile)void poll();
    }catch{}
  }
  void syncNativeLink();
  if(acknowledgingOpen)renderSelection();
  else renderHeatmapControls();
  $('host-status').textContent=status.error|| (status.recovering?'正在恢复 Figma 画布…':status.loading?'Figma 正在加载…':status.title?'Figma · '+status.title:'Figma 页面已打开 · 登录与插件状态独立');
  if(status.error){
    $('host-description').textContent='当前稿件无法在 Astrix 内显示，可以在 Figma 中打开。';
    if(status.error!==previousError||acknowledgingOpen)notice(status.error,true);
  }else if(previousError){
    $('host-description').textContent='正在打开真实 Figma 页面。';
    if($('notice').textContent===previousError){clearTimeout(noticeTimer);$('notice').hidden=true;}
  }
  observeNativeLocate(status);
}
function setChatWriteState(next){
  chatWriteState=next;
  state.aiWrite=next==='allowed';
  $('ai-status').textContent=next==='allowed'?'聊天写入设置已开启':next==='disabled'?'聊天写入未开启':
    next==='loading'?'正在核对聊天写入设置…':'聊天写入状态不可用';
  publishContext();
}
function cancelChatWriteCheck(){
  const previous=writeSettingsFlight;
  writeSettingsFlight=null;
  previous?.controller.abort();
}
function checkChatWriteSettings(){
  if(disposed||!state.ready||!serviceAvailable)return;
  if(writeSettingsFlight)return writeSettingsFlight.promise;
  const flight={controller:new AbortController()};
  writeSettingsFlight=flight;
  const signal=AbortSignal.any([flight.controller.signal,AbortSignal.timeout(5000)]);
  flight.promise=api('/__local/model',{signal}).then(model=>{
    if(writeSettingsFlight===flight)setChatWriteState(model.allowFigmaWriteTools===true?'allowed':'disabled');
  }).catch(()=>{
    if(writeSettingsFlight===flight)setChatWriteState('unavailable');
  }).finally(()=>{
    if(writeSettingsFlight===flight)writeSettingsFlight=null;
  });
  return flight.promise;
}
function renderServiceControls(){
  for(const id of ['open-file','refresh-selection','create-pair'])$(id).disabled=!state.ready||!serviceAvailable;
}
function applyDesktopServiceStatus(status){
  if(disposed||!['ready','recovering','failed'].includes(status?.state))return;
  const available=status.state==='ready';
  const changed=available!==serviceAvailable;
  if(changed)serviceEpoch++;
  serviceAvailable=available;
  renderServiceControls();
  if(!available){
    serviceInitRetried=false;
    cancelBridgePoll();
    if(nativeLocate){
      if(pendingOpen?.locate===nativeLocate&&!pendingOpen.dispatched)finishNativeLocate(nativeLocate,true);
      else{
        clearTimeout(nativeLocate.settleTimer);
        nativeLocate.match=undefined;
      }
    }
    clearNativeLink();
    state.online=false;
    state.selection=null;
    cancelChatWriteCheck();
    if(state.ready)setChatWriteState(status.state==='recovering'?'loading':'unavailable');
    renderSelection();
    $('bridge-status').textContent=status.state==='failed'?'本地服务不可用':'正在恢复本地连接…';
    return;
  }
  if(!state.ready&&state.phase==='error'&&!serviceInitRetried){
    serviceInitRetried=true;
    void initialize();
    return;
  }
  if(changed||chatWriteState==='unavailable')void checkChatWriteSettings();
  if(!changed)return;
  observeNativeLocate(state.host);
  saveConfirmedHostURL();
  void pollOAuth();
  void poll();
}
async function hostRequest(action,url=state.url){
  if(['show','resume'].includes(action)&&designPane!=='layers')return;
  if(!state.ready&&['show','resume','openExternal','revealBridgePlugin'].includes(action))return;
  if(action==='show'&&pendingOpen&&!pendingOpen.dispatched)return;
  const workspaceOpenId=action==='show'?pendingOpen?.id:undefined;
  if(parent!==window){
    if(action==='suspend')return new Promise((resolve,reject)=>{
      const requestId=crypto.randomUUID();
      const timer=setTimeout(()=>{hostAcks.delete(requestId);reject(Error('Figma host did not hide in time.'));},3000);
      hostAcks.set(requestId,()=>{clearTimeout(timer);resolve();});
      emit('host-request',{action,url,requestId});
    });
    emit('host-request',{action,url,workspaceOpenId});
    return;
  }
  if(!directNative){if(action==='openExternal'){window.open(parseURL(url).url,'_blank','noopener,noreferrer');return;}if(action==='revealBridgePlugin')notice('请从上方显示的本机插件目录导入 manifest.json。');return;}
  try{if(action==='show'){directVersion++;hostWanted=true;await updateDirectHost(true);}else if(action==='hide'||action==='suspend'){hostWanted=false;hostShown=false;await directNative.hide();}else if(action==='resume'){hostWanted=true;await updateDirectHost(true);}else if(action==='openExternal'){await directNative.openExternal(parseURL(url).url);}else{hostShown=false;await directNative.hide();await directNative[action]({projectId});}}catch(error){if(action==='suspend')throw error;notice(error.message,true);}
}
async function switchDesignPane(pane){
  if(switchingPane||pane===designPane)return;
  switchingPane=true;
  try{
    const showSkills=pane==='skills';
    if(showSkills&&state.native)await hostRequest('suspend');
    if(disposed)return;
    designPane=pane;
    renderExportControls();
    renderMotionControls();
    renderAuthorshipControls();
    renderHeatmapControls();
    renderWebCaptureControls();
    $('design-panel-layers').setAttribute('aria-pressed',String(!showSkills));
    $('design-panel-skills').setAttribute('aria-pressed',String(showSkills));
    $('design-layers-panel').hidden=showSkills;
    $('design-skills-panel').hidden=!showSkills;
    if(showSkills){
      const frame=$('design-skills-frame');
      if(!frame.hasAttribute('src'))frame.src='/__local/skills?embedded=1';
    }else if(!document.querySelector('dialog[open]'))await hostRequest('show');
  }catch(error){notice(error.message,true);}
  finally{switchingPane=false;}
}
$('design-panel-layers').onclick=()=>void switchDesignPane('layers');
$('design-panel-skills').onclick=()=>void switchDesignPane('skills');
async function updateDirectHost(force=false){
  if(!directNative||!state.native||!hostWanted||hostPending||pendingOpen&&!pendingOpen.dispatched||document.hidden||document.querySelector('dialog[open]'))return;
  const rect=$('figma-native-host').getBoundingClientRect(),bounds={x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height)};if(bounds.width<20||bounds.height<20)return;
  const version=directVersion,url=state.url,workspaceOpenId=pendingOpen?.dispatched?pendingOpen.id:undefined;
  hostPending=true;directInFlightVersion=version;
  try{const status=!hostShown||force?await directNative.show({url,bounds,projectId,retryFailed:Boolean(workspaceOpenId)||!state.host}):await directNative.updateBounds(bounds);hostShown=true;if(version===directVersion)updateHostStatus({...status,workspaceOpenId});if(version!==directVersion||!hostWanted||document.querySelector('dialog[open]')){hostShown=false;await directNative.hide();}}
  catch(error){
    if(workspaceOpenId&&pendingOpen?.id===workspaceOpenId)updateHostStatus({error:error.message,projectId,workspaceOpenId});
    else notice(error.message,true);
  }finally{hostPending=false;if(version!==directVersion&&hostWanted)void updateDirectHost(true);}
}
function isReferenceNodeId(nodeId){
  return typeof nodeId==='string'&&nodeId.length<=200&&/^(?:[-A-Za-z0-9_:]+|I\d+:\d+(?:;I?\d+:\d+)+)$/.test(nodeId);
}
async function focusReference(reference){
  if(!state.ready||!serviceAvailable||pendingOpen||!isReferenceNodeId(reference?.nodeId)||
     reference.projectId!==undefined&&String(reference.projectId)!==String(projectId))return;
  if(reference.fileKey!==state.fileKey){notice('请先打开这条消息引用的 Figma 稿件。',true);return;}
  const linkedId=normalizeFigmaNodeId(reference.nodeId);
  if(!state.online&&['native-link','bridge'].includes(reference.source)&&state.native&&linkedId){
    if(designPane!=='layers')await switchDesignPane('layers');
    if(disposed||pendingOpen||reference.fileKey!==state.fileKey)return;
    try{
      const url=new URL(canonicalWorkspaceURL(state.url));
      for(const key of ['page-id','viewport','scaling','content-scaling'])url.searchParams.delete(key);
      url.searchParams.set('node-id',linkedId.replaceAll(':','-'));
      await openWorkspaceURL(url.href,{locateNodeId:linkedId});
    }catch(error){notice(error.message,true);}
    return;
  }
  if(!state.online){notice('请连接当前稿件的写入插件后再定位图层。',true);return;}
  if(designPane!=='layers')await switchDesignPane('layers');
  if(disposed||pendingOpen||reference.fileKey!==state.fileKey)return;
  const fileKey=state.fileKey,sessionId=state.sessionId;
  try{
    const result=await api(bridge('commands'),{method:'POST',signal:AbortSignal.timeout(5000),body:JSON.stringify({
      projectId,fileKey,sessionId,type:'select-node',nodeId:reference.nodeId
    })});
    const receipt=await waitResult(result.commandId,{fileKey,sessionId});
    if(!receipt.ok)throw Error(receipt.message||'找不到这次对话引用的图层。');
    if(state.fileKey!==fileKey||state.sessionId!==sessionId)return;
    if(receipt.fileKey!==fileKey||receipt.sessionId!==sessionId||receipt.data?.content?.selectedNodeId!==reference.nodeId)
      throw Error('Figma 未确认此次图层定位。');
    void poll();
  }catch(error){notice(error.message,true);}
}
async function showDialog(id){try{await hostRequest('suspend');$(id).showModal();return true;}catch(error){notice(error.message,true);return false;}}for(const button of document.querySelectorAll('[data-close]'))button.onclick=()=>$(button.dataset.close).close();for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('close',()=>{if(!document.querySelector('dialog[open]'))void hostRequest('resume');});
function renderNative(available){state.native=available;if(!state.ready)return;$('host-description').textContent=available?'正在打开真实 Figma 页面。首次使用时点击「连接 Figma」。':'当前为浏览器模式。请在 Figma 打开文件并运行 Bridge，随后可在这里使用真实选区操作。';$('host-status').textContent=available?'桌面真实 Figma 宿主可用':'浏览器模式 · 在 Figma 中打开';renderFileAuthorization();renderWebLogin();renderMotionControls();renderAuthorshipControls();void syncNativeLink();if(available){void figmaWebAccount('account-status');void hostRequest('show');}}
addEventListener('message',event=>{
  if(event.origin!==location.origin||event.source!==parent||event.data?.source!=='m0-local-figma-parent')return;
  const {type,payload}=event.data;
  if(type==='service-status'){applyDesktopServiceStatus(payload);return;}
  if(type==='host-action'){
    const done=hostAcks.get(payload?.requestId);
    if(done){hostAcks.delete(payload.requestId);done();}
    return;
  }
  if(type==='focus-reference'){void focusReference(payload);return;}
  if(type==='figma-written'){refreshWrittenLink(payload);return;}
  if(type==='open-bridge-pair'&&state.ready&&!$('pair-dialog').open){void showDialog('pair-dialog');return;}
  if(type==='open-web-capture'){void openWebCapture();return;}
  if(type==='capabilities')renderNative(payload?.nativeAvailable===true);
  if(type==='figma-web-account')applyWebAccount(payload||{});
  if(type==='host-status')updateHostStatus(payload);
  if(type==='host-error')notice(payload?.message||'Figma 操作失败',true);
});
async function openWorkspaceURL(value,{locateNodeId}={}){
  if(!serviceAvailable)return;
  let attempt;
  try{
    const {url,fileKey}=parseURL(value);
    const previousURL=pendingOpen?.previousURL||nativeLocate?.previousURL||state.url;
    clearNativeLocate();
    if(locateNodeId){
      const locate={projectId:String(projectId),fileKey,nodeId:locateNodeId,previousURL};
      locate.timeout=setTimeout(()=>finishNativeLocate(locate,true),nativeLocateTimeout);
      nativeLocate=locate;
    }
    attempt={id:++openSequence,fileKey,previousURL,dispatched:false,locate:nativeLocate};
    pendingOpen=attempt;
    if(attempt.locate){
      // Release the old server-side write target before requesting a new one.
      // Until Figma confirms the node, keep just the existing file bound.
      const fileURL=new URL(canonicalWorkspaceURL(previousURL));
      fileURL.searchParams.delete('page-id');
      fileURL.searchParams.delete('node-id');
      setTargetURL(fileURL.href);
      renderSelection();
      await persistURL(fileURL.href);
      if(disposed||pendingOpen!==attempt)return;
      setTargetURL(url);
    }else{
      setTargetURL(url);
      renderSelection();
      await persistURL(url);
    }
    if(disposed||pendingOpen!==attempt)return;
    if(state.native){
      attempt.dispatched=true;
      await hostRequest('show',url);
    }else{
      pendingOpen=null;
      renderSelection();
      await openExternal();
    }
    void poll();
  }catch(error){
    if(attempt?.locate&&nativeLocate===attempt.locate){
      finishNativeLocate(attempt.locate,true);
      return;
    }
    if(attempt&&pendingOpen===attempt){
      pendingOpen=null;
      if(!attempt.dispatched&&attempt.previousURL){
        const input=$('file-url'),retainsAttempt=input.value.trim()===state.url;
        savedURL='';
        setTargetURL(attempt.previousURL,{persist:serviceAvailable});
        if(retainsAttempt)input.value=state.url;
        void poll();
      }
      renderSelection();
    }
    if(!attempt||attempt.id===openSequence)notice(error.message,true);
  }
}
$('open-form').onsubmit=event=>{
  event.preventDefault();
  return openWorkspaceURL($('file-url').value);
};
async function openExternal(){if(!state.ready)return;if(parent!==window&&state.native)return hostRequest('openExternal');if(directNative)return hostRequest('openExternal');window.open(parseURL(state.url).url,'_blank','noopener,noreferrer');}
$('open-external').onclick=()=>void openExternal();$('placeholder-open').onclick=()=>void openExternal();$('connect-bridge').onclick=()=>showDialog('pair-dialog');$('plugin-folder').onclick=()=>showDialog('pair-dialog');$('reveal-plugin').onclick=()=>void hostRequest('revealBridgePlugin');
$('create-pair').onclick=async()=>{const button=$('create-pair');button.disabled=true;try{if(!projectId)throw Error('请先打开一个本地项目，再配对目标文件。');const result=await api(bridge('pair'),{method:'POST',body:JSON.stringify({action:'create',projectId})});$('pair-code').textContent=result.code;$('pair-expiry').textContent='有效期至 '+new Date(result.expiresAt).toLocaleTimeString();if(result.pluginDirectory)$('plugin-directory').value=result.pluginDirectory;}catch(error){notice(error.message,true);}finally{button.disabled=false;}};
$('refresh-selection').onclick=()=>{cancelBridgePoll();void poll();void syncNativeLink(true);};
$('session-select').onchange=()=>{
  const sessionId=$('session-select').value;
  if(sessionId===state.sessionId)return;
  cancelBridgePoll();
  clearNativeLink();
  state.sessionId=sessionId;
  activePairingId='';
  state.selection=null;
  state.online=false;
  renderSelection();
  void poll();
};
function exportStatus(message,error=false){
  clearTimeout(exportStatusTimer);
  const status=$('figma-export-status');
  status.textContent=message;
  status.dataset.error=String(error);
  status.hidden=!message;
  if(message)exportStatusTimer=setTimeout(()=>{status.hidden=true;},error?12000:8000);
}
function assetStatus(message,error=false){
  const status=$('figma-assets-feedback');
  status.textContent=message;
  status.dataset.error=String(error);
}
async function runSelectionExport({target,format,accept,onStatus=exportStatus}){
  if(!sameExportTarget(target)||selectionExport)return;
  const operation={controller:new AbortController(),key:JSON.stringify(target),target,format};
  selectionExport=operation;
  const html=format==='HTML';
  onStatus(html?'':'正在导出 '+format+'…');
  renderExportControls();
  const stillSelected=()=>!operation.controller.signal.aborted&&exportStillMatches(operation);
  try{
    const signal=AbortSignal.any([operation.controller.signal,AbortSignal.timeout(45000)]);
    const result=await api('/__local/figma/'+(html?'export-html':'export-assets')+'?'+query(),{
      method:'POST',body:JSON.stringify(html?target:{...target,format}),signal,
    });
    if(!stillSelected())return;
    if(result.fileKey!==target.fileKey||result.nodeId!==target.nodeId)throw Error('Figma 未返回当前图层的 '+format+'。');
    await accept(result,stillSelected);
  }catch(error){
    if(stillSelected())onStatus(error.name==='TimeoutError'?'导出 '+format+' 超时，请重新试一次。':error.message,true);
  }finally{
    selectionExport=null;
    if(!disposed)renderExportControls();
  }
}
async function copyFigmaHTML(){
  return runSelectionExport({target:selectedExportTarget(),format:'HTML',accept:async(result,stillSelected)=>{
    if(typeof result.html!=='string'||!result.html.trim())throw Error('Figma 未返回 HTML 内容。');
    const warnings=Array.isArray(result.warnings)?result.warnings.filter(item=>typeof item==='string').slice(0,3).join(' '):'';
    try{
      await navigator.clipboard.writeText(result.html);
      exportStatus(['已复制 HTML。',warnings].filter(Boolean).join(' '));
    }catch{
      if(!stillSelected())return;
      const source=$('figma-html-source');
      source.value=result.html;
      $('figma-html-feedback').textContent=['HTML 已生成，可手动复制。',warnings].filter(Boolean).join(' ');
      if(await showDialog('figma-html-dialog'))source.select();
    }
  }});
}
async function openFigmaAssets(){
  const target=selectedExportTarget();
  if(!target||selectionExport)return;
  const node=state.online?context().nodes[0]:nativeProbe?.context?.nodes[0];
  if(!await showDialog('figma-assets-dialog'))return;
  if(!sameAssetSelection(target)){$('figma-assets-dialog').close();return;}
  assetDialogTarget=target;
  $('figma-assets-selection').textContent=node?.name||target.nodeId;
  assetStatus('');
  renderExportControls();
}
function downloadFigmaAsset(format){
  const target=selectedExportTarget();
  if(!sameAssetSelection(assetDialogTarget,target))return;
  return runSelectionExport({target,format,onStatus:assetStatus,accept:result=>{
    const contentType=assetFormats[format];
    if(result.format!==format||result.contentType!==contentType||typeof result.content!=='string'||!result.content||result.content.length>24*1024*1024)
      throw Error('Figma 未返回有效的 '+format+' 文件。');
    const data=Uint8Array.from(atob(result.content),char=>char.charCodeAt(0));
    if(!data.length)throw Error('Figma 返回了空文件。');
    const url=URL.createObjectURL(new Blob([data],{type:contentType}));
    const filename=typeof result.name==='string'?result.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_').trim().slice(0,120):'';
    const link=document.createElement('a');
    link.href=url;
    link.download=(filename||'Figma 图层')+'.'+format.toLowerCase();
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    $('figma-assets-dialog').close();
    exportStatus('已下载 '+format+'。');
  }});
}
$('export-figma-assets').onclick=openFigmaAssets;
$('export-figma-png').onclick=()=>downloadFigmaAsset('PNG');
$('export-figma-svg').onclick=()=>downloadFigmaAsset('SVG');
$('figma-assets-dialog').onclose=()=>{
  assetDialogTarget=null;
  if(selectionExport&&selectionExport.format!=='HTML')selectionExport.controller.abort();
  renderExportControls();
};

const motionFields=Object.freeze({
  OPACITY:['透明度',value=>({opacity:value})],
  TRANSLATION_X:['水平位移',value=>({transform:`translateX(${value}px)`})],
  TRANSLATION_Y:['垂直位移',value=>({transform:`translateY(${value}px)`})],
  ROTATION:['旋转',value=>({transform:`rotate(${-value}deg)`})],
  SCALE_XY:['缩放',value=>({transform:`scale(${value})`})],
});
const motionEasing=Object.freeze({LINEAR:'linear',EASE_IN:'ease-in',EASE_OUT:'ease-out',EASE_IN_AND_OUT:'ease-in-out',HOLD:'steps(1, end)'});
const motionPreviewTypes=new Set(['image/png','image/jpeg','image/webp']);
const motionPreviewBytes=128*1024;
const motionPreviewInputBytes=8*1024*1024;
const motionPreviewEdge=1024;
function selectedMotionTarget(){
  const target=selectedExportTarget();
  if(!projectId||!state.native||!target||normalizeFigmaNodeId(target.nodeId)!==target.nodeId)return null;
  if(target.source==='bridge'){
    const {pageId,nodes,selectionTruncated}=state.selection;
    if(!pageId||normalizeFigmaPageId(pageId)!==pageId||nodes.length!==1||selectionTruncated===true||
       !Number.isSafeInteger(target.selectionRevision)||target.selectionRevision<1)return null;
    return {...target,pageId};
  }
  if(nativeProbe?.context?.readOnly===true)return null;
  return {...target,projectId,pageId:nativeProbe.context.pageId};
}
function sameMotionTarget(left,right){
  return Boolean(left&&left.source===right.source&&left.projectId===right.projectId&&left.fileKey===right.fileKey&&
    left.sessionId===right.sessionId&&left.pageId===right.pageId&&left.nodeId===right.nodeId);
}
function isCurrentMotion(panel,target=panel.target){
  const current=selectedMotionTarget();
  return motionPanel===panel&&!panel.invalid&&sameMotionTarget(current,target)&&current.selectionRevision===target.selectionRevision;
}
function selectedMotionName(target){
  const node=target.source==='bridge'?state.selection?.nodes[0]:nativeProbe?.context?.nodes[0];
  return node?.name||target.nodeId;
}
function motionFeedback(text,error=false){
  const status=$('figma-motion-feedback');
  status.textContent=text;
  status.dataset.error=String(error);
}
function stopMotionPreview(panel){
  for(const animation of panel.animations)animation.cancel();
  panel.animations=[];
}
function filterMotionPresets(panel,preferredId=$('figma-motion-preset').value){
  const list=$('figma-motion-preset');
  const keyword=$('figma-motion-search').value.trim().normalize('NFKC').toLowerCase();
  const results=panel.presets.filter(preset=>preset.name.normalize('NFKC').toLowerCase().includes(keyword));
  list.replaceChildren(...results.map(preset=>new Option(preset.name,preset.id)));
  list.value=results.some(preset=>preset.id===preferredId)?preferredId:results[0]?.id||'';
}
function installMotionPresets(panel,presets,preferredId){
  panel.presets=presets;
  filterMotionPresets(panel,preferredId);
}
function renderMotionPreview(preset){
  const image=$('figma-motion-preview-image'),preview=preset?.preview;
  $('figma-motion-sample').dataset.image=String(Boolean(preview));
  image.hidden=!preview;
  if(!preview){image.removeAttribute('src');return;}
  const source=`data:${preview.contentType};base64,${preview.base64}`;
  if(image.getAttribute('src')!==source)image.setAttribute('src',source);
}
function currentMotionPreset(panel){return panel.presets.find(preset=>preset.id===$('figma-motion-preset').value);}
function motionDuration(tracks){return Math.max(0,...tracks.flatMap(track=>track.keyframes.map(frame=>frame.time)));}
function motionTrackNames(tracks){return tracks.map(track=>motionFields[track.field]?.[0]||track.field).join('、');}
function renderMotionControls(){
  const opener=$('open-figma-motion');
  const target=selectedMotionTarget();
  opener.hidden=!state.native;
  opener.disabled=!target;
  const panel=motionPanel;
  if(!panel)return;
  if(!panel.invalid){
    const matches=sameMotionTarget(target,panel.target);
    if(!matches||target.selectionRevision<panel.target.selectionRevision){
      panel.invalid=true;
      panel.controller.abort();
      stopMotionPreview(panel);
      motionFeedback(panel.busy==='apply'?'选区已变化。请在原稿核对本次写入。':'选区已变化，请重新打开动效面板。',true);
    }else if(target.selectionRevision!==panel.target.selectionRevision){
      if(panel.pendingInspection?.selectionRevisionAfter===target.selectionRevision){
        panel.target=target;
        panel.inspection=panel.pendingInspection;
        panel.pendingInspection=null;
      }else if(!panel.allowSuccessor||target.selectionRevision!==panel.target.selectionRevision+1){
        const applying=panel.busy==='apply'||Boolean(panel.pendingInspection);
        panel.controller.abort();
        panel.controller=new AbortController();
        panel.target=target;
        panel.inspection=null;
        panel.pendingInspection=null;
        panel.allowSuccessor=false;
        panel.busy='';
        stopMotionPreview(panel);
        $('figma-motion-target').textContent=selectedMotionName(target);
        motionFeedback(applying?'请重新读取当前轨道，核对本次动效写入。':'选区内容已变化，请重新读取动效轨道。',true);
      }
    }
  }
  const current=!panel.invalid;
  const preset=currentMotionPreset(panel),inspection=panel.inspection;
  const ready=current&&!panel.busy&&!panel.pendingInspection;
  const replace=preset?.tracks.filter(track=>inspection?.tracks.some(currentTrack=>currentTrack.field===track.field))||[];
  $('figma-motion-tracks').textContent=inspection?(inspection.tracks.length
    ?'当前轨道 · '+motionTrackNames(inspection.tracks):'暂无可用轨道'):'';
  $('figma-motion-preset-info').textContent=preset?`${motionTrackNames(preset.tracks)} · ${motionDuration(preset.tracks).toFixed(2)} 秒`:
    panel.presets.length?'没有匹配的动效预设。':'';
  renderMotionPreview(preset);
  $('figma-motion-apply-hint').textContent=inspection?.reason||(replace.length?'将替换本图层的'+motionTrackNames(replace)+'轨道。':'');
  $('figma-motion-save-hint').textContent=inspection?.saveReason||'';
  $('figma-motion-close').disabled=Boolean(current&&panel.busy==='apply');
  $('figma-motion-refresh').disabled=!ready;
  $('figma-motion-search').disabled=!ready||!panel.presets.length;
  $('figma-motion-preset').disabled=!ready||!preset;
  $('figma-motion-play').disabled=!ready||!preset;
  $('figma-motion-apply').disabled=!ready||!preset||inspection?.canApply!==true;
  $('figma-motion-name').disabled=!ready||inspection?.canSave!==true;
  $('figma-motion-preview-file').disabled=$('figma-motion-name').disabled;
  $('figma-motion-save').disabled=$('figma-motion-name').disabled||!$('figma-motion-name').value.trim();
}
function verifiedMotionTracks(tracks){
  return Array.isArray(tracks)&&tracks.length<=5&&tracks.every(track=>Object.hasOwn(motionFields,track?.field)&&
    Array.isArray(track.keyframes)&&track.keyframes.length>0&&track.keyframes.length<=200&&track.keyframes.every((frame,index)=>
      Number.isFinite(frame?.time)&&frame.time>=0&&(!index||frame.time>track.keyframes[index-1].time)&&
      Number.isFinite(frame.value)&&Object.hasOwn(motionEasing,frame.easing)));
}
function verifiedMotionPreset(preset){
  const preview=preset?.preview;
  return typeof preset?.id==='string'&&typeof preset.name==='string'&&verifiedMotionTracks(preset.tracks)&&preset.tracks.length>0&&
    (preview===undefined||preview&&motionPreviewTypes.has(preview.contentType)&&typeof preview.base64==='string'&&
      preview.base64.length>0&&preview.base64.length<=Math.ceil(motionPreviewBytes/3)*4&&/^[A-Za-z0-9+/]+={0,2}$/.test(preview.base64));
}
function acceptMotionInspection(panel,result){
  const expected=panel.target,target=result?.target;
  if(target?.fileKey!==expected.fileKey||target.id!==expected.nodeId||
     (expected.source==='bridge'&&(target.source!=='bridge'||target.sessionId!==expected.sessionId||
       target.pageId!==expected.pageId||target.selectionRevision!==expected.selectionRevision))||
     (expected.source==='native-link'&&target.source!==undefined&&target.source!=='native-link')||
     typeof target.name!=='string'||typeof result.revision!=='string'||!result.revision||!verifiedMotionTracks(result.tracks))
    throw Error('Figma 返回的动效结果与当前选区不匹配。');
  panel.inspection=result;
  $('figma-motion-target').textContent=result.target.name||result.target.id;
}
async function runMotion(panel,action,details={}){
  if(!panel||!isCurrentMotion(panel)||panel.busy||panel.pendingInspection)return;
  const {target,controller}=panel;
  panel.busy=action;
  panel.allowSuccessor=action==='apply'&&target.source==='bridge'&&state.selection?.nodes[0]?.supports?.motion===true;
  const isCurrent=()=>{
    if(motionPanel!==panel||panel.invalid||panel.controller!==controller)return false;
    const current=selectedMotionTarget();
    return sameMotionTarget(current,target)&&(current.selectionRevision===target.selectionRevision||
      panel.allowSuccessor&&current.selectionRevision===target.selectionRevision+1);
  };
  stopMotionPreview(panel);
  motionFeedback({inspect:'正在读取…',apply:'正在写入 Figma…',save:'正在保存预设…'}[action]);
  renderMotionControls();
  const route='/__local/figma/motion?'+query();
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]);
  const {fileKey,nodeId}=target;
  const requestTarget=target.source==='bridge'?target:{fileKey,nodeId};
  try{
    const file=action==='save'&&$('figma-motion-preview-file').files?.[0];
    const preview=file?await readMotionPreview(file,signal):null;
    if(!isCurrent())return;
    const request=api(route,{method:'POST',body:JSON.stringify({action,...requestTarget,...details,...(preview&&{preview})}),signal});
    if(action==='inspect'){
      const [inspection,library]=await Promise.allSettled([request,api(route,{signal})]);
      if(!isCurrent())return;
      if(library.status==='fulfilled'){
        if(!Array.isArray(library.value.presets)||!library.value.presets.every(verifiedMotionPreset))throw Error('未能读取有效的动效预设。');
        installMotionPresets(panel,library.value.presets);
      }
      if(inspection.status==='rejected')throw inspection.reason;
      acceptMotionInspection(panel,inspection.value);
      if(library.status==='rejected')throw library.reason;
      motionFeedback('');
      return;
    }
    const result=await request;
    if(!isCurrent())return;
    if(action==='apply'){
      if(result.applied!==true||!Array.isArray(result.mutatedNodeIds)||!result.mutatedNodeIds.includes(nodeId))throw Error('Figma 尚未确认动效写入。');
      const current=selectedMotionTarget(),successor=result.selectionRevisionAfter;
      if(successor!==undefined&&(!panel.allowSuccessor||successor!==target.selectionRevision+1)||
        current.selectionRevision!==target.selectionRevision&&current.selectionRevision!==successor){
        throw Error('请重新读取当前轨道，核对本次动效写入。');
      }
      acceptMotionInspection(panel,result);
      if(successor!==undefined){
        if(current.selectionRevision===successor)panel.target=current;
        else{
          panel.pendingInspection=result;
          panel.inspection=null;
        }
      }
      motionFeedback(`Figma 已确认写入 ${result.target.name||nodeId} 的动效。`);
    }else{
      if(!verifiedMotionPreset(result.preset))throw Error('未收到有效的预设保存结果。');
      $('figma-motion-search').value='';
      installMotionPresets(panel,[...panel.presets.filter(preset=>preset.id!==result.preset.id),result.preset],result.preset.id);
      $('figma-motion-name').value='';
      $('figma-motion-preview-file').value='';
      motionFeedback(`已保存预设「${result.preset.name}」。`);
    }
  }catch(error){
    if(!isCurrent())return;
    if(panel.allowSuccessor)panel.target=selectedMotionTarget();
    if(action==='apply'||action==='inspect'||error.status===409)panel.inspection=null;
    const timedOut=signal.aborted||error.name==='TimeoutError';
    motionFeedback(timedOut?(action==='apply'?'未及时收到 Figma 回执，请先读取原稿轨道核对。':'动效请求超时，请重新读取。'):error.message,true);
  }finally{
    if(motionPanel===panel&&panel.controller===controller){
      panel.allowSuccessor=false;
      panel.busy='';
      renderMotionControls();
    }
  }
}
async function makeMotionThumbnail(image,signal){
  const canvas=document.createElement('canvas'),context=canvas?.getContext?.('2d');
  if(!context||typeof canvas.toBlob!=='function')throw Error('当前客户端无法在本机缩小预览图。');
  let scale=Math.min(1,motionPreviewEdge/Math.max(image.displayWidth,image.displayHeight));
  for(let attempt=0;attempt<6;attempt++,scale*=0.75){
    signal.throwIfAborted();
    canvas.width=Math.max(1,Math.round(image.displayWidth*scale));
    canvas.height=Math.max(1,Math.round(image.displayHeight*scale));
    context.drawImage(image,0,0,canvas.width,canvas.height);
    const thumbnail=await new Promise(resolve=>canvas.toBlob(resolve,'image/webp',0.82));
    if(thumbnail&&motionPreviewTypes.has(thumbnail.type)&&thumbnail.size>0&&thumbnail.size<=motionPreviewBytes)return thumbnail;
  }
  throw Error('预览图缩小失败，请换一张图片。');
}
async function readMotionPreview(file,signal){
  if(!motionPreviewTypes.has(file.type)||!file.size)throw Error('请选择 PNG、JPEG 或静态 WebP 图片。');
  if(file.size>motionPreviewInputBytes)throw Error('预览图不能超过 8 MB。');
  if(typeof ImageDecoder!=='function')throw Error('当前客户端无法在本机读取预览图。');
  let bytes=await file.arrayBuffer(),contentType=file.type,decoder,image;
  signal.throwIfAborted();
  try{
    try{
      decoder=new ImageDecoder({data:bytes,type:contentType,preferAnimation:true});
      await decoder.tracks.ready;
    }catch{throw Error('无法读取这张预览图，请重新选择图片。');}
    if(decoder.tracks.selectedTrack?.animated)throw Error('请选择静态预览图。');
    try{({image}=await decoder.decode());}
    catch{throw Error('无法读取这张预览图，请重新选择图片。');}
    signal.throwIfAborted();
    if(!image.displayWidth||!image.displayHeight||image.displayWidth*image.displayHeight>40_000_000)
      throw Error('图片像素超出本机缩略图处理范围，请换一张尺寸较小的图片。');
    if(bytes.byteLength>motionPreviewBytes||Math.max(image.displayWidth,image.displayHeight)>motionPreviewEdge){
      const thumbnail=await makeMotionThumbnail(image,signal);
      bytes=await thumbnail.arrayBuffer();
      contentType=thumbnail.type;
    }
    let binary='';
    for(const byte of new Uint8Array(bytes))binary+=String.fromCharCode(byte);
    return {contentType,base64:btoa(binary)};
  }finally{image?.close();decoder?.close();}
}
async function openFigmaMotion(){
  const target=selectedMotionTarget();
  if(!target||motionPanel)return;
  const panel={target,controller:new AbortController(),presets:[],animations:[],busy:'',inspection:null};
  motionPanel=panel;
  if(!await showDialog('figma-motion-dialog')){motionPanel=null;return;}
  if(!isCurrentMotion(panel)){$('figma-motion-dialog').close();return;}
  $('figma-motion-target').textContent=selectedMotionName(panel.target);
  $('figma-motion-search').value='';
  $('figma-motion-name').value='';
  $('figma-motion-preview-file').value='';
  installMotionPresets(panel,[]);
  await runMotion(panel,'inspect');
}
function playMotionPreview(){
  const panel=motionPanel,preset=panel&&currentMotionPreset(panel);
  if(!preset||!isCurrentMotion(panel)||panel.busy)return;
  stopMotionPreview(panel);
  const sample=$('figma-motion-sample'),duration=motionDuration(preset.tracks);
  if(!sample.animate||!duration)return;
  for(const track of preset.tracks){
    const source=[...track.keyframes];
    if(source[0].time>0)source.unshift({...source[0],time:0,easing:'HOLD'});
    if(source.at(-1).time<duration)source.push({...source.at(-1),time:duration,easing:'HOLD'});
    const frames=source.map((frame,index)=>({
      ...motionFields[track.field][1](frame.value), offset:frame.time/duration,
      easing:motionEasing[source[index+1]?.easing]||'linear',
    }));
    panel.animations.push(sample.animate(frames,{duration:duration*1000,composite:track.field==='OPACITY'?'replace':'add'}));
  }
}
$('open-figma-motion').onclick=openFigmaMotion;
$('figma-motion-refresh').onclick=()=>runMotion(motionPanel,'inspect');
$('figma-motion-search').oninput=()=>{
  if(!motionPanel)return;
  stopMotionPreview(motionPanel);
  filterMotionPresets(motionPanel);
  renderMotionControls();
};
$('figma-motion-preset').onchange=()=>{if(motionPanel)stopMotionPreview(motionPanel);renderMotionControls();};
$('figma-motion-name').oninput=renderMotionControls;
$('figma-motion-play').onclick=playMotionPreview;
$('figma-motion-apply').onclick=()=>{
  if(!motionPanel||$('figma-motion-apply').disabled)return;
  return runMotion(motionPanel,'apply',{presetId:currentMotionPreset(motionPanel).id,revision:motionPanel.inspection.revision});
};
$('figma-motion-save').onclick=()=>{
  if(!motionPanel||$('figma-motion-save').disabled)return;
  return runMotion(motionPanel,'save',{name:$('figma-motion-name').value.trim(),revision:motionPanel.inspection.revision});
};
$('figma-motion-dialog').oncancel=event=>{if(motionPanel?.busy==='apply'&&!motionPanel.invalid)event.preventDefault();};
$('figma-motion-dialog').onclose=()=>{
  const panel=motionPanel;
  motionPanel=null;
  if(panel){panel.controller.abort();stopMotionPreview(panel);}
  $('figma-motion-preview-file').value='';
  renderMotionPreview();
};
const authorshipOperations=Object.freeze({create:'创建',edit:'编辑',write:'写入'});
const authorshipSources=Object.freeze({'native-link':'Figma 官方连接',bridge:'写入插件'});
function activeWorkspaceFile(){
  return !disposed&&serviceAvailable&&!pendingOpen&&!nativeLocate&&state.ready&&designPane==='layers'&&!document.hidden&&projectId?state.fileKey:'';
}
function isCurrentAuthorship(panel){
  return authorshipPanel===panel&&panel.projectId===projectId&&panel.fileKey===activeWorkspaceFile();
}
function authorshipSelectedIds(){
  return state.online?context().targetNodeIds:nativeProbe?.context?.targetNodeIds||[];
}
function canLocateFigmaReference(nodeId){
  return state.online||Boolean(state.native&&normalizeFigmaNodeId(nodeId));
}
function authorshipFeedback(message,error=false){
  const feedback=$('figma-authorship-feedback');
  feedback.textContent=message;
  feedback.dataset.error=String(error);
}
function clearAuthorship(){
  authorshipPanel?.controller?.abort();
  authorshipPanel=null;
  $('figma-authorship-list').replaceChildren();
  authorshipFeedback('');
}
function renderAuthorshipControls(){
  $('open-figma-authorship').disabled=!activeWorkspaceFile();
  const panel=authorshipPanel;
  if(!panel)return;
  if(!isCurrentAuthorship(panel)){
    clearAuthorship();
    const dialog=$('figma-authorship-dialog');
    if(dialog.open)dialog.close();
    return;
  }
  if(!panel.nodes)return;
  const selectionOnly=$('figma-authorship-scope').value==='selection';
  const selected=selectionOnly?authorshipSelectedIds():null;
  const filterKey=JSON.stringify(selected);
  if(panel.filterKey!==filterKey){
    panel.filterKey=filterKey;
    const nodes=selected?panel.nodes.filter(node=>selected.includes(node.id)):panel.nodes;
    panel.locators=[];
    $('figma-authorship-list').replaceChildren(...nodes.map(node=>{
      const row=document.createElement('li'),details=document.createElement('div');
      const name=document.createElement('strong'),meta=document.createElement('small');
      name.textContent=node.name||node.id;
      name.title=node.id;
      const time=new Date(node.writtenAt).toLocaleString('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
      meta.textContent=`${authorshipOperations[node.operation]} · ${authorshipSources[node.source]} · ${time}`;
      details.append(name,meta);
      const button=document.createElement('button');
      button.type='button';
      button.textContent='定位';
      button.setAttribute('aria-label',`定位图层 ${name.textContent} (${node.id})`);
      button.onclick=()=>{
        const dialog=$('figma-authorship-dialog');
        if(!dialog.open||!isCurrentAuthorship(panel)||!canLocateFigmaReference(node.id))return;
        clearAuthorship();
        dialog.close();
        return focusReference({projectId:panel.projectId,fileKey:panel.fileKey,nodeId:node.id,source:node.source});
      };
      panel.locators.push({id:node.id,button});
      row.append(details,button);
      return row;
    }));
    authorshipFeedback(nodes.length?`${nodes.length} 个图层有已确认的写入记录`
      :selectionOnly?'当前选区暂无已确认的写入记录，可切换至「整个稿件」。':'当前稿件暂无已确认的写入记录。');
  }
  for(const {id,button} of panel.locators){
    button.disabled=!canLocateFigmaReference(id);
    button.title=button.disabled?'连接当前稿件的写入插件后即可定位。':'';
  }
}
async function readAuthorship(panel){
  if(!panel||!isCurrentAuthorship(panel)||!$('figma-authorship-dialog').open||panel.controller)return;
  const controller=new AbortController();
  panel.controller=controller;
  panel.nodes=null;
  panel.locators=[];
  panel.filterKey=undefined;
  $('figma-authorship-refresh').disabled=true;
  $('figma-authorship-list').replaceChildren();
  authorshipFeedback('正在读取写入记录…');
  const isCurrent=()=>isCurrentAuthorship(panel)&&$('figma-authorship-dialog').open;
  try{
    await persistTail;
    if(!isCurrent())return;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]);
    const result=await api('/__local/figma/authorship?'+query({fileKey:panel.fileKey}),{signal});
    if(!isCurrent())return;
    if(String(result.projectId)!==panel.projectId||result.fileKey!==panel.fileKey||!Array.isArray(result.nodes)){
      throw Error('无法核对写入记录所属的稿件，请刷新重试。');
    }
    panel.nodes=result.nodes.filter(node=>isReferenceNodeId(node?.id)&&typeof node.name==='string'&&
      Object.hasOwn(authorshipOperations,node.operation)&&Object.hasOwn(authorshipSources,node.source)&&
      typeof node.writtenAt==='string'&&Number.isFinite(Date.parse(node.writtenAt)));
    renderAuthorshipControls();
  }catch(error){
    if(isCurrent()&&error.name!=='AbortError')authorshipFeedback(error.name==='TimeoutError'?'读取写入记录超时，请刷新重试。':error.message,true);
  }finally{
    if(isCurrent()){$('figma-authorship-refresh').disabled=false;panel.controller=null;}
  }
}
$('open-figma-authorship').onclick=async()=>{
  const fileKey=activeWorkspaceFile();
  if(!fileKey||authorshipPanel)return;
  const panel={projectId,fileKey,controller:null,nodes:null};
  authorshipPanel=panel;
  if(!await showDialog('figma-authorship-dialog')){if(authorshipPanel===panel)clearAuthorship();return;}
  if(!isCurrentAuthorship(panel)){$('figma-authorship-dialog').close();return;}
  $('figma-authorship-scope').value=authorshipSelectedIds().length?'selection':'file';
  await readAuthorship(panel);
};
$('figma-authorship-scope').onchange=renderAuthorshipControls;
$('figma-authorship-refresh').onclick=()=>readAuthorship(authorshipPanel);
$('figma-authorship-dialog').onclose=()=>{
  if(!$('figma-authorship-dialog').open)clearAuthorship();
};
const heatmapTarget=()=>verifiedFigmaPageContext({allowReadOnly:true});
const heatmapNumber=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2});
const heatmapOperations=Object.freeze({create:'AI 创建',edit:'AI 编辑',write:'AI 写入',manual:'手动操作',activity:'编辑器活动（来源未知）'});
function heatmapFeedback(message,error=false){
  const status=$('figma-heatmap-feedback');
  status.textContent=message;
  status.dataset.error=String(error);
}
function clearHeatmap(panel){
  if(!panel)return;
  panel.read?.controller.abort();
  panel.read=null;
  panel.result=null;
  panel.stage=null;
  $('figma-heatmap-result').hidden=true;
  $('figma-heatmap-list').replaceChildren();
  $('figma-heatmap-viewport').replaceChildren();
  $('figma-heatmap-page').textContent='';
  $('figma-heatmap-bounds').textContent='';
}
function renderHeatmapControls(){
  const target=heatmapTarget();
  $('open-figma-heatmap').disabled=!target;
  renderCanvasHeatmapControls();
  const panel=heatmapPanel;
  if(!panel)return;
  const key=figmaPageContextKey(target);
  if(panel.key!==key){
    clearHeatmap(panel);
    panel.key=key;
    heatmapFeedback(target?'Figma 页面或选区已变化，点击刷新热区重新读取。':'当前没有可核实坐标的 Figma 页面。');
  }
  const scope=$('figma-heatmap-scope'),hasSelection=Boolean(target?.targetNodeIds.length);
  $('figma-heatmap-selection-option').disabled=!hasSelection;
  if(!hasSelection&&scope.value==='selection')scope.value='page';
  scope.disabled=!target;
  $('figma-heatmap-refresh').disabled=!target||Boolean(panel.read);
  $('figma-heatmap-filter').disabled=!panel.result;
  $('figma-heatmap-clear').disabled=!panel.result&&!panel.read;
  const show=$('figma-heatmap-show-on-canvas');
  show.hidden=!desktopHeatmapHost();
  show.disabled=!canDisplayHeatmapOnCanvas(panel);
  show.title=show.disabled?'需要在当前 Figma 画布中连接写入插件，并读取可显示的热区。':'';
}
function heatmapGeometry(value){
  return value&&['x','y','width','height'].every(field=>Number.isFinite(value[field]))&&value.width>=0&&value.height>=0&&
    Number.isFinite(value.x+value.width)&&Number.isFinite(value.y+value.height);
}
function checkedHeatmap(result,target,scope){
  if(String(result?.projectId)!==String(target.projectId)||result.fileKey!==target.fileKey||result.pageId!==target.pageId||
     result.source!==target.source||result.scope!==scope||typeof result.pageName!=='string'||typeof result.truncated!=='boolean'||
     (result.activityAvailable!==undefined&&typeof result.activityAvailable!=='boolean')||
     !Array.isArray(result.anchors)||result.anchors.length>80||!Array.isArray(result.nodes)||result.nodes.length>180||
     (result.bounds!==null&&!heatmapGeometry(result.bounds)))throw Error('无法核对 Figma 热区对应的页面或选区。');
  const {bounds,anchors,nodes}=result;
  const within=(item)=>{
    if(!bounds||!heatmapGeometry(item)||!isReferenceNodeId(item.id)||typeof item.name!=='string')return false;
    const epsilon=0.0001;
    return item.x>=bounds.x-epsilon&&item.y>=bounds.y-epsilon&&
      item.x+item.width<=bounds.x+bounds.width+epsilon&&item.y+item.height<=bounds.y+bounds.height+epsilon;
  };
  if(!anchors.every(within)||!nodes.every(node=>within(node)&&Object.hasOwn(heatmapOperations,node.operation)&&
     Array.isArray(node.actions)&&node.actions.length>=1&&node.actions.length<=5&&node.actions.includes(node.operation)&&
     node.actions.every(action=>Object.hasOwn(heatmapOperations,action)))||new Set(nodes.map(node=>node.id)).size!==nodes.length){
    throw Error('无法核对 Figma 热区图层的坐标或写入记录。');
  }
  return result;
}
function fitHeatmap(panel){
  const bounds=panel?.result?.bounds,stage=panel?.stage;
  if(!bounds||!stage)return;
  const viewport=$('figma-heatmap-viewport');
  const width=bounds.width||1,height=bounds.height||1;
  const scale=Math.min(Math.max(1,viewport.clientWidth-16)/width,Math.max(1,viewport.clientHeight-16)/height);
  stage.style.width=`${width*scale}px`;
  stage.style.height=`${height*scale}px`;
}
function placeHeatmapBox(element,box,bounds){
  const position=(value,min,size)=>size?`${100*((value-min)/size)}%`:'50%';
  element.style.left=position(box.x,bounds.x,bounds.width);
  element.style.top=position(box.y,bounds.y,bounds.height);
  element.style.width=`${bounds.width?100*(box.width/bounds.width):0}%`;
  element.style.height=`${bounds.height?100*(box.height/bounds.height):0}%`;
  element.dataset.lineX=String(box.width===0);
  element.dataset.lineY=String(box.height===0);
}
function locateHeatmapNode(panel,result,node){
  const dialog=$('figma-heatmap-dialog');
  if(panel!==heatmapPanel||!dialog.open||panel.result!==result||
    panel.key!==figmaPageContextKey(heatmapTarget())||!canLocateFigmaReference(node.id))return;
  dialog.close();
  return focusReference({projectId:result.projectId,fileKey:result.fileKey,nodeId:node.id,source:result.source});
}
function renderHeatmapResult(panel){
  const result=panel?.result;
  if(!result)return;
  const {bounds}=result,filter=$('figma-heatmap-filter').value;
  const nodes=result.nodes.filter(node=>filter==='all'||node.actions.includes(filter));
  const viewport=$('figma-heatmap-viewport');
  $('figma-heatmap-result').hidden=false;
  viewport.hidden=!bounds;
  $('figma-heatmap-page').textContent=`${result.pageName||'Figma'} · ${result.scope==='page'?'当前页面':'当前选区'}`;
  const number=value=>heatmapNumber.format(value);
  $('figma-heatmap-bounds').textContent=bounds?`X ${number(bounds.x)} · Y ${number(bounds.y)} · ${number(bounds.width)} × ${number(bounds.height)} px`:'';
  const stage=bounds?document.createElement('div'):null;
  panel.stage=stage;
  if(stage){
    stage.className='heatmap-plane';
    for(const box of result.anchors){
      const anchor=document.createElement('div');
      anchor.className='heatmap-anchor';
      anchor.title=box.name||box.id;
      anchor.setAttribute('aria-hidden','true');
      placeHeatmapBox(anchor,box,bounds);
      stage.append(anchor);
    }
  }
  const markers=[];
  const rows=nodes.map(node=>{
    const row=document.createElement('li'),button=document.createElement('button');
    const title=document.createElement('strong'),meta=document.createElement('span');
    const labels=node.actions.map(action=>heatmapOperations[action]).join('、');
    row.className='heatmap-node';
    row.dataset.action=filter==='all'?node.operation:filter;
    title.textContent=node.name||node.id;
    meta.textContent=`${labels} · X ${number(node.x)} · Y ${number(node.y)}`;
    button.type='button';
    button.disabled=!canLocateFigmaReference(node.id);
    button.setAttribute('aria-label',`定位图层 ${title.textContent} (${node.id})，${labels}`);
    button.onclick=()=>locateHeatmapNode(panel,result,node);
    button.append(title,meta);
    row.append(button);
    if(stage){
      const marker=document.createElement('button');
      marker.className='heatmap-marker';
      marker.type='button';
      marker.tabIndex=-1;
      marker.title=`${title.textContent} · ${labels}`;
      marker.dataset.action=row.dataset.action;
      marker.setAttribute('aria-label',button.getAttribute('aria-label'));
      marker.disabled=button.disabled;
      marker.onclick=button.onclick;
      placeHeatmapBox(marker,node,bounds);
      markers.push({marker,area:node.width*node.height});
    }
    return row;
  });
  stage?.append(...markers.sort((left,right)=>right.area-left.area).map(value=>value.marker));
  viewport.replaceChildren(...(stage?[stage]:[]));
  $('figma-heatmap-list').replaceChildren(...rows);
  fitHeatmap(panel);
  const message=nodes.length?`显示 ${nodes.length} 个图层的热区。`
    :filter==='activity'&&result.activityAvailable!==true?'当前连接未提供编辑器活动。请在此稿件运行新版 Astrix 写入插件。'
      :filter==='all'?'这个范围暂无带可核实坐标的记录。':'这个范围暂无符合筛选条件的记录。';
  const activityNote=filter==='activity'&&result.activityAvailable===true?'仅显示插件运行期间观察到的本页变化，来源未知。':'';
  heatmapFeedback(message+activityNote+(result.truncated?'结果已截取，部分图层未显示。':''));
}
async function readHeatmap(){
  const panel=heatmapPanel,target=heatmapTarget();
  if(!panel||!target||!$('figma-heatmap-dialog').open)return;
  const scope=$('figma-heatmap-scope').value;
  if(scope!=='page'&&(scope!=='selection'||!target.targetNodeIds.length))return;
  clearHeatmap(panel);
  const key=figmaPageContextKey(target),controller=new AbortController();
  const read={controller};
  panel.key=key;
  panel.read=read;
  const current=()=>heatmapPanel===panel&&panel.read===read&&$('figma-heatmap-dialog').open&&
    key===figmaPageContextKey(heatmapTarget())&&scope===$('figma-heatmap-scope').value;
  renderHeatmapControls();
  heatmapFeedback('正在读取 Figma 坐标和图层记录…');
  try{
    await persistTail;
    if(!current())return;
    const result=await api('/__local/figma/authorship/heatmap?'+query(),{method:'POST',body:JSON.stringify({target,scope}),
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(25000)])});
    if(!current())return;
    panel.result=checkedHeatmap(result,target,scope);
    renderHeatmapResult(panel);
  }catch(error){
    if(current()&&error.name!=='AbortError')heatmapFeedback(error.name==='TimeoutError'?'热区读取超时，请刷新重试。':error.message,true);
  }finally{
    if(panel.read===read){panel.read=null;renderHeatmapControls();}
  }
}
$('open-figma-heatmap').onclick=async()=>{
  const target=heatmapTarget();
  if(!target||heatmapPanel||document.querySelector?.('dialog[open]'))return;
  const openingKey=figmaPageContextKey(target);
  const panel={key:openingKey,read:null,result:null,stage:null};
  heatmapPanel=panel;
  if(!await showDialog('figma-heatmap-dialog')){heatmapPanel=null;return;}
  $('figma-heatmap-scope').value='page';
  $('figma-heatmap-filter').value='all';
  renderHeatmapControls();
  if(openingKey===panel.key)await readHeatmap();
};
$('figma-heatmap-refresh').onclick=readHeatmap;
$('figma-heatmap-scope').onchange=readHeatmap;
$('figma-heatmap-filter').onchange=()=>{renderHeatmapResult(heatmapPanel);renderHeatmapControls();};
$('figma-heatmap-clear').onclick=()=>{
  if(!heatmapPanel)return;
  clearHeatmap(heatmapPanel);
  void clearCanvasHeatmap(true);
  heatmapFeedback('已清除热区显示。');
  renderHeatmapControls();
};
$('figma-heatmap-dialog').onclose=()=>{
  if($('figma-heatmap-dialog').open)return;
  clearHeatmap(heatmapPanel);
  heatmapPanel=null;
};
const canvasHeatmapFilters=['all','create','edit','manual','activity'];
function desktopHeatmapHost(){
  try{
    const host=directNative||(parent!==window?parent.m0LocalDesktop?.figmaHost:null);
    return typeof host?.setHeatmap==='function'&&typeof host.clearHeatmap==='function'?host:null;
  }catch{return null;}
}
function canvasHeatmapTarget(){
  const target=heatmapTarget(),host=state.host;
  return state.native&&target?.source==='bridge'&&host?.available===true&&host.mode==='remote-figma-web'&&
    !host.loading&&!host.error&&host.fileKey===target.fileKey&&String(host.projectId)===String(target.projectId)?target:null;
}
function canvasHeatmapKey(target,scope){
  if(!target||scope==='selection'&&!target.targetNodeIds.length)return null;
  const {projectId,fileKey,pageId,sessionId,selectionRevision,targetNodeIds}=target;
  return JSON.stringify([projectId,fileKey,pageId,sessionId,...(scope==='selection'?[selectionRevision,targetNodeIds]:[])]);
}
function canDisplayHeatmapOnCanvas(panel){
  const target=canvasHeatmapTarget(),filter=$('figma-heatmap-filter').value;
  return Boolean(desktopHeatmapHost()&&target&&panel?.result?.source==='bridge'&&
    figmaPageContextKey(target)===panel.key&&canvasHeatmapFilters.includes(filter)&&
    panel.result.nodes.some(node=>filter==='all'||node.actions.includes(filter)));
}
function renderCanvasHeatmapControls(){
  const overlay=canvasHeatmap,bar=$('figma-canvas-heatmap');
  if(overlay&&overlay.key!==canvasHeatmapKey(canvasHeatmapTarget(),overlay.scope)){
    void clearCanvasHeatmap();
    return;
  }
  bar.hidden=!overlay;
  if(!overlay)return;
  const filter=$('figma-canvas-heatmap-filter'),status=$('figma-canvas-heatmap-status');
  if(filter.value!==overlay.filter)filter.value=overlay.filter;
  status.dataset.state=overlay.status;
  status.textContent=overlay.status==='active'?`${overlay.pageName||'Figma'} · ${overlay.scope==='page'?'当前页面':'当前选区'}`
    :overlay.reason||(overlay.status==='pending'?'正在对齐 Figma 画布…':'未能显示热区，可在图层热区中查看坐标。');
}
async function clearCanvasHeatmap(report=false){
  const overlay=canvasHeatmap;
  if(!overlay)return;
  canvasHeatmap=null;
  renderCanvasHeatmapControls();
  try{await overlay.host.clearHeatmap();}
  catch(error){if(report&&!disposed&&!canvasHeatmap)notice(error.message||'无法清除画布热区。',true);}
}
function applyCanvasHeatmapStatus(overlay,status){
  if(canvasHeatmap!==overlay)return;
  overlay.status=status?.active===true?'active':status?.pending===true?'pending':'failed';
  overlay.reason=typeof status?.reason==='string'?status.reason.slice(0,220):'';
  renderCanvasHeatmapControls();
}
function observeCanvasHeatmap(host){
  if(canvasHeatmapSubscription?.host===host)return;
  canvasHeatmapSubscription?.unsubscribe?.();
  const unsubscribe=host.onHeatmapStatus?.(status=>{
    const overlay=canvasHeatmap,target=overlay?.target;
    if(overlay?.host!==host||!status||String(status.projectId)!==String(target.projectId)||status.fileKey!==target.fileKey||
      status.pageId!==target.pageId||status.sessionId!==target.sessionId||status.scope!==overlay.scope||status.filter!==overlay.filter)return;
    overlay.receivedStatus=true;
    applyCanvasHeatmapStatus(overlay,status);
  });
  canvasHeatmapSubscription={host,unsubscribe};
}
async function showCanvasHeatmap({target,scope,filter,pageName}){
  const host=desktopHeatmapHost(),key=canvasHeatmapKey(target,scope);
  if(!host||!key||!canvasHeatmapFilters.includes(filter)||key!==canvasHeatmapKey(canvasHeatmapTarget(),scope))return;
  const overlay={host,key,target,scope,filter,pageName,status:'pending',reason:'',receivedStatus:false};
  canvasHeatmap=overlay;
  renderCanvasHeatmapControls();
  try{
    observeCanvasHeatmap(host);
    const status=await host.setHeatmap({target,scope,filter});
    if(!overlay.receivedStatus)applyCanvasHeatmapStatus(overlay,status);
  }catch(error){
    if(!overlay.receivedStatus)applyCanvasHeatmapStatus(overlay,{reason:error.message});
  }
}
$('figma-heatmap-show-on-canvas').onclick=()=>{
  const panel=heatmapPanel;
  if(!$('figma-heatmap-dialog').open||!canDisplayHeatmapOnCanvas(panel))return;
  const {scope,pageName}=panel.result,target=canvasHeatmapTarget(),filter=$('figma-heatmap-filter').value;
  $('figma-heatmap-dialog').close();
  return showCanvasHeatmap({target,scope,filter,pageName});
};
$('figma-canvas-heatmap-filter').onchange=()=>{
  const overlay=canvasHeatmap,target=canvasHeatmapTarget();
  if(!overlay||overlay.key!==canvasHeatmapKey(target,overlay.scope))return;
  return showCanvasHeatmap({...overlay,target,filter:$('figma-canvas-heatmap-filter').value});
};
$('figma-canvas-heatmap-clear').onclick=()=>clearCanvasHeatmap(true);
const webCaptureFontWeights=Object.freeze({regular:400,medium:500,semibold:600,bold:700});
const webCaptureRegionFields=['x','y','width','height'];
const webCaptureVectorSources=new WeakMap();
function desktopWebCapture(){
  try{return window.m0LocalDesktop?.webCapture||(parent!==window?parent.m0LocalDesktop?.webCapture:null);}
  catch{return null;}
}
function verifiedFigmaPageContext({allowReadOnly=false}={}){
  if(!activeWorkspaceFile())return null;
  if(state.online){
    const target=context();
    if(!target.sessionId||!normalizeFigmaPageId(target.pageId)||!Number.isSafeInteger(target.selectionRevision))return null;
    return {source:'bridge',...target,targetKind:target.targetNodeIds.length?'selection':'page'};
  }
  const target=nativeProbe?.context;
  return target&&(allowReadOnly||!target.readOnly)&&normalizeFigmaPageId(target.pageId)&&sameNativeLocation(nativeLinkTarget(),nativeProbe)?target:null;
}
function figmaPageContextKey(target){
  return target&&JSON.stringify([target.source,target.projectId,target.fileKey,target.pageId,target.sessionId,
    target.selectionRevision,target.url,target.targetNodeIds]);
}
function webCaptureSupportsImages(target){
  return target?.source==='bridge'&&state.selection?.supportsLayoutImages===true;
}
function webCaptureSupportsGif(target){
  return webCaptureSupportsImages(target)&&state.selection?.supportsLayoutGif===true;
}
function webCaptureSupportsVectors(target){
  return target?.source==='bridge'&&state.selection?.supportsLayoutVectors===true;
}
function webCaptureFeedback(text,error=false){
  const status=$('figma-web-capture-feedback');
  status.textContent=text;
  status.dataset.error=String(error);
}
function cancelWebCaptureRead(panel){
  const read=panel?.read;
  if(!read)return;
  panel.read=null;
  read.controller.abort();
  if(read.measuring){
    const cancellation=Promise.resolve().then(()=>read.desktop.cancel?.(read.id)).catch(()=>{});
    webCaptureCancelFlight=cancellation;
    void cancellation.then(()=>{if(webCaptureCancelFlight===cancellation)webCaptureCancelFlight=null;});
  }
}
function clearWebCapturePreview(panel){
  panel.full=null;
  panel.preview=null;
  panel.regionMode=false;
  panel.stage=null;
  panel.outline=null;
  panel.drag=null;
  setWebCaptureRegionBox(panel,null);
  clearWebCaptureRegionOutput();
  $('figma-web-capture-zoom').value='fit';
  $('figma-web-capture-output').hidden=true;
  $('figma-web-capture-viewport').replaceChildren();
  $('figma-web-capture-warnings').replaceChildren();
}
function renderWebCaptureControls(){
  const opener=$('open-web-capture'),available=typeof desktopWebCapture()?.measure==='function';
  opener.hidden=!available;
  opener.disabled=!available||!activeWorkspaceFile();
  const panel=webCapturePanel;
  if(!panel)return;
  const target=verifiedFigmaPageContext(),key=figmaPageContextKey(target);
  const displayed=panel.writing||panel.read||panel.full;
  if(!panel.writing&&displayed&&displayed.key!==key){
    cancelWebCaptureRead(panel);
    clearWebCapturePreview(panel);
    webCaptureFeedback('Figma 页面或选区已变化，请重新预览。',true);
  }
  const pageName=panel.writing?.pageName||panel.preview?.detail.pageName||
    (target?.source==='bridge'?state.selection?.pageName:target?.pageName)||target?.pageId;
  $('figma-web-capture-target').textContent=pageName?`导入页面 · ${pageName}`:'请连接 Figma 写入插件，或在当前稿件中选中一个可编辑页面或图层。';
  const writing=Boolean(panel.writing);
  if(!writing&&panel.full?.detail.expiresAt<=Date.now()){
    cancelWebCaptureRead(panel);
    clearWebCapturePreview(panel);
    webCaptureFeedback('网页预览已过期，请重新生成预览。',true);
  }else if(!writing&&panel.preview?.detail.expiresAt<=Date.now()){
    panel.preview=null;
    clearWebCaptureRegionOutput();
    webCaptureFeedback('局部预览已过期，请重新预览区域。',true);
  }
  $('figma-web-capture-close').disabled=writing;
  $('figma-web-capture-url').disabled=writing;
  $('figma-web-capture-width').disabled=writing;
  const media=[];
  if(webCaptureSupportsImages(target)){
    const gif=webCaptureSupportsGif(target)?'、GIF（保留原始动图）':'';
    media.push(`公开 PNG、JPEG、静态 WebP${gif}，含部分背景图`);
  }
  if(webCaptureSupportsVectors(target))media.push('SVG 导入为可编辑矢量');
  $('figma-web-capture-images').disabled=writing||!media.length;
  $('figma-web-capture-image-note').textContent=media.join(' · ')||'需要在当前稿件运行新版 Astrix Bridge';
  const previewButton=$('figma-web-capture-preview');
  previewButton.disabled=writing||!target||!available;
  previewButton.textContent=panel.read&&!panel.read.region?'重新预览':'生成预览';
  const importer=$('figma-web-capture-import');
  importer.disabled=writing||!panel.preview;
  importer.textContent=panel.regionMode?'导入所选区域':'导入当前 Figma 页面';
  const locate=$('figma-web-capture-locate'),receipt=panel.receipt;
  locate.hidden=!receipt;
  locate.disabled=writing||!receipt||activeWorkspaceFile()!==receipt.fileKey||!canLocateFigmaReference(receipt.rootId);
  renderWebCaptureRegionControls(panel);
}
function publicCaptureURL(value){
  let url;
  try{url=new URL(value);}
  catch{throw Error('请输入完整的公开网页网址。');}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.href.length>2048)
    throw Error('请输入不含登录凭据的 HTTP 或 HTTPS 网址。');
  return url;
}
function webCapturePaint(value,fallback='transparent'){
  return typeof value==='string'&&/^#[\da-f]{6}(?:[\da-f]{2})?$/i.test(value)?value:fallback;
}
function flattenWebCaptureLayers(nodes,limit){
  const layers=[];
  function visit(children,depth){
    if(!Array.isArray(children)||depth>7)throw Error('网页预览的图层层级无效。');
    for(const node of children){
      if(layers.length>=limit||!node||typeof node!=='object')throw Error('网页预览的图层清单无效。');
      layers.push(node);
      if(node.type==='FRAME'&&node.children?.length)visit(node.children,depth+1);
    }
  }
  visit(nodes,1);
  return layers;
}
async function prepareWebCaptureVectors(detail){
  const vectors=flattenWebCaptureLayers(detail.nodes,detail.totalLayers-1)
    .filter(node=>node.vector!==undefined||node.vectorId!==undefined);
  if(!vectors.length)return;
  const {maxCaptureVectors,serializeCaptureVector}=await import('./web-capture-vector.mjs');
  if(vectors.length>maxCaptureVectors)throw Error('网页预览的 SVG 图层数量超限。');
  for(const node of vectors){
    if(node.type!=='FRAME'||!node.vector||typeof node.vectorId!=='string'||!/^[0-9a-f]{64}$/.test(node.vectorId)||
       node.imageId!==undefined||node.children?.length)throw Error('网页预览的 SVG 图层无效。');
    const svg=serializeCaptureVector(node.vector,{width:node.width,height:node.height});
    webCaptureVectorSources.set(node,`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  }
}
function webCaptureImage(source){
  const image=document.createElement('img');
  image.src=source;
  image.alt='';
  image.draggable=false;
  return image;
}
function appendWebCaptureNodes(parent,nodes,scale,budget,images,depth=1){
  if(!Array.isArray(nodes)||depth>7)throw Error('网页预览的图层层级无效。');
  for(const node of nodes){
    if(--budget.remaining<0||!['FRAME','RECTANGLE','TEXT'].includes(node?.type)||
       ![node.x,node.y,node.width,node.height].every(value=>Number.isFinite(value)&&Math.abs(value)<=100000)||
       node.width<=0||node.height<=0)throw Error('网页预览的图层尺寸无效。');
    const layer=document.createElement('div');
    layer.className='web-capture-layer';
    const px=value=>`${value*scale}px`;
    Object.assign(layer.style,{left:px(node.x),top:px(node.y),width:px(node.width),height:px(node.height)});
    if(node.type==='TEXT'){
      if(typeof node.text!=='string'||node.text.length>2000)throw Error('网页预览中的文字无效。');
      layer.dataset.text='true';
      layer.textContent=node.text;
      layer.style.color=webCapturePaint(node.fill,'#1b2432');
      layer.style.fontSize=px(Number.isFinite(node.fontSize)?Math.max(1,Math.min(1000,node.fontSize)):16);
      layer.style.fontWeight=String(Object.hasOwn(webCaptureFontWeights,node.fontWeight)?webCaptureFontWeights[node.fontWeight]:400);
    }else if(node.vector!==undefined){
      layer.append(webCaptureImage(webCaptureVectorSources.get(node)));
    }else if(node.imageId!==undefined){
      const source=images.get(node.imageId);
      if(node.type!=='RECTANGLE'||!source||!['FIT','FILL'].includes(node.imageScaleMode))throw Error('网页图片预览缺少对应素材。');
      const image=webCaptureImage(source);
      image.style.objectFit=node.imageScaleMode==='FIT'?'contain':'cover';
      layer.append(image);
    }else{
      layer.style.backgroundColor=webCapturePaint(node.fill);
      if(Number.isFinite(node.cornerRadius))layer.style.borderRadius=px(Math.min(10000,Math.max(0,node.cornerRadius)));
    }
    if(node.type==='FRAME'&&node.children?.length)appendWebCaptureNodes(layer,node.children,scale,budget,images,depth+1);
    parent.append(layer);
  }
}
function validateWebCapturePreview(detail,{region=false}={}){
  if(typeof detail?.id!=='string'||!detail.id||typeof detail.title!=='string'||typeof detail.pageName!=='string'||
     !Number.isFinite(detail.expiresAt)||detail.expiresAt<=Date.now()||!Number.isInteger(detail.totalLayers)||
     detail.totalLayers<2||detail.totalLayers>60||!Number.isFinite(detail.width)||detail.width<(region?1:320)||detail.width>1920||
     !Number.isFinite(detail.height)||detail.height<1||detail.height>12000)throw Error('未收到有效的网页预览。');
  return publicCaptureURL(detail.url);
}
function buildWebCaptureStage(detail,viewport,zoom='fit'){
  const scale=['1','1.5','2'].includes(zoom)?Number(zoom):Math.min(1,Math.max(viewport.clientWidth-2||0,220)/detail.width);
  const stage=document.createElement('div');
  stage.className='web-capture-stage';
  stage.setAttribute('aria-hidden','true');
  stage.style.width=`${detail.width*scale}px`;
  stage.style.height=`${detail.height*scale}px`;
  stage.style.backgroundColor=webCapturePaint(detail.fill,'#ffffff');
  const budget={remaining:detail.totalLayers-1};
  const assets=detail.images??[];
  if(!Array.isArray(assets)||assets.length>4)throw Error('网页预览的图片清单无效。');
  const images=new Map();
  for(const asset of assets){
    if(typeof asset?.id!=='string'||!/^[0-9a-f]{64}$/.test(asset.id)||images.has(asset.id)||
      !['image/png','image/jpeg','image/gif'].includes(asset.contentType)||typeof asset.base64!=='string'||
      !asset.base64.length||asset.base64.length>699052||asset.base64.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(asset.base64)){
      throw Error('网页预览的图片数据无效。');
    }
    images.set(asset.id,`data:${asset.contentType};base64,${asset.base64}`);
  }
  appendWebCaptureNodes(stage,detail.nodes,scale,budget,images);
  if(budget.remaining!==0)throw Error('网页预览的图层数量不匹配。');
  return stage;
}
function displayWebCapturePage(panel,detail){
  const viewport=$('figma-web-capture-viewport'),previous=panel.stage;
  const scrollLeft=viewport.scrollLeft,scrollTop=viewport.scrollTop;
  const stage=buildWebCaptureStage(detail,viewport,$('figma-web-capture-zoom').value);
  const outline=document.createElement('div');
  outline.className='web-capture-region-box';
  stage.append(outline);
  panel.stage=stage;
  panel.outline=outline;
  panel.drag=null;
  stage.onpointerdown=event=>startWebCaptureDrag(panel,stage,event);
  stage.onpointermove=event=>moveWebCaptureDrag(panel,stage,event);
  stage.onpointerup=event=>finishWebCaptureDrag(panel,stage,event);
  stage.onpointercancel=stage.onlostpointercapture=event=>{
    if(panel.drag?.pointerId===event.pointerId){panel.drag=null;drawWebCaptureRegion(panel);}
  };
  viewport.replaceChildren(stage);
  const ratio=previous?parseFloat(stage.style.width)/parseFloat(previous.style.width):1;
  viewport.scrollLeft=previous?scrollLeft*ratio:0;
  viewport.scrollTop=previous?scrollTop*ratio:0;
  drawWebCaptureRegion(panel);
}
function displayWebCapturePreview(panel,detail,url){
  $('figma-web-capture-output').hidden=false;
  displayWebCapturePage(panel,detail);
  $('figma-web-capture-page-title').textContent=detail.title;
  $('figma-web-capture-page-meta').textContent=`${url.hostname} · ${detail.width} × ${detail.height} px · ${detail.totalLayers} 个图层（含外层画框）`;
  displayWebCaptureWarnings('figma-web-capture-warnings',detail.warnings);
}
function displayWebCaptureWarnings(id,value){
  const warnings=$(id);
  const messages=Array.isArray(value)?value.filter(message=>typeof message==='string').slice(0,8):[];
  warnings.replaceChildren(...messages.map(message=>{const item=document.createElement('li');item.textContent=message;return item;}));
  warnings.hidden=!messages.length;
}
function validWebCaptureRegion(box,detail){
  return box&&webCaptureRegionFields.every(field=>Number.isSafeInteger(box[field]))&&
    box.x>=0&&box.y>=0&&box.width>=1&&box.height>=1&&box.x+box.width<=detail.width&&box.y+box.height<=detail.height;
}
function webCaptureRegionInput(field){return $('figma-web-capture-region-'+field);}
function readWebCaptureRegionBox(detail){
  const box=Object.fromEntries(webCaptureRegionFields.map(field=>{
    const value=webCaptureRegionInput(field).value;
    return [field,value.trim()?Number(value):NaN];
  }));
  return validWebCaptureRegion(box,detail)?box:null;
}
function setWebCaptureRegionBox(panel,box){
  panel.box=box;
  for(const field of webCaptureRegionFields)webCaptureRegionInput(field).value=box?String(box[field]):'';
  drawWebCaptureRegion(panel);
}
function clearWebCaptureRegionOutput(){
  $('figma-web-capture-region-output').hidden=true;
  $('figma-web-capture-region-viewport').replaceChildren();
  $('figma-web-capture-region-warnings').replaceChildren();
}
function resetWebCaptureRegionApproval(panel){
  cancelWebCaptureRead(panel);
  panel.preview=null;
  clearWebCaptureRegionOutput();
}
function webCaptureDragBox({anchor,point}){
  const width=Math.abs(anchor.x-point.x),height=Math.abs(anchor.y-point.y);
  return width&&height?{x:Math.min(anchor.x,point.x),y:Math.min(anchor.y,point.y),width,height}:null;
}
function drawWebCaptureRegion(panel){
  const {stage,outline,full}=panel;
  if(!stage||!outline)return;
  stage.dataset.regionMode=String(panel.regionMode&&!panel.writing);
  const box=panel.regionMode&&full&&(panel.drag?webCaptureDragBox(panel.drag):panel.box);
  outline.hidden=!box;
  if(!box)return;
  const {width,height}=full.detail,pct=(value,total)=>`${100*value/total}%`;
  outline.dataset.approved=String(Boolean(panel.preview?.detail.region));
  Object.assign(outline.style,{left:pct(box.x,width),top:pct(box.y,height),width:pct(box.width,width),height:pct(box.height,height)});
}
function renderWebCaptureRegionControls(panel){
  const writing=Boolean(panel.writing),regionMode=panel.regionMode;
  $('figma-web-capture-modes').hidden=!panel.full;
  $('figma-web-capture-full-mode').setAttribute('aria-pressed',String(!regionMode));
  $('figma-web-capture-region-mode').setAttribute('aria-pressed',String(regionMode));
  for(const id of ['figma-web-capture-full-mode','figma-web-capture-region-mode','figma-web-capture-zoom'])$(id).disabled=writing||!panel.full;
  $('figma-web-capture-region-form').hidden=!regionMode;
  for(const field of webCaptureRegionFields)webCaptureRegionInput(field).disabled=writing;
  const button=$('figma-web-capture-region-preview'),pending=Boolean(panel.read?.region);
  button.disabled=!regionMode||!panel.box||Boolean(panel.drag)||writing||pending;
  button.textContent=pending?'正在预览区域…':'预览区域';
  drawWebCaptureRegion(panel);
}
function chooseWebCaptureMode(regionMode){
  const panel=webCapturePanel;
  if(!panel?.full||panel.writing||panel.regionMode===regionMode)return;
  resetWebCaptureRegionApproval(panel);
  panel.regionMode=regionMode;
  panel.drag=null;
  panel.preview=regionMode?null:panel.full;
  webCaptureFeedback(regionMode?'框选要导入的区域。':'确认预览后导入到上方的 Figma 页面。');
  renderWebCaptureControls();
}
function webCapturePoint(stage,detail,{clientX,clientY}){
  const rect=stage.getBoundingClientRect();
  if(rect.width<=0||rect.height<=0||!Number.isFinite(clientX)||!Number.isFinite(clientY))return null;
  const coord=(value,offset,size,total)=>Math.min(Math.floor(total),Math.max(0,Math.round((value-offset)*total/size)));
  return {x:coord(clientX,rect.left,rect.width,detail.width),y:coord(clientY,rect.top,rect.height,detail.height)};
}
function startWebCaptureDrag(panel,stage,event){
  if(panel!==webCapturePanel||panel.stage!==stage||!panel.regionMode||!panel.full||panel.writing||event.button!==0||event.isPrimary===false)return;
  const anchor=webCapturePoint(stage,panel.full.detail,event);
  if(!anchor)return;
  event.preventDefault();
  stage.setPointerCapture?.(event.pointerId);
  resetWebCaptureRegionApproval(panel);
  setWebCaptureRegionBox(panel,null);
  panel.drag={pointerId:event.pointerId,anchor,point:anchor,clientX:event.clientX,clientY:event.clientY};
  webCaptureFeedback('');
  renderWebCaptureControls();
}
function moveWebCaptureDrag(panel,stage,event){
  const drag=panel.drag;
  if(panel!==webCapturePanel||panel.stage!==stage||!panel.full||!drag||drag.pointerId!==event.pointerId)return;
  const point=webCapturePoint(stage,panel.full.detail,event);
  if(!point)return;
  Object.assign(drag,{point,clientX:event.clientX,clientY:event.clientY});
  drawWebCaptureRegion(panel);
}
function finishWebCaptureDrag(panel,stage,event){
  if(panel!==webCapturePanel||panel.stage!==stage||!panel.full||panel.drag?.pointerId!==event.pointerId)return;
  moveWebCaptureDrag(panel,stage,event);
  const box=webCaptureDragBox(panel.drag);
  panel.drag=null;
  if(stage.hasPointerCapture?.(event.pointerId))stage.releasePointerCapture(event.pointerId);
  setWebCaptureRegionBox(panel,box);
  renderWebCaptureControls();
  if(box)return previewWebCaptureRegion();
}
function currentWebCaptureRead(panel,read){
  return webCapturePanel===panel&&panel.read===read&&read.key===figmaPageContextKey(verifiedFigmaPageContext())&&$('figma-web-capture-dialog').open;
}
async function previewWebCaptureRegion(event){
  event?.preventDefault();
  const panel=webCapturePanel,full=panel?.full;
  if(!full||!panel.regionMode||panel.writing||full.detail.expiresAt<=Date.now()||full.key!==figmaPageContextKey(verifiedFigmaPageContext()))return;
  const box=readWebCaptureRegionBox(full.detail);
  if(!box){webCaptureFeedback('请输入整页预览范围内的整数坐标和尺寸。',true);return;}
  resetWebCaptureRegionApproval(panel);
  panel.box=box;
  const read={key:full.key,region:box,controller:new AbortController()};
  panel.read=read;
  webCaptureFeedback('正在确认局部预览…');
  renderWebCaptureControls();
  try{
    const detail=await api('/__local/figma/web-capture/region?'+query(),{method:'POST',
      body:JSON.stringify({previewId:full.detail.id,region:box}),signal:AbortSignal.any([read.controller.signal,AbortSignal.timeout(25000)])});
    if(!currentWebCaptureRead(panel,read))return;
    validateWebCapturePreview(detail,{region:true});
    if(detail.id===full.detail.id||detail.url!==full.detail.url||
       detail.width!==box.width||detail.height!==box.height||!webCaptureRegionFields.every(field=>detail.region?.[field]===box[field]))
      throw Error('收到的局部预览与所选区域不匹配，请重新预览。');
    await prepareWebCaptureVectors(detail);
    if(!currentWebCaptureRead(panel,read))return;
    const viewport=$('figma-web-capture-region-viewport');
    $('figma-web-capture-region-output').hidden=false;
    viewport.replaceChildren(buildWebCaptureStage(detail,viewport));
    viewport.scrollLeft=0;
    viewport.scrollTop=0;
    $('figma-web-capture-region-meta').textContent=`${box.width} × ${box.height} px · 将导入 ${detail.totalLayers} 个图层（含外层画框）`;
    displayWebCaptureWarnings('figma-web-capture-region-warnings',detail.warnings);
    panel.preview={...full,detail};
    webCaptureFeedback('已确认所选区域，可导入到当前 Figma 页面。');
  }catch(error){
    if(currentWebCaptureRead(panel,read)&&error.name!=='AbortError'){
      clearWebCaptureRegionOutput();
      webCaptureFeedback(error.name==='TimeoutError'?'局部预览超时，请重试。':error.message,true);
    }
  }finally{
    if(panel.read===read){panel.read=null;renderWebCaptureControls();}
  }
}
async function openWebCapture(){
  if(typeof desktopWebCapture()?.measure!=='function'){notice('请在 Astrix 桌面客户端使用网页捕获。',true);return;}
  if(designPane!=='layers')await switchDesignPane('layers');
  if(webCapturePanel||document.querySelector?.('dialog[open]'))return;
  if(!activeWorkspaceFile()){notice('请先在设计工作区打开要导入的 Figma 稿件。',true);return;}
  const panel={read:null,full:null,preview:null,receipt:null,writing:null,regionMode:false,box:null,drag:null,stage:null,outline:null};
  webCapturePanel=panel;
  if(!await showDialog('figma-web-capture-dialog')){webCapturePanel=null;return;}
  $('figma-web-capture-url').value='';
  $('figma-web-capture-width').value='1280';
  const target=verifiedFigmaPageContext();
  $('figma-web-capture-images').checked=webCaptureSupportsImages(target)||webCaptureSupportsVectors(target);
  clearWebCapturePreview(panel);
  webCaptureFeedback('');
  renderWebCaptureControls();
}
async function previewWebCapture(event){
  event.preventDefault();
  const panel=webCapturePanel,target=verifiedFigmaPageContext(),desktop=desktopWebCapture();
  if(!panel||panel.writing||!target||typeof desktop?.measure!=='function')return;
  cancelWebCaptureRead(panel);
  clearWebCapturePreview(panel);
  panel.receipt=null;
  let url,width;
  try{
    url=publicCaptureURL($('figma-web-capture-url').value.trim()).href;
    width=Number($('figma-web-capture-width').value);
    if(!Number.isInteger(width)||width<320||width>1920)throw Error('捕获宽度须为 320 至 1920 的整数。');
  }catch(error){webCaptureFeedback(error.message,true);renderWebCaptureControls();return;}
  const read={id:crypto.randomUUID(),desktop,controller:new AbortController(),key:figmaPageContextKey(target),measuring:false};
  const includeMedia=$('figma-web-capture-images').checked===true;
  const includeImages=includeMedia&&webCaptureSupportsImages(target);
  const includeGif=includeMedia&&webCaptureSupportsGif(target);
  const includeVectors=includeMedia&&webCaptureSupportsVectors(target);
  panel.read=read;
  const isCurrent=()=>currentWebCaptureRead(panel,read);
  webCaptureFeedback('正在读取网页布局…');
  renderWebCaptureControls();
  try{
    if(webCaptureCancelFlight){
      await webCaptureCancelFlight;
      if(!isCurrent())return;
    }
    read.measuring=true;
    const capture=await desktop.measure({id:read.id,url,width,...(includeImages&&{includeImages:true}),
      ...(includeGif&&{includeGif:true}),...(includeVectors&&{includeVectors:true})});
    read.measuring=false;
    if(!isCurrent())return;
    await persistTail;
    if(!isCurrent())return;
    webCaptureFeedback('正在生成可编辑图层预览…');
    const detail=await api('/__local/figma/web-capture/preview?'+query(),{method:'POST',body:JSON.stringify({capture,target}),
      signal:AbortSignal.any([read.controller.signal,AbortSignal.timeout(25000)])});
    if(!isCurrent())return;
    const previewURL=validateWebCapturePreview(detail);
    if(detail.region!==undefined)throw Error('未收到有效的整页预览。');
    await prepareWebCaptureVectors(detail);
    if(!isCurrent())return;
    displayWebCapturePreview(panel,detail,previewURL);
    panel.preview=panel.full={detail,target,key:read.key};
    webCaptureFeedback('确认预览后导入到上方的 Figma 页面。');
  }catch(error){
    if(isCurrent()&&error.name!=='AbortError'){
      clearWebCapturePreview(panel);
      webCaptureFeedback(error.name==='TimeoutError'?'生成预览超时，请重试。':error.message,true);
    }
  }finally{
    if(panel.read===read){panel.read=null;renderWebCaptureControls();}
  }
}
function verifiedWebCaptureReceipt(value,preview){
  const {target,detail}=preview;
  const matches=value?.acknowledged===true&&value.source===target.source&&String(value.projectId)===String(target.projectId)&&
    value.fileKey===target.fileKey&&value.pageId===target.pageId&&isReferenceNodeId(value.rootId)&&
    Array.isArray(value.nodes)&&value.nodes.length===detail.totalLayers&&value.nodes[0]?.id===value.rootId&&
    value.nodes[0].type==='FRAME'&&value.nodes.every(node=>isReferenceNodeId(node?.id)&&typeof node.name==='string'&&
      ['FRAME','RECTANGLE','TEXT'].includes(node.type))&&new Set(value.nodes.map(node=>node.id)).size===value.nodes.length;
  if(!matches)return false;
  const expectedLayers=flattenWebCaptureLayers(detail.nodes,detail.totalLayers-1);
  if(!value.nodes.every((node,index)=>{
    const expected=expectedLayers[index-1]?.vectorId;
    if(!expected)return node.vectorId===undefined&&node.vectorNodeCount===undefined;
    return node.type==='FRAME'&&node.vectorId===expected&&Number.isSafeInteger(node.vectorNodeCount)&&node.vectorNodeCount>0;
  }))return false;
  const expectedImages=expectedLayers.filter(node=>node.imageId);
  const importedImages=value.nodes.filter(node=>node.imageId);
  return importedImages.length===expectedImages.length&&importedImages.every((node,index)=>
    node.type==='RECTANGLE'&&node.imageId===expectedImages[index].imageId&&node.imageScaleMode===expectedImages[index].imageScaleMode&&
    typeof node.imageHash==='string'&&node.imageHash.length>0);
}
async function importWebCapture(){
  const panel=webCapturePanel,preview=panel?.preview;
  if(!preview||panel.writing||panel.regionMode!==Boolean(preview.detail.region)||
     preview.key!==figmaPageContextKey(verifiedFigmaPageContext())||preview.detail.expiresAt<=Date.now())return;
  panel.preview=null;
  panel.writing={key:preview.key,pageName:preview.detail.pageName};
  webCaptureFeedback('正在写入 Figma，等待图层回执…');
  renderWebCaptureControls();
  try{
    const reply=await api('/__local/figma/web-capture/import?'+query(),{method:'POST',body:JSON.stringify({previewId:preview.detail.id}),
      signal:AbortSignal.timeout(65000)});
    if(panel!==webCapturePanel||disposed)return;
    if(!verifiedWebCaptureReceipt(reply,preview))throw Error('未收到与当前导入目标匹配的图层回执。');
    panel.receipt=reply;
    const name=reply.nodes[0].name||reply.rootId;
    const media=[];
    const imageCount=reply.nodes.filter(node=>node.imageId).length;
    const vectorCount=reply.nodes.filter(node=>node.vectorId).length;
    if(imageCount)media.push(`${imageCount} 个图片图层`);
    if(vectorCount)media.push(`${vectorCount} 个可编辑 SVG`);
    webCaptureFeedback(`Figma 已确认在「${preview.detail.pageName}」创建「${name}」，共 ${reply.nodes.length} 个图层${media.length?`，含 ${media.join('和')}`:''}。`);
  }catch(error){
    if(panel===webCapturePanel&&!disposed){
      const detail=error.name==='TimeoutError'?'等待写入回执超时。':`${error.message} `;
      webCaptureFeedback(detail+'请先到原稿核对是否已生成画框，再重新预览。',true);
    }
  }finally{
    if(panel===webCapturePanel){panel.writing=null;clearWebCapturePreview(panel);renderWebCaptureControls();}
  }
}
$('open-web-capture').onclick=openWebCapture;
$('figma-web-capture-form').onsubmit=previewWebCapture;
$('figma-web-capture-full-mode').onclick=()=>chooseWebCaptureMode(false);
$('figma-web-capture-region-mode').onclick=()=>chooseWebCaptureMode(true);
$('figma-web-capture-zoom').onchange=()=>{
  const panel=webCapturePanel;
  if(panel?.full&&!panel.writing){displayWebCapturePage(panel,panel.full.detail);renderWebCaptureControls();}
};
$('figma-web-capture-viewport').onscroll=()=>{
  const panel=webCapturePanel;
  if(panel?.drag)moveWebCaptureDrag(panel,panel.stage,panel.drag);
};
$('figma-web-capture-region-form').oninput=()=>{
  const panel=webCapturePanel;
  if(!panel?.full||!panel.regionMode||panel.writing)return;
  resetWebCaptureRegionApproval(panel);
  panel.drag=null;
  panel.box=readWebCaptureRegionBox(panel.full.detail);
  const complete=webCaptureRegionFields.every(field=>webCaptureRegionInput(field).value.trim());
  webCaptureFeedback(complete&&!panel.box?'坐标或尺寸超出整页预览范围。':'',complete&&!panel.box);
  renderWebCaptureControls();
};
$('figma-web-capture-region-form').onsubmit=previewWebCaptureRegion;
for(const id of ['figma-web-capture-url','figma-web-capture-width','figma-web-capture-images'])$(id).oninput=()=>{
  const panel=webCapturePanel;
  if(!panel||panel.writing)return;
  cancelWebCaptureRead(panel);
  clearWebCapturePreview(panel);
  panel.receipt=null;
  webCaptureFeedback('');
  renderWebCaptureControls();
};
$('figma-web-capture-import').onclick=importWebCapture;
$('figma-web-capture-close').onclick=()=>{if(!webCapturePanel?.writing)$('figma-web-capture-dialog').close();};
$('figma-web-capture-dialog').oncancel=event=>{if(webCapturePanel?.writing)event.preventDefault();};
$('figma-web-capture-dialog').onclose=()=>{
  if($('figma-web-capture-dialog').open)return;
  cancelWebCaptureRead(webCapturePanel);
  webCapturePanel=null;
};
$('figma-web-capture-locate').onclick=()=>{
  const receipt=webCapturePanel?.receipt;
  if(!receipt||activeWorkspaceFile()!==receipt.fileKey||!canLocateFigmaReference(receipt.rootId))return;
  $('figma-web-capture-dialog').close();
  return focusReference({...receipt,nodeId:receipt.rootId});
};
$('copy-figma-html').onclick=copyFigmaHTML;
$('figma-html-dialog').onclose=()=>{$('figma-html-source').value='';};
$('copy-figma-html-manually').onclick=async()=>{
  const source=$('figma-html-source');
  try{
    await navigator.clipboard.writeText(source.value);
    $('figma-html-dialog').close();
    exportStatus('已复制 HTML。');
  }catch{
    source.select();
    $('figma-html-feedback').textContent='剪贴板不可用。代码已选中，请使用系统复制快捷键。';
  }
};
async function openEdit(){
  if(state.commandBusy||!context().targetNodeIds.length)return false;
  state.snapshot=structuredClone(context());
  state.exportData=null;
  inspectedPrototype=null;
  inspectedAnnotations=null;
  $('prototype-actions').open=false;
  $('prototype-action').value='NAVIGATE';
  $('prototype-destination').replaceChildren(new Option('请选择目标画板',''));
  prototypeStatus('');
  $('annotation-actions').open=false;
  $('annotation-label').value='';
  $('annotation-list').replaceChildren();
  $('annotation-count').textContent='';
  annotationStatus('');
  $('download-result').hidden=true;
  $('command-result').textContent='尚未执行操作';
  $('command-targets').textContent=state.snapshot.nodes.map(node=>node.name||node.id).join(' · ');
  const opened=await showDialog('edit-dialog');
  renderSelection();
  return opened;
}
$('edit-selection').onclick=openEdit;

async function waitResult(id,snapshot){
  const signal=AbortSignal.timeout(55000);
  const route=bridge('results/'+encodeURIComponent(id),{fileKey:snapshot.fileKey,sessionId:snapshot.sessionId});
  while(!signal.aborted){
    if(disposed)throw Error('工作区已关闭');
    let body;
    try{body=await api(route,{signal});}
    catch(error){if(signal.aborted)break;throw error;}
    if(body.result)return body.result;
    if(body.pending===false||['failed','expired','rejected'].includes(body.status))throw Error(body.message||'插件执行未成功：'+body.status);
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  throw Error('等待 Figma 执行回执超时，请先在稿件中核对结果。');
}
async function executeSelectionCommand(snapshot,request){
  const manual=['patch-nodes','append-annotation','set-prototype-link'].includes(request.type);
  const queued=await api(bridge(manual?'manual-commands':'commands'),{method:'POST',signal:AbortSignal.timeout(5000),body:JSON.stringify({
    projectId,fileKey:snapshot.fileKey,sessionId:snapshot.sessionId,selectionRevision:snapshot.selectionRevision,
    ...(manual&&{pageId:snapshot.pageId}),...request,
  })});
  const id=queued.commandId||queued.id;
  if(!id)throw Error('命令没有返回可关联的 ID');
  const result=await waitResult(id,snapshot);
  if(result.fileKey!==snapshot.fileKey||result.sessionId!==snapshot.sessionId)throw Error('插件回执与请求文件/会话不匹配');
  if(!result.ok)throw Error(result.message||JSON.stringify(result.nodeResults||result));
  return result;
}
async function refreshCommandSnapshot(snapshot){
  if(state.fileKey!==snapshot.fileKey||state.sessionId!==snapshot.sessionId)return;
  cancelBridgePoll();
  await poll();
  const latest=context();
  if(latest.fileKey===snapshot.fileKey&&latest.sessionId===snapshot.sessionId&&
     JSON.stringify(latest.targetNodeIds)===JSON.stringify(snapshot.targetNodeIds))state.snapshot=structuredClone(latest);
}
async function command(build){
  if(state.commandBusy)return;
  try{
    if(!sameSnapshot())throw Error('选区已变化，请关闭面板后重新确认。');
    const snapshot=structuredClone(state.snapshot),request=build(snapshot);
    state.commandBusy=true;
    renderSelection();
    $('command-result').textContent='等待目标文件中的插件执行…';
    const result=await executeSelectionCommand(snapshot,request);
    state.exportData=result.data||null;
    $('command-result').textContent=JSON.stringify(result,null,2);
    $('download-result').hidden=!state.exportData;
    await refreshCommandSnapshot(snapshot);
    notice('已收到插件真实执行回执。');
  }catch(error){
    $('command-result').textContent=error.message;
    notice(error.message,true);
  }finally{
    state.commandBusy=false;
    renderSelection();
  }
}
function editableSelectionTool(capability){
  const snapshot=state.snapshot;
  if(!serviceAvailable||!$('edit-dialog').open||!sameSnapshot()||snapshot.targetNodeIds.length!==1||!snapshot.pageId)return null;
  const nodeId=snapshot.targetNodeIds[0];
  const live=state.selection?.nodes?.find(node=>(node.id||node.nodeId)===nodeId);
  return live?.supports?.[capability]===true?{nodeId,pageId:snapshot.pageId,supports:live.supports}:null;
}
function prototypeDescriptor(click){
  if(click?.kind!=='simple')return null;
  const action=click.action||'NAVIGATE';
  if(action==='BACK')return {action};
  if(['NAVIGATE','OVERLAY'].includes(action)&&typeof click.destinationId==='string'&&click.destinationId)
    return {action,destinationId:click.destinationId};
  return null;
}
function proposedPrototype(target){
  const action=target?.supports?.prototypeActions?$('prototype-action').value:'NAVIGATE';
  if(action==='BACK')return {action};
  const destinationId=$('prototype-destination').value;
  if(['NAVIGATE','OVERLAY'].includes(action)&&inspectedPrototype?.frames.some(frame=>frame.id===destinationId))
    return {action,destinationId};
  return null;
}
function canSetPrototype(target,desired){
  const click=inspectedPrototype?.click,current=prototypeDescriptor(click);
  return Boolean(target&&desired&&click&&click.kind!=='complex'&&
    (!current||current.action!==desired.action||current.destinationId!==desired.destinationId));
}
function renderPrototypeControls(){
  const target=editableSelectionTool('prototype'),eligible=Boolean(target);
  const extended=target?.supports?.prototypeActions===true;
  $('prototype-actions').hidden=!eligible;
  $('prototype-action-choice').hidden=!extended;
  $('prototype-refresh').disabled=!eligible||state.commandBusy;
  const click=inspectedPrototype?.click,select=$('prototype-destination');
  const changeDisabled=!eligible||state.commandBusy||!click||click.kind==='complex';
  $('prototype-action').disabled=changeDisabled;
  const action=extended?$('prototype-action').value:'NAVIGATE',needsFrame=action!=='BACK';
  $('prototype-destination-label').hidden=!needsFrame;
  select.hidden=!needsFrame;
  select.disabled=changeDisabled||!needsFrame||!inspectedPrototype?.frames.length;
  $('prototype-apply').disabled=changeDisabled||!canSetPrototype(target,proposedPrototype(target));
  $('prototype-apply').textContent=(click?.kind==='simple'?'替换':'新增')+(prototypeLabels[action]||'点击动作');
}
function prototypeStatus(message,error=false){
  const status=$('prototype-feedback');
  status.textContent=message;
  status.dataset.error=String(error);
}
function showPrototypeDescription(){
  const {click,frames,framesTruncated}=inspectedPrototype;
  const destination=frames.find(frame=>frame.id===click.destinationId);
  const action=prototypeDescriptor(click)?.action;
  const label=destination?.name||click.destinationId||'';
  const description={NAVIGATE:'当前点击跳转到 '+label,OVERLAY:'当前点击打开浮层 '+label,BACK:'当前点击返回上一屏。'};
  const current=description[action]||(click.kind==='complex'?'已有复杂点击交互，请在 Figma 中编辑。':'当前没有点击动作。');
  $('prototype-current').textContent=framesTruncated?current+' 仅显示本页前一批候选画板。':current;
}
async function updatePrototype(desired=null){
  const target=editableSelectionTool('prototype');
  if(!target||state.commandBusy)return;
  const writing=Boolean(desired);
  if(writing&&!canSetPrototype(target,desired))return;
  const previous=prototypeDescriptor(inspectedPrototype?.click),extended=target.supports.prototypeActions===true;
  const snapshot=structuredClone(state.snapshot);
  state.commandBusy=true;
  prototypeStatus(writing?'等待 Figma 写入…':'正在读取原型交互…');
  renderSelection();
  try{
    const request={type:writing?'set-prototype-link':'get-prototype-links',nodeId:target.nodeId,pageId:target.pageId};
    if(writing){
      if(desired.destinationId)request.destinationId=desired.destinationId;
      if(extended){request.action=desired.action;request.expectedClickAction=previous;}
      else request.expectedClickDestinationId=previous?.destinationId||null;
    }
    const result=await executeSelectionCommand(snapshot,request),receipt=result.data?.content;
    if(receipt?.source?.id!==target.nodeId||receipt.pageId!==target.pageId)
      throw Error('Figma 返回的原型回执与选区不一致。');
    if(writing){
      if(receipt.destination?.id!==desired.destinationId||receipt.trigger!=='ON_CLICK'||
         (extended?receipt.action:receipt.navigation)!==desired.action)
        throw Error('Figma 尚未确认写入此点击动作。');
      inspectedPrototype.click={kind:'simple',...desired};
      await refreshCommandSnapshot(snapshot);
      prototypeStatus('Figma 已确认'+(receipt.changed?'写入':'当前')+prototypeLabels[desired.action]+'。');
    }else{
      if(!['none','simple','complex'].includes(receipt.click?.kind)||!Array.isArray(receipt.frames)||
        receipt.click.kind==='simple'&&!prototypeDescriptor(receipt.click))
        throw Error('Figma 未返回可识别的原型交互。');
      if(!sameSnapshot())return;
      const frames=receipt.frames.filter(frame=>frame?.type==='FRAME'&&typeof frame.id==='string'&&typeof frame.name==='string');
      inspectedPrototype={click:receipt.click,frames,framesTruncated:receipt.framesTruncated};
      $('prototype-destination').replaceChildren(new Option('请选择目标画板',''),
        ...frames.map(frame=>new Option(frame.name+' · '+frame.id,frame.id)));
      prototypeStatus('');
    }
    showPrototypeDescription();
  }catch(error){prototypeStatus(error.message,true);}
  finally{state.commandBusy=false;renderSelection();}
}
$('prototype-actions').ontoggle=event=>{if(event.currentTarget.open&&!inspectedPrototype)void updatePrototype();};
$('prototype-action').onchange=renderPrototypeControls;
$('prototype-destination').onchange=renderPrototypeControls;
$('prototype-refresh').onclick=()=>updatePrototype();
$('prototype-apply').onclick=()=>{
  const target=editableSelectionTool('prototype');
  const desired=proposedPrototype(target);
  if(desired)return updatePrototype(desired);
};
function renderAnnotationControls(){
  const eligible=Boolean(editableSelectionTool('annotations'));
  $('annotation-actions').hidden=!eligible;
  $('annotation-refresh').disabled=!eligible||state.commandBusy;
  const input=$('annotation-label');
  input.disabled=!eligible||state.commandBusy;
  const label=String(input.value||'').trim();
  $('annotation-append').disabled=input.disabled||!inspectedAnnotations||!label||label.length>500;
}
function annotationStatus(message,error=false){
  const status=$('annotation-feedback');
  status.textContent=message;
  status.dataset.error=String(error);
}
function displayAnnotations(receipt){
  const items=receipt.annotations.map(note=>{
    const item=document.createElement('li');
    item.textContent=note?.label||note?.labelMarkdown||(note?.propertyCount?'已固定 '+note.propertyCount+' 个属性':'空白标注');
    return item;
  });
  $('annotation-list').replaceChildren(...items);
  $('annotation-count').textContent=receipt.total===0?'当前图层暂无标注。':
    '已有 '+receipt.total+' 条标注'+(receipt.truncated?'，显示前 '+items.length+' 条。':'。');
}
async function updateAnnotations(label){
  const target=editableSelectionTool('annotations'),writing=label!==undefined;
  if(!target||state.commandBusy||writing&&(!inspectedAnnotations||!label||label.length>500))return;
  const snapshot=structuredClone(state.snapshot);
  state.commandBusy=true;
  annotationStatus(writing?'等待 Figma 写入…':'正在读取 Figma 标注…');
  renderSelection();
  try{
    const request={type:writing?'append-annotation':'get-annotations',nodeId:target.nodeId,pageId:target.pageId,
      ...(writing&&{label})};
    const result=await executeSelectionCommand(snapshot,request),receipt=result.data?.content;
    if(receipt?.source?.id!==target.nodeId||receipt.pageId!==target.pageId||
       !Array.isArray(receipt.annotations)||!Number.isInteger(receipt.total)||receipt.total<receipt.annotations.length)
      throw Error('Figma 未返回当前图层的标注。');
    if(writing){
      if(receipt.annotation?.label!==label||typeof receipt.changed!=='boolean')throw Error('Figma 尚未确认添加此标注。');
      await refreshCommandSnapshot(snapshot);
      $('annotation-label').value='';
      annotationStatus(receipt.changed?'Figma 已确认添加标注。':'当前图层已有这条标注。');
    }else{
      if(!sameSnapshot())return;
      annotationStatus('');
    }
    inspectedAnnotations=receipt;
    displayAnnotations(receipt);
  }catch(error){annotationStatus(error.message,true);}
  finally{state.commandBusy=false;renderSelection();}
}
$('annotation-actions').ontoggle=event=>{if(event.currentTarget.open&&!inspectedAnnotations)void updateAnnotations();};
$('annotation-label').oninput=renderAnnotationControls;
$('annotation-refresh').onclick=()=>updateAnnotations();
$('annotation-append').onclick=()=>updateAnnotations($('annotation-label').value.trim());
function patches(snapshot,patches,onlyText=false){const nodes=onlyText?snapshot.nodes.filter(node=>node.type==='TEXT'):snapshot.nodes;if(!nodes.length)throw Error('当前选区没有可修改的文字节点');return{type:'patch-nodes',executionMode:'atomic',targets:nodes.map(node=>({nodeId:node.id,expectedType:node.type,patches}))};}
$('apply-text').onclick=()=>void command(snapshot=>patches(snapshot,[{kind:'replace-text',value:$('text-value').value}],true));$('apply-fill').onclick=()=>void command(snapshot=>{const hex=$('fill-value').value;return patches(snapshot,[{kind:'set-fill-color',color:{r:parseInt(hex.slice(1,3),16)/255,g:parseInt(hex.slice(3,5),16)/255,b:parseInt(hex.slice(5,7),16)/255,a:1}}]);});$('apply-size').onclick=()=>void command(snapshot=>{const width=Number($('width-value').value),height=Number($('height-value').value);if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0)throw Error('宽高必须大于0');return patches(snapshot,[{kind:'resize',width:{mode:'absolute',value:width},height:{mode:'absolute',value:height}}]);});
for(const[id,format]of[['export-json','JSON_REST_V1'],['export-svg','SVG']])$(id).onclick=()=>void command(snapshot=>{if(snapshot.targetNodeIds.length!==1)throw Error('导出时请选择一个图层或画板。');return{type:'export-node',nodeId:snapshot.targetNodeIds[0],format};});
$('generate-krn').onclick=async()=>{if(await openEdit())void generateKrn();};
async function generateKrn(){
  if(state.commandBusy)return;
  try{if(!sameSnapshot()||state.snapshot.targetNodeIds.length!==1)throw Error('请选择当前 Bridge 会话中的一个图层或画板。');const snapshot=structuredClone(state.snapshot);state.commandBusy=true;renderSelection();$('command-result').textContent='等待插件返回真实 Schema，然后调用恢复的原 KRN 生成器…';const result=await api('/__local/figma/generate?'+query(),{method:'POST',body:JSON.stringify({...snapshot,nodeId:snapshot.targetNodeIds[0]})});if(!Array.isArray(result.files)||!result.files.length)throw Error('原生成器没有返回文件。');state.exportData={encoding:'json',mimeType:'application/json',content:result,nodeId:'krn-project'};$('download-result').hidden=false;$('command-result').textContent=JSON.stringify(result,null,2);notice('原 KRN 文件已保存：'+(result.directory||result.files.map(file=>file.path).join(', ')));}
  catch(error){$('command-result').textContent=error.message;notice(error.message,true);}finally{state.commandBusy=false;renderSelection();}
}
$('download-result').onclick=()=>{try{const data=state.exportData;if(!data)throw Error('没有真实导出结果');let content,type=data.mimeType||'application/json';if(data.encoding==='base64')content=Uint8Array.from(atob(data.content),char=>char.charCodeAt(0));else content=typeof data.content==='string'?data.content:JSON.stringify(data.content??data,null,2);const url=URL.createObjectURL(new Blob([content],{type})),link=document.createElement('a');link.href=url;link.download='figma-'+(data.nodeId||'selection').replace(/[^\w-]/g,'_')+(data.format==='SVG'?'.svg':data.format==='PNG'?'.png':'.json');link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(error){notice(error.message,true);}};
function projectControls(enabled){for(const id of ['file-url','open-file','open-external','connect-bridge','plugin-folder','refresh-selection','create-pair','reveal-plugin'])$(id).disabled=!enabled;}
function requireProject(unavailable=false){state.phase='project-required';state.ready=false;$('workspace-title').textContent=unavailable?'请重新选择项目':'先选择 Astrix 项目';$('host-description').textContent=unavailable?'当前项目不存在或目录不可用，请回到工作台选择可用项目。':'Figma 文件与 Plugin Bridge 会绑定到当前项目。';$('workspace-help').textContent='创建或打开一个项目后，再切换到 Design 连接真实 Figma。';$('host-status').textContent='请先选择项目';$('bridge-status').textContent='选择项目后连接 Bridge';$('ai-status').textContent='选择项目后读取 AI 权限';$('selection-title').textContent='尚未选择项目';$('selection-summary').textContent='请先创建或打开 Astrix 项目。';$('choose-project').hidden=false;$('placeholder-open').hidden=true;projectControls(false);publishContext();emit('ready');}
async function initialize(){
  const startedAt=serviceEpoch;
  state.phase='loading';
  projectControls(false);
  let workspace;
  try{
    workspace=await api('/__local/figma/workspace?'+query(),{signal:AbortSignal.timeout(5000)});
    if(disposed)return;
    if(serviceAvailable&&startedAt!==serviceEpoch)return initialize();
    if(workspace.projectId!==null&&workspace.projectId!==undefined){
      projectId=String(workspace.projectId);
      const url=new URL(location.href);
      url.searchParams.set('projectId',projectId);
      history.replaceState(null,'',url);
    }
    savedURL=workspace.url||'';
    setTargetURL(savedURL||'https://www.figma.com/files');
  }catch(error){
    if(disposed)return;
    if(serviceAvailable&&startedAt!==serviceEpoch)return initialize();
    if(error.status===409||error.status===404){requireProject(error.status===404);return;}
    state.phase='error';
    notice(error.message,true);
    $('host-status').textContent='工作区初始化失败';
    $('bridge-status').textContent='写入插件状态不可用';
    $('ai-status').textContent='聊天写入状态不可用';
    $('selection-title').textContent='工作区尚未就绪';
    $('selection-summary').textContent='请检查本地服务后刷新重试。';
    emit('ready');
    return;
  }

  // The saved file binding is enough to display the canvas. Plugin material
  // and write settings load independently and never gate the Figma view.
  state.ready=true;
  $('bridge-base').value=location.origin;
  projectControls(true);
  renderServiceControls();
  renderAuthorshipControls();
  renderHeatmapControls();
  renderWebCaptureControls();
  emit('ready');
  if(directNative){
    directNative.onStatus?.(status=>{if(!hostPending||directInFlightVersion===directVersion)updateHostStatus(status);});
    void directNative.available().then(available=>{
      if(!disposed)renderNative(available===true);
    }).catch(()=>{if(!disposed)renderNative(false);});
  }else if(parent===window)renderNative(false);
  void poll();

  await Promise.all([
    api('/__local/figma/metadata?'+query(),{signal:AbortSignal.timeout(5000)}).then(metadata=>{
      if(disposed)return;
      $('plugin-directory').value=metadata.pluginDirectory||'';
      $('bridge-base').value=metadata.baseURL||location.origin;
    }).catch(()=>{
      // Creating a pairing code can also prepare the plugin on demand.
      if(!disposed)$('plugin-directory').placeholder='生成配对码后显示';
    }),
    checkChatWriteSettings(),
  ]);
  if(!disposed)state.phase='ready';
}

new ResizeObserver(()=>{if(directNative)void updateDirectHost();else emit('host-request',{action:'layout'});}).observe($('figma-native-host'));
new ResizeObserver(()=>fitHeatmap(heatmapPanel)).observe($('figma-heatmap-viewport'));
addEventListener('visibilitychange',()=>{
  renderExportControls();
  renderMotionControls();
  renderAuthorshipControls();
  renderHeatmapControls();
  renderWebCaptureControls();
  if(document.hidden){if(directNative)void directNative.hide();else emit('host-request',{action:'hide'});}
  else if(!document.querySelector('dialog[open]'))void hostRequest('show');
});
addEventListener('pagehide',()=>{
  disposed=true;
  clearNativeLocate();
  cancelBridgePoll();
  cancelChatWriteCheck();
  selectionExport?.controller.abort();
  motionPanel?.controller.abort();
  authorshipPanel?.controller?.abort();
  clearHeatmap(heatmapPanel);
  void clearCanvasHeatmap();
  canvasHeatmapSubscription?.unsubscribe?.();
  cancelWebCaptureRead(webCapturePanel);
  clearNativeLink();
  if(directNative)void directNative.hide();else emit('host-request',{action:'hide'});
  emit('context',{fileKey:'',sessionId:'',targetNodeIds:[]});
});
setInterval(()=>{
  if(document.hidden||!state.ready)return;
  const now=Date.now();
  const waitingForPlugin=$('pair-dialog').open||Boolean(state.sessionId);
  if(!state.online&&!waitingForPlugin&&now<nextBridgePoll)return;
  nextBridgePoll=now+2500;
  void poll();
},500);
setInterval(()=>{if(!document.hidden)void pollOAuth();},5000);
addEventListener('focus',()=>void pollOAuth());void pollOAuth();void initialize();
if(parent===window&&typeof window.m0LocalDesktop?.getServiceStatus==='function'){
  const desktop=window.m0LocalDesktop;
  let received=false;
  const unsubscribe=desktop.onServiceStatus?.(status=>{received=true;applyDesktopServiceStatus(status);});
  void desktop.getServiceStatus().then(status=>{if(!received)applyDesktopServiceStatus(status);}).catch(()=>{});
  if(typeof unsubscribe==='function')addEventListener('pagehide',unsubscribe,{once:true});
}
window.m0FigmaWorkspace=Object.freeze({getStatus:()=>({projectId,fileKey:state.fileKey,url:state.url,sessionId:state.sessionId,online:state.online,native:state.native,selection:structuredClone(state.selection),host:structuredClone(state.host),aiWrite:state.aiWrite,commandBusy:state.commandBusy,phase:state.phase,oauth:{configured:oauthSession.configured,authenticated:oauthSession.authenticated,user:oauthSession.user?{handle:oauthSession.user.name}:null}}),getContext:context});
