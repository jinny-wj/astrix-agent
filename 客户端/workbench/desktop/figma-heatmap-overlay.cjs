'use strict';

const STALE_MS=2000;
const MAX_MARKERS=180;
const MAX_COORDINATE=1e9;
const MAX_VIEW_SIZE=32768;
const MIN_MARKER_SIZE=3;
const ACTION_COLORS=Object.freeze({
  create:Object.freeze({stroke:'#1b67c6',fill:'#4d9dff52'}),
  edit:Object.freeze({stroke:'#b45315',fill:'#f49a5252'}),
  write:Object.freeze({stroke:'#6857ab',fill:'#9c86e152'}),
  manual:Object.freeze({stroke:'#21765f',fill:'#43a88d66'}),
  activity:Object.freeze({stroke:'#64748b',fill:'#a7b3c333',dash:[4,3]}),
});
const documentURL='data:text/html;charset=utf-8,'+encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '+
  'content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
  '<title>Astrix Heatmap</title><style>html,body,canvas{display:block;margin:0;width:100%;height:100%;'+
  'overflow:hidden;background:transparent;pointer-events:none}</style><canvas aria-hidden="true"></canvas>',
);

const finiteBetween=(value,min,max)=>Number.isFinite(value)&&value>=min&&value<=max;
const position=(value,max=MAX_COORDINATE)=>value&&finiteBetween(value.x,-max,max)&&finiteBetween(value.y,-max,max);
const rect=(value,max=MAX_COORDINATE)=>position(value,max)&&finiteBetween(value.width,0,max)&&finiteBetween(value.height,0,max);
const positiveRect=(value,max)=>rect(value,max)&&value.width>0&&value.height>0;
const sameBounds=(left,right)=>Boolean(left&&right&&
  left.x===right.x&&left.y===right.y&&left.width===right.width&&left.height===right.height);

function intersection(a,b){
  const x=Math.max(a.x,b.x),y=Math.max(a.y,b.y);
  const width=Math.min(a.x+a.width,b.x+b.width)-x;
  const height=Math.min(a.y+a.height,b.y+b.height)-y;
  return width>0&&height>0?{x,y,width,height}:null;
}

function projectFigmaHeatmap(input){
  const {viewBounds,viewZoomFactor=1,viewport,nodes,filter='all'}=input??{};
  if(!positiveRect(viewBounds,MAX_VIEW_SIZE)||!finiteBetween(viewZoomFactor,0.25,5)||
    !/^\d{1,32}:\d{1,32}$/.test(typeof viewport?.pageId==='string'?viewport.pageId:'')||
    !finiteBetween(viewport.zoom,0.001,64)||!positiveRect(viewport.bounds)||
    !position(viewport.windowSpace,MAX_VIEW_SIZE)||!position(viewport.canvasSpace)||
    !Array.isArray(nodes)||nodes.length>MAX_MARKERS||
    (filter!=='all'&&!Object.hasOwn(ACTION_COLORS,filter)))return null;

  const {zoom,windowSpace,canvasSpace}=viewport;
  // Use the existing plugin UI's two coordinate spaces as one common point.
  // Figma zoom maps design units to guest CSS pixels, then Chromium zoom maps to DIP.
  function transform(value){
    const scale=zoom*viewZoomFactor;
    return {x:viewBounds.x+(windowSpace.x+(value.x-canvasSpace.x)*zoom)*viewZoomFactor,
      y:viewBounds.y+(windowSpace.y+(value.y-canvasSpace.y)*zoom)*viewZoomFactor,
      width:value.width*scale,height:value.height*scale};
  }
  const clip=intersection(transform(viewport.bounds),viewBounds);
  if(!clip)return {pageId:viewport.pageId,bounds:null,clip:null,markers:[]};
  const x=Math.floor(clip.x),y=Math.floor(clip.y);
  const bounds={x,y,width:Math.ceil(clip.x+clip.width)-x,height:Math.ceil(clip.y+clip.height)-y};
  const relative=value=>({x:value.x-x,y:value.y-y,width:value.width,height:value.height});
  const markers=[];
  for(const node of nodes){
    if(!rect(node)||!Object.hasOwn(ACTION_COLORS,node.operation)||
      (filter!=='all'&&!(Array.isArray(node.actions)?node.actions.includes(filter):node.operation===filter)))continue;
    const marker=transform(node);
    // Visible lines and points retain their exact axis center at small zooms.
    if(marker.width<1){marker.x-=(MIN_MARKER_SIZE-marker.width)/2;marker.width=MIN_MARKER_SIZE;}
    if(marker.height<1){marker.y-=(MIN_MARKER_SIZE-marker.height)/2;marker.height=MIN_MARKER_SIZE;}
    const shown=intersection(marker,clip);
    if(!shown)continue;
    const color=ACTION_COLORS[filter==='all'?node.operation:filter];
    markers.push({...relative(shown),color,
      edges:{left:shown.x===marker.x,top:shown.y===marker.y,
        right:marker.x+marker.width<=clip.x+clip.width,bottom:marker.y+marker.height<=clip.y+clip.height}});
  }
  markers.sort((a,b)=>b.width*b.height-a.width*a.height);
  return {pageId:viewport.pageId,bounds,clip:relative(clip),markers};
}

// Runs only in the application-owned data page. All received values are projected
// numbers and colors from the fixed Astrix palette.
function paintOverlay({width,height,clip,markers}){
  const canvas=document.querySelector('canvas');
  const scale=Math.min(window.devicePixelRatio||1,8192/Math.max(width,height),Math.sqrt((16*1024*1024)/(width*height)));
  const pixelWidth=Math.max(1,Math.floor(width*scale)),pixelHeight=Math.max(1,Math.floor(height*scale));
  if(canvas.width!==pixelWidth)canvas.width=pixelWidth;
  if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
  const context=canvas.getContext('2d');
  context.resetTransform();
  context.clearRect(0,0,pixelWidth,pixelHeight);
  context.scale(pixelWidth/width,pixelHeight/height);
  context.save();
  context.beginPath();
  context.rect(clip.x,clip.y,clip.width,clip.height);
  context.clip();
  context.lineWidth=1.5;
  for(const {x,y,width:w,height:h,color,edges} of markers){
    context.fillStyle=color.fill;
    context.fillRect(x,y,w,h);
    context.strokeStyle=color.stroke;
    context.setLineDash(color.dash||[]);
    context.beginPath();
    if(edges.left){context.moveTo(x,y);context.lineTo(x,y+h);}
    if(edges.top){context.moveTo(x,y);context.lineTo(x+w,y);}
    if(edges.right){context.moveTo(x+w,y);context.lineTo(x+w,y+h);}
    if(edges.bottom){context.moveTo(x,y+h);context.lineTo(x+w,y+h);}
    context.stroke();
  }
  context.restore();
  return true;
}

async function nativeResult(operation){
  let timer;
  try{
    const deadline=new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Heatmap renderer timed out')),STALE_MS);
      timer.unref?.();
    });
    return await Promise.race([operation,deadline]);
  }finally{clearTimeout(timer);}
}

function createFigmaHeatmapOverlay({electron,window:parent,onStatus=()=>{}}){
  let child=null,pending=null,painted=null,nativeBounds=null;
  let generation=0,drawing=false,disposed=false,expiryTimer;
  let state={visible:false,reason:'hidden',count:0};
  const samples=new WeakMap();
  const status=()=>({...state});
  const usable=()=>!parent.isDestroyed()&&parent.isVisible()&&!parent.isMinimized();
  function publish(reason,count=0){
    if(state.reason===reason&&state.count===count)return;
    state={visible:reason==='visible',reason,count};
    onStatus(status());
  }
  function hideWindow(){
    if(child&&!child.isDestroyed()&&child.isVisible())child.hide();
  }
  function hide(reason='hidden'){
    generation++;
    pending=null;
    painted=null;
    clearTimeout(expiryTimer);
    hideWindow();
    publish(reason);
    return status();
  }
  function discard(window){
    if(child!==window)return;
    child=null;
    painted=null;
    nativeBounds=null;
    if(!window.isDestroyed())window.destroy();
  }
  async function readyWindow(){
    if(child&&!child.isDestroyed())return child;
    const window=new electron.BrowserWindow({parent,show:false,frame:false,transparent:true,backgroundColor:'#00000000',
      focusable:false,hasShadow:false,resizable:false,movable:false,fullscreenable:false,skipTaskbar:true,width:1,height:1,
      webPreferences:{partition:'astrix-figma-heatmap',sandbox:true,contextIsolation:true,nodeIntegration:false,
        javascript:false,webviewTag:false,webSecurity:true,devTools:false,backgroundThrottling:false},
    });
    child=window;
    const contents=window.webContents;
    try{
      window.setIgnoreMouseEvents(true);
      contents.setWindowOpenHandler(()=>({action:'deny'}));
      for(const event of ['will-navigate','will-frame-navigate','will-redirect','will-attach-webview'])
        contents.on(event,event=>event.preventDefault());
      window.on('closed',()=>{
        if(child!==window)return;
        discard(window);
        hide('failed');
      });
      contents.on('render-process-gone',()=>{
        if(child!==window)return;
        discard(window);
        hide('failed');
      });
      await nativeResult(window.loadURL(documentURL));
      return window;
    }catch(error){
      discard(window);
      throw error;
    }
  }
  function align(window,bounds){
    const content=parent.getContentBounds();
    const screenBounds={...bounds,x:content.x+bounds.x,y:content.y+bounds.y};
    if(!sameBounds(nativeBounds,screenBounds)){
      window.setBounds(screenBounds);
      nativeBounds=screenBounds;
    }
  }
  const current=task=>!disposed&&task.generation===generation&&usable()&&Date.now()<task.expiresAt;
  async function paintPending(){
    if(drawing)return;
    drawing=true;
    try{
      while(pending){
        const task=pending;
        pending=null;
        if(!current(task))continue;
        let window;
        try{
          window=await readyWindow();
          if(!current(task)||window!==child||window.isDestroyed())continue;
          const {bounds,clip,markers,pageId}=task.projection;
          if(painted&&(!sameBounds(painted.bounds,bounds)||painted.pageId!==pageId))hideWindow();
          align(window,bounds);
          const data={width:bounds.width,height:bounds.height,clip,markers};
          const rendered=await nativeResult(window.webContents.executeJavaScriptInIsolatedWorld(1126,[{
            code:'('+paintOverlay.toString()+')('+JSON.stringify(data)+')',
          }],false));
          if(rendered!==true)throw Error('Heatmap frame was not drawn');
          if(!current(task)||window!==child||window.isDestroyed())continue;
          align(window,bounds);
          painted=task.projection;
          if(!window.isVisible())window.showInactive();
          publish('visible',markers.length);
        }catch{
          discard(window);
          if(current(task))hide('failed');
        }
      }
    }finally{drawing=false;}
  }
  function render(input){
    if(disposed)return status();
    if(!usable())return hide('parent-hidden');
    const projection=projectFigmaHeatmap(input);
    if(!projection)return hide('invalid');
    const viewport=input.viewport,now=Date.now();
    const sampledAt=viewport.sampledAt??samples.get(viewport)??now;
    if(!Number.isFinite(sampledAt)||sampledAt>now+1000)return hide('invalid');
    const expiresAt=Math.min(sampledAt,now)+STALE_MS;
    if(expiresAt<=now)return hide('stale');
    samples.set(viewport,sampledAt);
    if(!projection.markers.length)return hide('outside');
    const serial=++generation;
    pending={generation:serial,projection,expiresAt};
    clearTimeout(expiryTimer);
    expiryTimer=setTimeout(()=>{if(generation===serial)hide('stale');},expiresAt-now);
    expiryTimer.unref?.();
    if(painted&&(!sameBounds(painted.bounds,projection.bounds)||painted.pageId!==projection.pageId))hideWindow();
    if(!child||!child.isVisible())publish('loading');
    void paintPending();
    return status();
  }
  function move(){
    if(disposed||!painted||!child||child.isDestroyed()||!usable())return;
    align(child,painted.bounds);
  }
  const resize=()=>hide();
  const parentHidden=()=>hide('parent-hidden');
  const listeners=[['move',move],['resize',resize],['hide',parentHidden],['minimize',parentHidden],['closed',dispose]];
  for(const [event,listener] of listeners)parent.on(event,listener);
  function dispose(){
    if(disposed)return;
    disposed=true;
    for(const [event,listener] of listeners)parent.removeListener(event,listener);
    hide('disposed');
    if(child)discard(child);
  }
  return {render,hide:()=>disposed?status():hide(),dispose,status};
}

module.exports={createFigmaHeatmapOverlay,projectFigmaHeatmap};
