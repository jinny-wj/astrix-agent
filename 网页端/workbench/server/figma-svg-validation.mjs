import {pngDimensions} from './figma-png.mjs';
import {createSvgMarkupValidator} from '../figma-plugin-bridge/svg-validation.mjs';

const maxSvgBytes=3*1024*1024;
function invalidSvg(message='SVG 文件无效，请上传静态矢量 SVG。'){
  return Object.assign(new Error(message),{status:415,code:'FIGMA_SVG_INVALID_ASSET'});
}

function embeddedRaster(value){
  const match=/^data:image\/(png|jpeg|gif|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
  if(!match)return false;
  const [,type,base64]=match,bytes=Buffer.from(base64,'base64');
  if(bytes.toString('base64')!==base64)return false;
  if(type==='png')return !!pngDimensions(bytes,{verifyContents:true});
  if(type==='jpeg')return bytes.subarray(0,3).toString('hex')==='ffd8ff';
  if(type==='gif')return /^GIF8[79]a$/.test(bytes.subarray(0,6).toString('ascii'));
  return bytes.subarray(0,4).toString('ascii')==='RIFF'&&bytes.subarray(8,12).toString('ascii')==='WEBP';
}

const validateStaticMarkup=createSvgMarkupValidator();
const validateExportMarkup=createSvgMarkupValidator({embeddedRaster,boundReferences:false});

export function validateFigmaSvg(bytes,{allowEmbeddedRaster=false}={}){
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>maxSvgBytes)throw invalidSvg('请使用不超过 3 MB 的 SVG。');
  let source;
  try{source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw invalidSvg('SVG 必须使用 UTF-8 编码。');}
  return (allowEmbeddedRaster?validateExportMarkup:validateStaticMarkup)(source);
}
