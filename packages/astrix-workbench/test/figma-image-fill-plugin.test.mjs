import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC';
const gif='R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const solid={type:'SOLID',color:{r:0.4,g:0.5,b:0.6},opacity:0.4};
const crop={type:'IMAGE',imageHash:'a'.repeat(40),scaleMode:'CROP',imageTransform:[[0.8,0,0.1],[0,0.9,0.05]],
  opacity:0.7,visible:false,blendMode:'MULTIPLY',filters:{saturation:0.2}};
const tile={type:'IMAGE',imageHash:'b'.repeat(40),scaleMode:'TILE',scalingFactor:0.6,rotation:90};

function imageAsset(base64=png,contentType='image/png'){
  const bytes=Buffer.from(base64,'base64');
  return {id:createHash('sha256').update(bytes).digest('hex'),contentType,width:1,height:1,base64};
}

function fixture(paints=[solid,crop],options={}){
  const p=createPluginHarness(undefined,{images:true,...options});
  p.text.fills=structuredClone(paints);
  p.frame.appendChild(p.text);
  let nextId=0;
  const command=(overrides={})=>({
    id:'image-fill-'+(++nextId),type:'replace-image-fill',fileKey:p.figma.fileKey,sessionId:p.id,
    pageId:p.page.id,nodeId:p.text.id,expectedType:p.text.type,selectionRevision:p.snapshot().revision,
    imageAsset:imageAsset(),...overrides,
  });
  return {...p,command};
}

test('replaces only the existing selected bitmap and reads back its crop, other paints and exact PNG',async()=>{
  const p=fixture();
  p.text.relativeTransform=[[1,0,10],[0,1,20]];
  const before={width:p.text.width,height:p.text.height,x:p.text.x,y:p.text.y,characters:p.text.characters,opacity:p.text.opacity};
  let fills=Object.freeze(p.text.fills.map(Object.freeze)),sets=0;
  Object.defineProperty(p.text,'fills',{get:()=>fills,set(value){fills=value;sets++;}});
  const snapshot=p.snapshot();
  assert.equal(snapshot.nodes[0].supports.imageFill,true);
  assert.deepEqual(snapshot.nodes[0].imageFillIndices,[1]);
  assert.doesNotMatch(JSON.stringify(snapshot),new RegExp(crop.imageHash));
  const input=p.command();
  const result=await p.execute(input);
  assert.equal(result.ok,true);
  const imageHash=p.imageCreations[0].hash;
  assert.deepEqual(result.data,{format:'IMAGE_FILL',encoding:'json',mimeType:'application/json',nodeId:p.text.id,
    content:{id:p.text.id,type:p.text.type,name:p.text.name,fillIndex:1,imageHash,scaleMode:'CROP',changed:true,
      assetId:input.imageAsset.id,bytesVerified:true}});
  assert.equal(result.pageId,p.page.id);
  assert.equal(result.selectionRevision,input.selectionRevision);
  assert.equal(result.selectionRevisionAfter,input.selectionRevision+1);
  assert.deepEqual(result.changedNodeIds,[p.text.id]);
  assert.deepEqual(await p.execute(input),result);
  assert.equal(sets,1);
  assert.equal(p.documentWrites.commitUndo,1);
  assert.deepEqual(JSON.parse(JSON.stringify(fills)),[solid,{...crop,imageHash}]);
  assert.deepEqual(Object.fromEntries(Object.keys(before).map(key=>[key,p.text[key]])),before);
  assert.deepEqual(JSON.parse(JSON.stringify(p.text.relativeTransform)),[[1,0,10],[0,1,20]]);
  assert.deepEqual(p.imageCreations[0].bytes,Buffer.from(png,'base64'));

  const again=await p.execute(p.command());
  assert.equal(again.ok,true);
  assert.equal(again.data.content.changed,false);
  assert.equal(again.data.content.bytesVerified,true);
  assert.deepEqual(again.changedNodeIds,[]);
  assert.equal(again.selectionRevisionAfter,undefined);
  assert.equal(sets,1);
  assert.equal(p.documentWrites.commitUndo,1);
});

test('requires the explicit zero-based image index for multiple image fills and preserves original GIF bytes',async()=>{
  const p=fixture([solid,crop,tile]);
  assert.deepEqual(p.snapshot().nodes[0].imageFillIndices,[1,2]);
  for(const field of [undefined,0,null,3]){
    const refused=await p.execute(p.command({fillIndex:field}));
    assert.equal(refused.ok,false);
  }
  assert.equal(p.imageCreations.length,0);
  const input=p.command({fillIndex:2,imageAsset:imageAsset(gif,'image/gif')});
  const applied=await p.execute(input);
  assert.equal(applied.ok,true);
  assert.equal(applied.data.content.fillIndex,2);
  assert.equal(applied.data.content.scaleMode,'TILE');
  assert.equal(applied.data.content.bytesVerified,true);
  assert.deepEqual(p.imageCreations[0].bytes,Buffer.from(gif,'base64'));
  assert.deepEqual(JSON.parse(JSON.stringify(p.text.fills)),[solid,crop,{...tile,imageHash:p.imageCreations[0].hash}]);
});

test('rejects stale fill order and crop even when Figma has not published a new selection event',async()=>{
  const p=fixture([solid,crop,tile]);
  for(const mutate of [
    ()=>{[p.text.fills[1],p.text.fills[2]]=[p.text.fills[2],p.text.fills[1]];},
    ()=>{p.text.fills[1].scalingFactor=0.9;},
    ()=>{p.text.fills[2].imageTransform[0][0]=0.5;},
    ()=>{p.text.fills[2].imageHash='c'.repeat(40);},
  ]){
    const input=p.command({fillIndex:1});
    mutate();
    assert.match((await p.execute(input)).message,/选区已改变/);
  }
  assert.equal(p.imageCreations.length,0);
  assert.equal(p.documentWrites.commitUndo,0);
});

test('refuses mismatched page, node and session as well as locked, mixed or linked paint stacks',async()=>{
  const p=fixture();
  for(const args of [{pageId:'3:1'},{nodeId:p.frame.id},{expectedType:'FRAME'}]){
    assert.equal((await p.execute(p.command(args))).ok,false);
  }
  for(const args of [{fileKey:'other-file'},{sessionId:'other-session'}]){
    await assert.rejects(p.execute(p.command(args)),/文件或插件会话不匹配/);
  }
  for(const prepare of [
    f=>{f.frame.locked=true;},
    f=>{f.text.fillStyleId='linked';},
    f=>{f.text.boundVariables={fills:[{type:'VARIABLE_ALIAS',id:'bind'}]};},
    f=>{f.text.fills=f.figma.mixed;},
    f=>{f.text.fills.push({type:'PATTERN'});},
    f=>{f.page.selection=[f.text,f.frame];},
  ]){
    const f=fixture();
    prepare(f);
    assert.equal((await f.execute(f.command())).ok,false);
    assert.equal(f.imageCreations.length,0);
  }
  assert.equal(p.imageCreations.length,0);
  for(const f of [fixture([solid,crop],{images:false}),fixture([solid,crop],{editorType:'figjam'}),
    fixture(Array.from({length:101},()=>crop)),fixture([...Array.from({length:1024},()=>solid),crop])]){
    assert.equal(f.snapshot().nodes[0].supports.imageFill,undefined);
  }
});

test('refuses a mislabelled attachment and fails closed when Figma does not retain the bytes or paint',async()=>{
  const p=fixture();
  const mislabelled=await p.execute(p.command({imageAsset:imageAsset(png,'image/jpeg')}));
  assert.equal(mislabelled.ok,false);
  assert.equal(p.imageCreations.length,0);

  const f=fixture();
  f.figma.getImageByHash=hash=>({hash,getBytesAsync:async()=>Uint8Array.from([0])});
  const wrongBytes=await f.execute(f.command());
  assert.equal(wrongBytes.ok,false);
  assert.deepEqual(wrongBytes.changedNodeIds,[]);
  assert.match(wrongBytes.message,/请先检查原稿/);

  const ignored=fixture();
  const original=ignored.text.fills;
  Object.defineProperty(ignored.text,'fills',{get:()=>original,set(){}});
  const noWrite=await ignored.execute(ignored.command());
  assert.equal(noWrite.ok,false);
  assert.match(noWrite.message,/请先检查原稿/);
  assert.deepEqual(original,[solid,crop]);
});

test('checks layer shape immediately before replacement and after asynchronous native image readback',async()=>{
  const early=fixture();
  const create=early.figma.createImage;
  early.figma.createImage=bytes=>{
    early.text.rotation+=90;
    return create(bytes);
  };
  const stale=await early.execute(early.command());
  assert.equal(stale.ok,false);
  assert.match(stale.message,/图层属性已变化/);
  assert.equal(early.text.fills[1].imageHash,crop.imageHash);
  assert.equal(early.documentWrites.commitUndo,0);

  const late=fixture();
  const getImage=late.figma.getImageByHash;
  late.figma.getImageByHash=hash=>{
    const actual=getImage(hash);
    return {...actual,async getBytesAsync(){
      late.text.fills=[{...solid,opacity:0.25},late.text.fills[1]];
      return actual.getBytesAsync();
    }};
  };
  const unconfirmed=await late.execute(late.command());
  assert.equal(unconfirmed.ok,false);
  assert.match(unconfirmed.message,/请先检查原稿/);
  assert.deepEqual(unconfirmed.changedNodeIds,[]);
  assert.equal(late.text.fills[0].opacity,0.25);
});

test('uses Figma image hashes as opaque handles and verifies their actual readback bytes',async()=>{
  const p=fixture();
  const hash='native-image-ref_v2';
  let image;
  p.figma.createImage=bytes=>(image={hash,getBytesAsync:async()=>bytes});
  p.figma.getImageByHash=value=>value===hash?image:null;
  const result=await p.execute(p.command());
  assert.equal(result.ok,true);
  assert.equal(result.data.content.imageHash,hash);
  assert.equal(result.data.content.bytesVerified,true);
  assert.equal(p.text.fills[1].imageHash,hash);
});
