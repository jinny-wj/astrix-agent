const text=(maxLength=160)=>({type:'string',maxLength});
const number=(minimum,maximum)=>({type:'number',minimum,maximum});
const choice=(...values)=>({type:'string',enum:values});
const array=(items,maxItems,minItems=1)=>({type:'array',items,minItems,maxItems});
const object=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const boolean={type:'boolean'};
const id={...text(128),minLength:1,pattern:'^[A-Za-z0-9:_/,.-]+$'};
const color={type:'string',pattern:'^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$'};
const styleTypes=['PAINT','TEXT','EFFECT','GRID'];
const variableTypes=['COLOR','FLOAT','STRING','BOOLEAN'];
const variableScopes=[
  'ALL_SCOPES','TEXT_CONTENT','CORNER_RADIUS','WIDTH_HEIGHT','GAP','ALL_FILLS','FRAME_FILL',
  'SHAPE_FILL','TEXT_FILL','STROKE_COLOR','STROKE_FLOAT','EFFECT_FLOAT','EFFECT_COLOR','OPACITY',
  'FONT_FAMILY','FONT_STYLE','FONT_WEIGHT','FONT_SIZE','LINE_HEIGHT','LETTER_SPACING',
  'PARAGRAPH_SPACING','PARAGRAPH_INDENT',
];
const styleType=choice(...styleTypes);
const variableType=choice(...variableTypes);
const variableValue={anyOf:[text(4000),number(-1e9,1e9),boolean]};
const name={...text(),minLength:1,pattern:'\\S'};
const fontName=object({family:name,style:name},['family','style']);
const metric=object({unit:choice('PIXELS','PERCENT'),value:number(-10000,10000)},['unit','value']);
const paint=object({color,opacity:number(0,1)},['color']);
const effect=object({
  type:choice('DROP_SHADOW','INNER_SHADOW','LAYER_BLUR','BACKGROUND_BLUR'),
  color,x:number(-10000,10000),y:number(-10000,10000),radius:number(0,1000),spread:number(-1000,1000),
},['type','radius']);
const styleFields={
  PAINT:{paints:array(paint,12)},
  TEXT:{
    fontName,fontSize:number(0.01,10000),letterSpacing:metric,
    lineHeight:{anyOf:[metric,object({unit:choice('AUTO')},['unit'])]},
    paragraphIndent:number(0,10000),paragraphSpacing:number(0,10000),
    textDecoration:choice('NONE','UNDERLINE','STRIKETHROUGH'),
    textCase:choice('ORIGINAL','UPPER','LOWER','TITLE','SMALL_CAPS','SMALL_CAPS_FORCED'),
  },
  EFFECT:{effects:array(effect,12)},
  GRID:{gridSize:number(1,10000),gridColor:color},
};
const modeValue=object({modeId:id,value:variableValue},['modeId','value']);
const maxModes=128;
const modeNames=array(name,maxModes);
const valueScopes=array(choice(...variableScopes),variableScopes.length,0);
const bindingTypes={
  fill:'COLOR',stroke:'COLOR',visible:'BOOLEAN',characters:'STRING',
  ...Object.fromEntries([
    'opacity','width','height','minWidth','minHeight','maxWidth','maxHeight','itemSpacing','counterAxisSpacing',
    'paddingLeft','paddingRight','paddingTop','paddingBottom','topLeftRadius','topRightRadius',
    'bottomLeftRadius','bottomRightRadius','strokeWeight','strokeTopWeight','strokeRightWeight',
    'strokeBottomWeight','strokeLeftWeight','gridRowGap','gridColumnGap','fontSize','letterSpacing',
    'lineHeight','paragraphIndent','paragraphSpacing',
  ].map(field=>[field,'FLOAT'])),
};
const properties={
  action:choice('createStyle','updateStyle','applyStyle','createCollection','createVariable','setVariableValue',
    'bindVariable','setVariableMode'),
  name,description:text(2000),styleId:id,styleType,styleTarget:choice('fill','stroke','text','effect','grid'),
  nodeId:id,collectionId:id,modes:modeNames,variableId:id,variableType,scopes:valueScopes,
  modeId:id,value:variableValue,values:array(modeValue,maxModes),bindingField:choice(...Object.keys(bindingTypes)),
  ...styleFields.PAINT,...styleFields.TEXT,...styleFields.EFFECT,...styleFields.GRID,
};

export const figmaDesignSystemTool={
  type:'function',
  function:{
    name:'figma_update_design_system',
    description:'Make one explicit local design-system edit in the linked Figma Design file. '
      +'Read figma_get_design_system first for existing style, collection, variable and mode IDs. '
      +'createStyle/updateStyle support PAINT (solid paints), TEXT (fontName and typography), '
      +'EFFECT (shadow or blur), GRID (square grid). applyStyle supports fill, stroke, text, effect or grid '
      +'only on the captured nodeId. createCollection can set mode names (first is default). '
      +'createVariable requires a value for every collection mode ID and should specify scopes when known. '
      +'Set COLOR values as #RRGGBB or #RRGGBBAA, FLOAT as number, STRING as string, BOOLEAN as boolean. '
      +'bindVariable applies a known variableId to one bindingField. setVariableMode sets a collection mode. '
      +'Both require the captured nodeId.',
    parameters:object(properties,['action']),
  },
};

const readName='figma_get_design_system';
export const figmaDesignSystemReadTool={
  type:'function',
  function:{
    name:readName,
    description:'List local paint, text, effect and grid styles, variable collections and variable IDs/modes in the linked Figma Design file.',
    parameters:object({}),
  },
};

export const figmaDesignSystemReadCode=`
const [paints,texts,effects,grids,collections,variables] = await Promise.all([
  figma.getLocalPaintStylesAsync(), figma.getLocalTextStylesAsync(),
  figma.getLocalEffectStylesAsync(), figma.getLocalGridStylesAsync(),
  figma.variables.getLocalVariableCollectionsAsync(), figma.variables.getLocalVariablesAsync(),
]);
const label = item => ({id:item.id,name:String(item.name).slice(0,160)});
const styles = [paints,texts,effects,grids].flatMap(items =>
  items.slice(0,35).map(style => ({...label(style), type:style.type})));
return {
  styles,
  collections:collections.slice(0,30).map(collection => ({
    ...label(collection), defaultModeId:collection.defaultModeId,
    modes:collection.modes.map(mode => ({modeId:mode.modeId,name:String(mode.name).slice(0,160)})),
  })),
  variables:variables.slice(0,60).map(variable => ({
    ...label(variable), collectionId:variable.variableCollectionId,type:variable.resolvedType,
  })),
  truncated:paints.length>35 || texts.length>35 || effects.length>35 || grids.length>35 ||
    collections.length>30 || variables.length>60,
};
`;

function fail(message){
  return Object.assign(new Error(message),{status:409});
}

function fits(value,schema){
  if(schema.anyOf)return schema.anyOf.some(option=>fits(value,option));
  switch(schema.type){
    case 'object':
      return value!==null&&typeof value==='object'&&!Array.isArray(value)
        &&(schema.required||[]).every(key=>Object.hasOwn(value,key))
        &&Object.entries(value).every(([key,item])=>Object.hasOwn(schema.properties,key)&&fits(item,schema.properties[key]));
    case 'array':
      return Array.isArray(value)&&value.length>=schema.minItems&&value.length<=schema.maxItems
        &&Array.from(value).every(item=>fits(item,schema.items));
    case 'string':
      return typeof value==='string'&&value.length>=(schema.minLength||0)&&value.length<=(schema.maxLength??Infinity)
        &&(!schema.enum||schema.enum.includes(value))&&(!schema.pattern||new RegExp(schema.pattern).test(value));
    case 'number':
      return Number.isFinite(value)&&value>=schema.minimum&&value<=schema.maximum;
    case 'boolean':
      return typeof value==='boolean';
    default:
      return false;
  }
}

function parseColor(value){
  const [r,g,b,a=1]=value.slice(1).match(/../g).map(pair=>Number.parseInt(pair,16)/255);
  return {r,g,b,a};
}

function styleProperties(args){
  const fields=Object.keys(styleFields[args.styleType]);
  const requested=Object.fromEntries(fields.filter(field=>Object.hasOwn(args,field)).map(field=>[field,args[field]]));
  if(Object.hasOwn(args,'description'))requested.description=args.description;
  if(Object.hasOwn(args,'name'))requested.name=args.name;
  if(args.lineHeight?.value<0)throw fail('文字行高不能小于 0。');
  if(args.paints)requested.paints=args.paints.map(({color,opacity})=>{
    const {r,g,b,a}=parseColor(color);
    return {type:'SOLID',color:{r,g,b},opacity:opacity??a};
  });
  if(args.effects)requested.effects=args.effects.map(({type,radius,color,x,y,spread})=>{
    if(type==='DROP_SHADOW'||type==='INNER_SHADOW'){
      if(!color)throw fail('阴影需提供颜色。');
      return {type,radius,color:parseColor(color),offset:{x:x??0,y:y??0},spread:spread??0,visible:true,blendMode:'NORMAL'};
    }
    if([color,x,y,spread].some(value=>value!==undefined))throw fail('模糊效果只设置类型和半径。');
    return {type,radius,visible:true};
  });
  if(args.gridColor&&!args.gridSize)throw fail('修改网格颜色时请同时指定网格大小。');
  if(args.gridSize)requested.layoutGrids=[{pattern:'GRID',sectionSize:args.gridSize,visible:true,
    ...(args.gridColor&&{color:parseColor(args.gridColor)})}];
  delete requested.gridSize;
  delete requested.gridColor;
  return requested;
}

function variableData(value,type){
  if(type==='COLOR'&&fits(value,color))return parseColor(value);
  if(type==='FLOAT'&&fits(value,number(-1e9,1e9)))return value;
  if(type==='STRING'&&fits(value,text(4000)))return value;
  if(type==='BOOLEAN'&&typeof value==='boolean')return value;
  throw fail('变量值与声明的 Figma 类型不一致。');
}

const allowedActions={
  createStyle:{fields:['action','name','styleType','description'],required:['name','styleType']},
  updateStyle:{fields:['action','name','styleType','styleId','description'],required:['styleId','styleType']},
  applyStyle:{fields:['action','styleId','styleTarget','nodeId'],required:['styleId','styleTarget','nodeId']},
  createCollection:{fields:['action','name','modes'],required:['name']},
  createVariable:{fields:['action','name','description','collectionId','variableType','scopes','values'],
    required:['name','collectionId','variableType','values']},
  setVariableValue:{fields:['action','variableId','variableType','modeId','value'],
    required:['variableId','variableType','modeId','value']},
  bindVariable:{fields:['action','variableId','nodeId','bindingField'],
    required:['variableId','nodeId','bindingField']},
  setVariableMode:{fields:['action','collectionId','nodeId','modeId'],
    required:['collectionId','nodeId','modeId']},
};

const styleTargets={
  fill:{type:'PAINT',property:'fillStyleId',setter:'setFillStyleIdAsync'},
  stroke:{type:'PAINT',property:'strokeStyleId',setter:'setStrokeStyleIdAsync'},
  text:{type:'TEXT',property:'textStyleId',setter:'setTextStyleIdAsync'},
  effect:{type:'EFFECT',property:'effectStyleId',setter:'setEffectStyleIdAsync'},
  grid:{type:'GRID',property:'gridStyleId',setter:'setGridStyleIdAsync'},
};

function assertUnique(values){
  if(new Set(values).size!==values.length)throw fail('Figma 模式或变量范围不能重复。');
}

const verifyValueCode=`
function matches(actual, expected) {
  if (typeof expected === 'number') return typeof actual === 'number' && Math.abs(actual - expected) < 0.00001;
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value, index) => matches(actual[index], value));
  if (expected !== null && typeof expected === 'object') return actual !== null && typeof actual === 'object' &&
    Object.entries(expected).every(([key, value]) => matches(actual[key], value));
  return actual === expected;
}
`;

const styleWriteCode=`
const functions = {
  PAINT:['createPaintStyle','getLocalPaintStylesAsync'],
  TEXT:['createTextStyle','getLocalTextStylesAsync'],
  EFFECT:['createEffectStyle','getLocalEffectStylesAsync'],
  GRID:['createGridStyle','getLocalGridStylesAsync'],
};
const [create, list] = functions[input.styleType];
let style = input.styleId ? await figma.getStyleByIdAsync(input.styleId) : null;
if (input.styleId && (!style || style.remote || style.type !== input.styleType)) {
  throw Error('找不到同类型、可编辑的本地样式。');
}
if (input.fields.name && (await figma[list]()).some(item => item.name === input.fields.name && item.id !== style?.id)) {
  throw Error('存在同名本地样式，请读取现有样式后指定需要修改的 ID。');
}
if (input.styleType === 'TEXT') {
  const font = input.fields.fontName ?? style?.fontName ?? {family:'Inter',style:'Regular'};
  await figma.loadFontAsync(font);
}
style ??= figma[create]();
for (const [key, value] of Object.entries(input.fields)) style[key] = value;
const readback = await figma.getStyleByIdAsync(style.id);
if (!readback || readback.type !== input.styleType || !matches(readback, input.fields)) {
  throw Error('Figma 样式回读与请求不一致。');
}
return {action:input.action,styleId:readback.id,name:readback.name,type:readback.type,applied:true};
`;

const loadTargetCode=`
const node = await figma.getNodeByIdAsync(input.nodeId);
if (!node || node.type !== input.nodeType) throw Error('当前图层已变化，无法应用该修改。');
for (let ancestor = node; ancestor && ancestor.type !== 'PAGE'; ancestor = ancestor.parent) {
  if (ancestor.locked) throw Error('目标图层或其父级已锁定。');
}
`;

const loadTextFontsCode=`
async function loadTextFonts(extraFont) {
  if (node.hasMissingFont) throw Error('当前图层缺少字体。');
  const fonts = node.characters.length ? node.getRangeAllFontNames(0, node.characters.length) :
    node.fontName === figma.mixed ? [] : [node.fontName];
  if (extraFont) fonts.push(extraFont);
  for (const font of fonts) await figma.loadFontAsync(font);
}
`;

const applyStyleCode=`
${loadTargetCode}
const {type, property, setter} = input.target;
const style = await figma.getStyleByIdAsync(input.styleId);
if (typeof node[setter] !== 'function' || style?.type !== type) {
  throw Error('当前图层无法应用该类型的 Figma 样式。');
}
${loadTextFontsCode}
if (type === 'TEXT') {
  await loadTextFonts(style.fontName);
}
await node[setter](style.id);
const readback = await figma.getNodeByIdAsync(node.id);
if (readback?.[property] !== style.id) throw Error('Figma 未回读到所选样式。');
return {action:input.action,nodeId:node.id,styleId:style.id,name:style.name,type,applied:true};
`;

const collectionWriteCode=`
const collections = await figma.variables.getLocalVariableCollectionsAsync();
if (collections.some(item => item.name === input.name)) {
  throw Error('存在同名变量集合，请读取现有集合后使用其 ID。');
}
const collection = figma.variables.createVariableCollection(input.name);
if (input.modes?.length) {
  collection.renameMode(collection.defaultModeId, input.modes[0]);
  for (const mode of input.modes.slice(1)) collection.addMode(mode);
}
const readback = await figma.variables.getVariableCollectionByIdAsync(collection.id);
if (!readback || readback.name !== input.name || !readback.modes.length ||
    input.modes && !matches(readback.modes.map(mode => mode.name), input.modes)) {
  throw Error('Figma 变量集合回读与请求不一致。');
}
return {action:input.action,collectionId:readback.id,name:readback.name,modes:readback.modes,
  defaultModeId:readback.defaultModeId,applied:true};
`;

const createVariableCode=`
const collection = await figma.variables.getVariableCollectionByIdAsync(input.collectionId);
if (!collection || collection.remote) throw Error('找不到可编辑的本地变量集合。');
const modes = new Set(collection.modes.map(mode => mode.modeId));
if (modes.size !== input.values.length || input.values.some(({modeId}) => !modes.has(modeId))) {
  throw Error('请先读取当前变量集合，并提供它的全部模式 ID 和对应值。');
}
const variables = await figma.variables.getLocalVariablesAsync();
if (variables.some(item => item.variableCollectionId === collection.id && item.name === input.name)) {
  throw Error('集合中存在同名变量，请读取现有变量 ID 后修改。');
}
const variable = figma.variables.createVariable(input.name, collection, input.variableType);
variable.scopes = input.scopes;
if (input.description !== undefined) variable.description = input.description;
for (const {modeId, value} of input.values) variable.setValueForMode(modeId, value);
const readback = await figma.variables.getVariableByIdAsync(variable.id);
if (!readback || readback.name !== input.name || readback.resolvedType !== input.variableType ||
    readback.variableCollectionId !== input.collectionId || readback.scopes.length !== input.scopes.length ||
    input.scopes.some(scope => !readback.scopes.includes(scope)) ||
    input.description !== undefined && readback.description !== input.description ||
    input.values.some(({modeId, value}) => !matches(readback.valuesByMode[modeId], value))) {
  throw Error('Figma 变量回读与请求不一致。');
}
return {action:input.action,variableId:readback.id,collectionId:readback.variableCollectionId,
  name:readback.name,type:readback.resolvedType,modeIds:input.values.map(value => value.modeId),applied:true};
`;

const setVariableCode=`
const variable = await figma.variables.getVariableByIdAsync(input.variableId);
if (!variable || variable.remote || variable.resolvedType !== input.variableType) {
  throw Error('找不到此类型可编辑的本地变量。');
}
const collection = await figma.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
if (!collection || !collection.modes.some(mode => mode.modeId === input.modeId)) {
  throw Error('所选模式不属于该本地变量的集合。');
}
variable.setValueForMode(input.modeId, input.value);
const readback = await figma.variables.getVariableByIdAsync(variable.id);
if (!readback || !matches(readback.valuesByMode[input.modeId], input.value)) {
  throw Error('Figma 变量模式值回读与请求不一致。');
}
return {action:input.action,variableId:readback.id,collectionId:readback.variableCollectionId,
  name:readback.name,type:readback.resolvedType,modeIds:[input.modeId],applied:true};
`;

const bindVariableCode=`
${loadTargetCode}
${loadTextFontsCode}
const variable = await figma.variables.getVariableByIdAsync(input.variableId);
if (!variable || variable.resolvedType !== input.expectedType) throw Error('变量不存在或类型与目标属性不符。');
const field = input.bindingField;
const paintField = field === 'fill' || field === 'stroke' ? field + 's' : null;
if (paintField) {
  const paints = node[paintField];
  if (!Array.isArray(paints) || paints.length !== 1 || paints[0].type !== 'SOLID' || node[field + 'StyleId']) {
    throw Error('颜色只能绑定到单个独立的纯色填充或描边。');
  }
  node[paintField] = [figma.variables.setBoundVariableForPaint(paints[0], 'color', variable)];
} else {
  if (typeof node.setBoundVariable !== 'function' || !(field in node)) throw Error('该图层不支持绑定此属性。');
  if (field === 'characters' && node.componentPropertyReferences?.characters) {
    throw Error('当前文字已绑定组件属性。');
  }
  if (field === 'visible' && node.componentPropertyReferences?.visible) {
    throw Error('当前可见性已绑定组件属性。');
  }
  if (node.type === 'TEXT') await loadTextFonts();
  node.setBoundVariable(field, variable);
}
const updated = await figma.getNodeByIdAsync(node.id);
const actual = paintField ? updated?.[paintField]?.[0]?.boundVariables?.color : updated?.boundVariables?.[field];
const verified = Array.isArray(actual) ? actual.length>0 && actual.every(alias => alias?.id === variable.id) :
  actual?.id === variable.id;
if (!verified) throw Error('Figma 未回读到所选变量绑定。');
return {action:input.action,nodeId:node.id,variableId:variable.id,name:variable.name,
  bindingField:field,type:variable.resolvedType,applied:true};
`;

const setVariableModeCode=`
${loadTargetCode}
const collection = await figma.variables.getVariableCollectionByIdAsync(input.collectionId);
if (!collection || !collection.modes.some(mode => mode.modeId === input.modeId) ||
    typeof node.setExplicitVariableModeForCollection !== 'function') {
  throw Error('此图层无法应用该集合模式。');
}
node.setExplicitVariableModeForCollection(collection, input.modeId);
const updated = await figma.getNodeByIdAsync(node.id);
if (updated?.explicitVariableModes?.[collection.id] !== input.modeId) throw Error('Figma 未回读到集合模式。');
return {action:input.action,nodeId:node.id,collectionId:collection.id,name:collection.name,
  modeId:input.modeId,applied:true};
`;

export function prepareFigmaDesignSystemOperation(args,{nodeId,nodeType}={}){
  const action=args?.action;
  if(typeof action!=='string'||!Object.hasOwn(allowedActions,action))throw fail('当前 Figma 设计系统操作无效。');
  const {fields,required}=allowedActions[action];
  const isStyleWrite=action==='createStyle'||action==='updateStyle';
  const allowed=isStyleWrite?[...fields,...Object.keys(styleFields[args.styleType]??{})]:fields;
  const schema=object(Object.fromEntries(allowed.map(key=>[key,properties[key]])),required);
  if(!fits(args,schema))throw fail('Figma 设计系统的操作字段、类型或取值范围无效。');
  if(Object.hasOwn(args,'nodeId')&&(!nodeId||args.nodeId!==nodeId||!nodeType||nodeType==='PAGE')){
    throw fail('应用样式或变量只允许修改本次引用的图层。');
  }

  let input, summary, script, expected;
  if(isStyleWrite){
    const fields=styleProperties(args);
    if(!Object.keys(fields).length||
      action==='createStyle'&&!Object.keys(fields).some(key=>!['name','description'].includes(key))){
      throw fail('请提供要实际设置的样式属性。');
    }
    input={action,styleId:args.styleId,styleType:args.styleType,fields};
    summary=action==='createStyle'?`创建本地样式「${args.name}」`:
      `修改本地样式 ${args.styleId}${args.name?`，名称设为「${args.name}」`:''}`;
    script=styleWriteCode;
    expected={type:args.styleType,styleId:args.styleId,name:args.name};
  }else if(action==='applyStyle'){
    const target=styleTargets[args.styleTarget];
    if(target.type==='TEXT'&&nodeType!=='TEXT')throw fail('文字样式只能应用到文字图层。');
    input={...args,nodeType,target};
    summary=`应用本地或已导入的样式 ${args.styleId} 到图层的${{fill:'填充',stroke:'描边',text:'文字',effect:'效果',grid:'网格'}[args.styleTarget]}`;
    script=applyStyleCode;
    expected={nodeId,styleId:args.styleId,type:target.type};
  }else if(action==='createCollection'){
    if(args.modes)assertUnique(args.modes);
    input={...args};
    summary=`创建变量集合「${args.name}」${args.modes?`，模式 ${args.modes.join('、')}`:''}`;
    script=collectionWriteCode;
    expected={name:args.name};
  }else if(action==='createVariable'){
    const scopes=args.scopes??['ALL_SCOPES'];
    assertUnique(scopes);
    assertUnique(args.values.map(value=>value.modeId));
    input={...args,scopes,values:args.values.map(({modeId,value})=>({modeId,value:variableData(value,args.variableType)}))};
    summary=`在变量集合 ${args.collectionId} 创建 ${args.variableType} 变量「${args.name}」`;
    script=createVariableCode;
    expected={type:args.variableType,name:args.name,collectionId:args.collectionId};
  }else if(action==='setVariableValue'){
    input={...args,value:variableData(args.value,args.variableType)};
    summary=`设置变量 ${args.variableId} 的模式 ${args.modeId} 的值`;
    script=setVariableCode;
    expected={type:args.variableType,variableId:args.variableId};
  }else if(action==='bindVariable'){
    input={...args,nodeType,expectedType:bindingTypes[args.bindingField]};
    summary=`将变量 ${args.variableId} 绑定到所选图层的 ${args.bindingField}`;
    script=bindVariableCode;
    expected={nodeId,type:input.expectedType,variableId:args.variableId,bindingField:args.bindingField};
  }else{
    input={...args,nodeType};
    summary=`将所选图层的变量集合 ${args.collectionId} 切换到模式 ${args.modeId}`;
    script=setVariableModeCode;
    expected={nodeId,collectionId:args.collectionId,modeId:args.modeId};
  }
  const resultId=action.endsWith('Style')?'styleId':
    action==='createCollection'||action==='setVariableMode'?'collectionId':'variableId';
  const code=`const input = ${JSON.stringify(input)};\n${verifyValueCode}\n${script}`;
  return {action,summary,code,expectedType:expected.type,expected,resultId};
}

export function verifyFigmaDesignSystemResult(plan,result){
  if(result?.applied!==true||result.action!==plan.action||!fits(result[plan.resultId],id)||
    Object.entries(plan.expected).some(([key,value])=>value!==undefined&&result[key]!==value)){
    throw fail('无法核实 Figma 设计系统写入，请先查看原稿。');
  }
  return result;
}
