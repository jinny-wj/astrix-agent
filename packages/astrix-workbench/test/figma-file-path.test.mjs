import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalizeFigmaTargetParameters,normalizeFigmaNodeId,normalizeFigmaPageId,parseFigmaTarget} from '../../../网页端/workbench/frontend-tools/figma-file-path.mjs';

const file='https://www.figma.com/design/FixtureFile123';

test('Figma URL targets distinguish page links, plain layers, and complete instance child IDs',()=>{
  assert.deepEqual(parseFigmaTarget(new URL(file+'?page-id=0-1')),{
    parameter:'page-id',targetId:'0:1',nodeId:'',pageId:'0:1',
  });
  assert.deepEqual(parseFigmaTarget(new URL(file+'?page-id=0%3A1&node-id=6-7')),{
    parameter:'node-id',targetId:'6:7',nodeId:'6:7',pageId:'0:1',
  });
  assert.deepEqual(parseFigmaTarget(new URL(file+'?page_id=0-1#/selection?node_id=I4-8%3B9%3A1%3BI2-3')),{
    parameter:'node-id',targetId:'I4:8;9:1;I2:3',nodeId:'I4:8;9:1;I2:3',pageId:'0:1',
  });
  assert.equal(normalizeFigmaNodeId('I4-8'),'');
  assert.equal(normalizeFigmaNodeId('3:1'.repeat(60)),'');
  assert.equal(normalizeFigmaPageId('I4-8;2-3'),'');
});

test('invalid and ambiguous layer parameters never fall through to a page target',()=>{
  for(const suffix of [
    '?page-id=0-1&node-id=',
    '?page-id=0-1&node-id=I4-8',
    '?page-id=0-1&node-id=1-2&node_id=2-3',
    '?node-id=1-2#/selected?node-id=3-4',
    '?page-id=0-1&page_id=0-2',
    '?node-id=I4-8%3B&mode=design',
  ]){
    const url=new URL(file+suffix);
    assert.equal(parseFigmaTarget(url),null,suffix);
    assert.equal(canonicalizeFigmaTargetParameters(url),null,suffix);
    url.hash='';
    assert.equal(parseFigmaTarget(url),null,suffix);
    assert.equal(url.pathname,new URL(file).pathname);
  }
});

test('valid fragment targets are preserved as canonical query parameters for storage',()=>{
  const url=new URL(file+'?page_id=0%3A1&mode=design#/selected?node_id=I4-8%3B2-3');
  canonicalizeFigmaTargetParameters(url);
  url.hash='';
  assert.equal(url.searchParams.get('node-id'),'I4-8;2-3');
  assert.equal(url.searchParams.get('page-id'),'0-1');
  assert.equal(url.searchParams.get('mode'),'design');
  assert.equal(url.searchParams.has('node_id'),false);
  const sameDocument=new URL(file+'?page-id=0:1#node-id=2-3');
  canonicalizeFigmaTargetParameters(sameDocument,{includeHash:false});
  assert.equal(sameDocument.searchParams.has('node-id'),false);
  assert.equal(sameDocument.hash,'#node-id=2-3');
});
