'use strict';

const {createHash,randomUUID}=require('node:crypto');

const maxHTMLBytes=2*1024*1024;
const maxCSSBytes=512*1024;
const maxImageBytes=512*1024;
const maxImageBatchBytes=2*1024*1024;
const maxImagePixels=16_777_216;
const pngSignature=Buffer.from([137,80,78,71,13,10,26,10]);
const jpegSignature=Buffer.from([255,216,255]);
const viewportHeight=900;
const captureTimeout=8000;
const capturePage='data:text/html;charset=UTF-8,'+encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" '+
  'content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">'+
  '<title>Astrix Layout Capture</title><body></body>',
);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

function staticPngSize(bytes){
  if(bytes.length<33||!bytes.subarray(0,8).equals(pngSignature)||
    bytes.readUInt32BE(8)!==13||bytes.toString('ascii',12,16)!=='IHDR')return null;
  for(let offset=8;offset+12<=bytes.length;){
    const end=offset+12+bytes.readUInt32BE(offset);
    if(end>bytes.length)return null;
    const type=bytes.toString('ascii',offset+4,offset+8);
    if(type==='acTL')return null;
    if(type==='IEND')return end===bytes.length?{width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20)}:null;
    offset=end;
  }
  return null;
}

function jpegSize(bytes){
  if(!bytes.subarray(0,3).equals(jpegSignature))return null;
  for(let offset=2;offset+3<bytes.length;){
    if(bytes[offset++]!==0xff)return null;
    while(bytes[offset]===0xff)offset++;
    const marker=bytes[offset++];
    if(marker===0xda||marker===0xd9||offset+2>bytes.length)return null;
    if(marker===0x01)continue;
    const length=bytes.readUInt16BE(offset);
    if(length<2||offset+length>bytes.length)return null;
    if(marker>=0xc0&&marker<=0xcf&&![0xc4,0xc8,0xcc].includes(marker))
      return length>=8?{width:bytes.readUInt16BE(offset+5),height:bytes.readUInt16BE(offset+3)}:null;
    offset+=length;
  }
  return null;
}

function normalizeImages(rows,page){
  if(!Array.isArray(rows)||rows.length>4)throw fail('最多捕获 4 张网页图片');
  const seen=new Set();
  let totalBytes=0,totalPixels=0;
  return rows.map(row=>{
    let url;
    try{url=new URL(row?.url);}catch{throw fail('网页图片地址无效');}
    url.hash='';
    if(!['http:','https:'].includes(url.protocol)||(url.port&&url.origin!==page.origin)||
      (page.protocol==='https:'&&url.protocol!=='https:')||url.username||url.password||
      url.href.length>2048||seen.has(url.href))
      throw fail('网页图片地址与当前捕获不兼容');
    const {id,contentType,width,height,base64}=row;
    if(!/^[a-f0-9]{64}$/.test(id)||!['image/png','image/jpeg'].includes(contentType)||
      ![width,height].every(size=>Number.isInteger(size)&&size>=1&&size<=4096)||
      typeof base64!=='string'||!base64||base64.length>Math.ceil(maxImageBytes/3)*4)
      throw fail('网页图片的格式、尺寸或数据无效');
    const bytes=Buffer.from(base64,'base64');
    totalBytes+=bytes.length;
    totalPixels+=width*height;
    if(bytes.length>maxImageBytes||totalBytes>maxImageBatchBytes||totalPixels>maxImagePixels)
      throw fail('网页图片超出可导入容量',413);
    const size=contentType==='image/png'?staticPngSize(bytes):jpegSize(bytes);
    if(bytes.toString('base64')!==base64||createHash('sha256').update(bytes).digest('hex')!==id||
      size?.width!==width||size.height!==height)
      throw fail('网页图片校验失败或包含动画');
    seen.add(url.href);
    return {url:url.href,id,width,height,dataURL:'data:'+contentType+';base64,'+base64};
  });
}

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
    let stylesheet,base;
    try{stylesheet=new URL(row?.url);base=new URL(row?.baseUrl??stylesheet.href);}catch{throw fail('样式表地址无效');}
    stylesheet.hash='';
    base.hash='';
    if(!['http:','https:'].includes(stylesheet.protocol)||stylesheet.origin!==page.origin||
      stylesheet.username||stylesheet.password||base.origin!==stylesheet.origin||base.username||base.password||
      typeof row.css!=='string'||seen.has(stylesheet.href))
      throw fail('样式表须来自当前网页的同一公开来源');
    seen.add(stylesheet.href);
    cssBytes+=Buffer.byteLength(row.css);
    return {url:stylesheet.href,baseUrl:base.href,css:row.css};
  });
  if(cssBytes>maxCSSBytes)throw fail('样式表合计超过 512 KB',413);
  const images=normalizeImages(input.images??[],page);
  return {html:input.html,url:page.href,width:input.width,stylesheets:safeStylesheets,images};
}

// Runs in a fresh sandboxed Chromium world. Untrusted markup is parsed only in
// an inert template, and only reconstructed static elements enter the page.
async function captureLayout(input){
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
  const styles=new Map(input.stylesheets.map(row=>[row.url,row]));
  const images=new Map(input.images.map(image=>[image.url,image]));
  const stylesheetUrls=[];
  const imageUrls=[];
  const pendingImages=new Map();
  const backgroundMarkers=new Map();
  const markerOffset=Math.floor(Math.random()*100000)+1000;
  const decodedImages=new Map();
  const decodedBackgrounds=new Map();
  const warnings=new Set();
  const page=new URL(input.url);
  const parsedOrigin=page.origin;
  const title=source.content.querySelector('title')?.textContent.trim().slice(0,160)||new URL(input.url).hostname;
  const htmlNamespace='http://www.w3.org/1999/xhtml';
  const resourcePattern=/(?:^|[^\w-])(?:url|(?:-webkit-)?image-set|image|src)\s*\(/i;
  // img-src permits only data URLs at the document level. Remove CSS resource
  // values before any authored stylesheet or element enters the live document,
  // including escaped URL functions and substitutions through custom properties.
  function decodeCSS(value){
    return value.replace(/\\([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\\([^\r\n\f])/gi,(_,hex,escaped)=>{
      if(!hex)return escaped;
      const code=parseInt(hex,16);
      return code>0&&code<=0x10ffff?String.fromCodePoint(code):'\ufffd';
    });
  }
  const containsResource=value=>resourcePattern.test(decodeCSS(value));
  function imageURL(value,base){
    try{
      const url=new URL(value,base);
      url.hash='';
      return ['http:','https:'].includes(url.protocol)&&(!url.port||url.origin===parsedOrigin)&&
        (page.protocol!=='https:'||url.protocol==='https:')&&!url.username&&!url.password&&url.href.length<=2048?url.href:null;
    }catch{return null;}
  }
  function backgroundURL(value,base){
    const match=/^url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s()"']+))\s*\)$/i.exec(value);
    const address=match?decodeCSS(match[1]??match[2]??match[3]).trim():'';
    return address&&!address.startsWith('#')?imageURL(address,base):null;
  }
  function sanitizeStyle(declarations,base){
    const image=declarations.getPropertyValue('background-image');
    if(image&&containsResource(image)){
      const url=backgroundURL(image,base);
      if(url&&backgroundMarkers.size<12000){
        // An inert gradient token preserves the browser's normal cascade.
        // Only the approved asset is decoded later, outside authored styles.
        const marker=`linear-gradient(rgba(1, 2, 3, 0) ${markerOffset}px, rgba(4, 5, 6, 0) ${backgroundMarkers.size+1}px)`;
        backgroundMarkers.set(marker,url);
        declarations.setProperty('background-image',marker,declarations.getPropertyPriority('background-image'));
      }
    }
    for(const key of [...declarations]){
      if(containsResource(declarations.getPropertyValue(key))){
        declarations.removeProperty(key);
        warnings.add('渐变和背景图片未重建');
      }
    }
  }
  function safeStyles(css,base){
    const sheet=new CSSStyleSheet();
    sheet.replaceSync(css);
    function clean(container){
      for(let i=container.cssRules.length-1;i>=0;i--){
        const rule=container.cssRules[i];
        if(rule.style)sanitizeStyle(rule.style,base);
        if(rule.cssRules)clean(rule);
        else if(!rule.style&&containsResource(rule.cssText))container.deleteRule(i);
      }
    }
    clean(sheet);
    return [...sheet.cssRules].map(rule=>rule.cssText).join('\n');
  }
  // Chromium's template parses top-level HTML/body tags transparently.
  // Keep root attributes that CSS can target and send them through the same
  // allowlist as every other element.
  const copyAttrs=(from,to)=>{
    for(const {name,value} of from.attributes){
      if(staticAttrs.has(name)||/^(?:data|aria)-[\w-]+$/.test(name))to.setAttribute(name,value);
    }
    sanitizeStyle(to.style,input.url);
  };
  for(const [tag,element] of [['html',document.documentElement],['body',document.body]]){
    const opening=input.html.match(new RegExp('<'+tag+'(?=[\\s/>])(?:"[^"]*"|\'[^\']*\'|[^"\'>])*?>','i'));
    if(opening){
      const attrs=document.createElement('template');
      attrs.innerHTML='<div'+opening[0].slice(tag.length+1)+'</div>';
      if(attrs.content.firstElementChild)copyAttrs(attrs.content.firstElementChild,element);
    }
  }
  function installStyle(css,media,base=input.url){
    const style=document.createElement('style');
    if(media)style.media=media;
    style.textContent=safeStyles(css,base);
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
    const approved=styles.get(url.href);
    if(approved)installStyle(approved.css,element.getAttribute('media'),approved.baseUrl);
    else warnings.add('部分样式表未加载');
  }
  function deterministicSrcset(value){
    return /^([^\s,]+)(?:\s+1(?:\.0+)?x)?$/.exec(value.trim())?.[1];
  }
  function collectImage(node,element){
    let src;
    const responsiveWarning=()=>warnings.add('无法精确重建的响应式图片未纳入捕获');
    if(node.parentElement?.localName==='picture'){
      for(const candidate of node.parentElement.children){
        if(candidate===node)break;
        const candidates=candidate.localName==='source'&&candidate.getAttribute('srcset');
        if(!candidates||candidates.trim()==='')continue;
        const media=candidate.getAttribute('media');
        if(media&&!window.matchMedia(media).matches)continue;
        const type=candidate.getAttribute('type')?.trim().toLowerCase();
        if(type&&!['image/png','image/jpeg'].includes(type)){responsiveWarning();return;}
        src=deterministicSrcset(candidates);
        if(!src){responsiveWarning();return;}
        break;
      }
    }
    const srcset=node.getAttribute('srcset')?.trim();
    if(!src&&srcset){
      src=deterministicSrcset(srcset);
      if(!src){responsiveWarning();return;}
    }
    src??=node.getAttribute('src')?.trim();
    if(!src)return;
    const url=imageURL(src,input.url);
    if(!url){
      warnings.add('地址不受支持的网页图片未纳入捕获');
      return;
    }
    pendingImages.set(element,url);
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
      if(['svg','audio','video','canvas','iframe'].includes(tag))warnings.add('矢量、视频和嵌入内容未导入');
      return;
    }
    let target=parent;
    if(allowed.has(tag)){
      target=document.createElement(tag);
      copyAttrs(node,target);
      if(tag==='a'&&node.hasAttribute('href'))target.setAttribute('href','#');
      if(tag==='img')collectImage(node,target);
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
  document.body.replaceChildren(fragment);
  function elementBox(rect,style,kind){
    if(kind==='border-box')return rect;
    if(kind!=='padding-box'&&kind!=='content-box')return null;
    const inset=side=>(parseFloat(style[`border${side}Width`])||0)+(kind==='content-box'?(parseFloat(style[`padding${side}`])||0):0);
    const left=rect.left+inset('Left'),top=rect.top+inset('Top');
    const right=rect.left+rect.width-inset('Right'),bottom=rect.top+rect.height-inset('Bottom');
    return {left,top,right,bottom,width:right-left,height:bottom-top};
  }
  function backgroundGeometry(rect,style){
    const repeats=style.backgroundRepeat.split(/\s+/);
    const supportedRepeat=style.backgroundSize==='cover'
      ? repeats.every(value=>['repeat','no-repeat','repeat-x','repeat-y'].includes(value))
      : repeats.every(value=>value==='no-repeat');
    if(!['cover','contain'].includes(style.backgroundSize)||style.backgroundPosition!=='50% 50%'||
      style.backgroundAttachment!=='scroll'||style.backgroundBlendMode!=='normal'||!supportedRepeat)return null;
    const area=elementBox(rect,style,style.backgroundOrigin),clip=elementBox(rect,style,style.backgroundClip);
    if(!area||!clip||area.width<0.01||area.height<0.01||
      !['left','top','width','height'].every(key=>Math.abs(area[key]-clip[key])<0.01))return null;
    const radii=[style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomRightRadius,style.borderBottomLeftRadius];
    if(!radii.every(radius=>radius===radii[0])||!/^\d+(?:\.\d+)?px$/.test(radii[0])||
      (parseFloat(radii[0])&&(area.width!==rect.width||area.height!==rect.height)))return null;
    return {area,imageScaleMode:style.backgroundSize==='cover'?'FILL':'FIT'};
  }
  const motionCache=new WeakMap(),backgroundEffectsCache=new WeakMap();
  function unsupportedImageMotion(element){
    if(!element)return false;
    if(motionCache.has(element))return motionCache.get(element);
    const style=getComputedStyle(element);
    const unsupported=style.animationName.split(',').some(name=>name.trim()!=='none')||
      [style.transform,style.translate,style.rotate,style.scale,style.perspective].some(value=>value&&value!=='none')||
      (Number(style.zoom)>0&&Number(style.zoom)!==1)||unsupportedImageMotion(element.parentElement);
    motionCache.set(element,unsupported);
    return unsupported;
  }
  function unsupportedBackgroundEffects(element){
    if(!element)return false;
    if(backgroundEffectsCache.has(element))return backgroundEffectsCache.get(element);
    const style=getComputedStyle(element);
    const unsupported=Number(style.opacity)!==1||style.mixBlendMode!=='normal'||style.filter!=='none'||
      unsupportedBackgroundEffects(element.parentElement);
    backgroundEffectsCache.set(element,unsupported);
    return unsupported;
  }
  const activeImages=[];
  function loadApprovedImage(element,url,background=false){
    if(!imageUrls.includes(url)){
      if(imageUrls.length>=4){warnings.add('仅捕获前 4 张网页图片');return;}
      imageUrls.push(url);
    }
    const asset=images.get(url);
    if(!asset){warnings.add('部分网页图片未加载');return;}
    if(activeImages.length>=59)return;
    const probe=background?new Image():element;
    probe.src=asset.dataURL;
    activeImages.push({element,probe,asset,background});
  }
  const unsupportedBackground='部分背景图片因定位、平铺、裁剪或样式效果未导入';
  if(backgroundMarkers.size&&backgroundMarkers.has(getComputedStyle(document.documentElement).backgroundImage))
    warnings.add('HTML 根元素的背景图片未纳入捕获');
  const imageElements=backgroundMarkers.size?[document.body,...document.body.querySelectorAll('*')]:pendingImages.keys();
  for(const element of imageElements){
    if(!element.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
    const style=getComputedStyle(element),background=backgroundMarkers.get(style.backgroundImage),picture=pendingImages.get(element);
    if(!background&&!picture)continue;
    if(unsupportedImageMotion(element)){
      warnings.add('包含动画或 CSS 变形的图片未纳入捕获');
      continue;
    }
    if(background){
      if(!backgroundGeometry(element.getBoundingClientRect(),style)||unsupportedBackgroundEffects(element))warnings.add(unsupportedBackground);
      else loadApprovedImage(element,background,true);
    }
    if(picture)loadApprovedImage(element,picture);
  }
  installStyle('*,*::before,*::after { animation: none !important; transition: none !important; }');
  await Promise.all(activeImages.map(async({element,probe,asset,background})=>{
    try{await probe.decode();}catch{warnings.add('部分网页图片无法解码');return;}
    if(probe.naturalWidth!==asset.width||probe.naturalHeight!==asset.height){
      warnings.add('部分网页图片实际尺寸未通过核对');
      return;
    }
    (background?decodedBackgrounds:decodedImages).set(element,asset);
  }));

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
  function imageLayer(element,asset,rect,style,anchor,transformed,output){
    if(transformed){
      warnings.add('包含动画或 CSS 变形的图片未纳入捕获');
      return;
    }
    if(style.objectPosition!=='50% 50%'){
      warnings.add('非居中定位的图片未纳入捕获');
      return;
    }
    let imageBox=box(elementBox(rect,style,'content-box'));
    if(!imageBox)return;
    const {width,height}=imageBox;
    const sameRatio=Math.abs(width*asset.height/asset.width-height)<=0.5;
    let imageScaleMode='FIT';
    switch(style.objectFit){
      case 'cover':
        imageScaleMode='FILL';
        break;
      case 'contain':
        break;
      case 'none':
      case 'scale-down':
        if(asset.width<=width&&asset.height<=height){
          imageBox={left:imageBox.left+(width-asset.width)/2,top:imageBox.top+(height-asset.height)/2,
            width:asset.width,height:asset.height};
        }else if(style.objectFit==='none'){
          warnings.add('按原始尺寸裁切的图片未纳入捕获');
          return;
        }
        break;
      default:
        if(!sameRatio){
          warnings.add('拉伸填充的图片未纳入捕获');
          return;
        }
    }
    const name=(element.getAttribute('alt')||element.getAttribute('aria-label')||element.id||'图片').trim().slice(0,100)||'图片';
    push(output,{type:'RECTANGLE',name,...geometry(imageBox,anchor),...corner(imageBox,style),
      imageId:asset.id,imageScaleMode});
  }
  function measure(element,anchor,output,depth,ancestorTransformed=false){
    if(count>=maxNodes){layerLimit=true;return;}
    const style=getComputedStyle(element);
    if(style.display==='none'||Number(style.opacity)===0||style.contentVisibility==='hidden')return;
    const transformed=ancestorTransformed||[style.transform,style.translate,style.rotate,style.scale,style.perspective]
      .some(value=>value&&value!=='none')||(Number(style.zoom)>0&&Number(style.zoom)!==1);
    const measuredRect=style.visibility==='visible'?element.getBoundingClientRect():null;
    const rect=box(measuredRect);
    const color=rect&&rgb(style.backgroundColor);
    const fill=element===document.body&&!htmlFill?undefined:color;
    const sourceBackground=backgroundMarkers.get(style.backgroundImage);
    if(rect&&style.backgroundImage!=='none'&&!sourceBackground)warnings.add('渐变和背景图片未重建');
    const background=rect&&sourceBackground&&decodedBackgrounds.get(element);
    const backgroundBox=background&&!transformed?backgroundGeometry(measuredRect,style):null;
    if(background&&!backgroundBox)warnings.add(unsupportedBackground);
    const tag=element.tagName.toLowerCase();
    const label=(element.getAttribute('aria-label')||element.id||tag).trim().slice(0,100)||tag;
    const sizable=Boolean(rect&&element.firstChild);
    let frame=null;
    if(depth<maxDepth&&sizable&&(fill||backgroundBox||structural.has(element.tagName))){
      frame={type:'FRAME',name:label,...geometry(rect,anchor),...(fill&&{fill,...corner(rect,style)}),children:[]};
      push(output,frame);
    }else if(fill){
      push(output,{type:'RECTANGLE',name:label,...geometry(rect,anchor),fill,...corner(rect,style)});
    }
    const children=frame?frame.children:output;
    const relativeTo=frame?rect:anchor;
    const childDepth=frame?depth+1:depth;
    if(backgroundBox){
      const imageBox=box(backgroundBox.area);
      if(imageBox)push(children,{type:'RECTANGLE',name:`${label.slice(0,90)} 背景图片`,...geometry(imageBox,relativeTo),
        ...corner(imageBox,style),imageId:background.id,imageScaleMode:backgroundBox.imageScaleMode});
    }
    const asset=decodedImages.get(element);
    if(asset&&rect)imageLayer(element,asset,rect,style,relativeTo,transformed,children);
    for(let child=element.firstChild;child;child=child.nextSibling){
      if(count>=maxNodes){layerLimit=true;break;}
      if(child.nodeType===Node.TEXT_NODE)addText(child,style,relativeTo,children);
      else if(child.nodeType===Node.ELEMENT_NODE)measure(child,relativeTo,children,childDepth,transformed);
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
  return {title,width:input.width,height,fill,nodes,warnings:[...warnings],stylesheetUrls,imageUrls};
}

function createWebCaptureRenderer({BrowserWindow,session}){
  let busy=false;
  let partition;
  let allowedImages=new Set();
  function getSession(){
    if(partition)return partition;
    partition=session.fromPartition('astrix-web-capture-'+randomUUID(),{cache:false});
    partition.setPermissionCheckHandler(()=>false);
    partition.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    partition.setDevicePermissionHandler(()=>false);
    partition.webRequest.onBeforeRequest((details,callback)=>{
      const mainPage=details.resourceType==='mainFrame'&&details.url===capturePage;
      const asset=details.resourceType==='image'&&allowedImages.has(details.url);
      callback({cancel:!mainPage&&!asset});
    });
    partition.on('will-download',event=>event.preventDefault());
    return partition;
  }
  return async function renderWebCapture(input,{signal}={}){
    signal?.throwIfAborted();
    if(busy)throw fail('正在捕获另一个网页，请稍后再试',409);
    const data=normalizeCaptureInput(input);
    busy=true;
    allowedImages=new Set(data.images.map(image=>image.dataURL));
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
      allowedImages.clear();
      busy=false;
    }
  };
}

module.exports={createWebCaptureRenderer};
