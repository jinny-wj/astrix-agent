import {targetInput,verifiedTarget} from './figma-native-scene.mjs';

const nodeId=/^\d+:\d+$/;
const fail=message=>Object.assign(new Error(message),{status:409});
const actions={
  duplicate:'在同一父级中复制此图层',
  bringToFront:'调到同一父级图层堆叠的最前面',
  sendToBack:'调到同一父级图层堆叠的最后面',
  setPrototypeNavigation:'接入点击跳转原型',
};
const problems={
  target:'目标图层已删除、移动到其他页面或类型发生变化',
  locked:'目标图层或它的父级已锁定',
  parent:'此图层的父级不支持复制或排序',
  destination:'请选择同一 Figma 页面中另一个顶层画框作为原型跳转目标',
  reactions:'当前图层不支持原型交互',
  clickConflict:'目标图层已有不同的点击交互，请先在 Figma 中检查该交互',
};

export const manageLayerTool={type:'function',function:{
  name:'figma_manage_layer',
  description:'Duplicate the captured layer, change its stacking position within its existing parent, or connect a source in a top-level frame to a different top-level frame on the same page with an immediate click. The selected source nodeId must match exactly. An optional name applies only when duplicating. Provide destinationId only to add a prototype link. Existing conflicting click interactions are preserved.',
  parameters:{type:'object',additionalProperties:false,required:['nodeId','action'],properties:{
    nodeId:{type:'string'},action:{type:'string',enum:Object.keys(actions)},
    name:{type:'string',minLength:1,maxLength:160},destinationId:{type:'string'},
  }},
}};

async function manageLayer(input){
  const bound=await verifiedTarget(input);
  if(!bound)return {problem:'target'};
  const {target:node,page}=bound;
  const parent=node.parent;
  for(let ancestor=node;ancestor&&ancestor!==page;ancestor=ancestor.parent){
    if(ancestor.locked)return {problem:'locked'};
  }
  const base={id:node.id,type:node.type,name:node.name,parentId:parent?.id,action:input.action};
  if(input.action==='setPrototypeNavigation'){
    if(typeof node.setReactionsAsync!=='function'||!Array.isArray(node.reactions))return {problem:'reactions'};
    const destination=await figma.getNodeByIdAsync(input.destinationId);
    const isScreen=layer=>layer?.type==='FRAME'&&['PAGE','SECTION'].includes(layer.parent?.type);
    let sourceFrame=node;
    while(sourceFrame&&sourceFrame!==page&&!isScreen(sourceFrame))sourceFrame=sourceFrame.parent;
    let destinationPage=destination?.parent;
    while(destinationPage?.type==='SECTION')destinationPage=destinationPage.parent;
    if(!isScreen(sourceFrame)||!isScreen(destination)||destinationPage?.id!==page.id||sourceFrame.id===destination.id){
      return {problem:'destination'};
    }
    const prior=JSON.parse(JSON.stringify(node.reactions)).map(({actions,action,trigger})=>({
      trigger,...(Array.isArray(actions)?{actions}:action?{actions:[action]}:{}),
    }));
    const requested={type:'NODE',destinationId:destination.id,navigation:'NAVIGATE',transition:null};
    const matches=reaction=>{
      const list=reaction.actions??(reaction.action?[reaction.action]:[]);
      return reaction.trigger?.type==='ON_CLICK'&&list.length===1&&list[0].type==='NODE'&&
        list[0].destinationId===destination.id&&list[0].navigation==='NAVIGATE'&&!list[0].transition;
    };
    const clicks=prior.filter(reaction=>reaction.trigger?.type==='ON_CLICK');
    const alreadyApplied=clicks.length===1&&matches(clicks[0]);
    if(clicks.length&&!alreadyApplied)return {problem:'clickConflict'};
    if(!alreadyApplied)await node.setReactionsAsync([...prior,{trigger:{type:'ON_CLICK'},actions:[requested]}]);
    const refreshed=await figma.getNodeByIdAsync(node.id);
    const applied=refreshed?.reactions?.length===prior.length+(alreadyApplied?0:1)&&refreshed.reactions.some(matches);
    return {...base,applied,alreadyApplied,destinationId:destination.id};
  }
  if(!Array.isArray(parent?.children)||['INSTANCE','BOOLEAN_OPERATION'].includes(parent.type))return {problem:'parent'};
  if(input.action==='duplicate'){
    const clone=$fig.get(node.id).clone(input.name?{name:input.name}:undefined);
    await $fig.done();
    const cloneId=clone.node?.id||clone.id;
    const created=cloneId&&await figma.getNodeByIdAsync(cloneId);
    const refreshed=await figma.getNodeByIdAsync(node.id);
    return {...base,newNodeId:created?.id,newName:created?.name,
      applied:created?.id!==node.id&&created?.type===node.type&&created.parent?.id===parent.id&&
        refreshed?.parent?.id===parent.id&&(!input.name||created.name===input.name)};
  }
  // The array is ordered back to front, except for a reversed auto-layout stack.
  const useEnd=(input.action==='bringToFront')!==Boolean(parent.itemReverseZIndex);
  const atEdge=container=>(useEnd?container?.children?.at(-1):container?.children?.[0])?.id===node.id;
  const alreadyApplied=atEdge(parent);
  if(!alreadyApplied){
    $fig.get(node.id).moveTo($fig.get(parent.id),useEnd?undefined:0);
    await $fig.done();
  }
  const refreshed=await figma.getNodeByIdAsync(node.id);
  return {...base,applied:refreshed?.parent?.id===parent.id&&atEdge(refreshed.parent),alreadyApplied};
}

export function prepareFigmaLayerManagement(args,node){
  const target=targetInput(node);
  if(target.type==='PAGE'||!nodeId.test(target.id)||!args||typeof args!=='object'||Array.isArray(args)||args.nodeId!==target.id)
    throw fail('只能调整消息发出时选中的普通 Figma 图层');
  const {action,name,destinationId}=args;
  if(typeof action!=='string'||!Object.hasOwn(actions,action)||
    Object.keys(args).some(key=>!['nodeId','action','name','destinationId'].includes(key)))throw fail('无效的图层结构操作');
  if(name!==undefined&&(action!=='duplicate'||typeof name!=='string'||!name.trim()||name.length>160))throw fail('只有复制图层可指定有效的新名称');
  if(action==='setPrototypeNavigation'){
    if(typeof destinationId!=='string'||!nodeId.test(destinationId)||destinationId===target.id)throw fail(problems.destination);
  }else if(destinationId!==undefined)throw fail('只有原型跳转需要目标画框 ID');
  const input={...target,action,name,destinationId};
  const summary=[actions[action]+(name?'，副本名称 '+name:'')+(destinationId?'到同页画框 '+destinationId:'')];
  return {
    summary,
    code:verifiedTarget.toString()+'\n'+manageLayer.toString()+'\nreturn await manageLayer('+JSON.stringify(input)+');',
    verify(receipt){
      if(Object.hasOwn(problems,receipt?.problem))throw fail(problems[receipt.problem]);
      if(receipt?.id!==target.id||receipt.type!==target.type||receipt.action!==action||receipt.applied!==true||
        (action==='duplicate'&&(!nodeId.test(receipt.newNodeId||'')||receipt.newNodeId===target.id||typeof receipt.newName!=='string'||
          (name&&name!==receipt.newName)))||
        (action==='setPrototypeNavigation'&&receipt.destinationId!==destinationId))throw fail('Figma 未确认图层结构操作，请核对稿件');
      return {nodeId:target.id,type:target.type,action,name:receipt.name||node.name,
        ...(action==='duplicate'&&{newNodeId:receipt.newNodeId,newName:receipt.newName}),
        ...(destinationId&&{destinationId}),...(receipt.alreadyApplied===true&&{alreadyApplied:true})};
    },
  };
}
