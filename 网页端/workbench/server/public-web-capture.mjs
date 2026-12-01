import {createHash} from 'node:crypto';
import {lookup as dnsLookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';
import {Transform,Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {checkServerIdentity} from 'node:tls';
import {createBrotliDecompress,createGunzip,createInflate} from 'node:zlib';
import {captureImageAssetFromBytes,maxCaptureImageBytes,maxCaptureImageCount,maxCaptureImagePixels,maxCaptureImageTotalBytes} from './web-capture-images.mjs';
import {staticWebpSize} from './web-capture-webp.cjs';

const MAX_URL_LENGTH=4096;
const MAX_REDIRECTS=4;
const MAX_HTML_BYTES=800*1024;
const MAX_CSS_FILES=4;
const MAX_CSS_BYTES=128*1024;
const MAX_ALL_CSS_BYTES=384*1024;
const MAX_SVG_SOURCE_BYTES=128*1024;
const REQUEST_TIMEOUT_MS=8000;
const REDIRECT_STATUSES=new Set([301,302,303,307,308]);
const RESERVED_SUFFIXES=new Set(['localhost','local','internal','lan','corp','home','onion','test','invalid','example']);
const LEGACY_PRIVATE_HOST_PREFIX=/^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/;
const rasterContentTypes=['image/png','image/jpeg','image/webp'];
const contentTypes={html:['text/html','application/xhtml+xml'],css:['text/css'],image:rasterContentTypes,
  vectorImage:[...rasterContentTypes,'image/svg+xml'],gifImage:[...rasterContentTypes,'image/gif'],
  vectorGifImage:[...rasterContentTypes,'image/gif','image/svg+xml']};
const mimeErrors={html:'该链接未返回 HTML 网页。',css:'该链接未返回 CSS 样式表。',image:'该链接未返回 PNG、JPEG 或 WebP 图片。',
  vectorImage:'该链接未返回 PNG、JPEG、WebP 或 SVG 图像。',gifImage:'该链接未返回 PNG、JPEG、WebP 或 GIF 图像。',
  vectorGifImage:'该链接未返回 PNG、JPEG、WebP、GIF 或 SVG 图像。'};

const restricted=new BlockList();
for(const [address,prefix] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4],
])restricted.addSubnet(address,prefix,'ipv4');
for(const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])restricted.addSubnet(address,prefix,'ipv6');
// Only ordinary global unicast IPv6 addresses are eligible. This also
// excludes mapped/translated IPv4, loopback, link-local and unique-local IPs.
const globalIPv6=new BlockList();
globalIPv6.addSubnet('2000::',3,'ipv6');

function captureError(status,message) {
  return Object.assign(new Error(message),{name:'PublicWebCaptureError',status});
}
function restrictedAddress(){return captureError(400,'只能捕获公开网页，当前链接指向本机、内网或受限地址。');}
function tooLarge(){return captureError(413,'网页资源超过捕获大小限制。');}
function hostOf(url){return url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');}
function isPublicAddress(address) {
  const family=isIP(address);
  if(family===4)return !restricted.check(address,'ipv4');
  return family===6&&globalIPv6.check(address,'ipv6')&&!restricted.check(address,'ipv6');
}
function parseURL(value,base) {
  if(typeof value!=='string')throw captureError(400,'请提供要捕获的网页链接。');
  const input=value.trim();
  if(!input||input.length>MAX_URL_LENGTH||/[\u0000-\u0020\u007f\\]/.test(input))throw captureError(400,'网页链接格式无效。');
  let url;
  try{
    url=base?new URL(input,base):new URL(/^[a-z][a-z\d+.-]*:/i.test(input)?input:'https://'+input);
  }catch{throw captureError(400,'网页链接格式无效。');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port)throw captureError(400,'请使用不含登录信息或自定义端口的 HTTP 或 HTTPS 网页链接。');
  url.hash='';
  const host=hostOf(url),labels=host.split('.');
  if(isIP(host)?!isPublicAddress(host):labels.length<2||labels.some(label=>!label)||RESERVED_SUFFIXES.has(labels.at(-1))||host==='home.arpa'||host.endsWith('.home.arpa')||LEGACY_PRIVATE_HOST_PREFIX.test(host))throw restrictedAddress();
  if(url.href.length>MAX_URL_LENGTH)throw captureError(400,'网页链接格式无效。');
  return url;
}

async function untilAborted(work,signal) {
  signal.throwIfAborted();
  let onAbort;
  try{
    return await Promise.race([work(),new Promise((_,reject)=>{
      onAbort=()=>reject(signal.reason);
      if(signal.aborted)onAbort();
      else signal.addEventListener('abort',onAbort,{once:true});
    })]);
  }finally{if(onAbort)signal.removeEventListener('abort',onAbort);}
}
async function resolveTarget(url,lookup,signal) {
  const host=hostOf(url),family=isIP(host);
  if(family)return {address:host,family};
  // A fully qualified name also prevents OS DNS search suffix expansion.
  const results=await untilAborted(()=>lookup(host+'.',{all:true,verbatim:true}),signal);
  if(!Array.isArray(results)||!results.length)throw captureError(502,'无法解析网页域名。');
  if(results.some(result=>!result||isIP(result.address)!==result.family||!isPublicAddress(result.address)))throw restrictedAddress();
  return results.find(result=>result.family===4)??results[0];
}

function requestResponse(url,target,kind,signal,request) {
  const host=hostOf(url),secure=url.protocol==='https:';
  // The numeric destination eliminates a second DNS lookup on connection.
  // Preserve the original HTTP Host and independently verify TLS identity.
  const options={protocol:url.protocol,hostname:target.address,family:target.family,port:secure?443:80,
    path:url.pathname+url.search,method:'GET',agent:false,signal,maxHeaderSize:16*1024,
    headers:{Host:url.host,Accept:kind==='html'?'text/html, application/xhtml+xml;q=0.9':contentTypes[kind].join(', '),
      'Accept-Encoding':'gzip, br, deflate','User-Agent':'Astrix-WebCapture/1.0'},
    ...(secure?{servername:isIP(host)?'':host,rejectUnauthorized:true,checkServerIdentity:(_peer,cert)=>checkServerIdentity(host,cert)}:{}),
  };
  return untilAborted(()=>new Promise((resolve,reject)=>{
    const req=request(options,resolve);
    req.once('error',reject);
    req.end();
  }),signal);
}

function limitBytes(max,budget) {
  let total=0;
  return new Transform({transform(chunk,_encoding,callback){
    total+=chunk.length;
    const overBudget=budget&&chunk.length>budget.remaining;
    if(budget)budget.remaining=Math.max(0,budget.remaining-chunk.length);
    if(total>max||overBudget)callback(tooLarge());
    else callback(null,chunk);
  }});
}
const decompressors=new Map([['gzip',createGunzip],['br',createBrotliDecompress],['deflate',createInflate]]);
async function readBody(response,kind,maxBytes,signal,budget) {
  const type=String(response.headers['content-type']??'');
  const mime=type.split(';',1)[0].trim().toLowerCase();
  if(!contentTypes[kind].includes(mime)){
    response.destroy();
    throw captureError(415,mimeErrors[kind]);
  }
  if(mime==='image/svg+xml')maxBytes=Math.min(maxBytes,MAX_SVG_SOURCE_BYTES);
  const encoding=String(response.headers['content-encoding']??'identity').trim().toLowerCase();
  if(encoding!=='identity'&&!decompressors.has(encoding)){
    response.destroy();
    throw captureError(415,'该网页使用了暂不支持的响应编码。');
  }
  if(Number(response.headers['content-length'])>maxBytes){response.destroy();throw tooLarge();}
  const chunks=[],sink=new Writable({write(chunk,_encoding,callback){chunks.push(chunk);callback();}});
  const decode=decompressors.get(encoding);
  const readers=decode?[limitBytes(maxBytes),decode(),limitBytes(maxBytes,budget)]:[limitBytes(maxBytes,budget)];
  await pipeline(response,...readers,sink,{signal});
  const body=Buffer.concat(chunks);
  if(kind!=='html'&&kind!=='css')return {bytes:body,contentType:mime};
  const charset=type.match(/;\s*charset\s*=\s*["']?([a-z\d._:-]+)/i)?.[1];
  let decoder;
  try{decoder=new TextDecoder(charset);}catch{decoder=new TextDecoder();}
  return {text:decoder.decode(body)};
}

export function createPublicWebCapture({lookup=dnsLookup,request=optionsRequest,timeoutMs=REQUEST_TIMEOUT_MS}={}) {
  async function download(url,{kind,maxBytes,signal,origin,budget}) {
    let target=url;
    for(let redirects=0;redirects<=MAX_REDIRECTS;redirects++){
      if(origin&&target.origin!==origin)throw captureError(400,'网页资源必须与网页同源。');
      signal.throwIfAborted();
      const address=await resolveTarget(target,lookup,signal);
      const response=await requestResponse(target,address,kind,signal,request);
      if(REDIRECT_STATUSES.has(response.statusCode)){
        const location=response.headers.location;
        response.destroy();
        if(redirects===MAX_REDIRECTS||typeof location!=='string'||!location)throw captureError(502,'网页重定向过多或目标地址无效。');
        const next=parseURL(location,target);
        if(target.protocol==='https:'&&next.protocol!=='https:')throw captureError(400,'网页重定向到了不安全的 HTTP 链接。');
        target=next;
        continue;
      }
      if(!(response.statusCode>=200&&response.statusCode<300)){response.destroy();throw captureError(502,'网页暂不可读取，请确认链接可公开访问。');}
      return {url:target.href,...await readBody(response,kind,maxBytes,signal,budget)};
    }
  }
  return {
    async fetchCaptureDocument(value,{signal}={}){
      signal?.throwIfAborted();
      const url=parseURL(value),deadline=AbortSignal.timeout(timeoutMs);
      try{
        const page=await download(url,{kind:'html',maxBytes:MAX_HTML_BYTES,signal:signal?AbortSignal.any([signal,deadline]):deadline});
        if(!page.text.trim())throw captureError(422,'网页没有可捕获的 HTML 内容。');
        return {url:page.url,html:page.text};
      }catch(error){
        signal?.throwIfAborted();
        if(deadline.aborted)throw captureError(504,'网页读取超时，请稍后重试。');
        if(error?.name==='PublicWebCaptureError')throw error;
        throw captureError(502,'暂时无法读取该网页，请检查链接后重试。');
      }
    },
    async fetchCaptureStylesheets(pageUrl,urls,{signal}={}){
      signal?.throwIfAborted();
      const page=parseURL(pageUrl);
      if(!Array.isArray(urls))throw captureError(400,'样式表链接格式无效。');
      const deadline=AbortSignal.timeout(timeoutMs),scope=signal?AbortSignal.any([signal,deadline]):deadline;
      const stylesheets=[],budget={remaining:MAX_ALL_CSS_BYTES};
      for(const value of urls.slice(0,MAX_CSS_FILES)){
        if(!budget.remaining||scope.aborted)break;
        try{
          const url=parseURL(value,page);
          const sheet=await download(url,{kind:'css',maxBytes:MAX_CSS_BYTES,origin:page.origin,signal:scope,budget});
          // Preserve the link's cascade position and resolve relative assets
          // against the final stylesheet URL after a same-origin redirect.
          stylesheets.push({url:url.href,css:sheet.text,...(sheet.url!==url.href&&{baseUrl:sheet.url})});
        }catch{signal?.throwIfAborted();}
      }
      signal?.throwIfAborted();
      return {stylesheets,skipped:urls.length-stylesheets.length};
    },
    async fetchCaptureImages(pageUrl,urls,{signal,includeVectors=false,includeGif=false}={}){
      signal?.throwIfAborted();
      const page=parseURL(pageUrl);
      if(!Array.isArray(urls))throw captureError(400,'图片链接格式无效。');
      if(typeof includeVectors!=='boolean')throw captureError(400,'网页矢量选项无效。');
      if(typeof includeGif!=='boolean')throw captureError(400,'网页 GIF 选项无效。');
      const kind=includeVectors?(includeGif?'vectorGifImage':'vectorImage'):(includeGif?'gifImage':'image');
      const deadline=AbortSignal.timeout(timeoutMs),scope=signal?AbortSignal.any([signal,deadline]):deadline;
      const images=[],seen=new Set(),budget={remaining:maxCaptureImageTotalBytes};
      let pixels=0;
      for(const value of urls.slice(0,maxCaptureImageCount)){
        if(!budget.remaining||!includeVectors&&pixels>=maxCaptureImagePixels||scope.aborted)break;
        try{
          const url=parseURL(value,page);
          if((page.protocol==='https:'&&url.protocol!=='https:')||seen.has(url.href))continue;
          seen.add(url.href);
          // A public CDN can serve an image declared by the page. Each hop
          // still uses the anonymous, DNS-checked numeric connection.
          const {bytes,contentType}=await download(url,{kind,maxBytes:maxCaptureImageBytes,signal:scope,budget});
          if(contentType==='image/svg+xml'){
            const vectorSource=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
            if(!vectorSource.trim()||/<!(?:DOCTYPE|ENTITY)\b/i.test(vectorSource)||vectorSource.includes('\0'))continue;
            images.push({url:url.href,vectorSource});
            continue;
          }
          const webp=contentType==='image/webp';
          const dimensions=webp?staticWebpSize(bytes):null;
          if(webp&&!dimensions)continue;
          const asset=webp?{...dimensions,contentType,id:createHash('sha256').update(bytes).digest('hex'),base64:bytes.toString('base64')}:
            captureImageAssetFromBytes(bytes,contentType);
          const size=asset.width*asset.height;
          if(size>maxCaptureImagePixels-pixels)continue;
          pixels+=size;
          images.push({url:url.href,...asset});
        }catch{signal?.throwIfAborted();}
      }
      signal?.throwIfAborted();
      return {images,skipped:urls.length-images.length};
    },
  };
}

function optionsRequest(options,onResponse) {
  return (options.protocol==='https:'?httpsRequest:httpRequest)(options,onResponse);
}

export const {fetchCaptureDocument,fetchCaptureStylesheets,fetchCaptureImages}=createPublicWebCapture();
