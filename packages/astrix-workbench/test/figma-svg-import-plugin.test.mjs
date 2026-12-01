import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPluginHarness} from '../../../网页端/workbench/figma-plugin-bridge/test-harness.mjs';
import {createSvgMarkupValidator} from '../../../网页端/workbench/figma-plugin-bridge/svg-validation.mjs';

const ns='http://www.w3.org/2000/svg';
const svg=children=>`<svg xmlns="${ns}" viewBox="0 0 24 16">${children}</svg>`;
const path='<path d="M0 0 L24 16" stroke="black"/>';
const sample=svg(path);

function fixture(options={}){
  const p=createPluginHarness(undefined,{vectors:true,...options});
  let sequence=0;
  const command=(overrides={},markup=sample)=>{
    const snapshot=p.snapshot();
    return {
      id:'svg-'+(++sequence), type:'import-svg', fileKey:p.figma.fileKey, sessionId:p.id,
      pageId:snapshot.pageId, selectionRevision:snapshot.revision, targetNodeIds:snapshot.nodes.map(node=>node.id),
      name:'icon.svg', vectorAsset:{id:createHash('sha256').update(markup).digest('hex'),markup},...overrides,
    };
  };
  return {...p,command};
}

test('imports a verified editable SVG on the current page, preserves the selection and deduplicates retries',async()=>{
  const p=fixture();
  p.figma.viewport.center={x:100,y:200};
  assert.equal(p.snapshot().supportsSvgImport,true);
  const input=p.command();
  const result=await p.execute(input);
  assert.equal(result.ok,true);
  const root=p.nodes.get(result.nodeId);
  assert.equal(root.parent,p.page);
  assert.equal(root.children[0].vectorPaths[0].data,'M0 0 L24 16');
  assert.deepEqual([root.x,root.y],[88,192]);
  assert.deepEqual(p.page.children,[p.text,p.frame,root]);
  assert.deepEqual(p.page.selection,[p.text]);
  assert.deepEqual(result.changedNodeIds,[root.id]);
  assert.equal(result.selectionRevision,input.selectionRevision);
  assert.equal(result.selectionRevisionAfter,input.selectionRevision+1);
  assert.deepEqual(result.data,{
    format:'SVG_IMPORT', encoding:'json', mimeType:'application/json', nodeId:root.id,
    content:{id:root.id,type:'FRAME',name:'icon.svg',pageId:p.page.id,parentId:p.page.id,
      width:24,height:16,assetId:input.vectorAsset.id,vectorCount:1},
  });
  assert.deepEqual(await p.execute(input),result);
  assert.equal(p.documentWrites.commitUndo,1);
  assert.equal(p.vectorCreations.length,1);

  p.page.selection=[];
  assert.equal((await p.execute(p.command())).ok,true);
  assert.deepEqual(p.page.selection,[]);
});

test('an explicit selected frame can receive SVG through absolute placement without changing its existing layers',async()=>{
  const p=fixture();
  p.frame.layoutMode='HORIZONTAL';
  p.frame.appendChild(p.text);
  const oldGeometry=[p.text.x,p.text.y,p.text.width,p.text.height];
  p.page.selection=[p.frame];
  const result=await p.execute(p.command({parentId:p.frame.id}));
  assert.equal(result.ok,true);
  const root=p.nodes.get(result.nodeId);
  assert.equal(root.parent,p.frame);
  assert.equal(root.layoutPositioning,'ABSOLUTE');
  assert.deepEqual([root.x,root.y],[38,32]);
  assert.deepEqual(p.frame.children,[p.text,root]);
  assert.deepEqual([p.text.x,p.text.y,p.text.width,p.text.height],oldGeometry);
  assert.deepEqual(p.page.selection,[p.frame]);
  assert.equal(result.data.content.parentId,p.frame.id);
});

test('refuses stale context, an incomplete selection or an explicitly invalid parent before calling the native SVG importer',async()=>{
  const p=fixture();
  const stale=p.command();
  p.page.selection=[p.frame];
  assert.equal((await p.execute(stale)).ok,false);
  assert.equal((await p.execute(p.command({targetNodeIds:[p.text.id]}))).ok,false);
  assert.equal((await p.execute(p.command({targetNodeIds:[p.frame.id,p.frame.id]}))).ok,false);
  assert.equal((await p.execute(p.command({targetNodeIds:{}}))).ok,false);
  const onPage=p.command();
  p.changePage(p.createPage('0:2'));
  assert.equal((await p.execute(onPage)).ok,false);
  p.changePage(p.page);
  p.frame.locked=true;
  assert.equal((await p.execute(p.command({parentId:p.frame.id}))).ok,false);
  p.page.selection=[p.text];
  assert.equal((await p.execute(p.command({parentId:p.text.id}))).ok,false);
  assert.equal(p.vectorCreations.length,0);

  const figjam=fixture({editorType:'figjam'});
  assert.equal(figjam.snapshot().supportsSvgImport,undefined);
  assert.equal((await figjam.execute(figjam.command())).ok,false);
  assert.equal(figjam.vectorCreations.length,0);
});

test('validates unsupported SVG features and bounded local references before native import',async()=>{
  const p=fixture();
  for(const [markup,message] of [
    [svg('<image href="https://example.org/image.png"/>'),/不支持/],
    [svg('<g id="icon"><use href="#icon"/></g>'),/循环引用/],
    [svg('<path id="icon"/><path id="icon"/>'),/重复/],
  ]){
    const result=await p.execute(p.command({},markup));
    assert.equal(result.ok,false);
    assert.match(result.message,message);
  }
  const repeatedDefinitions=Array.from({length:16},(_,i)=>i===0?`<g id="p0">${path}</g>`:
    `<g id="p${i}"><use href="#p${i-1}"/><use href="#p${i-1}"/></g>`).join('');
  const oversized=svg(`<defs>${repeatedDefinitions}</defs><use href="#p15"/>`);
  const refused=await p.execute(p.command({},oversized));
  assert.equal(refused.ok,false);
  assert.match(refused.message,/内部引用过于复杂/);
  assert.equal(p.vectorCreations.length,0);

  const validate=createSvgMarkupValidator();
  const annotated=svg(`<!--${'A'.repeat(1200000)}-->${path}`);
  assert.equal(validate(annotated),annotated);
  assert.throws(()=>validate(svg('<!--unclosed--comment-->'+path)),/SVG 文件无效/);
});

test('rolls back only an owned native result when missing shapes, rasterized, or no longer in the captured context',async()=>{
  for(const alter of [
    root=>root.children[0].remove(),
    root=>{root.children[0].fills=[{type:'IMAGE'}];},
    root=>{root.width=100001;},
    (_root,p)=>p.changePage(p.createPage('0:2')),
  ]){
    const p=fixture();
    const native=p.figma.createNodeFromSvg;
    p.figma.createNodeFromSvg=markup=>{
      const root=native(markup);
      alter(root,p);
      return root;
    };
    const result=await p.execute(p.command());
    assert.equal(result.ok,false);
    assert.deepEqual(result.changedNodeIds,[]);
    assert.equal(result.data,undefined);
    assert.deepEqual([...p.nodes.keys()],[p.text.id,p.frame.id]);
    assert.deepEqual(p.page.children,[p.text,p.frame]);
    assert.equal(p.documentWrites.commitUndo,0);
  }

  const p=fixture();
  p.figma.createNodeFromSvg=()=>p.frame;
  assert.equal((await p.execute(p.command())).ok,false);
  assert.deepEqual(p.page.children,[p.text,p.frame]);
  assert.equal(p.frame.removed,false);
});
