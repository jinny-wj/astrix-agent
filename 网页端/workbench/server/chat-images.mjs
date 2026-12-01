import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {validateFigmaSvg} from './figma-svg-validation.mjs';
import {staticWebpDimensions} from './figma-webp.mjs';

export const maxChatImageBytes=3*1024*1024;
export const chatImageIdPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const imageExtensions=new Map([['image/png','png'],['image/jpeg','jpg'],['image/svg+xml','svg'],['image/webp','webp']]);
export const isChatImageType=value=>imageExtensions.has(value);
const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);
const jpegEnd=Buffer.from([0xff,0xd9]);
const maxMetadataBytes=1024;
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

function pngDimensions(bytes){
  if(bytes.length<45||!bytes.subarray(0,8).equals(pngSignature)||bytes.readUInt32BE(8)!==13||
    bytes.toString('ascii',12,16)!=='IHDR')return null;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  if(!width||!height||width>0x7fffffff||height>0x7fffffff)return null;
  let data=false;
  for(let offset=33;offset+12<=bytes.length;){
    const length=bytes.readUInt32BE(offset),end=offset+12+length;
    if(end>bytes.length)return null;
    const type=bytes.toString('ascii',offset+4,offset+8);
    if(type==='IDAT'&&length)data=true;
    if(type==='IEND')return length===0&&end===bytes.length&&data?{width,height}:null;
    offset=end;
  }
  return null;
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
    if(!staticWebpDimensions(bytes))throw fail('请选择格式有效的静态 WebP 图片',415);
    return;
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
    validateImage(bytes,contentType);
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
    return {id,url:`/__local/chat-images/${id}?projectId=${project}`,name:filename,contentType,size:bytes.length};
  }

  async function readImage(projectId,id){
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
      validateImage(bytes,metadata?.contentType);
      if(typeof metadata.name!=='string'||metadata.name!==imageName(metadata.name,metadata.contentType))throw fail('聊天图片元数据无效',403);
      return {id,name:metadata.name,contentType:metadata.contentType,size:bytes.length,bytes};
    }catch(error){
      if(error.code==='ENOENT')return null;
      if(error.code==='ELOOP')throw fail('聊天图片不允许符号链接',403);
      if(error.status)throw error;
      throw fail('聊天图片读取失败',500);
    }finally{await handle?.close();}
  }

  return {storeImage,readImage};
}
