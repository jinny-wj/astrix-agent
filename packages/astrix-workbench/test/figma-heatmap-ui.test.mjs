import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const projectId='12',fileKey='HeatmapFixture123',sessionId='heatmap-bridge',pageId='1:1';
const bounds={x:-400,y:80,width:800,height:400};
const first={id:'3:2',name:'页头',operation:'create',actions:['create'],x:-400,y:80,width:120,height:60};
const mixed={id:'3:4',name:'标题 <img>',operation:'edit',actions:['create','edit'],x:-200,y:280,width:240,height:40};
const line={id:'3:6',name:'分隔线',operation:'write',actions:['write'],x:80,y:270,width:0,height:40};
const payload=(overrides={})=>({projectId,fileKey,pageId,pageName:'实验页面',scope:'page',source:'bridge',bounds,
  anchors:[{id:'3:1',name:'画板',...bounds}],nodes:[first,mixed,line],truncated:false,...overrides});
const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');
const tick=()=>new Promise(resolve=>setImmediate(resolve));

function fixture({canvas=false,embedded=false}={}){
  const elements=new Map(),reads=[],commands=[],overlayRequests=[],statusListeners=new Set(),listeners=new Map();
  let cleared=0;
  function createElement(tag){
    const attributes=new Map();
    return {tag,textContent:'',value:'',style:{},dataset:{},children:[],clientWidth:620,clientHeight:316,
      append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
      setAttribute(name,value){attributes.set(name,value);},getAttribute(name){return attributes.get(name);},hasAttribute(name){return attributes.has(name);},
      classList:{toggle(){}},showModal(){this.open=true;},close(){this.open=false;this.onclose?.();}};
  }
  function get(id){
    if(!elements.has(id))elements.set(id,createElement(id));
    return elements.get(id);
  }
  const nativeHost={
    async hide(){},
    setHeatmap(value){return new Promise(resolve=>overlayRequests.push({value:JSON.parse(JSON.stringify(value)),reply:resolve}));},
    async clearHeatmap(){cleared++;},
    onHeatmapStatus(fn){statusListeners.add(fn);return ()=>statusListeners.delete(fn);},
  };
  const desktop=canvas?{m0LocalDesktop:{figmaHost:nativeHost}}:{};
  const window=embedded?{}:{...desktop},location=new URL(`http://localhost:4317/figma-workspace.html?projectId=${projectId}`);
  const parent=embedded?{...desktop,postMessage(message){
    if(message.type==='host-request'&&message.payload.action==='suspend')queueMicrotask(()=>listeners.get('message')({
      origin:location.origin,source:parent,data:{source:'m0-local-figma-parent',type:'host-action',payload:{requestId:message.payload.requestId}},
    }));
  }}:window;
  const scope={window,parent,location,URL,URLSearchParams,AbortController,AbortSignal,...figmaFilePath,
    crypto:{randomUUID},setTimeout:()=>0,clearTimeout(){},
    Option:class {},CustomEvent:class {},addEventListener(type,fn){listeners.set(type,fn);},dispatchEvent(){},
    document:{getElementById:get,createElement,querySelectorAll:()=>[]},
    fetch(url,options){
      const route=new URL(url,location);
      assert.equal(route.searchParams.get('projectId'),projectId);
      if(route.pathname==='/__local/figma/authorship/heatmap'){
        assert.equal(options.method,'POST');
        return new Promise(resolve=>reads.push({body:JSON.parse(options.body),signal:options.signal,
          reply:value=>resolve(Response.json(value))}));
      }
      if(route.pathname.endsWith('/commands')){
        commands.push(JSON.parse(options.body));
        return Response.json({commandId:'locate'});
      }
      if(route.pathname.endsWith('/results/locate'))return Response.json({result:{ok:true,fileKey,sessionId,
        data:{content:{selectedNodeId:commands.at(-1).nodeId}}}});
      if(route.pathname.endsWith('/status'))return Response.json({sessions:[]});
      assert.fail(`Unexpected route ${route.pathname}`);
    },
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
state.ready=true;
globalThis.openFile=key=>setTargetURL('https://www.figma.com/design/'+key);
openFile('${fileKey}');
globalThis.select=(pageId,ids=[])=>{
  state.online=true;
  state.sessionId='${sessionId}';
  state.sessions=[{sessionId:state.sessionId,fileKey:state.fileKey,online:true}];
  state.selection={pageId,pageName:'实验页面',revision:(state.selection?.revision||0)+1,nodes:ids.map(id=>({id,name:id,type:'FRAME'}))};
  renderSelection();
};
globalThis.hide=value=>{document.hidden=value;renderHeatmapControls();};
globalThis.hostSnapshot=(available=true)=>{
  state.native=true;
  state.host={available,projectId:'${projectId}',mode:'remote-figma-web',fileKey:'${fileKey}'};
  renderHeatmapControls();
};
globalThis.loseService=()=>applyDesktopServiceStatus({state:'recovering'});
globalThis.openSkills=()=>switchDesignPane('skills');
globalThis.useReadOnlyNative=()=>{
  state.online=false;state.native=true;
  state.url='https://www.figma.com/design/${fileKey}?node-id=1-1';
  state.host={available:true,projectId:'${projectId}',mode:'remote-figma-web',url:state.url,fileKey:'${fileKey}',nodeId:'1:1'};
  nativeProbe={...nativeLocation(state.url,state.fileKey),context:{source:'native-link',projectId:'${projectId}',fileKey:'${fileKey}',
    url:state.url,targetKind:'page',pageId:'1:1',pageName:'只读页面',targetNodeIds:[],nodes:[],readOnly:true}};
  renderSelection();
};`,scope);
  scope.select(pageId,[first.id]);
  if(canvas)scope.hostSnapshot();
  return {get,reads,commands,overlayRequests,get cleared(){return cleared;},hostSnapshot:scope.hostSnapshot,
    loseService:scope.loseService,openSkills:scope.openSkills,
    canvasStatus:value=>{for(const fn of statusListeners)fn(value);},
    select:scope.select,openFile:scope.openFile,hide:scope.hide,native:scope.useReadOnlyNative,
    open:()=>get('open-figma-heatmap').onclick(),refresh:()=>get('figma-heatmap-refresh').onclick(),
    stage:()=>get('figma-heatmap-viewport').children[0],list:()=>get('figma-heatmap-list').children};
}

test('displays exact Figma geometry with uniform scale and filters by confirmed actions before keyboard location',async()=>{
  const f=fixture(),open=f.open();
  await tick();
  assert.equal(f.reads[0].body.scope,'page');
  assert.equal(f.reads[0].body.target.source,'bridge');
  assert.equal(f.reads[0].body.target.targetKind,'selection');
  assert.deepEqual(f.reads[0].body.target.targetNodeIds,[first.id]);
  f.reads[0].reply(payload({truncated:true}));
  await open;
  assert.equal(f.get('figma-heatmap-result').hidden,false);
  assert.equal(f.get('figma-heatmap-show-on-canvas').hidden,true);
  assert.equal(f.stage().style.width,'600px');
  assert.equal(f.stage().style.height,'300px');
  const [anchor,titleMarker, ,lineMarker]=f.stage().children;
  assert.equal(anchor.style.width,'100%');
  assert.equal(titleMarker.style.left,'25%');
  assert.equal(titleMarker.style.top,'50%');
  assert.equal(titleMarker.dataset.action,'edit');
  assert.equal(lineMarker.dataset.lineX,'true');
  assert.match(f.get('figma-heatmap-bounds').textContent,/X -400 · Y 80 · 800 × 400 px/);
  assert.match(f.get('figma-heatmap-feedback').textContent,/3 个图层.*截取/);

  const filter=f.get('figma-heatmap-filter');
  filter.value='create';filter.onchange();
  assert.deepEqual(f.list().map(row=>row.children[0].children[0].textContent),['页头','标题 <img>']);
  assert.ok(f.list().every(row=>row.dataset.action==='create'));
  filter.value='edit';filter.onchange();
  assert.equal(f.list().length,1);
  assert.equal(f.reads.length,1);
  await f.list()[0].children[0].onclick();
  assert.equal(f.get('figma-heatmap-dialog').open,false);
  assert.deepEqual(f.commands,[{projectId,fileKey,sessionId,type:'select-node',nodeId:mixed.id}]);
});

test('scope and target changes abort late data, and a different target waits for an explicit refresh',async()=>{
  const f=fixture(),page=f.open();
  await tick();
  const scope=f.get('figma-heatmap-scope');
  scope.value='selection';
  const selection=scope.onchange();
  await tick();
  assert.equal(f.reads[0].signal.aborted,true);
  assert.equal(f.reads[1].body.scope,'selection');
  assert.deepEqual(f.reads[1].body.target.targetNodeIds,[first.id]);
  f.reads[0].reply(payload());
  await page;
  assert.equal(f.get('figma-heatmap-result').hidden,true);

  f.select(pageId,[mixed.id]);
  assert.equal(f.reads[1].signal.aborted,true);
  f.reads[1].reply(payload({scope:'selection',nodes:[first]}));
  await selection;
  assert.equal(f.reads.length,2);
  assert.equal(f.list().length,0);
  const latest=f.refresh();
  await tick();
  assert.deepEqual(f.reads[2].body.target.targetNodeIds,[mixed.id]);
  f.reads[2].reply(payload({scope:'selection',nodes:[mixed]}));
  await latest;
  assert.equal(f.list().length,1);
  f.openFile('AnotherHeatmap456');
  assert.equal(f.get('figma-heatmap-result').hidden,true);
  assert.equal(f.list().length,0);
  assert.equal(f.get('figma-heatmap-page').textContent,'');
  assert.equal(f.reads.length,3);
});

test('clear and hide remove overlays without a Figma command or a background reload',async()=>{
  const f=fixture(),opening=f.open();
  await tick();
  f.get('figma-heatmap-clear').onclick();
  assert.equal(f.reads[0].signal.aborted,true);
  f.reads[0].reply(payload());
  await opening;
  assert.equal(f.list().length,0);
  assert.match(f.get('figma-heatmap-feedback').textContent,/已清除热区显示/);

  const fresh=f.refresh();
  await tick();
  f.reads[1].reply(payload());
  await fresh;
  assert.equal(f.list().length,3);
  f.hide(true);
  assert.equal(f.stage(),undefined);
  assert.equal(f.list().length,0);
  f.hide(false);
  assert.equal(f.reads.length,2);
  assert.equal(f.get('figma-heatmap-refresh').disabled,false);
  assert.equal(f.commands.length,0);
});

test('read-only verified Figma pages support heatmap reads, with no spots for unknown or mismatched geometry',async()=>{
  const f=fixture();
  f.native();
  const wrong=f.open();
  await tick();
  assert.equal(f.reads[0].body.target.readOnly,true);
  assert.equal(f.get('figma-heatmap-selection-option').disabled,true);
  f.reads[0].reply(payload({source:'native-link',pageId:'5:0'}));
  await wrong;
  assert.equal(f.get('figma-heatmap-result').hidden,true);
  assert.match(f.get('figma-heatmap-feedback').textContent,/无法核对/);

  const empty=f.refresh();
  await tick();
  f.reads[1].reply(payload({source:'native-link',bounds:null,anchors:[],nodes:[]}));
  await empty;
  assert.equal(f.stage(),undefined);
  assert.equal(f.list().length,0);
  assert.match(f.get('figma-heatmap-feedback').textContent,/暂无带可核实坐标的记录/);
  const filter=f.get('figma-heatmap-filter');
  filter.value='activity';filter.onchange();
  assert.match(f.get('figma-heatmap-feedback').textContent,/当前连接未提供编辑器活动/);
});

test('confirmed manual operations and unknown editor activity have separate labels and native filters',async()=>{
  const f=fixture({canvas:true}),opening=f.open();
  await tick();
  const manual={...mixed,operation:'manual',actions:['edit','manual']};
  const observed={...line,operation:'activity',actions:['activity']};
  f.reads[0].reply(payload({nodes:[first,manual,observed],activityAvailable:true}));
  await opening;
  const filter=f.get('figma-heatmap-filter');
  const rowsByAction=()=>f.list().map(row=>row.dataset.action);
  assert.deepEqual(rowsByAction(),['create','manual','activity']);
  assert.match(f.list()[1].children[0].getAttribute('aria-label'),/AI 编辑、手动操作/);
  const activityLabel=f.list()[2].children[0].getAttribute('aria-label');
  assert.match(activityLabel,/编辑器活动（来源未知）/);
  assert.doesNotMatch(activityLabel,/已确认|手动操作|AI/);

  filter.value='edit';filter.onchange();
  assert.deepEqual(rowsByAction(),['edit']);
  filter.value='activity';filter.onchange();
  assert.deepEqual(rowsByAction(),['activity']);
  assert.match(f.get('figma-heatmap-feedback').textContent,/插件运行期间观察到的本页变化，来源未知/);
  filter.value='manual';filter.onchange();
  assert.deepEqual(rowsByAction(),['manual']);

  const activate=f.get('figma-heatmap-show-on-canvas').onclick();
  assert.equal(f.overlayRequests[0].value.filter,'manual');
  f.overlayRequests[0].reply({active:true,pending:false});
  await activate;
  const canvasFilter=f.get('figma-canvas-heatmap-filter');
  canvasFilter.value='activity';
  const switching=canvasFilter.onchange();
  assert.equal(f.overlayRequests[1].value.filter,'activity');
  f.overlayRequests[1].reply({active:true,pending:false});
  await switching;
  assert.equal(f.get('figma-canvas-heatmap').hidden,false);
  assert.equal(f.reads.length,1);
  assert.equal(f.commands.length,0);
});

test('accepts the combined bounds and count for 180 recorded and observed layers',async()=>{
  const f=fixture(),opening=f.open();
  await tick();
  const nodes=Array.from({length:180},(_,index)=>({...(index<120?first:line),id:`4:${index+1}`,
    ...(index>=120&&{operation:'activity',actions:['activity']})}));
  f.reads[0].reply(payload({nodes,activityAvailable:true}));
  await opening;
  assert.equal(f.list().length,180);
  const filter=f.get('figma-heatmap-filter');
  filter.value='activity';filter.onchange();
  assert.equal(f.list().length,60);
});

test('confirmed Bridge heatmap resumes the canvas, uses scope-bound status and lets the banner filter and clear',async()=>{
  const f=fixture({canvas:true,embedded:true}),opening=f.open();
  await tick();
  const show=f.get('figma-heatmap-show-on-canvas');
  assert.equal(show.disabled,true);
  f.reads[0].reply(payload());
  await opening;
  const filter=f.get('figma-heatmap-filter');
  filter.value='create';filter.onchange();
  assert.equal(show.disabled,false);
  const applying=show.onclick();
  assert.equal(f.get('figma-heatmap-dialog').open,false);
  const bar=f.get('figma-canvas-heatmap'),status=f.get('figma-canvas-heatmap-status');
  assert.equal(bar.hidden,false);
  assert.equal(status.dataset.state,'pending');
  const [request]=f.overlayRequests;
  assert.deepEqual(request.value,{target:f.reads[0].body.target,scope:'page',filter:'create'});
  const event={projectId,fileKey,pageId,sessionId,scope:'page',filter:'create',active:true,pending:false};
  f.canvasStatus({...event,fileKey:'OtherFile456'});
  assert.equal(status.dataset.state,'pending');
  f.canvasStatus(event);
  request.reply({active:false,pending:true});
  await applying;
  assert.equal(status.dataset.state,'active');
  assert.match(status.textContent,/实验页面 · 当前页面/);

  f.select(pageId,[mixed.id]);
  assert.equal(bar.hidden,false);
  const liveFilter=f.get('figma-canvas-heatmap-filter');
  liveFilter.value='edit';
  const editing=liveFilter.onchange();
  const latest=f.overlayRequests[1];
  assert.equal(latest.value.filter,'edit');
  assert.deepEqual(latest.value.target.targetNodeIds,[mixed.id]);
  assert.notEqual(latest.value.target.selectionRevision,request.value.target.selectionRevision);
  f.canvasStatus(event);
  assert.equal(status.dataset.state,'pending');
  latest.reply({active:true,pending:false});
  await editing;
  assert.equal(status.dataset.state,'active');
  await f.get('figma-canvas-heatmap-clear').onclick();
  assert.equal(bar.hidden,true);
  assert.equal(f.cleared,1);
  assert.equal(f.commands.length,0);
  assert.equal(f.reads.length,1);
});

test('selection overlays clear on selection changes and ignore late replies, then clear a page overlay when the service is lost',async()=>{
  const f=fixture({canvas:true}),opening=f.open();
  await tick();
  const scope=f.get('figma-heatmap-scope');
  scope.value='selection';
  const reading=scope.onchange();
  await tick();
  f.reads[0].reply(payload());
  f.reads[1].reply(payload({scope:'selection',nodes:[first]}));
  await Promise.all([opening,reading]);
  const show=f.get('figma-heatmap-show-on-canvas'),late=show.onclick();
  assert.equal(f.overlayRequests[0].value.scope,'selection');
  f.select(pageId,[mixed.id]);
  assert.equal(f.get('figma-canvas-heatmap').hidden,true);
  assert.equal(f.cleared,1);
  f.overlayRequests[0].reply({active:true,pending:false});
  await late;
  assert.equal(f.get('figma-canvas-heatmap').hidden,true);

  const next=f.open();
  await tick();
  f.reads[2].reply(payload());
  await next;
  const displaying=show.onclick();
  f.overlayRequests[1].reply({active:true,pending:false});
  await displaying;
  assert.equal(f.get('figma-canvas-heatmap').hidden,false);
  f.loseService();
  assert.equal(f.get('figma-canvas-heatmap').hidden,true);
  assert.equal(f.cleared,2);
});

test('an unavailable native canvas keeps the map and locator available without requesting an overlay',async()=>{
  const f=fixture({canvas:true}),opening=f.open();
  await tick();
  f.reads[0].reply(payload());
  await opening;
  f.hostSnapshot(false);
  assert.equal(f.get('figma-heatmap-result').hidden,false);
  assert.equal(f.list().length,3);
  const show=f.get('figma-heatmap-show-on-canvas');
  assert.equal(show.disabled,true);
  await show.onclick();
  assert.equal(f.overlayRequests.length,0);
  assert.equal(f.get('figma-heatmap-dialog').open,true);
});

test('switching to Skills or another Figma page clears the current canvas overlay',async()=>{
  for(const leave of [f=>f.openSkills(),f=>f.select('1:2',[mixed.id])]){
    const f=fixture({canvas:true}),opening=f.open();
    await tick();
    f.reads[0].reply(payload());
    await opening;
    const applying=f.get('figma-heatmap-show-on-canvas').onclick();
    f.overlayRequests[0].reply({active:true,pending:false});
    await applying;
    assert.equal(f.get('figma-canvas-heatmap').hidden,false);
    await leave(f);
    assert.equal(f.get('figma-canvas-heatmap').hidden,true);
    assert.equal(f.cleared,1);
    assert.equal(f.reads.length,1);
  }
});
