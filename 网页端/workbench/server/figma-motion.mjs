import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {normalizeFigmaNodeId,normalizeFigmaPageId,parseFigmaFilePath,parseFigmaTarget} from '../frontend-tools/figma-file-path.mjs';
import {staticWebpDimensions} from './figma-webp.mjs';
import {captureImageAssetFromBytes} from './web-capture-images.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const object=value=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const recordsLimit=64;
const recordBytes=1024*1024;
const previewBytes=128*1024;
const previewEdge=1024;
const previewTypes=new Set(['image/png','image/jpeg','image/webp']);
const keyframeLimit=64;
const maxDuration=120;
const rules={OPACITY:[0,1],TRANSLATION_X:[-10000,10000],TRANSLATION_Y:[-10000,10000],ROTATION:[-3600,3600],SCALE_XY:[0.01,10]};
const easings=['LINEAR','EASE_IN','EASE_OUT','EASE_IN_AND_OUT','HOLD'];
const incompatible={TRANSLATION_X:['TRANSLATION_XY'],TRANSLATION_Y:['TRANSLATION_XY'],SCALE_XY:['SCALE_X','SCALE_Y']};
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

function validFrames(frames,min,max,accepted,frameLimit,timeLimit){
  return Array.isArray(frames)&&frames.length>=1&&frames.length<=frameLimit&&frames.every((frame,index)=>
    frame&&Number.isFinite(frame.time)&&frame.time>=0&&frame.time<=timeLimit&&
    (!index||frame.time>frames[index-1].time)&&
    Number.isFinite(frame.value)&&frame.value>=min&&frame.value<=max&&accepted.includes(frame.easing));
}

function presetTracks(value){
  if(!Array.isArray(value)||!value.length||value.length>Object.keys(rules).length)return null;
  const output=[];
  for(const track of value){
    const field=track?.field;
    if(!Object.hasOwn(rules,field)||output.some(item=>item.field===field)||
        !validFrames(track.keyframes,...rules[field],easings,keyframeLimit,maxDuration))return null;
    output.push({field,keyframes:track.keyframes.map(({time,value,easing})=>({time,value,easing}))});
  }
  return output;
}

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

// This function and its fixed arguments run inside the official Figma tool.
// It returns only the bounded motion properties used by Astrix's presets.
function readMotion(node,input,validate){
  if(!node||node.type==='PAGE'||node.type==='DOCUMENT')return {status:'invalid-target'};
  let raw,timelines,styleCount,writeCapable;
  try{
    raw=node.manualKeyframeTracks;
    timelines=node.timelines;
    styleCount=Array.isArray(node.animationStyles)?node.animationStyles.length:-1;
    writeCapable=typeof node.applyManualKeyframeTrack==='function';
  }catch(error){
    if(/not (?:a )?supported API/i.test(String(error?.message)))return {status:'unavailable'};
    throw error;
  }
  if(!raw||typeof raw!=='object'||!Array.isArray(timelines))return {status:'unavailable'};

  let insideFrame=false,locked=Boolean(node.locked);
  for(let parent=node.parent;parent&&parent.type!=='PAGE';parent=parent.parent){
    if(parent.type==='FRAME')insideFrame=true;
    if(parent.locked)locked=true;
  }
  const blocked=Object.keys(raw).filter(field=>!Object.hasOwn(input.rules,field)&&raw[field]&&
    Object.keys(raw[field]).length>0).sort();
  const tracks=[];
  const trackIdentity=[];
  for(const [field,[min,max]] of Object.entries(input.rules)){
    const track=raw[field];
    if(!track)continue;
    const frames=Array.isArray(track.keyframes)&&track.keyframes.length<=input.keyframeLimit
      ? track.keyframes.map(key=>({time:key.timelinePosition,value:key.value?.type==='FLOAT'?key.value.value:null,
        easing:(key.easing??{type:'LINEAR'}).type})) : null;
    if(!validate(frames,min,max,input.easings,input.keyframeLimit,input.maxDuration)){
      blocked.push(field);
      continue;
    }
    tracks.push({field,keyframes:frames});
    trackIdentity.push([field,track.id??null,track.baseValue??null,track.keyframes.map(item=>item.id??null)]);
  }
  const timeline=timelines[0];
  // Figma returns this placeholder even for a page-level node with no
  // editable timeline. Its presence alone does not authorize an animation.
  const validTimeline=timeline&&typeof timeline.id==='string'&&timeline.id&&timeline.id!=='-1:-1'&&
    Number.isFinite(timeline.duration)&&timeline.duration>=0
    ? {id:timeline.id,duration:timeline.duration} : null;
  const canAnimate=Boolean(validTimeline&&(insideFrame||node.type!=='FRAME'));
  return {status:'ready',id:node.id,name:String(node.name||'').slice(0,200),type:node.type,
    parentId:node.parent?.id??null,canAnimate,locked,writeCapable,blocked,tracks,trackIdentity,styleCount,timeline:validTimeline};
}

function identity(state){
  const fields=[state.id,state.type,state.parentId,state.canAnimate,state.locked,state.writeCapable,state.blocked,
    state.tracks,state.trackIdentity,state.styleCount,state.timeline];
  // MCP transports JSON objects and may reorder their keys between the two calls.
  return JSON.stringify(fields,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
}

function tracksMatch(expected,actual){
  return expected.every(track=>{
    const actualFrames=actual.find(item=>item.field===track.field)?.keyframes;
    return actualFrames?.length===track.keyframes.length&&track.keyframes.every((frame,index)=>
      Math.abs(frame.time-actualFrames[index].time)<=0.0001&&Math.abs(frame.value-actualFrames[index].value)<=0.0001&&
      (index===0||frame.easing===actualFrames[index].easing));
  });
}

function motionCode(nodeId,pageId,preset,expected){
  const config={nodeId,pageId,rules,easings,keyframeLimit,maxDuration,incompatible,preset,expected};
  return `
const config = ${JSON.stringify(config)};
const readMotion = ${readMotion.toString()};
const validate = ${validFrames.toString()};
const identity = ${identity.toString()};
const matches = ${tracksMatch.toString()};
const node = await figma.getNodeByIdAsync(config.nodeId);
if (node && config.pageId) {
  let page = node;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (page?.id !== config.pageId) return {status:'changed-scope'};
}
const current = readMotion(node, config, validate);
if (current.status !== 'ready' || !config.preset) return current;
if (identity(current) !== config.expected) return {status:'changed'};
if (!current.writeCapable) return {status:'unavailable'};
if (!current.canAnimate || current.locked) return {status:'invalid-target'};
for (const track of config.preset) {
  if (current.blocked.includes(track.field) || (config.incompatible[track.field] || []).some(field => current.blocked.includes(field))) {
    return {status:'incompatible'};
  }
}
const mutatedNodeIds = [node.id];
const requiredDuration = Math.max(...config.preset.map(track => track.keyframes[track.keyframes.length - 1].time));
for (const track of config.preset) {
  const existing = node.manualKeyframeTracks[track.field];
  const keyframes = track.keyframes.map(frame => ({
    timelinePosition:frame.time, value:{type:'FLOAT',value:frame.value}, easing:{type:frame.easing}
  }));
  node.applyManualKeyframeTrack({type:'PROPERTY',name:track.field}, {
    ...(existing && {id:existing.id,baseValue:existing.baseValue}), keyframes
  });
}
const timeline = node.timelines[0];
if (timeline && timeline.duration < requiredDuration) {
  node.setTimelineDuration(timeline.id, requiredDuration);
  if (!mutatedNodeIds.includes(timeline.id)) mutatedNodeIds.push(timeline.id);
}
const updated = readMotion(node, config, validate);
if (updated.status !== 'ready' || !updated.timeline ||
    updated.timeline.duration + 0.0001 < requiredDuration || !matches(config.preset,updated.tracks)) {
  throw new Error('Figma 尚未确认当前图层的动效结果，请回到画布核对。');
}
return {...updated,applied:true,mutatedNodeIds};`;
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

export function createFigmaMotion({workspaceService,mcp,dataDir}){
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
      return {source,sessionId:captured.sessionId,pageId:captured.pageId,selectionRevision:captured.selectionRevision};
    }
    const linked=parseFigmaTarget(url);
    if(sessionId!==undefined||selectionRevision!==undefined||targetNodeIds!==undefined||
       linked?.nodeId!==nodeId||linked.pageId&&pageId!==undefined&&linked.pageId!==pageId)
      throw fail('Figma 文件或选区已变化，请重新选择图层',409);
    signal?.throwIfAborted();
    return {source,pageId:linked.pageId};
  }

  function summarize(projectId,fileKey,state,scope){
    const basis=identity(state);
    const tracks=state.tracks.length?presetTracks(state.tracks):[];
    const revision=createHash('sha256').update(JSON.stringify([projectId,fileKey,scope,basis])).digest('hex');
    if(revisions.size>=128&&!revisions.has(revision))revisions.delete(revisions.keys().next().value);
    revisions.set(revision,{projectId,fileKey,nodeId:state.id,scope:JSON.stringify(scope),basis});
    const canApply=state.canAnimate&&state.writeCapable&&!state.locked;
    const canSave=state.tracks.length>0&&state.blocked.length===0&&state.styleCount===0;
    const reason=state.locked?'请在 Figma 中解锁选中的图层及其父级。':
      !state.writeCapable?'当前 Figma 会话未开放原生动效写入。':'请选择动效时间轴中的图层。顶层画框请选择其内部元素。';
    const saveReason=state.blocked.length||state.styleCount!==0?'此图层包含当前动效库无法完整收录的轨道或样式。':'此图层尚无可收录的关键帧。';
    return {target:{id:state.id,name:state.name,fileKey,...(scope.source==='bridge'&&scope)},tracks,revision,canApply,canSave,
      ...(!canApply&&{reason}),...(!canSave&&{saveReason})};
  }

  async function run(input,scope,verify,{preset,expected,signal}={}){
    await verify();
    let state;
    try{
      state=await mcp.use({fileKey:input.fileKey,code:motionCode(input.nodeId,scope.pageId,preset,expected),
        description:preset?'在当前核对过的 Figma 图层应用并验证原生动效':'读取当前 Figma 图层的原生动效轨道',
        skillNames:preset?'figma-use,figma-use-motion,figma-generate-design':'figma-use,figma-use-motion',beforeCall:verify,signal});
    }catch(error){
      if(preset&&error.code==='FIGMA_MCP_TOOL_ERROR')throw fail('Figma 尚未确认当前图层的动效结果，请回到画布核对。',502);
      throw error;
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
          !tracksMatch(preset,state.tracks))))throw fail('Figma 尚未确认当前图层的动效结果，请回到画布核对。',502);
    if(!preset)await verify();
    return state;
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
    const scope=await current(projectId,input,signal);
    const verify=async()=>{
      const latest=await current(projectId,input,signal);
      if(JSON.stringify(latest)!==JSON.stringify(scope))throw fail('Figma 文件或选区已变化，请重新选择图层',409);
    };
    if(input.action==='inspect')return summarize(projectId,input.fileKey,await run(input,scope,verify,{signal}),scope);
    const previous=requireRevision(projectId,input,scope);
    if(input.action==='apply'){
      const {presets}=await list(projectId);
      const preset=presets.find(item=>item.id===input.presetId);
      if(!preset)throw fail('此项目未找到相应的动效预设',404);
      const state=await run(input,scope,verify,{preset:preset.tracks,expected:previous.basis,signal});
      return {...summarize(projectId,input.fileKey,state,scope),applied:true,mutatedNodeIds:state.mutatedNodeIds};
    }
    const name=typeof input.name==='string'?input.name.trim():'';
    if(!name||name.length>100)throw fail('请输入 1 至 100 个字符的动效名称');
    const preview=input.preview===undefined?undefined:presetPreview(input.preview);
    const state=await run(input,scope,verify,{signal});
    if(previous.basis!==identity(state))throw fail('Figma 动效轨道已变化，请重新读取。',409);
    const snapshot=summarize(projectId,input.fileKey,state,scope);
    if(!snapshot.canSave)throw fail(snapshot.saveReason,409);
    return {preset:await store.save(projectId,name,snapshot.tracks,preview,verify)};
  }

  return {list,perform};
}
