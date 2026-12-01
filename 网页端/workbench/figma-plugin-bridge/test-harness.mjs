import fs from 'node:fs/promises';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createMotionRuntime} from './motion-runtime.mjs';
import {createSvgMarkupValidator} from './svg-validation.mjs';
const source=await fs.readFile(new URL('./code.js',import.meta.url),'utf8');
export function createPluginHarness(fileKey="FigmaFile_123",{storage=new Map(),prototype=false,annotations=false,images=false,gif=images,vectors=false,geometry=false,viewport=false,activity=false,motion=false,legacyMotion=false,sourceCode,editorType='figma'}={}){
  const nodes=new Map(),messages=[],loadedFonts=[],imageCreations=[],vectorCreations=[],documentWrites={relaunchData:0,createFrame:0,createText:0,commitUndo:0};let counter=0,undos=0;
  const globalEvents=new EventEmitter(),pageEvents=new Map();
  function createPage(id,name='Figma page'){
    const events=new EventEmitter();
    const page={id,type:'PAGE',name,selection:[],children:[],appendChild(node){if(node.parent?.children)node.parent.children=node.parent.children.filter(value=>value!==node);node.parent=this;this.children.push(node);}};
    if(activity){page.on=(type,listener)=>events.on(type,listener);page.off=(type,listener)=>events.off(type,listener);}
    pageEvents.set(id,{page,events});
    return page;
  }
  const page=createPage('0:1','Page 1');
  function emitNodeChanges(changes,owner=figma.currentPage){pageEvents.get(owner.id)?.events.emit('nodechange',{nodeChanges:changes});}
  function changePage(next){
    if(figma.currentPage===next)return;
    figma.currentPage=next;globalEvents.emit('currentpagechange');
  }
  function remove(){
    const owner=figma.currentPage;
    for(const child of [...this.children])child.remove();
    if(this.parent)this.parent.children=this.parent.children.filter(node=>node!==this);
    figma.currentPage.selection=figma.currentPage.selection.filter(node=>node!==this);
    this.parent=null;
    this.removed=true;
    nodes.delete(this.id);
    if(activity)emitNodeChanges([{type:'DELETE',id:this.id,node:this}],owner);
  }
  function make(type,id){const node={id:id||'new-'+(++counter),type,name:type,x:10,y:20,width:100,height:80,opacity:1,visible:true,locked:false,removed:false,fills:[{type:'SOLID',color:{r:1,g:1,b:1},opacity:1}],strokes:[],effects:[],rotation:0,children:[],layoutMode:'NONE',cornerRadius:0,characters:'Initial',fontName:{family:'Inter',style:'Regular'},fontSize:16,textAlignHorizontal:'LEFT',resize(w,h){this.width=w;this.height=h;},getRangeAllFontNames(){return [this.fontName]},appendChild:type==='FRAME'?page.appendChild:undefined,remove,async exportAsync(settings){if(settings.format==='JSON_REST_V1')return {document:{id:this.id,type:this.type,name:this.name,children:[]}};if(settings.format==='SVG_STRING')return '<svg xmlns="http://www.w3.org/2000/svg"><rect width="100" height="80"/></svg>';return new Uint8Array([137,80,78,71,13,10,26,10]);}};
    if(prototype){
      node.reactions=[];
      node.setReactionsAsync=async function(reactions){this.reactions=structuredClone(reactions);};
    }
    if(annotations)node.annotations=[];
    if(geometry)Object.defineProperty(node,'absoluteBoundingBox',{configurable:true,get(){
      if(this.removed)return null;
      let x=0,y=0;
      for(let current=this;current&&current.type!=='PAGE';current=current.parent){
        x+=current.x;y+=current.y;
      }
      return {x,y,width:this.width,height:this.height};
    }});
    nodes.set(node.id,node);
    return node;
  }
  function create(type,count){
    documentWrites[count]=(documentWrites[count]||0)+1;
    const node=make(type);
    figma.currentPage.appendChild(node);
    if(activity)emitNodeChanges([{type:'CREATE',id:node.id,node}]);
    return node;
  }
  const text=make('TEXT','1:1'),frame=make('FRAME','1:2');page.appendChild(text);page.appendChild(frame);page.selection=[text];
  const motionTimeline={id:frame.id,duration:0.2};
  function enableMotion(node,timeline=motionTimeline){
    Object.assign(node,{
      animationStyles:[],
      timelines:[timeline],
      manualKeyframeTracks:{},
      applyManualKeyframeTrack(field,track){
        if(field.type!=='PROPERTY')throw Error('Unexpected fixture motion field');
        documentWrites.motion=(documentWrites.motion||0)+1;
        this.manualKeyframeTracks[field.name]={...track,id:track.id||`${this.id}:${field.name}`,
          baseValue:track.baseValue||{type:'FLOAT',value:1},
          keyframes:track.keyframes.map((key,index)=>({...key,id:'frame-'+index}))};
      },
      setTimelineDuration(id,duration){
        if(id!==this.timelines[0].id)throw Error('Unexpected fixture timeline');
        this.timelines[0].duration=duration;
      },
    });
    return node;
  }
  if(motion){frame.appendChild(text);enableMotion(text);enableMotion(frame);}
  const figma={fileKey,editorType,mixed:Symbol('mixed'),root:{name:'Real file fixture',setRelaunchData(){documentWrites.relaunchData++}},currentPage:page,showUI(){},ui:{postMessage(value){messages.push(value)}},on(type,listener){if(activity)globalEvents.on(type,listener)},off(type,listener){globalEvents.off(type,listener)},notify(){},viewport:{scrollAndZoomIntoView(){}},base64Encode:value=>Buffer.from(value).toString('base64'),clientStorage:{async getAsync(key){return storage.get(key)},async setAsync(key,value){storage.set(key,value)},async deleteAsync(key){storage.delete(key)}},async getNodeByIdAsync(id){return pageEvents.get(id)?.page??nodes.get(id)},async loadFontAsync(font){loadedFonts.push(font)},createFrame:()=>create('FRAME','createFrame'),createRectangle:()=>create('RECTANGLE','createRectangle'),createText:()=>create('TEXT','createText'),commitUndo(){undos++;documentWrites.commitUndo++},async setCurrentPageAsync(value){changePage(value)}};
  if(viewport){
    Object.assign(figma.viewport,{bounds:{x:0,y:0,width:800,height:600},zoom:1.25});
    figma.ui.getPosition=()=>({windowSpace:{x:200,y:150},canvasSpace:{x:160,y:120}});
  }
  if(images){
    figma.base64Decode=value=>Uint8Array.from(Buffer.from(value,'base64'));
    figma.createImage=bytes=>{
      const image=Buffer.from(bytes);
      if(!gif&&image.toString('ascii',0,3)==='GIF')throw Error('Legacy image fixture does not accept GIF');
      const hash=createHash('sha1').update(image).digest('hex');
      imageCreations.push({hash,bytes:image});
      return figma.getImageByHash(hash);
    };
    figma.getImageByHash=hash=>{
      const image=imageCreations.find(value=>value.hash===hash);
      return image?{hash,async getBytesAsync(){return Uint8Array.from(image.bytes);}}:null;
    };
  }
  if(vectors)figma.createNodeFromSvg=markup=>{
    const svg=/<svg\b([^>]*)>/.exec(markup);
    if(!svg)throw Error('Fixture expects a generated SVG viewport');
    const attribute=name=>new RegExp(`(?:^|\\s)${name}=["']([^"']+)["']`).exec(svg[1])?.[1];
    const viewBox=attribute('viewBox')?.split(/[ ,]+/).map(Number);
    const root=create('FRAME','createNodeFromSvg');
    root.resize(Number.parseFloat(attribute('width'))||viewBox?.[2]||300,Number.parseFloat(attribute('height'))||viewBox?.[3]||150);
    for(const shape of markup.matchAll(/<(?:path|rect|circle|ellipse|line|polyline|polygon)\b[^>]*\/>/g)){
      const child=create('VECTOR','createVector');
      child.vectorPaths=[{data:/\bd="([^"]+)"/.exec(shape[0])?.[1]||'M 0 0 L 1 1',windingRule:'NONZERO'}];
      root.appendChild(child);
    }
    vectorCreations.push({markup,root});
    return root;
  };
  const legacyGif=images&&!gif?`
    const snapshotWithGif = selectionSnapshot;
    selectionSnapshot = options => {
      const {supportsLayoutGif, ...snapshot} = snapshotWithGif(options);
      return snapshot;
    };
  `:'';
  const context=vm.createContext({figma,__html__:'',setTimeout(){},console,Date});
  const pluginSource=sourceCode??[
    legacyMotion?'':`const createMotionRuntime = ${createMotionRuntime.toString()};`,
    `const createSvgMarkupValidator = ${createSvgMarkupValidator.toString()};`,
    source,
  ].join('\n');
  new vm.Script(pluginSource+legacyGif+'\nglobalThis.testBridge={executeCommand,selectionSnapshot,publishSelection,id:BRIDGE_SESSION_ID};').runInContext(context);
  const bridge=context.testBridge;const snapshot=()=>JSON.parse(JSON.stringify(bridge.selectionSnapshot()));
  const execute=async command=>JSON.parse(JSON.stringify(await bridge.executeCommand(command)));
  return {figma,nodes,text,frame,page,messages,loadedFonts,imageCreations,vectorCreations,storage,documentWrites,snapshot,execute,publish:()=>bridge.publishSelection(),id:bridge.id,
    enableMotion,motionTimeline,emitNodeChanges,createPage,changePage,closePlugin:()=>globalEvents.emit('close'),activityListenerCount:owner=>pageEvents.get(owner.id)?.events.listenerCount('nodechange')??0,
    get undos(){return undos;}};
}

/** Runs the actual plugin iframe script against a caller's real local HTTP
 * server. The Figma scene is the explicit fixture above, never a real account. */
export async function createPluginUiHarness({plugin,baseUrl,endpoints=[baseUrl,'http://127.0.0.1:5273'],fetchImpl=fetch,hostEnvelope='parent',hostOrigin='https://www.figma.com',now=Date.now}){
  const html=await fs.readFile(new URL('./ui.html',import.meta.url),'utf8'),script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements=new Map(['base','code','status','log','pair','disconnect','base-web','code-web','status-web','pair-web','disconnect-web','document-status'].map(id=>[id,{value:id==='base'?baseUrl:id==='base-web'?(endpoints[1]||''):'',textContent:'',disabled:false}]));
  const errors=[],intervals=[],requests=[],parent={postMessage(message){Promise.resolve(plugin.figma.ui.onmessage(message.pluginMessage)).catch(error=>errors.push(error));}};
  const systemClock=class extends Date {static now(){return now();}};
  const window={},top={},other={},context=vm.createContext({__ASTRIX_BRIDGE_ENDPOINTS__:endpoints,document:{getElementById:id=>elements.get(id)},window,parent,top,URL,URLSearchParams,crypto:globalThis.crypto,Date:systemClock,AbortController,AbortSignal,setTimeout,clearTimeout,console,setInterval(fn){intervals.push(fn)},fetch:(url,options={})=>{requests.push(String(url));return fetchImpl(url,{...options,headers:{...options.headers,origin:'null'}});}});
  function deliver(value,{sender=hostEnvelope,origin=hostOrigin,wrapped=true}={}){return window.onmessage({source:sender==='top'?top:sender==='parent'?parent:sender==='other'?other:null,origin,data:wrapped?{pluginMessage:value}:value});}
  plugin.figma.ui.postMessage=value=>queueMicrotask(()=>{try{deliver(value)}catch(error){errors.push(error)}});
  new vm.Script(script,{filename:'actual-figma-plugin-ui.js'}).runInContext(context);
  await new Promise(resolve=>setTimeout(resolve,0));
  function card(endpoint=baseUrl){return elements.get('base-web').value===endpoint?'-web':'';}
  return {elements,errors,requests,deliver,async pair(code,{endpoint=baseUrl}={}){const suffix=card(endpoint);elements.get('base'+suffix).value=endpoint;await elements.get('base'+suffix).onchange?.();elements.get('code'+suffix).value=code;await elements.get('pair'+suffix).onclick();},async tick(){for(const fn of intervals)await fn()},async disconnect({endpoint=baseUrl}={}){await elements.get('disconnect'+card(endpoint)).onclick();},statusFor:endpoint=>elements.get('status'+card(endpoint)).textContent,get log(){return elements.get('log').textContent},get status(){return elements.get('status').textContent}};
}
