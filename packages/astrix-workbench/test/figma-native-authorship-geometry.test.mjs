import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createFigmaNativeAuthorshipGeometry} from '../../../网页端/workbench/server/figma-native-authorship-geometry.mjs';

const fileKey='ActualFile_123';
const pageId='0:1';
const frameId='1:2';
const link=(id=pageId,key=fileKey,parameter='node-id')=>
  `https://www.figma.com/design/${key}/Hotspots?${parameter}=${encodeURIComponent(id.replaceAll(':','-'))}`;
const box=(x,y,width,height)=>({x,y,width,height});
const entry=(id,name,x,y,width,height)=>({id,name,...box(x,y,width,height)});

function fixture({selected=false,selectedId=frameId,explicitPage=false,onBeforeUse,onReceipt}={}){
  let binding={projectId:7,fileKey,url:link(selected?selectedId:pageId,fileKey,explicitPage?'page-id':'node-id')};
  const context={...binding,source:'native-link',pageId,targetKind:selected?'selection':'page',targetNodeIds:selected?[selectedId]:[]};
  let inspected=context;
  const calls=[],loads=[],objects=new Map();
  function page(id,name){
    const list=[];
    let loaded=false;
    const node={type:'PAGE',id,name,list,async loadAsync(){loaded=true;loads.push(id);},get children(){
      assert.equal(loaded,true,'load the specified page before reading children');return list;
    }};
    objects.set(id,node);
    return node;
  }
  function add(parent,id,name,geometry,props={}){
    const node={type:'FRAME',id,name,parent,absoluteBoundingBox:geometry,visible:true,opacity:1,list:[],...props};
    parent.list.push(node);objects.set(id,node);
    return node;
  }
  const current=page(pageId,'画布 B');
  const other=page('0:2','画布 A');
  const frame=add(current,frameId,'AI 画框',box(-100,20,300,180));
  add(frame,'4:3','内部文字',box(-80,40,80,24),{type:'TEXT'});
  add(frame,'I7:8;9:10','实例后代',box(12,60,20,10));
  add(current,'1:3','另一个画框',box(300,-20,100,120));
  const hidden=add(frame,'1:7','隐藏祖先',box(0,0,200,100),{visible:false});
  add(hidden,'1:8','隐藏后代',box(0,0,200,100));
  const transparent=add(current,'2:1','透明祖先',box(0,0,100,100),{opacity:0});
  add(transparent,'2:2','透明后代',box(0,0,100,100));
  add(frame,'3:3','无效尺寸',box(0,0,-1,200));
  add(other,'8:8','其他页',box(0,0,100,100));
  const figma={fileKey,
    get currentPage(){throw new Error('the geometry must not rely on the default page');},
    async setCurrentPageAsync(){throw new Error('the geometry must not change the page');},
    async getNodeByIdAsync(id){return objects.get(id)??null;},
  };
  const read=createFigmaNativeAuthorshipGeometry({workspaceService:{async get(project){assert.equal(project,'7');return binding;}},
    nativeAgent:{async inspect(project,id,signal,options){calls.push({kind:'inspect',project,id,signal,options});return inspected;}},
    mcp:{async use(options){
      calls.push({kind:'mcp',options});
      await onBeforeUse?.();await options.beforeCall();
      const reply=await runInNewContext('(async () => {\n'+options.code+'\n})()',{figma});
      const decoded=JSON.parse(JSON.stringify(reply));
      return onReceipt?onReceipt(decoded):decoded;
    }},
  });
  return {read,loads,calls,context,current,frame,add,setBinding(next){binding={...binding,...next};},setInspected(next){inspected={...context,...next};}};
}

test('reads the requested page without switching it and returns only located, visible authored nodes',async()=>{
  const f=fixture();
  const signal=new AbortController().signal;
  const result=await f.read({projectId:7,target:f.context,scope:'page',signal,nodeIds:['4:3','8:8','1:8','2:2','3:3','4:3','5:1']});
  assert.deepEqual(f.loads,[pageId]);
  assert.deepEqual(f.calls[0],{kind:'inspect',project:'7',id:pageId,signal,options:{fresh:true}});
  assert.equal(f.calls[1].options.skillNames,'figma-use');assert.equal(f.calls[1].options.fileKey,fileKey);
  assert.doesNotMatch(f.calls[1].options.code,/setCurrentPage|\.selection|\bfetch\s*\(/);
  assert.deepEqual(result,{pageId,pageName:'画布 B',bounds:box(-100,-20,500,220),
    anchors:[entry(frameId,'AI 画框',-100,20,300,180),entry('1:3','另一个画框',300,-20,100,120)],
    nodes:[entry('4:3','内部文字',-80,40,80,24)],truncated:false});
});

test('selection scope allows only the verified selected layer and descendants, with an explicit page scope available',async()=>{
  const f=fixture({selected:true}),nodeIds=[frameId,'4:3','I7:8;9:10','1:3','1:8','8:8'];
  const scoped=await f.read({projectId:'7',target:f.context,scope:'selection',nodeIds});
  assert.deepEqual(scoped.anchors.map(node=>node.id),[frameId]);
  assert.deepEqual(scoped.nodes.map(node=>node.id),[frameId,'4:3','I7:8;9:10']);
  const whole=await f.read({projectId:'7',target:f.context,scope:'page',nodeIds});
  assert.deepEqual(whole.nodes.map(node=>node.id),[frameId,'4:3','I7:8;9:10','1:3']);
  f.frame.visible=false;
  const hidden=await f.read({projectId:'7',target:f.context,scope:'selection',nodeIds});
  assert.deepEqual(hidden,{pageId,pageName:'画布 B',bounds:null,anchors:[],nodes:[],truncated:false});
});

test('page-only links and compound layer links keep their distinct geometry scopes',async()=>{
  const page=fixture({explicitPage:true});
  assert.equal((await page.read({projectId:7,target:page.context,scope:'page',nodeIds:[frameId]})).pageId,pageId);
  const nestedId='I7:8;9:10';
  const nested=fixture({selected:true,selectedId:nestedId});
  const geometry=await nested.read({projectId:7,target:nested.context,scope:'selection',nodeIds:[frameId,nestedId]});
  assert.deepEqual(geometry.anchors.map(layer=>layer.id),[nestedId]);
  assert.deepEqual(geometry.nodes.map(layer=>layer.id),[nestedId]);
});

test('bounds input and anchors while keeping oversized responses below the Figma receipt budget',async()=>{
  let receiptBytes;
  const f=fixture({onReceipt:response=>{receiptBytes=Buffer.byteLength(JSON.stringify(response));return response;}});
  const nodeIds=Array.from({length:120},(_,index)=>`6:${index+1}`);
  for(const [index,id] of nodeIds.entries())f.add(f.current,id,'标题😀'.repeat(30),box(index*30,0,20,20));
  await assert.rejects(f.read({projectId:7,target:f.context,scope:'page',nodeIds:[...nodeIds,'9:9']}),error=>error.status===400);
  assert.equal(f.calls.length,0);
  const anchorsOnly=await f.read({projectId:7,target:f.context,scope:'page',nodeIds:[]});
  assert.equal(anchorsOnly.anchors.length,80);assert.equal(anchorsOnly.truncated,true);
  const result=await f.read({projectId:7,target:f.context,scope:'page',nodeIds});
  assert.ok(result.nodes.length>0&&result.nodes.length<=120);assert.equal(result.truncated,true);
  assert.ok(receiptBytes<=42*1024);
  for(const {x,y,width,height} of [...result.anchors,...result.nodes]){
    assert.ok(x>=result.bounds.x&&y>=result.bounds.y&&x+width<=result.bounds.x+result.bounds.width&&y+height<=result.bounds.y+result.bounds.height);
  }
});

test('rejects stale initial, verified, and before-call file or page links',async()=>{
  const f=fixture({selected:true}),read=()=>f.read({projectId:7,target:f.context,scope:'selection',nodeIds:['4:3']});
  f.setBinding({url:link('3:1')});
  await assert.rejects(read(),error=>error.status===409);
  assert.equal(f.calls.length,0);
  f.setBinding({url:link(frameId)+'&t=cosmetic&viewport=12'});
  f.setInspected({pageId:'0:2'});
  await assert.rejects(read(),error=>error.status===409);
  assert.equal(f.calls.length,1);
  const g=fixture({selected:true,onBeforeUse:()=>g.setBinding({url:link(frameId)+'&page-id=0-2'})});
  await assert.rejects(g.read({projectId:7,target:g.context,scope:'selection',nodeIds:[]}),error=>error.status===409);
  assert.deepEqual(g.loads,[]);
});

test('rejects a late result after the workspace switches and fails closed on unverified receipts',async()=>{
  const moved=fixture({onReceipt:response=>{moved.setBinding({fileKey:'AnotherFile_456'});return response;}});
  await assert.rejects(moved.read({projectId:7,target:moved.context,scope:'page',nodeIds:['4:3']}),error=>error.status===409);
  for(const onReceipt of [value=>({...value,pageId:'0:2'}),value=>({...value,nodes:[{...value.nodes[0],id:'7:7'}]}),
    value=>({...value,nodes:[{...value.nodes[0],scopeId:'9:8'}]}),value=>({...value,anchors:[{...value.anchors[0],parentId:'9:8'}]}),
    value=>({...value,nodes:[{...value.nodes[0],width:Infinity}]}),value=>({...value,nodes:[value.nodes[0],value.nodes[0]]})]){
    const f=fixture({onReceipt});
    await assert.rejects(f.read({projectId:7,target:f.context,scope:'page',nodeIds:['4:3','4:4']}),error=>error.status===502);
  }
});

test('propagates cancellation before Figma is queried',async()=>{
  const f=fixture(),controller=new AbortController();controller.abort();
  await assert.rejects(f.read({projectId:7,target:f.context,scope:'page',nodeIds:[],signal:controller.signal}),error=>error.name==='AbortError');
  assert.equal(f.calls.length,0);
});

test('preserves a zero-width line and the resulting zero-axis page bounds',async()=>{
  const f=fixture();
  for(const node of f.current.list)node.visible=false;
  f.add(f.current,'5:4','直线',box(40,-20,0,160),{type:'LINE'});
  const result=await f.read({projectId:7,target:f.context,scope:'page',nodeIds:['5:4']});
  assert.deepEqual(result.bounds,box(40,-20,0,160));
  assert.deepEqual(result.nodes,[entry('5:4','直线',40,-20,0,160)]);
  assert.deepEqual(result.anchors,result.nodes);
});
