import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createFigmaAuthorship} from '../../../网页端/workbench/server/figma-authorship.mjs';
import {createFigmaAuthorshipHeatmap,createFigmaAuthorshipViewport} from '../../../网页端/workbench/server/figma-authorship-heatmap.mjs';

const projectId='1',fileKey='HeatmapFixture';
const target={projectId,fileKey,pageId:'0:1',source:'bridge',sessionId:'paired',selectionRevision:3,targetNodeIds:['1:1']};
const title={id:'1:1',name:'Current title',x:-15,y:38,width:0,height:60};
const frame={id:'1:2',name:'Page frame',x:-45,y:20,width:150,height:120};
const geometry={pageId:'0:1',pageName:'Test page',nodes:[title],anchors:[frame],truncated:false};

async function fixture(t){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-authorship-heatmap-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const authorship=createFigmaAuthorship(directory);
  const state={
    binding:{projectId,fileKey},
    context:{...target,nodes:[{id:'1:1'}],selection:{supportsAuthorshipGeometry:true}},
    geometry,
    commands:[],
  };
  const workspaceService={get:async()=>state.binding,capture:async(_,input)=>input};
  const bridge={
    getContext:async()=>state.context,
    execute:async command=>{
      state.commands.push(command);
      state.afterDispatch?.();
      return {ok:true,result:{fileKey:state.replyFile||fileKey,sessionId:'paired',
        data:{format:'AUTHORSHIP_GEOMETRY',content:state.geometry}}};
    },
  };
  const read=createFigmaAuthorshipHeatmap({authorship,workspaceService,bridge,nativeGeometry:async parameters=>{
    state.commands.push(parameters);
    return state.geometry;
  }});
  const record=(operation,id='1:1')=>authorship.record({projectId,fileKey,source:'bridge',operation,nodes:[{id,name:'Recorded name'}]});
  return {state,record,history:()=>authorship.list(projectId,fileKey,workspaceService.get),read};
}

test('heatmap uses current layer geometry, preserves proven creation and editing, and leaves other layers neutral',async t=>{
  const f=await fixture(t);
  f.record('create');
  f.record('edit');
  const result=await f.read(projectId,{target,scope:'selection',nodeIds:[frame.id]});
  const {nodes,anchors,bounds}=result;
  assert.deepEqual(nodes,[{...title,operation:'edit',actions:['create','edit']}]);
  assert.deepEqual(anchors,[frame]);
  assert.deepEqual(bounds,{x:-45,y:20,width:150,height:120});
  assert.deepEqual(f.state.commands[0].nodeIds,[title.id]);
  assert.equal(f.state.commands[0].pageId,'0:1');
  assert.equal(f.state.commands[0].selectionRevision,3);
  assert.equal((await f.history()).nodes[0].actions,undefined);
});

test('heatmap rejects a stale selection, wrong file receipt, or an unrequested coloured layer',async t=>{
  const f=await fixture(t);
  f.record('create');
  const load=()=>f.read(projectId,{target,scope:'page'});
  f.state.replyFile='OtherDraft';
  await assert.rejects(load,{status:502});
  delete f.state.replyFile;
  f.state.afterDispatch=()=>{f.state.context={...f.state.context,selectionRevision:4};};
  await assert.rejects(load,{status:409});
  f.state.context={...f.state.context,selectionRevision:3};
  delete f.state.afterDispatch;
  f.state.geometry={...geometry,nodes:[frame]};
  await assert.rejects(load,{status:502});
  f.state.binding={projectId,fileKey:'OtherDraft'};
  await assert.rejects(load,{status:409});
});

test('manual provenance is independent of AI history and editor activity never implies manual authorship',async t=>{
  const f=await fixture(t);
  f.record('create');
  const aiHistory=await f.history();
  f.record('manual');
  assert.deepEqual(await f.history(),aiHistory);
  f.state.context.selection.supportsAuthorshipActivity=true;
  f.state.geometry={...geometry,activity:[title,frame]};
  const map=await f.read(projectId,{target,scope:'page'});
  assert.equal(f.state.commands[0].includeActivity,true);
  assert.equal(map.activityAvailable,true);
  assert.deepEqual(map.nodes,[
    {...title,operation:'manual',actions:['create','manual','activity']},
    {...frame,operation:'activity',actions:['activity']},
  ]);
  delete f.state.context.selection.supportsAuthorshipActivity;
  await assert.rejects(f.read(projectId,{target,scope:'page'}),{status:502});
});

test('native heatmap bounds the history query and keeps the geometry of an empty page honest',async t=>{
  const f=await fixture(t);
  for(let i=0;i<121;i++)f.record('write','2:'+i);
  f.state.geometry={...geometry,nodes:[],anchors:[],bounds:null};
  const result=await f.read(projectId,{target:{...target,source:'native-link'},scope:'page'});
  assert.equal(result.source,'native-link');
  assert.deepEqual(result.nodes,[]);
  assert.equal(result.bounds,null);
  assert.equal(result.truncated,true);
  assert.equal(f.state.commands[0].nodeIds.length,120);
  assert.equal(f.state.commands[0].nodeIds[0],'2:120');
});

test('canvas viewport generates only verified geometry, with an independent page-scope sample',async()=>{
  const commands=[],geometryReads=[];
  const viewport={pageId:target.pageId,zoom:1.5,bounds:{x:0,y:0,width:400,height:200},
    windowSpace:{x:100,y:50},canvasSpace:{x:40,y:20}};
  const context={...target,nodes:[{id:'1:1'}],selection:{supportsAuthorshipViewport:true}};
  const workspaceService={get:async()=>({projectId,fileKey})};
  const bridge={getContext:async()=>context,execute:async command=>{
    commands.push(command);
    return {ok:true,result:{fileKey,sessionId:target.sessionId,data:{format:'AUTHORSHIP_VIEWPORT',content:viewport}}};
  }};
  const lookup=createFigmaAuthorshipViewport({workspaceService,bridge,readHeatmap:async(id,body)=>{
    geometryReads.push([id,body]);
    return {nodes:[title],fileKey,pageId:target.pageId,scope:body.scope};
  }});
  const sample=await lookup(projectId,{target,scope:'page',includeGeometry:true});
  assert.deepEqual(sample.viewport,viewport);
  assert.deepEqual(sample.heatmap.nodes,[title]);
  assert.equal(geometryReads[0][1].target.targetKind,'selection');
  assert.deepEqual(commands[0],{projectId,fileKey,sessionId:target.sessionId,pageId:target.pageId,
    type:'get-authorship-viewport',signal:undefined});
  context.selectionRevision=4;
  const update=await lookup(projectId,{target,scope:'page',includeGeometry:false});
  assert.equal(update.heatmap,undefined);
  await assert.rejects(lookup(projectId,{target,scope:'selection',includeGeometry:false}),{status:409});
  assert.equal(commands.length,2);
});

test('canvas viewport suppresses a sample if the linked file or page changes during the read',async()=>{
  const context={...target,nodes:[{id:'1:1'}],selection:{supportsAuthorshipViewport:true}};
  const bridge={getContext:async()=>context,execute:async()=>{
    context.pageId='0:2';
    return {ok:true,result:{fileKey,sessionId:target.sessionId,data:{format:'AUTHORSHIP_VIEWPORT',content:{pageId:target.pageId}}}};
  }};
  const lookup=createFigmaAuthorshipViewport({workspaceService:{get:async()=>({projectId,fileKey})},bridge});
  await assert.rejects(lookup(projectId,{target,scope:'page',includeGeometry:false}),{status:409});
});
