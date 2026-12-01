import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import test from 'node:test';
import * as zlib from 'node:zlib';
import {createPublicWebCapture} from '../../../网页端/workbench/server/public-web-capture.mjs';
import {normalizeCaptureImageAsset} from '../../../网页端/workbench/server/web-capture-images.mjs';
import {gifSize} from '../../../网页端/workbench/server/web-capture-gif.cjs';
import {staticWebpSize} from '../../../网页端/workbench/server/web-capture-webp.cjs';

const {brotliCompressSync,deflateSync,gzipSync}=zlib;

const PUBLIC_IPV4={address:'93.184.216.34',family:4};
const PUBLIC_IPV6={address:'2606:4700::1111',family:6};
const PRIVATE_IPV4={address:'10.24.30.40',family:4};
const PAGE_URL='https://capture.example.org/base/index.html';
const markup='<main>测试设计</main>';
const PNG=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
const GIF=Buffer.from('R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=','base64');
const ANIMATED_GIF=Buffer.from('R0lGODlhBgAEAIEAAMMfFgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCQABACwAAAAABgAEAAAIDAADABhIsKDBgwMDAgAh+QQJEwABACwAAAAABgAEAIEeeNwAAAAAAAAAAAAIDAADABhIsKDBgwMDAgA7','base64');
const WEBP=Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoHAAUAAUAmJaACdAFAAAD+72SRV6vMq//DlP/8OU//w5T/hfwAAA==','base64');
const TRANSPARENT_WEBP=Buffer.from('UklGRlgAAABXRUJQVlA4WAoAAAAQAAAABwAABQAAQUxQSA8AAAABB1DAiAgABOF/20RE/0MAVlA4ICIAAABwAQCdASoIAAYAAUAmJZQCdAFAAAD+/DeG0iEGIwzrAAAA','base64');
const LOSSLESS_WEBP=Buffer.from('UklGRlQAAABXRUJQVlA4TEgAAAAvP8AIAA/wkuEvULwIbv4DDwwi2WpzdBlIBWmRhIAO6YmAiP5PAP+bWmvNQ14C1KVB2xVxTx1te+65uKeO2BPUHchLgLR4/hM=','base64');
const response=(data,headers={},statusCode=200)=>Object.assign(Readable.from([Buffer.from(data)]),{headers,statusCode});
const html=(data=markup,headers={})=>response(data,{'content-type':'text/html; charset=UTF-8',...headers});
const css=(data,headers={})=>response(data,{'content-type':'text/css',...headers});
const raster=(data=PNG,headers={})=>response(data,{'content-type':'image/png',...headers});
const redirect=(location,headers={})=>response('',{...headers,location},302);
const privateDestination=error=>error.status===400&&error.message.includes('内网');
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

function pngChunk(type,data){
  const chunk=Buffer.alloc(data.length+12);
  chunk.writeUInt32BE(data.length,0);
  chunk.write(type,4,'ascii');
  data.copy(chunk,8);
  if(zlib.crc32)chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4,-4)),chunk.length-4);
  return chunk;
}
function syntheticPng(width,height,{animated=false}={}){
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width,0);header.writeUInt32BE(height,4);header[8]=1;
  const pixels=Buffer.alloc(height*(1+Math.ceil(width/8)));
  return Buffer.concat([PNG.subarray(0,8),pngChunk('IHDR',header),
    ...(animated?[pngChunk('acTL',Buffer.from([0,0,0,2,0,0,0,0]))]:[]),
    pngChunk('IDAT',deflateSync(pixels)),pngChunk('IEND',Buffer.alloc(0))]);
}

function webpChunk(type,bytes){
  const chunk=Buffer.alloc(8+bytes.length+(bytes.length&1));
  chunk.write(type,0,'ascii');
  chunk.writeUInt32LE(bytes.length,4);
  bytes.copy(chunk,8);
  return chunk;
}

function webpContainer(...chunks){
  const bytes=Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP','latin1'),...chunks]);
  bytes.writeUInt32LE(bytes.length-8,4);
  return bytes;
}

function webpCanvas(width,height,flags=0){
  const canvas=Buffer.alloc(10);
  canvas[0]=flags;
  canvas.writeUIntLE(width-1,4,3);
  canvas.writeUIntLE(height-1,7,3);
  return webpChunk('VP8X',canvas);
}

function fixture({dns={},routes={},lookup,timeoutMs}={}) {
  const lookups=[],requests=[];
  const service=createPublicWebCapture({timeoutMs,
    lookup:lookup??(async(host,options)=>{
      lookups.push({host,options});
      return dns[host]??[PUBLIC_IPV4];
    }),
    request(options,receive){
      requests.push(options);
      const req=new EventEmitter();
      req.end=()=>queueMicrotask(()=>{
        const handler=routes[options.headers.Host+options.path];
        if(handler)receive(handler());
        else req.emit('error',new Error('Unconfigured fixture URL'));
      });
      return req;
    },
  });
  return {...service,lookups,requests};
}

test('uses only a vetted numeric destination and preserves Host and verified TLS identity',async()=>{
  const f=fixture({dns:{'capture.example.org.':[PUBLIC_IPV6,PUBLIC_IPV4]},routes:{'capture.example.org/base/index.html?lang=zh':()=>html(gzipSync(markup),{'content-encoding':'gzip'})}});
  assert.deepEqual(await f.fetchCaptureDocument(PAGE_URL+'?lang=zh#section'),{url:PAGE_URL+'?lang=zh',html:markup});
  assert.deepEqual(f.lookups,[{host:'capture.example.org.',options:{all:true,verbatim:true}}]);
  const [request]=f.requests;
  assert.equal(request.hostname,PUBLIC_IPV4.address);assert.equal(request.family,4);assert.equal(request.port,443);
  assert.equal(request.agent,false);assert.equal(request.headers.Host,'capture.example.org');assert.equal(request.servername,'capture.example.org');
  assert.equal(request.rejectUnauthorized,true);
  assert.equal(request.checkServerIdentity('ignored',{subjectaltname:'DNS:capture.example.org'}),undefined);
  assert.equal(request.checkServerIdentity('ignored',{subjectaltname:'DNS:other.example.org'}).code,'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.deepEqual(Object.keys(request.headers).sort(),['Accept','Accept-Encoding','Host','User-Agent']);
});

test('rejects reserved hosts, restricted literals, credentials and mixed DNS before connecting',async()=>{
  const f=fixture({dns:{'capture.example.org.':[PUBLIC_IPV4,PRIVATE_IPV4],'ipv6.example.org.':[PUBLIC_IPV6,{address:'fd00::1',family:6}]}});
  for(const url of ['https://localhost/','https://127.0.0.1/','https://10.example.org/','https://service.internal/',
    'https://192.0.2.1/','https://[::ffff:7f00:1]/','https://[2001:db8::4]/',PAGE_URL,'https://ipv6.example.org/']){
    await assert.rejects(f.fetchCaptureDocument(url),privateDestination);
  }
  for(const url of ['file:///tmp/capture.html','https://user:pass@capture.example.org/','https://capture.example.org:8080/']){
    await assert.rejects(f.fetchCaptureDocument(url),error=>error.status===400);
  }
  assert.equal(f.requests.length,0);
  assert.equal(f.lookups.length,2);
});

test('rechecks every redirect destination and rejects downgrade before any following request',async()=>{
  const f=fixture({dns:{'blocked.example.org.':[PRIVATE_IPV4],'moved.example.org.':[PUBLIC_IPV6]},routes:{
    'capture.example.org/base/index.html':()=>redirect('https://moved.example.org/final#discard'),
    'moved.example.org/final':()=>html(),
    'capture.example.org/denied':()=>redirect('https://blocked.example.org/omitted'),
    'capture.example.org/downgrade':()=>redirect('http://moved.example.org/final'),
    'capture.example.org/loop':()=>redirect('/loop'),
  }});
  assert.deepEqual(await f.fetchCaptureDocument(PAGE_URL),{url:'https://moved.example.org/final',html:markup});
  assert.deepEqual(f.requests.map(request=>request.hostname),[PUBLIC_IPV4.address,PUBLIC_IPV6.address]);
  await assert.rejects(f.fetchCaptureDocument('https://capture.example.org/denied'),privateDestination);
  await assert.rejects(f.fetchCaptureDocument('https://capture.example.org/downgrade'),error=>error.status===400&&/重定向/.test(error.message));
  assert.equal(f.requests.length,4);
  assert.deepEqual(f.lookups.map(item=>item.host),['capture.example.org.','moved.example.org.','capture.example.org.','blocked.example.org.','capture.example.org.']);
  await assert.rejects(f.fetchCaptureDocument('https://capture.example.org/loop'),error=>error.status===502&&/重定向/.test(error.message));
  assert.equal(f.requests.length,9,'limits the loop to the initial request and four redirects');
});

test('honors the overall timeout and caller cancellation during DNS',async()=>{
  const stalled=()=>new Promise(()=>{});
  const controller=new AbortController();
  const aborted=fixture({lookup:stalled});
  const outcome=aborted.fetchCaptureDocument(PAGE_URL,{signal:controller.signal});
  controller.abort();
  await assert.rejects(outcome,error=>error.name==='AbortError');
  assert.equal(aborted.requests.length,0);
  const timed=fixture({lookup:stalled,timeoutMs:10});
  const keepAlive=setTimeout(()=>{},1000);
  try{await assert.rejects(timed.fetchCaptureDocument(PAGE_URL),error=>error.status===504);}
  finally{clearTimeout(keepAlive);}
  assert.equal(timed.requests.length,0);
});

test('rechecks the same hostname on a redirect before using a new address',async()=>{
  let checked=0;
  const f=fixture({lookup:async()=>++checked===1?[PUBLIC_IPV4]:[PRIVATE_IPV4],routes:{
    'capture.example.org/base/index.html':()=>redirect('/other'),
  }});
  await assert.rejects(f.fetchCaptureDocument(PAGE_URL),privateDestination);
  assert.equal(checked,2);assert.equal(f.requests.length,1);
});

test('limits wire and decoded bytes and validates MIME and compression',async()=>{
  const max=800*1024;
  const f=fixture({routes:{
    'capture.example.org/br':()=>html(brotliCompressSync(markup),{'content-encoding':'br'}),
    'capture.example.org/declared-too-big':()=>html('',{'content-length':max+1}),
    'capture.example.org/stream-too-big':()=>html(Buffer.alloc(max+1,65)),
    'capture.example.org/expanded-too-big':()=>html(gzipSync(Buffer.alloc(max+1,65)),{'content-encoding':'gzip'}),
    'capture.example.org/mime':()=>response(markup,{'content-type':'application/octet-stream'}),
    'capture.example.org/encoding':()=>html(markup,{'content-encoding':'unknown'}),
  }});
  assert.equal((await f.fetchCaptureDocument('https://capture.example.org/br')).html,markup);
  for(const key of ['declared-too-big','stream-too-big','expanded-too-big']){
    await assert.rejects(f.fetchCaptureDocument('https://capture.example.org/'+key),error=>error.status===413);
  }
  for(const key of ['mime','encoding'])await assert.rejects(f.fetchCaptureDocument('https://capture.example.org/'+key),error=>error.status===415);
});

test('CSS uses only exact-origin destinations and rejects redirects off the final page origin',async()=>{
  const stylesheet='main{background-image:url(https://cdn.example.net/hero.png)}.relative{background-image:url(tiles/cover.png)}';
  const f=fixture({routes:{
    'capture.example.org/base/style.css':()=>redirect('/styles/main.css'),
    'capture.example.org/styles/main.css':()=>css(stylesheet),
    'capture.example.org/other.css':()=>redirect('https://other.example.org/style.css'),
  }});
  const result=await f.fetchCaptureStylesheets(PAGE_URL,['style.css','https://other.example.org/skip.css','/other.css','http://capture.example.org/skip.css','ignored.css']);
  assert.deepEqual(result,{stylesheets:[{url:'https://capture.example.org/base/style.css',css:stylesheet,
    baseUrl:'https://capture.example.org/styles/main.css'}],skipped:4});
  assert.deepEqual(f.requests.map(request=>[request.headers.Host,request.path,request.headers.Accept]),[
    ['capture.example.org','/base/style.css','text/css'],['capture.example.org','/styles/main.css','text/css'],['capture.example.org','/other.css','text/css'],
  ]);
  assert.ok(f.lookups.every(item=>item.host==='capture.example.org.'));
  assert.deepEqual(await f.fetchCaptureStylesheets(PAGE_URL,['/styles/main.css']),
    {stylesheets:[{url:'https://capture.example.org/styles/main.css',css:stylesheet}],skipped:0});
});

test('CSS enforces the four-file cap and per-file and total decompressed size budgets',async()=>{
  const limit=128*1024;
  const source=gzipSync(Buffer.alloc(limit,65));
  let requestedOversized=false;
  const f=fixture({routes:{
    'capture.example.org/too-large.css':()=>{requestedOversized=true;return css(gzipSync(Buffer.alloc(limit+1,65)),{'content-encoding':'gzip'});},
    ...Object.fromEntries([1,2,3,4].map(number=>['capture.example.org/'+number+'.css',()=>css(source,{'content-encoding':'gzip'})])),
  }});
  const result=await f.fetchCaptureStylesheets(PAGE_URL,['/1.css','/2.css','/3.css','/4.css','/too-large.css']);
  assert.equal(result.stylesheets.length,3);assert.equal(result.skipped,2);
  assert.ok(result.stylesheets.every(sheet=>sheet.css.length===limit));
  assert.equal(f.requests.length,3);assert.equal(requestedOversized,false);
  const oversized=await f.fetchCaptureStylesheets(PAGE_URL,['/too-large.css']);
  assert.deepEqual(oversized,{stylesheets:[],skipped:1});
  const partial=await f.fetchCaptureStylesheets(PAGE_URL,['/too-large.css','/1.css','/2.css','/3.css']);
  assert.equal(partial.stylesheets.length,1,'bytes consumed by the rejected stylesheet count toward the total');
  assert.equal(partial.skipped,3);
});

test('public CDN rasters use pinned anonymous transport and retain their declared image URL',async()=>{
  const f=fixture({dns:{'cdn.example.net.':[PUBLIC_IPV6]},routes:{
    'capture.example.org/base/card.png?v=2':()=>redirect('https://cdn.example.net/assets/card.png',{'set-cookie':'fixture-ignored'}),
    'cdn.example.net/assets/card.png':()=>raster(gzipSync(PNG),{'content-encoding':'gzip'}),
    'static.example.net/icon.png':()=>raster(),
    'cdn.example.net/fourth.png':()=>raster(),
    'cdn.example.net/not-a-raster.png':()=>html(),
  }});
  const result=await f.fetchCaptureImages(PAGE_URL,['card.png?v=2#asset','//static.example.net/icon.png',
    'https://cdn.example.net/not-a-raster.png','card.png?v=2','https://cdn.example.net/fourth.png']);
  const image={id:sha256(PNG),contentType:'image/png',width:1,height:1,base64:PNG.toString('base64')};
  assert.deepEqual(result,{images:[{url:'https://capture.example.org/base/card.png?v=2',...image},
    {url:'https://static.example.net/icon.png',...image}],skipped:3});
  assert.deepEqual(normalizeCaptureImageAsset(result.images[0]),image);
  assert.deepEqual(f.requests.map(request=>[request.hostname,request.headers.Host,request.path]),[
    [PUBLIC_IPV4.address,'capture.example.org','/base/card.png?v=2'],
    [PUBLIC_IPV6.address,'cdn.example.net','/assets/card.png'],
    [PUBLIC_IPV4.address,'static.example.net','/icon.png'],
    [PUBLIC_IPV6.address,'cdn.example.net','/not-a-raster.png'],
  ]);
  for(const request of f.requests){
    assert.equal(request.agent,false);
    assert.equal(request.headers.Accept,'image/png, image/jpeg, image/webp');
    assert.equal(request.servername,request.headers.Host);
    assert.deepEqual(Object.keys(request.headers).sort(),['Accept','Accept-Encoding','Host','User-Agent']);
  }
});

test('static WebP validates real VP8, transparent VP8X and VP8L fixtures',()=>{
  assert.deepEqual(staticWebpSize(WEBP),{width:7,height:5});
  assert.deepEqual(staticWebpSize(TRANSPARENT_WEBP),{width:8,height:6});
  assert.deepEqual(staticWebpSize(LOSSLESS_WEBP),{width:64,height:36});
  const exif=webpChunk('EXIF',Buffer.from('bounded metadata'));
  const withMetadata=webpContainer(webpCanvas(7,5,0x08),WEBP.subarray(12),exif);
  assert.deepEqual(staticWebpSize(withMetadata),{width:7,height:5});
  const malformedPadding=webpChunk('EXIF',Buffer.from([1]));
  malformedPadding[9]=1;
  assert.equal(staticWebpSize(webpContainer(webpCanvas(7,5,0x08),WEBP.subarray(12),malformedPadding)),null);
});

test('static WebP rejects incomplete, animated, nested and inconsistent containers',()=>{
  const change=(bytes,edit)=>{
    const copy=Buffer.from(bytes);
    edit(copy);
    return copy;
  };
  const coded=WEBP.subarray(12),canvas=webpCanvas(7,5);
  const invalid=[
    PNG,
    WEBP.subarray(0,-1),
    Buffer.concat([WEBP,Buffer.alloc(2)]),
    webpContainer(coded,Buffer.alloc(2)),
    change(WEBP,bytes=>bytes.writeUInt32LE(0xffffffff,16)),
    change(WEBP,bytes=>bytes.writeUIntLE(0xfffff0,20,3)),
    change(WEBP,bytes=>bytes.writeUInt16LE(4097,26)),
    change(WEBP,bytes=>bytes.writeUInt16LE(0,28)),
    change(LOSSLESS_WEBP,bytes=>bytes[24]|=0x20),
    webpContainer(webpCanvas(7,5,0x02),coded),
    webpContainer(webpCanvas(7,5,0x80),coded),
    webpContainer(webpCanvas(8,5),coded),
    webpContainer(webpCanvas(4097,5),coded),
    webpContainer(webpCanvas(7,5,0x20),coded),
    webpContainer(canvas,coded,webpChunk('ANIM',Buffer.alloc(6))),
    webpContainer(canvas,coded,webpChunk('ANMF',Buffer.alloc(16))),
    webpContainer(canvas,coded,webpChunk('LIST',WEBP)),
    webpContainer(canvas,coded,webpChunk('RIFF',WEBP)),
    webpContainer(canvas,coded,LOSSLESS_WEBP.subarray(12)),
    webpContainer(webpCanvas(7,5,0x10),webpChunk('ALPH',Buffer.from([0,255])),coded),
    webpContainer(webpCanvas(7,5,0x10),coded,webpChunk('ALPH',Buffer.alloc(36))),
  ];
  for(const bytes of invalid)assert.equal(staticWebpSize(bytes),null);
});

test('public WebP capture verifies static bytes and leaves Figma raster input unchanged',async()=>{
  const webp=value=>response(value,{'content-type':'image/webp'});
  const f=fixture({routes:{
    'cdn.example.net/icon.webp':()=>webp(TRANSPARENT_WEBP),
    'cdn.example.net/animated.webp':()=>webp(webpContainer(webpCanvas(7,5,0x02),WEBP.subarray(12))),
    'cdn.example.net/masquerading.webp':()=>webp(PNG),
    'cdn.example.net/private.webp':()=>redirect('https://127.0.0.1/image.webp'),
  }});
  const cdn='https://cdn.example.net/';
  const names=['icon.webp','animated.webp','masquerading.webp','private.webp'];
  const result=await f.fetchCaptureImages(PAGE_URL,names.map(name=>cdn+name));
  const expected={url:cdn+'icon.webp',id:sha256(TRANSPARENT_WEBP),contentType:'image/webp',
    width:8,height:6,base64:TRANSPARENT_WEBP.toString('base64')};
  assert.deepEqual(result,{images:[expected],skipped:3});
  assert.throws(()=>normalizeCaptureImageAsset(expected),error=>error.status===415);
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,[expected.url],{includeVectors:true}),{images:[expected],skipped:0});
  assert.ok(f.requests.every(request=>request.headers.Host==='cdn.example.net'&&request.hostname===PUBLIC_IPV4.address));
});

test('GIF verifies both versions, animation, palettes and bounded LZW frame geometry',()=>{
  const change=(bytes,edit)=>{
    const copy=Buffer.from(bytes);
    edit(copy);
    return copy;
  };
  const frame=GIF.subarray(19,-1),trailer=GIF.subarray(-1);
  const legacy=change(GIF,bytes=>bytes.write('GIF87a'));
  const padded=Buffer.concat([GIF.subarray(0,29),Buffer.from([7,4,128,0,129,0,0,0x3b])]);
  const paddedPartialByte=Buffer.concat([GIF.subarray(0,30),Buffer.from([3,0x44,1,0,0,0x3b])]);
  const frameArray=count=>Buffer.concat([GIF.subarray(0,19),...Array(count).fill(frame),trailer]);
  assert.deepEqual(gifSize(legacy),{width:1,height:1});
  assert.deepEqual(gifSize(ANIMATED_GIF),{width:6,height:4});
  assert.deepEqual(gifSize(padded),{width:1,height:1});
  assert.deepEqual(gifSize(paddedPartialByte),{width:1,height:1});
  assert.deepEqual(gifSize(frameArray(240)),{width:1,height:1});
  const invalid=[
    GIF.subarray(0,-1),
    Buffer.concat([GIF,Buffer.of(0)]),
    Buffer.concat([GIF.subarray(0,-1),GIF]),
    Buffer.concat([GIF.subarray(0,19),trailer]),
    Buffer.concat([GIF.subarray(0,19),GIF.subarray(19),Buffer.alloc(512*1024)]),
    change(GIF,bytes=>bytes.writeUInt16LE(4097,6)),
    change(GIF,bytes=>bytes[10]=0), // Missing global and local palettes.
    change(GIF,bytes=>bytes.writeUInt16LE(1,20)), // Frame outside the canvas.
    change(GIF,bytes=>{bytes.writeUInt16LE(2,6);bytes.writeUInt16LE(2,24);}), // LZW underfills the declared width.
    change(GIF,bytes=>bytes[31]=0x54), // Palette index 2 is absent.
    change(GIF,bytes=>bytes[32]=0), // Missing LZW stop code.
    change(GIF,bytes=>bytes[30]=255), // Truncated sub-block.
    change(padded,bytes=>bytes[34]=0xfc), // Non-padding bytes after the stop code.
    change(ANIMATED_GIF,bytes=>bytes[27]=10), // Truncated application header.
    change(ANIMATED_GIF,bytes=>bytes[51]=1), // Missing graphics control terminator.
    change(ANIMATED_GIF,bytes=>bytes[50]=4), // Out-of-range transparent index.
    change(frameArray(2),bytes=>{bytes.writeUInt16LE(4096,6);bytes.writeUInt16LE(4096,8);}),
    frameArray(241),
  ];
  for(const [index,bytes] of invalid.entries())assert.equal(gifSize(bytes),null,`invalid GIF ${index}`);
});

test('public GIF capture is opt-in and preserves the original animated file for Figma',async()=>{
  const gif=value=>response(value,{'content-type':'image/gif'});
  const f=fixture({routes:{
    'capture.example.org/base/motion.gif':()=>gif(ANIMATED_GIF),
    'cdn.example.net/bad.gif':()=>gif(PNG),
    'cdn.example.net/private.gif':()=>redirect('https://127.0.0.1/motion.gif'),
    'cdn.example.net/icon.svg':()=>response('<svg/>',{'content-type':'image/svg+xml'}),
  }});
  const result={url:'https://capture.example.org/base/motion.gif',id:sha256(ANIMATED_GIF),contentType:'image/gif',
    width:6,height:4,base64:ANIMATED_GIF.toString('base64')};
  for(const options of [{},{includeVectors:true}]){
    assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,['motion.gif'],options),{images:[],skipped:1});
    assert.doesNotMatch(f.requests.at(-1).headers.Accept,/image\/gif/);
  }
  await assert.rejects(f.fetchCaptureImages(PAGE_URL,['motion.gif'],{includeGif:'true'}),{status:400});
  const urls=['motion.gif','https://cdn.example.net/bad.gif','https://cdn.example.net/private.gif'];
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,urls,{includeGif:true}),{images:[result],skipped:2});
  assert.equal(f.requests.at(-1).headers.Accept,'image/png, image/jpeg, image/webp, image/gif');
  const vectorUrl='https://cdn.example.net/icon.svg';
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,['motion.gif',vectorUrl],{includeGif:true,includeVectors:true}),{
    images:[result,{url:vectorUrl,vectorSource:'<svg/>'}],skipped:0,
  });
  assert.equal(f.requests.at(-1).headers.Accept,'image/png, image/jpeg, image/webp, image/gif, image/svg+xml');
  const {url:_url,...normalized}=result;
  assert.deepEqual(normalizeCaptureImageAsset(result),normalized);
  assert.throws(()=>normalizeCaptureImageAsset({...result,width:7}),{status:400});
});

test('CDN images reject insecure, local and private destinations including redirect hops',async()=>{
  const f=fixture({dns:{'private.example.net.':[PUBLIC_IPV4,PRIVATE_IPV4],'local.example.net.':[{address:'::1',family:6}]},routes:{
    'cdn.example.net/redirect-private.png':()=>redirect('https://local.example.net/cache.png'),
    'cdn.example.net/redirect-http.png':()=>redirect('http://static.example.net/icon.png'),
    'static.example.net/icon.png':()=>raster(),
  }});
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,[
    'https://private.example.net/image.png','https://cdn.example.net/redirect-private.png',
    'https://cdn.example.net/redirect-http.png','http://static.example.net/icon.png',
  ]),{images:[],skipped:4});
  assert.deepEqual(f.requests.map(request=>request.path),['/redirect-private.png','/redirect-http.png']);
  assert.deepEqual(f.lookups.map(({host})=>host),[
    'private.example.net.','cdn.example.net.','local.example.net.','cdn.example.net.',
  ]);
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,[
    'https://localhost/image.png','https://[::ffff:7f00:1]/cache.png',
    'https://key@static.example.net/icon.png','https://static.example.net:8080/icon.png',
  ]),{images:[],skipped:4});
  assert.equal(f.requests.length,2);
  assert.equal((await f.fetchCaptureImages('http://capture.example.org/index.html',['http://static.example.net/icon.png'])).images.length,1);
  assert.equal(f.requests.at(-1).port,80);
});

test('explicit SVG retrieval preserves public URL and bytes without parsing externally linked content',async()=>{
  const safe='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5 5"><path d="M0 0L1 1"/></svg>';
  const svg=value=>response(value,{'content-type':'image/svg+xml; charset=utf-8'});
  const f=fixture({routes:{
    'cdn.example.net/icon.svg':()=>svg(safe),
    'cdn.example.net/dtd.svg':()=>svg('<!DOCTYPE svg>'+safe),
    'cdn.example.net/large.svg':()=>svg(' '.repeat(129*1024)+safe),
    'cdn.example.net/private.svg':()=>redirect('https://127.0.0.1/image.svg'),
  }});
  const base='https://cdn.example.net/';
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,[base+'icon.svg']),{images:[],skipped:1});
  const result=await f.fetchCaptureImages(PAGE_URL,['icon.svg','dtd.svg','large.svg','private.svg'].map(name=>base+name),{includeVectors:true});
  assert.deepEqual(result,{images:[{url:base+'icon.svg',vectorSource:safe}],skipped:3});
  assert.equal(f.requests.at(-1).headers.Accept,'image/png, image/jpeg, image/webp, image/svg+xml');
  assert.ok(f.requests.every(request=>request.headers.Host==='cdn.example.net'&&request.hostname===PUBLIC_IPV4.address));
});

test('CDN image redirects recheck DNS and enforce the shared capture deadline',async()=>{
  let lookups=0;
  const f=fixture({lookup:async()=>++lookups===1?[PUBLIC_IPV4]:[PRIVATE_IPV4],routes:{
    'cdn.example.net/image.png':()=>redirect('/moved.png'),
  }});
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,['https://cdn.example.net/image.png']),{images:[],skipped:1});
  assert.equal(lookups,2);
  assert.equal(f.requests.length,1);

  const dnsRequests=[];
  const timed=fixture({timeoutMs:10,lookup:host=>{
    dnsRequests.push(host);
    return new Promise(()=>{});
  }});
  const keepAlive=setTimeout(()=>{},1000);
  try{
    assert.deepEqual(await timed.fetchCaptureImages(PAGE_URL,['https://cdn.example.net/slow.png','/skipped.png']),{images:[],skipped:2});
  }finally{clearTimeout(keepAlive);}
  assert.deepEqual(dnsRequests,['cdn.example.net.']);
  assert.equal(timed.requests.length,0);
});

test('image fetching rejects restricted DNS answers and caller cancellation before making any request',async()=>{
  const f=fixture({dns:{'capture.example.org.':[PUBLIC_IPV4,PRIVATE_IPV4]}});
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,['/image.png']),{images:[],skipped:1});
  assert.equal(f.requests.length,0);
  const pending=fixture({lookup:()=>new Promise(()=>{})});
  const controller=new AbortController();
  const reading=pending.fetchCaptureImages(PAGE_URL,['/image.png'],{signal:controller.signal});
  controller.abort();
  await assert.rejects(reading,error=>error.name==='AbortError');
  assert.equal(pending.requests.length,0);
});

test('skips MIME mismatches, large decoded bodies and images over the aggregate pixel limit',async()=>{
  const large=syntheticPng(4096,3072),second=syntheticPng(4096,1025),huge=syntheticPng(4097,1);
  const f=fixture({routes:{
    'capture.example.org/large.png':()=>raster(large),
    'capture.example.org/second.png':()=>raster(second),
    'capture.example.org/normal.png':()=>raster(),
    'capture.example.org/huge.png':()=>raster(huge),
    'capture.example.org/expanded.png':()=>raster(gzipSync(Buffer.alloc(512*1024+1)),{'content-encoding':'gzip'}),
    'capture.example.org/wrong.png':()=>raster(PNG,{'content-type':'image/jpeg'}),
    'capture.example.org/vector.svg':()=>raster('<svg/>',{'content-type':'image/svg+xml'}),
  }});
  const first=await f.fetchCaptureImages(PAGE_URL,['/large.png','/second.png','/normal.png','/huge.png']);
  assert.deepEqual(first.images.map(({width,height})=>[width,height]),[[4096,3072],[1,1]]);
  assert.equal(first.skipped,2);
  assert.deepEqual(await f.fetchCaptureImages(PAGE_URL,['/expanded.png','/wrong.png','/vector.svg']),{images:[],skipped:3});
});

test('asset normalization verifies actual bytes, hashes, dimensions, MIME and canonical base64',()=>{
  // The same small 3×2 baseline JPEG used to exercise the chat image reader.
  const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIABIIv/2Q==','base64');;
  const asset=(bytes,contentType,width,height)=>({id:sha256(bytes),contentType,width,height,base64:bytes.toString('base64')});
  const valid=asset(jpeg,'image/jpeg',3,2);
  assert.deepEqual(normalizeCaptureImageAsset({...valid,url:'https://capture.example.org/photo.jpg'}),valid);
  for(const invalid of [{...valid,base64:valid.base64.trimEnd()+'\n'},
    {...valid,base64:valid.base64.replace(/=+$/,'')},{...valid,id:valid.id.toUpperCase()},
    {...valid,id:'0'.repeat(64)},{...valid,width:2},{...valid,contentType:'image/png'}]){
    assert.throws(()=>normalizeCaptureImageAsset(invalid),error=>[400,415].includes(error.status));
  }
  const invalidPng=Buffer.from(PNG);invalidPng[50]^=1;
  if(zlib.crc32)assert.throws(()=>normalizeCaptureImageAsset(asset(invalidPng,'image/png',1,1)),error=>error.status===415);
  assert.throws(()=>normalizeCaptureImageAsset(asset(syntheticPng(1,1,{animated:true}),'image/png',1,1)),error=>error.status===415);
  assert.throws(()=>normalizeCaptureImageAsset(asset(Buffer.concat([jpeg,Buffer.from([0xff,0xd9])]),'image/jpeg',3,2)),error=>error.status===415);
  assert.throws(()=>normalizeCaptureImageAsset({...valid,base64:Buffer.alloc(512*1024+1).toString('base64')}),error=>error.status===413);
});
