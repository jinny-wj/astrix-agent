import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {isFigmaLayerId} from './figma-bridge.mjs';

const validProject=id=>/^[1-9]\d{0,15}$/.test(id)&&Number.isSafeInteger(Number(id));
const validFile=fileKey=>typeof fileKey==='string'&&/^[-A-Za-z0-9_]{1,128}$/.test(fileKey);
const sources=new Set(['native-link','bridge']);
const operations=new Set(['create','edit','write']);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

export function createFigmaAuthorship(dataDir){
  const directory=path.join(dataDir,'figma-authorship');
  const storageFile=(projectId,fileKey)=>path.join(directory,
    createHash('sha256').update(JSON.stringify([projectId,fileKey])).digest('hex')+'.json');

  function read(projectId,fileKey){
    try{
      const index=JSON.parse(fs.readFileSync(storageFile(projectId,fileKey),'utf8'));
      if(index.projectId!==projectId||index.fileKey!==fileKey||!Array.isArray(index.nodes))
        throw fail('Figma 写入记录无法读取',500);
      return index.nodes;
    }catch(error){
      if(error.code==='ENOENT')return [];
      throw error;
    }
  }

  function record({projectId,fileKey,source,operation,nodes}){
    projectId=String(projectId);
    if(!validProject(projectId)||!validFile(fileKey)||!sources.has(source)||!operations.has(operation)||!Array.isArray(nodes))return;
    const writtenAt=new Date().toISOString();
    const changed=new Map();
    for(const node of nodes){
      if(!isFigmaLayerId(node?.id,200))continue;
      const name=(typeof node.name==='string'&&node.name.trim().slice(0,160))||node.id;
      changed.set(node.id,{id:node.id,name,source,writtenAt,operation});
    }
    if(!changed.size)return;
    const previous=read(projectId,fileKey);
    for(const node of previous){
      const update=changed.get(node.id);
      if(!update)continue;
      const actions=Array.isArray(node.actions)?node.actions:[node.operation];
      update.actions=[...new Set([...actions.filter(action=>operations.has(action)),operation])];
    }
    const next=[...changed.values(),...previous.filter(node=>!changed.has(node.id))];
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const file=storageFile(projectId,fileKey),temporary=file+'.'+randomUUID()+'.tmp';
    try{
      fs.writeFileSync(temporary,JSON.stringify({projectId,fileKey,nodes:next}),{mode:0o600,flag:'wx'});
      fs.renameSync(temporary,file);
    }finally{
      fs.rmSync(temporary,{force:true});
    }
  }

  async function history(projectId,fileKey,getWorkspace){
    if(!validProject(projectId)||!validFile(fileKey))throw fail('请指定当前 Astrix 项目和 Figma 文件');
    const workspace=await getWorkspace(projectId);
    if(workspace.fileKey!==fileKey||String(workspace.projectId)!==projectId)
      throw fail('当前项目已切换 Figma 文件，请重新读取写入记录',409);
    return {projectId,fileKey,nodes:read(projectId,fileKey)};
  }
  async function list(projectId,fileKey,getWorkspace){
    const {nodes}=await history(projectId,fileKey,getWorkspace);
    return {projectId,fileKey,nodes:nodes.map(({actions,...node})=>node)};
  }
  return {record,history,list};
}
