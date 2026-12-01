import test from 'node:test';
import assert from 'node:assert/strict';
import {createMotionRuntime} from '../../../网页端/workbench/figma-plugin-bridge/motion-runtime.mjs';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const {identity}=createMotionRuntime();
const fade=[{field:'OPACITY',keyframes:[
  {time:0,value:0,easing:'LINEAR'},
  {time:0.45,value:1,easing:'EASE_OUT'},
]}];

function fixture(options){
  const plugin=createPluginHarness(undefined,{motion:true,...options});
  let nextId=0;
  const command=(type,args={})=>({
    id:'motion-'+(++nextId),type,fileKey:plugin.figma.fileKey,sessionId:plugin.id,
    pageId:plugin.page.id,nodeId:plugin.text.id,expectedType:'TEXT',selectionRevision:plugin.snapshot().revision,
    ...args,
  });
  return Object.assign(plugin,{command});
}

test('motion capability belongs to a selected node with a usable API and the generated runtime',async()=>{
  const plugin=fixture();
  assert.equal(plugin.snapshot().nodes[0].supports.motion,true);
  const read=await plugin.execute(plugin.command('get-motion'));
  assert.equal(read.ok,true);
  assert.equal(read.data.content.status,'ready');
  assert.equal(read.data.nodeId,plugin.text.id);
  assert.equal(read.data.content.timeline.id,plugin.frame.id);
  assert.equal(plugin.documentWrites.motion,undefined);

  for(const fixtureOptions of [{legacyMotion:true},{editorType:'figjam'},{motion:false}]){
    const unsupported=fixture(fixtureOptions);
    assert.equal(unsupported.snapshot().nodes[0].supports.motion,undefined);
    const result=await unsupported.execute(unsupported.command('get-motion'));
    assert.equal(result.data.content.status,'unavailable');
    assert.deepEqual(result.changedNodeIds,[]);
  }
  Object.defineProperty(plugin.text,'manualKeyframeTracks',{get(){throw Error('not a supported API');}});
  assert.equal(plugin.snapshot().nodes[0].supports.motion,undefined);
  const unavailable=await plugin.execute(plugin.command('get-motion'));
  assert.equal(unavailable.data.content.status,'unavailable');
});

test('motion apply confirms actual keyframes, shares the containing timeline and only mutates once per command',async()=>{
  const plugin=fixture(),originalText=plugin.text.characters;
  const preserved={id:'rotation-existing',baseValue:{type:'FLOAT',value:0},keyframes:[
    {id:'r1',timelinePosition:0,value:{type:'FLOAT',value:5},easing:{type:'LINEAR'}},
  ]};
  plugin.text.manualKeyframeTracks.ROTATION=preserved;
  const read=await plugin.execute(plugin.command('get-motion'));
  const input=plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade});
  const applied=await plugin.execute(input);
  assert.equal(applied.ok,true);
  assert.equal(applied.data.content.applied,true);
  assert.deepEqual(applied.data.content.tracks.find(track=>track.field==='OPACITY'),fade[0]);
  assert.deepEqual(applied.changedNodeIds,[plugin.text.id]);
  assert.deepEqual(applied.data.content.mutatedNodeIds,[plugin.text.id,plugin.frame.id]);
  assert.equal(applied.selectionRevision,input.selectionRevision);
  assert.equal(applied.selectionRevisionAfter,input.selectionRevision);
  assert.equal(plugin.messages.at(-1).snapshot.revision,input.selectionRevision);
  assert.equal(plugin.motionTimeline.duration,0.45);
  assert.strictEqual(plugin.text.manualKeyframeTracks.ROTATION,preserved);
  assert.equal(plugin.text.characters,originalText);
  assert.deepEqual(await plugin.execute(input),applied);
  assert.equal(plugin.documentWrites.motion,1);
  assert.equal(plugin.undos,1);
});

test('motion dispatch checks file, plugin session, current page, exact node and event-independent revision',async()=>{
  const plugin=fixture();
  const read=await plugin.execute(plugin.command('get-motion'));
  const input=plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade});
  for(const forced of [{fileKey:'different-file'},{sessionId:'different-session'}]){
    await assert.rejects(plugin.execute({...input,...forced}),/文件或插件会话不匹配/);
  }
  assert.equal((await plugin.execute({...input,id:'wrong-page',pageId:'9:9'})).ok,false);
  assert.equal((await plugin.execute({...input,id:'wrong-type',expectedType:'FRAME'})).ok,false);
  // Simulate a selection change before Figma has posted its event.
  plugin.page.selection=[plugin.frame];
  const stale=await plugin.execute(input);
  assert.equal(stale.ok,false);
  assert.match(stale.message,/选区已改变/);
  plugin.page.selection=[plugin.text,plugin.frame];
  const multiple=await plugin.execute(plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade}));
  assert.equal(multiple.ok,false);
  plugin.page.selection=[plugin.text];
  const other=plugin.createPage('3:1','Second page');
  other.appendChild(plugin.text);
  const moved=await plugin.execute(plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade}));
  assert.equal(moved.ok,false);
  assert.equal(plugin.documentWrites.motion,undefined);
  assert.equal(plugin.undos,0);
});

test('motion track preconditions block obsolete or malformed writes even without a selection change',async()=>{
  const plugin=fixture();
  const read=await plugin.execute(plugin.command('get-motion'));
  plugin.text.manualKeyframeTracks.OPACITY={keyframes:[
    {timelinePosition:0,value:{type:'FLOAT',value:0.3},easing:{type:'LINEAR'}},
  ]};
  const stale=await plugin.execute(plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade}));
  assert.equal(stale.ok,true);
  assert.equal(stale.data.content.status,'changed');
  assert.deepEqual(stale.changedNodeIds,[]);
  const current=await plugin.execute(plugin.command('get-motion'));
  const malformed=await plugin.execute(plugin.command('apply-motion',{
    expected:identity(current.data.content),preset:[{...fade[0],field:'UNKNOWN'}],
  }));
  assert.equal(malformed.data.content.status,'incompatible');
  assert.equal((await plugin.execute(plugin.command('get-motion',{preset:fade}))).ok,false);
  assert.equal((await plugin.execute(plugin.command('apply-motion',{expected:identity(current.data.content)}))).ok,false);
  assert.equal(plugin.documentWrites.motion,undefined);
  assert.equal(plugin.undos,0);
});

test('a native motion setter without readback cannot claim success or run again under the same command ID',async()=>{
  const plugin=fixture();
  const read=await plugin.execute(plugin.command('get-motion'));
  const input=plugin.command('apply-motion',{expected:identity(read.data.content),preset:fade});
  let writes=0;
  plugin.text.applyManualKeyframeTrack=()=>{writes++;};
  const result=await plugin.execute(input);
  assert.equal(result.ok,false);
  assert.match(result.message,/Figma 尚未确认/);
  assert.deepEqual(result.changedNodeIds,[]);
  assert.equal(result.selectionRevisionAfter,undefined);
  assert.deepEqual(await plugin.execute(input),result);
  assert.equal(writes,1);
  assert.equal(plugin.undos,0);
});
