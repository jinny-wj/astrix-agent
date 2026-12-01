import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {runInNewContext} from 'node:vm';
import overlayModule from '../../../客户端/workbench/desktop/figma-heatmap-overlay.cjs';

const {createFigmaHeatmapOverlay,projectFigmaHeatmap}=overlayModule;
const rect=(x,y,width,height)=>({x,y,width,height});
const node=(x,y,width,height,operation='create',actions=[operation])=>({...rect(x,y,width,height),operation,actions});
const sample=()=>({
  viewBounds:rect(80,40,800,600),viewZoomFactor:1.25,
  viewport:{pageId:'0:1',zoom:2,bounds:rect(20,10,360,260),windowSpace:{x:200,y:100},canvasSpace:{x:80,y:40}},
  nodes:[node(40,30,40,20)],filter:'all',
});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const gate=()=>{let resolve;const promise=new Promise(accept=>{resolve=accept;});return {promise,resolve};};

function fixture({beforeLoad,beforePaint}={}){
  const windows=[],updates=[];
  const parent=new EventEmitter();
  let position=rect(50,100,1200,840),parentVisible=true,minimized=false;
  Object.assign(parent,{isDestroyed:()=>false,isVisible:()=>parentVisible,isMinimized:()=>minimized,getContentBounds:()=>position});
  class BrowserWindow extends EventEmitter{
    constructor(options){
      super();
      this.options=options;this.bounds=[];this.shows=0;this.hides=0;this.paint=[];this.visible=false;this.closed=false;
      const contents=new EventEmitter();
      contents.setWindowOpenHandler=callback=>contents.openWindow=callback;
      contents.executeJavaScriptInIsolatedWorld=async(worldId,[script],userGesture)=>{
        const draws=[],canvas={width:0,height:0,getContext:()=>context};
        const methods=['resetTransform','clearRect','scale','save','beginPath','rect','clip','fillRect','setLineDash','moveTo','lineTo','stroke','restore'];
        const context=Object.fromEntries(methods.map(name=>[name,(...args)=>draws.push({name,args})]));
        this.paint.push({script:script.code,worldId,userGesture,draws,canvas});
        await beforePaint?.();
        return runInNewContext(script.code,{document:{querySelector:()=>canvas},window:{devicePixelRatio:2}});
      };
      this.webContents=contents;
      windows.push(this);
    }
    setIgnoreMouseEvents(value){this.ignoreMouse=value;}
    isVisible(){return this.visible;}
    isDestroyed(){return this.closed;}
    async loadURL(value){this.url=value;await beforeLoad?.();}
    setBounds(value){this.bounds.push({...value});}
    showInactive(){this.visible=true;this.shows++;}
    hide(){this.visible=false;this.hides++;}
    destroy(){this.visible=false;this.closed=true;this.emit('closed');}
  }
  const overlay=createFigmaHeatmapOverlay({electron:{BrowserWindow},window:parent,onStatus:value=>updates.push(value)});
  return {overlay,parent,windows,updates,setPosition:value=>{position=value;},
    setParentVisible:value=>{parentVisible=value;},setMinimized:value=>{minimized=value;}};
}

test('uses the paired window/canvas anchor, both zoom factors, and clips against viewport and guest',()=>{
  const input=sample();
  input.nodes.push(node(0,15,50,20,'edit'),node(0,-500,20,20),node(80,50,0,10,'write'));
  const {bounds,clip,markers}=projectFigmaHeatmap(input);
  assert.deepEqual(bounds,rect(180,90,700,550));
  assert.deepEqual(clip,rect(0,0,700,550));
  assert.deepEqual(markers.map(({color,edges,...box})=>box),[rect(50,50,100,50),rect(0,12.5,75,50),rect(148.5,100,3,25)]);
  assert.equal(markers[1].edges.left,false,'the viewport edge is not painted as a layer border');
  assert.equal(markers[1].edges.right,true);
  assert.equal(markers[2].color.stroke,'#6857ab');
});

test('styles manual receipts and editor observations distinctly in the native overlay',()=>{
  const input=sample();
  input.nodes=[node(40,30,12,8,'manual',['manual','create']),node(55,35,12,8,'activity')];
  assert.deepEqual(projectFigmaHeatmap({...input,filter:'manual'}).markers.map(item=>item.color.stroke),['#21765f']);
  assert.deepEqual(projectFigmaHeatmap({...input,filter:'activity'}).markers.map(item=>item.color.dash),[[4,3]]);
  assert.deepEqual(projectFigmaHeatmap({...input,filter:'create'}).markers.map(item=>item.color.stroke),['#1b67c6']);
});

test('filters confirmed actions, keeps subpixel clipping, and rejects invalid geometry',()=>{
  const input=sample();
  input.viewport.windowSpace.x+=0.2;
  input.nodes=[node(40,30,40,20,'write',['create','write']),node(40,30,40,20,'edit'),node(40,30,-1,20,'create'),node(Infinity,0,10,10)];
  input.filter='create';
  const projected=projectFigmaHeatmap(input);
  assert.deepEqual(projected.bounds,rect(180,90,700,550));
  assert.equal(projected.clip.x,0.25);
  assert.equal(projected.markers.length,1);
  assert.equal(projected.markers[0].color.stroke,'#1b67c6');
  assert.equal(projectFigmaHeatmap({...input,viewZoomFactor:Infinity}),null);
  assert.equal(projectFigmaHeatmap({...input,nodes:new Array(181)}),null);
  assert.equal(projectFigmaHeatmap(null),null);
  assert.deepEqual(projectFigmaHeatmap({...input,nodes:[node(-4000,-4000,5,5)]}).markers,[]);
});

test('draws only into hidden, transparent, nonfocusable and click-through app content before showing',async t=>{
  const f=fixture();t.after(f.overlay.dispose);
  const input=sample();input.nodes[0].name='<script>guest-data</script>';input.nodes[0].id='untrusted-id';
  assert.deepEqual(f.overlay.render(input),{visible:false,reason:'loading',count:0});
  await settle();
  assert.equal(f.windows.length,1);
  const child=f.windows[0];
  assert.equal(child.options.parent,f.parent);
  assert.equal(child.options.show,false);
  assert.equal(child.options.transparent,true);
  assert.equal(child.options.focusable,false);
  assert.equal(child.ignoreMouse,true);
  assert.equal(child.options.webPreferences.preload,undefined);
  assert.equal(child.options.webPreferences.javascript,false);
  assert.equal(child.options.webPreferences.nodeIntegration,false);
  assert.match(decodeURIComponent(child.url),/^data:text\/html.*default-src 'none'.*script-src 'none'/);
  assert.deepEqual(child.webContents.openWindow(),{action:'deny'});
  assert.deepEqual(child.bounds,[rect(230,190,700,550)]);
  assert.equal(child.shows,1);
  assert.equal(child.paint[0].userGesture,false);
  assert.doesNotMatch(child.paint[0].script,/untrusted-id|guest-data|https?:\/\//);
  assert.equal(child.paint[0].canvas.width,1400);
  assert.deepEqual(child.paint[0].draws.find(({name})=>name==='rect').args,[0,0,700,550]);
  assert.deepEqual(child.paint[0].draws.find(({name})=>name==='fillRect').args,[50,50,100,50]);
  assert.deepEqual(f.overlay.status(),{visible:true,reason:'visible',count:1});
});

test('keeps movement aligned, hides on resize and clears visuals when the parent hides or closes',async()=>{
  const f=fixture();
  f.overlay.render(sample());await settle();
  const child=f.windows[0];
  f.setPosition(rect(70,95,1200,840));f.parent.emit('move');
  assert.deepEqual(child.bounds.at(-1),rect(250,185,700,550));
  f.parent.emit('resize');assert.equal(child.visible,false);
  f.overlay.render(sample());await settle();
  assert.equal(child.visible,true);
  f.setParentVisible(false);f.parent.emit('hide');
  assert.equal(child.visible,false);
  assert.equal(f.overlay.render(sample()).reason,'parent-hidden');
  f.setParentVisible(true);f.setMinimized(true);f.parent.emit('minimize');
  assert.equal(f.overlay.render(sample()).visible,false);
  f.parent.emit('closed');
  assert.equal(child.closed,true);
  assert.equal(f.overlay.render(sample()).reason,'disposed');
  assert.equal(f.parent.listenerCount('move'),0);
});

test('does not flash a cancelled paint or resurrect older deferred data',async t=>{
  const block=gate(),started=gate();
  let count=0;
  const f=fixture({beforePaint:()=>{if(++count===1){started.resolve();return block.promise;}}});t.after(f.overlay.dispose);
  f.overlay.render(sample());await started.promise;
  f.overlay.hide();block.resolve();await settle();
  assert.equal(f.windows[0].shows,0);
  assert.equal(f.overlay.status().reason,'hidden');
  const next=sample();next.nodes=[node(43,31,4,4,'edit')];
  f.overlay.render(next);await settle();
  assert.equal(f.windows.length,1);
  assert.equal(f.windows[0].shows,1);
  assert.equal(f.overlay.status().visible,true);
  f.overlay.render({...next,nodes:[node(5000,5000,4,4)]});
  assert.equal(f.overlay.status().reason,'outside');
  assert.equal(f.windows[0].visible,false);
});

test('ignores invalid or expired samples and expires a visible overlay without advancing its sample',async t=>{
  const now=Date.now();
  t.mock.timers.enable({apis:['setTimeout','Date'],now});
  const f=fixture();t.after(f.overlay.dispose);
  const input=sample();input.viewport.sampledAt=now-2100;
  assert.equal(f.overlay.render(input).reason,'stale');
  assert.equal(f.overlay.render(null).reason,'invalid');
  assert.equal(f.windows.length,0);
  const fresh=sample();f.overlay.render(fresh);await settle();
  assert.equal(f.overlay.status().visible,true);
  t.mock.timers.tick(1990);f.overlay.render(fresh);
  t.mock.timers.tick(12);
  assert.deepEqual(f.overlay.status(),{visible:false,reason:'stale',count:0});
  assert.equal(f.windows[0].visible,false);
  assert.equal(f.overlay.render(fresh).reason,'stale');
});
