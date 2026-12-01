import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {createFigmaOAuthMiddleware,figmaOAuthPlugin,getFigmaOAuthMiddlewareForServer} from '../../../网页端/workbench/server/figma-oauth.mjs';

async function fixture(t) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'astrix-catalog-'));
  const original=globalThis.fetch,calls=[],statuses=new Map(),renderURLs=new Map(),downloads=new Map();let middleware,candidates=[],folderStatus=403;
  const server=http.createServer((req,res)=>{
    if(req.url.startsWith('/resolve-asset?')){
      const query=new URL(req.url,'http://local').searchParams;
      middleware.resolveFileAsset(req,res,query.get('file'),query.get('node'),query.get('format'),{
        expectedAccountId:query.get('account')||undefined,signal:AbortSignal.timeout(1500),
      }).then(value=>res.end(JSON.stringify(value&&{...value,bytes:value.bytes.toString('base64')}))).catch(error=>{
        res.statusCode=error.status||500;
        res.end(JSON.stringify({message:error.message}));
      });
      return;
    }
    if(req.url.startsWith('/resolve-node?')){
      const query=new URL(req.url,'http://local').searchParams;
      middleware.resolveFileNode(req,res,query.get('file'),query.get('node'),{
        fullNode:query.get('full')==='1',allowPage:query.get('page')==='1',expectedAccountId:query.get('account')||undefined,
      }).then(value=>res.end(JSON.stringify(value))).catch(error=>{
        res.statusCode=error.status||500;
        res.end(JSON.stringify({message:error.message}));
      });
      return;
    }
    if(req.url.startsWith('/open?')) {
      const query=new URL(req.url,'http://local').searchParams;
      middleware.resolveCatalogFile(req,res,query.get('url'),{reuseRecent:query.get('desktop')==='1'}).then(value=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}).catch(error=>{res.statusCode=error.status||500;res.end(JSON.stringify({message:error.message}));});return;
    }
    middleware(req,res,()=>{res.statusCode=404;res.end();});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const options={clientId:'fixture-client',clientSecret:'fixture-secret',redirectUri:origin+'/api/auth/figma/callback',allowedOrigin:origin,cookieNamespace:'catalog',dataDirectory:directory,getCatalogCandidates:()=>candidates};
  middleware=createFigmaOAuthMiddleware(options);
  globalThis.fetch=async(input,init={})=>{
    const url=new URL(String(input));
    if(downloads.has(url.href)){
      calls.push({download:url.pathname,credentials:init.credentials,redirect:init.redirect,authorization:init.headers?.Authorization,accept:init.headers?.Accept});
      return downloads.get(url.href)();
    }
    if(url.hostname!=='api.figma.com')return original(input,init);
    const authorization=init.headers?.Authorization||'',account=authorization.replace('Bearer fixture-token-','');
    calls.push({path:url.pathname,account,...((url.pathname.endsWith('/nodes')||url.pathname.startsWith('/v1/images/'))&&{query:Object.fromEntries(url.searchParams)})});
    if(url.pathname==='/v1/oauth/token')return Response.json({access_token:'fixture-token-'+new URLSearchParams(init.body).get('code'),refresh_token:'fixture-refresh',expires_in:3600});
    if(url.pathname==='/v1/oauth/refresh')return Response.json({err:'invalid fixture'},{status:400});
    if(url.pathname==='/v1/me')return Response.json({id:account,handle:'Account '+account,email:'private@example.test'});
    if(url.pathname==='/v1/files/LargeFile123/nodes')return new Response('x'.repeat(5*1024*1024+1));
    if(url.pathname==='/v1/files/BranchFileKey456/nodes')return Response.json({nodes:{
      '1:2':{document:{id:'1:2',type:'FRAME',name:'Fixture',children:[{id:'1:3',type:'TEXT',name:'Child',characters:'真实内容'}]}},
      '0:1':{document:{id:'0:1',type:'CANVAS',name:'Fixture Page'}},
      'I7:8;9:10;11:12':{document:{id:'I7:8;9:10;11:12',type:'TEXT',name:'Instance Text',characters:'实例内文字'}},
    }});
    if(url.pathname==='/v1/images/BranchFileKey456')return Response.json({images:{[url.searchParams.get('ids')]:renderURLs.get(url.searchParams.get('format'))??null}});
    const key=/^\/v1\/files\/([^/]+)\/meta$/.exec(url.pathname)?.[1];
    if(key) {
      const status=statuses.get(key)||200;
      if(status!==200)return Response.json({err:status===401?'Invalid token':'private-fixture-diagnostic'},{status,headers:status===429?{'retry-after':'120'}:{}});
      return Response.json({file:{name:'Real '+key,thumbnail_url:'https://static.figma.com/fixture.png',last_touched_at:'2026-11-08T00:00:00Z',editorType:'figma',url:'https://hostile.example/do-not-use'}});
    }
    if(/\/(?:folders|projects|files)$/.test(url.pathname)) {
      const status=typeof folderStatus==='function'?folderStatus(url.pathname):folderStatus;
      if(status!==200)return Response.json({err:'private-fixture-diagnostic'},{status,headers:status===429?{'retry-after':'120'}:{}});
      if(url.pathname.includes('/teams/'))return Response.json(url.pathname.startsWith('/v1/')?{projects:[{id:'1234567890'}]}:{folders:[{id:'1234567890'}]});
      if(url.pathname.endsWith('/folders'))return Response.json({folders:[]});
      return Response.json({files:[{key:'TeamFile123',name:'unverified enumeration name'}]});
    }
    throw Error('Unexpected fixture URL '+url.pathname);
  };
  t.after(async()=>{globalThis.fetch=original;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(directory,{recursive:true,force:true});});
  const request=async(route,{cookie,body,method,headers={}}={})=>{
    const response=await original(origin+route,{method:method||(body?'POST':'GET'),redirect:'manual',headers:{...(cookie?{cookie}:{}),...(body?{'content-type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});
    const text=await response.text();return {response,body:text?JSON.parse(text):null};
  };
  const login=async(account)=>{
    const start=await original(origin+'/api/auth/figma/start?direct=1',{redirect:'manual'}),state=new URL(start.headers.get('location')).searchParams.get('state');
    const granted=await original(origin+'/api/auth/figma/callback?code='+account+'&state='+state,{redirect:'manual'});
    return granted.headers.getSetCookie().find(value=>value.startsWith('design_studio_figma_session_catalog='))?.split(';')[0];
  };
  return {origin,directory,calls,statuses,renderURLs,downloads,request,login,setCandidates:value=>{candidates=value;},setFolderStatus:value=>{folderStatus=value;},recreate:()=>{middleware=createFigmaOAuthMiddleware(options);}};
}

test('catalog requires the actual OAuth cookie and never accepts cross-origin reads or writes',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/api/auth/figma/catalog')).response.status,401);
  const cookie=await f.login('A');
  assert.equal((await f.request('/api/auth/figma/catalog',{cookie,headers:{origin:'https://hostile.example'}})).response.status,403);
  for(const url of ['https://www.figma.com.evil.test/design/FileKey123','http://www.figma.com/design/FileKey123','https://name:password@www.figma.com/design/FileKey123','https://www.figma.com/files'])
    assert.equal((await f.request('/api/auth/figma/catalog/files',{cookie,body:{url}})).response.status,400);
  assert.equal(f.calls.filter(call=>call.path.includes('/files/')).length,0);
});

test('HTML export OAuth opt-in reads full branch geometry only for the authorized account and bounds the response',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const route='/resolve-node?file=BranchFileKey456&node=1%3A2';
  assert.equal((await f.request(route+'&full=1')).response.status,401);
  assert.equal((await f.request(route+'&account=B&full=1',{cookie})).response.status,403);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/nodes')).length,0);
  const summary=await f.request(route+'&account=A',{cookie});
  assert.deepEqual(summary.body,{id:'1:2',type:'FRAME',name:'Fixture'});
  assert.deepEqual(f.calls.at(-1).query,{ids:'1:2',depth:'1'});
  const full=await f.request(route+'&account=A&full=1',{cookie});
  assert.equal(full.body.children[0].characters,'真实内容');
  assert.deepEqual(f.calls.at(-1),{path:'/v1/files/BranchFileKey456/nodes',account:'A',query:{ids:'1:2',geometry:'paths'}});
  const large=await f.request('/resolve-node?file=LargeFile123&node=1%3A2&full=1',{cookie});
  assert.equal(large.response.status,413);
  assert.match(large.body.message,/数据过大/);
});

test('OAuth verifies page-only preview separately from exact nested instance reads and exports',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const route='/resolve-node?file=BranchFileKey456&node=',options={cookie};
  const page=route+'0%3A1';
  assert.equal((await f.request(page,options)).body,null);
  assert.equal((await f.request(page+'&page=1&account=B',options)).response.status,403);
  assert.deepEqual((await f.request(page+'&page=1&account=A',options)).body,{id:'0:1',type:'PAGE',name:'Fixture Page'});
  assert.equal((await f.request(page+'&page=1&full=1',options)).body,null);
  assert.equal((await f.request(route+'1%3A2&page=1',options)).body,null);
  const id='I7:8;9:10;11:12',nested=route+encodeURIComponent(id);
  assert.deepEqual((await f.request(nested,options)).body,{id,type:'TEXT',name:'Instance Text',characters:'实例内文字'});
  assert.deepEqual(f.calls.at(-1).query,{ids:id,depth:'1'});
  assert.equal((await f.request(nested+'&page=1',options)).body,null);
  assert.equal((await f.request(route+encodeURIComponent(id+'%3B1:2'),options)).response.status,400);
  const cdn='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/nested.png?signature=fixture';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  f.renderURLs.set('png',cdn);
  f.downloads.set(cdn,()=>new Response(png,{headers:{'content-type':'image/png'}}));
  const exportRoute='/resolve-asset?format=PNG&file=BranchFileKey456&node=';
  const exported=await f.request(exportRoute+encodeURIComponent(id),options);
  assert.equal(exported.body.nodeId,id);
  assert.equal(exported.body.bytes,png.toString('base64'));
  assert.deepEqual(f.calls.at(-2).query,{ids:id,format:'png'});
  assert.equal((await f.request(exportRoute+'0%3A1',options)).body,null);
});

test('native asset export uses the authorized branch and downloads Figma bytes without forwarding credentials',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const route='/resolve-asset?file=BranchFileKey456&node=1%3A2&format=PNG';
  const cdn='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/asset-fixture?signature=fixture';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQmPEOAAJSAZebwHU+AAAAAElFTkSuQmCC','base64');
  const svg='<svg xmlns="http://www.w3.org/2000/svg"><rect width="100" height="80"/></svg>';
  f.renderURLs.set('png',cdn);
  f.downloads.set(cdn,()=>new Response(png,{headers:{'content-type':'image/png'}}));
  assert.equal((await f.request(route)).response.status,401);
  assert.equal((await f.request(route+'&account=B',{cookie})).response.status,403);
  assert.equal(f.calls.filter(call=>call.path?.endsWith('/nodes')).length,0);
  const exported=await f.request(route+'&account=A',{cookie});
  assert.equal(exported.response.status,200);
  assert.deepEqual(exported.body,{nodeId:'1:2',format:'PNG',name:'Fixture',bytes:png.toString('base64')});
  assert.deepEqual(f.calls.slice(-2),[
    {path:'/v1/images/BranchFileKey456',account:'A',query:{ids:'1:2',format:'png'}},
    {download:'/images/asset-fixture',credentials:'omit',redirect:'error',authorization:undefined,accept:'image/png'},
  ]);
  assert.doesNotMatch(JSON.stringify(exported.body),/signature|fixture-token/);

  f.renderURLs.set('svg',cdn);
  f.downloads.set(cdn,()=>new Response(svg,{headers:{'content-type':'image/svg+xml; charset=utf-8'}}));
  const vector=await f.request(route.replace('format=PNG','format=SVG'),{cookie});
  assert.equal(vector.response.status,200);
  assert.equal(Buffer.from(vector.body.bytes,'base64').toString(),svg);

  const badURL='https://s3.us-west-2.amazonaws.com/unrelated-bucket/images/stolen';
  f.renderURLs.set('png',badURL);
  f.downloads.set(badURL,()=>{throw Error('Unrelated S3 bucket must never be fetched');});
  assert.equal((await f.request(route,{cookie})).response.status,502);
  assert.ok(!f.calls.some(call=>call.download==='/unrelated-bucket/images/stolen'));
  f.renderURLs.set('png',cdn);
  f.downloads.set(cdn,()=>new Response(null,{status:302,headers:{location:badURL}}));
  assert.equal((await f.request(route,{cookie})).response.status,502);
  assert.ok(!f.calls.some(call=>call.download==='/unrelated-bucket/images/stolen'));
  f.downloads.set(cdn,()=>new Response('X'.repeat(5*1024*1024+1)));
  assert.equal((await f.request(route,{cookie})).response.status,502);
  f.downloads.set(cdn,()=>new Response(Buffer.alloc(5*1024*1024+1),{headers:{'content-type':'image/png'}}));
  assert.equal((await f.request(route,{cookie})).response.status,413);
});

test('workspace candidates are reverified for this account, foreign accounts and cached names stay hidden',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  f.setCandidates([{url:'https://www.figma.com/design/LegacyFile123/old',projectId:5},{url:'https://www.figma.com/design/ScopedFile123',accountId:'A'},{url:'https://www.figma.com/design/ForeignFile123',accountId:'B',name:'foreign private title'}]);
  const result=await f.request('/api/auth/figma/catalog',{cookie});
  assert.equal(result.response.status,200);assert.equal(result.body.account.id,'A');assert.equal(result.body.files.length,2);
  assert.equal(result.body.files[0].name,'Real LegacyFile123');assert.equal(result.body.files[0].projectId,5);assert.equal(result.body.files[0].accountId,'A');
  assert.equal(result.body.files[0].url,'https://www.figma.com/design/LegacyFile123');
  assert.ok(!f.calls.some(call=>call.path.includes('ForeignFile')));
  assert.doesNotMatch(JSON.stringify(result.body),/private@example|fixture-token|fixture-secret|foreign private|hostile.example/);
  assert.equal(result.response.headers.get('cache-control'),'no-store');
});

test('saving a verified canonical URL persists per account and permission revocation never serves cached cards',async t=>{
  const f=await fixture(t),a=await f.login('A');
  const saved=await f.request('/api/auth/figma/catalog/files',{cookie:a,body:{url:'https://www.figma.com/design/SavedFile123/old?node-id=1-2&tracking=private#x'}});
  assert.equal(saved.response.status,201);assert.equal(saved.body.file.url,'https://www.figma.com/design/SavedFile123?node-id=1-2');
  f.setCandidates([{url:'https://www.figma.com/design/SavedFile123?node-id=9-9',projectId:7}]);
  f.recreate();const restored=await f.request('/api/auth/figma/catalog',{cookie:a});assert.equal(restored.body.files[0].name,'Real SavedFile123');assert.match(restored.body.files[0].url,/node-id=1-2/);assert.equal(restored.body.files[0].projectId,7);
  const clicked=await f.request('/open?url='+encodeURIComponent(restored.body.files[0].url),{cookie:a});assert.equal(clicked.body.file.url,'https://www.figma.com/design/SavedFile123?node-id=1-2');
  f.setCandidates([]);
  const b=await f.login('B');assert.deepEqual((await f.request('/api/auth/figma/catalog',{cookie:b})).body.files,[]);
  f.statuses.set('SavedFile123',403);const denied=await f.request('/api/auth/figma/catalog',{cookie:a});assert.equal(denied.response.status,207);assert.deepEqual(denied.body.files,[]);assert.equal(denied.body.errors[0].status,403);
  assert.doesNotMatch(JSON.stringify(denied.body),/private-fixture/);
  const folder=path.join(f.directory,'figma-catalog'),files=await fs.readdir(folder);assert.equal(files.length,1);assert.equal((await fs.stat(path.join(folder,files[0]))).mode&0o777,0o600);
  assert.doesNotMatch(await fs.readFile(path.join(folder,files[0]),'utf8'),/Real Saved|fixture-token|fixture-secret|private@example/);
});

test('branch catalog entries verify the branch key and keep the original editor path on reopen',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const url='https://www.figma.com/design/MainFileKey123/branch/BranchFileKey456/Review?node-id=1-2';
  const saved=await f.request('/api/auth/figma/catalog/files',{cookie,body:{url:url+'&tracking=private'}});
  assert.equal(saved.response.status,201);
  assert.equal(saved.body.file.key,'BranchFileKey456');
  assert.equal(saved.body.file.url,url);
  f.recreate();
  const restored=await f.request('/api/auth/figma/catalog',{cookie});
  assert.equal(restored.body.files[0].url,url);
  const opened=await f.request('/open?url='+encodeURIComponent(url),{cookie});
  assert.equal(opened.body.file.url,url);
  assert.ok(f.calls.some(call=>call.path==='/v1/files/BranchFileKey456/meta'));
  assert.ok(f.calls.every(call=>!call.path.includes('MainFileKey123')));
});

test('403/404 additions are not saved; rate limits stop further requests and expose explicit partial status',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  for(const status of [403,404]){f.statuses.set('DeniedFile123',status);assert.equal((await f.request('/api/auth/figma/catalog/files',{cookie,body:{url:'https://www.figma.com/design/DeniedFile123'}})).response.status,status);}
  f.setCandidates([{url:'https://www.figma.com/design/GoodFile123'},{url:'https://www.figma.com/design/RateFile123'},{url:'https://www.figma.com/design/SkippedFile123'}]);f.statuses.set('RateFile123',429);
  const value=await f.request('/api/auth/figma/catalog',{cookie});assert.equal(value.response.status,207);assert.equal(value.body.partial,true);assert.equal(value.body.files.length,1);assert.equal(value.body.errors[0].status,429);assert.equal(value.body.errors[0].retryAfterSeconds,120);assert.equal(value.response.headers.get('retry-after'),'120');
  assert.ok(!f.calls.some(call=>call.path.includes('SkippedFile')));
  const count=f.calls.length;await f.request('/api/auth/figma/catalog',{cookie});assert.equal(f.calls.length,count,'Retry-After blocks upstream calls in this account');
});

test('401 clears the session instead of returning partial cards; click resolver freshly verifies permission',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const opened=await f.request('/open?url='+encodeURIComponent('https://www.figma.com/design/OpenFile123'),{cookie});assert.equal(opened.response.status,200);assert.equal(opened.body.accountId,'A');
  f.statuses.set('OpenFile123',403);assert.equal((await f.request('/open?url='+encodeURIComponent('https://www.figma.com/design/OpenFile123'),{cookie})).response.status,403);
  f.statuses.set('OpenFile123',401);const expired=await f.request('/api/auth/figma/catalog',{cookie});assert.equal(expired.response.status,401);assert.match(expired.response.headers.get('set-cookie'),/Max-Age=0/);assert.ok(!expired.body.files);
  assert.equal((await f.request('/api/auth/figma/session',{cookie})).body.authenticated,false);
});

test('desktop opens a recently verified card without a second metadata fetch for the same live session',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  f.setCandidates([{url:'https://www.figma.com/design/OpenFile123'},{url:'https://www.figma.com/design/RateFile123'}]);
  f.statuses.set('RateFile123',429);
  const listing=await f.request('/api/auth/figma/catalog',{cookie});
  assert.equal(listing.response.status,207);
  assert.equal(listing.body.files[0].key,'OpenFile123');
  const before=f.calls.length;
  const url='https://www.figma.com/design/OpenFile123?node-id=3-4';
  const route='/open?desktop=1&url='+encodeURIComponent(url);
  const opened=await f.request(route,{cookie});
  assert.equal(opened.response.status,200);
  assert.equal(opened.body.accountId,'A');
  assert.equal(opened.body.file.url,url);
  assert.equal(f.calls.length,before,'the successful file opens while another catalog lookup is rate limited');
  assert.equal((await f.request(route)).response.status,401);
  const otherSession=await f.login('A');
  assert.equal((await f.request(route,{cookie:otherSession})).response.status,429);
  assert.equal((await f.request('/open?url='+encodeURIComponent(url),{cookie})).response.status,429);
});

test('a recent desktop open expires and an explicitly denied metadata lookup clears earlier verification',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const realNow=Date.now();let now=realNow;
  t.mock.method(Date,'now',()=>now);
  f.setCandidates([{url:'https://www.figma.com/design/OpenFile123'}]);
  const open='/open?desktop=1&url='+encodeURIComponent('https://www.figma.com/design/OpenFile123');
  assert.equal((await f.request('/api/auth/figma/catalog',{cookie})).response.status,200);
  now=realNow+61_000;
  const before=f.calls.length;
  assert.equal((await f.request(open,{cookie})).response.status,200);
  assert.equal(f.calls.length,before+1);
  f.statuses.set('OpenFile123',403);
  assert.equal((await f.request('/api/auth/figma/catalog',{cookie})).response.status,207);
  assert.equal((await f.request(open,{cookie})).response.status,403);
});

test('first-screen snapshots reuse only the same live session metadata and its account-owned local bindings',async t=>{
  const f=await fixture(t),cookie=await f.login('A'),sameAccount=await f.login('A'),otherAccount=await f.login('B');
  const snapshot='/api/auth/figma/catalog?cached=1',remote='/api/auth/figma/catalog';
  const savedURL='https://www.figma.com/design/SavedFile123';
  const binding={url:'https://www.figma.com/design/BoundFile123',localName:'Local bound draft',accountId:'A',projectId:42};
  f.setCandidates([binding,{url:'https://www.figma.com/design/LegacyFile123',localName:'Legacy private title'},{url:'https://www.figma.com/design/ForeignFile123',localName:'Foreign title',accountId:'B'}]);
  await f.request(remote+'/files',{cookie,body:{url:savedURL}});
  const before=f.calls.length;
  const cached=(await f.request(snapshot,{cookie})).body;
  assert.deepEqual(cached.files.map(file=>[file.key,file.name,file.localOnly]),[['SavedFile123','Real SavedFile123',undefined],['BoundFile123','Local bound draft',true]]);
  assert.equal(cached.files[1].thumbnailUrl,undefined);assert.equal(cached.refreshAfterMs,0);
  assert.deepEqual((await f.request(snapshot,{cookie:sameAccount})).body.files.map(file=>file.key),['BoundFile123']);
  assert.deepEqual((await f.request(snapshot,{cookie:otherAccount})).body.files.map(file=>file.key),['ForeignFile123']);
  assert.equal((await f.request(snapshot)).response.status,401);
  assert.equal((await f.request(snapshot,{cookie,headers:{origin:'https://hostile.example'}})).response.status,403);
  assert.equal(f.calls.length,before,'the snapshot makes no upstream metadata requests');
  f.statuses.set('SavedFile123',403);f.statuses.set('BoundFile123',429);
  const limited=await f.request(remote,{cookie});
  assert.deepEqual(limited.body.files.map(file=>file.key),['BoundFile123']);assert.equal(limited.body.files[0].localOnly,true);
  const after=(await f.request(snapshot,{cookie})).body;
  assert.deepEqual(after.files.map(file=>file.key),['BoundFile123']);assert.ok(after.refreshAfterMs>0&&after.refreshAfterMs<=60_000);
  assert.equal(after.partial,true);
  await f.request('/api/auth/figma/session',{cookie,method:'DELETE'});
  assert.equal((await f.request(snapshot,{cookie})).response.status,401);
});

test('team sources are account scoped and opt-in; missing list scope is explicit and does not change authorization',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  const added=await f.request('/api/auth/figma/catalog/sources',{cookie,body:{url:'https://www.figma.com/files/123456/team/9876543210/Workspace'}});assert.equal(added.response.status,201);
  const before=f.calls.length;const local=await f.request('/api/auth/figma/catalog',{cookie});assert.equal(f.calls.length,before);assert.equal(local.body.team.configured,true);
  const denied=await f.request('/api/auth/figma/catalog?team=1',{cookie});assert.equal(denied.response.status,207);assert.equal(denied.body.errors[0].action,'reauthorize-library');assert.match(denied.body.errors[0].message,/folders:read/);assert.deepEqual(denied.body.files,[]);
  f.setFolderStatus(200);const listed=await f.request('/api/auth/figma/catalog?team=1',{cookie});assert.equal(listed.body.files[0].name,'Real TeamFile123');assert.equal(listed.body.files[0].source,'team');
  const b=await f.login('B');assert.deepEqual((await f.request('/api/auth/figma/catalog',{cookie:b})).body.sources,[]);
});

test('Vite and preview register distinct existing OAuth handlers without creating new sessions',()=>{
  const options={clientId:'fixture',clientSecret:'fixture',redirectUri:'http://127.0.0.1:4317/api/auth/figma/callback',dataDirectory:path.join(os.tmpdir(),'nonexistent-astrix-catalog-fixture-'+process.pid+'-'+Date.now())};
  const plugin=figmaOAuthPlugin(options),server={httpServer:{},middlewares:{use(value){this.handler=value;}}};plugin.configureServer(server);
  assert.equal(getFigmaOAuthMiddlewareForServer(server.httpServer),server.middlewares.handler);assert.equal(typeof server.middlewares.handler.setCatalogCandidates,'function');
  const preview={httpServer:{},middlewares:{use(value){this.handler=value;}}};figmaOAuthPlugin(options).configurePreviewServer(preview);
  assert.equal(getFigmaOAuthMiddlewareForServer(preview.httpServer),preview.middlewares.handler);
  assert.notEqual(getFigmaOAuthMiddlewareForServer(server.httpServer),getFigmaOAuthMiddlewareForServer(preview.httpServer));
  assert.equal(getFigmaOAuthMiddlewareForServer({}),null);
});

test('legacy project scope fallback remains explicit and source throttling stops file verification',async t=>{
  const f=await fixture(t),cookie=await f.login('A');
  await f.request('/api/auth/figma/catalog/sources',{cookie,body:{url:'https://www.figma.com/files/team/9876543210'}});
  f.setFolderStatus(path=>path.startsWith('/v2/')?403:200);
  const legacy=await f.request('/api/auth/figma/catalog?team=1',{cookie});
  assert.equal(legacy.response.status,207);assert.equal(legacy.body.files[0].name,'Real TeamFile123');
  assert.ok(f.calls.some(call=>call.path==='/v1/teams/9876543210/projects'));assert.ok(f.calls.some(call=>call.path==='/v1/projects/1234567890/files'));
  f.setFolderStatus(429);const before=f.calls.length;
  const limited=await f.request('/api/auth/figma/catalog?team=1',{cookie});
  assert.equal(limited.response.status,207);assert.deepEqual(limited.body.files,[]);assert.equal(limited.body.errors[0].status,429);
  assert.equal(f.calls.length,before+1,'a source 429 does not cascade into v1 or metadata requests');
});
