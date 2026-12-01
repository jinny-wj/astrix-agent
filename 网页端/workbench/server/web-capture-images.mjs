import {createHash} from 'node:crypto';
import {pngDimensions} from './figma-png.mjs';
import {gifSize} from './web-capture-gif.cjs';

export const maxCaptureImageCount=4;
export const maxCaptureImageBytes=512*1024;
export const maxCaptureImageTotalBytes=maxCaptureImageCount*maxCaptureImageBytes;
export const maxCaptureImagePixels=16*1024*1024;
const maxEdge=4096;
const maxBase64Length=Math.ceil(maxCaptureImageBytes/3)*4;
const idPattern=/^[a-f\d]{64}$/;
const animatedPngChunks=new Set(['acTL','fcTL','fdAT']);
const supportedJpegFrames=new Set([0xc0,0xc1,0xc2]);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

function staticPngDimensions(bytes) {
  const dimensions=pngDimensions(bytes,{verifyContents:true});
  if(!dimensions)return null;
  for(let offset=8;offset<bytes.length;){
    if(animatedPngChunks.has(bytes.toString('ascii',offset+4,offset+8)))return null;
    offset+=12+bytes.readUInt32BE(offset);
  }
  return dimensions;
}

function nextJpegMarker(bytes,offset) {
  // Entropy-coded bytes escape 0xff with a zero. Restart markers also remain
  // inside the scan, rather than starting a new segment with its own length.
  for(let from=offset;from<bytes.length;){
    const start=bytes.indexOf(0xff,from);
    if(start<0)return -1;
    from=start+1;
    while(bytes[from]===0xff)from++;
    const marker=bytes[from++];
    if(marker!==0&&!(marker>=0xd0&&marker<=0xd7))return start>offset?start:-1;
  }
  return -1;
}

function jpegDimensions(bytes) {
  if(bytes.length<16||bytes.readUInt16BE(0)!==0xffd8||bytes.readUInt16BE(bytes.length-2)!==0xffd9)return null;
  let dimensions,frameComponents=0,sawScan=false,quantization=false,huffman=false;
  for(let offset=2;offset<bytes.length;){
    if(bytes[offset++]!==0xff)return null;
    while(bytes[offset]===0xff)offset++;
    const marker=bytes[offset++];
    if(marker===0xd9)return sawScan&&offset===bytes.length?dimensions:null;
    if(offset+2>bytes.length||marker===0||marker===1||marker===0xd8||(marker>=0xd0&&marker<=0xd7))return null;
    const length=bytes.readUInt16BE(offset),end=offset+length;
    if(length<2||end>bytes.length)return null;
    if(marker===0xdb&&length>=67)quantization=true;
    if(marker===0xc4&&length>=20)huffman=true;
    if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker)){
      if(!supportedJpegFrames.has(marker)||dimensions||length<8||bytes[offset+2]!==8)return null;
      const height=bytes.readUInt16BE(offset+3),width=bytes.readUInt16BE(offset+5);
      frameComponents=bytes[offset+7];
      if(!width||!height||![1,3,4].includes(frameComponents)||length!==8+3*frameComponents)return null;
      dimensions={width,height};
    }
    if(marker===0xda){
      const components=length>=3?bytes[offset+2]:0;
      if(!dimensions||!quantization||!huffman||components<1||components>frameComponents||length!==6+2*components)return null;
      sawScan=true;
      const next=nextJpegMarker(bytes,end);
      if(next<0)return null;
      offset=next;
    }else offset=end;
  }
  return null;
}

export function figmaRasterDimensions(bytes,contentType) {
  return contentType==='image/png'?staticPngDimensions(bytes):contentType==='image/jpeg'?jpegDimensions(bytes):
    contentType==='image/gif'?gifSize(bytes):null;
}

export function captureImageAssetFromBytes(bytes,contentType) {
  if(!Buffer.isBuffer(bytes))throw fail('网页图片缺少有效字节。');
  if(bytes.length>maxCaptureImageBytes)throw fail('单张网页图片超过 512 KiB。',413);
  const dimensions=figmaRasterDimensions(bytes,contentType);
  if(!dimensions)throw fail('网页图片需要有效的 PNG、JPEG 或 GIF。',415);
  const {width,height}=dimensions;
  if(width>maxEdge||height>maxEdge||width*height>maxCaptureImagePixels)throw fail('网页图片尺寸超过 4096 像素或像素预算。',413);
  return {id:createHash('sha256').update(bytes).digest('hex'),contentType,width,height,base64:bytes.toString('base64')};
}

export function normalizeCaptureImageAsset(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.id!=='string'||!idPattern.test(value.id)||typeof value.base64!=='string'){
    throw fail('网页图片标识或编码无效。');
  }
  if(value.base64.length>maxBase64Length)throw fail('单张网页图片超过 512 KiB。',413);
  const bytes=Buffer.from(value.base64,'base64');
  if(!bytes.length||bytes.toString('base64')!==value.base64)throw fail('网页图片需要规范的 Base64 编码。');
  const asset=captureImageAssetFromBytes(bytes,value.contentType);
  if(value.id!==asset.id||value.width!==asset.width||value.height!==asset.height)throw fail('网页图片标识或尺寸与实际内容不符。');
  return asset;
}
