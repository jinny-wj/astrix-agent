import { createHash, randomUUID } from 'node:crypto';
import { isFigmaLayerId } from './figma-bridge.mjs';
import { normalizeFigmaNodeId } from '../frontend-tools/figma-file-path.mjs';
import { maxCaptureImageCount, maxCaptureImagePixels, maxCaptureImageTotalBytes, normalizeCaptureImageAsset } from './web-capture-images.mjs';
import { maxCaptureVectors, maxCaptureVectorTotalBytes, normalizeCaptureVector, serializeCaptureVector } from '../frontend-tools/web-capture-vector.mjs';

const layerTypes = new Set(['FRAME', 'RECTANGLE', 'TEXT']);
const fontStyles = { regular: 'Regular', medium: 'Medium', semibold: 'Semi Bold', bold: 'Bold' };
const colorPattern = /^#[\da-f]{6}(?:[\da-f]{2})?$/i;
const nodePattern = /^\d+:\d+$/;
const maxLayers = 60;
const maxPreviews = 16;
const previewTTL = 5 * 60_000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function finite(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw fail('网页预览的图层尺寸或位置无效');
  return value;
}

function paint(value) {
  if (typeof value !== 'string' || !colorPattern.test(value)) throw fail('网页预览的颜色无效');
  return value.toLowerCase();
}

function captureImages(values = []) {
  if (!Array.isArray(values) || values.length > maxCaptureImageCount) throw fail('网页图片数量超出导入上限');
  const images = new Map();
  let bytes = 0, pixels = 0;
  for (const value of values) {
    const image = normalizeCaptureImageAsset(value);
    if (images.has(image.id)) throw fail('网页图片清单包含重复资源');
    bytes += Buffer.byteLength(image.base64, 'base64');
    pixels += image.width * image.height;
    if (bytes > maxCaptureImageTotalBytes || pixels > maxCaptureImagePixels) throw fail('网页图片合计超出导入上限', 413);
    images.set(image.id, image);
  }
  return images;
}

function captureLayout(value, { region = false } = {}) {
  let url;
  try { url = new URL(value?.url); } catch { throw fail('网页预览缺少有效的网址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
    throw fail('网页预览缺少有效的网址');
  }
  const title = (typeof value.title === 'string' ? value.title.trim().replace(/\0/g, '') : '').slice(0, 130) || url.hostname.slice(0, 130);
  const width = finite(value.width, region ? 1 : 320, 1920);
  const height = finite(value.height, 1, 12000);
  const fill = value.fill === undefined ? '#ffffff' : paint(value.fill);
  const images = captureImages(value.images), usedImages = new Set();
  const flat = [{ type: 'FRAME', name: '网页 · ' + title, width, height, fill, ...(region && { clipsContent: true }) }];
  let characters = 0, vectors = 0, vectorBytes = 0;
  function layers(nodes, parentIndex, depth) {
    if (!Array.isArray(nodes) || depth > 7 || nodes.length > maxLayers - flat.length) throw fail('网页预览超出可导入的图层范围');
    return nodes.map(node => {
      if (!node || !layerTypes.has(node.type) || typeof node.name !== 'string' || !node.name.trim() ||
        node.name.includes('\0') || node.name.length > 160 || flat.length >= maxLayers) throw fail('网页预览的图层无效');
      const { type } = node;
      const properties = {
        type, name: node.name.trim(), x: finite(node.x, -100000, 100000), y: finite(node.y, -100000, 100000),
        width: finite(node.width, 0.01, 100000), height: finite(node.height, 0.01, 100000),
        ...(node.fill !== undefined && { fill: paint(node.fill) }),
      };
      if (node.vector !== undefined) {
        if (type !== 'FRAME' || node.fill !== undefined || node.cornerRadius !== undefined || node.imageId !== undefined ||
          node.imageScaleMode !== undefined || node.children?.length || ++vectors > maxCaptureVectors) {
          throw fail('网页矢量必须作为独立图层导入');
        }
        const vector = normalizeCaptureVector(node.vector), svg = serializeCaptureVector(vector, properties);
        vectorBytes += Buffer.byteLength(svg);
        if (vectorBytes > maxCaptureVectorTotalBytes) throw fail('网页矢量超过导入容量', 413);
        const vectorId = createHash('sha256').update(svg).digest('hex');
        if (node.vectorId !== undefined && node.vectorId !== vectorId) throw fail('网页矢量与预览素材不一致');
        Object.assign(properties, { vector, vectorId });
      }
      if (node.imageId !== undefined || node.imageScaleMode !== undefined) {
        if (type !== 'RECTANGLE' || !images.has(node.imageId) || !['FIT', 'FILL'].includes(node.imageScaleMode)) {
          throw fail('网页图片图层缺少对应的已验证素材');
        }
        properties.imageId = node.imageId;
        properties.imageScaleMode = node.imageScaleMode;
        delete properties.fill;
        usedImages.add(node.imageId);
      }
      if (type === 'TEXT') {
        if (typeof node.text !== 'string' || !node.text.trim() || node.text.length > 2000 || node.text.includes('\0')) {
          throw fail('网页预览中的文字无效');
        }
        characters += node.text.length;
        if (characters > 24000) throw fail('网页预览的文字量过大');
        properties.text = node.text;
        properties.fontSize = finite(node.fontSize ?? 16, 1, 1000);
        if (node.fontWeight !== undefined) {
          if (!Object.hasOwn(fontStyles, node.fontWeight)) throw fail('网页预览的字重无效');
          properties.fontWeight = node.fontWeight;
        }
      } else if (node.cornerRadius !== undefined) {
        properties.cornerRadius = finite(node.cornerRadius, 0, 10000);
      }
      const index = flat.push({ ...properties, parentIndex, ...(region && type === 'FRAME' && !properties.vector && { clipsContent: false }) }) - 1;
      if (node.children !== undefined && (!Array.isArray(node.children) || (node.children.length && type !== 'FRAME'))) {
        throw fail('网页预览的图层层级无效');
      }
      return { ...properties, ...(node.children?.length && { children: layers(node.children, index, depth + 1) }) };
    });
  }
  const nodes = layers(value.nodes, 0, 1);
  if (!nodes.length) throw fail('网页中没有检测到可编辑的布局或文字', 422);
  const warnings = Array.isArray(value.warnings)
    ? value.warnings.filter(warning => typeof warning === 'string').slice(0, 8).map(warning => warning.slice(0, 200))
    : [];
  return { url: url.href, title, width, height, fill, nodes, warnings, flat,
    ...(usedImages.size && { images: [...usedImages].map(id => images.get(id)) }),
  };
}

function captureRegion(bounds, page) {
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds) ||
    Object.keys(bounds).length !== 4 || !['x', 'y', 'width', 'height'].every(key => Object.hasOwn(bounds, key) && Number.isSafeInteger(bounds[key]))) {
    throw fail('请以整数像素指定框选区域');
  }
  const { x, y, width, height } = bounds;
  const right = x + width, bottom = y + height;
  if (x < 0 || y < 0 || width < 1 || height < 1 || right > page.width || bottom > page.height) {
    throw fail('框选区域须在原始网页预览内');
  }
  function inside(nodes, parentX, parentY, topLevel) {
    return nodes.flatMap(node => {
      const { x: localX, y: localY, children: descendants, ...properties } = node;
      const left = parentX + localX, top = parentY + localY;
      const intersects = left < right && left + node.width > x && top < bottom && top + node.height > y;
      const children = descendants ? inside(descendants, left, top, false) : [];
      if (!intersects && !children.length) return [];
      return [{
        ...properties,
        x: topLevel ? left - x : localX,
        y: topLevel ? top - y : localY,
        ...(children.length && { children }),
      }];
    });
  }
  return { bounds: { x, y, width, height }, nodes: inside(page.nodes, 0, 0, true) };
}

function bridgePaint(value) {
  const [r, g, b, a = 1] = value.slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255);
  return { r, g, b, a };
}

export function createFigmaWebCapture({ workspaceService, bridge, nativeAgent }) {
  const previews = new Map();

  function checkTarget(projectId, target) {
    if (!/^\d+$/.test(projectId || '') || !target || String(target.projectId) !== projectId ||
      typeof target.fileKey !== 'string' || !nodePattern.test(target.pageId || '') || target.readOnly === true ||
      !['bridge', 'native-link'].includes(target.source)) throw fail('请先连接要导入的 Figma 页面', 409);
  }

  async function verifyTarget(projectId, target, signal, { fresh = false, images = [], requireVectors = false } = {}) {
    checkTarget(projectId, target);
    signal?.throwIfAborted();
    const requireImages = images.length > 0;
    if ((requireImages || requireVectors) && target.source !== 'bridge') throw fail('请在当前稿件运行新版 Astrix Bridge 保留网页图像', 409);
    if (target.source === 'bridge') {
      const captured = await workspaceService.capture(projectId, target);
      if (captured.pageId !== target.pageId) throw fail('Figma 页面已变更，请重新预览', 409);
      if (requireImages || requireVectors) {
        const live = await bridge.getContext(captured);
        if (live.selectionRevision !== captured.selectionRevision || live.pageId !== captured.pageId) {
          throw fail('Figma 页面或选区已变更，请重新预览', 409);
        }
        if (requireImages && live.selection?.supportsLayoutImages !== true) throw fail('请在当前稿件重新运行新版 Astrix Bridge 保留网页图片', 409);
        if (images.some(image => image.contentType === 'image/gif') && live.selection?.supportsLayoutGif !== true)
          throw fail('请在当前稿件重新运行支持网页 GIF 的 Astrix Bridge', 409);
        if (requireVectors && live.selection?.supportsLayoutVectors !== true) throw fail('请在当前稿件重新运行新版 Astrix Bridge 导入 SVG 矢量', 409);
      }
      return { ...captured, source: 'bridge' };
    }
    const targetId = target.targetKind === 'page' ? target.pageId : target.targetNodeIds?.[0];
    if (!nativeAgent || !targetId || normalizeFigmaNodeId(targetId) !== targetId ||
      (target.targetKind === 'selection' && target.targetNodeIds.length !== 1)) {
      throw fail('无法核对当前 Figma 页面，请重新选中页面或图层', 409);
    }
    const verified = await nativeAgent.inspect(projectId, targetId, signal, { fresh });
    if (!verified || verified.readOnly || verified.fileKey !== target.fileKey || verified.pageId !== target.pageId ||
      verified.targetKind !== target.targetKind || (verified.targetKind === 'selection' && verified.targetNodeIds[0] !== targetId)) {
      throw fail('Figma 稿件、页面或选区已变更，请重新预览', 409);
    }
    return verified;
  }

  function sweep() {
    for (const [id, entry] of previews) {
      if (entry.submission.state !== 'writing' && entry.preview.expiresAt <= Date.now()) previews.delete(id);
    }
  }

  function savePreview({ projectId, target, flat, content, submission, expiresAt, sourceId }) {
    sweep();
    if (previews.size >= maxPreviews) {
      const removable = [...previews].find(([id, entry]) => id !== sourceId && entry.submission.state !== 'writing');
      if (!removable) throw fail('当前有网页导入正在写入，请稍候', 429);
      previews.delete(removable[0]);
    }
    const id = randomUUID();
    const record = { id, ...content, pageName: target.pageName || '当前页面', totalLayers: flat.length, expiresAt };
    previews.set(id, { projectId, target, flat, preview: record, submission });
    return record;
  }

  async function preview(projectId, body, signal) {
    const { capture, target } = body || {};
    checkTarget(projectId, target);
    const { flat, ...content } = captureLayout(capture);
    const verified = await verifyTarget(projectId, target, signal, {
      images: content.images, requireVectors: flat.some(node => node.vector),
    });
    signal?.throwIfAborted();
    return savePreview({ projectId, target: verified, flat, content, submission: { state: 'ready' }, expiresAt: Date.now() + previewTTL });
  }

  function requirePreview(projectId, id) {
    sweep();
    const entry = previews.get(id);
    if (!entry || projectId !== entry.projectId || entry.preview.expiresAt <= Date.now())
      throw fail('网页预览已过期或不属于当前项目，请重新预览', 404);
    return entry;
  }

  function checkUnsubmitted(entry) {
    if (entry.submission.state !== 'ready') throw fail('该网页预览已提交，请先核对 Figma 当前页面', 409);
  }

  async function region(projectId, body, signal) {
    const id = body?.previewId;
    const original = requirePreview(projectId, id);
    checkUnsubmitted(original);
    if (original.preview.region) throw fail('请使用原始整页预览重新框选', 409);
    const { bounds, nodes } = captureRegion(body?.region, original.preview);
    const { flat, ...content } = captureLayout({ ...original.preview, width: bounds.width, height: bounds.height, nodes }, { region: true });
    const target = await verifyTarget(projectId, original.target, signal, {
      fresh: true, images: content.images, requireVectors: flat.some(node => node.vector),
    });
    signal?.throwIfAborted();
    checkUnsubmitted(requirePreview(projectId, id));
    return savePreview({
      projectId, target, flat, content: { ...content, region: bounds }, submission: original.submission,
      expiresAt: original.preview.expiresAt, sourceId: id,
    });
  }

  async function importPreview(projectId, body, signal) {
    const entry = requirePreview(projectId, body?.previewId);
    if (entry.receipt) {
      const binding = await workspaceService.get(projectId);
      if (binding.fileKey !== entry.receipt.fileKey) throw fail('Figma 稿件已变更，原导入回执属于另一个稿件', 409);
      return entry.receipt;
    }
    checkUnsubmitted(entry);
    signal?.throwIfAborted();
    entry.submission.state = 'writing';
    let dispatched = false;
    const beforeWrite = () => {
      signal?.throwIfAborted();
      if (entry.preview.expiresAt <= Date.now()) throw fail('网页预览已过期，请重新预览', 404);
      dispatched = true;
    };
    try {
      const imageAssets = entry.preview.images;
      const requireVectors = entry.flat.some(node => node.vector);
      const target = await verifyTarget(projectId, entry.target, signal, {
        fresh: true, images: imageAssets, requireVectors,
      });
      const operationSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
      let nodes;
      if (target.source === 'bridge') {
        const layout = entry.flat.map(({ text, fill, vectorId: _vectorId, ...node }) => ({ ...node,
          ...(fill ? { fill: bridgePaint(fill) } : node.type === 'FRAME' && !node.vector && { fill: { r: 0, g: 0, b: 0, a: 0 } }),
          ...(text !== undefined && { characters: text }),
        }));
        beforeWrite();
        const reply = await bridge.execute({ ...target, type: 'create-layout', nodes: layout,
          ...(imageAssets?.length && { imageAssets }), placement: 'after-content', signal: operationSignal,
        }, requireVectors ? { allowVectors: true } : undefined);
        const actual = reply?.result;
        if (!reply?.ok || actual?.fileKey !== target.fileKey || actual.sessionId !== target.sessionId) {
          throw fail(typeof reply?.error === 'string' ? reply.error : 'Figma 插件未确认网页导入，请核对原稿', 409);
        }
        nodes = actual.data?.content?.nodes;
      } else {
        const scope = await nativeAgent.createScope({ projectId, context: target, allowWrite: true, canWrite: () => true, signal: operationSignal });
        if (scope.readOnly || scope.context?.pageId !== target.pageId || scope.context.fileKey !== target.fileKey) {
          throw fail('无法核对 Figma 的写入目标，请重新预览', 409);
        }
        const layout = entry.flat.map(({ fontWeight, ...node }) => ({ ...node,
          ...(fontWeight && { fontStyle: fontStyles[fontWeight] }),
        }));
        beforeWrite();
        const reply = await scope.call('figma_create_layout', { destination: 'page', nodes: layout });
        if (!reply.acknowledged || reply.fileKey !== target.fileKey) throw fail('Figma 未确认网页导入，请核对原稿', 409);
        nodes = reply.data?.nodes;
      }
      if (!Array.isArray(nodes) || nodes.length !== entry.flat.length || new Set(nodes.map(node => node?.id)).size !== nodes.length ||
        nodes.some((node, index) => {
          const expected = entry.flat[index];
          return !isFigmaLayerId(node?.id, 200) || node.name !== expected.name || node.type !== expected.type ||
            (expected.imageId && (node.imageId !== expected.imageId || node.imageScaleMode !== expected.imageScaleMode ||
              typeof node.imageHash !== 'string' || !node.imageHash)) ||
            (expected.vectorId ? node.vectorId !== expected.vectorId || !Number.isSafeInteger(node.vectorNodeCount) || node.vectorNodeCount < 1
              : node.vectorId !== undefined || node.vectorNodeCount !== undefined);
        })) {
        throw fail('Figma 未返回完整的图层回执，请核对原稿', 502);
      }
      entry.receipt = { acknowledged: true, source: target.source, projectId, fileKey: target.fileKey, pageId: target.pageId,
        rootId: nodes[0].id, nodes: nodes.map(({ id, name, type, imageId, imageScaleMode, imageHash, vectorId, vectorNodeCount }) =>
          ({ id, name, type, ...(imageId && { imageId, imageScaleMode, imageHash }), ...(vectorId && { vectorId, vectorNodeCount }) })) };
      return entry.receipt;
    } finally {
      // Once dispatched, a disconnect may hide a real Figma write. Only
      // cancellation before that point leaves the group safe to retry.
      entry.submission.state = !dispatched && signal?.aborted ? 'ready' : 'submitted';
    }
  }

  return { preview, region, importPreview };
}
