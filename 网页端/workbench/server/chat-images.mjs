import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {validateFigmaSvg} from './figma-svg-validation.mjs';
import {staticWebpDimensions} from './figma-webp.mjs';
import {pngDimensions} from './figma-png.mjs';

export const maxChatImageBytes=3*1024*1024;
export const chatImageIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const imageExtensions=new Map([['image/png','png'],['image/jpeg','jpg'],['image/svg+xml','svg'],['image/webp','webp']]);
export const isChatImageType=value=>imageExtensions.has(value);
const jpegEnd=Buffer.from([0xff,0xd9]);
const maxMetadataBytes=1024;
const maxBridgeImageEdge=4096;
const maxBridgeSourcePixels=40_000_000;
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

function projectKey(projectId){
  if((typeof projectId!=='number'&&typeof projectId!=='string')||
    !/^[1-9]\d{0,15}$/.test(String(projectId))||!Number.isSafeInteger(Number(projectId)))throw fail('图片项目标识无效');
  return String(projectId);
}

function imageName(name,contentType){
  const basename=typeof name==='string'?name.split(/[/\\]/u).at(-1).replace(/[\x00-\x1f\x7f]/gu,'').trim():'';
  return Array.from(basename).slice(0,180).join('')||'图片.'+imageExtensions.get(contentType);
}

function jpegDimensions(bytes){
  if(bytes.length<16||bytes[0]!==0xff||bytes[1]!==0xd8)return null;
  let dimensions=null;
  for(let offset=2;offset+4<=bytes.length;){
    if(bytes[offset++]!==0xff)return null;
    while(bytes[offset]===0xff)offset++;
    if(offset+3>bytes.length)return null;
    const marker=bytes[offset++],length=bytes.readUInt16BE(offset);
    if(length<2||offset+length>bytes.length)return null;
    if(marker===0xda)return bytes.lastIndexOf(jpegEnd)>=offset+length?dimensions:null;
    if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker)){
      if(length<8)return null;
      const height=bytes.readUInt16BE(offset+3),width=bytes.readUInt16BE(offset+5);
      if(!width||!height)return null;
      dimensions={width,height};
    }
    offset+=length;
  }
  return null;
}

function validateImage(bytes,contentType){
  if(!Buffer.isBuffer(bytes))throw fail('需要实际的图片数据');
  if(bytes.length>maxChatImageBytes)throw fail('图片不能超过 3 MB',413);
  if(!isChatImageType(contentType))throw fail('仅支持 PNG、JPG、SVG 或静态 WebP 图片',415);
  if(contentType==='image/svg+xml'){
    validateFigmaSvg(bytes);
    return;
  }
  if(contentType==='image/webp'){
    const dimensions=staticWebpDimensions(bytes);
    if(!dimensions)throw fail('请选择格式有效的静态 WebP 图片',415);
    return dimensions;
  }
  if(!(contentType==='image/png'?pngDimensions(bytes):jpegDimensions(bytes)))throw fail('图片文件内容无效或与类型不符',415);
}

export function createChatImageStore(dataDir){
  const base=path.resolve(dataDir),root=path.join(base,'chat-images');

  async function directory(location,create){
    if(create)try{await fs.mkdir(location,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    const info=await fs.lstat(location);
    if(!info.isDirectory()||info.isSymbolicLink())throw fail('聊天图片目录无效',403);
  }

  async function storeImage({projectId,name,contentType,bytes}){
    const project=projectKey(projectId);
    const dimensions=validateImage(bytes,contentType);
    const filename=imageName(name,contentType);
    const id=randomUUID(),folder=path.join(root,project),target=path.join(folder,id),temporary=target+'.tmp';
    const header=Buffer.from(JSON.stringify({name:filename,contentType})+'\n','utf8');
    try{
      await fs.mkdir(base,{recursive:true,mode:0o700});
      await directory(root,true);
      await directory(folder,true);
      const handle=await fs.open(temporary,'wx',0o600);
      try{
        try{await handle.writeFile(Buffer.concat([header,bytes]));}finally{await handle.close();}
        await fs.rename(temporary,target);
      }finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
    }catch(error){if(error.status)throw error;throw fail('聊天图片保存失败',500);}
    return {id,url:`/__local/chat-images/${id}?projectId=${project}`,name:filename,contentType,size:bytes.length,
      ...(dimensions&&{width:dimensions.width,height:dimensions.height})};
  }

  function validateBridgePng(original,bytes){
    const source=staticWebpDimensions(original.bytes),png=pngDimensions(bytes,{verifyContents:true});
    if(!source||source.width*source.height>maxBridgeSourcePixels||!png||bytes.length>maxChatImageBytes||
       Math.max(png.width,png.height)>maxBridgeImageEdge)throw fail('WebP 的 Bridge 图片转换无效或超出尺寸限制',415);
    const sameProportions=(width,height)=>png.width<=width&&png.height<=height&&
      Math.abs(png.width*height-png.height*width)<=Math.max(width,height);
    if(!sameProportions(source.width,source.height)&&!sameProportions(source.height,source.width))
      throw fail('转换图片的尺寸与原 WebP 不符',415);
  }

  async function readBridgePng(file,original){
    let handle;
    try{
      handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const info=await handle.stat();
      if(!info.isFile()||info.size>maxChatImageBytes)throw fail('Bridge 转换图片无效',403);
      const bytes=await handle.readFile();
      validateBridgePng(original,bytes);
      return {...original,bytes,size:bytes.length,contentType:'image/png'};
    }catch(error){
      if(error.code==='ENOENT')return null;
      if(error.code==='ELOOP')throw fail('Bridge 转换图片不允许符号链接',403);
      throw error;
    }finally{await handle?.close();}
  }

  async function readImage(projectId,id,{bridgeRaster=false}={}){
    const project=projectKey(projectId);
    if(typeof id!=='string'||!chatImageIdPattern.test(id))throw fail('图片标识无效');
    const folder=path.join(root,project),target=path.join(folder,id);
    let handle;
    try{
      await directory(root,false);
      await directory(folder,false);
      handle=await fs.open(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const info=await handle.stat();
      if(!info.isFile()||info.size>maxChatImageBytes+maxMetadataBytes)throw fail('聊天图片文件无效',403);
      const stored=await handle.readFile(),newline=stored.indexOf(10);
      if(newline<0||newline>=maxMetadataBytes)throw fail('聊天图片元数据无效',403);
      const metadata=JSON.parse(stored.subarray(0,newline).toString('utf8'));
      const bytes=stored.subarray(newline+1);
      const dimensions=validateImage(bytes,metadata?.contentType);
      if(typeof metadata.name!=='string'||metadata.name!==imageName(metadata.name,metadata.contentType))throw fail('聊天图片元数据无效',403);
      const image={id,name:metadata.name,contentType:metadata.contentType,size:bytes.length,bytes,
        ...(dimensions&&{width:dimensions.width,height:dimensions.height})};
      return bridgeRaster&&image.contentType==='image/webp'
        ? await readBridgePng(target+'.bridge.png',image)||image : image;
    }catch(error){
      if(error.code==='ENOENT')return null;
      if(error.code==='ELOOP')throw fail('聊天图片不允许符号链接',403);
      if(error.status)throw error;
      throw fail('聊天图片读取失败',500);
    }finally{await handle?.close();}
  }

  async function storeBridgePng(projectId,id,bytes){
    const project=projectKey(projectId);
    const original=await readImage(project,id);
    if(!original)throw fail('此项目中没有这张图片',404);
    if(original.contentType!=='image/webp')throw fail('只有 WebP 附件需要提供 Bridge 转换图片',415);
    validateBridgePng(original,bytes);
    const folder=path.join(root,project);
    await directory(folder,false);
    const file=path.join(folder,id+'.bridge.png'),temporary=file+'.'+randomUUID()+'.tmp';
    try{
      await fs.writeFile(temporary,bytes,{mode:0o600,flag:'wx'});
      try{await fs.link(temporary,file);}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        if(!await readBridgePng(file,original))throw fail('无法核对已保存的 WebP 转换图片',409);
      }
    }finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
    return {id,contentType:'image/png'};
  }

  return {storeImage,readImage,storeBridgePng};
}
