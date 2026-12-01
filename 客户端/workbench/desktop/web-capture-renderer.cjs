'use strict';

const {randomUUID}=require('node:crypto');

const maxHTMLBytes=2*1024*1024;
const maxCSSBytes=512*1024;
const viewportHeight=900;
const captureTimeout=8000;
const capturePage='data:text/html;charset=UTF-8,'+encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '+
  'content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'+
  '<title>Astrix Layout Capture</title><body></body>',
);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

function normalizeCaptureInput(input){
  if(!input||typeof input.html!=='string'||!input.html.trim())throw fail('当前网页没有可捕获的 HTML');
  if(Buffer.byteLength(input.html)>maxHTMLBytes)throw fail('网页 HTML 超过 2 MB，无法捕获',413);
  if(!Number.isInteger(input.width)||input.width<320||input.width>1920)throw fail('捕获宽度需介于 320 和 1920 像素');
  let page;
  try{page=new URL(input.url);}catch{throw fail('网页地址无效');}
  if(!['http:','https:'].includes(page.protocol)||page.username||page.password)throw fail('仅可捕获公开 HTTP 或 HTTPS 网页');
  const stylesheets=input.stylesheets??[];
  if(!Array.isArray(stylesheets)||stylesheets.length>4)throw fail('最多捕获 4 个同源样式表');
  let cssBytes=0;
  const seen=new Set();
  const safeStylesheets=stylesheets.map(row=>{
    let stylesheet;
    try{stylesheet=new URL(row?.url);}catch{throw fail('样式表地址无效');}
    stylesheet.hash='';
    if(!['http:','https:'].includes(stylesheet.protocol)||stylesheet.origin!==page.origin||
      stylesheet.username||stylesheet.password||typeof row.css!=='string'||seen.has(stylesheet.href))
      throw fail('样式表须来自当前网页的同一公开来源');
    seen.add(stylesheet.href);
    cssBytes+=Buffer.byteLength(row.css);
    return {url:stylesheet.href,css:row.css};
  });
  if(cssBytes>maxCSSBytes)throw fail('样式表合计超过 512 KB',413);
  return {html:input.html,url:page.href,width:input.width,stylesheets:safeStylesheets};
}

// Runs in a fresh sandboxed Chromium world. Untrusted markup is parsed only in
// an inert template, and only reconstructed static elements enter the page.
function captureLayout(input){
  const allowed=new Set(('a abbr address article aside b bdi bdo blockquote br button caption cite code col colgroup data dd del details dfn '+
    'dialog div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label legend li main mark menu '+
    'meter nav ol optgroup option p picture pre progress q rp rt ruby s samp section select small span strong sub summary sup table tbody td '+
    'textarea tfoot th thead time tr u ul var wbr').split(' '));
  const staticAttrs=new Set(('id class style lang dir role title width height align hidden colspan rowspan span scope datetime '+
    'alt type value placeholder checked disabled multiple selected size rows cols open start reversed').split(' '));
  const omitted=new Set(['base','embed','iframe','link','math','meta','noscript','object','script','template','title','svg','audio','video','canvas','source']);
  const structural=new Set(['HEADER','MAIN','NAV','SECTION','ARTICLE','ASIDE','FOOTER','UL','OL','TABLE','FIELDSET']);
  const source=document.createElement('template');
  source.innerHTML=input.html;
  const styles=new Map(input.stylesheets.map(({url,css})=>[url,css]));
  const stylesheetUrls=[];
  const warnings=new Set();
  const parsedOrigin=new URL(input.url).origin;
  const title=source.content.querySelector('title')?.textContent.trim().slice(0,160)||new URL(input.url).hostname;
  const htmlNamespace='http://www.w3.org/1999/xhtml';
  // Chromium's template parses top-level HTML/body tags transparently.
  // Keep root attributes that CSS can target and send them through the same
  // allowlist as every other element.
  const copyAttrs=(from,to)=>{
    for(const {name,value} of from.attributes){
      if(staticAttrs.has(name)||/^(?:data|aria)-[\w-]+$/.test(name))to.setAttribute(name,value);
    }
  };
  for(const [tag,element] of [['html',document.documentElement],['body',document.body]]){
    const opening=input.html.match(new RegExp('<'+tag+'(?=[\\s/>])(?:"[^"]*"|\'[^\']*\'|[^"\'>])*?>','i'));
    if(opening){
      const attrs=document.createElement('template');
      attrs.innerHTML='<div'+opening[0].slice(tag.length+1)+'</div>';
      if(attrs.content.firstElementChild)copyAttrs(attrs.content.firstElementChild,element);
    }
  }
  function installStyle(css,media){
    const style=document.createElement('style');
    if(media)style.media=media;
    style.textContent=css;
    document.head.append(style);
  }
  function addStylesheet(element){
    const links=element.getAttribute('rel')?.toLowerCase().split(/\s+/)||[];
    const href=element.getAttribute('href');
    if(!links.includes('stylesheet')||links.includes('alternate')||!href||element.hasAttribute('disabled'))return;
    let url;
    try{url=new URL(href,input.url);}catch{return;}
    if(!['http:','https:'].includes(url.protocol)||url.origin!==parsedOrigin||url.username||url.password){
      warnings.add('跨站样式表未纳入捕获');
      return;
    }
    url.hash='';
    if(!stylesheetUrls.includes(url.href)&&stylesheetUrls.length<4)stylesheetUrls.push(url.href);
    if(styles.has(url.href))installStyle(styles.get(url.href),element.getAttribute('media'));
    else warnings.add('部分样式表未加载');
  }
  const fragment=document.createDocumentFragment();
  let examined=0;
  function copy(node,parent,depth){
    if(++examined>12000||depth>100){
      warnings.add('网页结构过大，已截取可预览部分');
      return;
    }
    if(node.nodeType===Node.TEXT_NODE){
      parent.append(document.createTextNode(node.data));
      return;
    }
    if(node.nodeType!==Node.ELEMENT_NODE)return;
    const tag=node.localName;
    if(tag==='link'){addStylesheet(node);return;}
    if(tag==='style'&&node.namespaceURI===htmlNamespace){installStyle(node.textContent,node.getAttribute('media'));return;}
    if(node.namespaceURI!==htmlNamespace||omitted.has(tag)){
      if(['img','svg','audio','video','canvas','iframe'].includes(tag))warnings.add('图片、视频和嵌入内容未导入');
      return;
    }
    let target=parent;
    if(allowed.has(tag)){
      target=document.createElement(tag);
      copyAttrs(node,target);
      if(tag==='a'&&node.hasAttribute('href'))target.setAttribute('href','#');
      if(tag==='img')warnings.add('图片、视频和嵌入内容未导入');
      parent.append(target);
    }
    for(let child=node.firstChild;child;child=child.nextSibling){
      if(examined>=12000){warnings.add('网页结构过大，已截取可预览部分');break;}
      copy(child,target,depth+1);
    }
  }
  for(let node=source.content.firstChild;node;node=node.nextSibling){
    if(examined>=12000){warnings.add('网页结构过大，已截取可预览部分');break;}
    copy(node,fragment,0);
  }
  installStyle('*,*::before,*::after { animation: none !important; transition: none !important; }');
  document.body.replaceChildren(fragment);

  const maxNodes=59,maxDepth=7,maxHeight=12000,maxTextLength=2000,maxTextTotal=24000;
  const height=Math.min(maxHeight,Math.max(1,document.documentElement.scrollHeight,document.body.scrollHeight));
  if(document.documentElement.scrollHeight>maxHeight||document.body.scrollHeight>maxHeight)
    warnings.add('已捕获页面前 12000 像素');
  const nodes=[];
  const range=document.createRange();
  let count=0,textLength=0,layerLimit=false;
  const round=value=>Math.round(value*100)/100;
  const limit=value=>Math.min(100000,Math.max(-100000,value));
  function box(rect){
    if(!rect||!Number.isFinite(rect.left)||!Number.isFinite(rect.top)||rect.width<0.01||rect.height<0.01||
      rect.right<=0||rect.bottom<=0||rect.left>=input.width||rect.top>=height)return null;
    return {left:rect.left,top:rect.top,width:Math.min(100000,rect.width),height:Math.min(100000,rect.height)};
  }
  function geometry(rect,parent){
    return {x:round(limit(rect.left-parent.left)),y:round(limit(rect.top-parent.top)),
      width:round(rect.width),height:round(rect.height)};
  }
  const colors=new Map();
  let colorContext;
  function rgb(value){
    if(colors.has(value))return colors.get(value);
    const hex=parts=>'#'+parts.map(part=>Number(part).toString(16).padStart(2,'0')).join('');
    const parts=/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(value);
    let color;
    if(parts){
      if(Number(parts[4])!==0)color=hex(parts.slice(1,4));
    }else{
      colorContext??=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
      if(colorContext){
        colorContext.clearRect(0,0,1,1);
        colorContext.fillStyle='transparent';
        colorContext.fillStyle=value;
        colorContext.fillRect(0,0,1,1);
        const [r,g,b,a]=colorContext.getImageData(0,0,1,1).data;
        if(a)color=hex([r,g,b]);
      }
    }
    colors.set(value,color);
    return color;
  }
  function normalizeText(value,style){
    const text=value.replaceAll('\0','\ufffd');
    const normalized=style.whiteSpace==='pre-line'?text.replace(/[\t\r\f ]+/g,' ').trim():
      ['pre','pre-wrap','break-spaces'].includes(style.whiteSpace)?text:text.replace(/[\t\r\n\f ]+/g,' ').trim();
    if(style.textTransform==='uppercase')return normalized.toUpperCase();
    if(style.textTransform==='lowercase')return normalized.toLowerCase();
    return normalized;
  }
  function push(output,item){
    if(count>=maxNodes){layerLimit=true;return false;}
    output.push(item);
    count++;
    return true;
  }
  function addTextLayer(text,rect,style,anchor,output){
    const fill=rgb(style.color);
    if(!rect||!fill||!text.trim())return;
    const allowedLength=Math.min(maxTextLength,maxTextTotal-textLength);
    if(text.length>allowedLength){
      warnings.add('部分长文字因容量限制已截取');
      const last=/[\uD800-\uDBFF]/.test(text[allowedLength-1])?allowedLength-1:allowedLength;
      text=text.slice(0,last);
      if(!text.trim())return;
    }
    const fontSize=Math.min(1000,Math.max(1,parseFloat(style.fontSize)||16));
    const weight=Number(style.fontWeight);
    const fontWeight=weight>=650?'bold':weight>=550?'semibold':weight>=450?'medium':'regular';
    if(push(output,{type:'TEXT',name:text.trim().slice(0,80),text,...geometry(rect,anchor),fill,fontSize:round(fontSize),fontWeight}))
      textLength+=text.length;
  }
  function addText(node,style,anchor,output){
    if(style.visibility!=='visible')return;
    const value=node.data;
    let start=0;
    while(start<value.length&&count<maxNodes){
      let end=Math.min(start+maxTextLength,value.length);
      if(end<value.length){
        const boundary=value.lastIndexOf(' ',end);
        if(boundary>start+maxTextLength*.8)end=boundary+1;
        if(/[\uD800-\uDBFF]/.test(value[end-1]))end--;
      }
      const text=normalizeText(value.slice(start,end),style);
      if(text.trim()){
        range.setStart(node,start);
        range.setEnd(node,end);
        addTextLayer(text,box(range.getBoundingClientRect()),style,anchor,output);
      }
      start=end;
    }
    if(start<value.length){
      warnings.add('部分长文字因图层数量限制已截取');
      layerLimit=true;
    }
  }
  function corner(rect,style){
    const radii=[style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomRightRadius,style.borderBottomLeftRadius];
    if(!radii.every(radius=>radius===radii[0])||!/^\d+(?:\.\d+)?px$/.test(radii[0]))return {};
    const cornerRadius=round(Math.min(10000,parseFloat(radii[0]),rect.width/2,rect.height/2));
    return cornerRadius>0?{cornerRadius}:{};
  }
  function measure(element,anchor,output,depth){
    if(count>=maxNodes){layerLimit=true;return;}
    const style=getComputedStyle(element);
    if(style.display==='none'||Number(style.opacity)===0||style.contentVisibility==='hidden')return;
    const rect=style.visibility==='visible'?box(element.getBoundingClientRect()):null;
    const color=rect&&rgb(style.backgroundColor);
    const fill=element===document.body&&!htmlFill?undefined:color;
    if(rect&&style.backgroundImage!=='none')warnings.add('渐变和背景图片未重建');
    const tag=element.tagName.toLowerCase();
    const label=(element.getAttribute('aria-label')||element.id||tag).trim().slice(0,100)||tag;
    const sizable=Boolean(rect&&element.firstChild);
    let frame=null;
    if(depth<maxDepth&&sizable&&(fill||structural.has(element.tagName))){
      frame={type:'FRAME',name:label,...geometry(rect,anchor),...(fill&&{fill,...corner(rect,style)}),children:[]};
      push(output,frame);
    }else if(fill){
      push(output,{type:'RECTANGLE',name:label,...geometry(rect,anchor),fill,...corner(rect,style)});
    }
    const children=frame?frame.children:output;
    const relativeTo=frame?rect:anchor;
    const childDepth=frame?depth+1:depth;
    for(let child=element.firstChild;child;child=child.nextSibling){
      if(count>=maxNodes){layerLimit=true;break;}
      if(child.nodeType===Node.TEXT_NODE)addText(child,style,relativeTo,children);
      else if(child.nodeType===Node.ELEMENT_NODE)measure(child,relativeTo,children,childDepth);
    }
    if(frame&&!frame.children.length){
      if(fill){frame.type='RECTANGLE';delete frame.children;}
      else{output.pop();count--;}
    }
  }
  const htmlFill=rgb(getComputedStyle(document.documentElement).backgroundColor);
  const fill=htmlFill||rgb(getComputedStyle(document.body).backgroundColor)||'#ffffff';
  measure(document.body,{left:0,top:0},nodes,1);
  if(layerLimit)warnings.add('已保留前 59 个可编辑图层');
  return {title,width:input.width,height,fill,nodes,warnings:[...warnings],stylesheetUrls};
}

function createWebCaptureRenderer({BrowserWindow,session}){
  let busy=false;
  let partition;
  function getSession(){
    if(partition)return partition;
    partition=session.fromPartition('astrix-web-capture-'+randomUUID(),{cache:false});
    partition.setPermissionCheckHandler(()=>false);
    partition.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    partition.setDevicePermissionHandler(()=>false);
    partition.webRequest.onBeforeRequest((details,callback)=>{
      callback({cancel:details.resourceType!=='mainFrame'||details.url!==capturePage});
    });
    partition.on('will-download',event=>event.preventDefault());
    return partition;
  }
  return async function renderWebCapture(input,{signal}={}){
    signal?.throwIfAborted();
    if(busy)throw fail('正在捕获另一个网页，请稍后再试',409);
    const data=normalizeCaptureInput(input);
    busy=true;
    let window,timer,abort;
    try{
      window=new BrowserWindow({width:data.width,height:viewportHeight,useContentSize:true,show:false,skipTaskbar:true,
        webPreferences:{session:getSession(),sandbox:true,contextIsolation:true,nodeIntegration:false,javascript:false,
          nodeIntegrationInSubFrames:false,webviewTag:false,webSecurity:true,allowRunningInsecureContent:false,devTools:false},
      });
      const contents=window.webContents;
      const deny=event=>event.preventDefault();
      contents.setWindowOpenHandler(()=>({action:'deny'}));
      for(const event of ['will-navigate','will-frame-navigate','will-redirect','will-attach-webview'])
        contents.on(event,deny);
      const stopped=new Promise((_,reject)=>{
        abort=()=>reject(signal.reason??fail('已取消网页捕获',499));
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted)abort();
        timer=setTimeout(()=>reject(fail('网页布局渲染超时，请简化网页后重试',504)),captureTimeout);
        contents.once('render-process-gone',()=>reject(fail('网页布局不可用，请重试',502)));
        contents.once('destroyed',()=>reject(fail('网页布局窗口已关闭，请重试',502)));
      });
      const measured=window.loadURL(capturePage).then(()=>{
        return contents.executeJavaScriptInIsolatedWorld(1240,[{
          code:'('+captureLayout.toString()+')('+JSON.stringify(data)+')',
        }],false);
      });
      return await Promise.race([measured,stopped]);
    }finally{
      clearTimeout(timer);
      if(abort)signal?.removeEventListener('abort',abort);
      if(window&&!window.isDestroyed())window.destroy();
      busy=false;
    }
  };
}

module.exports={createWebCaptureRenderer};
