import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {normalizeFigmaNodeId,normalizeFigmaPageId,parseFigmaFilePath,parseFigmaTarget} from '../frontend-tools/figma-file-path.mjs';
import {staticWebpDimensions} from './figma-webp.mjs';
import {captureImageAssetFromBytes} from './web-capture-images.mjs';
import {createMotionRuntime} from '../figma-plugin-bridge/motion-runtime.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const object=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const recordsLimit=64;
const recordBytes=1024*1024;
const previewBytes=128*1024;
const previewEdge=1024;
const previewTypes=new Set(['image/png','image/jpeg','image/webp']);
const {presetTracks,identity,tracksMatch}=createMotionRuntime();
const scopedProject=/^\d{1,20}$/;
const revisionId=/^[a-f0-9]{64}$/;

const keyframe=(time,value,easing='LINEAR')=>({time,value,easing});
const builtin=[
  {id:'astrix-fade-in',name:'渐显',source:'builtin',tracks:[{field:'OPACITY',keyframes:[keyframe(0,0),keyframe(0.45,1,'EASE_OUT')]}]},
  {id:'astrix-slide-in',name:'上滑入场',source:'builtin',tracks:[
    {field:'OPACITY',keyframes:[keyframe(0,0),keyframe(0.35,1,'EASE_OUT')]},
    {field:'TRANSLATION_Y',keyframes:[keyframe(0,24),keyframe(0.45,0,'EASE_OUT')]},
  ]},
  {id:'astrix-lift',name:'轻浮回落',source:'builtin',tracks:[{field:'TRANSLATION_Y',keyframes:[
    keyframe(0,0),keyframe(0.55,-12,'EASE_IN_AND_OUT'),keyframe(1.1,0,'EASE_IN_AND_OUT'),
  ]}]},
];

function presetPreview(value){
  if(!object(value)||!previewTypes.has(value.contentType)||typeof value.base64!=='string')
    throw fail('请选择有效的 PNG、JPEG 或静态 WebP 预览图',415);
  if(value.base64.length>Math.ceil(previewBytes/3)*4)throw fail('预览图不能超过 128 KB',413);
  const bytes=Buffer.from(value.base64,'base64');
  if(bytes.length>previewBytes)throw fail('预览图不能超过 128 KB',413);
  if(!bytes.length||bytes.toString('base64')!==value.base64)throw fail('预览图编码无效');
  let dimensions;
  try{
    dimensions=value.contentType==='image/webp'?staticWebpDimensions(bytes):captureImageAssetFromBytes(bytes,value.contentType);
  }catch{
    throw fail('请选择有效的 PNG、JPEG 或静态 WebP 预览图',415);
  }
  if(!dimensions)throw fail('请选择有效的 PNG、JPEG 或静态 WebP 预览图',415);
  if(dimensions.width>previewEdge||dimensions.height>previewEdge)throw fail('预览图宽高不能超过 1024 像素',413);
  return {contentType:value.contentType,base64:value.base64};
}

function motionCode(nodeId,pageId,preset,expected){
  const config={nodeId,pageId,preset,expected};
  return `
const createMotionRuntime = ${createMotionRuntime.toString()};
const config = ${JSON.stringify(config)};
const node = await figma.getNodeByIdAsync(config.nodeId);
return createMotionRuntime().execute(node, config);`;
}

function projectStore(dataDir){
  const writes=new Map();
  const filename=id=>path.join(dataDir,`figma-motion-${id}.json`);

  async function load(projectId){
    let file;
    try{
      file=await fs.open(filename(projectId),constants.O_RDONLY|constants.O_NOFOLLOW);
      const stat=await file.stat();
      if(!stat.isFile()||stat.size>recordBytes)throw fail('本地动效库记录无效或过大',409);
      const record=JSON.parse(await file.readFile('utf8'));
      if(record?.version!==1||!Array.isArray(record.presets)||record.presets.length>recordsLimit)
        throw fail('本地动效库记录格式无效',409);
      return record.presets.map(item=>{
        const tracks=presetTracks(item?.tracks);
        if(typeof item?.id!=='string'||!/^[a-f0-9-]{36}$/.test(item.id)||typeof item.name!=='string'||
            !item.name.trim()||item.name.length>100||!tracks)throw fail('本地动效预设记录有误',409);
        let preview;
        if(item.preview!==undefined){
          try{preview=presetPreview(item.preview);}
          catch{throw fail('本地动效预设的预览图无效',409);}
        }
        return {id:item.id,name:item.name,source:'saved',tracks,...(preview&&{preview})};
      });
    }catch(error){
      if(error.code==='ENOENT')return [];
      if(error.code==='ELOOP')throw fail('本地动效库不允许符号链接',403);
      throw error;
    }finally{await file?.close();}
  }

  async function save(projectId,name,tracks,preview,verify){
    const previous=writes.get(projectId)||Promise.resolve();
    const operation=previous.catch(()=>{}).then(async()=>{
      const presets=await load(projectId);
      await verify();
      const duplicate=presets.find(item=>item.name===name&&JSON.stringify(item.tracks)===JSON.stringify(tracks)&&
        item.preview?.contentType===preview?.contentType&&item.preview?.base64===preview?.base64);
      if(duplicate)return duplicate;
      const result={id:randomUUID(),name,source:'saved',tracks,...(preview&&{preview})};
      const content=JSON.stringify({version:1,presets:[...presets,result]});
      if(presets.length>=recordsLimit||Buffer.byteLength(content)>recordBytes)throw fail('此项目的本地动效库已达到容量上限',409);
      const target=filename(projectId),temporary=`${target}.${randomUUID()}.tmp`;
      try{
        await fs.writeFile(temporary,content,{encoding:'utf8',mode:0o600,flag:'wx'});
        await fs.rename(temporary,target);
      }finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
      return result;
    });
    writes.set(projectId,operation);
    try{return await operation;}finally{if(writes.get(projectId)===operation)writes.delete(projectId);}
  }

  return {load,save};
}

export function createFigmaMotion({workspaceService,bridge,mcp,dataDir}){
  const store=projectStore(dataDir);
  const revisions=new Map();

  async function project(projectId){
    if(typeof projectId!=='string'||!scopedProject.test(projectId))throw fail('请先打开明确的 Astrix 项目');
    const binding=await workspaceService.get(projectId);
    if(String(binding?.projectId)!==projectId)throw fail('当前项目已变化，请重新打开动效面板',409);
    return binding;
  }

  async function current(projectId,input,signal){
    const {fileKey,nodeId,source='native-link',sessionId,selectionRevision,pageId,targetNodeIds}=input;
    signal?.throwIfAborted();
    if(!['native-link','bridge'].includes(source)||typeof nodeId!=='string'||normalizeFigmaNodeId(nodeId)!==nodeId)
      throw fail('请选择有效的 Figma 图层',409);
    if(pageId!==undefined&&(typeof pageId!=='string'||normalizeFigmaPageId(pageId)!==pageId))
      throw fail('Figma 页面已变化，请重新选择图层',409);
    const binding=await project(projectId);
    const url=binding.url?new URL(binding.url):null;
    const file=url&&parseFigmaFilePath(url.pathname);
    if(typeof fileKey!=='string'||fileKey!==binding.fileKey||fileKey!==file?.fileKey||!['design','file'].includes(file.kind)||
       input.projectId!==undefined&&String(input.projectId)!==projectId)
      throw fail('Figma 文件或选区已变化，请重新选择图层',409);
    if(source==='bridge'){
      if(typeof sessionId!=='string'||!sessionId||!pageId||!Number.isSafeInteger(selectionRevision)||selectionRevision<1||
         !Array.isArray(targetNodeIds)||targetNodeIds.length!==1||targetNodeIds[0]!==nodeId)
        throw fail('请先在写入插件中选中一个 Figma 图层',409);
      const captured=await workspaceService.capture(projectId,{
        projectId,fileKey,sessionId,pageId,selectionRevision,targetNodeIds,
      },{requireSingleSelection:true,requireExactSelection:true});
      const capturedFile=parseFigmaFilePath(new URL(captured.url).pathname);
      if(capturedFile?.fileKey!==fileKey||!['design','file'].includes(capturedFile.kind))
        throw fail('Figma 文件或选区已变化，请重新选择图层',409);
      signal?.throwIfAborted();
      return {captured,scope:{source,sessionId:captured.sessionId,pageId:captured.pageId,selectionRevision:captured.selectionRevision,
        transport:captured.nodes[0]?.supportsMotion===true?'bridge':'mcp'}};
    }
    const linked=parseFigmaTarget(url);
    if(sessionId!==undefined||selectionRevision!==undefined||targetNodeIds!==undefined||
       linked?.nodeId!==nodeId||linked.pageId&&pageId!==undefined&&linked.pageId!==pageId)
      throw fail('Figma 文件或选区已变化，请重新选择图层',409);
    signal?.throwIfAborted();
    return {scope:{source,pageId:linked.pageId,transport:'mcp'}};
  }

  function summarize(projectId,fileKey,state,scope,selectionRevisionAfter){
    const basis=identity(state);
    const tracks=state.tracks.length?presetTracks(state.tracks):[];
    const nextScope=selectionRevisionAfter===undefined?scope:{...scope,selectionRevision:selectionRevisionAfter};
    const revision=createHash('sha256').update(JSON.stringify([projectId,fileKey,nextScope,basis])).digest('hex');
    if(revisions.size>=128&&!revisions.has(revision))revisions.delete(revisions.keys().next().value);
    revisions.set(revision,{projectId,fileKey,nodeId:state.id,scope:JSON.stringify(nextScope),basis});
    const canApply=state.canAnimate&&state.writeCapable&&!state.locked;
    const canSave=state.tracks.length>0&&state.blocked.length===0&&state.styleCount===0;
    const reason=state.locked?'请在 Figma 中解锁选中的图层及其父级。':
      !state.writeCapable?'当前 Figma 会话未开放原生动效写入。':'请选择动效时间轴中的图层。顶层画框请选择其内部元素。';
    const saveReason=state.blocked.length||state.styleCount!==0?'此图层包含当前动效库无法完整收录的轨道或样式。':'此图层尚无可收录的关键帧。';
    const {transport,...targetScope}=scope;
    return {target:{id:state.id,name:state.name,fileKey,...(targetScope.source==='bridge'&&targetScope)},tracks,revision,canApply,canSave,
      ...(selectionRevisionAfter!==undefined&&{selectionRevisionAfter}),
      ...(!canApply&&{reason}),...(!canSave&&{saveReason})};
  }

  async function run(input,{scope,captured},verify,{preset,expected,signal}={}){
    await verify();
    const unconfirmed=(status=502)=>fail('Figma 尚未确认当前图层的动效结果，请回到画布核对。',status);
    let state,selectionRevisionAfter;
    if(scope.transport==='bridge'){
      if(typeof bridge?.execute!=='function')throw fail('Figma 写入插件连接不可用，请重新打开稿件。',503);
      let ack;
      try{
        ack=await bridge.execute({...captured,type:preset?'apply-motion':'get-motion',nodeId:input.nodeId,signal,
          ...(preset&&{preset,expected})},{beforeDispatch:verify});
      }catch(error){
        if(preset&&error.status===504)throw unconfirmed(504);
        throw error;
      }
      const receipt=ack?.result;
      if(!ack?.ok||!receipt?.ok||receipt.pageId!==scope.pageId||receipt.nodeId!==input.nodeId||
         receipt.selectionRevision!==scope.selectionRevision||receipt.data?.nodeId!==input.nodeId)throw unconfirmed();
      state=receipt.data.content;
      const after=receipt.selectionRevisionAfter;
      if(after!==undefined&&after!==scope.selectionRevision){
        if(!preset||state?.applied!==true||!Number.isSafeInteger(after)||after!==scope.selectionRevision+1)throw unconfirmed();
        selectionRevisionAfter=after;
      }
    }else{
      if(typeof mcp?.use!=='function')throw fail('当前 Figma 动效连接不可用，请重新连接。',503);
      try{
        state=await mcp.use({fileKey:input.fileKey,code:motionCode(input.nodeId,scope.pageId,preset,expected),
          description:preset?'在当前核对过的 Figma 图层应用并验证原生动效':'读取当前 Figma 图层的原生动效轨道',
          skillNames:preset?'figma-use,figma-use-motion,figma-generate-design':'figma-use,figma-use-motion',beforeCall:verify,signal});
      }catch(error){
        if(preset&&error.code==='FIGMA_MCP_TOOL_ERROR')throw unconfirmed();
        throw error;
      }
    }
    if(state?.status==='unavailable')throw fail('当前 Figma 会话未开放原生动效功能。',422);
    if(state?.status==='invalid-target')throw fail('请选择动效时间轴中未锁定的 Figma 图层。',409);
    if(state?.status==='changed-scope')throw fail('Figma 页面已变化，请重新选择图层',409);
    if(state?.status==='changed')throw fail('Figma 动效轨道或目标图层已变化，请重新读取。',409);
    if(state?.status==='incompatible')throw fail('此动效会和当前图层的复杂轨道冲突，请在 Figma 中调整。',409);
    if(state?.status!=='ready'||state.id!==input.nodeId||typeof state.name!=='string'||typeof state.type!=='string'||
        !Array.isArray(state.tracks)||state.tracks.length>0&&!presetTracks(state.tracks)||
        !Array.isArray(state.blocked)||!Array.isArray(state.trackIdentity)||!Number.isSafeInteger(state.styleCount)||
        typeof state.canAnimate!=='boolean'||typeof state.locked!=='boolean'||typeof state.writeCapable!=='boolean'||
        (preset&&(state.applied!==true||!Array.isArray(state.mutatedNodeIds)||!state.mutatedNodeIds.includes(input.nodeId)||
          !tracksMatch(preset,state.tracks))))throw unconfirmed();
    if(!preset)await verify();
    return {state,selectionRevisionAfter};
  }

  function requireRevision(projectId,input,scope){
    const snapshot=revisionId.test(input.revision||'')&&revisions.get(input.revision);
    if(!snapshot||snapshot.projectId!==projectId||snapshot.fileKey!==input.fileKey||snapshot.nodeId!==input.nodeId||
       snapshot.scope!==JSON.stringify(scope))
      throw fail('请重新读取此图层的动效轨道。',409);
    return snapshot;
  }

  async function list(projectId){
    await project(projectId);
    return {presets:structuredClone([...builtin,...await store.load(projectId)])};
  }

  async function perform(projectId,input,signal){
    if(!object(input)||!['inspect','apply','save'].includes(input.action))throw fail('请选择有效的动效操作');
    const selection=await current(projectId,input,signal);
    const {scope}=selection;
    const verify=async()=>{
      const latest=await current(projectId,input,signal);
      if(JSON.stringify(latest.scope)!==JSON.stringify(scope))throw fail('Figma 文件或选区已变化，请重新选择图层',409);
    };
    if(input.action==='inspect'){
      const {state}=await run(input,selection,verify,{signal});
      return summarize(projectId,input.fileKey,state,scope);
    }
    const previous=requireRevision(projectId,input,scope);
    if(input.action==='apply'){
      const {presets}=await list(projectId);
      const preset=presets.find(item=>item.id===input.presetId);
      if(!preset)throw fail('此项目未找到相应的动效预设',404);
      const {state,selectionRevisionAfter}=await run(input,selection,verify,{preset:preset.tracks,expected:previous.basis,signal});
      return {...summarize(projectId,input.fileKey,state,scope,selectionRevisionAfter),applied:true,mutatedNodeIds:state.mutatedNodeIds};
    }
    const name=typeof input.name==='string'?input.name.trim():'';
    if(!name||name.length>100)throw fail('请输入 1 至 100 个字符的动效名称');
    const preview=input.preview===undefined?undefined:presetPreview(input.preview);
    const {state}=await run(input,selection,verify,{signal});
    if(previous.basis!==identity(state))throw fail('Figma 动效轨道已变化，请重新读取。',409);
    const snapshot=summarize(projectId,input.fileKey,state,scope);
    if(!snapshot.canSave)throw fail(snapshot.saveReason,409);
    return {preset:await store.save(projectId,name,snapshot.tracks,preview,verify)};
  }

  return {list,perform};
}
