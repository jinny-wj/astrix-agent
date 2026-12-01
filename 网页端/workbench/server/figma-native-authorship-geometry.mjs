import {parseFigmaFilePath,parseFigmaTarget} from '../frontend-tools/figma-file-path.mjs';
import {normalizeFigmaWorkspaceURL} from './figma-workspace.mjs';

const pageIdPattern=/^\d+:\d+$/;
const sceneIdPattern=/^(?:\d+:\d+|I\d+:\d+(?:;I?\d+:\d+)+)$/;
const maxNodes=120;
const maxAnchors=80;
const maxName=120;
const maxReceiptBytes=42*1024;
const validSceneId=value=>typeof value==='string'&&value.length<=200&&sceneIdPattern.test(value);
const validPageId=value=>typeof value==='string'&&value.length<=200&&pageIdPattern.test(value);
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const stale=()=>fail('当前 Figma 文件、页面或选区链接已变化，请重新读取 AI 热区。');
const invalidReceipt=()=>fail('Figma 未返回可核对的热区坐标。',502);

function sameLink(url,fileKey,linkedId,pageId,targetKind){
  if(typeof url!=='string')return false;
  try{
    const normalized=normalizeFigmaWorkspaceURL(url);
    const address=new URL(normalized.url),file=parseFigmaFilePath(address.pathname);
    const target=parseFigmaTarget(address);
    return normalized.fileKey===fileKey&&['design','file'].includes(file?.kind)&&
      target?.targetId===linkedId&&(!target.pageId||target.pageId===pageId)&&
      (target.parameter==='node-id'||targetKind==='page');
  }catch{return false;}
}

const validRect=rect=>rect&&[rect.x,rect.y,rect.width,rect.height,rect.x+rect.width,rect.y+rect.height].every(Number.isFinite)&&
  rect.width>=0&&rect.height>=0;

function boundingUnion(rows){
  if(!rows.length)return null;
  const x=Math.min(...rows.map(row=>row.x)),y=Math.min(...rows.map(row=>row.y));
  const bounds={x,y,width:Math.max(...rows.map(row=>row.x+row.width))-x,
    height:Math.max(...rows.map(row=>row.y+row.height))-y};
  if(!validRect(bounds))throw invalidReceipt();
  return bounds;
}

function readGeometryCode(input){
  return `
const input = ${JSON.stringify(input)};
if (figma.fileKey && figma.fileKey !== input.fileKey) throw Error('Figma 返回了其他文件');
const page = await figma.getNodeByIdAsync(input.pageId);
if (!page || page.type !== 'PAGE' || page.id !== input.pageId) throw Error('Figma 页面已变化');
await page.loadAsync();
const anchors = [], nodes = [];
let truncated = false, remaining = input.maxReceiptBytes - 2048;
const nameOf = node => String(node.name || node.id).slice(0, input.maxName);
function lineage(node) {
  let current = node, visible = true, scopeId = input.anchorId ? null : page.id, depth = 0;
  while (current && current.type !== 'PAGE') {
    if (++depth > 256) { truncated = true; return null; }
    if (current.removed || current.visible === false || current.opacity === 0) visible = false;
    if (current.id === input.anchorId) scopeId = current.id;
    current = current.parent;
  }
  return current?.id === page.id ? {visible,scopeId,pageId:current.id} : null;
}
function describe(node, ancestry) {
  if (!node || node.type === 'PAGE' || !ancestry?.visible || !ancestry.scopeId) return null;
  const rect = node.absoluteBoundingBox;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width < 0 || rect.height < 0) return null;
  return {id:node.id,name:nameOf(node),x:rect.x,y:rect.y,width:rect.width,height:rect.height,
    parentId:node.parent?.id,pageId:ancestry.pageId,scopeId:ancestry.scopeId};
}
function keep(row, output) {
  if (!row) return true;
  let bytes = 1;
  for (const character of JSON.stringify(row)) {
    const code = character.codePointAt(0);
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
  }
  if (bytes > remaining) { truncated = true; return false; }
  output.push(row);
  remaining -= bytes;
  return true;
}
const selected = input.anchorId ? await figma.getNodeByIdAsync(input.anchorId) : null;
const selectedAncestry = selected && lineage(selected);
if (input.anchorId && (!selectedAncestry || selected.id !== input.anchorId || selected.type === 'PAGE'))
  throw Error('Figma 选区已离开当前页面');
if (selected) keep(describe(selected, selectedAncestry), anchors);
const candidates = await Promise.all(input.nodeIds.map(id => figma.getNodeByIdAsync(id)));
for (const [index, node] of candidates.entries()) {
  if (node?.id === input.nodeIds[index]) keep(describe(node, lineage(node)), nodes);
}
if (!selected) {
  const children = page.children;
  for (let index = 0; index < children.length; index++) {
    if (index >= 2000) { truncated = true; break; }
    const node = children[index];
    if (node.parent?.id !== page.id) continue;
    const row = describe(node, lineage(node));
    if (!row) continue;
    if (anchors.length >= input.maxAnchors) { truncated = true; break; }
    if (!keep(row, anchors)) break;
  }
}
return {pageId:page.id,pageName:nameOf(page),scopeId:input.anchorId ?? page.id,anchors,nodes,truncated};`;
}

function geometryReceipt(value,{pageId,anchorId,nodeIds}){
  const scopeId=anchorId??pageId;
  if(value?.pageId!==pageId||value.scopeId!==scopeId||typeof value.pageName!=='string'||value.pageName.length>maxName||
    typeof value.truncated!=='boolean'||!Array.isArray(value.anchors)||value.anchors.length>(anchorId?1:maxAnchors)||
    !Array.isArray(value.nodes)||value.nodes.length>nodeIds.length||Buffer.byteLength(JSON.stringify(value))>maxReceiptBytes)throw invalidReceipt();
  const allowed=new Set(nodeIds),known=new Map();
  function checked(rows,accept){
    const ids=new Set();
    return rows.map(row=>{
      if(!validSceneId(row?.id)||row.id===pageId||ids.has(row.id)||typeof row.name!=='string'||row.name.length>maxName||
        !validRect(row)||row.pageId!==pageId||row.scopeId!==scopeId||!validSceneId(row.parentId)||!accept(row))throw invalidReceipt();
      const {id,name,x,y,width,height}=row;
      const previous=known.get(id),record={id,name,x,y,width,height};
      if(previous&&JSON.stringify(previous)!==JSON.stringify(record))throw invalidReceipt();
      known.set(id,record);
      ids.add(id);
      return record;
    });
  }
  const anchors=checked(value.anchors,row=>anchorId?row.id===anchorId:row.parentId===pageId);
  const nodes=checked(value.nodes,row=>allowed.has(row.id));
  return {pageId,pageName:value.pageName,bounds:boundingUnion([...known.values()]),anchors,nodes,truncated:value.truncated};
}

export function createFigmaNativeAuthorshipGeometry({workspaceService,nativeAgent,mcp}){
  return async function read({projectId,target,scope,nodeIds,signal}={}){
    signal?.throwIfAborted();
    const project=String(projectId??'');
    if(!/^[1-9]\d{0,15}$/.test(project)||!Number.isSafeInteger(Number(project))||!['page','selection'].includes(scope)||
      !Array.isArray(nodeIds)||nodeIds.length>maxNodes||!nodeIds.every(validSceneId))throw fail('AI 热区的项目、范围或图层标识无效。',400);
    const {fileKey,pageId,targetKind,targetNodeIds}=target??{};
    const linkedId=targetKind==='page'?pageId:targetNodeIds?.[0];
    if(target?.source!=='native-link'||String(target.projectId)!==project||!validPageId(pageId)||
      !(targetKind==='page'?validPageId(linkedId):validSceneId(linkedId))||
      !['page','selection'].includes(targetKind)||!Array.isArray(targetNodeIds)||targetNodeIds.length!==(targetKind==='page'?0:1)||
      (scope==='selection'&&targetKind!=='selection')||typeof fileKey!=='string'||!/^[-A-Za-z0-9_]{1,128}$/.test(fileKey)||
      (target.url!==undefined&&!sameLink(target.url,fileKey,linkedId,pageId,targetKind)))throw stale();
    const assertLive=async()=>{
      signal?.throwIfAborted();
      const binding=await workspaceService.get(project);
      signal?.throwIfAborted();
      if(String(binding?.projectId)!==project||binding.fileKey!==fileKey||!sameLink(binding.url,fileKey,linkedId,pageId,targetKind))throw stale();
    };
    await assertLive();
    const verified=await nativeAgent.inspect(project,linkedId,signal,{fresh:true});
    if(verified?.source!=='native-link'||String(verified.projectId)!==project||verified.fileKey!==fileKey||
      verified.pageId!==pageId||verified.targetKind!==targetKind||!Array.isArray(verified.targetNodeIds)||
      verified.targetNodeIds.length!==targetNodeIds.length||verified.targetNodeIds[0]!==targetNodeIds[0]||
      !sameLink(verified.url,fileKey,linkedId,pageId,targetKind))throw stale();
    const input={fileKey,pageId,anchorId:scope==='selection'?linkedId:null,nodeIds:[...new Set(nodeIds)],maxAnchors,maxName,maxReceiptBytes};
    await assertLive();
    const receipt=await mcp.use({fileKey,signal,skillNames:'figma-use',description:'只读核对当前 Figma 页面与 AI 图层坐标',
      beforeCall:assertLive,code:readGeometryCode(input)});
    await assertLive();
    return geometryReceipt(receipt,input);
  };
}
