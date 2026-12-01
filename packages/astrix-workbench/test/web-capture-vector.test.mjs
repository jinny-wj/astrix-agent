import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeCaptureVector,serializeCaptureVector} from '../../../网页端/workbench/frontend-tools/web-capture-vector.mjs';

const fixture={
  viewBox:[-1,0,24,24],
  children:[{tag:'g',attrs:{fill:'rgb(51, 102, 153)',transform:'translate(1,-2) rotate(10 2 3)'},children:[
    {tag:'path',attrs:{d:'M1.5-2L3.2e1,4 A2 2 0 0 1 6 8z','stroke-width':1}},
    {tag:'circle',attrs:{cx:4,cy:5,r:3,fill:'rgba(255, 0, 0, 0.5)'}},
  ]}],
};

test('serialized vector contains canonical editable paths and preserveAspectRatio in its actual layout box',()=>{
  const sizes={width:77.25,height:31};
  const normalized=normalizeCaptureVector(fixture);
  assert.deepEqual(normalizeCaptureVector(normalized),normalized);
  const svg=serializeCaptureVector(normalized,sizes);
  assert.equal(svg,serializeCaptureVector(fixture,sizes));
  assert.match(svg,/width="77.25" height="31" viewBox="-1 0 24 24" preserveAspectRatio="xMidYMid meet"/);
  assert.match(svg,/<g fill="#336699" transform="translate\(1 -2\) rotate\(10 2 3\)">/);
  assert.match(svg,/<path d="M 1.5 -2 L 32 4 A 2 2 0 0 1 6 8 z" stroke-width="1"\/>/);
  assert.match(svg,/<circle cx="4" cy="5" fill="#ff000080" r="3"\/>/);
});

test('the canonical SVG grammar cannot emit an executable or referenced asset',()=>{
  for(const child of [
    {tag:'script',attrs:{}}, {tag:'image',attrs:{href:'https://example.org/image'}}, {tag:'use',attrs:{href:'#asset'}},
    {tag:'g',attrs:{style:'fill:red'},children:fixture.children},
    {tag:'path',attrs:{d:'M0 0 L1 1',onload:'alert(1)'}},
    {tag:'path',attrs:{d:'M0 0 L1 1',fill:'url(#paint)'}},
    {tag:'path',attrs:{d:'M0 0 L1 1',transform:'translate(1) url(//example.org)'}},
    {tag:'path',attrs:{d:'M0 0" /><script>alert(1)</script>'}},
  ])assert.throws(()=>normalizeCaptureVector({...fixture,children:[child]}),/SVG/);
});

test('complexity, path arities and numeric bounds are checked before serialization',()=>{
  for(const child of [
    {tag:'path',attrs:{d:'M0 0 A1 1 0 4 0 4 4'}},
    {tag:'path',attrs:{d:'M0 0 L4'}},
    {tag:'path',attrs:{d:'M0 0 Z2 3'}},
    {tag:'circle',attrs:{r:'100001'}},
    {tag:'circle',attrs:{r:'5px'}},
    {tag:'polygon',attrs:{points:'1,2 3,4 5'}},
    {tag:'g',attrs:{transform:'rotate(2 5)'},children:fixture.children},
  ])assert.throws(()=>normalizeCaptureVector({...fixture,children:[child]}),/SVG/);
  assert.throws(()=>normalizeCaptureVector({...fixture,children:Array.from({length:65},()=>({tag:'circle',attrs:{r:1}}))}),/SVG/);
  assert.throws(()=>normalizeCaptureVector({...fixture,viewBox:[0,0,0,12]}),/SVG/);
});
