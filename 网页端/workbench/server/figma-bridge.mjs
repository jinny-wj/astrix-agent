import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import layoutConfig from '../../../packages/astrix-workbench/layout.cjs';
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {figmaRasterDimensions,maxCaptureImageCount,maxCaptureImageTotalBytes,maxCaptureImagePixels,normalizeCaptureImageAsset} from './web-capture-images.mjs';
import {maxCaptureVectors,maxCaptureVectorBytes,maxCaptureVectorTotalBytes,serializeCaptureVector} from '../frontend-tools/web-capture-vector.mjs';
import {createMotionRuntime} from '../figma-plugin-bridge/motion-runtime.mjs';
import {createSvgMarkupValidator} from '../figma-plugin-bridge/svg-validation.mjs';
import {maxChatImageBytes} from './chat-images.mjs';
import {validateFigmaSvg} from './figma-svg-validation.mjs';

const fail=(message,status=400,extra={})=>Object.assign(new Error(message),{status,...extra});
const PREFIX='/__local/figma/bridge/';
const sha=value=>createHash('sha256').update(value).digest('hex');
const clone=value=>JSON.parse(JSON.stringify(value));
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const maxPullBytes=4*1024*1024;
const maxImageFillEncodedBytes=4*Math.ceil(maxChatImageBytes/3);
const maxImageFillPullBytes=maxImageFillEncodedBytes+64*1024;
const maxQueuedImageBytes=8*1024*1024;
const maxQueuedVectorBytes=4*maxCaptureVectorTotalBytes;
const maxSvgImportBytes=3*1024*1024;
const maxSvgImportEncodedBytes=4*Math.ceil(maxSvgImportBytes/3);
const maxSvgImportPullBytes=2*maxSvgImportBytes+64*1024;
const maxQueuedSvgImportBytes=8*1024*1024;
const maxVectorEditableLeaves=512;
const authorshipGeometryType='get-authorship-geometry';
const authorshipViewportType='get-authorship-viewport';
const readMotionType='get-motion',applyMotionType='apply-motion';
const motionTypes=new Set([readMotionType,applyMotionType]);
const replaceImageFillType='replace-image-fill';
const importSvgType='import-svg';
const motionStatuses=new Set(['ready','invalid-target','unavailable','changed-scope','changed','incompatible']);
const motionRuntime=createMotionRuntime();
const maxMotionStateBytes=256*1024;
const maxAuthorshipNodes=120;
const maxAuthorshipAnchors=80;
const maxAuthorshipActivity=60;
const geometryLimit=1e9;
const maxViewportZoom=1000;
const viewportCommandTimeoutMs=2500;
const viewportTrackingLeaseMs=3000;
const viewportPollAfterMs=150;
const binding=(value,field)=>{if(typeof value!=='string'||!/^[-A-Za-z0-9_:]{1,256}$/.test(value))throw fail(field+' 无效');return value;};
const publicBridgeErrorCodes=new Set(['SELECTION_REQUIRED','PAIRING_WRONG_FILE','PAIRING_BINDING_CHANGED']);
const string=(value,field,max=500)=>{if(typeof value!=='string'||!value.trim()||value.length>max||value.includes('\0'))throw fail(field+' 无效');return value;};
const number=(value,name,min,max)=>{if(typeof value!=='number'||!Number.isFinite(value)||value<min||value>max)throw fail(name+' 数值超出范围');return value;};
const isObject=value=>value&&typeof value==='object'&&!Array.isArray(value);
const sourceDir=path.join(layoutConfig.getLayout().webRoot,'figma-plugin-bridge');
const writeTypes=new Set(['create-frame','create-text','create-layout','patch-nodes','set-prototype-link','append-annotation',applyMotionType,replaceImageFillType,importSvgType]);
const manualWriteTypes=new Set(['patch-nodes','set-prototype-link','append-annotation']);
const readTypes=new Set(['read-context','get-node','select-node','export-node','export-schema','get-prototype-links','get-annotations',authorshipGeometryType,authorshipViewportType,readMotionType]);
const safeEqual=(left,right)=>typeof left==='string'&&left.length===right.length&&timingSafeEqual(Buffer.from(left),Buffer.from(right));

export function isFigmaLayerId(value,maxLength=256){
  // Instance sublayers use a composite ID, e.g. I10:20;30:40.
  // File and session identifiers keep their existing stricter grammar.
  return typeof value==='string'&&value.length<=maxLength&&/^(?:[-A-Za-z0-9_:]+|I\d+:\d+(?:;I?\d+:\d+)+)$/.test(value);
}
function layerId(value,field){
  if(!isFigmaLayerId(value))throw fail(field+' 无效');
  return value;
}

function scopedSingleNode(command,selection){
  if(!selection||selection.selectionTruncated||selection.nodes.length!==1||
    selection.revision!==command.selectionRevision||selection.pageId!==command.pageId)return;
  const [node]=selection.nodes;
  if(node.id===command.nodeId&&node.type===command.expectedType)return node;
}

function motionContextMatches(command,selection){
  return scopedSingleNode(command,selection)?.supports?.motion===true;
}

function validImageFillIndices(indices){
  return Array.isArray(indices)&&indices.length>=1&&indices.length<=100&&indices.every((index,i)=>
    Number.isSafeInteger(index)&&index>=0&&index<=1023&&(!i||index>indices[i-1]));
}

function normalizeReplaceImageAsset(value){
  if(!isObject(value)||typeof value.base64!=='string'||!value.base64)
    throw fail('需要来自本地附件的有效图片');
  if(value.base64.length>maxImageFillEncodedBytes)throw fail('替换图片不能超过 3 MB',413);
  const raw=Buffer.from(value.base64,'base64');
  if(raw.length>maxChatImageBytes)throw fail('替换图片不能超过 3 MB',413);
  if(!raw.length||raw.toString('base64')!==value.base64)throw fail('替换图片编码无效');
  const dimensions=figmaRasterDimensions(raw,value.contentType);
  if(!dimensions)throw fail('Figma Bridge 需要格式有效的 PNG、JPEG 或 GIF 图片',415);
  if(dimensions.width>4096||dimensions.height>4096)throw fail('Figma 图片宽高不能超过 4096 像素',413);
  return {asset:{id:sha(raw),contentType:value.contentType,...dimensions,base64:value.base64},imageBytes:raw.length};
}

function imageFillContextMatches(command,selection){
  const node=scopedSingleNode(command,selection);
  return node?.supports?.imageFill===true&&node.locked!==true&&
    validImageFillIndices(node.imageFillIndices)&&node.imageFillIndices.includes(command.fillIndex);
}

function normalizeImageFillCommand(input,session,command){
  const {selection}=session,[node]=selection.nodes;
  if(input.sessionId!==session.sessionId||!Number.isSafeInteger(input.selectionRevision)||
    !Array.isArray(input.targetNodeIds)||input.targetNodeIds.length!==1||input.targetNodeIds[0]!==input.nodeId)
    throw fail('替换图片需要明确的 Figma 插件会话和唯一选区',409);
  command.nodeId=layerId(input.nodeId,'图片图层');
  command.pageId=binding(input.pageId,'页面');
  command.selectionRevision=input.selectionRevision;
  command.expectedType=node?.type;
  const scoped=scopedSingleNode(command,selection);
  if(scoped?.supports?.imageFill!==true||scoped.locked===true||!validImageFillIndices(scoped.imageFillIndices))
    throw fail('当前选区已变化，或当前图层没有可替换的图片填充',409);
  if(input.fillIndex===undefined&&scoped.imageFillIndices.length!==1)
    throw fail('当前图层有多个图片填充，请指明要替换的填充序号',409);
  command.fillIndex=input.fillIndex===undefined?scoped.imageFillIndices[0]:input.fillIndex;
  if(!imageFillContextMatches(command,selection))throw fail('所选图片填充已变化或序号无效',409);
  const {asset,imageBytes}=normalizeReplaceImageAsset(input.imageAsset);
  command.imageAsset=asset;
  return {id:asset.id,imageBytes};
}

function verifiedImageFillReceipt(record,result){
  const {command,imageFillAsset}=record,{data,changedNodeIds,selectionRevisionAfter}=result,content=data?.content;
  const invalid=()=>fail('Figma 图片替换回执无效或与原选区不符',409);
  if(!record.leasedUntil)throw invalid();
  const receipt={id:result.id,ok:result.ok,fileKey:command.fileKey,sessionId:command.sessionId,changedNodeIds:[],
    ...(typeof result.message==='string'&&{message:result.message.slice(0,500)})};
  if(!result.ok){
    if(data!==undefined||changedNodeIds.length||selectionRevisionAfter!==undefined)throw invalid();
    return receipt;
  }
  if(result.nodeId!==command.nodeId||result.pageId!==command.pageId||result.selectionRevision!==command.selectionRevision||
    data?.nodeId!==command.nodeId||data.format!=='IMAGE_FILL'||data.encoding!=='json'||data.mimeType!=='application/json'||
    !isObject(content)||content.id!==command.nodeId||content.type!==command.expectedType||typeof content.name!=='string'||
    content.name.length>200||content.fillIndex!==command.fillIndex||content.assetId!==imageFillAsset.id||
    content.bytesVerified!==true||typeof content.changed!=='boolean'||typeof content.imageHash!=='string'||
    !content.imageHash.trim()||content.imageHash.length>256||!['FILL','FIT','CROP','TILE'].includes(content.scaleMode))
    throw invalid();
  if(content.changed
    ? changedNodeIds.length!==1||changedNodeIds[0]!==command.nodeId||selectionRevisionAfter!==undefined&&
      (!Number.isSafeInteger(selectionRevisionAfter)||selectionRevisionAfter<command.selectionRevision||
        selectionRevisionAfter-command.selectionRevision>1)
    : changedNodeIds.length||selectionRevisionAfter!==undefined)throw invalid();
  const {id,type,name,fillIndex,imageHash,scaleMode,changed,assetId,bytesVerified}=content;
  return {...receipt,nodeId:command.nodeId,pageId:command.pageId,selectionRevision:command.selectionRevision,changedNodeIds,
    ...(selectionRevisionAfter!==undefined&&{selectionRevisionAfter}),
    data:{nodeId:id,format:'IMAGE_FILL',encoding:'json',mimeType:'application/json',
      content:{id,type,name,fillIndex,imageHash,scaleMode,changed,assetId,bytesVerified}}};
}

function svgImportContextMatches(command,selection){
  if(!selection||selection.supportsSvgImport!==true||selection.selectionTruncated||
    selection.revision!==command.selectionRevision||selection.pageId!==command.pageId||
    selection.nodes.length!==command.targetNodeIds.length)return false;
  const selected=new Set(command.targetNodeIds);
  if(!selection.nodes.every(node=>selected.has(node.id)))return false;
  const [parent]=selection.nodes;
  return command.parentId===undefined||
    (selection.nodes.length===1&&parent.id===command.parentId&&parent.type==='FRAME'&&parent.locked!==true);
}

function normalizeSvgImport(input,session,command){
  const {selection}=session;
  if(input.sessionId!==session.sessionId||!Array.isArray(input.targetNodeIds)||input.targetNodeIds.length>100)
    throw fail('导入 SVG 需要明确的 Figma 插件会话和完整选区',409);
  command.pageId=binding(input.pageId,'页面');
  command.targetNodeIds=input.targetNodeIds.map(id=>layerId(id,'图层'));
  if(new Set(command.targetNodeIds).size!==command.targetNodeIds.length)throw fail('SVG 导入选区包含重复图层');
  if(input.parentId!==undefined)command.parentId=layerId(input.parentId,'父级画框');
  if(!svgImportContextMatches(command,selection))
    throw fail('Figma 页面或选区已变化，或当前插件未开放 SVG 导入',409);
  const asset=input.svgAsset;
  if(!isObject(asset)||typeof asset.base64!=='string'||!asset.base64||
    Object.keys(asset).some(key=>key!=='base64'&&key!=='name'))throw fail('请选择本项目已上传的 SVG 附件');
  if(asset.base64.length>maxSvgImportEncodedBytes)throw fail('单张 SVG 不能超过 3 MB',413);
  const raw=Buffer.from(asset.base64,'base64');
  if(!raw.length||raw.toString('base64')!==asset.base64)throw fail('SVG 附件编码无效');
  const markup=validateFigmaSvg(raw);
  command.name=asset.name===undefined?'SVG':string(asset.name,'SVG 附件名称',180).trim();
  command.vectorAsset={id:sha(raw),markup};
  return {id:command.vectorAsset.id,queuedBytes:bytes(command.vectorAsset)};
}

function verifiedSvgImportReceipt(record,result){
  const {command,svgImportAsset}=record,{data,changedNodeIds,selectionRevisionAfter}=result,content=data?.content;
  const invalid=()=>fail('Figma SVG 导入回执无效或与目标画布不符',409);
  if(!record.leasedUntil)throw invalid();
  const receipt={id:result.id,ok:result.ok,fileKey:command.fileKey,sessionId:command.sessionId,changedNodeIds:[],
    ...(typeof result.message==='string'&&{message:result.message.slice(0,500)})};
  if(!result.ok){
    if(data!==undefined||changedNodeIds.length||selectionRevisionAfter!==undefined)throw invalid();
    return receipt;
  }
  const id=result.nodeId;
  if(!isFigmaLayerId(id)||id===command.pageId||command.targetNodeIds.includes(id)||
    result.pageId!==command.pageId||result.selectionRevision!==command.selectionRevision||
    changedNodeIds.length!==1||changedNodeIds[0]!==id||
    (selectionRevisionAfter!==undefined&&selectionRevisionAfter!==command.selectionRevision+1)||
    data?.nodeId!==id||data.format!=='SVG_IMPORT'||data.encoding!=='json'||data.mimeType!=='application/json'||
    !isObject(content)||content.id!==id||content.type!=='FRAME'||content.name!==command.name||
    content.pageId!==command.pageId||content.parentId!==(command.parentId||command.pageId)||
    content.assetId!==svgImportAsset.id||!Number.isSafeInteger(content.vectorCount)||
    content.vectorCount<1||content.vectorCount>12000||
    !['width','height'].every(edge=>Number.isFinite(content[edge])&&content[edge]>0&&content[edge]<=100000))
    throw invalid();
  const {name,type,pageId,parentId,width,height,vectorCount,assetId}=content;
  return {...receipt,nodeId:id,pageId,selectionRevision:command.selectionRevision,changedNodeIds,
    ...(selectionRevisionAfter!==undefined&&{selectionRevisionAfter}),
    data:{nodeId:id,format:'SVG_IMPORT',encoding:'json',mimeType:'application/json',
      content:{id,name,type,pageId,parentId,width,height,vectorCount,assetId}}};
}

function normalizeMotionCommand(input,session,command){
  const {selection}=session;
  if(input.sessionId!==session.sessionId||!Number.isSafeInteger(input.selectionRevision)||
    !Array.isArray(input.targetNodeIds)||input.targetNodeIds.length!==1||input.targetNodeIds[0]!==input.nodeId)
    throw fail('动效需要明确的 Figma 插件会话和唯一选区',409);
  command.nodeId=layerId(input.nodeId,'动效图层');
  command.pageId=binding(input.pageId,'页面');
  command.selectionRevision=input.selectionRevision;
  command.expectedType=selection.nodes[0]?.type;
  if(!motionContextMatches(command,selection))
    throw fail('Figma 动效选区已变化，或当前图层未开放插件动效',409);
  if(command.type===applyMotionType){
    if(selection.nodes[0].locked===true)throw fail('请在 Figma 解锁当前图层后再应用动效',409);
    command.preset=motionRuntime.presetTracks(input.preset);
    if(!command.preset)throw fail('动效预设轨道无效');
    if(typeof input.expected!=='string'||!input.expected.trim()||
      Buffer.byteLength(input.expected)>maxMotionStateBytes)throw fail('请重新读取当前 Figma 动效轨道');
    command.expected=input.expected;
  }
}

function assertMotionReceipt(record,result){
  const {command}=record,{data,changedNodeIds,selectionRevisionAfter}=result,content=data?.content;
  const invalid=()=>fail('Figma 动效回执无效或与原选区不符',409);
  if(!record.leasedUntil)throw invalid();
  if(!result.ok){
    if(data!==undefined||changedNodeIds.length||selectionRevisionAfter!==undefined)throw invalid();
    return;
  }
  if(result.selectionRevision!==command.selectionRevision||result.nodeId!==command.nodeId||result.pageId!==command.pageId||
    data?.nodeId!==command.nodeId||data.encoding!=='json'||data.mimeType!=='application/json'||
    !isObject(content)||!motionStatuses.has(content.status)||bytes(content)>maxMotionStateBytes)
    throw invalid();
  const wrote=command.type===applyMotionType&&content.status==='ready';
  if(!wrote){
    if(changedNodeIds.length||selectionRevisionAfter!==undefined||
      content.applied!==undefined||content.mutatedNodeIds!==undefined)throw invalid();
  }
  if(content.status!=='ready')return;
  const {tracks,trackIdentity,blocked,timeline}=content;
  if(content.id!==command.nodeId||content.type!==command.expectedType||typeof content.name!=='string'||content.name.length>200||
    (content.parentId!==null&&!isFigmaLayerId(content.parentId))||!Array.isArray(tracks)||
    tracks.length>0&&!motionRuntime.presetTracks(tracks)||!Array.isArray(trackIdentity)||trackIdentity.length!==tracks.length||
    !Array.isArray(blocked)||!blocked.every(field=>typeof field==='string')||!Number.isSafeInteger(content.styleCount)||
    ['canAnimate','locked','writeCapable'].some(key=>typeof content[key]!=='boolean')||
    (timeline!==null&&(!isObject(timeline)||typeof timeline.id!=='string'||!timeline.id||
      !Number.isFinite(timeline.duration)||timeline.duration<0)))throw invalid();
  if(!wrote)return;
  const ids=content.mutatedNodeIds;
  const duration=Math.max(...command.preset.map(track=>track.keyframes.at(-1).time));
  if(content.applied!==true||!content.canAnimate||content.locked||!content.writeCapable||
    changedNodeIds.length!==1||changedNodeIds[0]!==command.nodeId||
    (selectionRevisionAfter!==undefined&&(!Number.isSafeInteger(selectionRevisionAfter)||
      selectionRevisionAfter<command.selectionRevision||selectionRevisionAfter-command.selectionRevision>1))||
    !Array.isArray(ids)||ids.length<1||ids.length>2||ids[0]!==command.nodeId||
    !timeline||timeline.duration+0.0001<duration||
    (ids.length===2&&(ids[1]!==timeline.id||ids[1]===command.nodeId))||
    !motionRuntime.tracksMatch(command.preset,tracks))throw invalid();
}

function authorshipContextMatches(command,selection){
  if(!selection||selection.supportsAuthorshipGeometry!==true||command.pageId!==selection.pageId||
    command.includeActivity===true&&selection.supportsAuthorshipActivity!==true||
    command.selectionRevision!==selection.revision)return false;
  if(command.scope==='page')return true;
  const ids=command.selectionNodeIds;
  return !selection.selectionTruncated&&ids.length===selection.nodes.length&&selection.nodes.every(node=>ids.includes(node.id));
}

function normalizeAuthorshipGeometry(input,session,command){
  const {selection}=session;
  if(selection.supportsAuthorshipGeometry!==true)
    throw fail('请在当前 Figma 稿件重新运行支持 AI 热区的 Astrix Bridge',409);
  if(!['page','selection'].includes(input.scope)||!Array.isArray(input.nodeIds)||input.nodeIds.length>maxAuthorshipNodes)
    throw fail('AI 热区范围无效，最多读取 120 个已确认图层');
  if(input.sessionId!==session.sessionId||!Number.isSafeInteger(input.selectionRevision))
    throw fail('AI 热区需要明确的 Figma 插件会话与选区版本',409);
  command.pageId=layerId(input.pageId,'页面');
  command.selectionRevision=input.selectionRevision;
  command.scope=input.scope;
  if(input.includeActivity!==undefined&&typeof input.includeActivity!=='boolean')throw fail('AI 热区活动范围无效');
  if(input.includeActivity===true){
    if(selection.supportsAuthorshipActivity!==true)throw fail('请重新运行支持作图活动的 Astrix Bridge',409);
    command.includeActivity=true;
  }
  command.nodeIds=input.nodeIds.map(id=>layerId(id,'图层'));
  if(new Set(command.nodeIds).size!==command.nodeIds.length)throw fail('AI 热区读取列表有重复图层');
  if(command.scope==='selection'){
    if(selection.selectionTruncated||!selection.nodes.length)throw fail('请选择可完整读取的 Figma 选区',409);
    command.selectionNodeIds=selection.nodes.map(node=>node.id);
  }
  if(!authorshipContextMatches(command,selection))throw fail('Figma 页面或选区已变化，请重新读取 AI 热区',409);
}

function validGeometryBox(box){
  return isObject(box)&&[box.x,box.y,box.width,box.height].every(Number.isFinite)&&
    box.x>=-geometryLimit&&box.y>=-geometryLimit&&box.width>=0&&box.height>=0&&
    box.x+box.width<=geometryLimit&&box.y+box.height<=geometryLimit;
}

function assertAuthorshipGeometryReceipt(command,result){
  const invalid=()=>fail('Figma 热区几何回执无效或与请求不符',409);
  if(result.changedNodeIds.length)throw invalid();
  if(!result.ok)return;
  const {data}=result,content=data?.content;
  if(result.selectionRevision!==command.selectionRevision||data?.format!=='AUTHORSHIP_GEOMETRY'||
    !isObject(content)||content.pageId!==command.pageId||typeof content.pageName!=='string'||
    !content.pageName.trim()||content.pageName.length>200||content.pageName.includes('\0')||
    !Array.isArray(content.anchors)||content.anchors.length>maxAuthorshipAnchors||
    !Array.isArray(content.nodes)||content.nodes.length>command.nodeIds.length||typeof content.truncated!=='boolean')
    throw invalid();
  function validRows(rows,allowed){
    const seen=new Set();
    return rows.every(row=>{
      if(!validGeometryBox(row)||!isFigmaLayerId(row.id)||typeof row.name!=='string'||
        !row.name.trim()||row.name.length>200||row.name.includes('\0')||seen.has(row.id)||allowed&&!allowed.includes(row.id))return false;
      seen.add(row.id);
      return true;
    });
  }
  if(!validRows(content.anchors,command.selectionNodeIds)||!validRows(content.nodes,command.nodeIds))throw invalid();
  const {activity,bounds}=content;
  if(command.includeActivity===true){
    if(!Array.isArray(activity)||activity.length>maxAuthorshipActivity||!validRows(activity))throw invalid();
  }else if(Object.hasOwn(content,'activity'))throw invalid();
  const rows=[...content.anchors,...content.nodes,...(activity||[])];
  if(!rows.length){
    if(bounds!==null)throw invalid();
    return;
  }
  const left=Math.min(...rows.map(row=>row.x)),top=Math.min(...rows.map(row=>row.y));
  const right=Math.max(...rows.map(row=>row.x+row.width)),bottom=Math.max(...rows.map(row=>row.y+row.height));
  if(!isObject(bounds)||bounds.x!==left||bounds.y!==top||bounds.width!==right-left||bounds.height!==bottom-top)throw invalid();
}

function viewportContextMatches(command,selection){
  return selection?.supportsAuthorshipViewport===true&&selection.pageId===command.pageId;
}

function normalizeAuthorshipViewport(input,session,command){
  if(session.selection.supportsAuthorshipViewport!==true)
    throw fail('请在当前 Figma 稿件重新运行支持视口定位的 Astrix Bridge',409);
  if(input.sessionId!==session.sessionId)throw fail('视口定位需要明确的 Figma 插件会话',409);
  command.pageId=layerId(input.pageId,'页面');
  if(!viewportContextMatches(command,session.selection))throw fail('Figma 当前页面已变化，请重新读取视口',409);
}

function assertAuthorshipViewportReceipt(record,result){
  const {command,createdAt}=record;
  const invalid=()=>fail('Figma 视口回执无效或与当前页面不符',409);
  if(result.changedNodeIds.length)throw invalid();
  if(!result.ok){
    if(result.data!==undefined)throw invalid();
    return;
  }
  const {data}=result,content=data?.content;
  const validPoint=point=>isObject(point)&&Object.keys(point).length===2&&
    [point.x,point.y].every(value=>Number.isFinite(value)&&Math.abs(value)<=geometryLimit);
  const hasSampleTime=isObject(content)&&Object.hasOwn(content,'sampledAt');
  if(data?.format!=='AUTHORSHIP_VIEWPORT'||data.mimeType!=='application/json'||data.encoding!=='json'||
    !isObject(content)||Object.keys(content).length!==(hasSampleTime?6:5)||content.pageId!==command.pageId||
    (hasSampleTime&&(!Number.isSafeInteger(content.sampledAt)||content.sampledAt<=0||
      content.sampledAt<createdAt-1000||content.sampledAt>Date.now()+1000))||
    !Number.isFinite(content.zoom)||content.zoom<=0||content.zoom>maxViewportZoom||
    !validGeometryBox(content.bounds)||Object.keys(content.bounds).length!==4||
    content.bounds.width<=0||content.bounds.height<=0||
    !validPoint(content.windowSpace)||!validPoint(content.canvasSpace))throw invalid();
}

function assertPatchReceipt(command,result){
  const targets=new Map(command.targets.map(target=>[target.nodeId,target.patches.map(patch=>patch.kind)]));
  const rows=result.nodeResults;
  if(result.changedNodeIds.some(id=>!targets.has(id))||
    Array.isArray(rows)&&rows.some(row=>!targets.has(row?.nodeId)))
    throw fail('回执包含目标之外的图层',403);
  const actual=result.actualChangedNodeIds;
  if(actual!==undefined&&(!result.ok||command.executionMode!=='atomic'||result.executionMode!=='atomic'||
    (command.pageId!==undefined&&result.pageId!==command.pageId)||!Array.isArray(actual)||
    actual.length>result.changedNodeIds.length||new Set(actual).size!==actual.length||actual.some(id=>!result.changedNodeIds.includes(id))))
    throw fail('Figma 实际变更回执与当前页面或图层不符',409);
  if(!result.ok)return;
  const changed=new Set(result.changedNodeIds);
  if(changed.size!==targets.size||changed.size!==result.changedNodeIds.length||
    !Array.isArray(rows)||rows.length!==targets.size||new Set(rows.map(row=>row.nodeId)).size!==targets.size||
    result.failedCount!==0||result.succeededCount!==targets.size||result.partial!==false||
    rows.some(row=>{
      const expected=targets.get(row.nodeId);
      return row.ok!==true||row.status!=='success'||row.patchCount!==expected.length||
        !Array.isArray(row.changedPatchKinds)||row.changedPatchKinds.length!==expected.length||
        expected.some((kind,index)=>row.changedPatchKinds[index]!==kind);
    }))throw fail('Figma 修改回执未确认全部图层和修改项',409);
}

function manualWriteNodes(command,result){
  if(!result.ok||!result.changedNodeIds.length)return [];
  if(command.type==='patch-nodes'){
    // Earlier Bridge versions report assignments even when the value was
    // already set. Only the newer before/after receipt establishes a change.
    if(!Array.isArray(result.actualChangedNodeIds))return [];
    const changed=new Set(result.changedNodeIds),nameById=new Map(result.nodeResults.map(row=>[row.nodeId,row.nodeName]));
    return result.actualChangedNodeIds.filter(id=>changed.has(id)).map(id=>manualWriteNode(id,nameById.get(id)));
  }
  const {source,changed}=result.data.content;
  return changed?[manualWriteNode(source.id,source.name)]:[];
}

function manualWriteNode(id,name){
  const label=typeof name==='string'?name.replace(/\0/g,'').trim().slice(0,200):'';
  return {id,...(label&&{name:label})};
}

export function normalizeAnnotationLabel(value){
  const label=typeof value==='string'?value.replace(/\r\n?/g,'\n').trim():'';
  if(!label||label.length>500||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(label))
    throw fail('请输入不超过 500 字符的纯文本标注');
  return label;
}

function normalizeAnnotationCommand(input,selection,command){
  const [source]=selection.nodes;
  if(selection.selectionTruncated||selection.nodes.length!==1||source?.id!==input.nodeId||
    selection.pageId!==input.pageId||selection.revision!==input.selectionRevision)
    throw fail('Figma 标注选区或页面已变化，请只选中一个图层后重试',409);
  if(source.supports?.annotations!==true)
    throw fail('当前图层未提供原生标注能力，请检查并重新打开 Figma 写入插件',409);
  command.nodeId=layerId(input.nodeId,'标注图层');
  command.pageId=binding(input.pageId,'页面');
  command.selectionRevision=selection.revision;
  if(command.type==='append-annotation'){
    if(source.locked)throw fail('图层已锁定，请在 Figma 解锁后再添加标注',409);
    command.label=normalizeAnnotationLabel(input.label);
  }
}

function validAnnotationPreview(note){
  return isObject(note)&&typeof note.label==='string'&&note.label.length<=500&&
    typeof note.labelMarkdown==='string'&&note.labelMarkdown.length<=500&&
    typeof note.categoryId==='string'&&note.categoryId.length<=256&&
    Number.isSafeInteger(note.propertyCount)&&note.propertyCount>=0&&note.propertyCount<=100;
}

function assertAnnotationReceipt(command,result){
  const {data}=result,content=data?.content;
  if(data?.format!=='ANNOTATIONS'||data.encoding!=='json'||data.mimeType!=='application/json'||
    content?.source?.id!==command.nodeId||result.nodeId!==command.nodeId||content.pageId!==command.pageId)
    throw fail('Figma 标注回执与目标图层或页面不符',409);
  if(!Array.isArray(content.annotations)||content.annotations.length>20||!content.annotations.every(validAnnotationPreview)||
    !Number.isSafeInteger(content.total)||content.total<content.annotations.length||
    typeof content.truncated!=='boolean'||content.total>content.annotations.length&&!content.truncated)
    throw fail('Figma 标注列表回执无效',409);
  if(command.type==='get-annotations'){
    if(result.changedNodeIds.length)throw fail('Figma 标注读取回执包含意外写入',409);
    return;
  }
  if(!validAnnotationPreview(content.annotation)||content.annotation.label!==command.label||!content.total||
    typeof content.changed!=='boolean'||result.changedNodeIds.length!==Number(content.changed)||
    content.changed&&result.changedNodeIds[0]!==command.nodeId)
    throw fail('Figma 标注写入回执与请求不符',409);
}

export const prototypeActionKinds=Object.freeze(['NAVIGATE','OVERLAY','BACK']);

function prototypeActionDescriptor(action,destinationId){
  if(!prototypeActionKinds.includes(action))throw fail('原型点击动作无效');
  if(action==='BACK'){
    if(destinationId!==undefined)throw fail('返回动作不接受目标画框');
    return {action};
  }
  return {action,destinationId:layerId(destinationId,'目标画框')};
}

function expectedPrototypeAction(value){
  if(value===null)return null;
  if(!isObject(value)||Object.keys(value).some(key=>!['action','destinationId'].includes(key)))
    throw fail('当前原型点击动作无效');
  return prototypeActionDescriptor(value.action,value.destinationId);
}

export function normalizePrototypeLink(input){
  const hasAction=Object.hasOwn(input,'action'),hasExpected=Object.hasOwn(input,'expectedClickAction');
  const hasLegacy=Object.hasOwn(input,'expectedClickDestinationId');
  const target=prototypeActionDescriptor(hasAction?input.action:'NAVIGATE',input.destinationId);
  if(hasLegacy&&(hasExpected||target.action!=='NAVIGATE'))throw fail('请用当前点击动作确认替换');
  const legacy=input.expectedClickDestinationId;
  const expected=hasExpected?expectedPrototypeAction(input.expectedClickAction):
    hasLegacy?(legacy===null?null:prototypeActionDescriptor('NAVIGATE',legacy)):undefined;
  return {target,expected,extended:hasAction||hasExpected};
}

export function samePrototypeAction(left,right){
  if(!left||!right)return left===right;
  return left.action===right.action&&left.destinationId===right.destinationId;
}

export function readSimplePrototypeAction(click){
  return prototypeActionDescriptor(Object.hasOwn(click,'action')?click.action:'NAVIGATE',click.destinationId);
}

function normalizePrototypeCommand(input,selection,command){
  const [source]=selection.nodes;
  if(selection.selectionTruncated||selection.nodes.length!==1||source?.id!==input.nodeId||
    selection.pageId!==input.pageId||selection.revision!==input.selectionRevision)
    throw fail('Figma 原型选区或页面已变化，请只选中一个触发图层后重试',409);
  if(source.supports?.prototype!==true)throw fail('当前图层未提供原型能力，请检查并重新打开 Figma 写入插件',409);
  command.nodeId=layerId(input.nodeId,'触发图层');
  command.pageId=binding(input.pageId,'页面');
  command.selectionRevision=selection.revision;
  if(command.type==='get-prototype-links'){
    if(input.destinationName!==undefined)command.destinationName=string(input.destinationName,'画框名称',200);
    return;
  }
  const {target,expected,extended}=normalizePrototypeLink(input);
  if(extended&&source.supports?.prototypeActions!==true)
    throw fail('当前 Figma 插件只支持旧版跳转，请重新打开更新后的 Bridge 插件',409);
  if(command.nodeId===target.destinationId)throw fail('触发图层和目标画框不能相同');
  if(extended)command.action=target.action;
  if(target.destinationId!==undefined)command.destinationId=target.destinationId;
  if(Object.hasOwn(input,'expectedClickAction'))command.expectedClickAction=expected;
  if(Object.hasOwn(input,'expectedClickDestinationId')){
    command.expectedClickDestinationId=expected?.destinationId??null;
  }
}

function assertPrototypeReceipt(command,result){
  const data=result.data,content=data?.content;
  if(data?.format!=='PROTOTYPE_LINKS'||content?.source?.id!==command.nodeId||
    result.nodeId!==command.nodeId||content.pageId!==command.pageId)throw fail('Figma 原型回执与目标图层或页面不符',409);
  if(command.type==='get-prototype-links'){
    if(result.changedNodeIds.length||!Array.isArray(content.frames)||content.frames.length>100||
      !Array.isArray(content.reactions)||content.reactions.length>40||
      !['none','simple','complex'].includes(content.click?.kind)||
      content.frames.some(frame=>frame?.type!=='FRAME'||typeof frame.id!=='string'||typeof frame.name!=='string'))
      throw fail('Figma 原型读取回执无效',409);
    if(content.click.kind==='simple'){
      try{readSimplePrototypeAction(content.click);}catch{throw fail('Figma 原型读取回执无效',409);}
    }
    return;
  }
  const {target,expected,extended}=normalizePrototypeLink(command);
  let previous;
  try{
    if(Object.hasOwn(content,'previousClickAction'))previous=expectedPrototypeAction(content.previousClickAction);
    else if(!extended)previous=content.previousDestinationId===null?null:
      prototypeActionDescriptor('NAVIGATE',content.previousDestinationId);
  }catch{throw fail('Figma 原型写入回执缺少已核对的动作',409);}
  const askedPrevious=expected===undefined?previous===null||samePrototypeAction(previous,target):samePrototypeAction(previous,expected);
  const hasDestination=target.action==='BACK'?content.destination===null:
    content.destination?.id===target.destinationId&&content.destination.type==='FRAME';
  const action=extended||Object.hasOwn(content,'action')?content.action:'NAVIGATE';
  if(!hasDestination||action!==target.action||content.trigger!=='ON_CLICK'||
    content.navigation!==(target.action==='BACK'?null:target.action)||!askedPrevious||
    content.previousDestinationId!==(previous?.destinationId??null)||
    content.changed!==!samePrototypeAction(previous,target)||
    result.changedNodeIds.length!==(content.changed?1:0)||
    content.changed&&result.changedNodeIds[0]!==command.nodeId)throw fail('Figma 原型写入回执缺少已核对的动作',409);
}

function color(value){if(!isObject(value))throw fail('颜色无效');return {r:number(value.r,'r',0,1),g:number(value.g,'g',0,1),b:number(value.b,'b',0,1),a:value.a===undefined?1:number(value.a,'a',0,1)};}
function axis(value){if(value===undefined)return undefined;if(!isObject(value)||!['absolute','delta'].includes(value.mode))throw fail('尺寸/位置需 absolute 或 delta');return {mode:value.mode,value:number(value.value,'尺寸/位置',-1e7,1e7)};}
function patch(value){
  if(!isObject(value))throw fail('修改参数无效');
  switch(value.kind){
    case 'replace-text':if(typeof value.value!=='string'||value.value.length>20000)throw fail('文本过长或无效');return {kind:value.kind,value:value.value};
    case 'set-fill-color':return {kind:value.kind,color:color(value.color)};
    case 'set-opacity':return {kind:value.kind,value:number(value.value,'透明度',0,1)};
    case 'resize':case 'move':{const names=value.kind==='resize'?['width','height']:['x','y'],out={kind:value.kind};for(const name of names)if(value[name]!==undefined)out[name]=axis(value[name]);if(Object.keys(out).length===1)throw fail('没有尺寸/位置修改');return out;}
    case 'scale':return {kind:value.kind,factor:number(value.factor,'缩放',.05,20)};
    case 'set-visible':if(typeof value.value!=='boolean')throw fail('显隐需布尔值');return {kind:value.kind,value:value.value};
    case 'rename':return {kind:value.kind,value:string(value.value,'名称')};
    case 'set-font-size':case 'set-line-height':return {kind:value.kind,value:number(value.value,'文字尺寸',1,10000)};
    case 'set-corner-radius':return {kind:value.kind,value:number(value.value,'圆角',0,10000)};
    case 'set-image-mode':if(!['FIT','FILL'].includes(value.value))throw fail('图片模式无效');return {kind:value.kind,value:value.value};
    case 'set-image-filter':if(!['exposure','contrast','saturation','temperature'].includes(value.filter))throw fail('图片滤镜无效');return {kind:value.kind,filter:value.filter,value:number(value.value,'图片滤镜',-1,1)};
    case 'set-layout-spacing':if(!['itemSpacing','paddingTop','paddingRight','paddingBottom','paddingLeft'].includes(value.property))throw fail('布局属性无效');return {kind:value.kind,property:value.property,value:number(value.value,'布局间距',0,10000)};
    default:throw fail('不支持的修改类型');
  }
}

export function normalizeLayoutNodes(values,{allowVectors=false}={}){
  if(!Array.isArray(values)||values.length<1||values.length>80)throw fail('设计布局需要 1–80 个图层');
  const depths=[];
  let vectorCount=0,vectorBytes=0;
  return values.map((value,index)=>{
    if(!isObject(value)||!['FRAME','RECTANGLE','TEXT'].includes(value.type))throw fail('布局仅支持画框、矩形和文字');
    if(Object.hasOwn(value,'vectorSvg')||Object.hasOwn(value,'vectorId')||!allowVectors&&Object.hasOwn(value,'vector'))
      throw fail('只有已核对的网页捕获可以导入矢量图层',403);
    const {type,parentIndex}=value;
    if(index===0&&(type!=='FRAME'||parentIndex!==undefined))throw fail('布局的第一项必须是根画框');
    if(index>0&&(!Number.isInteger(parentIndex)||parentIndex<0||parentIndex>=index||values[parentIndex].type!=='FRAME'))throw fail('子图层需要指向前面的画框');
    if(index>0&&values[parentIndex].vector!==undefined)throw fail('SVG 图层不能作为网页布局的父容器');
    depths[index]=index===0?1:depths[parentIndex]+1;
    if(depths[index]>8)throw fail('布局画框嵌套过深');
    const node={type,name:string(value.name,'图层名称',200),x:number(value.x??0,'X',-100000,100000),y:number(value.y??0,'Y',-100000,100000)};
    if(index>0)node.parentIndex=parentIndex;
    if(type!=='TEXT'||value.width!==undefined||value.height!==undefined){
      node.width=number(value.width,'宽度',0.01,100000);
      node.height=number(value.height,'高度',0.01,100000);
    }
    if(value.fill!==undefined)node.fill=color(value.fill);
    if(value.imageId!==undefined||value.imageScaleMode!==undefined){
      if(type!=='RECTANGLE'||value.fill!==undefined||typeof value.imageId!=='string'||!/^[a-f0-9]{64}$/.test(value.imageId)||
        !['FIT','FILL'].includes(value.imageScaleMode))throw fail('网页图片必须是具有有效图片填充的矩形');
      node.imageId=value.imageId;
      node.imageScaleMode=value.imageScaleMode;
    }
    if(value.cornerRadius!==undefined){
      if(type==='TEXT')throw fail('文字图层无法设置圆角');
      node.cornerRadius=number(value.cornerRadius,'圆角',0,10000);
    }
    if(value.clipsContent!==undefined){
      if(type!=='FRAME'||typeof value.clipsContent!=='boolean')throw fail('只有画框可裁剪内部内容');
      node.clipsContent=value.clipsContent;
    }
    if(type==='TEXT'){
      if(typeof value.characters!=='string'||value.characters.length>2000||value.characters.includes('\0'))throw fail('文字内容无效或过长');
      node.characters=value.characters;
      node.fontSize=number(value.fontSize??16,'字号',1,1000);
      if(value.fontWeight!==undefined){
        if(!['regular','medium','semibold','bold'].includes(value.fontWeight))throw fail('不支持该文字字重');
        node.fontWeight=value.fontWeight;
      }
    }
    if(value.layout!==undefined||value.gap!==undefined||value.padding!==undefined){
      if(type!=='FRAME'||!['horizontal','vertical'].includes(value.layout))throw fail('自动布局只可应用于画框');
      node.layout=value.layout;
      node.gap=number(value.gap??0,'间距',0,10000);
      node.padding=number(value.padding??0,'内边距',0,10000);
    }
    if(Object.hasOwn(value,'vector')){
      if(type!=='FRAME'||node.layout!==undefined||value.imageId!==undefined||value.characters!==undefined)
        throw fail('网页 SVG 必须为独立的矢量画框');
      if(++vectorCount>maxCaptureVectors)throw fail('每次最多导入 12 个网页 SVG',413);
      let markup;
      try{markup=serializeCaptureVector(value.vector,{width:node.width,height:node.height});}
      catch{throw fail('网页 SVG 包含不支持的矢量数据');}
      const size=Buffer.byteLength(markup);
      vectorBytes+=size;
      if(size>maxCaptureVectorBytes||vectorBytes>maxCaptureVectorTotalBytes)throw fail('网页 SVG 超出大小限制',413);
      delete node.fill;
      delete node.cornerRadius;
      node.vectorSvg=markup;
      node.vectorId=sha(markup);
    }
    return node;
  });
}

function normalizeLayoutImages(values,nodes){
  const referenced=new Set(nodes.flatMap(node=>node.imageId?[node.imageId]:[]));
  if(values===undefined&&!referenced.size)return {assets:[],imageBytes:0};
  if(!Array.isArray(values)||values.length>maxCaptureImageCount||values.length!==referenced.size)
    throw fail('布局图片必须与画布使用的资产一一对应，最多 4 张');
  const assets=[],seen=new Set();
  let imageBytes=0,pixels=0;
  for(const value of values){
    const asset=normalizeCaptureImageAsset(value);
    if(!referenced.has(asset.id)||seen.has(asset.id))throw fail('布局图片资产重复或未被引用');
    seen.add(asset.id);
    imageBytes+=Buffer.byteLength(asset.base64,'base64');
    pixels+=asset.width*asset.height;
    if(imageBytes>maxCaptureImageTotalBytes||pixels>maxCaptureImagePixels)throw fail('布局图片超过总大小限制',413);
    assets.push(asset);
  }
  return {assets,imageBytes};
}

function assertLayoutReceipt(record,result){
  const {command,layoutAssets}=record;
  const nodes=result.data?.content?.nodes;
  if(!Array.isArray(nodes)||nodes.length!==command.nodes.length||result.changedNodeIds.length!==nodes.length||
    result.nodeId!==nodes[0]?.id||new Set(result.changedNodeIds).size!==nodes.length)throw fail('布局回执缺少已创建的真实图层',409);
  const imageHashes=new Map();
  for(const [index,node] of nodes.entries()){
    const expected=command.nodes[index];
    if(!node||!isFigmaLayerId(node.id)||node.id!==result.changedNodeIds[index]||node.type!==expected.type||
      (expected.clipsContent!==undefined&&node.clipsContent!==expected.clipsContent)||
      (expected.clipsContent===true&&!['width','height'].every(field=>Number.isFinite(node[field])&&Math.abs(node[field]-expected[field])<=0.02)))
      throw fail('布局回执缺少已创建的真实图层',409);
    if(!expected.vectorId&&(node.vectorId!==undefined||node.vectorNodeCount!==undefined))
      throw fail('布局回执包含未请求的网页 SVG',409);
    if(!layoutAssets)continue;
    const parentId=index===0?(command.parentId||command.pageId):nodes[expected.parentIndex].id;
    if(node.name!==expected.name||node.parentId!==parentId||node.id===command.pageId||node.id===command.parentId||layoutAssets.previousIds.has(node.id))
      throw fail('网页素材布局回执中的图层或父级不匹配',409);
    if(expected.vectorId&&(node.vectorId!==expected.vectorId||!Number.isSafeInteger(node.vectorNodeCount)||
      node.vectorNodeCount<1||node.vectorNodeCount>maxVectorEditableLeaves||
      !['width','height'].every(field=>Number.isFinite(node[field])&&Math.abs(node[field]-expected[field])<=0.02)))
      throw fail('Figma 未确认网页 SVG 的可编辑形状或画框尺寸',409);
    if(!expected.imageId){
      if(node.imageId!==undefined||node.imageHash!==undefined||node.imageScaleMode!==undefined)
        throw fail('网页图片布局回执包含未请求的图片填充',409);
      continue;
    }
    const previousHash=imageHashes.get(expected.imageId);
    if(node.imageId!==expected.imageId||node.imageScaleMode!==expected.imageScaleMode||typeof node.imageHash!=='string'||
      !node.imageHash.trim()||node.imageHash.length>256||(previousHash!==undefined&&previousHash!==node.imageHash))
      throw fail('Figma 未确认图片哈希或缩放模式',409);
    imageHashes.set(expected.imageId,node.imageHash);
  }
}

function assetLayoutReceipt(result,command){
  const {id,ok,fileKey,sessionId,selectionRevision,completedAt}=result;
  const value={id,ok,fileKey,sessionId,selectionRevision:Number.isSafeInteger(selectionRevision)?selectionRevision:undefined,
    completedAt:Number.isFinite(completedAt)?completedAt:undefined,changedNodeIds:[],
    ...(typeof result.summary==='string'&&{summary:result.summary.slice(0,500)}),
    ...(typeof result.message==='string'&&{message:result.message.slice(0,500)})};
  if(!ok)return value;
  const nodes=result.data.content.nodes.map(({id,name,type,parentId,imageId,imageHash,imageScaleMode,vectorId,vectorNodeCount,clipsContent,width,height},index)=>({
    id,name,type,parentId,...(imageId&&{imageId,imageHash,imageScaleMode}),
    ...(vectorId&&{vectorId,vectorNodeCount,width,height}),
    ...(command.nodes[index].clipsContent!==undefined&&{clipsContent,
      ...(Number.isFinite(width)&&{width}),...(Number.isFinite(height)&&{height})}),
  }));
  return {...value,nodeId:result.nodeId,changedNodeIds:result.changedNodeIds,
    data:{format:'CONTEXT',mimeType:'application/json',encoding:'json',content:{nodes}}};
}

/** Paired loopback transport. Only a Figma Plugin API execution receipt can
 * complete a command; accepting an HTTP command never represents a write. */
export function createFigmaBridge({dataDir,port=4317,resolveProject,resolveProjectFileKey,commandTimeoutMs=45000,selectionTTL=15000,leaseMs=8000,onManualWrite}={}){
  if(!dataDir)throw Error('Figma bridge requires dataDir');
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('Figma bridge requires a valid local port');
  const bridgePorts=[...new Set([4317,5273,port])],endpoints=bridgePorts.map(value=>`http://127.0.0.1:${value}`);
  const pluginDirectory=path.resolve(dataDir,'figma-plugin'),storeDir=path.resolve(dataDir,'figma-bridge');
  const codes=new Map(),sessions=new Map(),commands=new Map(),waiters=new Map(),attempts=new Map();
  let storePromise,storeQueue=Promise.resolve(),pluginPreparation,closed=false,queuedImageBytes=0,queuedVectorBytes=0,queuedSvgImportBytes=0;
  async function directory(full){await fs.mkdir(full,{recursive:true,mode:0o700});const stat=await fs.lstat(full);if(!stat.isDirectory()||stat.isSymbolicLink())throw fail('桥接目录不允许符号链接',403);return full;}
  async function regular(file){try{const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink())throw fail('桥接文件不允许符号链接',403);}catch(error){if(error.code!=='ENOENT')throw error;}}
  async function storage(){
    if(!storePromise)storePromise=(async()=>{await directory(storeDir);const file=path.join(storeDir,'pairings.json');let state={format:'m0-local-figma-pairings-v1',pairings:[]},handle;try{handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);const stat=await handle.stat();if(!stat.isFile()||stat.size>512*1024)throw fail('配对记录过大');state=JSON.parse(await handle.readFile('utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}finally{await handle?.close();}if(state.format!=='m0-local-figma-pairings-v1'||!Array.isArray(state.pairings))throw fail('配对记录格式无效');return {file,state};})().catch(error=>{storePromise=undefined;throw error;});return storePromise;
  }
  async function update(action){const pending=storeQueue.catch(()=>{}).then(async()=>{const store=await storage(),state=clone(store.state),value=await action(state);if(bytes(state)>512*1024)throw fail('配对记录容量已满');await directory(storeDir);await regular(store.file);const temporary=store.file+'.'+randomUUID()+'.tmp';try{await fs.writeFile(temporary,JSON.stringify(state),{mode:0o600,flag:'wx'});await fs.rename(temporary,store.file);store.state=state;}finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}return value;});storeQueue=pending;return pending;}
  async function scope(projectId){
    if(projectId===undefined||projectId===null||projectId===''){if(resolveProject)throw fail('请明确选择本地项目');projectId='default';}
    if(!['string','number'].includes(typeof projectId)||String(projectId).length>128)throw fail('项目标识无效');
    const project=resolveProject?await resolveProject(projectId):{id:projectId};if(!project)throw fail('本地项目不存在',404);
    const id=String(project.id??project.projectId??projectId),directory=project.workspace||project.projectPath||'';
    const workspace=directory?await fs.realpath(directory):'';if(workspace&&!(await fs.stat(workspace)).isDirectory())throw fail('项目工作区不是目录',409);
    return {projectId:id,projectKey:sha(id+'\0'+workspace),projectName:project.projectName||project.name||id};
  }
  async function projectFileKey(projectId){
    const fileKey=await resolveProjectFileKey?.(projectId);
    return fileKey==null||fileKey===''?null:binding(fileKey,'当前 Figma 文件标识');
  }
  async function preparePlugin(){
    if(pluginPreparation)return pluginPreparation;
    pluginPreparation=(async()=>{
      await directory(pluginDirectory);
      for(const name of ['code.js','ui.html','manifest.json','SOURCES.json','README.md']){
        let text=await fs.readFile(path.join(sourceDir,name),'utf8');
        if(name==='code.js')text='const createMotionRuntime = '+createMotionRuntime.toString()+';\n'+
          'const createSvgMarkupValidator = '+createSvgMarkupValidator.toString()+';\n'+text;
        if(name==='ui.html'){
          const marker='<!-- ASTRIX_BRIDGE_ENDPOINTS -->';
          if(text.split(marker).length!==2)throw fail('Figma 插件端点配置标记无效',409);
          text=text.replace(marker,'<script>globalThis.__ASTRIX_BRIDGE_ENDPOINTS__='+JSON.stringify(endpoints)+'</script>');
        }
        const file=path.join(pluginDirectory,name);await regular(file);let handle,existing;
        try{handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);existing=await handle.readFile('utf8');}catch(error){if(error.code!=='ENOENT')throw error;}finally{await handle?.close();}
        if(name==='manifest.json'){
          const manifest=JSON.parse(text);
          if(existing!==undefined){
            let current;try{current=JSON.parse(existing);}catch{throw fail('生成的 Figma manifest.json 不是有效 JSON，请修复后重试',409);}
            // The template marker is not a Figma-assigned publication ID.
            // Preserve only the user's actual string ID, never invent one or
            // overwrite it during polling, upgrades or a local port change.
            if(typeof current.id==='string'&&/^[0-9]{1,128}$/.test(current.id))manifest.id=current.id;
          }
          // Figma's development manifest accepts localhost with explicit ports,
          // but rejects IP-literal domain patterns, including 127.0.0.1.
          manifest.networkAccess.allowedDomains=['none'];
          manifest.networkAccess.devAllowedDomains=bridgePorts.map(value=>`http://localhost:${value}`);text=JSON.stringify(manifest,null,2)+'\n';
        }
        // Figma watches development files. Polling metadata must not trigger
        // hot reloads or replace an otherwise unchanged plugin entry point.
        if(existing===text)continue;
        const temporary=file+'.'+randomUUID()+'.tmp';try{await fs.writeFile(temporary,text,{mode:0o600,flag:'wx'});await fs.rename(temporary,file);}finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
      }
      return {pluginDirectory,manifestPath:path.join(pluginDirectory,'manifest.json'),endpoints};
    })().finally(()=>pluginPreparation=undefined);return pluginPreparation;
  }
  function sessionKey(fileKey,sessionId){return fileKey+'\0'+sessionId;}
  async function authenticate(body,token){
    binding(body.fileKey,'fileKey');binding(body.sessionId,'sessionId');if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw fail('插件配对凭据无效',401);
    const store=await storage(),pairing=store.state.pairings.find(value=>!value.revoked&&safeEqual(value.tokenHash,sha(token)));
    if(!pairing||pairing.fileKey!==body.fileKey||pairing.sessionId!==body.sessionId)throw fail('插件文件/会话未配对或已撤销',403);
    const current=await scope(pairing.projectId);if(current.projectKey!==pairing.projectKey)throw fail('本地项目目录已改变，请重新配对',409);return pairing;
  }
  function complete(record,status,result){
    if(record.status!=='pending'){
      if(result&&record.status!=='completed')record.lateResult??=clone(result);
      return;
    }
    if(record.imageFillAsset){
      queuedImageBytes-=record.imageFillAsset.imageBytes;
      delete record.command.imageAsset;
    }
    if(record.svgImportAsset){
      queuedSvgImportBytes-=record.svgImportAsset.queuedBytes;
      delete record.command.vectorAsset;
    }
    if(record.layoutAssets){
      queuedImageBytes-=record.layoutAssets.imageBytes;
      queuedVectorBytes-=record.layoutAssets.vectorBytes;
      delete record.command.imageAssets;
      if(record.layoutAssets.vectorBytes)for(const node of record.command.nodes)delete node.vectorSvg;
    }
    delete record.beforeDispatch;
    record.status=status;record.completedAt=Date.now();if(result)record.result=clone(result);clearTimeout(record.timer);
    const waiter=waiters.get(record.id);
    if(waiter){
      waiters.delete(record.id);
      waiter.cleanup();
      if(status==='completed')waiter.resolve({id:record.id,ok:result.ok,result:clone(result)});
      else if(status==='rejected')waiter.reject(fail(result.message,409,{commandId:record.id}));
      else waiter.reject(fail(status==='cancelled'?'Figma 任务已取消':'Figma 插件执行超时，未确认成功',status==='cancelled'?499:504,{commandId:record.id}));
    }
  }
  async function findSession(input){
    const project=await scope(input.projectId);binding(input.fileKey,'fileKey');
    const candidates=[...sessions.values()].filter(value=>value.projectKey===project.projectKey&&value.fileKey===input.fileKey&&(!input.sessionId||value.sessionId===input.sessionId)).sort((a,b)=>b.seen-a.seen);
    if(!input.sessionId&&candidates.filter(value=>Date.now()-value.seen<selectionTTL).length>1)throw fail('同一文件有多个插件，请明确选择 sessionId',409);
    const session=candidates[0];if(!session||Date.now()-session.seen>=selectionTTL)throw fail('目标文件的 Figma 插件未在线；请打开同一文件并配对',409);
    const store=await storage();if(!store.state.pairings.some(pairing=>pairing.id===session.pairingId&&!pairing.revoked))throw fail('配对已撤销',403);return {project,session};
  }
  async function getContext(input={}){
    const {project,session}=await findSession(input),selection=clone(session.selection);
    return {projectId:project.projectId,fileKey:session.fileKey,sessionId:session.sessionId,selectionRevision:selection.revision,nodes:selection.nodes,documentName:selection.documentName,pageId:selection.pageId,pageName:selection.pageName,online:true,selection};
  }
  async function enqueue(input={}, {manual=false,allowVectors=false,beforeDispatch}={}){
    if(closed)throw fail('Figma 桥接已关闭',503);if(input.signal?.aborted)throw input.signal.reason||fail('Figma 任务已取消',499);
    const {project,session}=await findSession(input),type=input.type;if(!readTypes.has(type)&&!writeTypes.has(type))throw fail('不支持的桥接命令');
    const command={id:randomUUID(),type,fileKey:session.fileKey,sessionId:session.sessionId};
    if(manual){
      if(!manualWriteTypes.has(type))throw fail('该命令不属于手动图层操作');
      command.pageId=layerId(input.pageId,'页面');
      if(input.sessionId!==session.sessionId||command.pageId!==session.selection.pageId||session.selection.selectionTruncated)
        throw fail('Figma 文件、页面或选区已变化，请重新确认手动操作',409);
      if(type==='patch-nodes'&&(input.executionMode!=='atomic'||input.lock!==undefined&&input.lock!=='selection'))
        throw fail('手动修改必须原子执行并锁定当前选区');
      if(type==='set-prototype-link'&&!Object.hasOwn(input,'expectedClickAction')&&!Object.hasOwn(input,'expectedClickDestinationId'))
        throw fail('请先读取并确认当前点击动作');
    }
    let layoutAssets;
    if(writeTypes.has(type)){
      if(!Number.isSafeInteger(input.selectionRevision)||input.selectionRevision!==session.selection.revision)throw fail('选区版本已改变，请刷新上下文后重试',409);
      command.selectionRevision=input.selectionRevision;
    }
    if(['get-node','select-node','export-node','export-schema'].includes(type)){command.nodeId=layerId(input.nodeId,'nodeId');if(input.expectedType)command.expectedType=binding(input.expectedType,'expectedType');}
    if(type==='export-node'){if(!['PNG','SVG','JSON_REST_V1'].includes(input.format))throw fail('导出格式无效');command.format=input.format;}
    if(type==='get-prototype-links'||type==='set-prototype-link')normalizePrototypeCommand(input,session.selection,command);
    if(type==='get-annotations'||type==='append-annotation')normalizeAnnotationCommand(input,session.selection,command);
    if(motionTypes.has(type))normalizeMotionCommand(input,session,command);
    const imageFillAsset=type===replaceImageFillType?normalizeImageFillCommand(input,session,command):undefined;
    const svgImportAsset=type===importSvgType?normalizeSvgImport(input,session,command):undefined;
    if(type===authorshipGeometryType)normalizeAuthorshipGeometry(input,session,command);
    if(type===authorshipViewportType)normalizeAuthorshipViewport(input,session,command);
    if(type==='patch-nodes'){
      if(!Array.isArray(input.targets)||!input.targets.length||input.targets.length>100)throw fail('必须明确提供 1–100 个目标图层');
      command.lock=input.lock==='nodes'?'nodes':'selection';command.executionMode=input.executionMode==='best-effort'?'best-effort':'atomic';
      const selected=new Map(session.selection.nodes.map(node=>[node.id,node])),ids=new Set();
      command.targets=input.targets.map(target=>{if(!isObject(target))throw fail('目标无效');const nodeId=layerId(target.nodeId,'nodeId'),expectedType=binding(target.expectedType,'expectedType');if(ids.has(nodeId))throw fail('目标重复');ids.add(nodeId);if(command.lock==='selection'&&(!selected.has(nodeId)||selected.get(nodeId).type!==expectedType))throw fail('目标不在已锁定选区或类型已变化',409);if(!Array.isArray(target.patches)||!target.patches.length||target.patches.length>20)throw fail('修改项数量无效');return {nodeId,expectedType,patches:target.patches.map(patch)};});
    }
    if(type==='create-layout'){
      command.pageId=binding(input.pageId,'页面');
      if(command.pageId!==session.selection.pageId)throw fail('Figma 页面已变化，请重新发送',409);
      if(input.parentId!==undefined){
        const parentId=layerId(input.parentId,'父级画框');
        const [parent]=session.selection.nodes;
        if(session.selection.nodes.length!==1||parent?.id!==parentId||parent.type!=='FRAME')throw fail('请只选中要放入内容的画框',409);
        command.parentId=parentId;
      }
      if(input.placement==='after-content'&&!command.parentId)command.placement=input.placement;
      command.nodes=normalizeLayoutNodes(input.nodes,{allowVectors});
      if(command.nodes.some(node=>node.clipsContent!==undefined)&&session.selection.supportsLayoutClipping!==true){
        throw fail('请在当前 Figma 稿件重新运行最新版 Astrix Bridge，再导入网页选区',409);
      }
      if(command.nodes.some(node=>node.imageId)&&session.selection.supportsLayoutImages!==true)
        throw fail('请在当前 Figma 稿件重新运行最新版 Astrix Bridge，再导入网页图片',409);
      const vectorBytes=command.nodes.reduce((sum,node)=>sum+(node.vectorSvg?Buffer.byteLength(node.vectorSvg):0),0);
      if(vectorBytes&&session.selection.supportsLayoutVectors!==true)
        throw fail('请在当前 Figma 稿件重新运行支持网页 SVG 的 Astrix Bridge',409);
      const {assets,imageBytes}=normalizeLayoutImages(input.imageAssets,command.nodes);
      if(assets.some(asset=>asset.contentType==='image/gif')&&session.selection.supportsLayoutGif!==true)
        throw fail('请在当前 Figma 稿件重新运行支持网页 GIF 的 Astrix Bridge',409);
      if(assets.length)command.imageAssets=assets;
      if(imageBytes||vectorBytes){
        layoutAssets={imageBytes,vectorBytes,previousIds:new Set(session.selection.nodes.map(node=>node.id))};
      }
    }
    if(type==='create-frame'||type==='create-text'){
      command.name=input.name===undefined?'Astrix '+(type==='create-frame'?'Frame':'Text'):string(input.name,'名称');
      command.x=input.x===undefined?0:number(input.x,'x',-1e7,1e7);command.y=input.y===undefined?0:number(input.y,'y',-1e7,1e7);
      if(input.parentId)command.parentId=layerId(input.parentId,'parentId');
      if(input.fills!==undefined){if(!Array.isArray(input.fills)||input.fills.length>10)throw fail('填充无效');command.fills=input.fills.map(color);}
      if(type==='create-frame'){command.width=input.width===undefined?360:number(input.width,'width',1,100000);command.height=input.height===undefined?240:number(input.height,'height',1,100000);}
      else {if(typeof input.characters!=='string'||input.characters.length>20000)throw fail('文字无效或过长');command.characters=input.characters;command.fontSize=input.fontSize===undefined?16:number(input.fontSize,'fontSize',1,1000);}
    }
    if([...commands.values()].filter(value=>value.status==='pending'&&value.projectKey===project.projectKey).length>=100)throw fail('Figma 待执行队列已满',429);
    const imageBytes=layoutAssets?.imageBytes||imageFillAsset?.imageBytes||0;
    if(imageBytes&&queuedImageBytes+imageBytes>maxQueuedImageBytes)throw fail('待写入的 Figma 图片过多，请等待当前操作完成',429);
    if(layoutAssets&&queuedVectorBytes+layoutAssets.vectorBytes>maxQueuedVectorBytes)throw fail('待写入网页 SVG 过多，请等待当前导入完成',429);
    if(svgImportAsset&&queuedSvgImportBytes+svgImportAsset.queuedBytes>maxQueuedSvgImportBytes)
      throw fail('待导入的 SVG 附件过多，请等待当前操作完成',429);
    const commandBytes=bytes(command);
    const pullLimit=svgImportAsset?maxSvgImportPullBytes:imageFillAsset?maxImageFillPullBytes:maxPullBytes;
    if(commandBytes+bytes({commands:[]})>pullLimit)throw fail('Figma 命令超过桥接传输限制',413);
    if(closed)throw fail('Figma 桥接已关闭',503);if(input.signal?.aborted)throw fail('Figma 任务已取消',499);
    const createdAt=Date.now();
    const record={id:command.id,projectId:project.projectId,projectKey:project.projectKey,pairingId:session.pairingId,
      command,commandBytes,layoutAssets,imageFillAsset,svgImportAsset,manual,status:'pending',createdAt,leasedUntil:0};
    if((writeTypes.has(type)||type===readMotionType)&&typeof beforeDispatch==='function')record.beforeDispatch=beforeDispatch;
    queuedImageBytes+=imageBytes;
    if(layoutAssets)queuedVectorBytes+=layoutAssets.vectorBytes;
    if(svgImportAsset)queuedSvgImportBytes+=svgImportAsset.queuedBytes;
    const timeout=type===authorshipViewportType?Math.min(commandTimeoutMs,viewportCommandTimeoutMs):commandTimeoutMs;
    record.timer=setTimeout(()=>complete(record,'timeout'),timeout);record.timer.unref();commands.set(record.id,record);
    if(type===authorshipViewportType){
      const previous=session.viewportTracking;
      const repeat=previous&&createdAt-previous.requestedAt<=viewportTrackingLeaseMs;
      session.viewportTracking={requestedAt:createdAt,until:repeat?createdAt+viewportTrackingLeaseMs:0};
    }
    // Expired results contain no credentials and are bounded in memory.
    while(commands.size>500){const oldest=[...commands.values()].find(value=>value.status!=='pending');if(!oldest)break;commands.delete(oldest.id);}
    return record;
  }
  async function execute(input={}, {allowVectors=false,beforeDispatch}={}){
    const record=await enqueue(input,{allowVectors,beforeDispatch});return new Promise((resolve,reject)=>{
      const abort=()=>complete(record,'cancelled');const cleanup=()=>input.signal?.removeEventListener('abort',abort);
      waiters.set(record.id,{resolve,reject,cleanup});input.signal?.addEventListener('abort',abort,{once:true});if(input.signal?.aborted)abort();
    });
  }
  async function pair(body,owner){
    if(owner){
      if(body.action==='create'){
        const project=await scope(body.projectId);
        const fileKey=await projectFileKey(project.projectId);
        const code=randomBytes(6).toString('hex').toUpperCase(),expiresAt=Date.now()+300000;
        for(const [key,value]of codes)if(value.expiresAt<Date.now())codes.delete(key);if(codes.size>=50)throw fail('待使用配对码过多',429);
        codes.set(sha(code),{...project,fileKey,expiresAt});return {code,expiresAt,...await preparePlugin()};
      }
      if(body.action==='revoke'){
        const project=await scope(body.projectId);await update(state=>{const value=state.pairings.find(item=>item.id===body.pairingId&&item.projectKey===project.projectKey);if(!value)throw fail('配对不存在',404);value.revoked=true;});
        for(const [key,value]of sessions)if(value.pairingId===body.pairingId)sessions.delete(key);for(const value of commands.values())if(value.pairingId===body.pairingId)complete(value,'cancelled');return {ok:true};
      }
      throw fail('配对管理 action 无效');
    }
    binding(body.fileKey,'fileKey');binding(body.sessionId,'sessionId');
    if(body.token){
      const store=await storage(),old=store.state.pairings.find(value=>!value.revoked&&safeEqual(value.tokenHash,sha(body.token)));
      if(!old||old.fileKey!==body.fileKey)throw fail('保存的配对凭据无效',403);
      const project=await scope(old.projectId);if(project.projectKey!==old.projectKey)throw fail('项目工作区已改变，请重新配对',409);
      await update(state=>{const value=state.pairings.find(item=>item.id===old.id);if(value.revoked)throw fail('配对已撤销',403);value.sessionId=body.sessionId;});
      for(const [key,value]of sessions)if(value.pairingId===old.id)sessions.delete(key);for(const value of commands.values())if(value.pairingId===old.id&&value.command.sessionId!==body.sessionId)complete(value,'cancelled');
      return {token:body.token,pairingId:old.id,projectId:old.projectId,fileKey:body.fileKey,sessionId:body.sessionId};
    }
    const key=sha(String(body.code||'').replace(/[-\s]/g,'').toUpperCase()),code=codes.get(key);
    if(!code||code.expiresAt<Date.now())throw fail('配对码无效、已使用或已过期',403);
    const project=await scope(code.projectId);
    const fileKey=await projectFileKey(project.projectId);
    if(codes.get(key)!==code||code.expiresAt<Date.now())throw fail('配对码无效、已使用或已过期',403);
    if(project.projectKey!==code.projectKey||fileKey!==code.fileKey)
      throw fail('Astrix 项目或绑定稿件已变化，请为当前稿件重新生成配对码',409,{code:'PAIRING_BINDING_CHANGED'});
    if(fileKey&&body.fileKey!==fileKey)
      throw fail('当前插件打开了其他稿件。请在 Astrix 当前绑定的稿件中运行插件，再使用同一配对码',409,{code:'PAIRING_WRONG_FILE'});
    codes.delete(key);const token=randomBytes(32).toString('hex'),item={id:randomUUID(),tokenHash:sha(token),fileKey:body.fileKey,sessionId:body.sessionId,projectId:code.projectId,projectKey:code.projectKey,createdAt:Date.now(),revoked:false};
    await update(state=>{if(state.pairings.length>=200)throw fail('配对记录已满，请先撤销旧配对',429);state.pairings.push(item);});
    return {token,pairingId:item.id,projectId:item.projectId,fileKey:item.fileKey,sessionId:item.sessionId};
  }
  async function publish(body,token){
    const pairing=await authenticate(body,token),snapshot=body.snapshot;if(!isObject(snapshot)||snapshot.fileKey!==pairing.fileKey||snapshot.sessionId!==pairing.sessionId||!Number.isSafeInteger(snapshot.revision)||snapshot.revision<0||!Array.isArray(snapshot.nodes)||snapshot.nodes.length>100||bytes(snapshot)>256*1024)throw fail('插件选区快照无效');
    const ids=new Set();for(const node of snapshot.nodes){layerId(node.id,'node.id');binding(node.type,'node.type');if(ids.has(node.id))throw fail('选区节点重复');ids.add(node.id);}
    const key=sessionKey(pairing.fileKey,pairing.sessionId),previous=sessions.get(key);if(previous&&previous.pairingId!==pairing.id)throw fail('该插件会话已绑定其他项目',409);if(previous&&snapshot.revision<previous.selection.revision)throw fail('选区版本已过期',409);
    const selection=clone(snapshot);
    if(selection.supportsLayoutImages!==true)delete selection.supportsLayoutImages;
    if(selection.supportsLayoutImages!==true||selection.supportsLayoutGif!==true)delete selection.supportsLayoutGif;
    if(selection.supportsLayoutVectors!==true)delete selection.supportsLayoutVectors;
    if(selection.supportsSvgImport!==true)delete selection.supportsSvgImport;
    if(selection.supportsAuthorshipGeometry!==true)delete selection.supportsAuthorshipGeometry;
    if(selection.supportsAuthorshipActivity!==true)delete selection.supportsAuthorshipActivity;
    if(selection.supportsAuthorshipViewport!==true)delete selection.supportsAuthorshipViewport;
    for(const node of selection.nodes){
      const {supports}=node;
      if(isObject(supports)&&(supports.prototype!==true||supports.prototypeActions!==true))delete supports.prototypeActions;
      if(isObject(supports)&&supports.motion!==true)delete supports.motion;
      if(supports?.imageFill!==true||!validImageFillIndices(node.imageFillIndices)){
        if(isObject(supports))delete supports.imageFill;
        delete node.imageFillIndices;
      }
    }
    const viewportTracking=selection.supportsAuthorshipViewport&&previous?.selection.pageId===selection.pageId?previous?.viewportTracking:undefined;
    sessions.set(key,{pairingId:pairing.id,projectId:pairing.projectId,projectKey:pairing.projectKey,fileKey:pairing.fileKey,sessionId:pairing.sessionId,selection,seen:Date.now(),viewportTracking});return {ok:true};
  }
  async function pull(body,token){
    const pairing=await authenticate(body,token),session=sessions.get(sessionKey(pairing.fileKey,pairing.sessionId));
    if(!session||session.pairingId!==pairing.id)throw fail('请先上报当前选区',409,{code:'SELECTION_REQUIRED'});
    const now=Date.now(),batch=[];
    session.seen=now;
    let size=bytes({commands:[]});
    for(const value of commands.values()){
      const priorLease=value.leasedUntil,type=value.command.type;
      const motion=motionTypes.has(type),imageFill=type===replaceImageFillType,svgImport=type===importSvgType;
      const targeted=motion||imageFill||svgImport,oneShot=type===applyMotionType||imageFill||svgImport;
      if(value.status!=='pending'||value.pairingId!==pairing.id||value.command.fileKey!==body.fileKey||
        value.command.sessionId!==body.sessionId||priorLease>Date.now()||
        oneShot&&priorLease>0)continue;
      const encoded=value.commandBytes+Number(batch.length>0);
      const pullLimit=svgImport?maxSvgImportPullBytes:imageFill?maxImageFillPullBytes:maxPullBytes;
      if(batch.length>=10||size+encoded>pullLimit)break;
      const guard=value.beforeDispatch;
      if(guard||targeted){
        // Send this write as soon as its asynchronous validation completes.
        // Another pending write must not extend the post-validation window.
        if(batch.length)break;
        const redelivery=priorLease>0;
        let dispatchError;
        try{
          if(guard)await guard({redelivery});
          if(targeted){
            const current=sessions.get(sessionKey(pairing.fileKey,pairing.sessionId));
            if(current?.pairingId!==pairing.id||Date.now()-current.seen>=selectionTTL)throw fail('Figma 插件会话已变化',409);
            const matches=svgImport?svgImportContextMatches(value.command,current.selection):
              imageFill?imageFillContextMatches(value.command,current.selection):
              motionContextMatches(value.command,current.selection)&&
                (type!==applyMotionType||current.selection.nodes[0].locked!==true);
            if(!matches)throw fail(svgImport?'Figma SVG 导入页面或选区已变化，请重新确认':
              imageFill?'Figma 图片填充选区已变化，请重新确认':'Figma 动效选区已变化，请重新读取轨道',409);
          }
        }
        catch(error){dispatchError=error?.message||'无法重新校验 Figma 写入目标';}
        if(value.status!=='pending'||value.leasedUntil!==priorLease)continue;
        if(dispatchError){
          const message=redelivery?'Figma 修改未再次发送。上次发送的结果尚未确认，请核对原稿。':dispatchError;
          complete(value,'rejected',{ok:false,message});
          continue;
        }
      }
      size+=encoded;
      value.leasedUntil=Date.now()+leaseMs;
      batch.push(clone(value.command));
      if(guard||targeted)break;
    }
    return {commands:batch,...(session.viewportTracking?.until>now&&{pollAfterMs:viewportPollAfterMs})};
  }
  async function ack(body,token){
    const pairing=await authenticate(body,token);if(!Array.isArray(body.results)||body.results.length>10||bytes(body)>4.5*1024*1024)throw fail('执行回执无效或过大');const accepted=[];
    const guardedAssetReceipts=new Map();
    // Validate the complete batch before completing any waiters.
    for(const result of body.results){const record=commands.get(result?.id);if(!record||record.pairingId!==pairing.id||record.command.fileKey!==body.fileKey||record.command.sessionId!==body.sessionId)throw fail('回执不属于该配对/文件/会话',403);if(result.fileKey!==body.fileKey||result.sessionId!==body.sessionId||typeof result.ok!=='boolean')throw fail('回执文件/会话不匹配',403);if(!Array.isArray(result.changedNodeIds)||result.changedNodeIds.length>100)throw fail('回执变更列表无效');}
    for(const result of body.results){
      const record=commands.get(result.id);
      if(record.command.type==='patch-nodes')assertPatchReceipt(record.command,result);
      if(result.ok&&['create-frame','create-text'].includes(record.command.type)&&
        (!isFigmaLayerId(result.nodeId)||
          result.changedNodeIds.length!==1||result.changedNodeIds[0]!==result.nodeId))
        throw fail('Figma 创建回执缺少已创建图层 ID',409);
      if(result.ok&&['get-prototype-links','set-prototype-link'].includes(record.command.type))
        assertPrototypeReceipt(record.command,result);
      if(result.ok&&['get-annotations','append-annotation'].includes(record.command.type))
        assertAnnotationReceipt(record.command,result);
      if(motionTypes.has(record.command.type))assertMotionReceipt(record,result);
      if(record.command.type===replaceImageFillType)guardedAssetReceipts.set(result,verifiedImageFillReceipt(record,result));
      if(record.command.type===importSvgType)guardedAssetReceipts.set(result,verifiedSvgImportReceipt(record,result));
      if(record.command.type===authorshipGeometryType)assertAuthorshipGeometryReceipt(record.command,result);
      if(record.command.type===authorshipViewportType)assertAuthorshipViewportReceipt(record,result);
      if(record.command.type==='create-layout'&&result.ok)assertLayoutReceipt(record,result);
    }
    for(const result of body.results){
      const record=commands.get(result.id);
      const {command}=record;
      let receipt=guardedAssetReceipts.get(result)||(record.layoutAssets?assetLayoutReceipt(result,command):result);
      if((command.type===authorshipGeometryType||command.type===authorshipViewportType)&&result.ok){
        const current=sessions.get(sessionKey(command.fileKey,command.sessionId));
        const viewport=command.type===authorshipViewportType;
        const matches=viewport?viewportContextMatches:authorshipContextMatches;
        if(current?.pairingId!==record.pairingId||!matches(command,current.selection)){
          receipt={id:result.id,ok:false,fileKey:command.fileKey,sessionId:command.sessionId,changedNodeIds:[],
            message:viewport?'Figma 当前页面已变化，请重新读取视口':'Figma 页面或选区已变化，请重新读取 AI 热区'};
        }
      }
      const recordManual=record.manual&&record.status==='pending'&&record.leasedUntil>0&&
        Date.now()-record.createdAt<commandTimeoutMs&&typeof onManualWrite==='function';
      complete(record,'completed',receipt);
      if(recordManual){
        const nodes=manualWriteNodes(command,receipt);
        if(nodes.length){
          try{
            const saved=onManualWrite({projectId:record.projectId,fileKey:command.fileKey,source:'bridge',operation:'manual',nodes});
            Promise.resolve(saved).catch(()=>console.warn('Could not store confirmed Figma manual write'));
          }catch{console.warn('Could not store confirmed Figma manual write');}
        }
      }
      accepted.push(result.id);
    }
    return {ok:true,accepted};
  }
  async function status(input={}){
    const project=await scope(input.projectId),store=await storage();return {localOnly:true,paired:store.state.pairings.some(value=>value.projectKey===project.projectKey&&!value.revoked),pluginDirectory,manifestPath:path.join(pluginDirectory,'manifest.json'),sessions:[...sessions.values()].filter(value=>value.projectKey===project.projectKey&&(!input.fileKey||input.fileKey===value.fileKey)).map(value=>({projectId:value.projectId,pairingId:value.pairingId,fileKey:value.fileKey,sessionId:value.sessionId,documentName:value.selection.documentName,online:Date.now()-value.seen<selectionTTL,selection:clone(value.selection)})),pairings:store.state.pairings.filter(value=>value.projectKey===project.projectKey).map(({id,fileKey,createdAt,revoked})=>({id,fileKey,createdAt,revoked}))};
  }
  async function result(input,id){const project=await scope(input.projectId),record=commands.get(id);if(!record||record.projectKey!==project.projectKey)throw fail('Figma 任务不存在',404);if(input.fileKey!==record.command.fileKey||input.sessionId!==record.command.sessionId)throw fail('任务文件/会话不匹配',403);return {id:record.id,commandId:record.id,pending:record.status==='pending',status:record.status,...(record.result?{result:clone(record.result)}:{}),...(record.lateResult?{lateResult:clone(record.lateResult)}:{})};}
  function security(req){
    const remote=req.socket?.remoteAddress;if(remote&&!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote))throw fail('Figma 桥接仅允许本机连接',403);
    const host=req.headers.host||'',hostname=host.replace(/:\d+$/,'');if(!['127.0.0.1','localhost','[::1]'].includes(hostname))throw fail('桥接 Host 无效',403);
    const origin=req.headers.origin;if(origin&&origin!=='null'&&origin!=='http://'+host)throw fail('桥接来源无效',403);return origin!=='null';
  }
  async function readBody(req){let chunks=[],length=0;for await(const chunk of req){length+=chunk.length;if(length>5*1024*1024)throw fail('请求过大',413);chunks.push(chunk);}return length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{};}
  async function handle(req,res,url,body){
    if(!url.pathname.startsWith(PREFIX))return false;
    const send=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer'});res.end(JSON.stringify(value));return true;};
    try{
      const owner=security(req),route=url.pathname.slice(PREFIX.length),pluginRoute=['pair','selection','pull','ack'].includes(route);
      if(!owner&&!pluginRoute)throw fail('插件来源不能调用本机管理接口',403);
      if(!owner){res.setHeader('Access-Control-Allow-Origin','null');res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');}
      if(req.method==='OPTIONS'){res.writeHead(204);res.end();return true;}
      body=body??(['POST','PUT','DELETE'].includes(req.method)?await readBody(req):{});if(!isObject(body))throw fail('请求必须是 JSON 对象');
      const input={...Object.fromEntries(url.searchParams),...body},token=req.headers.authorization?.replace(/^Bearer /,'');
      if(route==='pair'&&req.method==='POST'){
        const create=owner&&['create','revoke'].includes(body.action);if(!create){const key=req.socket?.remoteAddress||'local',value=attempts.get(key)||{count:0,until:Date.now()+60000};if(Date.now()>value.until){value.count=0;value.until=Date.now()+60000;}if(++value.count>20)throw fail('配对尝试过多，请一分钟后重试',429);attempts.set(key,value);}return send(await pair(body,create));
      }
      if(route==='metadata'&&req.method==='GET'&&owner)return send(await preparePlugin());
      if(route==='status'&&req.method==='GET'&&owner)return send(await status(input));
      if(route==='selection'&&req.method==='POST'){if(!token)throw fail('选区上报需要配对凭据',401);return send(await publish(input,token));}
      if(route==='pull'&&req.method==='GET')return send(await pull(input,token));
      if(route==='ack'&&req.method==='POST')return send(await ack(input,token));
      if(route==='context'&&req.method==='GET'&&owner)return send(await getContext(input));
      if(route==='selection'&&req.method==='GET'&&owner){const context=await getContext(input);return send({...context,selection:context.selection});}
      if(route==='manual-commands'&&req.method==='POST'&&owner){
        if(req.headers['sec-fetch-site']==='cross-site')throw fail('仅可在本机工作区执行手动操作',403);
        if(input.type===replaceImageFillType)throw fail('替换图片填充仅可通过 Agent 素材操作启动',403);
        if(input.type===importSvgType)throw fail('SVG 附件仅可通过 Agent 素材操作导入',403);
        if(motionTypes.has(input.type))throw fail('Figma 动效操作仅可通过动效工作区启动',403);
        const record=await enqueue(input,{manual:true});
        return send({id:record.id,commandId:record.id,status:'pending',pending:true},202);
      }
      if(route==='commands'&&req.method==='POST'&&owner){
        if(input.type===replaceImageFillType)throw fail('替换图片填充仅可通过 Agent 素材操作启动',403);
        if(input.type===importSvgType)throw fail('SVG 附件仅可通过 Agent 素材操作导入',403);
        if(motionTypes.has(input.type))throw fail('Figma 动效操作仅可通过动效工作区启动',403);
        if(input.type===authorshipGeometryType)throw fail('AI 热区只读取本机服务已确认的图层记录',403);
        if(input.type===authorshipViewportType)throw fail('Figma 视口定位仅可通过本机工作区启动',403);
        const record=await enqueue(input);return send({id:record.id,commandId:record.id,status:'pending',pending:true},202);
      }
      if(route.startsWith('results/')&&req.method==='GET'&&owner)return send(await result(input,route.slice(8)));
      throw fail('桥接接口或方法不存在',404);
    }catch(error){return send({error:error.message,...(error.commandId&&{commandId:error.commandId}),...(publicBridgeErrorCodes.has(error.code)&&{code:error.code})},error.status||400);}
  }
  function close(){closed=true;for(const record of commands.values())complete(record,'cancelled');codes.clear();sessions.clear();}
  return {handle,close,preparePlugin,pluginDirectory,getContext,execute};
}
