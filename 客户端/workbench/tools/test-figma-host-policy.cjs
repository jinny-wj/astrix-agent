'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const host=require('../desktop/figma-host.cjs');
const {FigmaHostManager}=host;
const bounds={x:15,y:70,width:1000,height:700};let nextContentsId=1;
class Contents extends EventEmitter{constructor(){super();this.id=nextContentsId++;this.url='';this.mainFrame={url:'',origin:'',framesInSubtree:[]};this.mainFrame.top=this.mainFrame;this.mainFrame.framesInSubtree=[this.mainFrame];this.loads=[];this.closed=false;}getURL(){return this.url;}loadURL(url){this.url=url;this.loads.push(url);return Promise.resolve();}isLoadingMainFrame(){return false;}setWindowOpenHandler(handler){this.popup=handler;}isDestroyed(){return this.closed;}close(options){this.closeOptions=options;if(options?.waitForBeforeUnload&&this.preventUnload){const e=event();this.emit('will-prevent-unload',e);if(!e.prevented)return;}this.closed=true;this.emit('destroyed');}reload(){this.reloaded=true;}}
class View{constructor(options){this.options=options;this.webContents=new Contents();this.visible=false;}setBackgroundColor(){}setVisible(v){this.visible=v;}getVisible(){return this.visible;}setBounds(b){this.bounds=b;}getBounds(){return this.bounds;}}
class Window extends EventEmitter{constructor(options={}){super();this.options=options;this.webContents=new Contents();this.children=[];this.contentView={addChildView:v=>this.children.push(v),removeChildView:v=>{this.children=this.children.filter(x=>x!==v);}};}isDestroyed(){return Boolean(this.destroyed);}getContentSize(){return[1200,800];}setTitle(title){this.title=title;}loadURL(url){return this.webContents.loadURL(url);}destroy(){this.destroyed=true;this.webContents.close();this.emit('closed');}}
function fixture(extra={}){const session=new EventEmitter();session.webRequest={onBeforeRequest:fn=>session.request=fn,onBeforeSendHeaders:fn=>session.headers=fn};session.setPermissionRequestHandler=fn=>session.permission=fn;session.setPermissionCheckHandler=fn=>session.check=fn;const opened=[],revealed=[],events=[],window=new Window();window.webContents.url='http://127.0.0.1:4317/aicode-v2';window.webContents.mainFrame.url=window.webContents.url;const electron={session:{fromPartition:name=>{assert.equal(name,'persist:m0-figma');return session;}},WebContentsView:View,BrowserWindow:Window,app:{getPath:()=>'/tmp'},shell:{openExternal:async url=>opened.push(url),showItemInFolder:file=>revealed.push(file)},dialog:{showMessageBoxSync:()=>0}};const manager=new FigmaHostManager({window,root:'/tmp/m0-host-unit',baseURL:'http://127.0.0.1:4317',onStatus:s=>events.push(s),electron,...extra});return{manager,session,window,events,opened,revealed,electron};}
const event=()=>({prevented:false,preventDefault(){this.prevented=true;}});

function officialWindowFixture() {
  const bindingReads=[];
  let boundDraftKey=null;
  const bindingResponse=request=>Response.json({
    fileKey:request.url.searchParams.get('fileKey'),
    bound:boundDraftKey===request.url.searchParams.get('fileKey'),
  });
  let readBinding=bindingResponse;
  const f=fixture({fetch:async(url,options)=>{
    const request={url:new URL(url),options};
    bindingReads.push(request);
    return readBinding(request);
  }});
  const windows=[];
  const account={signedIn:false};
  const probes=[];
  f.electron.net={
    request(options) {
      const request=new EventEmitter(),probe={options,redirects:[],followed:[],aborted:false};
      probes.push(probe);
      let next=false;
      request.followRedirect=()=>{next=true;};
      request.abort=()=>{
        probe.aborted=true;
        queueMicrotask(()=>request.emit('abort'));
      };
      request.end=()=>queueMicrotask(()=>{
        const redirects=account.redirects??(account.signedIn?[]:['https://www.figma.com/login']);
        for(const location of redirects){
          next=false;
          probe.redirects.push(location);
          request.emit('redirect',302,'GET',location,{location:[location]});
          if(!next||probe.aborted){request.emit('close');return;}
          probe.followed.push(location);
        }
        const response=new EventEmitter();
        response.statusCode=account.statusCode??200;
        response.resume=()=>response;
        request.emit('response',response);
        response.emit('end');
        request.emit('close');
      });
      return request;
    },
  };
  f.electron.BrowserWindow=class extends Window {
    constructor(options) {
      super(options);
      windows.push(this);
    }
    close() {this.destroy();}
    show() {this.shown=true;}
    hide() {this.shown=false;}
    isVisible() {return Boolean(this.shown);}
    focus() {this.focused=true;}
  };
  f.electron.BaseWindow=class extends EventEmitter {
    constructor(options) {
      super();
      this.options=options;
      this.children=[];
      this.contentView={
        addChildView:view=>{this.children.push(view);this.lastView=view;},
        removeChildView:view=>{this.children=this.children.filter(child=>child!==view);},
      };
      windows.push(this);
    }
    // Retain the test reference after detach. A real BaseWindow does not own
    // the WebContents of a child view or destroy them at window close.
    get webContents() {return this.lastView?.webContents;}
    getContentSize() {return [this.options.width,this.options.height];}
    getContentBounds() {return {x:0,y:0,width:this.options.width,height:this.options.height};}
    isDestroyed() {return Boolean(this.destroyed);}
    isVisible() {return Boolean(this.shown)&&!this.isDestroyed();}
    show() {this.shown=true;}
    hide() {this.shown=false;}
    close() {this.destroy();}
    destroy() {
      if(this.isDestroyed())return;
      this.destroyed=true;
      this.emit('closed');
    }
  };
  return {...f,windows,account,probes,bindingReads,
    setBoundDraft(key){boundDraftKey=key;},
    setBindingResponse(read){readBinding=read;},
  };
}

async function windowAt(f,index) {
  for(let attempt=0;attempt<10&&!f.windows[index];attempt++){
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.ok(f.windows[index],'the official Figma window should open');
  return f.windows[index];
}

function commitOfficialNavigation(window,url) {
  const contents=window.webContents;
  contents.url=url;
  contents.mainFrame.url=url;
  contents.emit('did-navigate',event(),url,200,'OK');
  contents.emit('did-stop-loading');
  contents.emit('did-finish-load');
}

async function completeOfficialLogin(f) {
  const pending=f.manager.login();
  const window=await windowAt(f,0);
  assert.equal(window.webContents.getURL(),'https://www.figma.com/files/recent');
  assert.equal(window.options.webPreferences.session,f.session);
  assert.equal(window.options.webPreferences.sandbox,true);
  assert.equal(window.options.webPreferences.nodeIntegration,false);
  assert.equal(f.probes[0].options.url,'https://www.figma.com/files/recent');
  assert.equal(f.probes[0].options.session,f.session);
  assert.equal(f.probes[0].options.useSessionCookies,true);
  assert.equal(f.probes[0].options.redirect,'manual');
  assert.equal(f.probes[0].options.cache,'no-store');
  assert.deepEqual(f.probes[0].redirects,['https://www.figma.com/login']);
  assert.deepEqual(f.probes[0].followed,[]);
  assert.equal(f.probes[0].aborted,true);
  assert.equal(f.manager.login(),pending);
  assert.equal(window.focused,true);
  window.webContents.emit('did-navigate-in-page',event(),'https://www.figma.com/files/recent',false);
  commitOfficialNavigation(window,'https://www.figma.com/login');
  assert.equal(window.isDestroyed(),false);
  f.account.signedIn=true;
  commitOfficialNavigation(window,'https://www.figma.com/files');
  assert.equal((await pending).state,'signed-in');
  assert.equal(window.isDestroyed(),true);
}
test('disposal after the native owner closes does not read a destroyed window webContents getter',()=>{
  const f=fixture(),contents=f.window.webContents;
  f.window.destroyed=true;contents.closed=true;
  Object.defineProperty(f.window,'webContents',{get(){throw Error('Object has been destroyed');}});
  assert.doesNotThrow(()=>f.manager.dispose());
  assert.equal(contents.listenerCount('did-start-navigation'),0);
  assert.equal(contents.listenerCount('did-navigate'),0);
  assert.doesNotThrow(()=>f.manager.dispose());
});
test('workspace URLs admit official Figma documents, home and figma.new and reject credential/port/domain escapes',()=>{for(const url of ['https://www.figma.com/design/abc/title?node-id=1-2','https://figma.com/file/key/name','https://www.figma.com/files/recents','https://figma.new'])assert.ok(host.normalizeFigmaURL(url));for(const url of ['https://figma.com.evil.test/file/a','https://evil.test/','http://www.figma.com/design/a','https://name:secret@www.figma.com/design/a','https://www.figma.com:444/design/a','file:///tmp/x','javascript:alert(1)','https://www.figma.com/api/user'])assert.throws(()=>host.normalizeFigmaURL(url));assert.deepEqual(host.contextFromURL('https://www.figma.com/design/key/a?node-id=1-2'),{fileKey:'key',nodeId:'1:2'});assert.deepEqual(host.contextFromURL('https://evil.test/design/key/a'),{fileKey:null,nodeId:null});});
test('only a real official design file URL identifies a completed draft',()=>{
  const expected={url:'https://www.figma.com/design/DraftFixture123/Untitled',fileKey:'DraftFixture123'};
  assert.deepEqual(host.draftFromURL('https://www.figma.com/design/DraftFixture123/Untitled?node-id=0-1&t=tracking&tracking=sensitive#extra'),
    {...expected,url:expected.url+'?node-id=0-1'});
  assert.deepEqual(host.draftFromURL('https://figma.com/file/DraftFixture123/Untitled?node_id=0%3A1'),
    {...expected,url:expected.url+'?node-id=0-1'});
  assert.deepEqual(host.draftFromURL(expected.url+'#/selection?node_id=I5-10%3B20%3A30%3BI40-50&page_id=0%3A1'),
    {...expected,url:expected.url+'?node-id=I5-10%3B20-30%3BI40-50&page-id=0-1'});
  assert.deepEqual(host.draftFromURL(expected.url+'#page_id=0-3'),{...expected,url:expected.url+'?page-id=0-3'});
  assert.deepEqual(host.draftFromURL(expected.url+'?node-id=1-2&node_id=5-6&page-id=0-1'),expected);
  for(const url of [
    'https://figma.new/','https://www.figma.com/design/new','https://www.figma.com/design/new?draft=true',
    'https://www.figma.com/new','https://www.figma.com/login?cont=%2Fdesign%2FDraftFixture123',
    'https://www.figma.com/board/DraftFixture123','http://www.figma.com/design/DraftFixture123',
    'https://www.figma.com.evil.test/design/DraftFixture123',
    'https://www.figma.com:444/design/DraftFixture123',
    'https://name:pass@www.figma.com/design/DraftFixture123',
  ])assert.equal(host.draftFromURL(url),null,url);
});
test('desktop link context normalizes page and instance anchors without shortening or picking ambiguous targets',()=>{
  const url='https://www.figma.com/design/FixtureKey/Fixture',fileKey='FixtureKey';
  for(const [suffix,nodeId] of [
    ['?node_id=4%3A2','4:2'],
    ['#/selection?node-id=4-2','4:2'],
    ['?page_id=0%3A1','0:1'],
    ['#page-id=0-1','0:1'],
    ['?page-id=0-1&node-id=I5-10%3B20%3A30%3BI40-50','I5:10;20:30;I40:50'],
    ['?node-id=4-2&node-id=5-6',null],
    ['?node-id=4-2&node_id=4-2',null],
    ['?node-id=4-2#node-id=5-6',null],
    ['?node-id=&page-id=0-1',null],
    ['?node-id=4-2&page-id=I5-10%3B20-30',null],
    ['?node-id=4-2%20',null],
    ['?node-id=9-'+ '9'.repeat(199)+'invalid',null],
  ])assert.deepEqual(host.contextFromURL(url+suffix),{fileKey,nodeId},suffix);
  assert.deepEqual(host.contextFromURL('https://www.figma.com/files/recent?node-id=4-2'),{fileKey:null,nodeId:null});
});
test('a branch URL uses the branch file key and malformed branches never fall back to the main file',()=>{
  const main='https://www.figma.com/design/MainFileKey123';
  assert.deepEqual(host.contextFromURL(`${main}/branch/BranchFileKey456/Review?node-id=1-2`),{
    fileKey:'BranchFileKey456',nodeId:'1:2',
  });
  assert.equal(host.draftFromURL(`${main}/branch/BranchFileKey456/Review`),null);
  assert.equal(host.contextFromURL(`${main}/Review`).fileKey,'MainFileKey123');
  for(const suffix of ['/branch','/branch/','/branch//Review','/branch/%3F/Review']){
    assert.equal(host.contextFromURL(main+suffix).fileKey,null,suffix);
  }
});
test('official login uses the same isolated session as the Design view',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  await completeOfficialLogin(f);
  f.manager.show({bounds});
  assert.equal(f.manager.view.options.webPreferences.session,f.windows[0].options.webPreferences.session);
  assert.equal((await f.manager.getStatus()).state,'signed-in');
  assert.equal((await f.manager.login()).state,'signed-in');
  assert.equal(f.windows.length,1);
  assert.equal(f.opened.length,0);
});
test('official login restores the original Design file after a hidden login page is resumed',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  const file='https://www.figma.com/design/WorkspaceFile123/Example?node-id=1-2';
  const loginURL='https://www.figma.com/login?is_not_gen_0=true';
  const projectId='1';
  f.manager.show({url:file,bounds,projectId});
  const view=f.manager.view;
  commitOfficialNavigation(view,loginURL);
  f.manager.hide();
  assert.equal(f.manager.show({url:loginURL,bounds,projectId}).url,loginURL);
  f.manager.hide();
  assert.deepEqual(view.webContents.loads,[file]);

  await completeOfficialLogin(f);
  assert.equal(view.getVisible(),false);
  assert.equal(f.manager.show({bounds,projectId}).url,file);
  assert.equal(view.getVisible(),false);
  commitOfficialNavigation(view,file);
  assert.equal(view.getVisible(),true);
  assert.deepEqual(view.webContents.loads,[file,file]);
});
test('a signed-in Figma session leaves an already open Design file in place',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  const file='https://www.figma.com/design/WorkspaceFile123/Example?node-id=1-2';
  f.manager.show({url:file,bounds,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,file);

  assert.deepEqual(await f.manager.login(),{state:'signed-in'});
  assert.equal(f.windows.length,0);
  assert.equal(view.getVisible(),true);
  assert.deepEqual(view.webContents.loads,[file]);
  assert.equal(view.webContents.reloaded,undefined);
});
test('checking the Figma account at startup does not attach an editor view to Home',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.window.webContents.url='http://127.0.0.1:4317/home';
  f.account.signedIn=true;
  assert.deepEqual(await f.manager.getStatus(),{state:'signed-in'});
  assert.equal(f.window.children.length,0);
  assert.equal(f.manager.view,null);
});
test('a verified Figma session completes login and starts the draft while the login page stays put',async t=>{
  const f=officialWindowFixture();
  t.mock.timers.enable({apis:['setInterval']});
  const login=f.manager.login();
  const draft=f.manager.createDraft();
  t.after(async()=>{
    f.manager.dispose();
    await Promise.allSettled([login,draft]);
  });

  const popup=await windowAt(f,0);
  const loginURL='https://www.figma.com/login';
  commitOfficialNavigation(popup,loginURL);
  assert.deepEqual(f.probes[0].redirects,[loginURL]);
  assert.equal(popup.isDestroyed(),false);
  assert.equal(f.windows.length,1);

  f.account.signedIn=true;
  t.mock.timers.tick(1500);
  const staging=await windowAt(f,1);
  assert.deepEqual(await login,{state:'signed-in'});
  assert.equal(f.probes.length,2);
  assert.equal(f.probes[1].options.session,popup.options.webPreferences.session);
  assert.equal(popup.webContents.getURL(),loginURL);
  assert.equal(popup.isDestroyed(),true);
  assert.equal(staging.webContents.getURL(),'https://figma.new/');
  assert.equal(staging.lastView.options.webPreferences.session,f.session);

  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  assert.deepEqual(await draft,{url,fileKey:'DraftFixture123'});
  t.mock.timers.tick(1500);
  assert.equal(f.probes.length,2);
});
test('the account probe reports unknown for an unverified navigation or failed response',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.redirects=['https://figma.com.example.test/files/recent'];
  assert.deepEqual(await f.manager.getStatus(),{state:'unknown'});
  assert.deepEqual(f.probes[0].followed,[]);
  f.account.redirects=[];
  f.account.statusCode=503;
  assert.deepEqual(await f.manager.getStatus(),{state:'unknown'});
  assert.equal(f.windows.length,0);
});
test('the account probe follows an official files redirect and verifies the final HTTP status',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  const files='https://www.figma.com/files/team/123/recents';
  f.account.redirects=[files];
  assert.deepEqual(await f.manager.getStatus(),{state:'signed-in'});
  assert.deepEqual(f.probes[0].followed,[files]);
  f.account.statusCode=403;
  assert.deepEqual(await f.manager.getStatus(),{state:'unknown'});
  assert.deepEqual(f.probes[1].followed,[files]);
});
test('a probe started before native login does not replace the confirmed account state',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  const login=f.manager.login();
  const loginWindow=await windowAt(f,0);
  const originalRequest=f.electron.net.request;
  const request=new EventEmitter();
  request.end=()=>{};
  request.abort=()=>{};
  f.electron.net.request=()=>request;
  const pendingProbe=f.manager.getStatus();
  f.electron.net.request=originalRequest;

  commitOfficialNavigation(loginWindow,'https://www.figma.com/files/recent');
  assert.deepEqual(await login,{state:'signed-in'});
  request.emit('redirect',302,'GET','https://www.figma.com/login');
  assert.deepEqual(await pendingProbe,{state:'signed-in'});

  const pendingDraft=f.manager.createDraft();
  const staging=await windowAt(f,1);
  assert.equal(staging.webContents.getURL(),'https://figma.new/');
  assert.equal(f.probes.length,1);
  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  assert.deepEqual(await pendingDraft,{url,fileKey:'DraftFixture123'});
});
test('a temporary account probe failure keeps a recent verified session usable for new drafts',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  assert.deepEqual(await f.manager.getStatus(),{state:'signed-in'});
  f.account.statusCode=503;
  assert.deepEqual(await f.manager.getStatus(),{state:'unknown'});

  const pendingDraft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  assert.equal(staging.webContents.getURL(),'https://figma.new/');
  assert.equal(f.probes.length,2);
  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  assert.deepEqual(await pendingDraft,{url,fileKey:'DraftFixture123'});
});
test('figma.new launches once and resolves only a committed main-frame Figma design file',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  let settled=false;
  const draft=f.manager.createDraft();
  const observed=draft.finally(()=>{settled=true;});
  await completeOfficialLogin(f);
  const window=await windowAt(f,1);
  assert.equal(window.webContents.getURL(),'https://figma.new/');
  assert.equal(window.options.show,false);
  assert.equal(window.lastView.options.webPreferences.session,f.session);
  assert.equal(window.lastView.options.webPreferences.sandbox,true);
  assert.equal(window.lastView.options.webPreferences.nodeIntegration,false);

  assert.equal(f.manager.createDraft(),draft);
  assert.equal(f.windows.length,2);
  const file='https://www.figma.com/design/DraftFixture123/Untitled';
  const official={...event(),url:file};
  window.webContents.emit('will-navigate',official);
  assert.equal(official.prevented,false);
  const other={...event(),url:'https://unrelated.example/design/DraftFixture123'};
  window.webContents.emit('will-navigate',other);
  assert.equal(other.prevented,true);
  window.webContents.emit('did-frame-navigate',event(),file,200,'OK',false);
  window.webContents.emit('did-navigate-in-page',event(),file,false);
  commitOfficialNavigation(window,'https://www.figma.com/design/new');
  commitOfficialNavigation(window,'https://www.figma.com/new');
  await Promise.resolve();
  assert.equal(settled,false);

  commitOfficialNavigation(window,file);
  const result=await observed;
  assert.deepEqual(result,{url:file,fileKey:'DraftFixture123'});
  assert.equal(window.isVisible(),false);
  assert.equal(window.isDestroyed(),false);
  assert.equal(window.webContents.isDestroyed(),false);
  assert.equal(f.windows.length,2);
  assert.equal(f.opened.length,0);
});
test('an unbound draft stays pending after leaving Home or opening the same file in another project',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  const home='http://127.0.0.1:4317/home',project='http://127.0.0.1:4317/aicode-v2?id=1';
  commitOfficialNavigation(f.window,home);
  assert.equal(await f.manager.getPendingDraft(),null);
  assert.equal(f.bindingReads.length,0);
  t.mock.timers.enable({apis:['setTimeout']});
  const original=f.manager.createDraft();
  const staging=await windowAt(f,0);
  commitOfficialNavigation(f.window,project);
  t.mock.timers.tick(6_000);
  assert.equal(staging.isVisible(),false);
  const restoring=f.manager.getPendingDraft();
  assert.equal(f.bindingReads.length,0);

  commitOfficialNavigation(f.window,home);
  assert.equal(staging.isVisible(),true);
  f.window.webContents.url=project;
  f.window.webContents.emit('did-navigate-in-page',event(),project,true);
  assert.equal(staging.isVisible(),false);

  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  assert.deepEqual(await original,{url,fileKey:'DraftFixture123'});
  assert.deepEqual(await restoring,{url,fileKey:'DraftFixture123'});
  assert.equal(staging.isVisible(),false);
  assert.equal(f.manager.view,null);
  assert.deepEqual(await f.manager.createDraft(),await original);
  assert.equal(f.windows.length,1);

  const branch=url+'/branch/BranchFixture123/Review';
  f.manager.show({bounds,url:branch,projectId:'1'});
  const view=f.manager.view;
  assert.notEqual(view,staging.lastView);
  commitOfficialNavigation(view,branch);
  assert.equal((await f.manager.getPendingDraft()).fileKey,'DraftFixture123');
  f.manager.show({bounds,url,projectId:'1'});
  view.webContents.emit('did-navigate',event(),url,403,'Forbidden');
  assert.equal((await f.manager.getPendingDraft()).fileKey,'DraftFixture123');
  f.manager.show({bounds,url,projectId:'1'});
  f.manager.hide();
  commitOfficialNavigation(view,url);
  assert.equal((await f.manager.getPendingDraft()).fileKey,'DraftFixture123');
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=2');
  f.manager.show({bounds,url,projectId:'2'});
  assert.equal(view.getVisible(),true);
  assert.equal(f.manager.view,view);
  assert.deepEqual(await f.manager.getPendingDraft(),{url,fileKey:'DraftFixture123'});
});

test('verified local binding releases Home from a previously denied Figma canvas',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  const home='http://127.0.0.1:4317/home';
  commitOfficialNavigation(f.window,home);
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  const {fileKey}=await draft;

  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=1');
  f.manager.show({bounds,url,projectId:'1'});
  f.manager.view.webContents.emit('did-navigate',event(),url,403,'Forbidden');
  assert.match(f.manager.status().error,/HTTP 403/);
  commitOfficialNavigation(f.window,home);
  f.setBoundDraft(fileKey);
  assert.equal(await f.manager.getPendingDraft(),null);
  assert.equal(f.bindingReads.length,1);
  const proof=f.bindingReads[0].url;
  assert.equal(proof.origin,new URL(home).origin);
  assert.equal(proof.pathname,'/__local/figma/workspace/drafts');
  assert.deepEqual([...proof.searchParams],[['fileKey',fileKey]]);

  const next=f.manager.createDraft();
  const nextStaging=await windowAt(f,1);
  assert.equal(nextStaging.webContents.getURL(),'https://figma.new/');
  const nextURL='https://www.figma.com/design/AnotherDraft123';
  commitOfficialNavigation(nextStaging,nextURL);
  assert.deepEqual(await next,{url:nextURL,fileKey:'AnotherDraft123'});
});

test('uncertain local binding responses keep the same draft available for retry',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const fileKey='DraftFixture123',url='https://www.figma.com/design/'+fileKey;
  commitOfficialNavigation(staging,url);
  const expected=await draft;
  for(const respond of [
    ()=>Response.json({fileKey,bound:true},{status:503}),
    ()=>Response.json({fileKey:'AnotherDraft123',bound:true}),
    ()=>Response.json({fileKey,bound:'true'}),
    ()=>new Response('{'),
    ()=>{throw new DOMException('Fixture timed out','TimeoutError');},
  ]){
    f.setBindingResponse(respond);
    assert.deepEqual(await f.manager.getPendingDraft(),expected);
  }
  assert.deepEqual(await f.manager.createDraft(),expected);
  assert.equal(f.windows.length,1);
  assert.equal(staging.isDestroyed(),false);
});

test('a late proof for a previous draft cannot consume the newly created draft or its staged view',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  const first=f.manager.createDraft();
  const oldStage=await windowAt(f,0);
  const firstKey='DraftFixture123';
  commitOfficialNavigation(oldStage,'https://www.figma.com/design/'+firstKey);
  await first;
  let finishOldProof;
  f.setBindingResponse(()=>new Promise(resolve=>{finishOldProof=resolve;}));
  const restoring=f.manager.getPendingDraft();
  assert.equal(typeof finishOldProof,'function');
  f.setBindingResponse(({url})=>{
    const fileKey=url.searchParams.get('fileKey');
    return Response.json({fileKey,bound:fileKey===firstKey});
  });

  const second=f.manager.createDraft();
  const newStage=await windowAt(f,1);
  assert.equal(oldStage.isDestroyed(),true);
  assert.equal(oldStage.webContents.isDestroyed(),true);
  assert.equal(newStage.webContents.getURL(),'https://figma.new/');
  const secondURL='https://www.figma.com/design/AnotherDraft123';
  commitOfficialNavigation(newStage,secondURL);
  const expected=await second;

  finishOldProof(Response.json({fileKey:firstKey,bound:true}));
  await restoring;
  assert.deepEqual(await f.manager.getPendingDraft(),expected);
  assert.equal(newStage.isDestroyed(),false);
});

test('the exact draft with a fragment anchor resumes in the Design owner with its original native view and no second load',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const view=staging.lastView,contents=view.webContents;
  const draftURL='https://www.figma.com/design/DraftFixture123/Untitled';
  const url=draftURL+'?page-id=0-1';
  commitOfficialNavigation(staging,draftURL+'#/selection?page_id=0%3A1');
  assert.deepEqual(await draft,{url,fileKey:'DraftFixture123'});
  assert.deepEqual(contents.loads,['https://figma.new/']);
  assert.equal(f.manager.status().visible,false);

  f.setBoundDraft('DraftFixture123');
  assert.equal(await f.manager.getPendingDraft(),null);
  assert.equal(staging.isDestroyed(),false);
  f.manager.show({bounds,url,projectId:'1'});
  assert.equal(f.manager.view,null);
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=2');
  f.manager.show({bounds,url,projectId:'1'});
  assert.equal(f.manager.view,null);
  assert.equal(staging.isDestroyed(),false);

  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=1');
  const status=f.manager.show({bounds,url,projectId:'1'});
  assert.equal(status.visible,true);
  assert.equal(status.fileKey,'DraftFixture123');
  assert.equal(status.nodeId,'0:1');
  assert.equal(status.url,url);
  assert.equal(f.manager.view,view);
  assert.equal(f.manager.view.webContents,contents);
  assert.equal(f.manager.view.webContents.isDestroyed(),false);
  assert.equal(staging.isDestroyed(),true);
  assert.deepEqual(staging.children,[]);
  assert.deepEqual(f.window.children,[view]);
  assert.equal(f.manager.show({bounds,url,projectId:'1'}).url,url);
  assert.deepEqual(contents.loads,['https://figma.new/']);
  assert.equal(await f.manager.getPendingDraft(),null);
});

test('a committed draft still loading keeps its original renderer through first DOM readiness',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const contents=staging.webContents,url='https://www.figma.com/design/DraftFixture123/Untitled';
  contents.url=url;
  contents.mainFrame.url=url;
  contents.isLoadingMainFrame=()=>true;
  contents.emit('did-navigate',event(),url,200,'OK');
  const expected=await draft;

  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=1');
  const status=f.manager.show({bounds,url,projectId:'1'});
  assert.equal(status.loading,true);
  assert.equal(f.manager.view.webContents,contents);
  assert.equal(staging.isDestroyed(),true);
  assert.deepEqual(contents.loads,['https://figma.new/']);
  assert.deepEqual(await f.manager.getPendingDraft(),expected);
  contents.emit('dom-ready');
  assert.equal(f.manager.status().loading,false);
  assert.equal(f.manager.status().visible,true);
  assert.deepEqual(await f.manager.getPendingDraft(),expected);
  f.setBoundDraft(expected.fileKey);
  assert.equal(await f.manager.getPendingDraft(),null);
});

test('a crashed staged guest preserves its pending draft URL and opens only that file in a replacement view',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const crashed=staging.webContents,url='https://www.figma.com/design/DraftFixture123/Untitled';
  commitOfficialNavigation(staging,url);
  const expected=await draft;
  crashed.emit('render-process-gone',event(),{reason:'crashed'});
  assert.deepEqual(await f.manager.getPendingDraft(),expected);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(staging.isDestroyed(),true);
  assert.equal(crashed.isDestroyed(),true);

  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/aicode-v2?id=1');
  const status=f.manager.show({bounds,url,projectId:'1'});
  const replacement=f.manager.view;
  assert.equal(status.visible,false);
  assert.notEqual(replacement.webContents,crashed);
  assert.deepEqual(replacement.webContents.loads,[url]);
  assert.equal(f.windows.length,1);
  commitOfficialNavigation(replacement,url);
  assert.equal(f.manager.status().visible,true);
  assert.deepEqual(await f.manager.getPendingDraft(),expected);
});

test('staging expires without dropping the confirmed URL or creating another draft',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  t.mock.timers.enable({apis:['setTimeout']});
  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  const url='https://www.figma.com/design/DraftFixture123/Untitled';
  commitOfficialNavigation(staging,url);
  const expected=await draft;
  t.mock.timers.tick(29_999);
  assert.equal(staging.isDestroyed(),false);
  t.mock.timers.tick(1);
  assert.equal(staging.isDestroyed(),true);
  assert.equal(staging.webContents.isDestroyed(),true);
  assert.deepEqual(await f.manager.createDraft(),expected);
  assert.equal(f.windows.length,1);
});
test('a recently verified session skips the draft preflight and a sign-in redirect invalidates it',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  assert.equal((await f.manager.getStatus()).state,'signed-in');

  const draft=assert.rejects(f.manager.createDraft(),/登录已过期/);
  const staging=await windowAt(f,0);
  assert.equal(staging.webContents.getURL(),'https://figma.new/');
  assert.equal(f.probes.length,1);

  f.account.signedIn=false;
  commitOfficialNavigation(staging,'https://www.figma.com/login');
  await draft;
  assert.equal(staging.isDestroyed(),true);
  assert.equal(f.windows.length,1);

  const retry=assert.rejects(f.manager.createDraft(),/窗口已关闭/);
  const login=await windowAt(f,1);
  assert.equal(login.webContents.getURL(),'https://www.figma.com/files/recent');
  assert.equal(f.probes.length,2);
  login.close();
  await retry;
});

test('an aged sign-in verification is refreshed before creating a draft',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  t.mock.timers.enable({apis:['Date'],now:1});
  f.account.signedIn=true;
  await f.manager.getStatus();
  t.mock.timers.tick(120_001);

  const draft=f.manager.createDraft();
  const staging=await windowAt(f,0);
  assert.equal(f.probes.length,2);
  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(staging,url);
  assert.deepEqual(await draft,{url,fileKey:'DraftFixture123'});
});

test('closing or timing out the official draft never reports a file and releases staging',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  await completeOfficialLogin(f);
  commitOfficialNavigation(f.window,'http://127.0.0.1:4317/home');
  t.mock.timers.enable({apis:['setTimeout']});

  const closed=assert.rejects(f.manager.createDraft(),/窗口已关闭.*请先检查 Figma 草稿列表/);
  (await windowAt(f,1)).close();
  await closed;

  const timedOut=assert.rejects(f.manager.createDraft(),/尚未返回新草稿.*请先检查 Figma 草稿列表/);
  const window=await windowAt(f,2);
  t.mock.timers.tick(6_000);
  assert.equal(window.shown,true);
  t.mock.timers.tick(84_000);
  await timedOut;
  assert.equal(window.isDestroyed(),true);
});
test('draft staging ignores subframe and aborted loads, then stops on a later main-frame failure',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  const pending=f.manager.createDraft();
  const failed=assert.rejects(pending,/页面加载失败（-105）.*请先检查 Figma 草稿列表/);
  const staging=await windowAt(f,0);
  const contents=staging.webContents;
  const chooser='https://www.figma.com/new';
  commitOfficialNavigation(staging,chooser);
  contents.emit('did-fail-load',event(),-105,'ERR_NAME_NOT_RESOLVED',chooser,false);
  contents.emit('did-fail-load',event(),-3,'ERR_ABORTED',chooser,true);
  assert.equal(f.manager.createDraft(),pending);
  contents.emit('did-fail-load',event(),-105,'ERR_NAME_NOT_RESOLVED',chooser,true);
  await failed;
  assert.equal(staging.isDestroyed(),true);
  assert.equal(contents.listenerCount('did-fail-load'),0);
  assert.equal(contents.listenerCount('render-process-gone'),0);
  assert.equal(contents.listenerCount('destroyed'),0);
  assert.equal(f.windows.length,1);

  const retry=f.manager.createDraft();
  const next=await windowAt(f,1);
  const url='https://www.figma.com/design/DraftFixture123';
  commitOfficialNavigation(next,url);
  assert.deepEqual(await retry,{url,fileKey:'DraftFixture123'});
});
test('draft renderer exit immediately rejects and clears the delayed reveal',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  t.mock.timers.enable({apis:['setTimeout']});
  const failed=assert.rejects(f.manager.createDraft(),/网页进程已退出.*请先检查 Figma 草稿列表/);
  const staging=await windowAt(f,0);
  staging.webContents.emit('render-process-gone',event(),{reason:'crashed'});
  await failed;
  t.mock.timers.tick(6000);
  assert.equal(staging.shown,undefined);
  assert.equal(staging.isDestroyed(),true);
  assert.equal(f.windows.length,1);
});
test('a synchronous official window load failure releases navigation listeners',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  f.account.signedIn=true;
  await f.manager.getStatus();
  const WebContentsView=f.electron.WebContentsView;
  f.electron.WebContentsView=class extends WebContentsView {
    constructor(options){
      super(options);
      this.webContents.loadURL=()=>{throw new Error('fixture load failure');};
    }
  };
  await assert.rejects(f.manager.createDraft(),/页面未能打开.*请先检查 Figma 草稿列表/);
  const [staging]=f.windows;
  assert.equal(staging.isDestroyed(),true);
  assert.equal(staging.webContents.listenerCount('did-navigate'),0);
  assert.equal(staging.listenerCount('closed'),0);
});
test('isolated web resource policy enables public Figma/CDN/WSS dependencies while blocking local and privileged schemes',()=>{for(const url of ['https://www.figma.com/design/a','https://static.figma.com/app.js','https://cdn.example.com/font.woff2','wss://collab.figma.com/session','data:image/png;base64,AAAA','blob:https://www.figma.com/id'])assert.equal(host.allowsRemoteRequest(url),true,url);for(const url of ['http://127.0.0.1:4317/__local/model','https://127.0.0.1/private','https://2130706433/private','https://[::1]/private','https://[::ffff:127.0.0.1]/private','https://10.1.2.3/','https://192.168.1.1/','https://172.16.0.1/','https://host.local/','https://localhost/','ws://collab.figma.com/','file:///etc/passwd','vscode-remote://m0/workspace','https://u:p@example.com/'])assert.equal(host.allowsRemoteRequest(url),false,url);});
test('local Workbench preview exception admits only HTTPS images on official Figma host boundaries',()=>{
  for(const url of ['https://figma.com/preview.png','https://www.figma.com/preview.png','https://s3-alpha.figma.com/img/hash?signature=fixture','https://sub.static.figma.com/image.webp'])assert.equal(host.allowsFigmaThumbnailRequest({resourceType:'image',url}),true,url);
  for(const url of ['https://figma.com.evil.test/preview.png','https://evilfigma.com/preview.png','https://cdn.example.test/preview.png','https://figma.new/preview.png','http://s3-alpha.figma.com/img/hash','wss://figma.com/image','https://user:pass@figma.com/image','https://@figma.com/image','https://figma.com:443/image','https://figma.com:8443/image','https://figma.com./image','https://.figma.com/image','https://bad..figma.com/image','https://-bad.figma.com/image','https://127.0.0.1/image','https://[::1]/image','data:image/png;base64,fixture','blob:https://figma.com/id','file:///tmp/preview.png','/preview.png'])assert.equal(host.allowsFigmaThumbnailRequest({resourceType:'image',url}),false,url);
});
test('thumbnail exception never grants scripts, data requests, frames or other resource types',async()=>{
  for(const resourceType of ['script','stylesheet','xhr','fetch','mainFrame','subFrame','webSocket','font','media','other',undefined,'Image'])assert.equal(host.allowsFigmaThumbnailRequest({resourceType,url:'https://s3-alpha.figma.com/image.png'}),false,String(resourceType));
  assert.equal(host.allowsFigmaThumbnailRequest(null),false);
  const main=await fs.readFile(path.join(__dirname,'../desktop/main.cjs'),'utf8');assert.match(main,/isLocalURL\(details\.url\) \|\| \/\^\(data:\|blob:\|devtools:\)\/\.test\(details\.url\) \|\| allowsFigmaThumbnailRequest\(details\)/);
});
test('new view has no preload or Node and accurately follows bounds, URL/context, loading and route hiding',()=>{const f=fixture(),s=f.manager.show({url:'https://www.figma.com/design/A/name',bounds,projectId:1}),view=f.manager.view;assert.equal(s.url,'https://www.figma.com/design/A/name');assert.equal(s.fileKey,'A');assert.equal(s.projectId,'1');assert.equal(s.loading,true);for(const key of ['nodeIntegration','nodeIntegrationInSubFrames','webviewTag','allowRunningInsecureContent'])assert.equal(view.options.webPreferences[key],false);for(const key of ['contextIsolation','sandbox','webSecurity'])assert.equal(view.options.webPreferences[key],true);assert.equal(Object.hasOwn(view.options.webPreferences,'preload'),false);commitOfficialNavigation(view,s.url);view.webContents.emit('did-navigate-in-page',{},'https://www.figma.com/design/A/name?node-id=4-8',true);assert.equal(f.manager.status().nodeId,'4:8');view.webContents.emit('did-navigate-in-page',{},'https://www.figma.com/design/A/name?node-id=6-9',false);assert.equal(f.manager.status().nodeId,'4:8');assert.equal(f.manager.status().loading,false);f.manager.updateBounds({x:1100,y:750,width:500,height:500});assert.deepEqual(view.getBounds(),{x:1100,y:750,width:100,height:50});f.window.webContents.emit('did-start-navigation',{},'http://127.0.0.1:4317/home',false,true);assert.equal(view.visible,false);assert.equal(f.manager.status().visible,false);f.manager.dispose();assert.equal(view.webContents.closed,true);assert.equal(f.window.children.length,0);assert.equal(f.session.listenerCount('will-download'),0);});
test('requested new file B is emitted immediately and a stale A navigation cannot reset its status',()=>{const f=fixture();f.manager.show({url:'https://www.figma.com/design/A/name',bounds,projectId:'1'});f.manager.show({url:'https://www.figma.com/design/B/name',bounds,projectId:'1'});assert.equal(f.manager.status().fileKey,'B');f.manager.view.webContents.emit('did-fail-load',{},-105,'old A DNS error','https://www.figma.com/design/A/name',true);assert.equal(f.manager.status().error,null);assert.equal(f.manager.status().loading,true);f.manager.view.webContents.emit('did-navigate',{},'https://www.figma.com/design/A/name');assert.equal(f.manager.status().fileKey,'B');f.manager.view.webContents.emit('did-navigate',{},'https://www.figma.com/design/B/name?node-id=7-9');assert.equal(f.manager.status().nodeId,'7:9');f.manager.show({bounds,projectId:'2'});assert.equal(f.manager.status().url,host.DEFAULT_URL);f.manager.dispose();});
test('switching from a main file to its branch keeps the old content hidden until the branch commits',t=>{
  const f=fixture({navigationTimeoutMs:20});
  t.after(()=>f.manager.dispose());
  t.mock.timers.enable({apis:['setTimeout']});
  const main='https://www.figma.com/design/MainFileKey123/Design';
  const branch='https://www.figma.com/design/MainFileKey123/branch/BranchFileKey456/Review';
  f.manager.show({url:main,bounds,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,main);
  assert.deepEqual(f.window.children,[view]);
  const status=f.manager.show({url:branch,bounds,projectId:'1'});
  assert.equal(status.fileKey,'BranchFileKey456');
  assert.equal(status.visible,false);
  assert.deepEqual(f.window.children,[]);
  view.webContents.emit('did-navigate-in-page',event(),main+'?node-id=7-9',true);
  assert.equal(f.manager.status().nodeId,null);
  t.mock.timers.tick(20);
  commitOfficialNavigation(view,main);
  assert.match(f.manager.status().error,/加载超时/);
  assert.equal(f.manager.status().visible,false);
  assert.equal(f.manager.status().fileKey,'BranchFileKey456');
  commitOfficialNavigation(view,branch);
  assert.equal(f.manager.status().error,null);
  assert.equal(f.manager.status().visible,true);
  assert.deepEqual(f.window.children,[view]);
});

test('an explicit hash-only design navigation restores the same committed document',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/Fixture';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds});
  const view=f.manager.view;
  commitOfficialNavigation(view,url);
  const target=url+'#/selection?node_id=4%3A8';
  f.manager.show({url:target,bounds});
  assert.equal(f.manager.status().visible,false);
  view.webContents.emit('did-navigate-in-page',event(),target,true);
  assert.equal(f.manager.status().nodeId,'4:8');
  assert.equal(f.manager.status().loading,false);
  assert.equal(f.manager.status().visible,true);
});
test('reopening the same in-flight or committed target never reloads it for tracking-only URL changes',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/Fixture?node-id=1-2';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds,projectId:'1'});
  const view=f.manager.view;
  const contents=view.webContents;
  contents.url='';
  f.manager.hide();
  assert.equal(f.manager.show({url:url+'&t=tracking',bounds,projectId:'1'}).loading,true);
  assert.deepEqual(contents.loads,[url]);
  commitOfficialNavigation(view,url+'&t=tracking');
  f.manager.hide();
  assert.equal(f.manager.show({url:url+'&t=other&p=f',bounds,projectId:'1'}).loading,false);
  assert.deepEqual(contents.loads,[url]);
  const different=url.replace('1-2','1-3');
  f.manager.show({url:different,bounds,projectId:'1'});
  assert.deepEqual(contents.loads,[url,different]);
});
test('the same Figma file and node reuse the view across canonical URL changes',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey?node-id=1-2';
  const canonical='https://figma.com/file/FixtureKey/Untitled?node_id=1%3A2&p=f&t=tracked';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,canonical);
  f.manager.hide();
  assert.equal(f.manager.show({url,bounds,projectId:'1'}).visible,true);
  assert.deepEqual(view.webContents.loads,[url]);
  assert.equal(f.manager.status().nodeId,'1:2');

  const revision=url+'&version-id=version123';
  f.manager.show({url:revision,bounds,projectId:'1'});
  assert.deepEqual(view.webContents.loads,[url,revision]);
  commitOfficialNavigation(view,revision);
  const branch='https://www.figma.com/design/FixtureKey/branch/DraftBranch123/Untitled?node-id=1-2';
  f.manager.show({url:branch,bounds,projectId:'1'});
  assert.deepEqual(view.webContents.loads,[url,revision,branch]);
});

test('the committed top-level DOM can become usable before slow Figma subresources finish',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/Fixture';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds,projectId:'1'});
  const contents=f.manager.view.webContents;
  contents.emit('dom-ready');
  assert.equal(f.manager.status().loading,true);
  contents.emit('did-navigate',event(),url,200);
  assert.equal(f.manager.status().visible,true);
  assert.equal(f.manager.status().loading,true);
  contents.url='https://www.figma.com/design/PreviousFixture';
  contents.emit('dom-ready');
  assert.equal(f.manager.status().loading,true);
  contents.url=url;
  contents.emit('dom-ready');
  assert.equal(f.manager.status().loading,false);
  assert.equal(f.manager.status().visible,true);
  assert.equal(f.manager.status().error,null);
});

test('reopening a draft replaces a destroyed in-flight renderer and navigates the new one',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/Fixture';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds,projectId:'1'});
  const oldView=f.manager.view,oldContents=oldView.webContents;
  assert.equal(f.manager.status().loading,true);
  delete oldView.webContents;
  assert.equal(f.manager.show({url,bounds,projectId:'1'}).loading,true);
  const replacement=f.manager.view;
  assert.notEqual(replacement,oldView);
  assert.deepEqual(replacement.webContents.loads,[url]);
  oldContents.emit('did-navigate',event(),url,200);
  assert.equal(f.manager.status().visible,false);
  commitOfficialNavigation(replacement,url);
  assert.equal(f.manager.status().loading,false);
  assert.equal(f.manager.status().visible,true);
});

test('only top-level document loads change the busy state or accept load outcomes',t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/Fixture';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds});
  const view=f.manager.view;
  const contents=view.webContents;
  contents.emit('did-stop-loading');
  assert.equal(f.manager.status().loading,true);
  commitOfficialNavigation(view,url);
  contents.emit('did-start-loading');
  contents.emit('did-start-navigation',{url:'https://www.figma.com/widget',isMainFrame:false,isSameDocument:false});
  contents.emit('did-start-navigation',{url:url+'?node-id=1-2',isMainFrame:true,isSameDocument:true});
  assert.equal(f.manager.status().loading,false);
  contents.emit('did-start-navigation',{url,isMainFrame:true,isSameDocument:false});
  assert.equal(f.manager.status().loading,true);
  contents.emit('did-navigate',event(),url,503);
  assert.match(f.manager.status().error,/HTTP 503/);
  assert.equal(f.manager.status().loading,false);
  assert.equal(view.getVisible(),false);
  f.manager.show({url,bounds});
  commitOfficialNavigation(view,url);
  assert.equal(f.manager.status().error,null);
  assert.equal(view.getVisible(),true);
});

test('passive resumes and opening the official app do not repeat a denied canvas request',async t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureA/Fixture';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds});
  const view=f.manager.view;
  view.webContents.emit('did-navigate',event(),url,403,'Forbidden');
  assert.match(f.manager.status().error,/内嵌画布请求（HTTP 403）/);
  assert.equal(view.getVisible(),false);
  await f.manager.openExternal(url);
  assert.deepEqual(f.opened,[url]);
  f.manager.hide();
  const resumed=f.manager.show({url:url+'?t=tracking',bounds,retryFailed:false});
  assert.match(resumed.error,/HTTP 403/);
  assert.equal(resumed.loading,false);
  assert.deepEqual(view.webContents.loads,[url]);

  f.manager.show({url,bounds,retryFailed:true});
  assert.deepEqual(view.webContents.loads,[url,url]);
  view.webContents.emit('did-navigate',event(),url,429,'Too Many Requests');
  assert.match(f.manager.status().error,/请求过于频繁（HTTP 429）/);
  const differentFile='https://www.figma.com/design/FixtureB/Second';
  f.manager.show({url:differentFile,bounds,retryFailed:false});
  assert.deepEqual(view.webContents.loads,[url,url,differentFile]);
  commitOfficialNavigation(view,differentFile);
  assert.equal(f.manager.status().error,null);
  assert.equal(view.getVisible(),true);
});

test('owner navigation prevents stale status requests from restoring the remote view on Projects',t=>{
  const f=fixture(),owner=f.window.webContents;
  t.after(()=>f.manager.dispose());
  const ownerDesign='http://127.0.0.1:4317/aicode-v2?id=1';
  const projects='http://127.0.0.1:4317/__local/projects';
  const url='https://www.figma.com/design/FixtureKey/Fixture';
  owner.url=ownerDesign;
  const open=()=>f.manager.show({url,bounds,projectId:'1'});
  assert.equal(open().visible,false);
  const view=f.manager.view;
  assert.deepEqual(f.window.children,[]);
  commitOfficialNavigation(view,url);
  assert.deepEqual(f.window.children,[view]);
  assert.equal(f.manager.show({url,bounds,projectId:'2'}).visible,true);
  assert.equal(f.manager.status().projectId,'1');
  view.webContents.isFocused=()=>true;
  let focusRestored=0;
  owner.focus=()=>{focusRestored++;};
  owner.emit('did-start-navigation',{url:projects,isMainFrame:true,isSameDocument:false});
  assert.equal(focusRestored,1);
  assert.deepEqual(f.window.children,[]);
  assert.equal(view.webContents.isDestroyed(),false);
  assert.equal(open().visible,false);
  owner.url=projects;
  owner.emit('did-navigate',event(),projects,200);
  assert.equal(open().visible,false);
  f.manager.updateBounds(bounds);
  assert.equal(view.getVisible(),false);
  assert.deepEqual(f.window.children,[]);
  owner.emit('did-start-navigation',{url:ownerDesign,isMainFrame:true,isSameDocument:false});
  owner.url=ownerDesign;
  owner.emit('did-navigate',event(),ownerDesign,200);
  assert.equal(open().visible,true);
  assert.equal(f.manager.view,view);
  assert.deepEqual(f.window.children,[view]);
  assert.deepEqual(view.webContents.loads,[url]);
});

test('a cancelled owner navigation restores the existing Figma view without asking the renderer to show it again',t=>{
  const f=fixture(),owner=f.window.webContents;
  t.after(()=>f.manager.dispose());
  const design='http://127.0.0.1:4317/aicode-v2?id=1',home='http://127.0.0.1:4317/home';
  const projects='http://127.0.0.1:4317/__local/projects',url='https://www.figma.com/design/FixtureKey/Fixture';
  owner.url=design;
  f.manager.show({url,bounds,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,url);
  assert.equal(f.manager.status().visible,true);

  owner.emit('did-start-navigation',{url:home,isMainFrame:true,isSameDocument:false});
  assert.equal(f.manager.show({url,bounds,projectId:'1'}).visible,false);
  owner.emit('did-start-navigation',{url:projects,isMainFrame:true,isSameDocument:false});
  owner.emit('did-fail-provisional-load',event(),-3,'ERR_ABORTED',home,true);
  owner.emit('did-fail-provisional-load',event(),-3,'ERR_ABORTED',projects,false);
  assert.equal(f.manager.status().visible,false);
  owner.emit('did-fail-provisional-load',event(),-3,'ERR_ABORTED',projects,true);

  assert.equal(f.manager.status().visible,true);
  assert.equal(f.events.at(-1).visible,true);
  assert.equal(f.manager.view,view);
  assert.deepEqual(f.window.children,[view]);
  assert.deepEqual(view.webContents.loads,[url]);
});

test('an explicit hide or a committed owner route prevents a late navigation failure from restoring Figma',t=>{
  const f=fixture(),owner=f.window.webContents;
  t.after(()=>f.manager.dispose());
  const design='http://127.0.0.1:4317/aicode-v2?id=1',home='http://127.0.0.1:4317/home';
  const url='https://www.figma.com/design/FixtureKey/Fixture';
  owner.url=design;
  f.manager.show({url,bounds,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,url);

  owner.emit('did-start-navigation',{url:home,isMainFrame:true,isSameDocument:false});
  f.manager.hide();
  owner.emit('did-fail-provisional-load',event(),-3,'ERR_ABORTED',home,true);
  assert.equal(f.manager.status().visible,false);

  assert.equal(f.manager.show({url,bounds,projectId:'1'}).visible,true);
  owner.emit('did-start-navigation',{url:home,isMainFrame:true,isSameDocument:false});
  commitOfficialNavigation(f.window,home);
  owner.emit('did-fail-load',event(),-3,'ERR_ABORTED',home,true);
  assert.equal(f.manager.status().visible,false);
  assert.deepEqual(f.window.children,[]);
  assert.deepEqual(view.webContents.loads,[url]);
});

test('an owner load that stops before commit restores only after the current navigation ends',async t=>{
  const f=fixture(),owner=f.window.webContents;
  t.after(()=>f.manager.dispose());
  const home='http://127.0.0.1:4317/home',url='https://www.figma.com/design/FixtureKey/Fixture';
  f.manager.show({url,bounds});
  const view=f.manager.view;
  commitOfficialNavigation(view,url);
  const start=()=>owner.emit('did-start-navigation',{url:home,isMainFrame:true,isSameDocument:false});
  const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));

  start();
  owner.emit('did-stop-loading');
  start();
  await nextTurn();
  assert.equal(f.manager.status().visible,false);
  owner.isLoadingMainFrame=()=>true;
  owner.emit('did-stop-loading');
  await nextTurn();
  assert.equal(f.manager.status().visible,false);
  owner.isLoadingMainFrame=()=>false;
  owner.emit('did-stop-loading');
  await nextTurn();
  assert.equal(f.manager.status().visible,true);

  start();
  owner.mainFrame={...owner.mainFrame};
  owner.emit('did-stop-loading');
  await nextTurn();
  assert.equal(f.manager.status().visible,false);
  assert.deepEqual(view.webContents.loads,[url]);
});

test('a stalled Figma renderer reveals the recovery UI and accepts a late successful load',t=>{
  const f=fixture({navigationTimeoutMs:20}),url='https://www.figma.com/design/FixtureKey/Fixture';
  t.after(()=>f.manager.dispose());
  t.mock.timers.enable({apis:['setTimeout']});
  f.manager.show({url,bounds});
  const view=f.manager.view;
  t.mock.timers.tick(20);
  assert.match(f.manager.status().error,/加载超时/);
  assert.equal(f.manager.status().loading,false);
  assert.equal(view.getVisible(),false);
  commitOfficialNavigation(view,url);
  assert.equal(f.manager.status().error,null);
  assert.equal(view.getVisible(),true);
});
test('a visible crashed Figma draft gets one same-file recovery in its original session',async t=>{
  const f=fixture(),url='https://www.figma.com/design/FixtureKey/branch/BranchKey/Fixture?node-id=4-2';
  t.after(()=>f.manager.dispose());
  f.manager.show({url,bounds,projectId:1});
  const previous=f.manager.view,contents=previous.webContents;
  commitOfficialNavigation(previous,url);
  contents.emit('render-process-gone',event(),{reason:'crashed'});
  assert.equal(f.manager.status().recovering,true);
  assert.equal(f.manager.status().visible,false);
  await new Promise(resolve=>setImmediate(resolve));
  const retryView=f.manager.view;
  assert.notEqual(retryView,previous);
  assert.equal(contents.closed,true);
  assert.equal(retryView.options.webPreferences.session,f.session);
  assert.deepEqual(retryView.webContents.loads,[url]);
  contents.emit('did-fail-load',event(),-2,'Old renderer',url,true);
  assert.equal(f.manager.status().error,null);
  commitOfficialNavigation(retryView,url);
  assert.equal(f.manager.status().recovering,false);
  assert.equal(f.manager.status().visible,true);

  retryView.webContents.emit('render-process-gone',event(),{reason:'crashed'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.manager.view,null);
  assert.equal(f.manager.status().recovering,false);
  assert.match(f.manager.status().error,/请重新打开稿件/);
  f.manager.show({url,bounds,projectId:1});
  assert.deepEqual(f.manager.view.webContents.loads,[url]);
});
test('a scheduled Figma renderer recovery does not reopen a hidden or superseded draft',async t=>{
  const f=fixture(),first='https://www.figma.com/design/FixtureA/A',second='https://www.figma.com/design/FixtureB/B';
  t.after(()=>f.manager.dispose());
  f.manager.show({url:first,bounds,projectId:'1'});
  const previous=f.manager.view;
  commitOfficialNavigation(previous,first);
  previous.webContents.emit('render-process-gone',event(),{reason:'killed'});
  f.manager.show({url:second,bounds,projectId:'1'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.manager.view.webContents.loads,[second]);
  assert.equal(f.manager.status().recovering,false);
  const current=f.manager.view;
  commitOfficialNavigation(current,second);
  f.manager.hide();
  current.webContents.emit('render-process-gone',event(),{reason:'crashed'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.manager.view,null);
  assert.equal(f.manager.status().visible,false);
});
test('clipboard permissions require own visible Figma main frame and a recent real input event',()=>{const f=fixture();f.manager.show({bounds});const c=f.manager.view.webContents;c.url='https://www.figma.com/design/a/name';const request=(name,details={isMainFrame:true,requestingUrl:c.url})=>{let result;f.session.permission(c,name,value=>result=value,details);return result;};assert.equal(request('clipboard-read'),false);c.emit('before-mouse-event',{}, {type:'mouseDown'});assert.equal(request('clipboard-read'),true);assert.equal(request('clipboard-sanitized-write'),true);assert.equal(request('fileSystem'),false);assert.equal(request('media'),false);assert.equal(request('clipboard-read',{isMainFrame:false,requestingUrl:c.url}),false);f.manager.hide();assert.equal(request('clipboard-read'),false);f.manager.dispose();});
test('downloads require user interaction and retain a native save dialog rather than an automatic path',()=>{const f=fixture();f.manager.show({bounds});const c=f.manager.view.webContents;c.url='https://www.figma.com/design/a/name';const item={getFilename:()=>'/../../export.svg',setSaveDialogOptions(value){this.options=value;}};let e=event();f.session.emit('will-download',e,item,c);assert.equal(e.prevented,true);c.emit('before-input-event',{}, {type:'keyDown'});e=event();f.session.emit('will-download',e,item,c);assert.equal(e.prevented,false);assert.equal(item.options.defaultPath,'/tmp/export.svg');assert.equal(Object.hasOwn(item,'savePath'),false);e=event();f.session.emit('will-download',e,item,new Contents());assert.equal(e.prevented,true);f.manager.dispose();});
test('login popups stay sandboxed without preload, reject local URLs and are destroyed with their owner',()=>{const f=fixture();f.manager.show({bounds});const c=f.manager.view.webContents;const allowed=c.popup({url:'https://accounts.google.com/o/oauth2/auth'});assert.equal(allowed.action,'allow');assert.equal(allowed.overrideBrowserWindowOptions.webPreferences.nodeIntegration,false);assert.equal(Object.hasOwn(allowed.overrideBrowserWindowOptions.webPreferences,'preload'),false);assert.equal(c.popup({url:'http://127.0.0.1:4317/__local/settings'}).action,'deny');assert.equal(c.popup({url:'file:///tmp/x'}).action,'deny');const popup=new Window();c.emit('did-create-window',popup);const e=event();popup.webContents.emit('will-navigate',e,'http://127.0.0.1:4317');assert.equal(e.prevented,true);f.manager.dispose();assert.equal(popup.destroyed,true);});
test('an auth popup resumes the same signed-out design only after verifying the shared session',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  const file='https://www.figma.com/design/DraftFixture123/Untitled';
  f.manager.show({bounds,url:file,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,'https://www.figma.com/login');
  const first=new Window();
  view.webContents.emit('did-create-window',first);
  const official={...event(),url:'https://www.figma.com/files/recent'};
  first.webContents.emit('will-navigate',official);
  assert.equal(official.prevented,false);
  const untrusted={...event(),url:'http://127.0.0.1:4317/__local/settings'};
  first.webContents.emit('will-navigate',untrusted);
  assert.equal(untrusted.prevented,true);
  first.destroy();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.webContents.loads,[file]);

  const second=new Window();
  view.webContents.emit('did-create-window',second);
  f.account.signedIn=true;
  second.destroy();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.webContents.loads,[file,file]);
  assert.equal(view.webContents.reloaded,undefined);
});
test('a late auth result and links from an old popup cannot replace an unrelated current draft',async t=>{
  const f=officialWindowFixture();
  t.after(()=>f.manager.dispose());
  const original='https://www.figma.com/design/DraftFixture123/Original';
  const target='https://www.figma.com/design/DraftFixture456/Current';
  f.manager.show({bounds,url:original,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,'https://www.figma.com/login');
  const closed=new Window(),stillOpen=new Window();
  view.webContents.emit('did-create-window',closed);
  view.webContents.emit('did-create-window',stillOpen);
  let verify;
  f.manager.getStatus=()=>new Promise(resolve=>{verify=resolve;});
  closed.destroy();
  assert.equal(typeof verify,'function');

  f.manager.show({bounds,url:target,projectId:'2'});
  commitOfficialNavigation(view,target);
  stillOpen.webContents.popup({url:original});
  stillOpen.destroy();
  verify({state:'signed-in'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.webContents.loads,[original,target]);
  assert.equal(view.webContents.reloaded,undefined);
  assert.equal(f.manager.status().fileKey,'DraftFixture456');
});
test('subframe redirects leave the main Figma view and login windows alone',()=>{
  const f=fixture(),file='https://www.figma.com/design/A/name';
  f.manager.show({url:file,bounds});
  const contents=f.manager.view.webContents;
  function redirect(url,isMainFrame){
    const details={...event(),url,isMainFrame};
    contents.emit('will-redirect',details,url,false,isMainFrame);
    return details;
  }
  const tracking='https://tracking.example.test/activity;frm=2';
  assert.equal(redirect(tracking,false).prevented,false);
  assert.equal(redirect('https://marketing.figma.com/frame',false).prevented,false);
  assert.equal(f.manager.requestedURL,file);
  assert.equal(f.manager.authWindows.size,0);

  const next='https://www.figma.com/design/B/name';
  assert.equal(redirect(next,true).prevented,false);
  assert.equal(f.manager.requestedURL,next);
  assert.equal(redirect('http://localhost:4317/__local/settings',true).prevented,true);
  assert.equal(f.manager.authWindows.size,0);
  const login='https://accounts.google.com/o/oauth2/auth';
  assert.equal(redirect(login,true).prevented,true);
  assert.deepEqual([...f.manager.authWindows].map(window=>window.webContents.getURL()),[login]);
  f.manager.dispose();
});
test('Figma bridge identity accepts only the local parent main frame',()=>{const f=fixture(),wc=f.window.webContents,frame=wc.mainFrame;assert.equal(host.isTrustedLocalMainFrame({sender:wc,senderFrame:frame},f.window,'http://127.0.0.1:4317'),true);assert.equal(host.isTrustedLocalMainFrame({sender:wc,senderFrame:{url:frame.url}},f.window,'http://127.0.0.1:4317'),false);assert.equal(host.isTrustedLocalMainFrame({sender:new Contents(),senderFrame:frame},f.window,'http://127.0.0.1:4317'),false);frame.url='https://www.figma.com/design/a/name';assert.equal(host.isTrustedLocalMainFrame({sender:wc,senderFrame:frame},f.window,'http://127.0.0.1:4317'),false);f.manager.dispose();});
test('reveal obtains metadata from the backend, checks project and realpath and cannot reveal a renderer supplied file',async t=>{const directory=await fs.mkdtemp(path.join(os.tmpdir(),'m0-figma-host-')),plugin=path.join(directory,'.local-data/figma-plugin/project-one');await fs.mkdir(plugin,{recursive:true});const manifest=path.join(plugin,'manifest.json');await fs.writeFile(manifest,'{}');t.after(()=>fs.rm(directory,{recursive:true,force:true}));let metadata={pluginDirectory:plugin,manifestPath:manifest,projectId:1};const f=fixture({root:directory,fetch:async url=>{assert.equal(new URL(url).pathname,'/__local/figma/metadata');assert.equal(new URL(url).searchParams.get('projectId'),'1');return{ok:true,json:async()=>metadata};}});const result=await f.manager.revealBridgePlugin({projectId:'1',manifestPath:'/etc/passwd'});assert.equal(result.revealed,true);assert.deepEqual(f.revealed,[await fs.realpath(manifest)]);metadata={...metadata,projectId:2};await assert.rejects(f.manager.revealBridgePlugin({projectId:'1'}),/上下文/);const outside=path.join(directory,'outside');await fs.mkdir(outside);await fs.writeFile(path.join(outside,'manifest.json'),'{}');metadata={pluginDirectory:outside,manifestPath:path.join(outside,'manifest.json'),projectId:1};await assert.rejects(f.manager.revealBridgePlugin({projectId:'1'}),/不属于/);f.manager.dispose();});
test('preload exposes narrow account, draft and host operations with a removable status listener',async()=>{
  const source=await fs.readFile(path.join(__dirname,'../desktop/preload.cjs'),'utf8');
  const ipc=new EventEmitter(),calls=[],exposed=new Map();
  ipc.invoke=(...args)=>{calls.push(args);return Promise.resolve(true);};
  vm.runInNewContext(source,{require:name=>{
    assert.equal(name,'electron');
    return{contextBridge:{exposeInMainWorld:(name,value)=>exposed.set(name,value)},ipcRenderer:ipc};
  }});
  assert.deepEqual([...exposed.keys()].sort(),['m0LocalDesktop','m0LocalFigma']);
  const account=exposed.get('m0LocalFigma'),{figmaHost}=exposed.get('m0LocalDesktop');
  assert.deepEqual(Object.keys(account).sort(),['createDraft','getPendingDraft','getStatus','login']);
  assert.deepEqual(Object.keys(figmaHost).sort(),['available','clearHeatmap','getStatus','hide','onHeatmapStatus','onStatus','openExternal','revealBridgePlugin','setHeatmap','show','updateBounds'].sort());
  await account.getStatus();
  await account.login();
  await account.createDraft();
  await account.getPendingDraft();
  assert.deepEqual(calls,[['m0-local:figma-host','getAccountStatus'],['m0-local:figma-host','login'],['m0-local:figma-host','createDraft'],['m0-local:figma-host','getPendingDraft']]);
  await figmaHost.show({bounds,url:'https://figma.new'});
  assert.equal(calls[4][0],'m0-local:figma-host');
  let seen;
  const unsubscribe=figmaHost.onStatus(status=>seen=status);
  ipc.emit('m0-local:figma-status',{}, {url:'https://figma.new/'});
  assert.equal(seen.url,'https://figma.new/');
  unsubscribe();
  assert.equal(ipc.listenerCount('m0-local:figma-status'),0);
  await figmaHost.setHeatmap({scope:'page',filter:'all'});
  await figmaHost.clearHeatmap();
  assert.deepEqual(calls.slice(-2),[['m0-local:figma-host','setHeatmap',{scope:'page',filter:'all'}],['m0-local:figma-host','clearHeatmap']]);
  const stopHeatmap=figmaHost.onHeatmapStatus(status=>seen=status);
  ipc.emit('m0-local:figma-heatmap-status',{}, {active:true});
  assert.deepEqual(seen,{active:true});
  stopHeatmap();
  assert.equal(ipc.listenerCount('m0-local:figma-heatmap-status'),0);
});

test('records viewport proof only from an accepted pull by the exact committed opaque Figma guest',()=>{
  const f=fixture();
  const url='https://www.figma.com/design/A/name';
  f.manager.show({url,bounds,projectId:'1'});
  const contents=f.manager.view.webContents;
  contents.emit('did-navigate',{},url,200);
  contents.emit('did-finish-load');
  const frame={url:'about:srcdoc',origin:'null',top:contents.mainFrame,detached:false};
  const pull={url:'http://localhost:4317/__local/figma/bridge/pull?fileKey=A&sessionId=TestSession',
    method:'GET',statusCode:200,resourceType:'xhr',frame,webContentsId:contents.id};
  for(const details of [
    {...pull,statusCode:403}, {...pull,method:'OPTIONS'}, {...pull,webContentsId:123456}, {...pull,frame:contents.mainFrame},
    {...pull,url:pull.url+'&fileKey=A'}, {...pull,url:pull.url.replace('fileKey=A','fileKey=B')},
  ])f.manager.observeHeatmapPull(details);
  assert.equal(f.manager.heatmap.pulls.size,0);
  f.manager.observeHeatmapPull(pull);
  assert.equal(f.manager.heatmap.pulls.size,1);
  f.manager.show({url:'https://www.figma.com/design/B/name',bounds,projectId:'1'});
  assert.equal(f.manager.heatmap.pulls.size,0);
  f.manager.observeHeatmapPull(pull);
  assert.equal(f.manager.heatmap.pulls.size,0);
  f.manager.dispose();
});

function bridgeFixture(){
  const f=fixture();f.manager.show({url:'https://www.figma.com/design/A/name',bounds});
  const contents=f.manager.view.webContents,frame={url:'about:srcdoc',origin:'null',top:contents.mainFrame,detached:false};
  contents.mainFrame.framesInSubtree.push(frame);
  const request={url:'http://localhost:4317/__local/figma/bridge/pair',method:'POST',resourceType:'xhr',webContentsId:contents.id,frame,requestHeaders:{Origin:'null','Content-Type':'application/json'}};
  return{...f,contents,frame,request};
}
test('only the configured four plugin bridge routes and their real methods can leave an opaque child frame',()=>{
  const f=bridgeFixture(),{contents,request}=f,base=f.manager.baseURL;
  for(const hostname of ['127.0.0.1','localhost']){
    for(const[route,method]of [['pair','POST'],['selection','POST'],['pull','GET'],['ack','POST']]){
      const url=`http://${hostname}:4317/__local/figma/bridge/${route}`+(route==='pull'?'?fileKey=A&sessionId=S':'');
      const details={...request,url,method};
      assert.equal(host.allowsBridgeRequest(details,base,contents),true,url);
      assert.equal(host.allowsBridgeRequest({...details,method:'DELETE'},base,contents),false,url);
      let result;f.session.request(details,value=>result=value);assert.equal(result.cancel,false,url);
    }
  }
  for(const url of [
    'http://127.0.0.1:4317/__local/rpc','http://localhost:4317/__local/model',
    'http://localhost:4317/__local/figma/bridge/commands','http://127.0.0.1:4317/__local/figma/bridge/status',
    'http://localhost:4317/__local/figma/bridge/pair/','http://127.0.0.1:4318/__local/figma/bridge/pair',
    'http://localhost:4318/__local/figma/bridge/pair','http://localhost.evil.test:4317/__local/figma/bridge/pair',
    'http://other.localhost:4317/__local/figma/bridge/pair','http://localhost.:4317/__local/figma/bridge/pair',
    'http://[::1]:4317/__local/figma/bridge/pair','https://localhost:4317/__local/figma/bridge/pair',
  ])assert.equal(host.allowsBridgeRequest({...request,url},base,contents),false,url);
  for(const patch of [{resourceType:'mainFrame'},{resourceType:'image'},{method:'GET'},{frame:contents.mainFrame},{frame:null},{webContentsId:contents.id+1},{frame:{...f.frame,origin:'https://www.figma.com'}},{frame:{...f.frame,top:new Contents().mainFrame}}])assert.equal(host.allowsBridgeRequest({...request,...patch},base,contents),false,JSON.stringify(patch,(_,v)=>typeof v==='object'&&v?.top?'frame':v));
  assert.equal(host.allowsBridgeRequest({...request,url:request.url.replace(':4317',':4359')},'http://127.0.0.1:4359',contents),true);
  f.manager.dispose();
});
test('bridge headers preserve browser Origin:null and allow only the required CORS preflight method and headers',()=>{
  const f=bridgeFixture(),{contents,request}=f,base=f.manager.baseURL;
  assert.equal(host.allowsBridgeHeaders(request,base,contents),true);
  for(const headers of [{},{Origin:'https://www.figma.com'},{Origin:'http://127.0.0.1:4317'},{Origin:'null',Authorization:'anything'}]){
    // Authorization is validated by the backend; it is never synthesized here.
    assert.equal(host.allowsBridgeHeaders({...request,requestHeaders:headers},base,contents),headers.Origin==='null');
  }
  const preflight={...request,method:'OPTIONS',resourceType:'other',requestHeaders:{Origin:'null','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization, content-type'}};
  assert.equal(host.allowsBridgeHeaders(preflight,base,contents),true);
  for(const headers of [{'Access-Control-Request-Method':'GET'},{'Access-Control-Request-Headers':'x-admin-token'}])assert.equal(host.allowsBridgeHeaders({...preflight,requestHeaders:{...preflight.requestHeaders,...headers}},base,contents),false);
  let result;f.session.headers(request,value=>result=value);assert.equal(result.cancel,false);assert.equal(result.requestHeaders,request.requestHeaders);
  f.session.headers({...request,requestHeaders:{Origin:'https://www.figma.com'}},value=>result=value);assert.equal(result.cancel,true);
  f.manager.dispose();
});
test('loopback network permission is limited to own opaque child and cannot grant the Figma main frame or LAN permission',()=>{
  const f=bridgeFixture(),details={isMainFrame:false,requestingUrl:f.frame.url};
  const check=(contents,name,origin='null',d=details)=>f.session.check(contents,name,origin,d);
  assert.equal(check(f.contents,'local-network-access'),true);assert.equal(check(f.contents,'loopback-network'),true);
  assert.equal(check(f.contents,'local-network'),false);assert.equal(check(f.contents,'local-network-access','https://www.figma.com'),false);
  assert.equal(check(f.contents,'loopback-network','http://localhost:4317'),false);
  assert.equal(check(f.contents,'loopback-network','null',{...details,requestingUrl:f.request.url}),false);
  assert.equal(check(f.contents,'local-network-access','null',{isMainFrame:true,requestingUrl:f.contents.getURL()}),false);
  assert.equal(check(new Contents(),'local-network-access'),false);assert.equal(check(null,'local-network-access'),false);
  let allowed;f.session.permission(f.contents,'local-network-access',value=>allowed=value,details);assert.equal(allowed,true);
  f.frame.origin='https://evil.example';assert.equal(check(f.contents,'local-network-access'),false);
  f.manager.dispose();
});
test('clean Figma page closes only through waitForBeforeUnload and releases its owned view',async()=>{
  const f=fixture();f.manager.show({bounds});const contents=f.manager.view.webContents;
  assert.equal(await f.manager.prepareClose(),true);assert.deepEqual(contents.closeOptions,{waitForBeforeUnload:true});
  assert.equal(f.manager.hasLivePage(),false);assert.equal(f.window.children.length,0);f.manager.dispose();
});
test('attached Figma view closes when Electron clears its webContents before the destroyed event',async()=>{
  const f=fixture();
  const url='https://www.figma.com/design/FixtureClose/Example';
  f.manager.show({bounds,url});
  const view=f.manager.view,contents=view.webContents;
  commitOfficialNavigation(view,url);
  assert.equal(f.window.children.length,1);
  contents.close=options=>{
    assert.deepEqual(options,{waitForBeforeUnload:true});
    contents.closed=true;
    delete view.webContents;
    contents.emit('destroyed');
  };
  assert.equal(await f.manager.prepareClose(),true);
  assert.equal(f.manager.hasLivePage(),false);
  assert.equal(f.manager.view,null);
  assert.equal(f.window.children.length,0);
  assert.doesNotThrow(()=>f.manager.dispose());
});
test('close, layout and status tolerate a native view whose webContents is already cleared',async t=>{
  const f=fixture();
  t.after(()=>f.manager.dispose());
  const url='https://www.figma.com/design/FixtureClose/Example';
  f.manager.show({bounds,url});
  const view=f.manager.view;
  commitOfficialNavigation(view,url);
  assert.equal(f.window.children.length,1);
  delete view.webContents;
  view.getBounds=()=>{throw Error('Object has been destroyed');};
  assert.equal(f.manager.hasLivePage(),false);
  assert.equal(await f.manager.prepareClose(),true);
  assert.deepEqual(f.manager.status().bounds,bounds);
  assert.equal(f.manager.updateBounds(bounds).visible,false);
  assert.equal(f.window.children.length,0);
  assert.equal(f.manager.show({url,bounds}).loading,true);
  assert.notEqual(f.manager.view,view);
});
test('a real prevented unload can retain the Figma page; explicit leave permits a later close',async()=>{
  const f=fixture();f.manager.show({bounds});const contents=f.manager.view.webContents;contents.preventUnload=true;
  assert.equal(await f.manager.prepareClose(),false);assert.equal(contents.closed,false);assert.equal(f.manager.hasLivePage(),true);
  f.electron.dialog.showMessageBoxSync=()=>1;assert.equal(await f.manager.prepareClose(),true);assert.equal(contents.closed,true);f.manager.dispose();
});
test('choosing to stay after a draft switch immediately restores the original committed view',async t=>{
  const f=fixture();
  t.after(()=>f.manager.dispose());
  const original='https://www.figma.com/design/DraftFixture123/Original?node-id=4-2';
  const target='https://www.figma.com/design/DraftFixture456/Next';
  f.manager.show({bounds,url:original,projectId:'1'});
  const view=f.manager.view,contents=view.webContents;
  commitOfficialNavigation(view,original);
  contents.loadURL=url=>{
    contents.loads.push(url);
    const stay=event();
    contents.emit('will-prevent-unload',stay);
    assert.equal(stay.prevented,false);
    return Promise.reject(Object.assign(Error('navigation stopped'),{code:'ERR_ABORTED'}));
  };
  const restored=f.manager.show({bounds,url:target,projectId:'1'});
  assert.equal(restored.loading,false);
  assert.equal(restored.error,null);
  assert.equal(restored.canceledNavigation,true);
  assert.equal(restored.url,original);
  assert.equal(restored.nodeId,'4:2');
  assert.equal(restored.visible,true);
  assert.equal(contents.isDestroyed(),false);
  assert.deepEqual(contents.loads,[original,target]);
  assert.equal(f.manager.show({bounds,projectId:'1'}).url,original);
  assert.deepEqual(contents.loads,[original,target]);
});
test('canceling a draft switch never attaches a previous project canvas to a different project',t=>{
  const f=fixture();
  t.after(()=>f.manager.dispose());
  const original='https://www.figma.com/design/DraftFixture123/Original';
  const target='https://www.figma.com/design/DraftFixture456/Next';
  f.manager.show({bounds,url:original,projectId:'1'});
  const view=f.manager.view;
  commitOfficialNavigation(view,original);
  view.webContents.loadURL=()=>{
    view.webContents.emit('will-prevent-unload',event());
    return Promise.reject(Object.assign(Error('navigation stopped'),{code:'ERR_ABORTED'}));
  };
  const stopped=f.manager.show({bounds,url:target,projectId:'2'});
  assert.equal(stopped.loading,false);
  assert.equal(stopped.canceledNavigation,false);
  assert.match(stopped.error,/已留在原来的 Figma 页面/);
  assert.equal(stopped.visible,false);
  assert.equal(stopped.projectId,'2');
  assert.equal(view.webContents.getURL(),original);
});
test('unresponsive Figma close fails closed and cleans listeners instead of silently destroying the page',async()=>{
  const f=fixture();f.manager.show({bounds});const contents=f.manager.view.webContents,close=contents.close;
  contents.close=()=>{};const pending=f.manager.prepareClose({timeoutMs:15});assert.equal(f.manager.prepareClose(),pending);
  await assert.rejects(pending,error=>error.code==='FIGMA_CLOSE_FAILED');assert.equal(contents.closed,false);assert.equal(contents.listenerCount('destroyed'),0);
  contents.close=close;f.manager.dispose();
});
test('modal suspend/resume preserves an internally reached login URL without admitting it as a new external URL',()=>{
  const f=fixture(),login='https://www.figma.com/login?is_not_gen_0=true';
  assert.throws(()=>f.manager.show({url:login,bounds,projectId:'1'}));
  f.manager.show({url:'https://www.figma.com/files',bounds,projectId:'1'});const contents=f.manager.view.webContents;
  contents.url=login;contents.emit('did-navigate',{},login);contents.emit('did-stop-loading');f.manager.hide();
  const count=contents.loads.length,result=f.manager.show({url:login,bounds,projectId:'1'});
  assert.equal(result.url,login);assert.equal(result.visible,true);assert.equal(contents.loads.length,count);
  assert.throws(()=>f.manager.show({url:login+'&other=true',bounds,projectId:'1'}));
  assert.throws(()=>f.manager.show({url:login,bounds,projectId:'2'}));f.manager.dispose();
});
