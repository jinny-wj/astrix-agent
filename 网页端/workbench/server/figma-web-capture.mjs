import { randomUUID } from 'node:crypto';
import { isFigmaLayerId } from './figma-bridge.mjs';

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

function captureLayout(value) {
  let url;
  try { url = new URL(value?.url); } catch { throw fail('网页预览缺少有效的网址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
    throw fail('网页预览缺少有效的网址');
  }
  const title = (typeof value.title === 'string' ? value.title.trim().replace(/\0/g, '') : '').slice(0, 130) || url.hostname.slice(0, 130);
  const width = finite(value.width, 320, 1920);
  const height = finite(value.height, 1, 12000);
  const fill = value.fill === undefined ? '#ffffff' : paint(value.fill);
  const flat = [{ type: 'FRAME', name: '网页 · ' + title, width, height, fill }];
  let characters = 0;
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
      const index = flat.push({ ...properties, parentIndex }) - 1;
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
  return { url: url.href, title, width, height, fill, nodes, warnings, flat };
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

  async function verifyTarget(projectId, target, signal) {
    checkTarget(projectId, target);
    signal?.throwIfAborted();
    if (target.source === 'bridge') {
      const captured = await workspaceService.capture(projectId, target);
      if (captured.pageId !== target.pageId) throw fail('Figma 页面已变更，请重新预览', 409);
      return { ...captured, source: 'bridge' };
    }
    const targetId = target.targetKind === 'page' ? target.pageId : target.targetNodeIds?.[0];
    if (!nativeAgent || !nodePattern.test(targetId || '')) throw fail('无法核对当前 Figma 页面，请重新选中页面或图层', 409);
    const verified = await nativeAgent.inspect(projectId, targetId, signal);
    if (!verified || verified.readOnly || verified.fileKey !== target.fileKey || verified.pageId !== target.pageId ||
      verified.targetKind !== target.targetKind || (verified.targetKind === 'selection' && verified.targetNodeIds[0] !== targetId)) {
      throw fail('Figma 稿件、页面或选区已变更，请重新预览', 409);
    }
    return verified;
  }

  function sweep() {
    for (const [id, entry] of previews) {
      if (entry.state !== 'writing' && entry.preview.expiresAt <= Date.now()) previews.delete(id);
    }
  }

  async function preview(projectId, body, signal) {
    const { capture, target } = body || {};
    checkTarget(projectId, target);
    const { flat, ...content } = captureLayout(capture);
    const verified = await verifyTarget(projectId, target, signal);
    signal?.throwIfAborted();
    sweep();
    if (previews.size >= maxPreviews) {
      const removable = [...previews].find(([, entry]) => entry.state !== 'writing');
      if (!removable) throw fail('当前有网页导入正在写入，请稍候', 429);
      previews.delete(removable[0]);
    }
    const id = randomUUID();
    const record = { id, ...content, pageName: verified.pageName || '当前页面', totalLayers: flat.length, expiresAt: Date.now() + previewTTL };
    previews.set(id, { projectId, target: verified, flat, preview: record, state: 'ready' });
    return record;
  }

  async function importPreview(projectId, body, signal) {
    sweep();
    const id = typeof body?.previewId === 'string' ? body.previewId : '';
    const entry = previews.get(id);
    if (!entry || projectId !== entry.projectId) throw fail('网页预览已过期或不属于当前项目，请重新预览', 404);
    if (entry.receipt) {
      const binding = await workspaceService.get(projectId);
      if (binding.fileKey !== entry.receipt.fileKey) throw fail('Figma 稿件已变更，原导入回执属于另一个稿件', 409);
      return entry.receipt;
    }
    if (entry.state !== 'ready') throw fail('该预览已提交，请先核对 Figma 当前页面', 409);
    entry.state = 'writing';
    try {
      const target = await verifyTarget(projectId, entry.target, signal);
      const operationSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
      let nodes;
      if (target.source === 'bridge') {
        const layout = entry.flat.map(({ text, fill, ...node }) => ({ ...node,
          ...(fill && { fill: bridgePaint(fill) }), ...(text !== undefined && { characters: text }),
        }));
        const reply = await bridge.execute({ ...target, type: 'create-layout', nodes: layout, placement: 'after-content', signal: operationSignal });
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
        const reply = await scope.call('figma_create_layout', { destination: 'page', nodes: layout });
        if (!reply.acknowledged || reply.fileKey !== target.fileKey) throw fail('Figma 未确认网页导入，请核对原稿', 409);
        nodes = reply.data?.nodes;
      }
      if (!Array.isArray(nodes) || nodes.length !== entry.flat.length || new Set(nodes.map(node => node?.id)).size !== nodes.length ||
        nodes.some((node, index) => !isFigmaLayerId(node?.id, 200) || node.name !== entry.flat[index].name || node.type !== entry.flat[index].type)) {
        throw fail('Figma 未返回完整的图层回执，请核对原稿', 502);
      }
      entry.receipt = { acknowledged: true, source: target.source, projectId, fileKey: target.fileKey, pageId: target.pageId,
        rootId: nodes[0].id, nodes: nodes.map(({ id, name, type }) => ({ id, name, type })) };
      return entry.receipt;
    } finally {
      entry.state = 'submitted';
    }
  }

  return { preview, importPreview };
}
