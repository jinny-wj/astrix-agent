import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as figmaFilePath from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const source=readFileSync(new URL('../../../网页端/workbench/frontend-tools/figma-workspace.js',import.meta.url),'utf8')
  .replace(/^import .* from .*figma-file-path\.mjs';\n/m,'');
const html='<!doctype html><html><p>Figma 测试文字</p></html>';
const fileKey='TestFile123';

function fixture({clipboardAvailable=true}={}){
  const elements=new Map(),requests=[],copies=[],downloads=[],blobs=[];
  const window={},location=new URL('http://localhost:4317/figma-workspace.html?projectId=12');
  class FixtureURL extends URL {
    static createObjectURL(blob){blobs.push(blob);return 'blob:fixture/'+blobs.length;}
    static revokeObjectURL(){}
  }
  const scope={
    window,parent:window,location,URL:FixtureURL,URLSearchParams,...figmaFilePath,AbortController,AbortSignal,Blob,atob,Option:class{},
    document:{
      getElementById(id){
        if(!elements.has(id))elements.set(id,{
          dataset:{},replaceChildren(){},showModal(){this.open=true;},select(){this.selected=true;},
          close(){this.open=false;this.onclose?.();},
        });
        return elements.get(id);
      },
      createElement(tag){
        assert.equal(tag,'a');
        return {click(){downloads.push({filename:this.download,url:this.href});}};
      },
      querySelectorAll:()=>[],
    },
    navigator:{clipboard:{async writeText(value){
      if(!clipboardAvailable)throw new DOMException('Clipboard denied','NotAllowedError');
      copies.push(value);
    }}},
    fetch(url,options){
      assert.match(url,/^\/__local\/figma\/export-(html|assets)\?projectId=12$/);
      return new Promise(resolve=>requests.push({url,resolve,body:JSON.parse(options.body),signal:options.signal}));
    },
    addEventListener(){},dispatchEvent(){},CustomEvent:class{},setTimeout:()=>0,clearTimeout(){},
  };
  runInNewContext(source.slice(0,source.indexOf('new ResizeObserver'))+`
    state.ready=true;
    state.fileKey='TestFile123';
    globalThis.actions={
      bridge:(ids,revision=1)=>{
        state.online=true;
        state.sessionId='registered-bridge';
        state.sessions=[{fileKey:state.fileKey,online:true,sessionId:state.sessionId}];
        state.selection={revision,nodes:ids.map(id=>({id,name:id}))};
        renderSelection();
      },
      native:(id)=>{
        state.online=false;
        state.native=true;
        state.url='https://www.figma.com/design/TestFile123/Draft?node-id='+id.replace(':','-');
        state.host={available:true,projectId:'12',mode:'remote-figma-web',url:state.url,fileKey:state.fileKey,nodeId:id};
        nativeProbe={...nativeLocation(state.url,state.fileKey),context:{targetKind:'selection',nodes:[{id,name:id}]}};
        renderSelection();
      }
    };
  `,scope);
  return {elements,requests,copies,downloads,blobs,actions:scope.actions};
}

function complete(request,overrides={}){
  request.resolve(Response.json({fileKey,nodeId:request.body.nodeId,html,warnings:[],...overrides}));
}

test('copies HTML from the exact confirmed native selection and surfaces export warnings',async()=>{
  const f=fixture();
  f.actions.native('3:2');
  const button=f.elements.get('copy-figma-html');
  assert.equal(button.disabled,false);
  const pending=button.onclick();
  assert.equal(button.disabled,true);
  assert.deepEqual(f.requests[0].body,{source:'native-link',fileKey,nodeId:'3:2'});
  complete(f.requests[0],{warnings:['特殊效果需补齐。']});
  await pending;
  assert.deepEqual(f.copies,[html]);
  assert.match(f.elements.get('figma-export-status').textContent,/已复制 HTML。 特殊效果需补齐。/);
  assert.equal(button.disabled,false);
});

test('changing a Bridge selection cancels outstanding copies and multiple layers disable HTML export',async()=>{
  const f=fixture();
  f.actions.bridge(['3:2']);
  const button=f.elements.get('copy-figma-html');
  const pending=button.onclick();
  assert.deepEqual(f.requests[0].body,{
    source:'bridge',projectId:'12',fileKey,sessionId:'registered-bridge',
    selectionRevision:1,targetNodeIds:['3:2'],nodeId:'3:2',
  });
  f.actions.bridge(['3:3','3:4'],2);
  assert.equal(f.requests[0].signal.aborted,true);
  complete(f.requests[0]);
  await pending;
  assert.deepEqual(f.copies,[]);
  assert.equal(button.disabled,true);
});

test('mismatching export response stays off the clipboard and denied clipboard supports manual copying',async()=>{
  const f=fixture({clipboardAvailable:false});
  f.actions.native('3:2');
  const button=f.elements.get('copy-figma-html');
  const wrong=button.onclick();
  complete(f.requests[0],{nodeId:'3:5'});
  await wrong;
  assert.match(f.elements.get('figma-export-status').textContent,/当前图层/);
  assert.equal(f.elements.get('figma-html-dialog').open,undefined);

  const valid=button.onclick();
  complete(f.requests[1]);
  await valid;
  assert.equal(f.elements.get('figma-html-dialog').open,true);
  const textarea=f.elements.get('figma-html-source');
  assert.equal(textarea.value,html);
  assert.equal(textarea.selected,true);
  await f.elements.get('copy-figma-html-manually').onclick();
  assert.match(f.elements.get('figma-html-feedback').textContent,/系统复制快捷键/);
  f.elements.get('figma-html-dialog').close();
  assert.equal(textarea.value,'');
});

test('downloads through the selected Figma asset route using the returned real bytes and safe file name',async()=>{
  const f=fixture();
  f.actions.native('3:2');
  await f.elements.get('export-figma-assets').onclick();
  const dialog=f.elements.get('figma-assets-dialog'),png=f.elements.get('export-figma-png');
  assert.equal(dialog.open,true);
  assert.equal(png.disabled,false);
  const downloading=png.onclick();
  assert.equal(png.disabled,true);
  const request=f.requests[0];
  assert.equal(request.url,'/__local/figma/export-assets?projectId=12');
  assert.deepEqual(request.body,{source:'native-link',fileKey,nodeId:'3:2',format:'PNG'});
  request.resolve(Response.json({fileKey,nodeId:'3:2',format:'PNG',contentType:'image/png',content:'AQID',name:'Test/Frame'}));
  await downloading;
  assert.deepEqual(f.downloads,[{filename:'Test_Frame.png',url:'blob:fixture/1'}]);
  assert.equal(f.blobs[0].type,'image/png');
  assert.deepEqual([...new Uint8Array(await f.blobs[0].arrayBuffer())],[1,2,3]);
  assert.equal(dialog.open,false);
  assert.match(f.elements.get('figma-export-status').textContent,/已下载 PNG/);
});

test('does not download wrong-format responses or export a previous modal selection',async()=>{
  const f=fixture();
  f.actions.bridge(['3:2']);
  await f.elements.get('export-figma-assets').onclick();
  const svg=f.elements.get('export-figma-svg');
  const wrong=svg.onclick();
  const request=f.requests[0];
  request.resolve(Response.json({fileKey,nodeId:'3:2',format:'PNG',contentType:'image/png',content:'AQID',name:'Frame'}));
  await wrong;
  assert.equal(f.downloads.length,0);
  assert.match(f.elements.get('figma-assets-feedback').textContent,/有效的 SVG/);

  const stale=svg.onclick();
  f.actions.bridge(['3:3'],2);
  assert.equal(f.requests[1].signal.aborted,true);
  f.requests[1].resolve(Response.json({fileKey,nodeId:'3:2',format:'SVG',contentType:'image/svg+xml',content:'AQID',name:'Frame'}));
  await stale;
  assert.equal(f.downloads.length,0);
  assert.equal(svg.disabled,true);
});

test('export panel uses the latest revision when Figma reports the same selected layer again',async()=>{
  const f=fixture();
  f.actions.bridge(['3:2']);
  await f.elements.get('export-figma-assets').onclick();
  f.actions.bridge(['3:2'],2);
  const button=f.elements.get('export-figma-png');
  assert.equal(button.disabled,false);
  const pending=button.onclick();
  assert.equal(f.requests[0].body.selectionRevision,2);
  assert.equal(f.requests[0].body.nodeId,'3:2');
  f.actions.bridge(['3:2'],3);
  assert.equal(f.requests[0].signal.aborted,false);
  f.requests[0].resolve(Response.json({fileKey,nodeId:'3:2',format:'PNG',contentType:'image/png',content:'AQID',name:'Frame'}));
  await pending;
  assert.equal(f.downloads.length,1);
});
