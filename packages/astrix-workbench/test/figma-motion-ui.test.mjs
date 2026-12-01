import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const fileKey='TestFile123',nodeId='3:2';
const preset={id:'intro', name:'柔和出现', source:'builtin', tracks:[{
  field:'OPACITY', keyframes:[{time:0,value:0,easing:'LINEAR'},{time:.4,value:1,easing:'EASE_OUT'}],
}]};
const preview={contentType:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC'};
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');

class FixtureImageDecoder{
  tracks={ready:Promise.resolve(),selectedTrack:{animated:false}};
  async decode(){return {image:{displayWidth:1,displayHeight:1,close(){}}};}
  close(){}
}

function fixture({ImageDecoder=FixtureImageDecoder,createCanvas=()=>{throw Error('Unexpected preview resizing');}}={}){
  const elements=new Map(),requests=[],animations=[];
  const window={};
  const scope={window,parent:window,location:new URL('http://localhost:4317/figma-workspace.html?projectId=12'),URL,URLSearchParams,
    ...figmaFilePath,AbortController,AbortSignal,ImageDecoder,btoa,Option:class{constructor(text,value){this.text=text;this.value=value;}},addEventListener(){},dispatchEvent(){},CustomEvent:class{},
    document:{createElement(tag){assert.equal(tag,'canvas');return createCanvas();},getElementById(id){
      if(!elements.has(id))elements.set(id,{
        value:'',dataset:{},attributes:new Map(),replaceChildren(...children){this.children=children;},
        setAttribute(name,value){this.attributes.set(name,value);},getAttribute(name){return this.attributes.get(name);},
        removeAttribute(name){this.attributes.delete(name);},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();},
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

test('searches presets and restores the selected local preview after closing and reopening',async()=>{
  const {elements,requests,animations}=fixture();
  const get=id=>elements.get('figma-motion-'+id);
  const open=()=>elements.get('open-figma-motion').onclick();
  const builtin={...preset,id:'slide',name:'Slide in'};
  const first=open();
  await tick();
  requests[0].reply(inspection);
  requests[1].reply({presets:[preset,builtin]});
  await first;
  get('search').value='ＳＬＩＤＥ';
  get('search').oninput();
  assert.deepEqual(get('preset').children.map(option=>option.value),['slide']);
  assert.equal(get('preset').value,'slide');
  get('search').value='没有这项';
  get('search').oninput();
  assert.match(get('preset-info').textContent,/没有匹配/);
  assert.equal(get('apply').disabled,true);

  get('name').value='收藏的淡入';
  get('name').oninput();
  const file=new Blob([Buffer.from(preview.base64,'base64')],{type:preview.contentType});
  get('preview-file').files=[file];
  const save=get('save').onclick();
  await tick();
  assert.deepEqual(requests[2].body,{action:'save',fileKey,nodeId,name:'收藏的淡入',revision:'read1',preview});
  const saved={...preset,id:'saved-1',name:'收藏的淡入',source:'saved',preview};
  requests[2].reply({preset:saved});
  await save;
  assert.equal(get('preset').value,saved.id);
  assert.equal(get('preview-image').hidden,false);
  assert.equal(get('preview-image').getAttribute('src'),`data:${preview.contentType};base64,${preview.base64}`);

  get('dialog').close();
  const reopen=open();
  await tick();
  requests[3].reply(inspection);
  requests[4].reply({presets:[preset,builtin,saved]});
  await reopen;
  assert.equal(get('preview-image').hidden,true);
  assert.equal(get('preview-image').getAttribute('src'),undefined);
  get('search').value='收藏';
  get('search').oninput();
  assert.equal(get('preset').value,saved.id);
  assert.equal(get('preview-image').hidden,false);
  get('play').onclick();
  assert.equal(animations[0].config.duration,400);
});

test('normalizes a regular screenshot before sending the small thumbnail and closes local image resources',async()=>{
  const closed=[],draws=[];
  class LargeImageDecoder extends FixtureImageDecoder{
    async decode(){return {image:{displayWidth:3000,displayHeight:2000,close(){closed.push('frame');}}};}
    close(){closed.push('decoder');}
  }
  const small=new Blob([Buffer.from(preview.base64,'base64')],{type:preview.contentType});
  const large=new Blob([Buffer.alloc(2*1024*1024)],{type:preview.contentType});
  const {elements,requests}=fixture({ImageDecoder:LargeImageDecoder,createCanvas:()=>({
    getContext(){return {drawImage(_image,_x,_y,width,height){draws.push([width,height]);}};},
    toBlob(callback,type){assert.equal(type,'image/webp');callback(draws.length===1?large:small);},
  })});
  const open=elements.get('open-figma-motion').onclick();
  await tick();
  requests[0].reply(inspection);
  requests[1].reply({presets:[preset]});
  await open;
  elements.get('figma-motion-name').value='正常截图';
  elements.get('figma-motion-name').oninput();
  elements.get('figma-motion-preview-file').files=[large];
  const saving=elements.get('figma-motion-save').onclick();
  for(let i=0;i<20&&requests.length<3;i++)await tick();
  assert.deepEqual(draws,[[1024,683],[768,512]]);
  assert.deepEqual(closed,['frame','decoder']);
  assert.deepEqual(requests[2]?.body.preview,preview);
  requests[2].reply({preset:{...preset,id:'thumbnail',source:'saved',preview}});
  await saving;
});

test('does not upload an animated preview or a screenshot when local thumbnail processing is unavailable',async()=>{
  class AnimatedImageDecoder extends FixtureImageDecoder{
    tracks={ready:Promise.resolve(),selectedTrack:{animated:true}};
  }
  const cases=[
    [{ImageDecoder:AnimatedImageDecoder},new Blob([Buffer.alloc(32)],{type:'image/webp'}),/静态预览图/],
    [{createCanvas:()=>({getContext(){return null;}})},new Blob([Buffer.alloc(256*1024)],{type:'image/png'}),/无法在本机缩小/],
    [{ImageDecoder:null},new Blob([Buffer.alloc(12)],{type:'image/png'}),/无法在本机读取/],
  ];
  for(const [options,file,expected] of cases){
    const {elements,requests}=fixture(options);
    const open=elements.get('open-figma-motion').onclick();
    await tick();
    requests[0].reply(inspection);
    requests[1].reply({presets:[preset]});
    await open;
    elements.get('figma-motion-name').value='无法处理的预览图';
    elements.get('figma-motion-name').oninput();
    elements.get('figma-motion-preview-file').files=[file];
    await elements.get('figma-motion-save').onclick();
    assert.equal(requests.length,2);
    assert.match(elements.get('figma-motion-feedback').textContent,expected);
  }
});

test('a different writable node in the same file invalidates an open motion panel',async()=>{
  const {elements,requests,select}=fixture();
  const open=elements.get('open-figma-motion').onclick();
  await tick();
  select('3:3');
  assert.equal(requests[0].signal.aborted,true);
  requests[0].reply(inspection);
  requests[1].reply({presets:[preset]});
  await open;
  assert.equal(elements.get('open-figma-motion').disabled,false);
  assert.equal(elements.get('figma-motion-apply').disabled,true);
  await elements.get('figma-motion-apply').onclick();
  assert.equal(requests.length,2);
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
