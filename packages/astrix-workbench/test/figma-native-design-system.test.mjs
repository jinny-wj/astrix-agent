import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  figmaDesignSystemReadCode, prepareFigmaDesignSystemOperation, verifyFigmaDesignSystemResult,
} from '../../../网页端/workbench/server/figma-native-design-system.mjs';

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const runScript=(code,figma)=>new AsyncFunction('figma',code)(figma);

function fixture(){
  const styles=new Map();
  const collections=new Map();
  const variables=new Map();
  const nodes=new Map();
  const fonts=[];
  const byType=type=>Array.from(styles.values()).filter(style=>style.type===type);
  const newStyle=type=>{
    const style={id:`S:fake,${styles.size+1}:1`,type};
    styles.set(style.id,style);
    return style;
  };
  const figma={
    getLocalPaintStylesAsync:async()=>byType('PAINT'),
    getLocalTextStylesAsync:async()=>byType('TEXT'),
    getLocalEffectStylesAsync:async()=>byType('EFFECT'),
    getLocalGridStylesAsync:async()=>byType('GRID'),
    getStyleByIdAsync:async id=>styles.get(id),
    getNodeByIdAsync:async id=>nodes.get(id),
    createPaintStyle:()=>newStyle('PAINT'),
    createTextStyle:()=>newStyle('TEXT'),
    createEffectStyle:()=>newStyle('EFFECT'),
    createGridStyle:()=>newStyle('GRID'),
    loadFontAsync:async font=>fonts.push(font),
    variables:{
      setBoundVariableForPaint:(paint,field,variable)=>({...paint,
        boundVariables:{[field]:{type:'VARIABLE_ALIAS',id:variable.id}}}),
      getLocalVariablesAsync:async()=>Array.from(variables.values()),
      getLocalVariableCollectionsAsync:async()=>Array.from(collections.values()),
      getVariableByIdAsync:async id=>variables.get(id),
      getVariableCollectionByIdAsync:async id=>collections.get(id),
      createVariableCollection(name){
        const collection={
          id:`VariableCollectionId:${collections.size+1}:0`,name,defaultModeId:'1:0',
          modes:[{modeId:'1:0',name:'Mode 1'}],
          renameMode(id,label){this.modes.find(mode=>mode.modeId===id).name=label;},
          addMode(label){this.modes.push({modeId:`1:${this.modes.length}`,name:label});},
        };
        collections.set(collection.id,collection);
        return collection;
      },
      createVariable(name,collection,resolvedType){
        const variable={
          id:`VariableID:${variables.size+1}:0`, name, resolvedType, valuesByMode:{},
          variableCollectionId:collection.id,
          setValueForMode(modeId,value){this.valuesByMode[modeId]=value;},
        };
        variables.set(variable.id,variable);
        return variable;
      },
    },
  };
  async function run(args,target){
    const plan=prepareFigmaDesignSystemOperation(args,target);
    return verifyFigmaDesignSystemResult(plan,await runScript(plan.code,figma));
  }
  return {figma,styles,collections,variables,nodes,fonts,run};
}

test('the structured write builds real PAINT, TEXT, EFFECT and GRID styles and can update one by exact ID',async()=>{
  const f=fixture();
  const paint=await f.run({action:'createStyle',styleType:'PAINT',name:'Brand/Ink',paints:[{color:'#33221180'}]});
  const text=await f.run({action:'createStyle',styleType:'TEXT',name:'Heading',
    fontName:{family:'Inter',style:'Bold'},fontSize:32,lineHeight:{unit:'PIXELS',value:40}});
  const effect=await f.run({action:'createStyle',styleType:'EFFECT',name:'Elevation',
    effects:[{type:'DROP_SHADOW',color:'#22334440',x:4,y:5,radius:8},{type:'LAYER_BLUR',radius:10}]});
  const grid=await f.run({action:'createStyle',styleType:'GRID',name:'Grid/8',gridSize:8,gridColor:'#88440044'});
  const inventory=await runScript(figmaDesignSystemReadCode,f.figma);
  assert.deepEqual(inventory.styles.map(({type})=>type),['PAINT','TEXT','EFFECT','GRID']);
  assert.deepEqual(f.styles.get(paint.styleId).paints[0],{
    type:'SOLID',color:{r:0x33/255,g:0x22/255,b:0x11/255},opacity:0x80/255,
  });
  assert.deepEqual(f.fonts,[{family:'Inter',style:'Bold'}]);
  assert.equal(f.styles.get(effect.styleId).effects[0].offset.y,5);
  assert.equal(f.styles.get(grid.styleId).layoutGrids[0].sectionSize,8);

  await f.run({action:'updateStyle',styleId:text.styleId,styleType:'TEXT',fontSize:40});
  assert.equal(f.styles.get(text.styleId).fontSize,40);
  assert.equal(f.styles.get(text.styleId).lineHeight.value,40);
  await assert.rejects(f.run({action:'createStyle',styleType:'TEXT',name:'Heading',fontSize:24}),/同名/);
  assert.equal(f.styles.size,4);
});

test('styles only apply to the captured node and verify the applied style ID',async()=>{
  const f=fixture();
  const paint=await f.run({action:'createStyle',styleType:'PAINT',name:'Ink',paints:[{color:'#111111'}]});
  const node={id:'23:7',type:'RECTANGLE',fillStyleId:'',
    async setFillStyleIdAsync(id){this.fillStyleId=id;}};
  f.nodes.set(node.id,node);
  const action={action:'applyStyle',styleId:paint.styleId,nodeId:node.id,styleTarget:'fill'};
  await assert.rejects(f.run(action,{nodeId:'23:8',nodeType:'RECTANGLE'}),/引用的图层/);
  await assert.rejects(f.run(action,{nodeId:'23:7',nodeType:'FRAME'}),/图层已变化/);
  assert.equal(node.fillStyleId,'');
  const receipt=await f.run(action,{nodeId:'23:7',nodeType:'RECTANGLE'});
  assert.equal(node.fillStyleId,paint.styleId);
  assert.equal(receipt.nodeId,node.id);
  const plan=prepareFigmaDesignSystemOperation(action,{nodeId:node.id,nodeType:node.type});
  assert.throws(()=>verifyFigmaDesignSystemResult(plan,{...receipt,nodeId:'23:8'}),/无法核实/);
  node.parent={locked:true};
  await assert.rejects(f.run(action,{nodeId:node.id,nodeType:node.type}),/锁定/);
});

test('all four variable types can be written across modes while updating only the requested mode',async()=>{
  const f=fixture();
  const collection=await f.run({action:'createCollection',name:'Theme',modes:['Light','Dark']});
  const [light,dark]=collection.modes;
  assert.equal(light.modeId,collection.defaultModeId);
  const examples=[
    ['COLOR','#FFFFFF','#22224480'],
    ['FLOAT',8,12],
    ['STRING','Hello','Goodbye'],
    ['BOOLEAN',false,true],
  ];
  for(const [variableType,first,second] of examples){
    const created=await f.run({action:'createVariable',collectionId:collection.collectionId,
      name:`variables/${variableType}`,variableType,
      ...(variableType==='COLOR'&&{scopes:['FRAME_FILL']}),
      values:[{modeId:light.modeId,value:first},{modeId:dark.modeId,value:second}]});
    assert.equal(created.type,variableType);
    assert.deepEqual(created.modeIds,[light.modeId,dark.modeId]);
  }
  const [color,float]=Array.from(f.variables.values());
  assert.deepEqual(color.scopes,['FRAME_FILL']);
  assert.deepEqual(color.valuesByMode[dark.modeId],{r:0x22/255,g:0x22/255,b:0x44/255,a:0x80/255});
  await f.run({action:'setVariableValue',variableId:float.id,modeId:dark.modeId,variableType:'FLOAT',value:16});
  assert.equal(float.valuesByMode[light.modeId],8);
  assert.equal(float.valuesByMode[dark.modeId],16);
  await assert.rejects(f.run({action:'setVariableValue',variableId:float.id,modeId:'1:4',variableType:'FLOAT',value:20}),/不属于/);
  await assert.rejects(f.run({action:'createVariable',collectionId:collection.collectionId,
    name:'incomplete',variableType:'BOOLEAN',values:[{modeId:light.modeId,value:true}]}),/全部模式/);
  const inventory=await runScript(figmaDesignSystemReadCode,f.figma);
  assert.equal(inventory.variables.length,4);
  assert.deepEqual(inventory.collections[0].modes,collection.modes);
});

test('binding a variable and choosing a mode only affect the captured node property',async()=>{
  const f=fixture();
  const {collectionId,defaultModeId}=await f.run({action:'createCollection',name:'Theme'});
  const {variableId}=await f.run({action:'createVariable',collectionId,name:'Accent',variableType:'COLOR',
    scopes:['FRAME_FILL'],values:[{modeId:defaultModeId,value:'#6688FF'}]});
  const node={id:'23:9',type:'FRAME',fills:[{type:'SOLID',color:{r:1,g:1,b:1}}],explicitVariableModes:{},
    setExplicitVariableModeForCollection(collection,modeId){this.explicitVariableModes[collection.id]=modeId;}};
  const target={nodeId:node.id,nodeType:node.type};
  f.nodes.set(node.id,node);
  const action={action:'bindVariable',nodeId:node.id,variableId,bindingField:'fill'};
  await assert.rejects(f.run({...action,bindingField:'visible'},target),/类型/);
  node.fillStyleId='S:existing';
  await assert.rejects(f.run(action,target),/纯色填充/);
  delete node.fillStyleId;
  const bind=await f.run(action,target);
  assert.equal(node.fills[0].boundVariables.color.id,variableId);
  assert.equal(bind.bindingField,'fill');
  const mode=await f.run({action:'setVariableMode',nodeId:node.id,collectionId,modeId:defaultModeId},target);
  assert.equal(mode.modeId,defaultModeId);
  assert.equal(node.explicitVariableModes[collectionId],defaultModeId);
});

test('malformed or unrelated input cannot be executed and unverified native results fail closed',()=>{
  const rejected=[
    {action:'createStyle',styleType:'PAINT',name:'test',fontSize:32},
    {action:'createStyle',styleType:'TEXT',name:'test',lineHeight:{unit:'PIXELS',value:-1}},
    {action:'createStyle',styleType:'EFFECT',name:'test',effects:[{type:'DROP_SHADOW',radius:2}]},
    {action:'createCollection',name:'test',modes:['Day','Day']},
    {action:'createCollection',name:'test',code:'await figma.saveVersionHistoryAsync()'},
    {action:'setVariableValue',variableId:'VariableID:1:0',modeId:'0:1',variableType:'BOOLEAN',value:0},
    {action:'setVariableValue',variableId:'VariableID:1:0',modeId:'0:1',variableType:'COLOR',value:'red'},
  ];
  for(const args of rejected)assert.throws(()=>prepareFigmaDesignSystemOperation(args),{status:409});
  const plan=prepareFigmaDesignSystemOperation({action:'createCollection',name:'test'});
  assert.throws(()=>verifyFigmaDesignSystemResult(plan,{applied:true,collectionId:'C:bad'}),/无法核实/);
  assert.throws(()=>verifyFigmaDesignSystemResult(plan,{
    applied:true,action:'createCollection',collectionId:'C:bad',name:'another',
  }),/无法核实/);
});
