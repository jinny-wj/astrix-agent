import {validateFigmaSvg} from './figma-svg-validation.mjs';
import {pngDimensions} from './figma-png.mjs';

const types=Object.freeze({PNG:'image/png',SVG:'image/svg+xml'});
const byteLimits=Object.freeze({PNG:5*1024*1024,SVG:3*1024*1024});
const cdnHosts=new Set([
  'figma-alpha-api.s3.amazonaws.com',
  'figma-alpha-api.s3.us-west-2.amazonaws.com',
  'figma-alpha-api.s3-us-west-2.amazonaws.com',
  's3-alpha-sig.figma.com',
]);
const pathStyleHosts=new Set(['s3.amazonaws.com','s3.us-west-2.amazonaws.com','s3-us-west-2.amazonaws.com']);
const fail=(message,status=502)=>Object.assign(new Error(message),{status});

export function figmaExportContentType(format){
  if(typeof format!=='string'||!Object.hasOwn(types,format))throw fail('素材导出仅支持 PNG 和 SVG',400);
  return types[format];
}

function requireFigmaAssetURL(value){
  let url;
  try{url=new URL(typeof value==='string'?value:'');}catch{throw fail('Figma 返回了无法使用的素材下载地址');}
  if(url.protocol!=='https:'||url.port||url.username||url.password||url.hash||
    !(cdnHosts.has(url.hostname)&&url.pathname.length>1||
      pathStyleHosts.has(url.hostname)&&/^\/figma-alpha-api\/.+/.test(url.pathname)))
    throw fail('Figma 返回了无法使用的素材下载地址');
  return url;
}

export function encodeFigmaExport(bytes,format){
  const contentType=figmaExportContentType(format);
  if(!Buffer.isBuffer(bytes)||!bytes.length)throw fail('Figma 没有返回有效的素材');
  if(bytes.length>byteLimits[format])throw fail('素材超过导出大小限制，请选择较小的图层',413);
  if(format==='PNG'){
    const dimensions=pngDimensions(bytes,{verifyContents:true});
    if(!dimensions)throw fail('Figma 返回的素材不是完整有效的 PNG');
    if(dimensions.width*dimensions.height>32*1024*1024)throw fail('PNG 像素尺寸过大，请导出较小的图层',413);
  }
  if(format==='SVG'){
    try{validateFigmaSvg(bytes,{allowEmbeddedRaster:true});}
    catch{throw fail('Figma 返回的 SVG 包含不支持的内容，可尝试导出 PNG');}
  }
  return {format,contentType,content:bytes.toString('base64')};
}

export function encodeFigmaBridgeAsset(data,format,nodeId){
  if(data?.format!==format||data.nodeId!==nodeId||data.mimeType!==figmaExportContentType(format)||typeof data.content!=='string')
    throw fail('Figma 插件未返回所选图层的素材');
  const {content,encoding}=data;
  if(format==='SVG'&&encoding==='utf-8')return encodeFigmaExport(Buffer.from(content,'utf8'),format);
  if(format!=='PNG'||encoding!=='base64'||content.length>Math.ceil(byteLimits.PNG/3)*4||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(content))throw fail('Figma 插件返回的素材编码无效');
  const bytes=Buffer.from(content,'base64');
  if(bytes.toString('base64')!==content)throw fail('Figma 插件返回的素材编码无效');
  return encodeFigmaExport(bytes,format);
}

export async function downloadFigmaAsset(src,format,signal){
  const contentType=figmaExportContentType(format);
  const url=requireFigmaAssetURL(src);
  let response;
  try{
    // The URL can contain a short-lived signature. Never forward OAuth
    // headers or cookies, follow redirects, cache it, or expose it to a caller.
    response=await fetch(url,{redirect:'error',credentials:'omit',cache:'no-store',headers:{Accept:contentType},signal});
  }catch{
    signal?.throwIfAborted();
    throw fail('暂时无法下载 Figma 素材，请稍后重试');
  }
  const receivedType=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
  const maximum=byteLimits[format];
  if(!response.ok||receivedType&&receivedType!==contentType&&receivedType!=='application/octet-stream'){
    void response.body?.cancel().catch(()=>{});
    throw fail('Figma 没有返回有效的素材');
  }
  if(Number(response.headers.get('content-length'))>maximum){
    void response.body?.cancel().catch(()=>{});
    throw fail('素材超过导出大小限制，请选择较小的图层',413);
  }
  const chunks=[];
  let size=0;
  try{
    for await(const chunk of response.body||[]){
      size+=chunk.byteLength;
      if(size>maximum)break;
      chunks.push(Buffer.from(chunk));
    }
  }catch{
    signal?.throwIfAborted();
    throw fail('下载 Figma 素材未完成，请稍后重试');
  }
  signal?.throwIfAborted();
  if(size>maximum)throw fail('素材超过导出大小限制，请选择较小的图层',413);
  return Buffer.concat(chunks,size);
}
