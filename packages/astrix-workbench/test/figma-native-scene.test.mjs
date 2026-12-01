import assert from 'node:assert/strict';
import test from 'node:test';
import {
  editLayerTool,
  editSubtreeTool,
  prepareFigmaLayerEdit,
  prepareFigmaLayerRead,
  prepareFigmaSubtreeEdit,
  readLayersTool,
} from '../../../网页端/workbench/server/figma-native-scene.mjs';

function fixture({accept=()=>true}={}){
  const page={id:'1:1',name:'Design',type:'PAGE',children:[]};
  const frame={id:'1:2',name:'Card',type:'FRAME',parent:page,children:[],x:8,y:12,width:120,height:88,rotation:0,
    layoutMode:'NONE',layoutWrap:'NO_WRAP',itemSpacing:0,paddingLeft:0,primaryAxisAlignItems:'MIN',
    strokes:[{type:'SOLID',color:{r:0,g:0,b:0},opacity:0.4}],strokeAlign:'INSIDE',strokeWeight:1};
  page.children.push(frame,{id:'1:3',name:'Unselected',type:'RECTANGLE',parent:page,x:200});
  const fonts=[{family:'Inter',style:'Regular'},{family:'Inter',style:'Bold'}];
  const text={id:'1:4',name:'Heading',type:'TEXT',parent:frame,characters:'Example',fontSize:14,
    fontName:fonts[0],getRangeAllFontNames:()=>[...fonts],lineHeight:{unit:'AUTO'},letterSpacing:{unit:'PIXELS',value:0},
    textAlignHorizontal:'LEFT',textAlignVertical:'TOP',textAutoResize:'WIDTH_AND_HEIGHT',textDecoration:'NONE'};
  const button={id:'1:5',name:'Button',type:'RECTANGLE',parent:frame,cornerRadius:8,width:80,height:40};
  frame.children.push(text,button);
  const byId=new Map([page,...page.children,text,button].map(item=>[item.id,item]));
  const loaded=[],written=[];
  const figma={
    mixed:Symbol('mixed'),
    currentPage:{id:'0:1'},
    async getNodeByIdAsync(id){return byId.get(id);},
    async setCurrentPageAsync(node){this.currentPage=node;},
    async loadFontAsync(font){loaded.push(font);},
  };
  const fig={
    get(id){return {set(properties){written.push({id,properties});}};},
    async done(){
      for(const {id,properties} of written){
        for(const [field,value] of Object.entries(properties)){
          if(accept(id,field))byId.get(id)[field]=value;
        }
      }
    },
  };
  const run=plan=>new (Object.getPrototypeOf(async function(){}).constructor)('figma','$fig',plan.code)(figma,fig);
  return {page,frame,text,button,fonts,figma,loaded,written,run};
}

test('read scope returns a bounded subtree and preserves real node identity',async()=>{
  const f=fixture();
  assert.equal(readLayersTool.function.name,'figma_read_layers');
  const plan=prepareFigmaLayerRead({depth:1,limit:2},f.frame);
  const receipt=plan.verify(await f.run(plan));
  assert.deepEqual(receipt.layers.map(({id,parentId})=>[id,parentId]),[['1:4','1:2'],['1:5','1:2']]);
  assert.equal(receipt.root.width,120);
  assert.equal(receipt.layers[0].characters,'Example');
  assert.equal(receipt.truncated,false);
  assert.equal(f.figma.currentPage,f.page);
  assert.deepEqual(f.written,[]);
  const limited=prepareFigmaLayerRead({depth:4,limit:1},f.page);
  const clipped=limited.verify(await f.run(limited));
  assert.deepEqual(clipped.layers.map(layer=>layer.id),['1:2']);
  assert.equal(clipped.truncated,true);
  assert.throws(()=>prepareFigmaLayerRead({nodeId:'2:3'},f.frame),/当前页面或选中图层/);
  assert.throws(()=>plan.verify({...receipt,layers:[{...receipt.layers[0],parentId:'1:1'}]}),/超出/);
});

test('edit validates advanced properties and writes only to the captured layer',async()=>{
  const f=fixture();
  assert.equal(editLayerTool.function.name,'figma_edit_layer');
  const requested={x:32,y:-5,rotation:15,strokeColor:'#00AAFF',strokeWeight:2,strokeAlign:'OUTSIDE',
    layoutMode:'HORIZONTAL',primaryAxisAlignItems:'CENTER',itemSpacing:12,paddingLeft:20};
  const plan=prepareFigmaLayerEdit({nodeId:f.frame.id,...requested},f.frame);
  assert.ok(plan.summary.includes('项目间距改为 12'));
  const receipt=plan.verify(await f.run(plan));
  assert.deepEqual(receipt.changes,requested);
  assert.equal(receipt.nodeId,f.frame.id);
  assert.deepEqual(f.written.map(entry=>entry.id),[f.frame.id]);
  assert.deepEqual([f.frame.x,f.frame.y,f.frame.rotation,f.frame.itemSpacing,f.frame.paddingLeft],[32,-5,15,12,20]);
  assert.deepEqual(f.frame.strokes,[{type:'SOLID',color:{r:0,g:170/255,b:1},opacity:0.4}]);
  assert.equal(f.page.children[1].x,200);
  assert.throws(()=>prepareFigmaLayerEdit({nodeId:'1:3',rotation:15},f.frame),/选中/);
  assert.throws(()=>prepareFigmaLayerEdit({nodeId:f.frame.id,fontSize:18},f.frame),/文字图层/);
  assert.throws(()=>prepareFigmaLayerEdit({nodeId:f.frame.id,layoutMode:'NONE',itemSpacing:4},f.frame),/关闭自动布局/);
  assert.throws(()=>plan.verify({id:f.frame.id,type:'FRAME',applied:['rotation']}),/未确认全部/);
});

test('text edit loads fonts in all existing ranges and verifies Figma units',async()=>{
  const f=fixture();
  f.text.fontName=f.figma.mixed;
  const requested={fontFamily:'Inter',fontStyle:'Bold',fontSize:22,lineHeight:28,letterSpacing:-0.2,textAlignHorizontal:'CENTER'};
  const plan=prepareFigmaLayerEdit({nodeId:f.text.id,...requested},f.text);
  assert.deepEqual(plan.verify(await f.run(plan)).changes,requested);
  assert.deepEqual(f.loaded,f.fonts);
  assert.equal(f.text.characters,'Example');
  assert.deepEqual(f.text.fontName,f.fonts[1]);
  assert.deepEqual(f.text.lineHeight,{unit:'PIXELS',value:28});
  assert.deepEqual(f.text.letterSpacing,{unit:'PIXELS',value:-0.2});
  assert.throws(()=>prepareFigmaLayerEdit({nodeId:f.text.id,fontFamily:'Inter'},f.text),/同时指定/);
});

test('layout-controlled positions, bound strokes, and locked parents reject before mutation',async()=>{
  const f=fixture();
  f.frame.layoutMode='HORIZONTAL';
  const move=prepareFigmaLayerEdit({nodeId:f.text.id,x:24},f.text);
  assert.throws(()=>move.verify({problem:'layoutPosition'}),/父级自动布局/);
  assert.deepEqual(await f.run(move),{problem:'layoutPosition'});
  f.frame.strokeStyleId='S:abc';
  const recolor=prepareFigmaLayerEdit({nodeId:f.frame.id,strokeColor:'#225588'},f.frame);
  assert.deepEqual(await f.run(recolor),{problem:'stroke'});
  f.frame.locked=true;
  const resizeText=prepareFigmaLayerEdit({nodeId:f.text.id,fontSize:16},f.text);
  assert.deepEqual(await f.run(resizeText),{problem:'locked'});
  assert.deepEqual(f.written,[]);
});

test('a single subtree batch confirms and writes two native children with different properties',async()=>{
  const f=fixture();
  const plan=prepareFigmaSubtreeEdit({updates:[
    {nodeId:f.text.id,fontSize:24},{nodeId:f.button.id,cornerRadius:12},
  ]},f.frame,new Map([[f.text.id,f.text],[f.button.id,f.button]]));
  assert.equal(editSubtreeTool.function.name,'figma_edit_subtree');
  assert.deepEqual(plan.targets,[{name:'Heading',changes:['字号改为 24']},{name:'Button',changes:['圆角改为 12']}]);
  const receipt=plan.verify(await f.run(plan));
  assert.equal(receipt.rootNodeId,f.frame.id);
  assert.deepEqual(receipt.updates.map(update=>[update.nodeId,update.changes]),[
    [f.text.id,{fontSize:24}],[f.button.id,{cornerRadius:12}],
  ]);
  assert.deepEqual(f.written.map(entry=>entry.id),[f.text.id,f.button.id]);
  assert.equal(f.text.fontSize,24);
  assert.equal(f.button.cornerRadius,12);
});

test('a subtree receipt keeps only confirmed properties and reports missing or mismatched results',async()=>{
  const f=fixture({accept:(id,field)=>id==='1:4'&&field==='fontSize'});
  const plan=prepareFigmaSubtreeEdit({updates:[
    {nodeId:f.text.id,fontSize:24,lineHeight:28},{nodeId:f.button.id,cornerRadius:12},
  ]},f.frame,new Map([[f.text.id,f.text],[f.button.id,f.button]]));
  const receipt=await f.run(plan);
  const expected={
    rootNodeId:f.frame.id,updates:[],status:'partial',unconfirmed:[
      {nodeId:f.text.id,name:'Heading',confirmedProperties:['字号'],unconfirmedProperties:['行高（像素）']},
      {nodeId:f.button.id,name:'Button',confirmedProperties:[],unconfirmedProperties:['圆角']},
    ],
  };
  assert.equal(f.text.fontSize,24);
  assert.deepEqual(f.text.lineHeight,{unit:'AUTO'});
  assert.equal(f.button.cornerRadius,8);
  assert.deepEqual(plan.verify(receipt),expected);
  assert.deepEqual(plan.verify({...receipt,results:[receipt.results[0]]}),expected);
  const wrongType={...receipt.results[0],type:'FRAME'};
  assert.equal(plan.verify({...receipt,results:[wrongType]}).status,'unconfirmed');
  assert.throws(()=>plan.verify({...receipt,results:[receipt.results[0],receipt.results[0]]}),/未确认这批/);
  assert.throws(()=>plan.verify({...receipt,rootId:'2:1'}),/未确认这批/);
});

test('a child moved or locked before dispatch rejects the entire subtree batch before changes',async()=>{
  const f=fixture();
  const children=new Map([[f.text.id,f.text],[f.button.id,f.button]]);
  const plan=prepareFigmaSubtreeEdit({updates:[
    {nodeId:f.text.id,fontSize:24},{nodeId:f.button.id,cornerRadius:12},
  ]},f.frame,children);
  f.button.parent=f.page;
  assert.throws(()=>plan.verify({problem:'moved',nodeId:f.button.id}),/Button.*移出/);
  assert.deepEqual(await f.run(plan),{problem:'moved',nodeId:f.button.id});
  f.button.parent=f.frame;
  f.button.locked=true;
  assert.deepEqual(await f.run(plan),{problem:'locked',nodeId:f.button.id});
  assert.deepEqual(f.written,[]);
  assert.throws(()=>prepareFigmaSubtreeEdit({updates:[{nodeId:'1:3',rotation:15}]},f.frame,children),/唯一的已核对 ID/);
});
