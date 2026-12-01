import {placedFigmaAssetId,uploadFigmaAsset} from './figma-native-image.mjs';
import {validateFigmaSvg} from './figma-svg-validation.mjs';

const nodeIdPattern=/^\d+:\d+$/;
const skillNames='figma-use';

function fail(message,status=409){
  return Object.assign(new Error(message),{status,code:'FIGMA_SVG_IMPORT_FAILED'});
}

function verificationScript(nodeId,pageId){
  return `
const input = ${JSON.stringify({nodeId,pageId})};
const node = await figma.getNodeByIdAsync(input.nodeId);
if (!node || node.parent?.id !== input.pageId || node.parent.type !== 'PAGE') return null;
const editableTypes = ['VECTOR','BOOLEAN_OPERATION','RECTANGLE','ELLIPSE','POLYGON','STAR','LINE','TEXT'];
const nodes = [node];
let vectorCount = 0;
for (let index = 0; index < nodes.length && index < 12000; index++) {
  const child = nodes[index];
  if (editableTypes.includes(child.type)) vectorCount++;
  if ('children' in child) nodes.push(...child.children);
}
return {id:node.id,pageId:node.parent.id,type:node.type,name:node.name,
  width:node.width,height:node.height,vectorCount};
`;
}

export async function placeFigmaNativeSvg({mcp,fileKey,pageId,asset,beforeCall,signal,fetcher}){
  if(!nodeIdPattern.test(pageId||''))throw fail('请先打开 SVG 要放入的 Figma 页面。');
  if(asset?.contentType!=='image/svg+xml')throw fail('请选择本次对话上传的 SVG 矢量文件。',400);
  validateFigmaSvg(asset.bytes);
  const page=await mcp.use({fileKey,skillNames,description:'核对 SVG 导入页面',signal,
    code:`const page=await figma.getNodeByIdAsync(${JSON.stringify(pageId)}); return page?.type==='PAGE' ? {id:page.id} : null;`});
  if(page?.id!==pageId)throw fail('当前 Figma 页面无法验证，请重新打开。');

  const receipt=await uploadFigmaAsset({mcp,fileKey,pageId,asset,beforeCall,signal,fetcher});
  const id=placedFigmaAssetId(receipt);
  if(!nodeIdPattern.test(id||''))throw fail('Figma 未返回 SVG 的新图层编号，请先核对原稿。',502);
  const placed=await mcp.use({fileKey,skillNames,description:'核对 SVG 导入后的可编辑矢量图层',
    code:verificationScript(id,pageId),signal});
  if(placed?.id!==id||placed.pageId!==pageId||!Number.isSafeInteger(placed.vectorCount)||placed.vectorCount<1||
    !Number.isFinite(placed.width)||!Number.isFinite(placed.height)){
    throw fail('Figma 已返回 SVG 回执，但无法核对可编辑矢量内容，请先核对原稿。',502);
  }
  return placed;
}
