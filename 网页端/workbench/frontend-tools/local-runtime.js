/* Local integration for the recovered M0 browser UI. This is new source. */
(() => {
  'use strict';
  // Preserve Vue's static image nodes; use readable text in wordmark slots and
  // the existing square Astrix icon for avatars. No user content is rewritten.
  function installBranding() {
    const marked=new WeakSet();
    const refresh=()=>{
      for(const image of document.querySelectorAll('img[src="/branding/astrix-logo-v1.png"]')){
        if(marked.has(image))continue;marked.add(image);
        const label=document.createElement('span');label.textContent='Astrix';label.className=image.className;
        label.dataset.astrixWordmark='';label.setAttribute('aria-label','Astrix');
        Object.assign(label.style,{display:'inline-flex',alignItems:'center',fontFamily:'Inter,-apple-system,BlinkMacSystemFont,sans-serif',fontSize:'16px',fontWeight:'700',lineHeight:'1',letterSpacing:'-.3px'});
        image.alt='Astrix';image.style.display='none';image.after(label);
      }
    };
    refresh();new MutationObserver(refresh).observe(document.body,{childList:true,subtree:true});
  }
  addEventListener('DOMContentLoaded',installBranding,{once:true});
  const nativeFetch = window.fetch.bind(window);
  const NativeXHR = window.XMLHttpRequest;
  const NativeWebSocket = window.WebSocket;
  const originalOpen = window.open.bind(window);
  const localOrigin = location.origin;
  const assetPrefix = '/vendor/s2-12205.kwimgs.com/kos/proj-gis/Z2lz/kos/nlav12205/workbench/';
  const report = (message, stack = '', url = '') => {
    // Only code errors, never user identity, requests, storage, or page contents.
    nativeFetch('/__local/client-error', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: String(message).slice(0, 2000), stack: String(stack).slice(0, 8000), url: String(url).split('?')[0] }),
    }).catch(() => {});
  };
  addEventListener('error', event => report(event.message || 'Resource error', event.error?.stack, event.filename));
  addEventListener('unhandledrejection', event => report(event.reason?.message || event.reason, event.reason?.stack));

  function remap(input) {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    // The original React Agent keeps its own protocol at /api/agent/*.
    if(url.pathname==='/api/agent/chat')url.pathname='/__local/chat';
    if(url.pathname==='/api/agent/stop')url.pathname='/__local/agent/stop';
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return url.href;
    if (url.origin === localOrigin) return url.href;
    // No original server is contacted. All old local ports and remote service
    // paths are served by this project's backend and its explicit integrations.
    url.host = location.host;
    url.protocol = url.protocol.startsWith('ws') ? (location.protocol === 'https:' ? 'wss:' : 'ws:') : location.protocol;
    return url.href;
  }
  window.__astrixLocalChatRoute=input=>{
    const target=new URL(remap(input));
    return target.origin===localOrigin&&['/__local/chat','/__local/workflow/run'].includes(target.pathname)?target.pathname:'';
  };

  let figmaContextFrame=null,figmaContextValue=null,figmaChatStatus=null;
  function visibleFigmaFrame() {
    return [...document.querySelectorAll('[data-m0-figma-workspace-frame]')].find(frame=>{
      const {width,height}=frame.getBoundingClientRect();
      return width>20&&height>20&&getComputedStyle(frame).visibility==='visible';
    });
  }
  function validNativeFigmaContext(value) {
    if(value?.source!=='native-link'||!Array.isArray(value.targetNodeIds)||!Array.isArray(value.nodes))return false;
    const page=value.targetKind==='page',nodeId=page?value.pageId:value.targetNodeIds[0];
    const pagePattern=/^\d+:\d+$/,scenePattern=/^(?:\d+:\d+|I\d+:\d+(?:;I?\d+:\d+)+)$/;
    const validId=(id,pattern)=>typeof id==='string'&&id.length<=160&&pattern.test(id);
    if(!validId(nodeId,page?pagePattern:scenePattern)||value.pageId!==undefined&&!validId(value.pageId,pagePattern))return false;
    if(page?(value.targetNodeIds.length!==0||value.nodes.length!==0):
      (value.targetKind!=='selection'||value.targetNodeIds.length!==1||value.nodes.length!==1||value.nodes[0]?.id!==nodeId))return false;
    try{
      const url=new URL(value.url);
      const [,kind,mainKey,section,branchKey]=url.pathname.split('/');
      const fileKey=section==='branch'?branchKey:mainKey;
      const validKey=/^[A-Za-z0-9_-]{1,128}$/;
      const query=url.searchParams,nodes=query.getAll('node-id'),pages=query.getAll('page-id');
      if(url.hash||nodes.length>1||pages.length>1||query.has('node_id')||query.has('page_id'))return false;
      const linkedNode=nodes[0]?.replaceAll('-',':'),linkedPage=pages[0]?.replaceAll('-',':');
      if(nodes.length&&!validId(linkedNode,scenePattern)||pages.length&&(!validId(linkedPage,pagePattern)||value.pageId!==linkedPage))return false;
      return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&['www.figma.com','figma.com'].includes(url.hostname)&&
        ['design','file'].includes(kind)&&validKey.test(mainKey||'')&&validKey.test(fileKey||'')&&
        value.fileKey===fileKey&&(linkedNode||(page?linkedPage:null))===nodeId;
    }catch{return false;}
  }
  function currentFigmaContext(frame=visibleFigmaFrame()) {
    const value=figmaContextValue,id=new URLSearchParams(location.search).get('id');
    if(!value||!frame||frame!==figmaContextFrame||!id||String(value.projectId)!==id||!value.fileKey||!Array.isArray(value.targetNodeIds))return null;
    return value.sessionId||validNativeFigmaContext(value)?value:null;
  }
  function currentFigmaChatTarget(frame=visibleFigmaFrame()){
    if(location.pathname!=='/aicode-v2')return undefined;
    if(!frame)return undefined;
    const context=currentFigmaContext(frame);
    if(!context)return null;
    const emptyPage=context.pageId&&context.nodes.length===0&&(context.targetKind==='page'||Number.isSafeInteger(context.selectionRevision));
    return context.targetNodeIds.length||emptyPage?context:null;
  }
  addEventListener('m0-local-figma-written',event=>{
    if(document.hidden)return;
    const frame=visibleFigmaFrame(),context=currentFigmaChatTarget(frame),receipt=event.detail;
    const targetId=context?.targetKind==='page'?context.pageId:context?.targetNodeIds?.[0];
    if(context?.source!=='native-link'||receipt?.projectId==null||String(receipt.projectId)!==String(context.projectId)||
      receipt.fileKey!==context.fileKey||receipt.nodeId!==targetId)return;
    frame.contentWindow?.postMessage({source:'m0-local-figma-parent',type:'figma-written',
      payload:{projectId:receipt.projectId,fileKey:receipt.fileKey,nodeId:receipt.nodeId}},localOrigin);
  });
  Object.defineProperty(window,'__astrixFigmaChatFileKey',{value:()=>{
    const context=currentFigmaChatTarget();
    return context?context.fileKey:context;
  }});
  function figmaWriteMode(){
    const mode=localStorage.getItem('m0-figma-permission-mode');
    return ['deny','ask_each_time','allow_all'].includes(mode)?mode:'allow_all';
  }
  Object.defineProperty(window,'__astrixFigmaChatContext',{value:()=>{
    const context=currentFigmaChatTarget();
    if(!context)return context;
    const {projectId,fileKey,sessionId,pageId,selectionRevision,targetNodeIds}=context;
    const targetKind=targetNodeIds.length?'selection':'page';
    const writeMode=figmaWriteMode();
    const references=context.nodes.filter(node=>targetNodeIds.includes(node.id))
      .map(node=>({id:node.id,name:String(node.name||node.id).slice(0,160)}));
    if(context.source==='native-link'){
      return {source:'native-link',projectId,fileKey,url:context.url,targetKind,targetNodeIds:[...targetNodeIds],writeMode,references,
        ...(typeof pageId==='string'&&{pageId}),
        ...(context.readOnly===true&&{readOnly:true})};
    }
    return {projectId,fileKey,sessionId,pageId,selectionRevision,targetKind,targetNodeIds:[...targetNodeIds],writeMode,references};
  }});
  Object.defineProperty(window,'__astrixFigmaChatView',{value:()=>{
    if(location.pathname!=='/aicode-v2')return null;
    const frame=visibleFigmaFrame();
    if(!frame)return null;
    const status=frame===figmaContextFrame?figmaChatStatus:null;
    const context=currentFigmaChatTarget(frame);
    const nodes=context?.nodes||[];
    const selected=nodes.slice(0,3).map(node=>({id:node.id,name:String(node.name||node.id).slice(0,160)}));
    if(!status?.fileOpen)return {hint:'打开 Figma 设计稿后即可添加选区',selected};
    const display={selected,canAttachImage:true};
    const canWrite=status.writeState==='allowed'&&figmaWriteMode()!=='deny';
    if(context?.source==='native-link'){
      const writable=canWrite&&context.readOnly!==true;
      const page=context.targetKind==='page';
      return {...display,hint:context.readOnly?'Figma 图层引用 · 只读':page?'当前 Figma 页面':'Figma 链接 · 单个图层',source:context.source,targetKind:context.targetKind,
        canWrite:writable,writeState:context.readOnly?'unavailable':status.writeState,
        placeholder:page?(writable?'描述你想在当前 Figma 页面添加的内容…':'询问当前 Figma 页面…'):
          (writable?'描述你想怎么修改引用的图层…':'询问引用的图层…')};
    }
    if(status.checkingNative)return {...display,hint:'画布已打开 · 正在连接聊天',checkingNative:true};
    if(status.chooseBridge)return {...display,hint:'请在画布下方选择当前 Figma 会话'};
    if(status.nativeError)return {...display,hint:'聊天连接暂不可用 · 可在画布下方刷新选区'};
    if(!status.online)return {...display,hint:'连接写入插件以同步选区',action:'connect'};
    if(!context?.targetNodeIds.length){
      if(!context?.pageId)return {...display,hint:'正在同步当前 Figma 页面'};
      return {...display,hint:'当前 Figma 页面',targetKind:'page',canWrite,writeState:status.writeState,
        placeholder:canWrite?'描述你想在当前页面生成的设计…':'询问当前 Figma 页面…'};
    }
    return {
      ...display,hint:'Figma 选区',more:Math.max(0,nodes.length-selected.length),canWrite,
      writeState:status.writeState,
      placeholder:canWrite?'描述你想怎么修改所选图层…':'询问所选图层…',
    };
  }});
  Object.defineProperty(window,'__astrixFigmaReferences',{value:target=>(target?.references||[]).map(node=>({
    contextType:'design_figma',label:node.name,value:node.id,icon:'/branding/astrix-dock.png',
    data:{astrixReference:true,fileKey:target.fileKey,nodeId:node.id,name:node.name,...(target.source==='native-link'?{source:target.source}:{})}
  }))});
  Object.defineProperty(window,'__astrixFigmaResultReferences',{value:events=>{
    const projectId=new URLSearchParams(location.search).get('id');
    const references=new Map();
    if(!projectId||!Array.isArray(events))return [];
    for(const event of events){
      if(event?.name!=='local-figma-result')continue;
      const result=event.value;
      if(!result||String(result.projectId)!==projectId||typeof result.fileKey!=='string'||
         !/^[-A-Za-z0-9_]{1,128}$/.test(result.fileKey)||
         !['native-link','bridge'].includes(result.source)||!Array.isArray(result.nodes))continue;
      for(const node of result.nodes.slice(0,80)){
        if(typeof node?.id!=='string'||node.id.length>200||!/^(?:[-A-Za-z0-9_:]+|I\d+:\d+(?:;I?\d+:\d+)+)$/.test(node.id))continue;
        const key=result.fileKey+':'+node.id;
        if(!references.has(key)&&references.size>=80)continue;
        references.set(key,{projectId,fileKey:result.fileKey,nodeId:node.id,
          name:(typeof node.name==='string'&&node.name.trim().slice(0,160))||node.id,source:result.source});
      }
    }
    return [...references.values()];
  }});
  Object.defineProperty(window,'__astrixFocusFigmaReference',{value:reference=>{
    const projectId=new URLSearchParams(location.search).get('id');
    if(reference?.projectId!==undefined&&String(reference.projectId)!==projectId)return;
    const frame=visibleFigmaFrame();
    if(frame)frame.contentWindow?.postMessage({source:'m0-local-figma-parent',type:'focus-reference',payload:reference},localOrigin);
  }});
  Object.defineProperty(window,'__astrixOpenFigmaPairing',{value:()=>{
    const frame=visibleFigmaFrame();
    if(frame&&frame===figmaContextFrame)frame.contentWindow?.postMessage({source:'m0-local-figma-parent',type:'open-bridge-pair'},localOrigin);
  }});
  function localChatImage(value,projectId) {
    if(typeof value!=='string'||!projectId)return null;
    try{
      const url=new URL(value,localOrigin);
      const id=/^\/__local\/chat-images\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname)?.[1];
      if(!id||url.origin!==localOrigin||url.username||url.password||url.hash||
         [...url.searchParams].length!==1||url.searchParams.get('projectId')!==String(projectId))return null;
      return {id,url:url.pathname+url.search};
    }catch{return null;}
  }
  const preparedChatPng=new Set();
  const chatImageBytes=3*1024*1024;
  async function prepareWebpForBridge(image,file,width,height){
    if(preparedChatPng.has(image.url)||typeof createImageBitmap!=='function'||!file.size||file.size>chatImageBytes||
       !Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width*height>40_000_000)return;
    const bitmap=await createImageBitmap(file);
    const canvas=document.createElement('canvas');
    try{
      const context=canvas.getContext('2d');
      if(!context)return;
      let scale=Math.min(1,4096/Math.max(bitmap.width,bitmap.height));
      for(let attempt=0;attempt<7;attempt++){
        canvas.width=Math.max(1,Math.round(bitmap.width*scale));
        canvas.height=Math.max(1,Math.round(bitmap.height*scale));
        context.drawImage(bitmap,0,0,canvas.width,canvas.height);
        const encoded=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
        if(!encoded||encoded.type!=='image/png'||!encoded.size)return;
        if(encoded.size<=chatImageBytes){
          const url=new URL(image.url,localOrigin);
          const response=await nativeFetch(url.pathname+'/bridge-png'+url.search,{
            method:'PUT',credentials:'same-origin',headers:{'content-type':'image/png'},body:encoded,
          });
          const stored=response.ok&&await response.json();
          if(stored?.id===image.id&&stored.contentType==='image/png'){
            if(preparedChatPng.size>=128)preparedChatPng.delete(preparedChatPng.values().next().value);
            preparedChatPng.add(image.url);
          }
          return;
        }
        scale*=Math.max(0.5,Math.min(0.8,0.9*Math.sqrt(chatImageBytes/encoded.size)));
      }
    }finally{
      bitmap.close();
      canvas.width=canvas.height=0;
    }
  }
  async function prepareSavedWebp(image){
    if(preparedChatPng.has(image.url))return;
    const response=await nativeFetch(image.url,{credentials:'same-origin'});
    if(!response.ok||response.headers.get('content-type')!=='image/webp'||
       Number(response.headers.get('content-length'))>chatImageBytes)return;
    const width=Number(response.headers.get('x-astrix-image-width'));
    const height=Number(response.headers.get('x-astrix-image-height'));
    await prepareWebpForBridge(image,await response.blob(),width,height);
  }
  Object.defineProperty(window,'__astrixUploadChatImage',{value:async(fileName,file,contentType)=>{
    const projectId=new URLSearchParams(location.search).get('id');
    if(!projectId||!window.__astrixFigmaChatView()?.canAttachImage)throw new Error('请先打开要添加图片的 Figma 稿件。');
    if(!(file instanceof Blob)||!['image/png','image/jpeg','image/svg+xml','image/webp'].includes(contentType))
      throw new Error('请选择 JPG、PNG、SVG 或静态 WebP 图片。');
    if(!file.size||file.size>chatImageBytes)throw new Error('单张图片须大于 0 且不超过 3 MB。');
    const response=await nativeFetch('/__local/chat-images?'+new URLSearchParams({projectId}),{
      method:'POST',credentials:'same-origin',headers:{'content-type':contentType,
        'x-astrix-file-name':encodeURIComponent(String(fileName||'图片').slice(0,180).toWellFormed())},
      body:file,
    });
    const asset=await response.json().catch(()=>null);
    if(!response.ok)throw new Error(asset?.error?.message||asset?.error||'图片上传失败。');
    const image=localChatImage(asset?.url,projectId);
    if(!image||image.id!==asset.id||asset.contentType!==contentType)throw new Error('图片上传未返回有效的本地附件。');
    if(contentType==='image/webp')await prepareWebpForBridge(image,file,asset.width,asset.height).catch(()=>{});
    return image.url;
  }});
  window.fetch = async (input, init) => {
    const target = remap(input);
    const path=new URL(target).pathname,method=String(init?.method||(input instanceof Request?input.method:'GET')).toUpperCase();
    if(method==='POST'&&['/api/agent/chat','/__local/chat','/__local/workflow/run'].includes(path)){
      const captured=window.__astrixFigmaChatContext();
      try {
        const source=init?.body??(input instanceof Request?await input.clone().text():null);
        if(typeof source==='string'){
          const body=JSON.parse(source);
          if(body&&typeof body==='object'&&!Array.isArray(body)){
            // Recovered chat may send only the file and schema list. Attach a
            // live snapshot when needed and always forward the current mode on
            // clarification/continuation, even if the selection is now empty.
            if(captured&&!body.figmaContext?.sessionId&&body.figmaContext?.source!=='native-link')body.figmaContext=captured;
            body.figmaWriteMode=figmaWriteMode();
            if(Array.isArray(body.attachmentContext?.fileList)){
              const projectId=body.projectId??body.figmaContext?.projectId??captured?.projectId??new URLSearchParams(location.search).get('id');
              body.attachmentContext.fileList=body.attachmentContext.fileList.map(attachment=>{
                const image=localChatImage(attachment?.url,projectId);
                return image?{...image,fileName:attachment.fileName,contentType:attachment.contentType}:attachment;
              });
              if(captured?.sessionId&&path!=='/__local/workflow/run'){
                const webp=body.attachmentContext.fileList.filter(attachment=>attachment?.contentType==='image/webp').slice(0,8);
                for(const attachment of webp){
                  const image=localChatImage(attachment.url,projectId);
                  if(image)await prepareSavedWebp(image).catch(()=>{});
                }
              }
            }
            init={...init,body:JSON.stringify(body)};
          }
        }
      }catch{/* Non-JSON requests keep their original body. */}
    }
    if (input instanceof Request) {
      // Original authorization and cookie values cannot cross into local APIs.
      const request = new Request(target, input);
      const headers = new Headers(init?.headers || request.headers);
      headers.delete('authorization'); headers.delete('cookie');
      return nativeFetch(new Request(request, { ...init, headers, credentials: 'same-origin' }));
    }
    const headers = new Headers(init?.headers);
    headers.delete('authorization'); headers.delete('cookie');
    return nativeFetch(target, { ...init, headers, credentials: 'same-origin' });
  };
  window.nativeFetch = window.fetch;
  class LocalXHR extends NativeXHR {
    open(method, url, ...options) { return super.open(method, remap(url), ...options); }
    setRequestHeader(name, value) {
      if (/^(?:authorization|cookie)$/i.test(name)) return;
      return super.setRequestHeader(name, value);
    }
  }
  window.XMLHttpRequest = LocalXHR;
  window.NativeXMLHttpRequest = LocalXHR;
  if (NativeWebSocket) {
    class LocalWebSocket extends NativeWebSocket {
      constructor(url, protocols) { super(remap(url), ...(protocols === undefined ? [] : [protocols])); }
    }
    window.WebSocket = LocalWebSocket;
  }
  // Trackers must not use sendBeacon to escape the network adapter.
  if (navigator.sendBeacon) navigator.sendBeacon = () => true;
  window.open = (url, ...args) => {
    if (url && new URL(url, location.href).origin !== localOrigin) {
      window.alert('此恢复版尚未接入该外部服务。请在“本地设置”中配置可用的模型与本地项目。');
      return null;
    }
    return originalOpen(url, ...args);
  };
  document.addEventListener('click', event => {
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const destination = new URL(anchor.href, location.href);
    if (!['http:', 'https:'].includes(destination.protocol) || destination.origin === localOrigin) return;
    event.preventDefault(); event.stopImmediatePropagation();
    window.alert('此恢复版尚未接入该外部服务。请通过“本地设置”查看已支持的功能。');
  }, true);
  // Rebuild only the necessary public runtime shape. No original account,
  // cached session, SSO value, or injected server JSON is used.
  const user = { name: 'local-user', displayName: '本地用户', avatar: '/branding/astrix-dock.png' };
  localStorage.setItem('USER_INFO_RECORD_CACHE', JSON.stringify(user));
  localStorage.setItem('M0_APP_THEME', 'light');
  if (!['code', 'design'].includes(localStorage.getItem('M0Mode'))) localStorage.setItem('M0Mode', 'code');
  localStorage.setItem('WEBLOGGER_SILENCED', '1');
  window.m0AppTheme = 'light';
  window.__M0_LOCAL_PLUGINS__ = Object.freeze({});
  const modelConfig = { models: [{ model_id: 'wanqing-online-reasoning/local-model', display_name: '本地模型', enable: true, autoCandidate: true, multimodal: false }] };
  const codeModelKey = 'kConf_openApiBaas.data__airstar-689efd34e57bde596a38c5b0.dataDetail_1780978836368';
  const designModelKey = 'kConf_openApiBaas.data__airstar-689efd34e57bde596a38c5b0.dataDetail_1784717314617';
  window[codeModelKey] = structuredClone(modelConfig);
  window[designModelKey] = structuredClone(modelConfig);
  function updatePublicModels(config) {
    if (!Array.isArray(config?.models) || !config.models.length) return;
    const normalized = { ...config, models: config.models.map(model => ({ ...model, display_name: model.display_name || model.name || model.model_id, autoCandidate: true })) };
    window[codeModelKey] = structuredClone(normalized); window[designModelKey] = structuredClone(normalized);
  }
  const modelReady = nativeFetch('/__local/models').then(response => response.ok ? response.json() : null).then(updatePublicModels).catch(() => {});
  addEventListener('astrix-api-config-saved',()=>{
    void nativeFetch('/__local/models').then(response=>response.ok?response.json():null).then(updatePublicModels).catch(()=>{});
  });
  window.__M0_NATIVE_EDITOR_AVAILABLE__ = false;
  const nativeEditorReady = window.m0LocalDesktop?.nativeEditor?.available
    ? window.m0LocalDesktop.nativeEditor.available().then(available => { window.__M0_NATIVE_EDITOR_AVAILABLE__ = available === true; }).catch(() => {})
    : Promise.resolve();
  window.__m0LocalReady = Promise.all([modelReady, nativeEditorReady]);
  window['kConf_openApiBaas.m0-ai.iframe-connection'] = { blankList: [localOrigin] };
  window['kConf_openApiBaas.m0_ai.app_inside_config'] = {};

  async function rpc(method, ...args) {
    const response = await nativeFetch('/__local/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, args }) });
    const body = await response.json();
    if (!response.ok || body?.error) throw new Error(body.error?.message || body.error || `${method}: HTTP ${response.status}`);
    return Object.prototype.hasOwnProperty.call(body, 'result') ? body.result : body;
  }
  const localEvents = new Map();
  const listen = (name, fn) => {
    if (typeof fn !== 'function') return () => {};
    const callbacks = localEvents.get(name) || new Set(); callbacks.add(fn); localEvents.set(name, callbacks);
    return () => callbacks.delete(fn);
  };
  const api = (group, methods) => Object.fromEntries(methods.map(name => [name, (...args) => rpc(group + '.' + name, ...args)]));
  window.cliAPI ||= api('cli', ['getPorts', 'getCwd', 'getVersion', 'getStatus', 'restart']);
  window.opencodeAPI ||= {
    ...api('opencode', ['getStatus', 'clientCall', 'start', 'stop', 'restart', 'syncSkillsByScope']),
    onEvent: fn => listen('opencode', fn), onAllEvent: fn => listen('opencode', fn),
    onStatusChange: fn => listen('opencodeStatus', fn),
  };
  window.configAPI ||= {
    get: async ({ scope = 'global', key }) => ({ value: JSON.parse(localStorage.getItem(`m0-local-config:${scope}:${key}`) || 'null') }),
    set: async ({ scope = 'global', key, value }) => { localStorage.setItem(`m0-local-config:${scope}:${key}`, JSON.stringify(value)); return { value }; },
    merge: async ({ scope = 'global', value }) => { for (const [key, item] of Object.entries(value || {})) localStorage.setItem(`m0-local-config:${scope}:${key}`, JSON.stringify(item)); return { value }; },
  };
  window.workspaceAPI ||= {
    ...api('workspace', ['getCurrentPath', 'getHistory', 'updateAndRestart']),
    selectPath: async (...args) => {
      const result = !args[0] && window.m0LocalDesktop?.chooseWorkspace
        ? await window.m0LocalDesktop.chooseWorkspace()
        : await rpc('workspace.selectPath', ...args);
      window.__M0_LOCAL_NATIVE_EDITOR__?.refresh();
      return result;
    },
  };
  window.appAPI ||= {
    ...api('app', ['getInfo', 'getHomedir', 'getMainWindowBounds']),
    createSubWindow: async (_tag, url) => { location.href = remap(url); return true; },
    closeSubWindow: async () => { location.href = '/home'; return true; },
    relaunch: async () => location.reload(),
  };

  addEventListener('DOMContentLoaded', () => {
    void import('/api-settings.js').then(({installApiSettings})=>installApiSettings({request:nativeFetch})).catch(()=>report('API 设置面板未能加载','','/api-settings.js'));
    void import('/home-connections.js').then(({installHomeFigmaConnection})=>installHomeFigmaConnection()).catch(()=>report('Figma 授权入口未能加载','','/home-connections.js'));
    void import('/home-figma-catalog.js').then(({installHomeFigmaCatalog})=>installHomeFigmaCatalog({request:nativeFetch})).catch(()=>report('Figma 设计稿列表未能加载','','/home-figma-catalog.js'));
    const links = document.createElement('nav');
    links.setAttribute('aria-label', '本地恢复功能');
    links.style.cssText = 'position:fixed;right:18px;bottom:12px;z-index:2147483640;display:flex;gap:12px;font:12px -apple-system,sans-serif;background:rgba(255,255,255,.94);border:1px solid #e3e6ed;border-radius:7px;padding:7px 11px;box-shadow:0 2px 8px #1520480a';
    for (const [title, href] of [['本地设置','/__local/settings'],['项目与会话','/__local/projects'],['Figma 工作区','/figma-workspace.html'],['代码工具','/codegen.html'],['多 Agent','/__local/workflow'],['原版 Skills','/__local/skills']]) {
      const anchor = document.createElement('a'); anchor.href = href; anchor.target = '_blank'; anchor.textContent = title;
      if(title==='Figma 工作区')anchor.dataset.m0FigmaLink='';
      if(title==='版本与协作')anchor.dataset.m0DesignCloudLink='';
      anchor.style.cssText = 'color:#6a6e7b;text-decoration:none'; links.appendChild(anchor);
    }
    document.body.appendChild(links);
    void nativeFetch('/__local/health').then(response=>response.json()).then(health=>{
      if(health.surface!=='web')return;
      const design=document.createElement('a');design.href='/design.html';design.textContent='原设计界面';design.style.cssText='color:#435edf;text-decoration:none;font-weight:600';links.prepend(design);
    }).catch(()=>{});
    refreshCanvasLinks();
    installEditorToolbar();
    void nativeEditorReady.then(installNativeEditorHost);
    installFigmaHost();
    installDesktopServiceStatus();
  });
  function installEditorToolbar() {
    document.addEventListener('click', async event => {
      const button=event.target instanceof Element?event.target.closest('[data-m0-native-editor-action]'):null;
      if(!button)return;
      button.disabled=true;
      try{
        const shell=button.closest('.m0-local-editor-shell');
        shell?.querySelector('[data-m0-editor-action="code"]')?.click();
        const controller=window.__M0_LOCAL_NATIVE_EDITOR__;
        if(!controller)throw new Error('当前原版编辑器未启动。');
        await controller.runAction(button.dataset.m0NativeEditorAction);
      }catch(error){window.alert(error?.message||'原版编辑器操作失败');}
      finally{button.disabled=false;}
    });
    document.addEventListener('click', event => {
      const button = event.target instanceof Element ? event.target.closest('[data-m0-editor-action]') : null;
      if (!button) return;
      const shell = button.closest('.m0-local-editor-shell');
      const content = shell?.querySelector('[data-m0-editor-content]');
      if (!content) return;
      const mode = button.dataset.m0EditorAction;
      shell.dataset.m0EditorMode = mode;
      let preview = content.querySelector('[data-m0-preview-frame]');
      if (mode === 'preview') {
        if (!preview) {
          preview = document.createElement('iframe'); preview.dataset.m0PreviewFrame = '';
          preview.title = '本地 HTML 预览'; preview.setAttribute('sandbox', 'allow-scripts');
          preview.style.cssText = 'width:100%;height:100%;border:0;background:#fff'; content.appendChild(preview);
        }
        preview.src = '/__local/preview?t=' + Date.now();
      }
      for (const child of content.children) child.style.display = mode === 'preview' ? (child === preview ? 'block' : 'none') : (child === preview ? 'none' : 'block');
      for (const item of shell.querySelectorAll('[data-m0-editor-action]')) item.style.background = item === button ? '#eaf2ff' : '#fff';
      window.__M0_LOCAL_NATIVE_EDITOR__?.refresh();
    });
    let lastRoute = location.pathname + location.search;
    new MutationObserver(() => {
      const route = location.pathname + location.search;
      if (route === lastRoute) return;
      lastRoute = route;
      for (const frame of document.querySelectorAll('.m0-local-editor-shell[data-m0-editor-mode="preview"] [data-m0-preview-frame]')) frame.src = '/__local/preview?t=' + Date.now();
      refreshCanvasLinks();
    }).observe(document.body, {childList:true,subtree:true});
  }
  function refreshCanvasLinks() {
    const id=new URLSearchParams(location.search).get('id');
    const url='/local-canvas/index.html'+(id?'?projectId='+encodeURIComponent(id):'');
    for(const frame of document.querySelectorAll('[data-m0-local-canvas-frame]'))if(frame.getAttribute('src')!==url)frame.setAttribute('src',url);
    for(const anchor of document.querySelectorAll('[data-m0-canvas-link]'))anchor.href=url;
    const figma='/figma-workspace.html'+(id?'?projectId='+encodeURIComponent(id):'');
    for(const frame of document.querySelectorAll('[data-m0-figma-workspace-frame]'))if(frame.getAttribute('src')!==figma)frame.setAttribute('src',figma);
    for(const anchor of document.querySelectorAll('[data-m0-figma-link]'))anchor.href=figma;
    const context=figmaContextValue;if(context&&String(context.projectId)!==String(id||''))setFigmaContext(null);
    for(const anchor of document.querySelectorAll('[data-m0-design-cloud-link]'))anchor.href='/__local/design-cloud'+(id?'?projectId='+encodeURIComponent(id):'');
  }
  function setFigmaContext(value,frame=null,status=null){
    figmaContextFrame=frame;figmaContextValue=value;figmaChatStatus=status;
    window.__M0_FIGMA_CONTEXT__=structuredClone(value);
    dispatchEvent(new CustomEvent('m0-local-figma-context',{detail:structuredClone(value)}));
  }
  let latestDesktopServiceState;
  function installDesktopServiceStatus(){
    const desktop=window.m0LocalDesktop;
    if(typeof desktop?.getServiceStatus!=='function'||typeof desktop.onServiceStatus!=='function')return;
    const workspaceFrameSelector='[data-m0-figma-workspace-frame]';
    const completedWorkspaceLoads=new WeakMap(),workspaceRepairs=new WeakMap();
    const workspaceURL=frame=>{
      if(!frame?.isConnected||!frame.matches?.(workspaceFrameSelector)||!frame.src)return '';
      const projectId=new URLSearchParams(location.search).get('id');
      if(!projectId)return '';
      try{
        const url=new URL(frame.src);
        return url.origin===localOrigin&&url.pathname==='/figma-workspace.html'&&url.searchParams.size===1&&
          url.searchParams.get('projectId')===projectId&&!url.hash?url.href:'';
      }catch{return '';}
    };
    function retryWorkspaceStartup(frame,loaded=false){
      const repair=workspaceRepairs.get(frame);
      if(!repair||Date.now()>repair.expires||latestDesktopServiceState!=='ready'||workspaceURL(frame)!==repair.url)return;
      const workspaceDocument=frame.contentDocument;
      if(workspaceDocument){
        if(workspaceDocument.URL!==repair.url||workspaceDocument.readyState!=='complete')return;
        if(frame.contentWindow?.m0FigmaWorkspace){
          if(loaded)workspaceRepairs.delete(frame);
          return;
        }
      }else if(completedWorkspaceLoads.get(frame)!==repair.url)return;
      // A missing module cannot receive the ready notification. Retry only its
      // current iframe once, preserving the composer and the native Figma view.
      workspaceRepairs.delete(frame);
      if(workspaceDocument)frame.contentWindow.location.reload();
      else frame.setAttribute('src',frame.getAttribute('src'));
    }
    function workspaceLoaded(event){
      const frame=event.target,url=workspaceURL(frame);
      if(!url)return;
      completedWorkspaceLoads.set(frame,url);
      retryWorkspaceStartup(frame,true);
    }
    document.addEventListener('load',workspaceLoaded,true);
    const banner=document.createElement('div');
    banner.className='astrix-service-status';
    banner.setAttribute('role','status');
    banner.hidden=true;
    document.body.appendChild(banner);
    let received=false,timer;
    function display(status){
      if(!status||!['starting','ready','recovering','failed'].includes(status.state))return;
      const previous=latestDesktopServiceState;
      const latest=latestDesktopServiceState=status.state;
      clearTimeout(timer);
      banner.dataset.state=latest;
      banner.textContent=latest==='starting'?'':String(status.message||'');
      banner.hidden=!banner.textContent;
      if(latest==='ready'&&!banner.hidden)timer=setTimeout(()=>{banner.hidden=true;},3500);
      if(previous===latest||latest==='starting')return;
      const recoverWorkspace=latest==='ready'&&['recovering','failed'].includes(previous);
      for(const frame of document.querySelectorAll(workspaceFrameSelector)){
        frame.contentWindow?.postMessage({source:'m0-local-figma-parent',type:'service-status',payload:{state:latest}},localOrigin);
        const url=recoverWorkspace&&workspaceURL(frame);
        if(url){
          workspaceRepairs.set(frame,{url,expires:Date.now()+5000});
          retryWorkspaceStartup(frame);
        }
      }
    }
    const unsubscribe=desktop.onServiceStatus(status=>{received=true;display(status);});
    void desktop.getServiceStatus().then(status=>{if(!received)display(status);}).catch(()=>{});
    addEventListener('pagehide',()=>{
      clearTimeout(timer);
      document.removeEventListener('load',workspaceLoaded,true);
      if(typeof unsubscribe==='function')unsubscribe();
    },{once:true});
  }
  function installFigmaHost(){
    const native=window.m0LocalDesktop?.figmaHost,records=new WeakMap();let available=false,shown=false,current=null,pending=false,sequence=0,raf=0,lastKey='',activeRequest=null;
    const visible=element=>{const r=element.getBoundingClientRect();return r.width>20&&r.height>20&&getComputedStyle(element).visibility!=='hidden';};
    const send=(frame,type,payload)=>{try{frame.contentWindow?.postMessage({source:'m0-local-figma-parent',type,payload},localOrigin);}catch{}};
    const frames=()=>[...document.querySelectorAll('[data-m0-figma-workspace-frame]')];
    const schedule=()=>{if(!raf)raf=requestAnimationFrame(update);};
    async function hide(){sequence++;shown=false;lastKey='';if(native)await native.hide().catch(()=>{});}
    function isBlocked(frame,record,bounds){
      if(!frame||!visible(frame)||document.hidden||record?.suspended)return true;
      const modals='dialog[open],.arco-modal-wrapper,.arco-drawer,.ks-dialog,[aria-modal="true"]';
      if([...document.querySelectorAll(modals)].some(visible))return true;
      return [...document.querySelectorAll('[role="dialog"]')].some(dialog=>{
        if(!visible(dialog))return false;
        const rect=dialog.getBoundingClientRect();
        return rect.x<bounds.x+bounds.width&&rect.x+rect.width>bounds.x&&
          rect.y<bounds.y+bounds.height&&rect.y+rect.height>bounds.y;
      });
    }
    async function update(){
      raf=0;const frame=frames().find(frame=>visible(frame)&&records.has(frame)),record=frame&&records.get(frame);
      if(!available||!record?.requested){current=null;if(shown)await hide();return;}
      if(record.failedVersion===record.version)return;
      let host;try{host=frame.contentDocument?.querySelector('[data-m0-figma-host]');}catch{}
      if(!host||!visible(host)){if(shown)await hide();return;}
      const outer=frame.getBoundingClientRect(),inner=host.getBoundingClientRect(),bounds={x:Math.max(0,Math.round(outer.x+frame.clientLeft+inner.x)),y:Math.max(0,Math.round(outer.y+frame.clientTop+inner.y)),width:Math.round(Math.min(inner.width,outer.width)),height:Math.round(Math.min(inner.height,outer.height))};
      if(isBlocked(frame,record,bounds)){current=null;if(shown)await hide();return;}
      const key=JSON.stringify({bounds,url:record.url,projectId:record.projectId});
      if(pending)return;if(shown&&current===frame&&lastKey===key&&!record.workspaceOpenId)return;
      const same=!record.workspaceOpenId&&shown&&current===frame&&record.shownURL===record.url;
      current=frame;lastKey=key;pending=true;shown=true;const token=++sequence,url=record.url,projectId=record.projectId,version=record.version;activeRequest={frame,version};
      try{
        const status=same?await native.updateBounds(bounds):await native.show({url,bounds,projectId,retryFailed:Boolean(record.workspaceOpenId)||record.shownURL===undefined});
        const superseded=version!==record.version;
        if(!superseded&&token===sequence){
          const workspaceOpenId=record.workspaceOpenId;
          record.workspaceOpenId=undefined;
          record.shownURL=url;
          if(status?.fileKey&&!status.loading&&!status.error&&status.url)record.url=record.shownURL=status.url;
          send(frame,'host-status',workspaceOpenId?{...status,workspaceOpenId}:status);
        }
        if(superseded||token!==sequence||isBlocked(frame,record,bounds)||!frame.isConnected){shown=false;await native.hide();}
      }catch(error){
        shown=false;
        if(version===record.version&&token===sequence){
          const workspaceOpenId=record.workspaceOpenId;
          record.workspaceOpenId=undefined;
          record.failedVersion=version;
          send(frame,'host-status',{available:true,error:error.message,projectId,workspaceOpenId});
        }
      }
      finally{pending=false;activeRequest=null;schedule();}
    }
    if(native){void native.available().then(value=>{available=value===true;for(const frame of frames())send(frame,'capabilities',{nativeAvailable:available});schedule();}).catch(()=>{});native.onStatus?.(status=>{for(const frame of frames()){const record=records.get(frame);if(record&&String(status.projectId??'')===String(record.projectId??'')){if(record.workspaceOpenId||pending&&activeRequest?.frame===frame&&activeRequest.version!==record.version)continue;if(!pending&&status.fileKey&&!status.loading&&!status.error&&status.url){record.url=status.url;record.shownURL=status.url;}send(frame,'host-status',status);}}});}
    if(window.m0LocalDesktop?.webCapture)document.addEventListener('click',event=>{
      const button=event.target.closest?.('.figma-web-capture-btn,button[aria-label="网页捕获"]');
      if(!button)return;
      const frame=visibleFigmaFrame();
      if(!frame)return;
      event.preventDefault();
      event.stopImmediatePropagation();
      send(frame,'open-web-capture',{});
    },true);
    addEventListener('message',async event=>{
      if(event.origin!==localOrigin||event.data?.source!=='m0-local-figma')return;
      const frame=frames().find(frame=>frame.contentWindow===event.source);if(!frame)return;
      let frameURL;try{frameURL=new URL(frame.src);}catch{return;}if(frameURL.origin!==localOrigin||frameURL.pathname!=='/figma-workspace.html')return;
      const expected=frameURL.searchParams.get('projectId')||'',payload=event.data.payload||{},type=event.data.type;
      if(expected&&String(payload.projectId??'')!==expected)return;
      const record=records.get(frame)||{projectId:expected||payload.projectId||null,url:'',requested:false,suspended:false,version:0};records.set(frame,record);
      if(type==='ready'){
        send(frame,'capabilities',{nativeAvailable:available});
        if(latestDesktopServiceState&&latestDesktopServiceState!=='starting')send(frame,'service-status',{state:latestDesktopServiceState});
        schedule();return;
      }
      if(type==='context'){
        const routeId=new URLSearchParams(location.search).get('id');
        if(!routeId||String(payload.projectId)!==routeId)return;
        const status={
          fileOpen:payload.chat?.fileOpen===true,online:payload.chat?.online===true,
          chooseBridge:payload.chat?.chooseBridge===true,
          checkingNative:payload.chat?.checkingNative===true,nativeError:payload.chat?.nativeError===true,
          writeState:payload.chat?.writeState,
        };
        if(payload.source==='native-link'){
          const value=validNativeFigmaContext(payload)&&!status.online?{
            source:'native-link',projectId:payload.projectId,fileKey:payload.fileKey,url:payload.url,targetKind:payload.targetKind,
            pageId:payload.pageId,targetNodeIds:payload.targetNodeIds,nodes:payload.nodes,readOnly:payload.readOnly===true,
          }:null;
          setFigmaContext(value,frame,status);return;
        }
        if(!payload.fileKey||!payload.sessionId){setFigmaContext(null,frame,status);return;}
        if(!Array.isArray(payload.targetNodeIds)||payload.targetNodeIds.some(id=>typeof id!=='string'||id.length>200))return;
        const pageId=typeof payload.pageId==='string'&&payload.pageId.length<=200?payload.pageId:undefined;
        setFigmaContext({projectId:payload.projectId,fileKey:payload.fileKey,sessionId:payload.sessionId,pageId,selectionRevision:payload.selectionRevision,selectionVersion:payload.selectionRevision,targetNodeIds:payload.targetNodeIds,nodes:Array.isArray(payload.nodes)?payload.nodes:[]},frame,status);return;
      }
      if(type!=='host-request')return;
      if(payload.action==='show'){record.url=payload.url||record.url;record.projectId=payload.projectId??record.projectId;record.workspaceOpenId=payload.workspaceOpenId;record.version++;record.requested=true;record.suspended=false;schedule();}
      else if(payload.action==='suspend'||payload.action==='hide'){record.suspended=true;await hide();if(payload.requestId)send(frame,'host-action',{requestId:payload.requestId,ok:true});}
      else if(payload.action==='resume'||payload.action==='layout'){if(payload.action==='resume')record.suspended=false;schedule();}
      else if(['login','account-status'].includes(payload.action)){
        const account=window.m0LocalFigma,action=payload.action;
        if(!account)return;
        try{const status=await account[action==='login'?'login':'getStatus']();send(frame,'figma-web-account',{action,status});}
        catch(error){send(frame,'figma-web-account',{action,error:error.message});}
      }
      else if(['openExternal','revealBridgePlugin'].includes(payload.action))try{if(!native)throw Error('当前浏览器请直接打开 Figma，并从插件目录导入 Bridge。');if(payload.action==='openExternal')await native.openExternal(payload.url);else{await hide();await native.revealBridgePlugin({projectId:record.projectId});}}catch(error){send(frame,'host-error',{message:error.message});}
    });
    new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['class','style','open']});
    new ResizeObserver(schedule).observe(document.body);addEventListener('resize',schedule);addEventListener('scroll',schedule,true);addEventListener('visibilitychange',schedule);
    addEventListener('pagehide',()=>{if(native)void native.hide();setFigmaContext(null);});
    setInterval(schedule,500);
  }
  function installNativeEditorHost() {
    const native = window.m0LocalDesktop?.nativeEditor;
    if (!native || !window.__M0_NATIVE_EDITOR_AVAILABLE__) return;
    let frame = 0, currentHost = null, project = '', lastBounds = '', pending = false, shown = false, refreshRequested = false, showPromise=Promise.resolve();
    const observed = new WeakSet(), failed = new WeakSet();
    const resize = new ResizeObserver(() => schedule());
    const visible = element => { const r = element.getBoundingClientRect(); return r.width > 20 && r.height > 20 && getComputedStyle(element).visibility !== 'hidden'; };
    const schedule = (force = false) => { refreshRequested ||= force; if (!frame) frame = requestAnimationFrame(update); };
    async function hide() { if (shown) { shown = false; await native.hide().catch(() => {}); } }
    function updateLabel(status,host=currentHost){
      const label=host?.closest('.m0-local-editor-shell')?.querySelector('[data-m0-native-editor-label]');
      if(!label)return;
      const capabilities=status?.capabilities||{};
      label.textContent='原版 KSCode'+(capabilities.terminal&&capabilities.extensions?' · 本地终端与扩展':capabilities.terminal?' · 本地终端':' · 终端与扩展未启用');
      if(status?.marketplace?.enabled)label.textContent+=' · Open VSX';
    }
    function fallback(host) {
      failed.add(host);
      const label = host.closest('.m0-local-editor-shell')?.querySelector('[data-m0-native-editor-label]');
      if (label) label.textContent = '本地文件编辑器 · 原版 KSCode 启动失败，可刷新重试';
      const iframe = document.createElement('iframe'); iframe.src = '/__local/editor?embedded=1'; iframe.title = '本地文件编辑器';
      iframe.style.cssText = 'width:100%;height:100%;border:0;background:#fff'; host.replaceChildren(iframe);
    }
    async function update() {
      frame = 0;
      const hosts = [...document.querySelectorAll('[data-m0-native-editor-host]')];
      for (const host of hosts) if (!observed.has(host)) { observed.add(host); resize.observe(host); }
      const modal = [...document.querySelectorAll('.arco-modal-wrapper, .arco-drawer, .ks-dialog, [role="dialog"]')].some(visible);
      const host = hosts.filter(element => !failed.has(element) && visible(element)).sort((a,b) => b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight)[0];
      if (!host || modal || document.hidden) { currentHost = null; await hide(); return; }
      const rect = host.getBoundingClientRect();
      const bounds = { x:Math.max(0,Math.round(rect.x)), y:Math.max(0,Math.round(rect.y)), width:Math.max(1,Math.round(rect.width)), height:Math.max(1,Math.round(rect.height)) };
      const nextProject = new URLSearchParams(location.search).get('id') || '';
      const key = JSON.stringify(bounds);
      if (pending) { if (key !== lastBounds) { lastBounds = key; await native.updateBounds(bounds).catch(() => {}); } return; }
      const mustShow = !shown || currentHost !== host || project !== nextProject || refreshRequested;
      currentHost = host;
      if (mustShow) {
        pending = true; shown = true; project = nextProject; lastBounds = key; refreshRequested = false;
        try {
          showPromise=native.show({ bounds, projectId: nextProject });
          const status = await showPromise;
          if (status?.error || status?.available === false) throw new Error(status.error || 'Native editor unavailable');
          updateLabel(status,host);
          // A tab or modal can hide the host while the original editor boots.
          // Always send a second hide after that pending show completes.
          if (!host.isConnected || currentHost !== host) { shown = false; await native.hide().catch(() => {}); }
        } catch (error) { await hide(); fallback(host); report('原版 KSCode 启动失败', '', '/__local/native-editor'); }
        finally { pending = false; schedule(); }
      } else if (key !== lastBounds) { lastBounds = key; await native.updateBounds(bounds).catch(() => {}); }
    }
    new MutationObserver(() => schedule()).observe(document.body, { childList:true, subtree:true, attributes:true, attributeFilter:['style','class'] });
    addEventListener('resize', () => schedule()); addEventListener('scroll', () => schedule(), true);
    addEventListener('focus', () => schedule(true)); addEventListener('visibilitychange', () => schedule());
    addEventListener('pagehide', () => { void native.hide(); });
    window.__M0_LOCAL_NATIVE_EDITOR__ = Object.freeze({
      refresh: () => schedule(true),
      runAction:async method=>{
        if(!['openTerminal','showExtensions','installVSIX'].includes(method)||typeof native[method]!=='function')throw new Error('当前桌面未提供该编辑器功能。');
        schedule(true);await new Promise(resolve=>requestAnimationFrame(resolve));await showPromise;
        if(!shown||!currentHost||!visible(currentHost))throw new Error('请先打开代码编辑器。');
        const result=await native[method]();
        updateLabel(await native.getStatus());return result;
      },
    });
    schedule();
  }
  window.__M0_LOCAL_RUNTIME__ = Object.freeze({ version: 1, offline: true });
})();
