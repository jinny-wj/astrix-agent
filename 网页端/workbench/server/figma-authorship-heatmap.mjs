import {isFigmaLayerId} from './figma-bridge.mjs';

const maxNodes=120;
const maxAnchors=80;
const maxActivity=60;
const operations=new Set(['create','edit','write','manual']);
const pagePattern=/^\d+:\d+$/;
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const changed=()=>fail('Figma 页面或选区已变更，请重新读取热区');
const invalidGeometry=()=>fail('Figma 返回的图层位置无效，请刷新热区',502);

function geometryRows(value,limit){
  if(!Array.isArray(value)||value.length>limit)throw invalidGeometry();
  const ids=new Set();
  return value.map(row=>{
    if(!isFigmaLayerId(row?.id,200)||ids.has(row.id)||typeof row.name!=='string')throw invalidGeometry();
    const {id,name,x,y,width,height}=row;
    if(![x,y,width,height,x+width,y+height].every(Number.isFinite)||width<0||height<0)throw invalidGeometry();
    ids.add(id);
    return {id,name:name.slice(0,200),x,y,width,height};
  });
}

function boundsOf(rows){
  if(!rows.length)return null;
  const x=Math.min(...rows.map(row=>row.x)),y=Math.min(...rows.map(row=>row.y));
  const width=Math.max(...rows.map(row=>row.x+row.width))-x;
  const height=Math.max(...rows.map(row=>row.y+row.height))-y;
  if(!Number.isFinite(width)||!Number.isFinite(height))throw invalidGeometry();
  return {x,y,width,height};
}

export function createFigmaAuthorshipHeatmap({authorship,workspaceService,bridge,nativeGeometry}){
  async function readBridge({projectId,target,scope,nodeIds,signal}){
    const captured=await workspaceService.capture(projectId,target);
    const {pageId,selectionRevision}=captured;
    const live=await bridge.getContext(captured);
    if(pageId!==target.pageId||live.pageId!==pageId||live.selectionRevision!==selectionRevision)throw changed();
    if(scope==='selection'&&(!captured.targetNodeIds.length||
      captured.targetNodeIds.length!==live.nodes.length||live.selection?.selectionTruncated)){
      throw fail('请在 Figma 中选择要查看热区的图层，或切换到整页');
    }
    if(live.selection?.supportsAuthorshipGeometry!==true)throw fail('请在当前稿件中运行新版 Astrix 写入插件，再读取热区');
    signal?.throwIfAborted();
    const includeActivity=live.selection?.supportsAuthorshipActivity===true;
    const reply=await bridge.execute({...captured,type:'get-authorship-geometry',scope,nodeIds,signal,...(includeActivity&&{includeActivity:true})});
    if(!reply?.ok)throw fail(typeof reply?.error==='string'?reply.error:'Figma 插件未返回图层位置');
    const {result}=reply;
    if(result?.fileKey!==captured.fileKey||result.sessionId!==captured.sessionId||result.data?.format!=='AUTHORSHIP_GEOMETRY'){
      throw invalidGeometry();
    }
    const confirmed=await bridge.getContext(captured);
    if(confirmed.pageId!==pageId||confirmed.selectionRevision!==selectionRevision)throw changed();
    const content=result.data.content;
    if(!includeActivity&&content?.activity!==undefined)throw invalidGeometry();
    return includeActivity?{...content,activityAvailable:true}:content;
  }

  return async function read(projectId,body,signal){
    const {target,scope}=body||{};
    if(!projectId||!target||String(target.projectId)!==projectId||!pagePattern.test(target.pageId||'')||
      !['bridge','native-link'].includes(target.source)||!['page','selection'].includes(scope)){
      throw fail('请连接当前 Figma 设计稿并选择热区范围',400);
    }
    signal?.throwIfAborted();
    const {fileKey,nodes:history}=await authorship.history(projectId,target.fileKey,workspaceService.get);
    const confirmed=history.filter(node=>isFigmaLayerId(node?.id,200)&&operations.has(node.operation));
    const requested=new Map(confirmed.slice(0,maxNodes).map(node=>[node.id,node]));
    const parameters={projectId,target,scope,nodeIds:[...requested.keys()],signal};
    if(target.source==='native-link'&&!nativeGeometry)throw fail('请连接 Figma 客户端或在当前稿件运行 Astrix 写入插件');
    const geometry=await (target.source==='bridge'?readBridge(parameters):nativeGeometry(parameters));
    signal?.throwIfAborted();
    const current=await workspaceService.get(projectId);
    if(String(current.projectId)!==projectId||current.fileKey!==fileKey||geometry?.pageId!==target.pageId)throw changed();
    if(typeof geometry.pageName!=='string'||typeof geometry.truncated!=='boolean')throw invalidGeometry();
    const anchors=geometryRows(geometry.anchors,maxAnchors);
    const nodes=geometryRows(geometry.nodes,maxNodes).map(row=>{
      const record=requested.get(row.id);
      if(!record)throw invalidGeometry();
      const actions=new Set(Array.isArray(record.actions)?record.actions.filter(action=>operations.has(action)):[]);
      actions.add(record.operation);
      return {...row,operation:record.operation,actions:[...actions]};
    });
    if(geometry.activityAvailable){
      const observed=geometryRows(geometry.activity,maxActivity);
      const known=new Map(nodes.map(node=>[node.id,node]));
      for(const row of observed){
        const node=known.get(row.id);
        if(node)node.actions.push('activity');
        else nodes.push({...row,operation:'activity',actions:['activity']});
      }
    }
    return {projectId,fileKey,pageId:geometry.pageId,pageName:geometry.pageName.slice(0,200),scope,source:target.source,
      bounds:boundsOf([...anchors,...nodes]),anchors,nodes,truncated:geometry.truncated||confirmed.length>maxNodes,
      ...(geometry.activityAvailable&&{activityAvailable:true})};
  };
}

export function createFigmaAuthorshipViewport({workspaceService,bridge,readHeatmap}){
  return async function read(projectId,body,signal){
    const {target,scope,includeGeometry}=body||{};
    if(!projectId||!target||String(target.projectId)!==projectId||target.source!=='bridge'||
      typeof target.sessionId!=='string'||!pagePattern.test(target.pageId||'')||
      !['page','selection'].includes(scope)||typeof includeGeometry!=='boolean'){
      throw fail('请指定当前 Figma 插件会话、页面和热区范围',400);
    }
    const context=async()=>{
      signal?.throwIfAborted();
      const binding=await workspaceService.get(projectId);
      if(String(binding.projectId)!==projectId||!binding.fileKey||binding.fileKey!==target.fileKey)throw changed();
      const live=await bridge.getContext({projectId,fileKey:target.fileKey,sessionId:target.sessionId});
      if(live.fileKey!==target.fileKey||live.sessionId!==target.sessionId||live.pageId!==target.pageId)throw changed();
      const ids=live.nodes.map(node=>node.id);
      if(scope==='selection'&&(target.selectionRevision!==live.selectionRevision||!ids.length||
        live.selection?.selectionTruncated||!Array.isArray(target.targetNodeIds)||target.targetNodeIds.length!==ids.length||
        new Set(target.targetNodeIds).size!==ids.length||ids.some(id=>!target.targetNodeIds.includes(id))))throw changed();
      return {...live,source:'bridge',targetKind:ids.length?'selection':'page',targetNodeIds:ids};
    };
    const captured=await context();
    if(captured.selection?.supportsAuthorshipViewport!==true)throw fail('请在内嵌 Figma 画布中运行新版 Astrix 写入插件');
    const heatmap=includeGeometry?await readHeatmap(projectId,{target:captured,scope},signal):undefined;
    const {fileKey,sessionId,pageId}=captured;
    const reply=await bridge.execute({projectId,fileKey,sessionId,pageId,type:'get-authorship-viewport',signal});
    const result=reply?.result;
    if(!reply?.ok)throw fail(typeof reply?.error==='string'?reply.error:'无法读取当前 Figma 视口');
    if(result?.fileKey!==fileKey||result.sessionId!==sessionId||result.data?.format!=='AUTHORSHIP_VIEWPORT'||
      result.data.content?.pageId!==pageId)throw invalidGeometry();
    await context();
    signal?.throwIfAborted();
    return {projectId,fileKey,sessionId,pageId,viewport:result.data.content,...(heatmap&&{heatmap})};
  };
}
