import {normalizeFigmaNodeId,normalizeFigmaPageId} from '../frontend-tools/figma-file-path.mjs';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fail=message=>Object.assign(new Error(message),{status:409});
const pageId=id=>Boolean(id)&&normalizeFigmaPageId(id)===id;
const sceneId=id=>Boolean(id)&&normalizeFigmaNodeId(id)===id;
const number=(minimum,maximum)=>({type:'number',minimum,maximum});
const choice=(...values)=>({type:'string',enum:values});
const text={type:'string',minLength:1,maxLength:160};
const color={type:'string',pattern:'^#[a-fA-F0-9]{6}$'};
const depthType={type:'integer',minimum:0,maximum:4};
const limitType={type:'integer',minimum:1,maximum:40};
const shapeProperties={
  x:['X 坐标',number(-1000000,1000000)],
  y:['Y 坐标',number(-1000000,1000000)],
  rotation:['旋转角度',number(-180,180)],
  strokeColor:['描边色',color],
  strokeWeight:['描边宽度',number(0,10000)],
  strokeAlign:['描边位置',choice('INSIDE','CENTER','OUTSIDE')],
};
const textProperties={
  fontFamily:['字体',text],
  fontStyle:['字重或字体样式',text],
  fontSize:['字号',number(0.01,10000)],
  lineHeight:['行高（像素）',number(0.01,10000)],
  letterSpacing:['字距（像素）',number(-1000,1000)],
  textAlignHorizontal:['水平对齐',choice('LEFT','CENTER','RIGHT','JUSTIFIED')],
  textAlignVertical:['垂直对齐',choice('TOP','CENTER','BOTTOM')],
  textAutoResize:['文字尺寸调整',choice('NONE','WIDTH_AND_HEIGHT','HEIGHT','TRUNCATE')],
  textDecoration:['文字装饰',choice('NONE','UNDERLINE','STRIKETHROUGH')],
};
const layoutProperties={
  layoutMode:['自动布局方向',choice('NONE','HORIZONTAL','VERTICAL')],
  layoutWrap:['自动换行',choice('NO_WRAP','WRAP')],
  itemSpacing:['项目间距',number(-10000,10000)],
  paddingTop:['上内边距',number(0,10000)],
  paddingRight:['右内边距',number(0,10000)],
  paddingBottom:['下内边距',number(0,10000)],
  paddingLeft:['左内边距',number(0,10000)],
  primaryAxisAlignItems:['主轴对齐',choice('MIN','MAX','CENTER','SPACE_BETWEEN','SPACE_EVENLY','SPACE_AROUND')],
  counterAxisAlignItems:['交叉轴对齐',choice('MIN','MAX','CENTER','BASELINE')],
};
const sizingProperties={
  layoutSizingHorizontal:['水平尺寸规则',choice('FIXED','HUG','FILL')],
  layoutSizingVertical:['垂直尺寸规则',choice('FIXED','HUG','FILL')],
};
const editProperties={...shapeProperties,...textProperties,...layoutProperties,...sizingProperties};
const basicProperties={
  text:['文字内容',{type:'string',minLength:0,maxLength:16000}],
  name:['图层名称',{type:'string',minLength:1,maxLength:200}],
  visible:['可见性',{type:'boolean'}],
  opacity:['透明度',number(0,1)],
  fill:['填充色',color],
  cornerRadius:['圆角',number(0,10000)],
  width:['宽度',number(0.01,100000)],
  height:['高度',number(0.01,100000)],
};
const batchProperties={...basicProperties,...editProperties};
export const figmaSubtreeContainers=new Set(['FRAME','GROUP','SECTION','COMPONENT','COMPONENT_SET']);

function tool(name,description,properties,required=[]){
  return {type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}};
}

export const readLayersTool=tool('figma_read_layers',
  'Inspect the verified Figma page or selected layer and its descendants. To verify a layer created on that page in this turn, pass its nodeId from the acknowledged layout. Use depth 0 for the target only. Returns native node IDs, names, geometry, text and layout metadata. To edit named descendants of a selected container, read the original selection first and use figma_edit_subtree.',
  {nodeId:{type:'string'},depth:depthType,limit:limitType});
export const editLayerTool=tool('figma_edit_layer',
  'Edit only the captured Figma layer, with the exact selected nodeId. Supports local x/y, rotation in degrees, single unbound solid stroke, text typography, and auto-layout. Pass fontFamily and fontStyle together when changing font. Omit unrequested properties. For resizing, text contents and fill colors use figma_update_nodes.',
  {nodeId:{type:'string'},...Object.fromEntries(Object.entries(editProperties).map(([key,[,schema]])=>[key,schema]))},
  ['nodeId']);
export const editSubtreeTool=tool('figma_edit_subtree',
  'Edit up to eight named layers inside the captured Figma container in one batch. First read the selected container with figma_read_layers. Use only IDs from that read, and send only properties the user asked to change. One width or height keeps the current aspect ratio. Do not edit layers outside the captured container. Ask if results do not identify each target uniquely.',
  {updates:{type:'array',minItems:1,maxItems:8,items:{
    type:'object',required:['nodeId'],additionalProperties:false,
    properties:{nodeId:{type:'string'},...Object.fromEntries(Object.entries(batchProperties).map(([key,[,schema]])=>[key,schema]))},
  }}},['updates']);

function checkValue(value,schema){
  if(schema.type==='boolean')return typeof value==='boolean';
  if(schema.type==='number'||schema.type==='integer'){
    return Number.isFinite(value)&&value>=schema.minimum&&value<=schema.maximum&&
      (schema.type!=='integer'||Number.isInteger(value));
  }
  if(typeof value!=='string')return false;
  if(schema.enum)return schema.enum.includes(value);
  if(schema.pattern)return new RegExp(schema.pattern).test(value);
  return value.trim().length>=schema.minLength&&value.length<=schema.maxLength;
}

export function targetInput(node){
  if(!node||!(node.type==='PAGE'?pageId:sceneId)(node.id)||typeof node.type!=='string'||node.type==='DOCUMENT')
    throw fail('请重新选择 Figma 页面或图层');
  return {id:node.id,type:node.type,...(pageId(node.pageId)&&{pageId:node.pageId}),
    ...(sceneId(node.parentId)&&{parentId:node.parentId})};
}

// This function is included verbatim in both remote scripts. All agent input is
// serialized as data and cannot choose another file or a different root.
export async function verifiedTarget(input){
  const target=await figma.getNodeByIdAsync(input.id);
  if(!target||target.id!==input.id||target.type!==input.type||input.parentId&&target.parent?.id!==input.parentId)return null;
  let page=target;
  while(page&&page.type!=='PAGE')page=page.parent;
  if(!page||input.pageId&&page.id!==input.pageId)return null;
  if(figma.currentPage?.id!==page.id)await figma.setCurrentPageAsync(page);
  return {target,page};
}

async function readScene(input){
  const bound=await verifiedTarget(input);
  if(!bound)return {problem:'target'};
  const fields=['x','y','width','height','rotation','visible','locked','opacity','layoutMode','layoutWrap','itemSpacing',
    'paddingTop','paddingRight','paddingBottom','paddingLeft','primaryAxisAlignItems','counterAxisAlignItems',
    'layoutSizingHorizontal','layoutSizingVertical','strokeWeight','strokeAlign'];
  const textFields=['fontSize','textAlignHorizontal','textAlignVertical','textAutoResize','textDecoration'];
  const details=(node,depth,parentId)=>{
    const row={id:node.id,name:node.name.slice(0,200),type:node.type,parentId,depth,childCount:node.children?.length??0};
    for(const key of node.type==='TEXT'?[...fields,...textFields]:fields){
      const value=node[key];
      if(Number.isFinite(value)||typeof value==='string'||typeof value==='boolean')row[key]=value;
    }
    if(node.type==='TEXT'){
      row.characters=node.characters.slice(0,240);
      if(node.fontName&&node.fontName!==figma.mixed)row.fontName={family:node.fontName.family,style:node.fontName.style};
    }
    for(const key of ['fills','strokes']){
      const paints=node[key];
      if(Array.isArray(paints))row[key]=paints.slice(0,3).map(paint=>({
        type:paint.type,...(paint.type==='SOLID'&&{color:paint.color}),
      }));
    }
    return row;
  };
  const {target,page}=bound;
  const queue=[{node:target,depth:0,parentId:null}];
  const rows=[];
  let truncated=false;
  for(const {node,depth,parentId} of queue){
    rows.push(details(node,depth,parentId));
    const children=node.children;
    if(!children?.length)continue;
    const count=depth<input.depth?Math.min(children.length,input.limit-queue.length+1):0;
    for(let i=0;i<count;i++)queue.push({node:children[i],depth:depth+1,parentId:node.id});
    if(count<children.length)truncated=true;
  }
  return {pageId:page.id,root:rows[0],layers:rows.slice(1),truncated};
}

export function prepareFigmaLayerRead(args={},node){
  const target=targetInput(node);
  if(!object(args)||Object.keys(args).some(key=>!['nodeId','depth','limit'].includes(key))||
    (args.nodeId!==undefined&&args.nodeId!==target.id))throw fail('只可查看当前页面或选中图层');
  const {depth=2,limit=24}=args;
  if(!checkValue(depth,depthType)||!checkValue(limit,limitType))throw fail('查看深度需为 0 至 4，图层数需为 1 至 40');
  return {
    code:verifiedTarget.toString()+'\n'+readScene.toString()+'\nreturn await readScene('+JSON.stringify({...target,depth,limit})+');',
    verify(receipt){
      const root=receipt?.root;
      const layers=receipt?.layers;
      if(root?.id!==target.id||root?.type!==target.type||root.depth!==0||root.parentId!==null||
        typeof root.name!=='string'||!pageId(receipt?.pageId)||
        (target.pageId&&receipt.pageId!==target.pageId)||(target.type==='PAGE'&&receipt.pageId!==target.id)||
        !Array.isArray(layers)||layers.length>limit||typeof receipt.truncated!=='boolean'){
        throw fail('Figma 未返回当前图层的有效读取结果');
      }
      const depths=new Map([[target.id,0]]);
      for(const layer of layers){
        const parentDepth=depths.get(layer?.parentId);
        if(!sceneId(layer?.id)||depths.has(layer.id)||parentDepth===undefined||
          layer.depth!==parentDepth+1||layer.depth>depth||typeof layer.name!=='string'||typeof layer.type!=='string'){
          throw fail('Figma 返回了超出当前范围的图层数据');
        }
        depths.set(layer.id,layer.depth);
      }
      return receipt;
    },
  };
}

const problems={
  target:'目标图层已删除、移动到其他页面或类型发生变化',
  locked:'目标图层或它的父级已锁定',
  unsupported:'当前图层不支持所请求的属性',
  layoutPosition:'当前图层的位置由父级自动布局控制',
  layoutMode:'先为目标开启可用的自动布局方向',
  layoutBaseline:'基线对齐仅支持水平自动布局',
  stroke:'目标含多重、渐变或已绑定的描边，无法单独改色并保留原设置',
  fill:'目标含多重、渐变或已绑定的填充，无法单独改色并保留原设置',
  font:'Figma 无法加载目标使用的字体',
  mixedFont:'文字包含混合字体。请确认需要保留的字体样式后再编辑内容',
  resize:'图层无法按给定尺寸调整，或尺寸超出支持范围',
  moved:'图层已移出所选容器、被重命名或类型已变化',
};

async function prepareSceneProperties(node,page,input){
  for(let ancestor=node;ancestor&&ancestor!==page;ancestor=ancestor.parent){
    if(ancestor.locked)return {problem:'locked'};
  }
  const changes=input.changes;
  if(('x' in changes||'y' in changes)&&node.parent?.layoutMode&&node.parent.layoutMode!=='NONE'&&
    node.layoutPositioning!=='ABSOLUTE')return {problem:'layoutPosition'};
  const layoutMode=changes.layoutMode??node.layoutMode;
  if(input.hasLayoutFields&&!['HORIZONTAL','VERTICAL'].includes(layoutMode))return {problem:'layoutMode'};
  if(changes.counterAxisAlignItems==='BASELINE'&&layoutMode!=='HORIZONTAL')return {problem:'layoutBaseline'};
  const properties={};
  // Set layoutMode before the related properties when enabling auto-layout.
  if('layoutMode' in changes)properties.layoutMode=layoutMode;
  for(const [key,value] of Object.entries(changes)){
    if(key==='fontFamily'||key==='fontStyle'){
      properties.fontName={family:changes.fontFamily,style:changes.fontStyle};
    }else if(key==='strokeColor'||key==='fill'){
      const stroke=key==='strokeColor';
      const field=stroke?'strokes':'fills';
      const paints=node[field];
      if(!Array.isArray(paints)||paints.length>1||node[stroke?'strokeStyleId':'fillStyleId']||
        node.boundVariables?.[field]?.length||paints.some(paint=>paint.type!=='SOLID'||paint.boundVariables?.color)){
        return {problem:stroke?'stroke':'fill'};
      }
      const [r,g,b]=value.slice(1).match(/../g).map(channel=>parseInt(channel,16)/255);
      properties[field]=[{...paints[0],type:'SOLID',color:{r,g,b}}];
    }else{
      properties[key==='text'?'characters':key]=key==='lineHeight'||key==='letterSpacing'?{unit:'PIXELS',value}:value;
    }
  }
  if('width' in properties||'height' in properties){
    if(typeof node.resize!=='function'||!(node.width>0&&node.height>0))return {problem:'resize'};
    const ratio=node.width/node.height;
    properties.width??=properties.height*ratio;
    properties.height??=properties.width/ratio;
    if([properties.width,properties.height].some(size=>!Number.isFinite(size)||size<0.01||size>100000))return {problem:'resize'};
  }
  if(Object.keys(properties).some(key=>!(key in node)))return {problem:'unsupported'};
  if(input.hasTextFields){
    if(node.hasMissingFont)return {problem:'font'};
    if('characters' in properties&&node.fontName===figma.mixed)return {problem:'mixedFont'};
    const fonts=node.characters.length?[...node.getRangeAllFontNames(0,node.characters.length)]:[node.fontName];
    if(properties.fontName)fonts.push(properties.fontName);
    const unique=new Map(fonts.filter(font=>font&&font!==figma.mixed).map(font=>[JSON.stringify([font.family,font.style]),font]));
    try{
      for(const font of unique.values())await figma.loadFontAsync(font);
    }catch{
      return {problem:'font'};
    }
  }
  return {properties};
}

function sceneValueMatches(actual,expected){
  if(typeof expected==='number')return typeof actual==='number'&&Math.abs(actual-expected)<Math.max(0.0001,Math.abs(expected)*0.000001);
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((value,i)=>sceneValueMatches(actual[i],value));
  if(expected&&typeof expected==='object')return actual&&Object.entries(expected).every(([key,value])=>
    sceneValueMatches(actual[key]??({opacity:1,visible:true,blendMode:'NORMAL'})[key],value));
  return actual===expected;
}

async function readAppliedSceneProperties(node,properties,differences){
  const current=await figma.getNodeByIdAsync(node.id);
  if(!current||current.type!==node.type)return {id:node.id,problem:'target'};
  const applied=Object.keys(properties).filter(key=>sceneValueMatches(current[key],properties[key]));
  return {id:current.id,type:current.type,name:current.name,applied,changed:applied.filter(key=>differences.includes(key)),
    ...(('width' in properties||'height' in properties)&&{width:current.width,height:current.height})};
}

async function editScene(input){
  const bound=await verifiedTarget(input);
  if(!bound)return {problem:'target'};
  const {target:node,page}=bound;
  const prepared=await prepareSceneProperties(node,page,input);
  if(prepared.problem)return prepared;
  const differences=Object.keys(prepared.properties).filter(key=>!sceneValueMatches(node[key],prepared.properties[key]));
  $fig.get(node.id).set(prepared.properties);
  await $fig.done();
  return readAppliedSceneProperties(node,prepared.properties,differences);
}

async function editSubtree(input){
  const bound=await verifiedTarget(input);
  if(!bound)return {problem:'target'};
  const {target:root,page}=bound;
  const stillInScope=node=>{
    for(let parent=node?.parent;parent&&parent!==page;parent=parent.parent){
      if(parent.id===root.id)return true;
    }
    return false;
  };
  const pending=[];
  for(const update of input.updates){
    const node=await figma.getNodeByIdAsync(update.id);
    if(!node||node.type!==update.type||node.name.slice(0,200)!==update.name||!stillInScope(node)){
      return {problem:'moved',nodeId:update.id};
    }
    const prepared=await prepareSceneProperties(node,page,update);
    if(prepared.problem)return {...prepared,nodeId:update.id};
    pending.push({node,update,properties:prepared.properties});
  }
  // Font loading can yield between targets. Recheck every live parent and
  // lock before the first operation is queued.
  for(const {node,update} of pending){
    if(node.removed||node.name.slice(0,200)!==update.name||!stillInScope(node))return {problem:'moved',nodeId:node.id};
    for(let parent=node;parent&&parent!==page;parent=parent.parent){
      if(parent.locked)return {problem:'locked',nodeId:node.id};
    }
  }
  for(const item of pending){
    const {node,properties}=item;
    item.differences=Object.keys(properties).filter(key=>!sceneValueMatches(node[key],properties[key]));
    $fig.get(node.id).set(properties);
  }
  await $fig.done();
  const results=[];
  for(const {node,properties,differences} of pending){
    results.push(stillInScope(node)?await readAppliedSceneProperties(node,properties,differences):{problem:'moved',id:node.id});
  }
  return {rootId:root.id,results};
}

function validateSceneEdit(args,target,definitions){
  if(target.type==='PAGE'||!object(args)||args.nodeId!==target.id)throw fail('只能编辑消息发出时选中的 Figma 图层');
  const changes={};
  for(const [key,value] of Object.entries(args)){
    if(key==='nodeId')continue;
    if(!Object.hasOwn(definitions,key)||!checkValue(value,definitions[key][1]))throw fail('无效的图层编辑属性：'+key);
    changes[key]=value;
  }
  const keys=Object.keys(changes);
  if(!keys.length)throw fail('需要至少一个图层编辑属性');
  const hasTextFields=keys.some(key=>key==='text'||Object.hasOwn(textProperties,key));
  if(hasTextFields&&target.type!=='TEXT')throw fail('请选中具体文字图层后再编辑字体或排版');
  if((changes.fontFamily===undefined)!==(changes.fontStyle===undefined))throw fail('更改字体时请同时指定字体和字体样式');
  const hasLayoutFields=keys.some(key=>key!=='layoutMode'&&Object.hasOwn(layoutProperties,key));
  if(changes.layoutMode==='NONE'&&hasLayoutFields)throw fail('关闭自动布局时不能同时修改自动布局间距或对齐');
  const input={...target,changes,hasTextFields,hasLayoutFields};
  const nativeFields={fontFamily:'fontName',fontStyle:'fontName',strokeColor:'strokes',fill:'fills',text:'characters'};
  const receiptFields=new Map(keys.map(key=>[nativeFields[key]||key,definitions[key][0]]));
  if(receiptFields.has('fontName'))receiptFields.set('fontName','字体与样式');
  if(receiptFields.has('width')||receiptFields.has('height')){
    if(!receiptFields.has('width'))receiptFields.set('width','按原比例调整的宽度');
    if(!receiptFields.has('height'))receiptFields.set('height','按原比例调整的高度');
  }
  const confirmedFields=receipt=>{
    if(receipt?.id!==target.id||receipt.type!==target.type||receipt.problem||!Array.isArray(receipt.applied))return new Set();
    const confirmed=new Set(receipt.applied);
    if(confirmed.size!==receipt.applied.length||[...confirmed].some(key=>!receiptFields.has(key)))return new Set();
    return confirmed;
  };
  return {
    input,
    summary:keys.map(key=>definitions[key][0]+'改为 '+String(changes[key]).slice(0,120)),
    didChange(receipt){
      const confirmed=confirmedFields(receipt);
      return Array.isArray(receipt?.changed)&&receipt.changed.some(key=>confirmed.has(key));
    },
    describeProgress(receipt){
      const confirmed=confirmedFields(receipt);
      const confirmedProperties=[],unconfirmedProperties=[];
      for(const [key,label] of receiptFields)(confirmed.has(key)?confirmedProperties:unconfirmedProperties).push(label);
      return {confirmedProperties,unconfirmedProperties};
    },
    verify(receipt){
      if(Object.hasOwn(problems,receipt?.problem))throw fail(problems[receipt.problem]);
      if(confirmedFields(receipt).size!==receiptFields.size){
        throw fail('Figma 未确认全部编辑已写回，请核对原稿');
      }
      return {nodeId:target.id,type:target.type,name:String(receipt.name||'').slice(0,200),changes,
        ...(receiptFields.has('width')&&{width:receipt.width,height:receipt.height})};
    },
  };
}

const sceneProgram=[verifiedTarget,prepareSceneProperties,sceneValueMatches,readAppliedSceneProperties].join('\n');

export function prepareFigmaLayerEdit(args,node){
  const plan=validateSceneEdit(args,targetInput(node),editProperties);
  return {...plan,code:sceneProgram+'\n'+editScene.toString()+'\nreturn await editScene('+JSON.stringify(plan.input)+');'};
}

export function prepareFigmaSubtreeEdit(args,root,children){
  const target=targetInput(root);
  if(!pageId(target.id)||!figmaSubtreeContainers.has(target.type)||!object(args)||Object.keys(args).some(key=>key!=='updates')||
    !Array.isArray(args.updates)||args.updates.length<1||args.updates.length>8)throw fail('请选择一个容器，最多批量修改 8 个子图层');
  const ids=new Set();
  const plans=args.updates.map(update=>{
    const node=children.get(update?.nodeId);
    if(!node||ids.has(node.id))throw fail('请先读取所选容器的图层树，并为每个子图层提供唯一的已核对 ID');
    ids.add(node.id);
    return {node,plan:validateSceneEdit(update,{id:node.id,type:node.type,name:node.name},batchProperties)};
  });
  const input={...target,updates:plans.map(({plan})=>plan.input)};
  return {
    targets:plans.map(({node,plan})=>({name:node.name,changes:plan.summary})),
    code:sceneProgram+'\n'+editSubtree.toString()+'\nreturn await editSubtree('+JSON.stringify(input)+');',
    changedNodeIds(receipt){
      const rows=new Map(receipt.results.map(row=>[row.id,row]));
      return plans.filter(({node,plan})=>plan.didChange(rows.get(node.id))).map(({node})=>node.id);
    },
    verify(receipt){
      if(Object.hasOwn(problems,receipt?.problem)){
        const node=children.get(receipt.nodeId);
        throw fail((node?.name?node.name+' · ':'')+problems[receipt.problem]);
      }
      const invalidReceipt=()=>fail('Figma 未确认这批图层修改，请核对原稿');
      if(receipt?.rootId!==target.id||!Array.isArray(receipt.results)||receipt.results.length>plans.length){
        throw invalidReceipt();
      }
      const byId=new Map();
      for(const row of receipt.results){
        if(!ids.has(row?.id)||byId.has(row.id))throw invalidReceipt();
        byId.set(row.id,row);
      }
      const updates=[],unconfirmed=[];
      for(const {node,plan} of plans){
        const row=byId.get(node.id);
        const progress=plan.describeProgress(row);
        if(progress.unconfirmedProperties.length){
          unconfirmed.push({nodeId:node.id,name:node.name,...progress});
        }else{
          updates.push(plan.verify(row));
        }
      }
      if(unconfirmed.length){
        return {rootNodeId:target.id,updates,unconfirmed,
          status:updates.length||unconfirmed.some(row=>row.confirmedProperties.length)?'partial':'unconfirmed'};
      }
      return {rootNodeId:target.id,updates};
    },
  };
}
