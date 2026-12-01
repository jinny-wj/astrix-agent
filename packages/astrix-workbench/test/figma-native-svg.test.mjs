import test from 'node:test';
import assert from 'node:assert/strict';
import {placeFigmaNativeSvg} from '../../../网页端/workbench/server/figma-native-svg.mjs';
import {validateFigmaSvg} from '../../../网页端/workbench/server/figma-svg-validation.mjs';

const svgNamespace='http://www.w3.org/2000/svg';
const svg=(body,attrs='')=>'<svg xmlns="'+svgNamespace+'" viewBox="0 0 80 80" '+attrs+'>'+body+'</svg>';
const icon=svg('<defs><linearGradient id="tone"><stop offset="0%" stop-color="#1467a0"/>'+
  '<stop offset="100%" style="stop-color:rgb(0,20,75);stop-opacity:0.9"/></linearGradient></defs>'+
  '<path d="M0 0L70 70L0 80Z" fill="url(#tone)"/><title>Test &amp; verify</title>'+
  '<path id="accent" d="M30 50L60 80"/><use href="#accent" x="8"/>');
const asset={name:'fixture.svg',contentType:'image/svg+xml',bytes:Buffer.from(icon)};

test('static SVG accepts editable geometry, gradient definitions and internal references',()=>{
  assert.equal(validateFigmaSvg(asset.bytes),icon);
  const exported='<?xml version="1.0" encoding="UTF-8"?>\n<!-- saved SVG -->\n'+icon;
  assert.equal(validateFigmaSvg(Buffer.from(exported)),exported);
});

test('SVG rejects active content, fetchable resources, unsafe CSS and malformed XML',()=>{
  for(const candidate of [
    '<!DOCTYPE svg SYSTEM "https://example.test/svg.dtd">'+icon,
    '<?xml-stylesheet type="text/css" href="https://example.test/a.css"?>'+icon,
    svg('<script>alert(1)</script>'),
    svg('<image href="https://example.test/image.png"/>'),
    svg('<foreignObject/>'),
    svg('<style>@import url(//example.test);</style>'),
    svg('<path d="M0 0L9 0" onload="event"/>'),
    svg('<a href="javascript:alert(1)"/>'),
    svg('<use href="&#104;ttps://example.test/other.svg#item"/>'),
    svg('<use xlink:href="data:image/svg+xml,test"/>','xmlns:xlink="http://www.w3.org/1999/xlink"'),
    svg('<rect fill="url(https://example.test/a.svg#tone)"/>'),
    svg('<rect fill="u&#114;l(https://example.test/a.svg#tone)"/>'),
    svg('<rect style="fill:&#92;75rl(https://example.test/a.svg#tone)"/>'),
    svg('<rect id="&unresolved;"/>'),
    svg('<path id="q" id="y"/>'),
    svg('<g><rect/></rect>'),
    '<svg'+' '.repeat(300000),
    icon+'<img src=x onerror=alert(1)>',
    '<svg><circle cx="2"/></svg>',
  ]){
    assert.throws(()=>validateFigmaSvg(Buffer.from(candidate)),{code:'FIGMA_SVG_INVALID_ASSET'});
  }
  assert.throws(()=>validateFigmaSvg(Buffer.from([0xff,0xfe])),{code:'FIGMA_SVG_INVALID_ASSET'});
});

test('SVG importer sends exact bytes to the approved page and checks the editable Figma node independently',async()=>{
  const calls=[];
  const mcp={
    async use({fileKey,code}){
      calls.push('read');
      assert.equal(fileKey,'svgFile');
      if(calls.length===1){
        assert.match(code,/'PAGE'/);
        return {id:'0:1'};
      }
      assert.match(code,/"nodeId":"4:2","pageId":"0:1"/);
      assert.match(code,/'VECTOR'/);
      return {id:'4:2',pageId:'0:1',type:'FRAME',name:'Imported SVG',width:80,height:80,vectorCount:2};
    },
    async prepareAssetUpload(input){
      calls.push('prepare');
      assert.deepEqual(input,{fileKey:'svgFile',currentPageId:'0:1',signal:undefined});
      return {uploads:[{submitUrl:'https://mcp.figma.com/mcp/upload/approved/submit?currentPageId=0%3A1'}]};
    },
  };
  const result=await placeFigmaNativeSvg({mcp,fileKey:'svgFile',pageId:'0:1',asset,beforeCall:()=>calls.push('check'),
    fetcher:async(url,request)=>{
      calls.push('upload');
      assert.equal(url.origin,'https://mcp.figma.com');
      assert.equal(request.headers['content-type'],'image/svg+xml');
      assert.equal(request.credentials,'omit');
      assert.equal(request.redirect,'error');
      assert.deepEqual(request.body,asset.bytes);
      return Response.json({placedOnNodeId:'4-2'});
    }});
  assert.deepEqual(calls,['read','check','prepare','check','upload','read']);
  assert.deepEqual(result,{id:'4:2',pageId:'0:1',type:'FRAME',name:'Imported SVG',width:80,height:80,vectorCount:2});
});

test('SVG importer never reports success for a different page, invalid signed URL or flattened vector result',async()=>{
  let fetched=0;
  let verifiedPage='0:1';
  let fileOrigin='https://mcp.figma.com';
  const mcp={
    async use({description}){
      return description==='核对 SVG 导入页面'?{id:verifiedPage}:
        {id:'4:2',pageId:'0:1',type:'FRAME',width:40,height:30,vectorCount:0};
    },
    async prepareAssetUpload(){
      return {uploads:[{submitUrl:fileOrigin+'/mcp/upload/approved/submit?currentPageId=0%3A1'}]};
    },
  };
  const tryImport=()=>placeFigmaNativeSvg({mcp,fileKey:'svgFile',pageId:'0:1',asset,
    fetcher:async()=>{fetched++;return Response.json({placedOnNodeId:'4:2'});}});
  verifiedPage='5:6';
  await assert.rejects(tryImport(),{code:'FIGMA_SVG_IMPORT_FAILED'});
  assert.equal(fetched,0);
  verifiedPage='0:1';
  fileOrigin='https://example.test';
  await assert.rejects(tryImport(),{status:502});
  assert.equal(fetched,0);
  fileOrigin='https://mcp.figma.com';
  await assert.rejects(tryImport(),{code:'FIGMA_SVG_IMPORT_FAILED',status:502});
  assert.equal(fetched,1);
});
