import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const fileKey='TestFile123',nodeId='3:2';
const preset={id:'intro', name:'柔和出现', source:'builtin', tracks:[{
  field:'OPACITY', keyframes:[{time:0,value:0,easing:'LINEAR'},{time:.4,value:1,easing:'EASE_OUT'}],
}]};
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');

function fixture(){
  const elements=new Map(),requests=[],animations=[];
  const window={};
  const scope={window,parent:window,location:new URL('http://localhost:4317/figma-workspace.html?projectId=12'),URL,URLSearchParams,
    ...figmaFilePath,AbortController,AbortSignal,Option:class{},addEventListener(){},dispatchEvent(){},CustomEvent:class{},
    document:{getElementById(id){
      if(!elements.has(id))elements.set(id,{
        value:'',dataset:{},replaceChildren(){},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();},
        animate(frames,config){animations.push({frames,config});return {cancel(){}};},
      });
      return elements.get(id);
    },querySelectorAll:()=>[]},
    fetch(url,options){
      assert.equal(url,'/__local/figma/motion?projectId=12');
      return new Promise(resolve=>requests.push({body:options.body&&JSON.parse(options.body),signal:options.signal,reply:value=>resolve(Response.json(value))}));
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
state.ready=true;
state.native=true;
state.fileKey='TestFile123';
globalThis.select=(id,readOnly=false)=>{
  state.url='https://www.figma.com/design/TestFile123/Test?node-id='+id.replace(':','-');
  state.host={available:true,projectId:'12',mode:'remote-figma-web',url:state.url,fileKey:state.fileKey,nodeId:id};
  nativeProbe={...nativeLocation(state.url,state.fileKey),context:{targetKind:'selection',readOnly,nodes:[{id,name:'云稿图层'}]}};
  renderSelection();
};`,scope);
  scope.select(nodeId);
  return {elements,requests,animations,select:scope.select};
}
const inspection={target:{id:nodeId,fileKey,name:'云稿图层'},revision:'read1',tracks:preset.tracks,canApply:true,canSave:true};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('opens, previews, verifies an exact Figma write receipt and saves the updated tracks',async()=>{
  const {elements,requests,animations}=fixture();
  const apply=()=>elements.get('figma-motion-apply').onclick();
  const open=elements.get('open-figma-motion').onclick();
  await tick();
  assert.deepEqual(requests[0].body,{action:'inspect',fileKey,nodeId});
  assert.equal(elements.get('figma-motion-apply').disabled,true);
  requests[0].reply(inspection);
  requests[1].reply({presets:[preset]});
  await open;
  assert.match(elements.get('figma-motion-apply-hint').textContent,/将替换.*透明度/);
  elements.get('figma-motion-play').onclick();
  assert.equal(animations[0].config.duration,400);

  const writing=apply();
  assert.deepEqual(requests[2].body,{action:'apply',fileKey,nodeId,presetId:preset.id,revision:'read1'});
  assert.equal(elements.get('figma-motion-close').disabled,true);
  requests[2].reply({...inspection,revision:'read2',applied:true,mutatedNodeIds:[nodeId]});
  await writing;
  assert.match(elements.get('figma-motion-feedback').textContent,/Figma 已确认写入 云稿图层/);

  elements.get('figma-motion-name').value='  首页入场  ';
  elements.get('figma-motion-name').oninput();
  const saving=elements.get('figma-motion-save').onclick();
  assert.deepEqual(requests[3].body,{action:'save',fileKey,nodeId,name:'首页入场',revision:'read2'});
  requests[3].reply({preset:{...preset,id:'saved-1',name:'首页入场',source:'saved'}});
  await saving;
  assert.equal(elements.get('figma-motion-preset').value,'saved-1');
});

test('rejects late inspection for a changed target and disables the entry when read only',async()=>{
  const {elements,requests,select}=fixture();
  const open=elements.get('open-figma-motion').onclick();
  await tick();
  select('3:3',true);
  assert.equal(requests[0].signal.aborted,true);
  assert.equal(elements.get('open-figma-motion').disabled,true);
  requests[0].reply(inspection);
  requests[1].reply({presets:[preset]});
  await open;
  assert.match(elements.get('figma-motion-feedback').textContent,/选区已变化/);
  assert.equal(elements.get('figma-motion-apply').disabled,true);
  await elements.get('figma-motion-apply').onclick();
  assert.equal(requests.length,2);
});
