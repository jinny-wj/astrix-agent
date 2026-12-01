const fileKinds=new Set(['design','file','board','slides','proto','draw','make']);
const fileKey=/^[A-Za-z0-9_-]{1,128}$/;
const maxTargetIdLength=160;
const pageIdPattern=/^\d+[:-]\d+$/;
const layerIdPattern=/^(?:\d+[:-]\d+|I\d+[:-]\d+(?:;I?\d+[:-]\d+)+)$/;

export function parseFigmaFilePath(pathname){
  const [,kind,mainKey,section,branchKey]=pathname.split('/');
  if(!fileKinds.has(kind)||!fileKey.test(mainKey||''))return null;
  if(section!=='branch')return {kind,fileKey:mainKey};
  if(!fileKey.test(branchKey||''))return null;
  return {kind,fileKey:branchKey,isBranch:true};
}

function normalizeTargetId(value,pattern){
  return typeof value==='string'&&value.length<=maxTargetIdLength&&pattern.test(value)
    ? value.replaceAll('-',':')
    : '';
}

export const normalizeFigmaNodeId=value=>normalizeTargetId(value,layerIdPattern);
export const normalizeFigmaPageId=value=>normalizeTargetId(value,pageIdPattern);

export function parseFigmaTarget(url,{includeHash=true}={}){
  const inputs=[url.searchParams];
  if(includeHash&&url.hash){
    const fragment=url.hash.slice(1),start=fragment.indexOf('?');
    inputs.push(new URLSearchParams(start<0?fragment:fragment.slice(start+1)));
  }
  const nodes=inputs.flatMap(params=>[...params.getAll('node-id'),...params.getAll('node_id')]);
  const pages=inputs.flatMap(params=>[...params.getAll('page-id'),...params.getAll('page_id')]);
  if(nodes.length>1||pages.length>1)return null;
  const nodeId=normalizeFigmaNodeId(nodes[0]);
  const pageId=normalizeFigmaPageId(pages[0]);
  // A malformed explicit layer must not become a target for the whole page.
  if(nodes.length&&!nodeId||pages.length&&!pageId||!nodeId&&!pageId)return null;
  return {targetId:nodeId||pageId,nodeId,pageId,parameter:nodeId?'node-id':'page-id'};
}

// Normalize target parameters before dropping the hash or other URL state.
// If a link is ambiguous, retain the file itself without an inferred target.
export function canonicalizeFigmaTargetParameters(url,options){
  const target=parseFigmaTarget(url,options);
  for(const key of ['node-id','node_id','page-id','page_id'])url.searchParams.delete(key);
  if(target?.nodeId)url.searchParams.set('node-id',target.nodeId.replaceAll(':','-'));
  if(target?.pageId)url.searchParams.set('page-id',target.pageId.replaceAll(':','-'));
  return target;
}
