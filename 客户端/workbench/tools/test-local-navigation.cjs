'use strict';
// Reproduce the native navigation race without Electron or a GUI. A resolved
// loadURL promise is deliberately independent of the target's commit events.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {navigateAndWait,createLocalNavigationQueue}=require('../desktop/local-navigation.cjs');
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));
const target='http://127.0.0.1:4317/__local/settings';
function mockContents(){
  const contents=new EventEmitter();
  let current='http://127.0.0.1:4317/aicode-v2?id=1',loading=false;
  contents.getURL=()=>current;contents.isDestroyed=()=>false;contents.isLoadingMainFrame=()=>loading;
  contents.loadURL=async url=>{assert.equal(url,target);loading=true;};
  contents.commit=url=>{current=url;loading=true;contents.emit('did-navigate',{},url,200,'OK');};
  contents.finish=()=>{loading=false;contents.emit('did-finish-load');};
  contents.stop=()=>{loading=false;contents.emit('did-stop-loading');};
  return contents;
}

test('early loadURL resolution cannot complete navigation before the target commits and finishes',async()=>{
  const contents=mockContents();let settled=false;
  const navigation=navigateAndWait(contents,target,{timeoutMs:1000});navigation.then(()=>settled=true);
  await nextTurn();assert.equal(settled,false,'the stale old page is still active despite loadURL resolving');
  contents.emit('did-navigate',{},'http://127.0.0.1:4317/home',200,'OK');contents.finish();
  await nextTurn();assert.equal(settled,false,'old or unrelated load events must not settle the target request');
  contents.commit(target);await nextTurn();assert.equal(settled,false,'target commit still waits for its completion');
  contents.finish();await navigation;assert.equal(settled,true);assert.deepEqual(contents.eventNames(),[],'successful navigation removes all temporary listeners');
});

test('a failed target main-frame load rejects while unrelated and subframe failures are ignored',async()=>{
  const contents=mockContents();let settled=false;
  const navigation=navigateAndWait(contents,target,{timeoutMs:1000});navigation.then(()=>settled=true,()=>settled=true);
  contents.emit('did-fail-load',{},-105,'ERR_NAME_NOT_RESOLVED','http://127.0.0.1:4317/old',true);
  contents.emit('did-fail-load',{},-105,'ERR_NAME_NOT_RESOLVED',target,false);
  await nextTurn();assert.equal(settled,false);
  const failure=assert.rejects(navigation,error=>error instanceof Error);
  contents.emit('did-fail-load',{},-105,'ERR_NAME_NOT_RESOLVED',target,true);
  await failure;assert.deepEqual(contents.eventNames(),[],'failed navigation removes all temporary listeners');
});

test('a provisional cancellation rejects without waiting for a committed load failure',async()=>{
  const contents=mockContents();
  const cancelled=assert.rejects(navigateAndWait(contents,target,{timeoutMs:1000}),/ERR_ABORTED/);
  contents.emit('did-fail-provisional-load',{},-3,'ERR_ABORTED',target,true);
  await cancelled;
  assert.deepEqual(contents.eventNames(),[]);
});

test('an early loadURL resolution and stop without commit release the target navigation',async()=>{
  const contents=mockContents();
  const navigation=navigateAndWait(contents,target,{timeoutMs:1000});
  let settled=false;
  navigation.then(()=>{settled=true;},()=>{settled=true;});
  contents.stop();
  await nextTurn();
  assert.equal(settled,false);

  contents.emit('did-start-navigation',{url:target,isMainFrame:true,isSameDocument:false});
  const cancelled=assert.rejects(navigation,/was cancelled/);
  contents.stop();
  await cancelled;
  assert.deepEqual(contents.eventNames(),[]);
});

test('timeout rejects a navigation without commit and cleans every listener',async()=>{
  const contents=mockContents();
  await assert.rejects(navigateAndWait(contents,target,{timeoutMs:20}),/timed?\s*out|timeout|超时/i);
  assert.deepEqual(contents.eventNames(),[]);
  // Late lifecycle events after timeout have no remaining transaction handler.
  contents.commit(target);contents.finish();assert.deepEqual(contents.eventNames(),[]);
});

test('losing the renderer releases navigation immediately so the same page can be recovered',async()=>{
  const contents=mockContents();
  const enqueue=createLocalNavigationQueue(url=>navigateAndWait(contents,url,{timeoutMs:5000}));
  const first=assert.rejects(enqueue(target),{code:'LOCAL_RENDERER_GONE'});
  await nextTurn();
  contents.emit('render-process-gone',{}, {reason:'crashed'});
  await first;
  assert.deepEqual(contents.eventNames(),[]);
  const retry=enqueue(target);
  await nextTurn();
  contents.commit(target);
  contents.finish();
  await retry;
  assert.deepEqual(contents.eventNames(),[]);
});

test('only adjacent pending navigations share a promise and the latest A wins after A → B → A',async()=>{
  const home='http://127.0.0.1:4317/home';
  const commits=[];
  let releaseFirst;
  const firstLoad=new Promise(resolve=>{releaseFirst=resolve;});
  const enqueue=createLocalNavigationQueue(async url=>{
    if (!commits.length) await firstLoad;
    commits.push(url);
  });
  const firstHome=enqueue(home);
  assert.equal(enqueue(home),firstHome);
  const settings=enqueue(target);
  assert.equal(enqueue(target),settings);
  const finalHome=enqueue(home);
  assert.notEqual(finalHome,firstHome);
  assert.equal(enqueue(home),finalHome);
  releaseFirst();
  await Promise.all([firstHome,settings,finalHome]);
  assert.deepEqual(commits,[home,target,home]);
});

test('failed local navigation releases the queue so later requests and retries can run',async()=>{
  const home='http://127.0.0.1:4317/home';
  const attempts=[];
  const enqueue=createLocalNavigationQueue(url=>{
    attempts.push(url);
    if (attempts.length===1) throw new Error('unable to load settings');
  });
  const failed=assert.rejects(enqueue(target),/unable to load settings/);
  const next=enqueue(home);
  await Promise.all([failed,next]);
  await enqueue(target);
  assert.deepEqual(attempts,[target,home,target]);
});
