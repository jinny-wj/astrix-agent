import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createWorkbenchApplication} from '../../../网页端/workbench/server/application.mjs';
import {createFigmaMotion} from '../../../网页端/workbench/server/figma-motion.mjs';
import {createPluginHarness,createPluginUiHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const projectId='1';
const nodeId='1:2';
const fileKey='FixtureMotionFile';
const url=`https://www.figma.com/design/${fileKey}/Test?node-id=1-2`;
const target={fileKey,nodeId};
const preview={contentType:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC'};

async function fixture(t){
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-motion-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  let beforeDispatch=()=>{},writes=0,ignoreWrite=false,unavailable=false;
  const requests=[];
  const binding={projectId,fileKey,url};
  const workspaceService={async get(id){return {...binding,projectId:id};}};
  const page={id:'0:1',type:'PAGE'};
  const parent={id:'1:1',type:'FRAME',parent:page};
  const node={id:nodeId,name:'测试矩形',type:'RECTANGLE',opacity:0.8,parent,
    animationStyles:[],timelines:[{id:'1:1',duration:0.2}],
    tracks:{},
    get manualKeyframeTracks(){if(unavailable)throw Error('"manualKeyframeTracks" is not a supported API');return this.tracks;},
    applyManualKeyframeTrack(field,track){
      writes++;
      if(ignoreWrite)return;
      assert.equal(field.type,'PROPERTY');
      this.tracks[field.name]={...track,id:track.id??`track-${writes}`,baseValue:track.baseValue??{type:'FLOAT',value:0.8},
        keyframes:track.keyframes.map((key,index)=>({...key,id:`frame-${writes}-${index}`}))};
    },
    setTimelineDuration(id,duration){assert.equal(this.timelines[0].id,id);this.timelines[0].duration=duration;},
  };
  const secondNode=Object.assign(Object.create(node),{id:'1:3',name:'第二个图层',tracks:{},timelines:[{id:'1:1',duration:0.2}]});
  const nodes=new Map([[node.id,node],[secondNode.id,secondNode]]);
  const mcp={async use(request){
    await beforeDispatch(request);
    await request.beforeCall();
    requests.push(request);
    const output=await runInNewContext('(async()=>{'+request.code+'})()',{
      figma:{getNodeByIdAsync:async id=>nodes.get(id)||null},
    });
    return JSON.parse(JSON.stringify(output,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value));
  }};
  const manager=()=>createFigmaMotion({workspaceService,mcp,dataDir});
  return {dataDir,binding,node,secondNode,mcp,requests,manager,service:manager(),
    get writes(){return writes;},
    beforeDispatch(callback){beforeDispatch=callback;},
    ignoreWrite(){ignoreWrite=true;},
    setUnavailable(){unavailable=true;},
  };
}

function animated(value){
  return {id:'fixture-existing',baseValue:{type:'FLOAT',value:0.8},keyframes:[
    {id:'existing-1',timelinePosition:0,value:{type:'FLOAT',value},easing:{type:'LINEAR'}},
    {id:'existing-2',timelinePosition:0.2,value:{type:'FLOAT',value:0.9},easing:{type:'EASE_OUT'}},
  ]};
}

const inspect=f=>f.service.perform(projectId,{action:'inspect',...target});
const fade=(f,revision)=>f.service.perform(projectId,{action:'apply',...target,revision,presetId:'astrix-fade-in'});

test('applies a native preset, extends its timeline when needed and verifies real keyframes',async t=>{
  const f=await fixture(t);
  const rotation=animated(10);
  const opacity=animated(0.5);
  f.node.tracks={OPACITY:opacity,ROTATION:rotation,fills:{0:{id:'unrelated-fill'}}};
  const before=await inspect(f);
  assert.deepEqual(before.target,{id:nodeId,name:'测试矩形',fileKey});
  assert.equal(before.canApply,true);
  assert.equal(before.canSave,false);
  assert.equal(f.writes,0);

  const applied=await fade(f,before.revision);
  assert.equal(applied.applied,true);
  assert.deepEqual(applied.mutatedNodeIds,[nodeId,'1:1']);
  assert.deepEqual(applied.tracks[0].keyframes,[{time:0,value:0,easing:'LINEAR'},{time:0.45,value:1,easing:'EASE_OUT'}]);
  assert.equal(f.node.opacity,0.8);
  assert.equal(f.node.tracks.OPACITY.id,opacity.id);
  assert.deepEqual(f.node.tracks.OPACITY.baseValue,opacity.baseValue);
  assert.strictEqual(f.node.tracks.ROTATION,rotation);
  assert.equal(f.node.tracks.fills[0].id,'unrelated-fill');
  assert.equal(f.node.timelines[0].duration,0.45);
  assert.equal(f.requests[0].skillNames,'figma-use,figma-use-motion');
  assert.equal(f.requests[1].skillNames,'figma-use,figma-use-motion,figma-generate-design');
  await assert.rejects(fade(f,before.revision),/已变化/);
  assert.equal(f.writes,1);
});

test('a changed local selection or a remotely changed track never consumes an earlier motion revision',async t=>{
  const f=await fixture(t);
  const before=await inspect(f);
  f.beforeDispatch(()=>{f.binding.url=url.replace('1-2','1-3');});
  await assert.rejects(fade(f,before.revision),/选区已变化/);
  assert.equal(f.requests.length,1);
  assert.equal(f.writes,0);

  f.binding.url=url;
  f.beforeDispatch(()=>{});
  f.node.tracks.OPACITY=animated(0.5);
  await assert.rejects(fade(f,before.revision),/轨道或目标图层已变化/);
  assert.equal(f.writes,0);
  await assert.rejects(f.service.perform('2',{action:'apply',...target,revision:before.revision,presetId:'astrix-fade-in'}),/重新读取/);
});

test('preserves combined-axis tracks and refuses writes without a verified result',async t=>{
  const f=await fixture(t);
  f.node.tracks.TRANSLATION_XY={keyframes:[]};
  const before=await inspect(f);
  await assert.rejects(f.service.perform(projectId,{action:'apply',...target,revision:before.revision,presetId:'astrix-slide-in'}),/冲突/);
  assert.equal(f.writes,0);

  f.ignoreWrite();
  await assert.rejects(fade(f,before.revision),/尚未确认/);
  assert.equal(f.writes,1);
  assert.equal(f.node.tracks.OPACITY,undefined);
});

test('saves complete selected tracks per project and serializes concurrent library changes',async t=>{
  const f=await fixture(t);
  f.node.tracks.OPACITY=animated(0.4);
  const before=await inspect(f);
  const save=name=>f.service.perform(projectId,{action:'save',...target,revision:before.revision,name});
  const [first,second,retry]=await Promise.all([save('淡入变体'),save('个人示例'),save('淡入变体')]);
  assert.equal(first.preset.id,retry.preset.id);
  const restored=await f.manager().list(projectId);
  assert.deepEqual(new Set(restored.presets.filter(preset=>preset.source==='saved')),new Set([first.preset,second.preset]));
  assert.equal((await f.manager().list('2')).presets.some(preset=>preset.source==='saved'),false);
  assert.equal(f.writes,0);

  f.node.animationStyles=[{id:'complex-asset-style'}];
  const complex=await inspect(f);
  assert.equal(complex.canSave,false);
  await assert.rejects(f.service.perform(projectId,{action:'save',...target,revision:complex.revision,name:'复杂动画'}),/无法完整收录/);
});

test('stores only recognized bounded preview images and keeps legacy presets usable',async t=>{
  const f=await fixture(t);
  f.node.tracks.OPACITY=animated(0.4);
  const state=await inspect(f);
  const input={action:'save',...target,revision:state.revision,name:'本地预设'};
  const external={contentType:'image/png',base64:'https://outside.test/a.png'};
  const wronglyTyped={contentType:'image/jpeg',base64:preview.base64};
  const oversized={contentType:'image/png',base64:Buffer.alloc(128*1024+1).toString('base64')};
  const svg={contentType:'image/svg+xml',base64:Buffer.from('<svg/>').toString('base64')};
  for(const [sample,status] of [[external,400],[wronglyTyped,415],[oversized,413],[svg,415]]){
    await assert.rejects(f.service.perform(projectId,{...input,preview:sample}),error=>error.status===status);
  }
  assert.equal(f.requests.length,1);
  const legacy=await f.service.perform(projectId,input);
  const saved=await f.service.perform(projectId,{...input,preview:{...preview,path:'/tmp/private.png'}});
  assert.deepEqual(saved.preset.preview,preview);
  const retry=await f.service.perform(projectId,{...input,preview});
  assert.equal(saved.preset.id,retry.preset.id);
  const loaded=await f.manager().list(projectId);
  assert.deepEqual(loaded.presets.filter(item=>item.source==='saved'),[legacy.preset,saved.preset]);
  assert.equal((await f.manager().list('2')).presets.some(item=>item.preview),false);
  assert.equal(f.requests.some(request=>request.code.includes(preview.base64)),false);
  assert.equal(f.writes,0);
});

test('handles branches, locked targets and a Figma account without Motion beta',async t=>{
  const f=await fixture(t);
  f.binding.fileKey='FixtureMotionBranch';
  f.binding.url=`https://www.figma.com/design/${fileKey}/branch/${f.binding.fileKey}/Review?node-id=1-2`;
  const branch=await f.service.perform(projectId,{action:'inspect',fileKey:f.binding.fileKey,nodeId});
  assert.equal(branch.target.fileKey,f.binding.fileKey);
  assert.equal(f.requests[0].fileKey,f.binding.fileKey);
  await assert.rejects(inspect(f),/选区已变化/);

  f.binding.fileKey=fileKey;f.binding.url=url;
  f.node.parent.locked=true;
  const locked=await inspect(f);
  assert.equal(locked.canApply,false);
  assert.match(locked.reason,/解锁/);
  await assert.rejects(fade(f,locked.revision),/未锁定/);
  assert.equal(f.writes,0);

  f.setUnavailable();
  await assert.rejects(inspect(f),error=>error.status===422&&/未开放/.test(error.message));
});

test('allows a standalone rectangle with a timeline and guards a top-level frame',async t=>{
  const f=await fixture(t);
  f.node.parent={id:'0:1',type:'PAGE'};
  const rectangle=await inspect(f);
  assert.equal(rectangle.canApply,true);
  await fade(f,rectangle.revision);
  assert.equal(f.writes,1);
  f.node.type='FRAME';
  const frame=await inspect(f);
  assert.equal(frame.canApply,false);
  await assert.rejects(fade(f,frame.revision),/未锁定/);
  assert.equal(f.writes,1);
});

test('rejects the live Figma sentinel timeline instead of advertising editable motion',async t=>{
  const f=await fixture(t);
  f.node.parent={id:'0:1',type:'PAGE'};
  f.node.timelines=[{id:'-1:-1',duration:0}];
  const sentinel=await inspect(f);
  assert.equal(sentinel.canApply,false);
  assert.match(sentinel.reason,/动效时间轴/);
  await assert.rejects(fade(f,sentinel.revision),/动效时间轴/);
  assert.equal(f.writes,0);
});

async function httpFixture(t){
  const f=await fixture(t);
  const application=createWorkbenchApplication({dataDir:f.dataDir,workspaceRoot:path.join(f.dataDir,'workspace'),surface:'desktop',figmaCodexMcp:f.mcp});
  const server=http.createServer((req,res)=>{void application.handle(req,res);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await application.close();await new Promise(resolve=>server.close(resolve));});
  const root=`http://127.0.0.1:${server.address().port}`;
  const project=application.api.createProject({projectName:'Motion fixture'});
  const query=`?projectId=${project.id}`;
  const send=(route,method,body,headers={})=>fetch(root+route+query,{method,headers:{'content-type':'application/json',...headers},
    ...(body&&{body:JSON.stringify(body)})});
  return {...f,root,project,send,get writes(){return f.writes;}};
}

test('the desktop HTTP entry point binds inspect and apply to the selected project and rejects foreign origins',async t=>{
  const f=await httpFixture(t);
  const {send}=f;
  assert.equal((await send('/__local/figma/workspace','PUT',{url})).status,200);
  const presets=await (await send('/__local/figma/motion','GET')).json();
  assert.equal(presets.presets[0].id,'astrix-fade-in');
  const state=await (await send('/__local/figma/motion','POST',{action:'inspect',...target})).json();
  assert.ok(state.revision);
  const applicationRequest={action:'apply',...target,revision:state.revision,presetId:'astrix-fade-in'};
  assert.equal((await send('/__local/figma/motion','POST',applicationRequest,{origin:'https://outside.test'})).status,403);
  assert.equal(f.writes,0);
  const result=await (await send('/__local/figma/motion','POST',applicationRequest)).json();
  assert.equal(result.applied,true);
  assert.deepEqual(result.mutatedNodeIds,[nodeId,'1:1']);

  const save=await (await send('/__local/figma/motion','POST',{action:'save',...target,
    revision:result.revision,name:'带预览的渐显',preview})).json();
  const reopened=await (await send('/__local/figma/motion','GET')).json();
  assert.deepEqual(reopened.presets.find(item=>item.id===save.preset.id)?.preview,preview);
  const second={fileKey,nodeId:f.secondNode.id};
  assert.equal((await send('/__local/figma/workspace','PUT',{url:url.replace('1-2','1-3')})).status,200);
  const secondState=await (await send('/__local/figma/motion','POST',{action:'inspect',...second})).json();
  const reused=await (await send('/__local/figma/motion','POST',{action:'apply',...second,
    revision:secondState.revision,presetId:save.preset.id})).json();
  assert.equal(reused.applied,true);
  assert.deepEqual(reused.mutatedNodeIds,[f.secondNode.id,'1:1']);
  assert.deepEqual(reused.tracks,result.tracks);
  assert.equal(f.requests.at(-1).code.includes(preview.base64),false);
});

test('the paired Bridge supplies the exact motion target without a Figma URL selection',async t=>{
  const f=await httpFixture(t);
  const {send,root,project}=f;
  const plugin=createPluginHarness(fileKey);
  plugin.page.selection=[plugin.frame];
  plugin.frame.type=f.node.type;
  plugin.frame.name=f.node.name;
  await send('/__local/figma/workspace','PUT',{url:url.replace('?node-id=1-2','')});
  const pair=await send('/__local/figma/bridge/pair','POST',{action:'create',projectId:project.id}).then(result=>result.json());
  const ui=await createPluginUiHarness({plugin,baseUrl:root});
  await ui.pair(pair.code);

  async function selected(node){
    for(let count=0;count<100;count++){
      const data=await send('/__local/figma/bridge/status','GET').then(result=>result.json());
      const selection=data.sessions?.find(session=>session.online&&session.sessionId===plugin.id)?.selection;
      if(selection?.nodes.length===1&&selection.nodes[0].id===node.id){
        return {source:'bridge',fileKey,nodeId:node.id,sessionId:selection.sessionId,
          pageId:selection.pageId,selectionRevision:selection.revision,targetNodeIds:[node.id]};
      }
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    throw Error('Fixture did not publish the selected Bridge layer');
  }
  const operate=(selection,action,details={})=>send('/__local/figma/motion','POST',{action,...selection,...details});
  const original=await selected(plugin.frame);
  assert.equal((await operate(target,'inspect')).status,409);
  for(const invalid of [{pageId:'8:9'},{pageId:undefined},{sessionId:'wrong-session'},
    {selectionRevision:original.selectionRevision+1},{projectId:'9876'},{targetNodeIds:[nodeId,plugin.text.id]},
    {nodeId:plugin.text.id}]){
    assert.equal((await operate({...original,...invalid},'inspect')).status,409,JSON.stringify(invalid));
  }
  assert.equal(f.requests.length,0);
  const inspection=await operate(original,'inspect').then(result=>result.json());
  assert.deepEqual(inspection.target,{id:nodeId,name:f.node.name,fileKey,source:'bridge',sessionId:original.sessionId,
    pageId:original.pageId,selectionRevision:original.selectionRevision});
  assert.ok(inspection.revision);

  const apply={revision:inspection.revision,presetId:'astrix-fade-in'};
  f.beforeDispatch(async()=>{
    plugin.page.selection=[plugin.text];
    plugin.publish();
    await selected(plugin.text);
  });
  assert.equal((await operate(original,'apply',apply)).status,409);
  assert.equal(f.requests.length,1);
  assert.equal(f.writes,0);

  f.beforeDispatch(()=>{});
  plugin.page.selection=[plugin.frame];
  plugin.publish();
  const restored=await selected(plugin.frame);
  assert.ok(restored.selectionRevision>original.selectionRevision);
  assert.equal((await operate(restored,'apply',apply)).status,409,'reselection requires a fresh motion inspection');
  const before=await operate(restored,'inspect').then(result=>result.json());
  const ownerPage=f.node.parent.parent;
  f.node.parent.parent={id:'8:9',type:'PAGE'};
  assert.equal((await operate(restored,'inspect')).status,409);
  assert.equal((await operate(restored,'apply',{...apply,revision:before.revision})).status,409);
  assert.equal(f.writes,0,'MCP independently verifies the actual ancestor page before writing');

  f.node.parent.parent=ownerPage;
  const applied=await operate(restored,'apply',{...apply,revision:before.revision}).then(result=>result.json());
  assert.equal(applied.applied,true);
  assert.ok(applied.mutatedNodeIds.includes(nodeId));
  assert.deepEqual(applied.target,before.target);
  assert.equal(f.writes,1);
  const saved=await operate(restored,'save',{revision:applied.revision,name:'桥接动效',preview}).then(result=>result.json());
  assert.deepEqual(saved.preset.tracks,applied.tracks);
  assert.deepEqual(saved.preset.preview,preview);
  assert.equal(f.writes,1);

  await send('/__local/figma/workspace','PUT',{url});
  const linked=await operate(target,'inspect').then(result=>result.json());
  assert.notEqual(linked.revision,applied.revision);
  assert.equal((await operate(target,'apply',{...apply,revision:applied.revision})).status,409);
  assert.equal((await operate(restored,'apply',{...apply,revision:linked.revision})).status,409);
  assert.equal(f.writes,1,'a revision is never transferable between independent selection sources');
});

test('an advertised Bridge edits native tracks without MCP and binds the result to its verified successor',async t=>{
  const f=await httpFixture(t);
  const {send,root,project}=f;
  assert.equal((await send('/__local/figma/workspace','PUT',{url:url.split('?')[0]})).status,200);
  const {code,pluginDirectory}=await send('/__local/figma/bridge/pair','POST',{action:'create',projectId:project.id}).then(result=>result.json());
  const sourceCode=await fs.readFile(path.join(pluginDirectory,'code.js'),'utf8');
  const plugin=createPluginHarness(fileKey,{sourceCode});
  const node=plugin.text;
  const changedTracks={};
  let nativeWrites=0,officialCalls=0,failNativeWrite=false;
  f.beforeDispatch(()=>{officialCalls++;throw Error('The direct path must not call MCP');});
  Object.assign(node,{
    manualKeyframeTracks:changedTracks,animationStyles:[],timelines:[{id:node.id,duration:0.2}],
    applyManualKeyframeTrack(field,track){
      nativeWrites++;
      changedTracks[field.name]={...track,id:'native-track',baseValue:{type:'FLOAT',value:0.8},
        keyframes:track.keyframes.map((key,index)=>({...key,id:'native-'+index}))};
      if(failNativeWrite)throw Error('Life cycle interrupted after a native write');
      this.opacity=0.8;
    },
    setTimelineDuration(id,duration){assert.equal(id,node.id);this.timelines[0].duration=duration;},
  });
  const ui=await createPluginUiHarness({plugin,baseUrl:root});
  await ui.pair(code);
  let ticking=false;
  const poll=setInterval(async()=>{
    if(ticking)return;
    ticking=true;
    try{await ui.tick();}finally{ticking=false;}
  },10);
  t.after(()=>clearInterval(poll));
  async function awaitSelection(minimum=1){
    for(let count=0;count<100;count++){
      const data=await send('/__local/figma/bridge/status','GET').then(result=>result.json());
      const selection=data.sessions?.find(session=>session.online&&session.sessionId===plugin.id)?.selection;
      if(selection?.nodes[0]?.supports?.motion===true&&selection.revision>=minimum){
        return {source:'bridge',fileKey,nodeId:node.id,sessionId:selection.sessionId,
          pageId:selection.pageId,selectionRevision:selection.revision,targetNodeIds:[node.id]};
      }
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    throw Error('Fixture did not publish native motion support');
  }
  const operate=(selection,action,details={})=>send('/__local/figma/motion','POST',{action,...selection,...details});
  const original=await awaitSelection();
  const inspect=await operate(original,'inspect').then(result=>result.json());
  assert.equal(inspect.canApply,true);
  const apply={revision:inspect.revision,presetId:'astrix-fade-in'};
  const applied=await operate(original,'apply',apply).then(result=>result.json());
  assert.equal(applied.applied,true);
  assert.equal(applied.target.selectionRevision,original.selectionRevision);
  assert.equal(applied.selectionRevisionAfter,original.selectionRevision+1);
  assert.equal(node.timelines[0].duration,0.45);
  assert.equal(changedTracks.OPACITY.keyframes.length,2);
  assert.equal(nativeWrites,1);
  assert.equal(officialCalls,0);

  const successor=await awaitSelection(applied.selectionRevisionAfter);
  assert.equal(successor.selectionRevision,applied.selectionRevisionAfter);
  const details={revision:applied.revision,name:'从插件收录',preview};
  assert.equal((await operate(original,'save',details)).status,409);
  const stored=await operate(successor,'save',details).then(result=>result.json());
  assert.deepEqual(stored.preset.tracks,applied.tracks);
  assert.deepEqual(stored.preset.preview,preview);
  assert.equal(nativeWrites,1);

  failNativeWrite=true;
  const failed=await operate(successor,'apply',{revision:applied.revision,presetId:'astrix-slide-in'});
  assert.equal(failed.status,502);
  assert.match((await failed.json()).error,/回到画布核对/);
  assert.equal(nativeWrites,2,'a potentially partial write must not be replayed');
  assert.equal(officialCalls,0,'a rejected direct receipt never falls back to MCP');
});
