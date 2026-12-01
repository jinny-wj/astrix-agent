import {staticWebpDimensions} from './figma-webp.mjs';
import {normalizeFigmaNodeId} from '../frontend-tools/figma-file-path.mjs';

const NODE_ID=/^\d+:\d+$/;
const IMAGE_HASH=/^[a-f\d]{40}$/i;
const UPLOAD_PATH=/^\/mcp\/upload\/[A-Za-z0-9_-]{1,256}\/submit$/;
const MAX_ASSET_BYTES=10*1024*1024;
const MAX_RECEIPT_BYTES=64*1024;
const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);
const jpegSignature=Buffer.from([255,216,255]);
const readSkill='figma-use';
const editSkills='figma-use,figma-generate-design';

function fail(message,status=409,code='FIGMA_IMAGE_UPLOAD_FAILED'){
  return Object.assign(new Error(message),{status,code});
}

function checkAsset(asset){
  if(asset?.contentType==='image/webp'){
    const dimensions=asset?.bytes?.length<=MAX_ASSET_BYTES&&staticWebpDimensions(asset.bytes);
    if(!dimensions)throw fail('请使用格式有效且不超过 10 MB 的静态 WebP。',400,'FIGMA_IMAGE_INVALID_ASSET');
    return dimensions;
  }
  const signature=asset?.contentType==='image/png'?pngSignature:
    asset?.contentType==='image/jpeg'?jpegSignature:null;
  if(!signature||!(asset?.bytes instanceof Uint8Array)||asset.bytes.length<=signature.length||
    asset.bytes.length>MAX_ASSET_BYTES||!signature.every((value,index)=>asset.bytes[index]===value)){
    throw fail('请使用格式有效且不超过 10 MB 的 PNG、JPEG 或静态 WebP 图片。',400,'FIGMA_IMAGE_INVALID_ASSET');
  }
}

function uploadURL(descriptor,nodeId,pageId){
  if(!Array.isArray(descriptor?.uploads)||descriptor.uploads.length!==1){
    throw fail('Figma 没有返回单个素材上传地址。',502);
  }
  const [upload]=descriptor.uploads;
  if((upload?.targetNodeId??null)!==(nodeId??null))throw fail('Figma 返回的素材上传目标与当前画布不一致。',502);
  let url;
  try{url=new URL(upload?.submitUrl);}catch{}
  if(url?.origin!=='https://mcp.figma.com'||url.username||url.password||url.hash||!UPLOAD_PATH.test(url.pathname)){
    throw fail('Figma 返回了无法验证的素材上传地址。',502);
  }
  const pages=url.searchParams.getAll('currentPageId');
  if((!nodeId&&!pages.length)||pages.length>1||(pages.length&&pages[0]!==pageId)){
    throw fail('Figma 返回的素材上传页面与当前画布不一致。',502);
  }
  return url;
}

async function uploadReceipt(response){
  if(!response.ok){
    await response.body?.cancel().catch(()=>{});
    throw fail('Figma 未接收素材（HTTP '+response.status+'）。',502);
  }
  const reader=response.body?.getReader();
  if(!reader)throw fail('Figma 没有返回素材写入回执。',502);
  const chunks=[];
  let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>MAX_RECEIPT_BYTES){
        await reader.cancel().catch(()=>{});
        throw fail('Figma 素材写入回执超过大小限制。',502);
      }
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  let receipt;
  try{receipt=JSON.parse(Buffer.concat(chunks,size).toString('utf8'));}catch{}
  if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)||receipt.error||receipt.success===false){
    throw fail('Figma 没有返回有效的素材写入回执。',502);
  }
  return receipt;
}

export async function uploadFigmaAsset({mcp,fileKey,pageId,nodeId,scaleMode,asset,beforeCall,signal,fetcher=globalThis.fetch}){
  await beforeCall?.();
  signal?.throwIfAborted();
  const descriptor=await mcp.prepareAssetUpload({fileKey,currentPageId:pageId,signal,
    ...(nodeId&&{nodeId}),...(scaleMode&&{scaleMode})});
  const url=uploadURL(descriptor,nodeId,pageId);
  await beforeCall?.();
  signal?.throwIfAborted();

  const timeout=AbortSignal.timeout(60000);
  const uploadSignal=signal?AbortSignal.any([signal,timeout]):timeout;
  try{
    const response=await fetcher(url,{method:'POST',body:asset.bytes,headers:{'content-type':asset.contentType},
      credentials:'omit',redirect:'error',signal:uploadSignal});
    return await uploadReceipt(response);
  }catch(error){
    signal?.throwIfAborted();
    if(error.code==='FIGMA_IMAGE_UPLOAD_FAILED')throw error;
    if(timeout.aborted)throw fail('等待 Figma 素材写入回执超时，请先核对原稿。',504);
    throw fail('无法确认素材是否写入 Figma，请先核对原稿再试。',502);
  }
}

export function placedFigmaAssetId(receipt){
  const nodeId=receipt.placedOnNodeId??receipt.nodeId??receipt.placement?.nodeId;
  return typeof nodeId==='string'?(normalizeFigmaNodeId(nodeId)||nodeId):undefined;
}

function targetScript(target){
  return `
const input = ${JSON.stringify({id:target.id,type:target.type})};
const node = await figma.getNodeByIdAsync(input.id);
if (!node || node.id !== input.id || node.type !== input.type) return {problem:'changed'};
if (node.type === 'PAGE') return {pageId:node.id};
let page = node;
while (page && page.type !== 'PAGE') {
  if ('locked' in page && page.locked) return {problem:'locked'};
  page = page.parent;
}
if (!page || node.type === 'TEXT' || !('fills' in node) || !Array.isArray(node.fills)) return {problem:'unsupported'};
if (node.fills.length > 1 || node.fillStyleId || node.boundVariables?.fills?.length ||
    node.fills.some(paint => !['SOLID','IMAGE'].includes(paint.type) || paint.boundVariables?.color)) {
  return {problem:'complex'};
}
const paint = node.fills[0];
return {pageId:page.id,width:node.width,height:node.height,paint:paint?.type==='IMAGE' ? paint : undefined};
`;
}

function verificationScript({id,pageId,type,width,height,previousPaint,imageHash,scaleMode}){
  return `
const input = ${JSON.stringify({id,pageId,type,width,height,previousPaint,imageHash,scaleMode})};
const find = () => figma.getNodeByIdAsync(input.id);
const verifyTarget = node => {
  if (!node || input.type && node.type !== input.type || !('fills' in node) ||
      !Array.isArray(node.fills) || node.fills.length !== 1 ||
      node.fills[0].type !== 'IMAGE' || node.fills[0].imageHash !== input.imageHash) return false;
  if (input.width !== undefined && (node.width !== input.width || node.height !== input.height)) return false;
  let parent = node;
  while (parent && parent.type !== 'PAGE') parent = parent.parent;
  return parent?.id === input.pageId;
};
const matchesPaint = (actual,expected) => Object.entries(expected).every(([key,value]) => {
  if (key === 'visible') return (actual.visible ?? true) === value;
  if (key === 'opacity') return (actual.opacity ?? 1) === value;
  if (key === 'blendMode') return (actual.blendMode ?? 'NORMAL') === value;
  if (key === 'rotation') return (actual.rotation ?? 0) === value;
  if (key === 'filters') return Object.entries(value).every(([filter,amount]) => (actual.filters?.[filter] ?? 0) === amount);
  return JSON.stringify(actual[key]) === JSON.stringify(value);
});
let node = await find();
if (!verifyTarget(node)) return {applied:false};
const expected = input.previousPaint ?
  {...input.previousPaint,type:'IMAGE',imageHash:input.imageHash} : {scaleMode:input.scaleMode};
if (input.previousPaint && !matchesPaint(node.fills[0],expected)) {
  if (node.locked || node.fillStyleId || node.boundVariables?.fills?.length) return {applied:false};
  $fig.get(node.id).set({fills:[expected]});
  await $fig.done();
  node = await find();
}
if (!verifyTarget(node) || !matchesPaint(node.fills[0],expected)) return {applied:false};
return {id:node.id,type:node.type,name:node.name,width:node.width,height:node.height,
  applied:true,scaleMode:node.fills[0].scaleMode,imageHash:node.fills[0].imageHash};
`;
}

export async function writeFigmaImage({mcp,fileKey,node,asset,beforeCall,signal,fetcher=globalThis.fetch}){
  const imageSize=checkAsset(asset);
  if(!node?.id||normalizeFigmaNodeId(node.id)!==node.id||typeof node.type!=='string'||
    node.type==='PAGE'&&!NODE_ID.test(node.id))throw fail('请重新选择 Figma 页面或图层。');
  const target=await mcp.use({fileKey,code:targetScript(node),signal,skillNames:readSkill,
    description:'核对图片要放入的 Figma 页面或图层'});
  if(target?.problem==='locked')throw fail('目标图层已锁定，解锁后再替换图片。');
  if(target?.problem==='complex')throw fail('目标图层使用了多个或已绑定的填充，保留这些填充需要在 Figma 中替换。');
  if(!NODE_ID.test(target?.pageId||''))throw fail('无法确认目标图层可用。请选择页面、画框或可填充的形状后重试。');
  const selected=node.type!=='PAGE';
  if((node.pageId&&target.pageId!==node.pageId)||(!selected&&target.pageId!==node.id))throw fail('当前 Figma 页面已变化，请重试。');
  const oldPaint=target.paint;
  const scaleMode=['FIT','TILE'].includes(oldPaint?.scaleMode)?oldPaint.scaleMode:'FILL';

  const receipt=await uploadFigmaAsset({mcp,fileKey,pageId:target.pageId,nodeId:selected?node.id:undefined,
    scaleMode,asset,beforeCall,signal,fetcher});
  if(!IMAGE_HASH.test(receipt.imageHash||''))throw fail('Figma 没有返回有效的图片写入回执。',502);
  const placedId=placedFigmaAssetId(receipt);
  if((placedId!==undefined&&selected&&placedId!==node.id)||(!selected&&!NODE_ID.test(placedId||''))){
    throw fail('Figma 没有确认图片写入预期的图层，请核对原稿。',502);
  }
  const id=selected?node.id:placedId;
  // Reapply only the previous image paint's settings. Figma does not expose a
  // CROP option on upload_assets, so that mode is restored using the new hash.
  const verification=await mcp.use({fileKey,signal,skillNames:oldPaint?editSkills:readSkill,
    description:'核对 Figma 图片回执及目标图层',
    beforeCall:oldPaint?beforeCall:undefined,
    code:verificationScript({id,pageId:target.pageId,type:selected?node.type:undefined,
      width:target.width??imageSize?.width,height:target.height??imageSize?.height,
      previousPaint:oldPaint,imageHash:receipt.imageHash,scaleMode}),
  });
  if(verification?.applied!==true||verification.id!==id||verification.imageHash!==receipt.imageHash){
    throw fail('Figma 已返回图片回执，但无法核对目标图层及填充设置，请先核对原稿。',502);
  }
  return {...verification,changed:!selected||oldPaint?.imageHash!==verification.imageHash};
}
