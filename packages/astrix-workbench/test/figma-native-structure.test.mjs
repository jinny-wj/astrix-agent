import assert from 'node:assert/strict';
import test from 'node:test';
import {manageLayerTool,prepareFigmaLayerManagement} from '../../../网页端/workbench/server/figma-native-structure.mjs';

function fixture(){
  const page={id:'1:1',name:'Design',type:'PAGE',children:[]};
  const otherPage={id:'2:1',name:'Other page',type:'PAGE',children:[]};
  const first={id:'1:2',name:'Badge',type:'RECTANGLE',parent:page};
  const selected={id:'1:3',name:'Button',type:'RECTANGLE',parent:page,reactions:[],
    async setReactionsAsync(reactions){this.reactions=structuredClone(reactions);}};
  const screen={id:'1:4',name:'Details',type:'FRAME',parent:page};
  const otherScreen={id:'2:2',name:'Private',type:'FRAME',parent:otherPage};
  page.children.push(first,selected,screen);
  otherPage.children.push(otherScreen);
  const nodes=new Map([page,otherPage,...page.children,otherScreen].map(node=>[node.id,node]));
  const figma={
    currentPage:page,
    async getNodeByIdAsync(id){return nodes.get(id);},
    async setCurrentPageAsync(item){this.currentPage=item;},
  };
  const queued=[];
  const fig={
    get(id){
      return {
        id,
        clone(options){
          const clone={};
          queued.push(()=>{
            const source=nodes.get(id);
            const duplicate={...source,id:'1:5',...options};
            const index=source.parent.children.findIndex(node=>node.id===id);
            source.parent.children.splice(index+1,0,duplicate);
            nodes.set(duplicate.id,duplicate);
            clone.id=duplicate.id;
          });
          return clone;
        },
        moveTo(parent,index){
          queued.push(()=>{
            const siblings=nodes.get(parent.id).children;
            siblings.splice(siblings.findIndex(node=>node.id===id),1);
            siblings.splice(index??siblings.length,0,nodes.get(id));
          });
        },
      };
    },
    async done(){for(const dispatch of queued.splice(0))dispatch();},
  };
  const run=plan=>new (Object.getPrototypeOf(async function(){}).constructor)('figma','$fig',plan.code)(figma,fig);
  const prepare=args=>prepareFigmaLayerManagement({nodeId:selected.id,...args},selected);
  const ids=()=>page.children.map(node=>node.id);
  return {selected,screen,otherScreen,page,prepare,run,ids};
}

test('duplicate uses the same parent and returns the new Figma node ID',async()=>{
  const f=fixture();
  assert.equal(manageLayerTool.function.name,'figma_manage_layer');
  const plan=f.prepare({action:'duplicate',name:'Button copy'});
  assert.ok(plan.summary[0].includes('Button copy'));
  const data=plan.verify(await f.run(plan));
  assert.equal(data.newNodeId,'1:5');
  assert.equal(data.newName,'Button copy');
  assert.deepEqual(f.ids(),['1:2','1:3','1:5','1:4']);
  assert.equal(f.selected.name,'Button');
  assert.throws(()=>f.prepare({nodeId:'1:4',action:'duplicate'}),/发出时选中/);
  assert.throws(()=>plan.verify({id:f.selected.id,type:f.selected.type,action:'duplicate',newNodeId:f.selected.id,applied:true}),/未确认/);
});

test('stacking changes only sibling order and handles an already-frontmost layer',async()=>{
  const f=fixture();
  const front=f.prepare({action:'bringToFront'});
  assert.equal(front.verify(await f.run(front)).action,'bringToFront');
  assert.deepEqual(f.ids(),['1:2','1:4','1:3']);
  assert.equal(front.verify(await f.run(front)).alreadyApplied,true);
  const back=f.prepare({action:'sendToBack'});
  assert.equal(back.verify(await f.run(back)).action,'sendToBack');
  assert.deepEqual(f.ids(),['1:3','1:2','1:4']);
  f.page.itemReverseZIndex=true;
  assert.equal(front.verify(await f.run(front)).alreadyApplied,true);
  assert.throws(()=>f.prepare({action:'sendToBack',name:'Unrequested'}),/只有复制/);
  f.selected.locked=true;
  assert.deepEqual(await f.run(back),{problem:'locked'});
});

test('prototype navigation preserves non-click interactions and rejects conflict or cross-page destinations',async()=>{
  const f=fixture();
  const source={id:'1:10',name:'Start',type:'FRAME',parent:f.page};
  f.selected.parent=source;
  const original={trigger:{type:'ON_HOVER'},actions:[{type:'BACK'}]};
  f.selected.reactions=[original];
  const plan=f.prepare({action:'setPrototypeNavigation',destinationId:f.screen.id});
  assert.deepEqual(plan.verify(await f.run(plan)),{
    nodeId:f.selected.id,type:f.selected.type,action:'setPrototypeNavigation',name:f.selected.name,destinationId:f.screen.id,
  });
  assert.deepEqual(f.selected.reactions,[original,{trigger:{type:'ON_CLICK'},actions:[
    {type:'NODE',destinationId:f.screen.id,navigation:'NAVIGATE',transition:null},
  ]}]);
  assert.equal(plan.verify(await f.run(plan)).alreadyApplied,true);
  const crossPage=f.prepare({action:'setPrototypeNavigation',destinationId:f.otherScreen.id});
  assert.deepEqual(await f.run(crossPage),{problem:'destination'});
  const wrongType=f.prepare({action:'setPrototypeNavigation',destinationId:'1:2'});
  assert.deepEqual(await f.run(wrongType),{problem:'destination'});
  f.selected.reactions=[original,{trigger:{type:'ON_CLICK'},actions:[{type:'BACK'}]}];
  assert.throws(()=>plan.verify({problem:'clickConflict'}),/已有不同的点击交互/);
  assert.deepEqual(await f.run(plan),{problem:'clickConflict'});
  assert.throws(()=>f.prepare({action:'setPrototypeNavigation',destinationId:f.selected.id}),/另一个顶层画框/);
});
