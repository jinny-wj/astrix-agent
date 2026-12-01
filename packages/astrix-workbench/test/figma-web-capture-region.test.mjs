import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorkbenchApplication } from '../../../网页端/workbench/server/application.mjs';
import { createFigmaWebCapture } from '../../../网页端/workbench/server/figma-web-capture.mjs';
import { serializeCaptureVector } from '../../../网页端/workbench/frontend-tools/web-capture-vector.mjs';

const page = { url: 'https://fixture.example/page', title: 'Region fixture', width: 640, height: 360, fill: '#e7ebf1', warnings: ['Fixture warning'], nodes: [
  { type: 'FRAME', name: 'Card', x: 100, y: 40, width: 120, height: 100, fill: '#ffffff', children: [
    { type: 'TEXT', name: 'Title', x: 25, y: 18, width: 120, height: 50, text: 'Complete editable title', fontSize: 26, fontWeight: 'bold' },
    { type: 'RECTANGLE', name: 'Divider', x: 20, y: 100, width: 110, height: 2, fill: '#dddddd' },
  ] },
  { type: 'FRAME', name: 'Overflow parent', x: 12, y: 0, width: 30, height: 35, children: [
    { type: 'RECTANGLE', name: 'Overflow content', x: 125, y: 70, width: 20, height: 20, fill: '#0066cc' },
  ] },
  { type: 'RECTANGLE', name: 'Touches right edge', x: 200, y: 60, width: 10, height: 10, fill: '#ffffff' },
] };
const bounds = { x: 130, y: 60, width: 70, height: 78 };
const bridgeTarget = {
  source: 'bridge', projectId: 1, fileKey: 'RegionFixture', pageId: '0:1', pageName: 'Region page',
  targetKind: 'selection', targetNodeIds: ['1:1'], sessionId: 'capture-session', selectionRevision: 4,
};

function fixture({capture=page,vectorReceiptCount=1}={}) {
  let live = { ...bridgeTarget };
  let captureGate;
  const writes = [], executionOptions = [];
  const bridge = {
    async getContext() { return live; },
    async execute(command,options) {
      writes.push(command);
      executionOptions.push(options);
      return { ok: true, result: {
        fileKey: live.fileKey, sessionId: live.sessionId,
        data: { content: { nodes: command.nodes.map((node, index) => ({
          id: `8:${index}`, name:node.name, type:node.type,
          ...(node.vector&&{vectorId:createHash('sha256').update(serializeCaptureVector(node.vector,node)).digest('hex'),
            vectorNodeCount:vectorReceiptCount}),
          ...(node.imageId&&{imageId:node.imageId,imageScaleMode:node.imageScaleMode,imageHash:'stored-image'}),
        })) } },
      } };
    },
  };
  const workspaceService = {
    async get() { return live; },
    async capture(projectId, target) {
      assert.equal(projectId, '1');
      const gate = captureGate;
      captureGate = undefined;
      if (gate) {
        gate.enter();
        await gate.released;
      }
      if (target.fileKey !== live.fileKey || target.pageId !== live.pageId || target.selectionRevision !== live.selectionRevision)
        throw Object.assign(new Error('Figma 稿件、页面或选区已变更'), { status: 409 });
      return { ...live };
    },
  };
  const service = createFigmaWebCapture({ workspaceService, bridge });
  return {
    writes,executionOptions,
    full: () => service.preview('1', { capture, target: bridgeTarget }),
    crop: (id, region = bounds, { projectId = '1', signal } = {}) => service.region(projectId, { previewId: id, region }, signal),
    submit: (id, signal) => service.importPreview('1', { previewId: id }, signal),
    holdTargetCheck() {
      const entered = Promise.withResolvers(), advance = Promise.withResolvers();
      captureGate = { enter: entered.resolve, released: advance.promise };
      return { entered: entered.promise, continue: advance.resolve };
    },
    setTarget: updated => { live = { ...bridgeTarget, ...updated }; },
  };
}

test('cropping retains SVG identity and requires an editable native vector receipt',async()=>{
  const vector={viewBox:[0,0,10,10],children:[{tag:'path',attrs:{d:'M0 0L10 0L5 10Z',fill:'#334455'}}]};
  const capture={...page,nodes:[{type:'FRAME',name:'Editable icon',x:120,y:70,width:80,height:65,vector}]};
  const live={selection:{supportsLayoutVectors:true}};
  const f=fixture({capture});
  await assert.rejects(f.full(),/运行新版 Astrix Bridge 导入 SVG/);
  f.setTarget(live);
  const preview=await f.full();
  const vectorId=preview.nodes[0].vectorId;
  assert.match(vectorId,/^[a-f0-9]{64}$/);
  const cropped=await f.crop(preview.id);
  const node=cropped.nodes[0];
  assert.deepEqual([node.x,node.y,node.width,node.height,node.vectorId],[-10,10,80,65,vectorId]);
  assert.equal(f.writes.length,0);
  const result=await f.submit(cropped.id);
  assert.deepEqual(f.executionOptions,[{allowVectors:true}]);
  assert.equal(f.writes[0].nodes[0].clipsContent,true);
  assert.equal(f.writes[0].nodes[1].fill,undefined);
  assert.deepEqual(result.nodes[1],{id:'8:1',name:'Editable icon',type:'FRAME',vectorId,vectorNodeCount:1});

  const unproven=fixture({capture,vectorReceiptCount:0});
  unproven.setTarget(live);
  const original=await unproven.full();
  await assert.rejects(unproven.submit(original.id),{status:502});
});

test('retains the full GIF at crop and checks the active Bridge before sending any write', async () => {
  const base64 = 'R0lGODlhBgAEAIEAAMMfFgAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCQABACwAAAAABgAEAAAIDAADABhIsKDBgwMDAgAh+QQJEwABACwAAAAABgAEAIEeeNwAAAAAAAAAAAAIDAADABhIsKDBgwMDAgA7';
  const id = createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
  const asset = { id, contentType: 'image/gif', width: 6, height: 4, base64 };
  const capture = { ...page, images: [asset], nodes: [
    { type: 'RECTANGLE', name: 'Animation', x: 120, y: 70, width: 80, height: 65, imageId: id, imageScaleMode: 'FIT' },
  ] };
  const f = fixture({ capture });
  const legacy = { selection: { supportsLayoutImages: true } };
  const capable = { selection: { supportsLayoutImages: true, supportsLayoutGif: true } };
  f.setTarget(legacy);
  await assert.rejects(f.full(), /支持网页 GIF/);
  f.setTarget(capable);
  const full = await f.full();
  f.setTarget(legacy);
  await assert.rejects(f.crop(full.id), /支持网页 GIF/);
  f.setTarget(capable);
  const clipped = await f.crop(full.id);
  assert.deepEqual(clipped.images, [asset]);
  assert.deepEqual([clipped.nodes[0].x, clipped.nodes[0].y, clipped.nodes[0].width], [-10, 10, 80]);
  f.setTarget(legacy);
  await assert.rejects(f.submit(clipped.id), /支持网页 GIF/);
  assert.equal(f.writes.length, 0);
  f.setTarget(capable);
  const refreshed = await f.full();
  const cropped = await f.crop(refreshed.id);
  const result = await f.submit(cropped.id);
  assert.deepEqual(f.writes[0].imageAssets, [asset]);
  assert.equal(result.nodes[1].imageId, id);
  assert.equal(result.nodes[1].imageHash, 'stored-image');
});

test('cropping rebases only the first level and leaves partial layers editable', async () => {
  const f = fixture();
  const full = await f.full();
  const crop = await f.crop(full.id);
  assert.notEqual(crop.id, full.id);
  assert.deepEqual(crop.region, bounds);
  assert.equal(crop.expiresAt, full.expiresAt);
  assert.deepEqual([crop.width, crop.height, crop.fill, crop.totalLayers], [70, 78, '#e7ebf1', 5]);
  assert.equal(crop.pageName, 'Region page');
  assert.deepEqual(crop.warnings, page.warnings);
  assert.notEqual(crop.nodes, full.nodes);
  assert.deepEqual(crop.nodes.map(({ name, x, y, width, height, children }) => [
    name, x, y, width, height, children.map(({ name, x, y, width, height }) => [name, x, y, width, height]),
  ]), [
    ['Card', -30, -20, 120, 100, [['Title', 25, 18, 120, 50]]],
    ['Overflow parent', -118, -60, 30, 35, [['Overflow content', 125, 70, 20, 20]]],
  ]);
  assert.equal(crop.nodes[0].children[0].text, 'Complete editable title');
  assert.equal(full.nodes[0].x, 100);
  assert.equal(full.nodes[0].children.length, 2);
  assert.equal(f.writes.length, 0);
  const receipt = await f.submit(crop.id);
  assert.equal(receipt.acknowledged, true);
  assert.deepEqual(f.writes[0].nodes.map(({ name, clipsContent, parentIndex }) => [name, clipsContent, parentIndex]), [
    ['网页 · Region fixture', true, undefined], ['Card', false, 0], ['Title', undefined, 1],
    ['Overflow parent', false, 0], ['Overflow content', undefined, 3],
  ]);
  assert.deepEqual(f.writes[0].nodes[3].fill, { r: 0, g: 0, b: 0, a: 0 });
  assert.equal(f.writes[0].nodes[2].characters, 'Complete editable title');
  assert.equal(f.writes[0].nodes[0].width, 70);
  assert.equal(f.writes[0].nodes[0].height, 78);
});

test('cropping requires an unexpired original, exact boundaries, and the same verified Figma target', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  const full = await f.full();
  for (const invalid of [
    null, {}, [], { ...bounds, x: -1 }, { ...bounds, x: '130' }, { ...bounds, x: .5 },
    { ...bounds, width: 0 }, { ...bounds, height: -1 }, { ...bounds, width: Infinity },
    { ...bounds, x: 639, width: 2 }, { ...bounds, y: 359, height: 2 },
    { ...bounds, extra: true },
  ]) await assert.rejects(f.crop(full.id, invalid), { status: 400 });
  await assert.rejects(f.crop(full.id, { x: 639, y: 359, width: 1, height: 1 }), { status: 422 });
  await assert.rejects(f.crop(full.id, bounds, { projectId: '2' }), { status: 404 });
  for (const moved of [{ fileKey: 'OtherFile' }, { pageId: '0:2' }, { selectionRevision: 5 }]) {
    f.setTarget(moved);
    await assert.rejects(f.crop(full.id), { status: 409 });
  }
  f.setTarget({});
  const singlePixel = await f.crop(full.id, { x: 139, y: 60, width: 1, height: 1 });
  assert.equal(singlePixel.width, 1);
  await assert.rejects(f.crop(singlePixel.id), { status: 409 });
  now = full.expiresAt;
  await assert.rejects(f.crop(full.id), { status: 404 });
  await assert.rejects(f.submit(singlePixel.id), { status: 404 });
  assert.equal(f.writes.length, 0);
});

test('original and cropped alternatives share one write, including races and exact replay', async () => {
  const f = fixture();
  const full = await f.full();
  const crop = await f.crop(full.id);
  const alternate = await f.crop(full.id, { ...bounds, x: 136 });
  const waiting = f.holdTargetCheck();
  const lateCrop = f.crop(full.id);
  await waiting.entered;
  const writing = f.submit(crop.id);
  await assert.rejects(f.submit(full.id), { status: 409 });
  await assert.rejects(f.submit(alternate.id), { status: 409 });
  waiting.continue();
  await assert.rejects(lateCrop, { status: 409 });
  const receipt = await writing;
  assert.deepEqual(await f.submit(crop.id), receipt);
  await assert.rejects(f.crop(full.id), { status: 409 });
  assert.equal(f.writes.length, 1);
});

test('cancelled rechecks never submit a layout or consume the choice before dispatch', async () => {
  const f = fixture();
  const full = await f.full();
  const waiting = f.holdTargetCheck();
  const cropAbort = new AbortController();
  const cropPromise = f.crop(full.id, bounds, { signal: cropAbort.signal });
  await waiting.entered;
  cropAbort.abort();
  waiting.continue();
  await assert.rejects(cropPromise, { name: 'AbortError' });
  const crop = await f.crop(full.id);

  const checking = f.holdTargetCheck();
  const importAbort = new AbortController();
  const sending = f.submit(crop.id, importAbort.signal);
  await checking.entered;
  importAbort.abort();
  checking.continue();
  await assert.rejects(sending, { name: 'AbortError' });
  assert.equal(f.writes.length, 0);
  await f.submit(full.id);
  assert.equal(f.writes.length, 1);
  await assert.rejects(f.submit(crop.id), { status: 409 });
});

test('the native entry point requests fresh verification and receives clipping only for cropped content', async () => {
  const target = { ...bridgeTarget, source: 'native-link', targetKind: 'page', targetNodeIds: [] };
  const checks = [], layouts = [];
  const service = createFigmaWebCapture({ workspaceService: { get: async () => target }, nativeAgent: {
    async inspect(_projectId, _nodeId, _signal, { fresh }) {
      checks.push(fresh);
      return target;
    },
    async createScope() {
      return { context: target, async call(_name, { nodes }) {
        layouts.push(nodes);
        return { acknowledged: true, fileKey: target.fileKey,
          data: { nodes: nodes.map(({ type, name }, index) => ({ id: `31:${index}`, type, name })) } };
      } };
    },
  } });
  const full = await service.preview('1', { target, capture: page });
  const crop = await service.region('1', { previewId: full.id, region: bounds });
  await service.importPreview('1', { previewId: crop.id });
  assert.deepEqual(checks, [false, true, true]);
  assert.deepEqual(layouts[0].filter(node => node.type === 'FRAME').map(node => node.clipsContent), [true, false, false]);
  assert.equal(layouts[0].find(node => node.type === 'TEXT').fontStyle, 'Bold');
  const next = await service.preview('1', { target, capture: page });
  await service.importPreview('1', { previewId: next.id });
  assert.ok(layouts[1].every(node => node.clipsContent === undefined));
});

test('the region HTTP route accepts only a local desktop JSON request and reuses its verified preview', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'astrix-region-http-'));
  const options = { dataDir: path.join(directory, 'data'), workspaceRoot: path.join(directory, 'projects'), surface: 'desktop',
    figmaCodexMcp: { async use() { return { id: '0:1', type: 'PAGE', name: 'Test page' }; } } };
  const application = createWorkbenchApplication(options);
  const server = http.createServer(application.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await application.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const fileKey = 'RegionFixture';
  const project = application.api.createProject({ projectName: 'Region HTTP' }, { figmaDraft: {
    fileKey, url: `https://www.figma.com/design/${fileKey}/Fixture?node-id=0-1`,
  } });
  const base = `http://127.0.0.1:${server.address().port}/__local/figma/web-capture/`;
  const endpoint = action => base + action + '?projectId=' + project.id;
  const post = (action, body, headers = {}) => fetch(endpoint(action), {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const target = { source: 'native-link', projectId: project.id, fileKey, targetKind: 'page', targetNodeIds: [], pageId: '0:1' };
  const preview = await post('preview', { target, capture: page });
  assert.equal(preview.status, 200);
  const full = await preview.json();
  const body = { previewId: full.id, region: bounds };
  assert.equal((await fetch(endpoint('region'))).status, 405);
  assert.equal((await post('region', body, { origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await post('region', body, { 'content-type': 'text/plain' })).status, 415);
  const result = await post('region', body);
  assert.equal(result.status, 200);
  const crop = await result.json();
  assert.deepEqual(crop.region, bounds);
  assert.equal(crop.totalLayers, 5);
});
