import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import test from 'node:test';
import {brotliCompressSync,gzipSync} from 'node:zlib';
import {createPublicWebCapture} from '../../../网页端/workbench/server/public-web-capture.mjs';

const PUBLIC_IPV4={address:'93.184.216.34',family:4};
const PUBLIC_IPV6={address:'2606:4700::1111',family:6};
const PRIVATE_IPV4={address:'10.24.30.40',family:4};
const PAGE_URL='https://capture.example.org/base/index.html';
const markup='<main>测试设计</main>';
const response=(data,headers={},statusCode=200)=>Object.assign(Readable.from([Buffer.from(data)]),{headers,statusCode});
const html=(data=markup,headers={})=>response(data,{'content-type':'text/html; charset=UTF-8',...headers});
const css=(data,headers={})=>response(data,{'content-type':'text/css',...headers});
const redirect=location=>response('',{location},302);
const privateDestination=error=>error.status===400&&error.message.includes('内网');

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
  const f=fixture({routes:{
    'capture.example.org/base/style.css':()=>redirect('/styles/main.css'),
    'capture.example.org/styles/main.css':()=>css('main{color:red}'),
    'capture.example.org/other.css':()=>redirect('https://other.example.org/style.css'),
  }});
  const result=await f.fetchCaptureStylesheets(PAGE_URL,['style.css','https://other.example.org/skip.css','/other.css','http://capture.example.org/skip.css','ignored.css']);
  assert.deepEqual(result,{stylesheets:[{url:'https://capture.example.org/base/style.css',css:'main{color:red}'}],skipped:4});
  assert.deepEqual(f.requests.map(request=>[request.headers.Host,request.path,request.headers.Accept]),[
    ['capture.example.org','/base/style.css','text/css'],['capture.example.org','/styles/main.css','text/css'],['capture.example.org','/other.css','text/css'],
  ]);
  assert.ok(f.lookups.every(item=>item.host==='capture.example.org.'));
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
