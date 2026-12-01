import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {generateKrn} from '../plugins/local-generators.mjs';
import {canonicalizeFigmaTargetParameters,parseFigmaFilePath,parseFigmaTarget} from '../frontend-tools/figma-file-path.mjs';
import {documentToSVG,importDesignJSON,pageNodes,walkDocument} from '../canvas/model.mjs';
import {encodeFigmaBridgeAsset,encodeFigmaExport,figmaExportContentType} from './figma-export-assets.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const maxHTMLBytes=3*1024*1024;
const editableFigmaTypes=new Set(['FRAME','GROUP','COMPONENT','INSTANCE','COMPONENT_SET','SECTION','RECTANGLE','ELLIPSE','TEXT']);
const htmlEscape=value=>String(value).replace(/[&<>"']/g,char=>({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
}[char]));

function linkedSelection(binding){
  if(!binding.fileKey||!binding.url)return null;
  const url=new URL(binding.url);
  const file=parseFigmaFilePath(url.pathname),target=parseFigmaTarget(url);
  return file?.fileKey===binding.fileKey&&['design','file'].includes(file.kind)&&target?.parameter==='node-id'?target:null;
}

function requireLinkedSelection(binding,nodeId){
  if(linkedSelection(binding)?.nodeId!==nodeId)
    throw fail('Figma 选区已变化，请重新选择图层',409);
}

function figmaHTMLDesign(root){
  const notes=new Set();
  let count=0;
  function visit(node,depth){
    if(++count>3000||depth>50)throw fail('图层结构过大，请选择较小的画板或图层',413);
    const {children,fillGeometry,strokeGeometry,...rest}=node;
    const nested=Array.isArray(children)?children:[];
    // REST can return outline paths for frames and text as well as vectors.
    // Keep the frame's child tree and editable text instead of flattening them.
    const preserveGeometry=!editableFigmaTypes.has(node.type)&&(node.type==='BOOLEAN_OPERATION'||!nested.length);
    if(node.clipsContent||node.isMask)notes.add('裁剪和蒙版可能与原稿有差异。');
    if(node.interactions?.length||node.reactions?.length)notes.add('Figma 原型交互没有写入静态 HTML。');
    if(node.layoutMode&&node.layoutMode!=='NONE')notes.add('自动布局按当前画布位置导出。');
    return {...rest,...(preserveGeometry&&{fillGeometry,strokeGeometry}),children:nested.map(child=>visit(child,depth+1))};
  }
  return {design:{name:root.name,document:visit(root,0)},notes:[...notes]};
}

function renderSelectionHTML(design,name,notes=[]){
  const {document,warnings}=importDesignJSON(design);
  if(!pageNodes(document).some(node=>!node.hidden))throw fail('无法导出隐藏的 Figma 图层');
  // The import stores Figma's measured positions. Do not run a second layout
  // pass that would replace those coordinates with the local canvas layout.
  walkDocument(document,node=>{node.layout.mode='none';});
  const svg=documentToSVG(document);
  const csp="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
  const html='<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">'+
    '<meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="'+htmlEscape(csp)+'">'+
    '<title>'+htmlEscape(name||'Figma 图层')+'</title><style>body{margin:0}svg{display:block}</style></head>'+
    '<body><main>'+svg+'</main></body></html>';
  if(Buffer.byteLength(html)>maxHTMLBytes)throw fail('HTML 导出超过 3 MB，请选择较小的画板或图层',413);
  return {html,warnings:[...new Set([...warnings,...notes].filter(note=>typeof note==='string').map(note=>note.slice(0,300)))].slice(0,8)};
}
export function normalizeFigmaWorkspaceURL(value){
  if(typeof value!=='string'||value.length>4096)throw fail('请输入 Figma 文件链接');
  let url;try{url=new URL(value.trim());}catch{throw fail('请输入完整的 https://www.figma.com/design/… 文件链接');}
  if(url.protocol!=='https:'||url.username||url.password||url.port||!['www.figma.com','figma.com','figma.new'].includes(url.hostname))throw fail('只支持 Figma 官方 HTTPS 链接');
  if(url.hostname==='figma.new')return {url:'https://figma.new/',fileKey:null};
  const file=parseFigmaFilePath(url.pathname);
  if(!file&&!['/','/files','/files/'].includes(url.pathname))throw fail('请使用有效的 Figma 文件链接或文件首页');
  canonicalizeFigmaTargetParameters(url);
  url.hostname='www.figma.com';url.hash='';
  for(const key of [...url.searchParams.keys()])if(!['node-id','page-id','mode','viewport','scaling','content-scaling','hide-ui'].includes(key))url.searchParams.delete(key);
  return {url:url.href,fileKey:file?.fileKey||null};
}

function normalizeNativeDraftURL(value){
  const binding=normalizeFigmaWorkspaceURL(value);
  const file=parseFigmaFilePath(new URL(binding.url).pathname);
  if(!file||file.isBranch||!['design','file'].includes(file.kind)||/^(?:new|drafts|login|signup|files)$/i.test(file.fileKey))
    throw fail('尚未收到 Figma 新设计稿的文件链接');
  return binding;
}

export function nativeFigmaDraftBinding(project){
  if(!project?.figmaDraftFileKey||project.figmaDraftFileKey!==project.figmaKey||
    project.figmaAccountId!=null&&project.figmaAccountId!=='')return null;
  try{
    const binding=normalizeNativeDraftURL(project.figmaUrl);
    return binding.fileKey===project.figmaDraftFileKey?binding:null;
  }catch{return null;}
}

export function figmaWorkspaceRoute(api,project){
  const params=new URLSearchParams({id:String(project.id),mode:'spark',autoOpenFigma:'true'});
  const session=project.latestSessionId&&api.findSession(project.latestSessionId);
  if(session&&String(session.projectId)===String(project.id))params.set('sessionId',session.id);
  return '/aicode-v2?'+params;
}

export function createFigmaWorkspace({api,canvas,bridge,port,dataDir}){
  async function resolve(projectId){const context=await canvas.target(projectId);if(context.projectId===null||context.projectId===undefined)throw fail('请先创建或打开 Astrix 项目，再连接 Figma 文件',409);return context;}
  async function get(projectId){
    const context=await resolve(projectId),project=api.findProject(context.projectId);
    let binding={url:'',fileKey:null};
    if(project.figmaUrl)try{binding=normalizeFigmaWorkspaceURL(project.figmaUrl);}catch{}
    else if(/^[a-zA-Z0-9_-]{1,128}$/.test(project.figmaKey||''))binding={url:'https://www.figma.com/design/'+project.figmaKey,fileKey:project.figmaKey};
    return {projectId:project.id,...binding};
  }
  async function set(projectId,body){
    const context=await resolve(projectId),project=api.findProject(context.projectId);
    const binding=body.url===''?{url:'',fileKey:null}:normalizeFigmaWorkspaceURL(body.url);
    const fileKey=binding.fileKey||'';
    if(project.figmaUrl!==binding.url||project.figmaKey!==fileKey){
      project.figmaUrl=binding.url;
      project.figmaKey=fileKey;
      project.updatedAt=Date.now();
      api.save();
    }
    return {projectId:project.id,...binding};
  }
  const projectIdPattern=/^[A-Za-z0-9_-]{1,128}$/;
  function listNativeDrafts(){
    const drafts=[];
    for(const project of api.state.projects){
      const binding=nativeFigmaDraftBinding(project),projectId=String(project.id??'');
      if(!binding||!projectIdPattern.test(projectId))continue;
      const name=typeof project.projectName==='string'&&project.projectName.trim().slice(0,128)||'未命名设计稿';
      const updatedAt=Number.isFinite(project.updatedAt)?project.updatedAt:0;
      drafts.push({projectId,fileKey:binding.fileKey,name,url:binding.url,updatedAt});
    }
    return {drafts:drafts.sort((first,second)=>second.updatedAt-first.updatedAt)};
  }
  async function proveNativeDraftBinding(fileKey){
    if(typeof fileKey!=='string'||!projectIdPattern.test(fileKey))throw fail('Figma 草稿文件标识无效');
    let saved;
    try{saved=JSON.parse(await readFile(path.join(dataDir,'state.json'),'utf8'));}catch{return {fileKey,bound:false};}
    const bound=Array.isArray(saved?.projects)&&saved.projects.some(record=>{
      const id=String(record?.id??''),directory=record?.projectPath;
      if(!projectIdPattern.test(id)||typeof directory!=='string'||!path.isAbsolute(directory)||
        nativeFigmaDraftBinding(record)?.fileKey!==fileKey)return false;
      const current=api.findProject(id);
      return current?.projectPath===directory&&nativeFigmaDraftBinding(current)?.fileKey===fileKey;
    });
    return {fileKey,bound};
  }
  function selectDraft(project){
    if(typeof project.projectPath!=='string'||!path.isAbsolute(project.projectPath))
      throw fail('本地项目目录不可用，请检查后重新打开设计稿',409);
    const selected=api.selectWorkspace(project.projectPath,{projectId:project.id});
    if(!selected.success)throw fail('本地项目目录不可用，请检查后重新打开设计稿',409);
    return figmaWorkspaceRoute(api,project);
  }
  function resumeNativeDraft(body){
    if(!body||typeof body!=='object'||Array.isArray(body)||
      Object.keys(body).length!==2||!Object.hasOwn(body,'projectId')||!Object.hasOwn(body,'fileKey')||
      typeof body.projectId!=='string'||!projectIdPattern.test(body.projectId)||
      typeof body.fileKey!=='string'||!projectIdPattern.test(body.fileKey))
      throw fail('请重新选择有效的本地 Figma 草稿');
    const project=api.findProject(body.projectId);
    if(!project)throw fail('草稿的本地项目已不存在，请刷新草稿列表',404);
    if(nativeFigmaDraftBinding(project)?.fileKey!==body.fileKey)
      throw fail('草稿的本地绑定已变化，请刷新草稿列表',409);
    return {projectId:body.projectId,route:selectDraft(project)};
  }
  function openDraft(body){
    if(!body||typeof body!=='object'||Object.keys(body).length!==1||!Object.hasOwn(body,'url')||typeof body.url!=='string')throw fail('请选择 Figma 新建的设计稿');
    const draft=normalizeNativeDraftURL(body.url);

    // This route binds a local project. File access is checked by Figma in the editor.
    const project=api.state.projects.find(item=>nativeFigmaDraftBinding(item)?.fileKey===draft.fileKey);
    if(project)return {projectId:project.id,route:selectDraft(project)};
    const created=api.createProject({mode:'spark',projectName:'未命名设计稿'},{figmaDraft:draft});
    return {projectId:created.id,route:figmaWorkspaceRoute(api,created)};
  }
  async function capture(projectId,raw,{requireSingleSelection=false,requireExactSelection=false,refreshReadRevision=false}={}){
    const binding=await get(projectId);
    if(!raw||String(raw.projectId)!==String(binding.projectId)||!binding.fileKey||raw.fileKey!==binding.fileKey||typeof raw.sessionId!=='string')throw fail('Figma 上下文与当前项目文件不一致，请重新选择图层',409);
    const live=await bridge.getContext({projectId:binding.projectId,fileKey:binding.fileKey,sessionId:raw.sessionId});
    const revision=raw.selectionRevision??raw.selectionVersion;
    const canRefresh=refreshReadRevision&&requireSingleSelection&&revision>0&&revision<live.selectionRevision;
    if(!Number.isInteger(revision)||revision!==live.selectionRevision&&!canRefresh)
      throw fail('Figma 选区已变化，请确认当前选区后重新发送',409);
    const ids=raw.targetNodeIds??raw.nodes?.map(node=>node.id)??[];
    if(!Array.isArray(ids)||ids.length>100||ids.some(id=>typeof id!=='string'||!live.nodes.some(node=>node.id===id)))throw fail('Figma 目标图层不在当前选区内',409);
    if(requireExactSelection&&(live.selection?.selectionTruncated===true||ids.length!==live.nodes.length||
      new Set(ids).size!==live.nodes.length))throw fail('请恢复原来的完整 Figma 选区后继续',409);
    const targetKind=raw.targetKind??'selection';
    if(!['page','selection'].includes(targetKind))throw fail('Figma 目标类型无效');
    if(requireSingleSelection&&(targetKind!=='selection'||ids.length!==1||live.nodes.length!==1||live.selection?.selectionTruncated===true))
      throw fail('请先选中一个需要导出的 Figma 图层',409);
    if(raw.pageId!==undefined&&raw.pageId!==live.pageId)throw fail('Figma 页面已变化，请重新发送',409);
    if(targetKind==='page'&&(ids.length||live.nodes.length||!raw.pageId||raw.pageId!==live.pageId))throw fail('请先取消选区，再对当前页面发起新建',409);
    return {projectId:binding.projectId,fileKey:binding.fileKey,sessionId:live.sessionId,selectionRevision:live.selectionRevision,
      pageId:live.pageId,pageName:live.pageName,targetKind,targetNodeIds:[...new Set(ids)],
      ...(live.selection?.supportsSvgImport===true&&!live.selection.selectionTruncated&&
        new Set(ids).size===live.nodes.length&&{supportsSvgImport:true}),
      nodes:live.nodes.filter(node=>ids.includes(node.id)).map(node=>({
        id:node.id,name:String(node.name||'').slice(0,200),type:node.type,
        ...(live.selection?.supportsSvgImport===true&&node.type==='FRAME'&&node.locked===true&&{locked:true}),
        ...(live.nodes.length===1&&!live.selection?.selectionTruncated&&node.supports?.annotations===true&&{supportsAnnotations:true}),
        ...(live.nodes.length===1&&!live.selection?.selectionTruncated&&node.supports?.motion===true&&{supportsMotion:true}),
        ...(live.nodes.length===1&&!live.selection?.selectionTruncated&&node.supports?.imageFill===true&&
          Array.isArray(node.imageFillIndices)&&{imageFillIndices:[...node.imageFillIndices]}),
        ...(live.nodes.length===1&&!live.selection?.selectionTruncated&&node.supports?.prototype===true&&{
          supportsPrototype:true,...(node.supports.prototypeActions===true&&{supportsPrototypeActions:true}),
        }),
      })),url:binding.url};
  }
  async function requireExportBinding(projectId,{fileKey,nodeId,projectId:bodyProjectId}={}){
    if(typeof nodeId!=='string'||!nodeId||nodeId.length>200)throw fail('请先选中一个 Figma 图层');
    const binding=await get(projectId);
    if(!binding.fileKey||binding.fileKey!==fileKey||bodyProjectId!=null&&String(bodyProjectId)!==String(binding.projectId))
      throw fail('Figma 稿件已切换，请重新选择图层',409);
    return binding;
  }
  async function captureExport(binding,body,{refreshReadRevision=false}={}){
    const captured=await capture(binding.projectId,{...body,projectId:binding.projectId},{requireSingleSelection:true,refreshReadRevision});
    if(captured.targetNodeIds[0]!==body.nodeId)throw fail('请先选中一个需要导出的 Figma 图层',409);
    return captured;
  }
  async function verifyLinkedExport(binding,nodeId,accountId){
    const current=await get(binding.projectId);
    const selected=linkedSelection(current);
    if(current.fileKey!==binding.fileKey||selected?.nodeId!==nodeId||selected.pageId!==linkedSelection(binding)?.pageId||
      accountId!==api.findProject(binding.projectId)?.figmaAccountId)
      throw fail('Figma 稿件或选区已变化，请重新选择图层',409);
  }
  async function exportHTML(projectId,body,signal,{resolveNode}={}){
    const binding=await requireExportBinding(projectId,body||{});
    const {fileKey,nodeId,source}=body;
    let design,name,notes=[];
    if(source==='bridge'){
      const captured=await captureExport(binding,body);
      const ack=await bridge.execute({...captured,type:'export-schema',nodeId,signal});
      if(!ack.ok)throw fail(ack.error?.message||ack.error||'Figma 插件未能导出所选节点',409);
      design=ack.result?.data;
      if(ack.result?.nodeId!==nodeId||design?.nodeTree?.id!==nodeId||design.metadata?.fileKey!==fileKey)
        throw fail('Figma 插件未返回所选图层的导出结果',409);
      await captureExport(binding,body);
      name=captured.nodes[0]?.name;
      notes=Array.isArray(design.metadata.notes)?design.metadata.notes.slice(0,8):[];
    }else if(source==='native-link'){
      requireLinkedSelection(binding,nodeId);
      if(typeof resolveNode!=='function')throw fail('文件读取授权尚未就绪，请连接 Figma 后重试',503);
      const accountId=api.findProject(binding.projectId)?.figmaAccountId;
      const node=await resolveNode(binding,nodeId,signal);
      if(!node||node.id!==nodeId||typeof node.type!=='string'||['DOCUMENT','PAGE','CANVAS'].includes(node.type))
        throw fail('当前授权未能读取所选 Figma 图层',404);
      await verifyLinkedExport(binding,nodeId,accountId);
      name=node.name;
      ({design,notes}=figmaHTMLDesign(node));
    }else throw fail('Figma 选区来源无效');
    signal?.throwIfAborted();
    const rendered=renderSelectionHTML(design,name,notes);
    return {...rendered,fileKey,nodeId};
  }
  async function exportAsset(projectId,body,signal,{resolveAsset}={}){
    const {fileKey,nodeId,source,format}=body||{};
    figmaExportContentType(format);
    const binding=await requireExportBinding(projectId,body||{});
    let asset,name;
    if(source==='bridge'){
      // File, session and the sole selected node stay exact. A new read-only
      // snapshot of that same node can arrive between the click and export.
      const captureOptions={refreshReadRevision:true};
      const captured=await captureExport(binding,body,captureOptions),node=captured.nodes[0];
      const ack=await bridge.execute({...captured,type:'export-node',nodeId,format,expectedType:node.type,signal});
      if(!ack.ok)throw fail(ack.result?.message||'Figma 插件未能导出所选素材',409);
      if(ack.result?.nodeId!==nodeId||ack.result?.fileKey!==fileKey||ack.result?.sessionId!==captured.sessionId)
        throw fail('Figma 插件回执与当前选区不符',409);
      await captureExport(binding,body,captureOptions);
      asset=encodeFigmaBridgeAsset(ack.result.data,format,nodeId);
      name=node.name;
    }else if(source==='native-link'){
      requireLinkedSelection(binding,nodeId);
      if(typeof resolveAsset!=='function')throw fail('Figma 文件读取授权尚未就绪，请连接账号后重试',503);
      const accountId=api.findProject(binding.projectId)?.figmaAccountId;
      const rendered=await resolveAsset(binding,nodeId,format,signal);
      if(!rendered||rendered.nodeId!==nodeId||rendered.format!==format)
        throw fail('Figma 未能导出所选素材，图层可能不可见或无法渲染',404);
      await verifyLinkedExport(binding,nodeId,accountId);
      asset=encodeFigmaExport(rendered.bytes,format);
      name=rendered.name;
    }else throw fail('Figma 选区来源无效');
    signal?.throwIfAborted();
    const safeName=typeof name==='string'?name.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,200):'';
    return {...asset,fileKey,nodeId,name:safeName||'Figma 图层 '+nodeId};
  }
  async function metadata(projectId){const binding=await get(projectId);await bridge.preparePlugin();return {...binding,pluginDirectory:bridge.pluginDirectory,manifestPath:path.join(bridge.pluginDirectory,'manifest.json'),port,baseURL:'http://127.0.0.1:'+port};}
  async function generate(projectId,body,signal){
    const context=await resolve(projectId),binding=await get(context.projectId),captured=await capture(context.projectId,{...body,projectId:context.projectId,fileKey:body.fileKey||binding.fileKey});
    const nodeId=body.nodeId||captured.targetNodeIds[0];if(!nodeId||!captured.targetNodeIds.includes(nodeId))throw fail('请先在 Figma 选中需要生成代码的画板或图层');
    const ack=await bridge.execute({...captured,type:'export-schema',nodeId,signal});
    if(!ack.ok)throw fail(ack.error||'Figma 插件未能导出所选节点',409);
    const schema=ack.result?.data??ack.data;if(!schema?.nodeTree)throw fail('插件未返回真实 M0Schema');
    const assets=[];let bytes=0;
    for(const image of Object.values(schema.imageMap||{})){
      const data=image.dataURL||image.uri||image.url,parsed=typeof data==='string'&&/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(data),base64=parsed?.[1]||image.base64;
      if(!base64)throw fail('Figma 素材缺少实际图片内容');
      const content=Buffer.from(base64,'base64'),fileName=image.fileName;
      bytes+=content.length;
      if(typeof base64!=='string'||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)||content.toString('base64')!==base64||typeof fileName!=='string'||!/^[-a-zA-Z0-9_]{1,150}\.png$/.test(fileName)||!content.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||content.length>2*1024*1024||bytes>4*1024*1024)throw fail('Figma 导出的素材格式无效或超过大小限制');
      assets.push({path:'assets/'+fileName,content});
    }
    const output=await generateKrn(schema);signal?.throwIfAborted();
    const current=await get(context.projectId);if(current.fileKey!==captured.fileKey)throw fail('生成期间已切换 Figma 文件，未保存生成结果',409);
    const directory='generated/figma-'+Date.now()+'-'+randomUUID().slice(0,8),files=output.files.map(file=>({...file,path:directory+'/'+file.path}));
    const imported=await context.files.importProject([...files,...assets.map(asset=>({...asset,path:directory+'/'+asset.path}))],{allowBinary:true});
    return {...output,files,assets:assets.map(asset=>({path:directory+'/'+asset.path,size:asset.content.length,sha256:createHash('sha256').update(asset.content).digest('hex')})),directory,imported,fileKey:captured.fileKey,projectId:context.projectId};
  }
  return {get,set,openDraft,listNativeDrafts,proveNativeDraftBinding,resumeNativeDraft,capture,metadata,generate,resolve,exportHTML,exportAsset};
}
