import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import \{parseFigmaFilePath\} from .*;\n/m,'');
const fileKey='PrototypeFixture123';
const sessionId='fixture-session';
const sourceNode={id:'1:2',name:'开始按钮',type:'RECTANGLE',supports:{prototype:true}};
const frames=[{id:'1:3',name:'详情页',type:'FRAME'},{id:'1:4',name:'完成页',type:'FRAME'}];

function fixture(extraSupports={}){
  const elements=new Map(),requests=[];
  const selected={...sourceNode,supports:{...sourceNode.supports,...extraSupports}};
  let content,selection={pageId:'0:1',revision:5,nodes:[selected]};
  const window={},location=new URL('http://localhost:4317/figma-workspace.html?projectId=12');
  const scope={
    window,parent:window,location,URL,URLSearchParams,structuredClone,
    Option:class {constructor(text,value){this.text=text;this.value=value;}},
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{
          dataset:{},classList:{toggle(){}},showModal(){this.open=true;},
          replaceChildren(...items){this.items=items;this.value=items[0]?.value||'';},
        });
        return elements.get(id);
      },
      createElement:tag=>({tag,textContent:''}),
      querySelectorAll:()=>[],
    },
    fetch(url,options){
      const route=new URL(url,location).pathname.split('/').at(-1);
      if(route==='session')return Response.json({configured:false,authenticated:false});
      if(route==='commands'){
        requests.push(JSON.parse(options.body));
        return Response.json({commandId:'fixture-command'});
      }
      if(route==='fixture-command')return Response.json({result:{ok:true,fileKey,sessionId,data:{content}}});
      if(route==='status')return Response.json({sessions:[{fileKey,sessionId,online:true}]});
      if(route==='selection')return Response.json({online:true,selection});
      assert.fail('Unexpected route '+route);
    },
    setTimeout:()=>0,clearTimeout(){},addEventListener(){},dispatchEvent(){},CustomEvent:class {},
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
    state.ready=true;
    state.fileKey='PrototypeFixture123';
    state.sessionId='fixture-session';
    state.sessions=[{fileKey:state.fileKey,sessionId:state.sessionId,online:true}];
    state.online=true;
    globalThis.updateSelection=selection=>{state.selection=selection;renderSelection();};
    globalThis.serviceStatus=applyDesktopServiceStatus;
    globalThis.readToolContext=context;
  `,scope);
  scope.updateSelection(selection);
  return {
    elements,requests,
    receipt(value){content={source:selected,pageId:'0:1',...value};},
    select(nodes){selection={...selection,revision:selection.revision+1,nodes};scope.updateSelection(selection);},
    serviceStatus:scope.serviceStatus,
    readToolContext:scope.readToolContext,
  };
}

test('reads one selected prototype source and uses explicit compare-and-swap for add and replacement',async()=>{
  const f=fixture();
  await f.elements.get('edit-selection').onclick();
  assert.equal(f.elements.get('prototype-actions').hidden,false);
  assert.equal(f.elements.get('prototype-action-choice').hidden,true);
  f.receipt({click:{kind:'none'},frames});
  await f.elements.get('prototype-refresh').onclick();
  assert.deepEqual(f.requests[0],{
    projectId:'12',fileKey,sessionId,selectionRevision:5,type:'get-prototype-links',nodeId:'1:2',pageId:'0:1',
  });
  const select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  assert.deepEqual(select.items.slice(1).map(option=>option.value),['1:3','1:4']);
  assert.equal(save.disabled,true);
  select.value='1:3';select.onchange();
  assert.equal(save.disabled,false);

  f.receipt({destination:frames[0],changed:true,trigger:'ON_CLICK',navigation:'NAVIGATE'});
  await save.onclick();
  assert.deepEqual(f.requests[1],{
    ...f.requests[0],type:'set-prototype-link',destinationId:'1:3',expectedClickDestinationId:null,
  });
  assert.match(f.elements.get('prototype-feedback').textContent,/Figma 已确认/);
  assert.match(f.elements.get('prototype-current').textContent,/详情页/);
  assert.equal(save.textContent,'替换点击跳转');

  select.value='1:4';select.onchange();
  f.receipt({destination:frames[1],changed:true,trigger:'ON_CLICK',navigation:'NAVIGATE'});
  await save.onclick();
  assert.equal(f.requests[2].expectedClickDestinationId,'1:3');
  assert.equal(f.requests[2].destinationId,'1:4');
});

test('an updated Bridge exposes overlay and back with the whole previous action as the replacement condition',async()=>{
  const f=fixture({prototypeActions:true});
  await f.elements.get('edit-selection').onclick();
  f.receipt({click:{kind:'simple',action:'NAVIGATE',destinationId:'1:3'},frames});
  await f.elements.get('prototype-refresh').onclick();
  assert.equal(f.elements.get('prototype-action-choice').hidden,false);
  const action=f.elements.get('prototype-action'),select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  action.value='OVERLAY';select.value='1:3';action.onchange();
  assert.equal(save.disabled,false);
  f.receipt({destination:frames[0],changed:true,trigger:'ON_CLICK',navigation:'OVERLAY',action:'OVERLAY'});
  await save.onclick();
  assert.deepEqual(f.requests[1],{
    ...f.requests[0],type:'set-prototype-link',action:'OVERLAY',destinationId:'1:3',
    expectedClickAction:{action:'NAVIGATE',destinationId:'1:3'},
  });
  assert.match(f.elements.get('prototype-current').textContent,/打开浮层/);

  action.value='BACK';action.onchange();
  assert.equal(select.hidden,true);
  assert.equal(save.disabled,false);
  f.receipt({destination:null,changed:true,trigger:'ON_CLICK',navigation:null,action:'BACK'});
  await save.onclick();
  assert.deepEqual(f.requests[2],{
    ...f.requests[0],type:'set-prototype-link',action:'BACK',expectedClickAction:{action:'OVERLAY',destinationId:'1:3'},
  });
  assert.match(f.elements.get('prototype-feedback').textContent,/确认写入返回上一屏/);
});

test('annotation panel reads existing notes and only shows append success for the exact saved label',async()=>{
  const f=fixture({annotations:true});
  await f.elements.get('edit-selection').onclick();
  assert.equal(f.elements.get('annotation-actions').hidden,false);
  const prior={labelMarkdown:'<b>现有 Markdown</b>'};
  f.receipt({annotations:[prior],total:1});
  await f.elements.get('annotation-refresh').onclick();
  assert.equal(f.requests[0].type,'get-annotations');
  assert.equal(f.elements.get('annotation-list').items[0].textContent,prior.labelMarkdown);
  const textbox=f.elements.get('annotation-label'),append=f.elements.get('annotation-append'),label='输入错误时显示提示';
  textbox.value=' '+label+' ';textbox.oninput();
  assert.equal(append.disabled,false);

  f.receipt({annotations:[prior],total:1,annotation:{label:'不匹配'},changed:true});
  await append.onclick();
  assert.match(f.elements.get('annotation-feedback').textContent,/尚未确认/);
  assert.notEqual(textbox.value,'');

  const annotation={label};
  f.receipt({annotations:[prior,annotation],total:2,annotation,changed:true});
  await append.onclick();
  assert.deepEqual(f.requests[2],{...f.requests[0],type:'append-annotation',label});
  assert.match(f.elements.get('annotation-feedback').textContent,/已确认添加标注/);
  assert.equal(textbox.value,'');
  assert.equal(f.elements.get('annotation-list').items[1].textContent,label);
});

test('backend outage clears old Figma scope and disables edits until a fresh Bridge read',async()=>{
  const f=fixture({annotations:true});
  await f.elements.get('edit-selection').onclick();
  f.serviceStatus({state:'recovering'});
  assert.equal(f.readToolContext().targetNodeIds.length,0);
  assert.equal(f.elements.get('edit-selection').disabled,true);
  assert.equal(f.elements.get('refresh-selection').disabled,true);
  assert.equal(f.elements.get('annotation-actions').hidden,true);
  assert.match(f.elements.get('bridge-status').textContent,/恢复本地连接/);
  f.serviceStatus({state:'failed'});
  assert.match(f.elements.get('bridge-status').textContent,/本地服务不可用/);
  f.serviceStatus({state:'ready'});
  assert.equal(f.readToolContext().targetNodeIds.length,0);
  for(let step=0;step<4;step++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(Array.from(f.readToolContext().targetNodeIds),['1:2']);
});

test('blocks complex click replacement and invalidates the editor when the source selection changes',async()=>{
  const f=fixture();
  await f.elements.get('edit-selection').onclick();
  f.receipt({click:{kind:'complex'},frames});
  await f.elements.get('prototype-refresh').onclick();
  const select=f.elements.get('prototype-destination'),save=f.elements.get('prototype-apply');
  select.value='1:3';select.onchange();
  assert.equal(save.disabled,true);
  await save.onclick();
  assert.equal(f.requests.length,1);
  assert.match(f.elements.get('prototype-current').textContent,/已有复杂点击交互/);

  f.select([{...sourceNode,id:'1:9'}]);
  assert.equal(f.elements.get('prototype-actions').hidden,true);
  await f.elements.get('prototype-refresh').onclick();
  assert.equal(f.requests.length,1);
});
