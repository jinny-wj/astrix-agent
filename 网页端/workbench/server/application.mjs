import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import layoutConfig from '../../../packages/astrix-workbench/layout.cjs';
const {getLayout,getStatePaths}=layoutConfig;
import {createM0Api} from './m0-api.mjs';
import {createModelConfig,modelCompletion} from './model.mjs';
import {getCodexCliStatus} from './codex-cli.mjs';
import {createFiles} from './files.mjs';
import {createChatService} from './chat.mjs';
import {createChatImageStore,isChatImageType,maxChatImageBytes} from './chat-images.mjs';
import {handleSkills} from './skills.mjs';
import {createPreview} from './preview.mjs';
import {createCanvasService} from './canvas.mjs';
import {createFigmaBridge} from './figma-bridge.mjs';
import {createFigmaWorkspace} from './figma-workspace.mjs';
import {createFigmaNativeAgent} from './figma-native-agent.mjs';
import {createFigmaAuthorship} from './figma-authorship.mjs';
import {createFigmaAuthorshipHeatmap,createFigmaAuthorshipViewport} from './figma-authorship-heatmap.mjs';
import {createFigmaNativeAuthorshipGeometry} from './figma-native-authorship-geometry.mjs';
import {createFigmaMotion} from './figma-motion.mjs';
import {createFigmaWebCapture} from './figma-web-capture.mjs';
import {fetchCaptureDocument,fetchCaptureImages,fetchCaptureStylesheets} from './public-web-capture.mjs';
import {createFigmaCodexMcp} from './figma-codex-mcp.mjs';
import {createFigmaCatalogOpen,figmaCatalogLaunchURL} from './figma-catalog-open.mjs';
import {createCanvasCollaboration} from './canvas-collaboration.mjs';
import {renderPrototype,PROTOTYPE_CSP} from './design-prototype.mjs';
import {createDesignCloud} from './design-cloud.mjs';
import {workflowPage} from './workflow-page.mjs';
import {settingsPage,editorPage,projectsPage,assetsSidebarPage} from './pages.mjs';

export function createWorkbenchApplication(options={}) {
const layout=options.layout||getLayout();
const root=layout.webRoot,projectVersion=layout.version;
const surface=options.surface||options.profile||process.env.ASTRIX_SURFACE||'web';
if(!['web','desktop'].includes(surface))throw new Error('Unknown workbench surface');
const instanceId=String(options.instanceId||process.env.ASTRIX_INSTANCE_ID||randomUUID());
const port=Number(options.port??process.env.ASTRIX_PORT??process.env.M0_LOCAL_PORT??4317);
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid workbench port');
const state=getStatePaths({surface,profile:options.storageProfile||process.env.ASTRIX_PROFILE||process.env.M0_LOCAL_PROFILE||'electron',packaged:options.packaged===true,userData:options.userData,layout});
const dataDir=path.resolve(options.dataDir||state.dataDir),workspaceRoot=path.resolve(options.workspaceRoot||state.workspaceRoot);
const publicRoot=path.resolve(options.publicRoot||layout.publicRoot);
const identity={app:'astrix-workbench',product:'astrix-workbench',version:projectVersion,instanceId,surface,profile:surface};
fs.mkdirSync(dataDir,{recursive:true,mode:0o700});fs.mkdirSync(workspaceRoot,{recursive:true});
const model=createModelConfig(dataDir);
const chatImages=createChatImageStore(dataDir);
const figmaAuthorship=createFigmaAuthorship(dataDir);
let api,figmaBridge,figmaWorkspace,nativeFigmaAgent;
const workspaceFiles=()=>createFiles(api?.state.workspace||workspaceRoot,{trashDir:path.join(dataDir,'trash')});
const files=Object.fromEntries(['list','read','write','mkdir','rename','remove','restore','importProject','exportProject'].map(method=>[method,(...args)=>workspaceFiles()[method](...args)]));
const chat=createChatService({getModelConfig:model.get,files,getWorkspace:()=>api?.state.workspace||workspaceRoot,dataDir,readChatImage:chatImages.readImage,recordFigmaAuthorship:figmaAuthorship.record,getFigmaIntegration:()=>({
  bridge:figmaBridge,workspaceService:figmaWorkspace,nativeAgent:nativeFigmaAgent,
  readPreview:(req,res,projectId,nodeId,signal)=>nativeFigmaAgent?.inspect(projectId,nodeId,signal,{
    resolveNode:figmaNodeReader(req,res),previewOnly:true,
  }),
})});
api=createM0Api({dataDir,workspaceRoot,port,getModelConfig:model.get,chatHandler:(req,res,url,body,context)=>chat.handle({req,res,url,body,api:context.api})});
const preview=createPreview({getWorkspace:()=>api?.state.workspace||workspaceRoot});
const canvas=createCanvasService({api,getWorkspace:()=>api.state.workspace||workspaceRoot});
figmaBridge=createFigmaBridge({dataDir,port,resolveProject:projectId=>api.findProject(projectId),
  resolveProjectFileKey:async projectId=>(await figmaWorkspace.get(projectId)).fileKey,onManualWrite:figmaAuthorship.record});
figmaWorkspace=createFigmaWorkspace({api,canvas,bridge:figmaBridge,port,dataDir});
const figmaMcp=surface==='desktop'?(options.figmaCodexMcp||createFigmaCodexMcp()):null;
if(figmaMcp)nativeFigmaAgent=createFigmaNativeAgent({workspaceService:figmaWorkspace,mcp:figmaMcp});
const figmaHeatmap=createFigmaAuthorshipHeatmap({authorship:figmaAuthorship,workspaceService:figmaWorkspace,bridge:figmaBridge,
  nativeGeometry:figmaMcp&&createFigmaNativeAuthorshipGeometry({workspaceService:figmaWorkspace,nativeAgent:nativeFigmaAgent,mcp:figmaMcp})});
const figmaViewport=createFigmaAuthorshipViewport({workspaceService:figmaWorkspace,bridge:figmaBridge,readHeatmap:figmaHeatmap});
const figmaMotion=surface==='desktop'&&createFigmaMotion({workspaceService:figmaWorkspace,bridge:figmaBridge,mcp:figmaMcp,dataDir});
const figmaWebCapture=createFigmaWebCapture({workspaceService:figmaWorkspace,bridge:figmaBridge,nativeAgent:nativeFigmaAgent});
let resolveFigmaCatalogFile=options.resolveFigmaCatalogFile;
const figmaCatalogOpen=createFigmaCatalogOpen({api,workspace:figmaWorkspace,resolveFile:(request,response,url)=>{
  if(typeof resolveFigmaCatalogFile!=='function')throw Object.assign(new Error('Figma 文件连接尚未就绪，请刷新后重试'),{status:503});
  return resolveFigmaCatalogFile(request,response,url,{reuseRecent:surface==='desktop'});
}});
const setFigmaCatalogResolver=resolver=>{if(typeof resolver!=='function')throw new TypeError('Figma catalog resolver must be a function');resolveFigmaCatalogFile=resolver;};
let resolveFigmaNode=options.resolveFigmaNode;
const setFigmaNodeResolver=resolver=>{if(typeof resolver!=='function')throw new TypeError('Figma node resolver must be a function');resolveFigmaNode=resolver;};
const figmaNodeReader=(req,res,{fullNode=false}={})=>typeof resolveFigmaNode==='function'?async(binding,nodeId,signal,{allowPage=false}={})=>{
  const expectedAccountId=api.findProject(binding.projectId)?.figmaAccountId;
  const node=await resolveFigmaNode(req,res,binding.fileKey,nodeId,{
    expectedAccountId,...(fullNode&&{fullNode:true}),...(!fullNode&&allowPage&&{allowPage:true}),signal,
  });
  return api.findProject(binding.projectId)?.figmaAccountId===expectedAccountId?node:null;
}:undefined;
let resolveFigmaAsset=options.resolveFigmaAsset;
const setFigmaAssetResolver=resolver=>{if(typeof resolver!=='function')throw new TypeError('Figma asset resolver must be a function');resolveFigmaAsset=resolver;};
const figmaAssetReader=(req,res)=>typeof resolveFigmaAsset==='function'?(binding,nodeId,format,signal)=>resolveFigmaAsset(req,res,binding.fileKey,nodeId,format,{
  expectedAccountId:api.findProject(binding.projectId)?.figmaAccountId,signal,
}):undefined;
const collaboration=createCanvasCollaboration({dataDir,resolveWorkspace:canvas.target,readCanvas:canvas.read,transactCanvas:canvas.transact,subscribeCanvas:canvas.subscribe,staticDir:path.join(publicRoot,'local-canvas')});
const designCloud=createDesignCloud({dataDir,resolveWorkspace:canvas.target,readCanvas:canvas.read,saveCanvas:canvas.save});
const diagnostics={startedAt:new Date().toISOString(),clientErrors:[],unhandled:[],requests:[]};
const events=new Set();
const cliSockets=new Set();
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.wasm':'application/wasm','.ico':'image/x-icon'};
function json(res,data,status=200){res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(data));}
function html(res,text){res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});res.end(text);}
async function readBodyBytes(req,limit,message){
  const tooLarge=()=>Object.assign(new Error(message),{status:413});
  if(Number(req.headers['content-length'])>limit)throw tooLarge();
  const chunks=[];let size=0;
  for await(const chunk of req){
    size+=chunk.length;
    if(size>limit)throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}
async function bodyOf(req){
  const bytes=await readBodyBytes(req,5*1024*1024,'请求过大');
  if(!bytes.length)return {};
  try{return JSON.parse(bytes.toString('utf8'));}catch{throw Object.assign(new Error('请求 JSON 格式无效'),{status:400});}
}
async function handle(req,res) {
  try {
    const host=req.headers.host||'';
    if(!['127.0.0.1','localhost','[::1]'].includes(host.replace(/:\d+$/,'')))return json(res,{error:'Only local hostnames are supported'},403);
    const url=new URL(req.url,`http://127.0.0.1:${port}`);
    // A Figma plugin UI has an opaque Origin. Only the paired bridge routes
    // handle that origin, before the main application rejects cross-site use.
    if(await figmaBridge.handle(req,res,url))return;
    if(await preview(req,res,url))return;
    if(req.headers.origin && req.headers.origin!==`http://${host}`)return json(res,{error:'Cross-origin requests are disabled'},403);
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    // Recovered assets can run scripts, but their original remote service endpoints stay disconnected.
    res.setHeader('Content-Security-Policy',"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://figma.com https://*.figma.com; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:"+port+" ws://localhost:"+port+"; frame-src 'self' blob:; object-src 'none'");
    const imageRoute=/^\/__local\/chat-images(?:\/([a-f0-9-]{36})(\/bridge-png)?)?$/.exec(url.pathname);
    if(imageRoute){
      if(req.headers['sec-fetch-site']==='cross-site')return json(res,{error:'Cross-origin requests are disabled'},403);
      const projectId=url.searchParams.get('projectId');
      if(url.searchParams.getAll('projectId').length!==1||!/^\d+$/.test(projectId)||!api.findProject(projectId))return json(res,{error:'请先打开要上传图片的项目'},404);
      const id=imageRoute[1];
      if(imageRoute[2]){
        if(req.method!=='PUT')return json(res,{error:'Method not allowed'},405);
        if(req.headers['content-type']!=='image/png')return json(res,{error:'Bridge 转换图片需要 PNG 格式'},415);
        const bytes=await readBodyBytes(req,maxChatImageBytes,'转换图片不能超过 3 MB');
        return json(res,await chatImages.storeBridgePng(projectId,id,bytes),201);
      }
      if(id){
        if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
        const image=await chatImages.readImage(projectId,id);
        if(!image)return json(res,{error:'此项目中没有这张图片'},404);
        res.writeHead(200,{'content-type':image.contentType,'content-length':image.size,'cache-control':'private, no-store','cross-origin-resource-policy':'same-origin',
          ...(image.width&&{'x-astrix-image-width':image.width,'x-astrix-image-height':image.height}),
          ...(image.contentType==='image/svg+xml'&&{'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; sandbox"})});
        return res.end(image.bytes);
      }
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      const contentType=req.headers['content-type'];
      if(!isChatImageType(contentType))return json(res,{error:'请选择 PNG、JPG、SVG 或静态 WebP 图片'},415);
      let name;
      try{name=decodeURIComponent(req.headers['x-astrix-file-name']||'');}
      catch{return json(res,{error:'图片文件名无效'},400);}
      const bytes=await readBodyBytes(req,maxChatImageBytes,'图片大小不能超过 3 MB');
      return json(res,await chatImages.storeImage({projectId,name,contentType,bytes}),201);
    }
    const body=['POST','PUT','PATCH','DELETE'].includes(req.method)?await bodyOf(req):{};
    diagnostics.requests.push({method:req.method,path:url.pathname});if(diagnostics.requests.length>200)diagnostics.requests.shift();
    if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
    if(await chat.handleConversationRoute(req,res,url,body,api))return;
    if(url.pathname==='/__local/health')return json(res,{ok:true,m0Local:true,...identity,mode:model.get().mode});
    if(url.pathname==='/__local/diagnostics')return json(res,diagnostics);
    if(url.pathname==='/__local/client-error'){diagnostics.clientErrors.push({message:String(body.message||'').slice(0,1500),stack:String(body.stack||'').slice(0,5000),url:String(body.url||'').slice(0,600)});return json(res,{ok:true});}
    if(url.pathname==='/__local/settings')return html(res,settingsPage());
    if(url.pathname==='/__local/figma/catalog/launch'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      if(url.searchParams.getAll('url').length!==1||[...url.searchParams.keys()].some(key=>key!=='url'))return json(res,{error:'请选择具体的 Figma 设计文件'},400);
      // A synchronous, same-origin popup can pass the browser gesture gate.
      // This is only an official-file redirect: no OAuth read, proxy or mutation.
      const target=figmaCatalogLaunchURL(url.searchParams.get('url'));
      res.writeHead(302,{'Location':target,'Cache-Control':'no-store'});return res.end();
    }
    if(url.pathname==='/__local/figma/catalog/open'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await figmaCatalogOpen.open(req,res,body));
    }
    if(url.pathname==='/__local/figma/workspace'){
      if(!['GET','PUT'].includes(req.method))return json(res,{error:'Method not allowed'},405);
      return json(res,req.method==='GET'?await figmaWorkspace.get(url.searchParams.get('projectId')):await figmaWorkspace.set(url.searchParams.get('projectId'),body));
    }
    if(url.pathname==='/__local/figma/workspace/open-draft'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      if(surface!=='desktop')return json(res,{error:'请在 Astrix 客户端中打开新建的 Figma 设计稿'},403);
      return json(res,figmaWorkspace.openDraft(body));
    }
    if(url.pathname==='/__local/figma/workspace/drafts'){
      if(!['GET','POST'].includes(req.method))return json(res,{error:'Method not allowed'},405);
      if(surface!=='desktop')return json(res,{error:'请在 Astrix 客户端中打开本地 Figma 草稿'},403);
      const fetchSite=req.headers['sec-fetch-site'];
      if(fetchSite&&!['same-origin','none'].includes(fetchSite))return json(res,{error:'Cross-origin requests are disabled'},403);
      if(req.method==='POST')return json(res,figmaWorkspace.resumeNativeDraft(body));
      if(url.searchParams.size===0)return json(res,figmaWorkspace.listNativeDrafts());
      if(url.searchParams.size!==1||!url.searchParams.has('fileKey'))return json(res,{error:'请选择一个有效的 Figma 草稿文件'},400);
      return json(res,await figmaWorkspace.proveNativeDraftBinding(url.searchParams.get('fileKey')));
    }
    if(url.pathname==='/__local/figma/native-agent'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      if(!nativeFigmaAgent)return json(res,{available:false});
      const abort=new AbortController(),onClose=()=>{if(!res.writableEnded)abort.abort();};
      res.once('close',onClose);
      try{
        const context=await nativeFigmaAgent.inspect(url.searchParams.get('projectId'),url.searchParams.get('nodeId'),abort.signal,{
          resolveNode:figmaNodeReader(req,res),
        });
        if(!res.destroyed)return json(res,context?{available:true,context}:{available:false});
      }finally{res.removeListener('close',onClose);}
    }
    if(url.pathname==='/__local/figma/authorship'){
      if(req.headers['sec-fetch-site']==='cross-site')return json(res,{error:'Cross-origin requests are disabled'},403);
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      if(url.searchParams.size!==2||url.searchParams.getAll('projectId').length!==1||url.searchParams.getAll('fileKey').length!==1)
        return json(res,{error:'请指定当前 Astrix 项目和 Figma 文件'},400);
      return json(res,await figmaAuthorship.list(url.searchParams.get('projectId'),url.searchParams.get('fileKey'),figmaWorkspace.get));
    }
    if(['/__local/figma/authorship/heatmap','/__local/figma/authorship/viewport'].includes(url.pathname)){
      const wantViewport=url.pathname.endsWith('/viewport');
      if(req.headers['sec-fetch-site']==='cross-site')return json(res,{error:'Cross-origin requests are disabled'},403);
      if(wantViewport&&surface!=='desktop')return json(res,{error:'请在 Astrix 客户端显示画布热区'},403);
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return json(res,{error:'热区需要 JSON 请求'},415);
      const projectId=url.searchParams.get('projectId');
      if(url.searchParams.size!==1||!projectId)return json(res,{error:'请先选择 Astrix 项目'},400);
      const controller=new AbortController(),onClose=()=>{if(!res.writableEnded)controller.abort();};
      const timeoutError=Object.assign(new Error('读取 Figma 热区超时，请稍后重试'),{status:504});
      const timeout=setTimeout(()=>controller.abort(timeoutError),wantViewport?(body?.includeGeometry?6_000:3_000):18_000);
      res.once('close',onClose);
      try{
        const result=await (wantViewport?figmaViewport:figmaHeatmap)(projectId,body,controller.signal);
        if(!res.destroyed)return json(res,result);
      }catch(error){
        if(!res.destroyed)throw controller.signal.reason===timeoutError?timeoutError:error;
      }finally{clearTimeout(timeout);res.removeListener('close',onClose);}
    }
    const captureRoute=/^\/__local\/figma\/web-capture\/(document|stylesheets|images|preview|region|import)$/.exec(url.pathname)?.[1];
    if(captureRoute){
      if(surface!=='desktop'||req.headers['sec-fetch-site']==='cross-site')return json(res,{error:'请在 Astrix 客户端操作网页捕获'},403);
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return json(res,{error:'网页捕获需要 JSON 请求'},415);
      const controller=new AbortController();
      const onClose=()=>{if(!res.writableEnded)controller.abort();};
      res.once('close',onClose);
      try{
        let result;
        if(captureRoute==='document')result=await fetchCaptureDocument(body?.url,{signal:controller.signal});
        else if(captureRoute==='stylesheets')result=await fetchCaptureStylesheets(body?.url,body?.urls,{signal:controller.signal});
        else if(captureRoute==='images')result=await fetchCaptureImages(body?.url,body?.urls,{
          signal:controller.signal,includeVectors:body?.includeVectors,includeGif:body?.includeGif,
        });
        else{
          const projectId=url.searchParams.get('projectId');
          if(url.searchParams.size!==1||!projectId)return json(res,{error:'请先选择要导入的项目'},400);
          result=await figmaWebCapture[captureRoute==='import'?'importPreview':captureRoute](projectId,body,controller.signal);
        }
        if(!res.destroyed)return json(res,result);
      }finally{res.removeListener('close',onClose);}
    }
    if(url.pathname==='/__local/figma/motion'){
      if(!figmaMotion)return json(res,{error:'请在 Astrix 客户端操作 Figma 动效。'},403);
      if(!['GET','POST'].includes(req.method))return json(res,{error:'Method not allowed'},405);
      if(url.searchParams.getAll('projectId').length!==1)return json(res,{error:'请先打开明确的 Astrix 项目。'},400);
      const projectId=url.searchParams.get('projectId');
      if(req.method==='GET')return json(res,await figmaMotion.list(projectId));
      const controller=new AbortController();
      const onClose=()=>{if(!res.writableEnded)controller.abort();};
      res.once('close',onClose);
      try{
        const result=await figmaMotion.perform(projectId,body,controller.signal);
        if(!res.destroyed)return json(res,result);
      }finally{res.removeListener('close',onClose);}
    }
    if(url.pathname==='/__local/figma/metadata'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      return json(res,await figmaWorkspace.metadata(url.searchParams.get('projectId')));
    }
    if(['/__local/figma/export-html','/__local/figma/export-assets'].includes(url.pathname)){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      const projectId=url.searchParams.get('projectId');
      if(!projectId||url.searchParams.getAll('projectId').length!==1)return json(res,{error:'请明确选择要导出的项目'},400);
      const wantAsset=url.pathname==='/__local/figma/export-assets';
      const abort=new AbortController(),onClose=()=>{if(!res.writableEnded)abort.abort();};
      const timer=setTimeout(()=>abort.abort(Object.assign(new Error('读取 Figma 图层超时，请稍后重试'),{status:504})),wantAsset?30000:20000);
      let rejectAborted;
      const onAbort=()=>rejectAborted(abort.signal.reason);
      const interrupted=new Promise((_,reject)=>{rejectAborted=reject;abort.signal.addEventListener('abort',onAbort,{once:true});});
      res.once('close',onClose);
      try{
        const result=await Promise.race([
          wantAsset?figmaWorkspace.exportAsset(projectId,body,abort.signal,{resolveAsset:figmaAssetReader(req,res)}):
            figmaWorkspace.exportHTML(projectId,body,abort.signal,{resolveNode:figmaNodeReader(req,res,{fullNode:true})}),
          interrupted,
        ]);
        if(!res.destroyed)return json(res,result);
      }finally{
        clearTimeout(timer);
        abort.signal.removeEventListener('abort',onAbort);
        res.removeListener('close',onClose);
      }
    }
    if(url.pathname==='/__local/figma/generate'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      const abort=new AbortController();res.on('close',()=>{if(!res.writableEnded)abort.abort();});
      return json(res,await figmaWorkspace.generate(url.searchParams.get('projectId'),body,abort.signal));
    }
    if(url.pathname==='/__local/editor')return html(res,editorPage(url.searchParams.get('embedded')==='1'));
    if(url.pathname==='/__local/projects')return html(res,projectsPage());
    if(url.pathname==='/__local/workflow')return html(res,workflowPage());
    if(url.pathname==='/__local/workflow-client.js'){
      res.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'no-store'});
      return res.end(await fsp.readFile(path.join(root,'server/workflow-client.js'),'utf8'));
    }
    if(url.pathname==='/__local/workflow/runs'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      const service=await chat.getWorkflow();
      const projectId=url.searchParams.get('projectId');
      let workspace;
      if(projectId){const project=api.findProject(projectId);if(!project)return json(res,{error:'项目不存在'},404);workspace=await fsp.realpath(project.projectPath);}
      const runs=await service.listRuns({sessionId:url.searchParams.get('sessionId')||undefined,workspace,limit:50});
      return json(res,{runs});
    }
    if(url.pathname.startsWith('/__local/workflow/runs/')){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      const record=await(await chat.getWorkflow()).getRun(decodeURIComponent(url.pathname.slice('/__local/workflow/runs/'.length)));
      return record?json(res,record):json(res,{error:'运行记录不存在'},404);
    }
    if(url.pathname==='/__local/workflow/run'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      if(body.projectId&&!api.findProject(body.projectId))return json(res,{error:'项目不存在'},404);
      return chat.handle({req,res,url,body:{...body,humanMessage:body.humanMessage||body.prompt,workflow:'multi'},api});
    }
    if(url.pathname==='/left-iframe.html')return html(res,assetsSidebarPage());
    if((url.pathname.startsWith('/__local/design-cloud/api/')||url.pathname==='/__local/design-preview')&&url.searchParams.has('workspaceKey')){
      const context=await canvas.target(url.searchParams.get('projectId'));
      if(url.searchParams.get('workspaceKey')!==createHash('sha256').update(context.workspace).digest('hex'))return json(res,{error:'当前工作区已切换，请先导出未保存设计，再重新打开画布'},409);
    }
    if(await designCloud.handle(req,res,url,body))return;
    if(url.pathname==='/__local/design-preview'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      const current=await canvas.read(await canvas.target(url.searchParams.get('projectId')));
      if(!current.document)return json(res,{error:'请先保存设计画布'},404);
      res.setHeader('Content-Security-Policy',PROTOTYPE_CSP);
      if(url.searchParams.get('download')==='1')res.setHeader('Content-Disposition','attachment; filename="m0-design-prototype.html"');
      return html(res,renderPrototype(current.document,{startId:url.searchParams.get('startId')}));
    }
    if(await collaboration.handle(req,res,url,body))return;
    if(await canvas.handle(req,res,url,body))return;
    if(url.pathname==='/__local/model'){
      if(!['GET','PUT'].includes(req.method))return json(res,{error:'Method not allowed'},405);
      return json(res,req.method==='GET'?model.public():model.set(body));
    }
    if(url.pathname==='/__local/codex/status'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      const abort=new AbortController(),onClose=()=>{if(!res.writableEnded)abort.abort();};res.once('close',onClose);
      try{return json(res,await (options.codexStatus||getCodexCliStatus)({signal:abort.signal}));}
      finally{res.removeListener('close',onClose);}
    }
    if(url.pathname==='/__local/models')return json(res,await api.publicConfig());
    if(url.pathname==='/__local/model/test'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      if(!body||typeof body!=='object'||Array.isArray(body))return json(res,{error:'模型配置应为 JSON 对象'},400);
      const configuration=Object.keys(body).length?model.preview(body):model.get();
      const redact=value=>configuration.apiKey?String(value).split(configuration.apiKey).join('[已隐藏]'):String(value);
      if(configuration.mode==='demo')return json(res,{ok:true,message:'当前为界面演示模式，没有进行模型推理。'});
      const abort=new AbortController(),onClose=()=>{if(!res.writableEnded)abort.abort();};res.once('close',onClose);
      try{
        const message=await (options.modelCompletion||modelCompletion)(configuration,[{role:'user',content:'只回复：连接成功'}],undefined,abort.signal);
        return json(res,{ok:true,message:typeof message.content==='string'?redact(message.content):'模型服务连接成功'});
      }catch(error){if(!res.destroyed)return json(res,{error:redact(error.message)},error.status||400);}
      finally{res.removeListener('close',onClose);}
    }
    if(url.pathname==='/__local/files'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      return json(res,await files.list(url.searchParams.get('path')||'.'));
    }
    if(url.pathname==='/__local/file'){
      if(!['GET','PUT','DELETE'].includes(req.method))return json(res,{error:'Method not allowed'},405);
      return json(res,req.method==='GET'?await files.read(url.searchParams.get('path')):req.method==='DELETE'?await files.remove(url.searchParams.get('path')):await files.write(body.path,body.content));
    }
    if(url.pathname==='/__local/directory'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await files.mkdir(body.path));
    }
    if(url.pathname==='/__local/file/rename'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await files.rename(body.path,body.newPath));
    }
    if(url.pathname==='/__local/file/restore'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await files.restore(body.trashId));
    }
    if(url.pathname==='/__local/project/export'){
      if(req.method!=='GET')return json(res,{error:'Method not allowed'},405);
      res.setHeader('Content-Disposition','attachment; filename="astrix-project.json"');
      return json(res,await files.exportProject());
    }
    if(url.pathname==='/__local/project/import'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await files.importProject(body.files));
    }
    if(url.pathname==='/__local/generate/krn'||url.pathname==='/__local/generate/theme'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      const generators=await import('../plugins/local-generators.mjs');
      return json(res,url.pathname.endsWith('/krn')?await generators.generateKrn(body.schema):await generators.generateTheme(body.theme));
    }
    if(url.pathname==='/__local/rpc'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return json(res,await api.rpc(String(body.namespace||'').replace(/API$/,''),body.method,body.args||[]));
    }
    if(url.pathname==='/__local/chat'||url.pathname==='/__local/agent/stop'){
      if(req.method!=='POST')return json(res,{error:'Method not allowed'},405);
      return chat.handle({req,res,url,body,api});
    }
    if(url.pathname==='/__local/opencode/global/event'||url.pathname==='/__local/opencode/event'||url.pathname==='/global/event'){
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive'});res.write('data: {"type":"server.connected","properties":{}}\n\n');events.add(res);const heartbeat=setInterval(()=>res.write(': heartbeat\n\n'),15000);req.on('close',()=>{clearInterval(heartbeat);events.delete(res);});return;
    }
    if(await handleSkills(req,res,url))return;
    if(await api.handle(req,res,url,body))return;
    let relative=decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if(!relative||relative==='home'||relative.startsWith('home/')||relative==='index.html')relative='index.html';
    const publicDir=publicRoot,file=path.resolve(publicDir,relative);
    if(!file.startsWith(publicDir+path.sep))return json(res,{error:'Invalid resource path'},403);
    if(fs.existsSync(file)&&fs.statSync(file).isFile()){
      res.writeHead(200,{'content-type':mime[path.extname(file)]||'application/octet-stream','cache-control':'no-cache'});return fs.createReadStream(file).pipe(res);
    }
    if(!path.extname(url.pathname)&&!url.pathname.startsWith('/api')&&!url.pathname.startsWith('/rest')&&!url.pathname.startsWith('/devops-api'))return html(res,await fsp.readFile(path.join(publicDir,'index.html'),'utf8'));
    diagnostics.unhandled.push({method:req.method,path:url.pathname});return json(res,{error:'本地版本尚未实现此接口',path:url.pathname},404);
  }catch(error){if(res.destroyed||res.writableEnded)return;if(!res.headersSent)json(res,{error:error.message},error.status||400);else res.end();}
}
function handleUpgrade(req,socket) {
  // Vite owns its HMR subprotocol. Unrelated upgrade paths pass through.
  if(String(req.headers['sec-websocket-protocol']||'').split(',').some(protocol=>protocol.trim()==='vite-hmr')||req.url!=='/')return false;
  const allowedOrigins=[`http://127.0.0.1:${port}`,`http://localhost:${port}`];
  if(req.headers['sec-websocket-version']!=='13'||!allowedOrigins.includes(req.headers.origin)){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return true;}
  const key=req.headers['sec-websocket-key'];
  if(typeof key!=='string'||Buffer.from(key,'base64').length!==16){socket.destroy();return true;}
  const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  cliSockets.add(socket);socket.once('close',()=>cliSockets.delete(socket));
  // The recovered web UI uses this socket only to detect the local CLI. Chat uses HTTP SSE.
  let buffer=Buffer.alloc(0);
  socket.on('data',data=>{
    buffer=Buffer.concat([buffer,data]);
    if(buffer.length>1024*1024)return socket.destroy();
    while(buffer.length>=2){
      const opcode=buffer[0]&15,masked=Boolean(buffer[1]&128);let length=buffer[1]&127,offset=2;
      if(length===127)return socket.destroy();
      if(length===126){if(buffer.length<4)return;length=buffer.readUInt16BE(2);offset=4;}
      const header=offset+(masked?4:0);if(buffer.length<header+length)return;
      const mask=masked?buffer.subarray(offset,offset+4):null,payload=Buffer.from(buffer.subarray(header,header+length));
      if(mask)for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];
      buffer=buffer.subarray(header+length);
      if(opcode===8){socket.end(Buffer.from([0x88,0]));return;}
      if(opcode===9&&payload.length<126)socket.write(Buffer.concat([Buffer.from([0x8a,payload.length]),payload]));
    }
  });
  socket.on('error',()=>{});
  return true;
}
let closed=false;
async function close(){if(closed)return;closed=true;for(const response of events)response.end();for(const socket of cliSockets)socket.destroy();figmaBridge.close();await chat.close?.();await collaboration.close();}
return {handle,handleUpgrade,close,api,model,chat,identity,paths:{dataDir,workspaceRoot,publicRoot},port,setFigmaCatalogResolver,setFigmaNodeResolver,setFigmaAssetResolver,getFigmaCatalogCandidates:figmaCatalogOpen.candidates};
}
