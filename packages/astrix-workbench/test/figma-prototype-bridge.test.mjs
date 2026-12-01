import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const click=(destinationId,transition=null)=>({
  trigger:{type:'ON_CLICK'},
  actions:[{type:'NODE',destinationId,navigation:'NAVIGATE',transition,preserveScrollPosition:false}],
});
const hover={trigger:{type:'ON_HOVER'},actions:[{type:'BACK'}]};
const setVariable={type:'SET_VARIABLE',variableId:'var-id',variableValue:{type:'BOOLEAN',value:true}};

function fixture(){
  const p=createPluginHarness(undefined,{prototype:true});
  const other=p.figma.createFrame();
  const slot={id:'8:1',name:'A section',type:'SECTION',children:[],appendChild:p.page.appendChild};
  p.page.appendChild(slot);
  slot.appendChild(other);
  other.name=p.frame.name='Same name';
  let id=0;
  const execute=(type,args={})=>{
    const snapshot=p.snapshot();
    return p.execute({id:'prototype-'+(++id),fileKey:p.figma.fileKey,sessionId:p.id,
      pageId:p.page.id,nodeId:p.text.id,selectionRevision:snapshot.revision,type,...args});
  };
  return {...p,other,execute};
}

test('prototype tools distinguish same-named screens, keep hover and create the exact click navigation once',async()=>{
  const p=fixture();
  p.text.reactions=[hover];
  const nested=p.figma.createFrame();
  nested.name='Same name';
  p.frame.appendChild(nested);
  assert.equal(p.snapshot().nodes[0].supports.prototype,true);
  const read=await p.execute('get-prototype-links',{destinationName:'Same name'});
  assert.equal(read.ok,true);
  assert.deepEqual(read.data.content.frames.map(frame=>frame.id),[p.frame.id,p.other.id]);
  assert.deepEqual(read.data.content.click,{kind:'none'});
  assert.deepEqual(read.data.content.reactions,[{trigger:'ON_HOVER',actions:[{type:'BACK'}]}]);
  assert.deepEqual(p.text.reactions,[hover]);

  const added=await p.execute('set-prototype-link',{destinationId:p.other.id,expectedClickDestinationId:null});
  assert.equal(added.ok,true);
  assert.equal(added.data.content.destination.id,p.other.id);
  assert.equal(added.data.content.changed,true);
  assert.deepEqual(added.changedNodeIds,[p.text.id]);
  assert.deepEqual(p.text.reactions,[hover,click(p.other.id)]);

  const same=await p.execute('set-prototype-link',{destinationId:p.other.id});
  assert.equal(same.ok,true);
  assert.equal(same.data.content.changed,false);
  assert.deepEqual(same.changedNodeIds,[]);
  assert.equal(p.documentWrites.commitUndo,1);
});

test('prototype linking refuses unconfirmed replacement, preserves transitions, and blocks complex click reactions',async()=>{
  const p=fixture();
  const transition={type:'SMART_ANIMATE',duration:.3,easing:{type:'EASE_OUT'}};
  p.text.reactions=[click(p.frame.id,transition),hover];
  for(const expected of [undefined,null,'4:9']){
    const input={destinationId:p.other.id,...(expected!==undefined&&{expectedClickDestinationId:expected})};
    const declined=await p.execute('set-prototype-link',input);
    assert.equal(declined.ok,false);
    assert.deepEqual(p.text.reactions,[click(p.frame.id,transition),hover]);
  }
  const replaced=await p.execute('set-prototype-link',{destinationId:p.other.id,expectedClickDestinationId:p.frame.id});
  assert.equal(replaced.ok,true);
  assert.equal(replaced.data.content.previousDestinationId,p.frame.id);
  assert.deepEqual(p.text.reactions,[click(p.other.id,transition),hover]);

  const advanced=click(p.other.id);
  advanced.actions.push(setVariable);
  p.text.reactions=[hover,advanced];
  const inspected=await p.execute('get-prototype-links');
  assert.equal(inspected.data.content.click.kind,'complex');
  assert.equal((await p.execute('set-prototype-link',{destinationId:p.frame.id,expectedClickDestinationId:p.other.id})).ok,false);
  assert.deepEqual(p.text.reactions,[hover,advanced]);
  assert.equal(p.documentWrites.commitUndo,1);
});

test('prototype commands require the exact live selection and a same-page screen',async()=>{
  const p=fixture(),command={destinationId:p.frame.id};
  const deniedPage=await p.execute('set-prototype-link',{...command,pageId:'5:1'});
  assert.equal(deniedPage.ok,false);
  const oldPage={id:'7:2',type:'PAGE',children:[],appendChild:p.page.appendChild};
  oldPage.appendChild(p.other);
  assert.equal((await p.execute('set-prototype-link',{destinationId:p.other.id})).ok,false);
  p.frame.appendChild(p.other);
  assert.equal((await p.execute('set-prototype-link',{destinationId:p.other.id})).ok,false);

  let queried;
  const lookup=new Promise(resolve=>{queried=resolve;});
  let release;
  p.figma.getNodeByIdAsync=()=>new Promise(resolve=>{release=resolve;queried();});
  const pending=p.execute('set-prototype-link',command);
  await lookup;
  p.page.selection=[p.frame];
  release(p.frame);
  assert.equal((await pending).ok,false);
  assert.deepEqual(p.text.reactions,[]);
  assert.equal(p.documentWrites.commitUndo,0);
});
