import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const fileKey='FigmaFile_123';
const plugin=options=>createPluginHarness(fileKey,{geometry:true,activity:true,...options});
const changes=(node,...properties)=>({type:'PROPERTY_CHANGE',id:node.id,node,properties});
let sequence=0;
const command=(p,input)=>({id:`activity-fixture-${++sequence}`,fileKey,sessionId:p.id,selectionRevision:p.snapshot().revision,
  pageId:p.figma.currentPage.id,...input});
async function geometry(p,options={}){
  const reply=await p.execute(command(p,{type:'get-authorship-geometry',nodeIds:[],scope:'page',...options}));
  assert.equal(reply.ok,true,reply.message);
  assert.deepEqual(reply.changedNodeIds,[]);
  return reply.data.content;
}

test('only explicit activity geometry includes visible events, without network messages or write activity',async()=>{
  const p=plugin();
  assert.equal(p.snapshot().supportsAuthorshipActivity,true);
  const messages=p.messages.length,revision=p.snapshot().revision;
  p.frame.x=321;
  p.emitNodeChanges([{...changes(p.frame,'x'),origin:'REMOTE',extra:'never transport event payload'}]);
  assert.equal(p.messages.length,messages);
  assert.equal(p.snapshot().revision,revision);
  assert.equal(Object.hasOwn(await geometry(p),'activity'),false);
  assert.equal(Object.hasOwn(await geometry(p,{includeActivity:'true'}),'activity'),false);
  const data=await geometry(p,{includeActivity:true});
  assert.deepEqual(data.activity,[{id:p.frame.id,name:'FRAME',x:321,y:20,width:100,height:80}]);
  assert.doesNotMatch(JSON.stringify(data.activity),/manual|REMOTE|origin|payload/);
  assert.equal(p.documentWrites.commitUndo,0);
  assert.equal(p.messages.length,messages);
  const old=plugin({activity:false});
  const notDesign=plugin({editorType:'figjam'});
  for(const fixture of [old,notDesign]){
    assert.equal(fixture.snapshot().supportsAuthorshipActivity,false);
    const result=await geometry(fixture,{includeActivity:true});
    assert.equal(Object.hasOwn(result,'activity'),false);
  }
});

test('includes activity bounds and filters deleted, hidden, or out-of-selection nodes',async()=>{
  const p=plugin();
  p.frame.appendChild(p.text);
  p.page.selection=[p.frame];
  p.text.x=180;
  p.emitNodeChanges([changes(p.text,'x')]);
  const outside=p.figma.createRectangle();
  outside.x=-100;
  const removed=p.figma.createRectangle();
  removed.remove();
  const hidden=p.figma.createRectangle();
  hidden.visible=false;
  p.frame.appendChild(hidden);
  p.emitNodeChanges([changes(hidden,'visible')]);
  const result=await geometry(p,{includeActivity:true,scope:'selection',selectionNodeIds:[p.frame.id]});
  assert.deepEqual(result.activity.map(row=>row.id),[p.text.id]);
  assert.deepEqual(result.bounds,{x:10,y:20,width:280,height:100});
  const whole=await geometry(p,{includeActivity:true});
  assert.deepEqual(new Set(whole.activity.map(row=>row.id)),new Set([p.text.id,outside.id]));
});

test('excludes synchronous and delayed changes for Bridge write targets but keeps distinct unassigned activity',async()=>{
  const p=plugin();
  let characters=p.text.characters;
  Object.defineProperty(p.text,'characters',{configurable:true,get:()=>characters,set(value){
    characters=value;
    p.emitNodeChanges([changes(p.text,'characters','name')]);
  }});
  const reply=await p.execute(command(p,{type:'patch-nodes',targets:[{nodeId:p.text.id,expectedType:'TEXT',
    patches:[{kind:'replace-text',value:'Astrix writes this'}]}]}));
  assert.equal(reply.ok,true,reply.message);
  p.emitNodeChanges([changes(p.text,'characters')]);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity,[]);
  const created=await p.execute(command(p,{type:'create-layout',nodes:[
    {type:'FRAME',name:'Local layout',width:220,height:180},
    {type:'TEXT',name:'Inside',parentIndex:0,characters:'Created text'},
  ]}));
  assert.equal(created.ok,true,created.message);
  assert.equal(created.changedNodeIds.length,2);
  const tree=created.changedNodeIds.map(id=>p.nodes.get(id));
  p.emitNodeChanges(tree.map(node=>({type:'CREATE',id:node.id,node})));
  p.emitNodeChanges(tree.map(node=>changes(node,'x','relativeTransform')));
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity,[]);
  p.text.x=415;
  p.emitNodeChanges([changes(p.text,'x')]);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity.map(row=>row.id),[p.text.id]);
});

test('suppresses geometry reflow from a known Bridge layout mutation and preserves unrelated properties',async()=>{
  const p=plugin();
  p.page.selection=[p.frame];
  p.frame.layoutMode='HORIZONTAL';
  p.frame.appendChild(p.text);
  let spacing=8;
  Object.defineProperty(p.frame,'itemSpacing',{configurable:true,get:()=>spacing,set(value){
    spacing=value;
    p.text.x=32;
    p.emitNodeChanges([changes(p.frame,'itemSpacing'),changes(p.text,'x','relativeTransform')]);
  }});
  const reply=await p.execute(command(p,{type:'patch-nodes',targets:[{nodeId:p.frame.id,expectedType:'FRAME',
    patches:[{kind:'set-layout-spacing',property:'itemSpacing',value:32}]}]}));
  assert.equal(reply.ok,true,reply.message);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity,[]);
  p.emitNodeChanges([changes(p.text,'fills')]);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity.map(row=>row.id),[p.text.id]);
});

test('caps transient IDs, marks truncation, and drops older events and suppression claims',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const p=plugin(),observed=[];
  for(let index=0;index<65;index++)observed.push(p.figma.createRectangle());
  const capped=await geometry(p,{includeActivity:true});
  assert.equal(capped.activity.length,60);
  assert.equal(capped.truncated,true);
  assert.equal(capped.activity[0].id,observed.at(-1).id);
  assert.equal(capped.activity.at(-1).id,observed[5].id);
  now+=5*60*1000+1;
  const expired=await geometry(p,{includeActivity:true});
  assert.deepEqual(expired.activity,[]);
  assert.equal(expired.truncated,false);
  const created=await p.execute(command(p,{type:'create-frame',name:'recent',width:100,height:80}));
  assert.equal(created.ok,true,created.message);
  const node=p.nodes.get(created.nodeId);
  now+=3001;
  p.emitNodeChanges([changes(node,'x')]);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity.map(row=>row.id),[node.id]);
});

test('detaches the previous page, keeps only the visible page session, and clears on plugin close',async()=>{
  const p=plugin();
  assert.equal(p.activityListenerCount(p.page),1);
  p.emitNodeChanges([changes(p.text,'characters')]);
  const second=p.createPage('0:2','Second page');
  p.changePage(second);
  assert.equal(p.activityListenerCount(p.page),0);
  assert.equal(p.activityListenerCount(second),1);
  p.emitNodeChanges([changes(p.frame,'x')],p.page);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity,[]);
  const onSecond=p.figma.createFrame();
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity.map(row=>row.id),[onSecond.id]);
  p.changePage(p.page);
  assert.equal(p.activityListenerCount(second),0);
  assert.equal(p.activityListenerCount(p.page),1);
  assert.deepEqual((await geometry(p,{includeActivity:true})).activity,[]);
  p.closePlugin();
  assert.equal(p.activityListenerCount(p.page),0);
  assert.equal(p.snapshot().supportsAuthorshipActivity,false);
  p.changePage(second);
  assert.equal(p.activityListenerCount(second),0);
});
