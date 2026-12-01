const fileKinds=new Set(['design','file','board','slides','proto','draw','make']);
const fileKey=/^[A-Za-z0-9_-]{1,128}$/;

export function parseFigmaFilePath(pathname){
  const [,kind,mainKey,section,branchKey]=pathname.split('/');
  if(!fileKinds.has(kind)||!fileKey.test(mainKey||''))return null;
  if(section!=='branch')return {kind,fileKey:mainKey};
  if(!fileKey.test(branchKey||''))return null;
  return {kind,fileKey:branchKey,isBranch:true};
}
