'use strict';

const refreshInterval=4_000;
const sampleInterval=120;
const proofLifetime=4_000;
const bindingPattern=/^[-_A-Za-z0-9]{1,256}$/;
const pagePattern=/^\d+:\d+$/;
const filters=new Set(['all','create','edit','write','manual','activity']);

function normalizeRequest(value){
  const {target,scope,filter}=value||{};
  const projectId=String(target?.projectId??'');
  if(!/^[1-9]\d{0,15}$/.test(projectId)||!Number.isSafeInteger(Number(projectId))||target?.source!=='bridge'||
    typeof target.fileKey!=='string'||!bindingPattern.test(target.fileKey)||
    typeof target.sessionId!=='string'||!bindingPattern.test(target.sessionId)||
    typeof target.pageId!=='string'||target.pageId.length>200||!pagePattern.test(target.pageId)||
    !['page','selection'].includes(scope)||!filters.has(filter))return null;
  const {fileKey,sessionId,pageId,selectionRevision,targetNodeIds}=target;
  const identity={projectId,fileKey,sessionId,pageId,source:'bridge'};
  if(scope==='page')return {target:identity,scope,filter};
  if(!Number.isSafeInteger(selectionRevision)||selectionRevision<1||!Array.isArray(targetNodeIds)||
    !targetNodeIds.length||targetNodeIds.length>100||
    targetNodeIds.some(id=>typeof id!=='string'||!id.length||id.length>200)||new Set(targetNodeIds).size!==targetNodeIds.length)return null;
  return {target:{...identity,selectionRevision,targetNodeIds:[...targetNodeIds].sort()},scope,filter};
}

const sameDocument=(host,entry)=>host?.ready&&host.guestId===entry.guestId&&host.generation===entry.generation&&
  host.fileKey===entry.target.fileKey&&host.projectId===entry.target.projectId;
const pullKey=({fileKey,sessionId})=>fileKey+'/'+sessionId;

class FigmaNativeHeatmap {
  constructor({getHost,overlay,read,onStatus=()=>{}}){
    this.getHost=getHost;
    this.overlay=overlay;
    this.read=read;
    this.onStatus=onStatus;
    this.pulls=new Map();
    this.request=null;
  }

  observePull({fileKey,sessionId,guestId,generation}){
    if(typeof fileKey!=='string'||typeof sessionId!=='string'||!bindingPattern.test(fileKey)||!bindingPattern.test(sessionId))return;
    const host=this.getHost();
    if(!host?.ready||host.fileKey!==fileKey||host.guestId!==guestId||host.generation!==generation)return;
    const key=pullKey({fileKey,sessionId});
    this.pulls.delete(key);
    this.pulls.set(key,{guestId,generation,seen:Date.now()});
    while(this.pulls.size>16)this.pulls.delete(this.pulls.keys().next().value);
  }

  status(entry,active,pending,reason=''){
    const {projectId,fileKey,pageId,sessionId}=entry.target;
    const result={projectId,fileKey,pageId,sessionId,scope:entry.scope,filter:entry.filter,active,pending,reason};
    if(JSON.stringify(entry.status)!==JSON.stringify(result)){
      entry.status=result;
      this.onStatus(result);
    }
    return result;
  }

  set(value){
    const normalized=normalizeRequest(value);
    const host=this.getHost();
    if(!normalized||!host?.ready||host.projectId!==normalized.target.projectId||host.fileKey!==normalized.target.fileKey){
      return {active:false,pending:false,reason:'请先在 Astrix 打开当前 Figma 稿件'};
    }
    const key=JSON.stringify([normalized.target,normalized.scope]);
    const previous=this.request;
    if(previous?.key===key&&sameDocument(host,previous)){
      previous.filter=normalized.filter;
      if(previous.viewport&&host.visible)this.draw(previous,host);
      return this.status(previous,Boolean(previous.status?.active),Boolean(previous.status?.pending),previous.status?.reason);
    }
    this.clear();
    const entry={...normalized,key,guestId:host.guestId,generation:host.generation,controller:new AbortController(),
      waitingSince:Date.now(),lastGeometry:0,viewport:null,nodes:null};
    this.request=entry;
    this.schedule(entry,0);
    return this.status(entry,false,true);
  }

  draw(entry,host){
    if(this.request!==entry||!host?.visible||!sameDocument(host,entry)||!this.hasProof(entry))return;
    const state=this.overlay.render({viewBounds:host.bounds,viewZoomFactor:host.zoomFactor,viewport:entry.viewport,nodes:entry.nodes,filter:entry.filter});
    this.overlayChanged(state);
  }

  overlayChanged(state){
    const entry=this.request;
    if(!entry?.viewport||!sameDocument(this.getHost(),entry)||!this.hasProof(entry))return;
    if(state.reason==='failed'||state.reason==='invalid')return this.clear('画布叠层无法显示，可在 AI 热区中查看坐标');
    const active=state.visible||state.reason==='outside';
    this.status(entry,active,!active);
  }

  hasProof(entry){
    const proof=this.pulls.get(pullKey(entry.target));
    return proof?.guestId===entry.guestId&&proof.generation===entry.generation&&Date.now()-proof.seen<proofLifetime;
  }

  schedule(entry,delay=sampleInterval){
    if(this.request!==entry)return;
    entry.timer=setTimeout(()=>{void this.sample(entry);},delay);
    entry.timer.unref();
  }

  async sample(entry){
    const host=this.getHost();
    if(this.request!==entry)return;
    if(!sameDocument(host,entry))return this.clear('Figma 画布已切换');
    if(!host.visible||!this.hasProof(entry)){
      this.overlay.hide();
      if(Date.now()-entry.waitingSince>=proofLifetime)
        return this.clear('请在 Astrix 内嵌的当前 Figma 稿件运行并连接新版写入插件');
      this.status(entry,false,true);
      this.schedule(entry,180);
      return;
    }
    entry.waitingSince=Date.now();
    const includeGeometry=!entry.nodes||Date.now()-entry.lastGeometry>=refreshInterval;
    try{
      const value=await this.read(entry.target,{scope:entry.scope,includeGeometry,signal:entry.controller.signal});
      const current=this.getHost();
      if(this.request!==entry)return;
      if(!sameDocument(current,entry))return this.clear('Figma 画布已切换');
      const {projectId,fileKey,sessionId,pageId}=entry.target;
      if(value?.projectId!==projectId||value.fileKey!==fileKey||value.sessionId!==sessionId||
        value.pageId!==pageId||value.viewport?.pageId!==pageId||
        (includeGeometry&&(!Array.isArray(value.heatmap?.nodes)||value.heatmap.nodes.length>180||
          value.heatmap.fileKey!==fileKey||value.heatmap.pageId!==pageId||value.heatmap.scope!==entry.scope)))
        return this.clear('无法核对当前画布的热区坐标');
      if(includeGeometry){
        entry.nodes=value.heatmap.nodes;
        entry.lastGeometry=Date.now();
      }
      entry.viewport={...value.viewport,sampledAt:value.viewport.sampledAt??Date.now()};
      if(current.visible&&this.hasProof(entry))this.draw(entry,current);
      else this.overlay.hide();
      this.schedule(entry);
    }catch(error){
      if(this.request!==entry)return;
      this.clear(error?.message||'读取 Figma 画布热区失败，请重试');
    }
  }

  clear(reason=''){
    const entry=this.request;
    this.request=null;
    if(entry){
      clearTimeout(entry.timer);
      entry.controller.abort();
    }
    this.overlay.hide();
    return entry?this.status(entry,false,false,reason):{active:false,pending:false,reason};
  }

  reset(){
    this.pulls.clear();
    return this.clear();
  }

  dispose(){
    this.reset();
    this.overlay.dispose();
  }
}

module.exports={FigmaNativeHeatmap};
