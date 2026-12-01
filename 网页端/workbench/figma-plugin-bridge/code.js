// Adapted from Astrix pinned commit; see SOURCES.json. M0 local pairing protocol v1.
/*!
 * Figma plugin main thread. It reports the current selection to the local
 * Design Studio bridge and applies structured write commands through the
 * Plugin API (Figma REST cannot write ordinary design nodes).
 */
figma.showUI(__html__, { width: 440, height: 660 })

const BRIDGE_SESSION_ID = [
  'figma',
  Date.now().toString(36),
  Math.random().toString(36).slice(2, 10),
].join('-')

const processedResults = new Map()
const processingCommands = new Map()
const prototypeWrites = new Set()
const nativeMotion = typeof createMotionRuntime === 'function' ? createMotionRuntime() : null
const validateSvgMarkup = typeof createSvgMarkupValidator === 'function' ? createSvgMarkupValidator() : null
const MAX_ACTIVITY_IDS = 60
const MAX_ACTIVITY_EVENT_CHANGES = 1000
const MAX_BRIDGE_ACTIVITY_IDS = 240
const ACTIVITY_MS = 5 * 60 * 1000
const BRIDGE_ACTIVITY_MS = 3000
const BRIDGE_DERIVED_GEOMETRY = ['x', 'y', 'width', 'height', 'relativeTransform']
let activityObservation = null
let activityClosed = false
let selectionRevision = 0
let lastSelectionState

function authorshipNodeId(id) {
  return typeof id === 'string' && id.length <= 256 &&
    /^(?:[-A-Za-z0-9_:]+|I\d+:\d+(?:;I?\d+:\d+)+)$/.test(id)
}

function activityAncestors(node, page) {
  const ids = []
  let current = node
  while (current && current !== page && ids.length < 160) {
    if (current.removed || current.type === 'PAGE' || current.type === 'DOCUMENT' || !authorshipNodeId(current.id)) return null
    ids.push(current.id)
    current = current.parent
  }
  return current === page && ids.length ? ids : null
}

function trimActivity(observation, now) {
  for (const [id, seenAt] of observation.ids) if (now - seenAt >= ACTIVITY_MS) observation.ids.delete(id)
  for (const [id, claim] of observation.bridge) if (claim.expiresAt <= now) observation.bridge.delete(id)
}

function knownBridgeActivity(observation, change, ancestry) {
  const direct = observation.bridge.get(ancestry[0])
  const parents = ancestry.slice(1).map(id => observation.bridge.get(id)).filter(Boolean)
  if (direct?.created || parents.some(claim => claim.created)) return true
  if (change.type !== 'PROPERTY_CHANGE' || !Array.isArray(change.properties) || !change.properties.length) return false
  return change.properties.every(property => direct?.properties.has(property) ||
    parents.some(claim => claim.descendantProperties.has(property)))
}

function observeActivity(observation, event) {
  if (activityObservation !== observation || figma.currentPage !== observation.page || !Array.isArray(event?.nodeChanges)) return
  const now = Date.now()
  trimActivity(observation, now)
  const changes = event.nodeChanges
  if (changes.length > MAX_ACTIVITY_EVENT_CHANGES) observation.truncatedUntil = now + ACTIVITY_MS
  for (const change of changes.slice(-MAX_ACTIVITY_EVENT_CHANGES)) {
    const node = change?.node
    if (!authorshipNodeId(node?.id)) continue
    if (change.type === 'DELETE' || node.removed) {
      observation.ids.delete(node.id)
      continue
    }
    if (!['CREATE', 'PROPERTY_CHANGE'].includes(change.type)) continue
    const ancestry = activityAncestors(node, observation.page)
    // PageNode does not identify a human author. Keep only unassigned IDs.
    if (!ancestry || knownBridgeActivity(observation, change, ancestry)) continue
    observation.ids.delete(node.id)
    if (observation.ids.size >= MAX_ACTIVITY_IDS) {
      observation.ids.delete(observation.ids.keys().next().value)
      observation.truncatedUntil = now + ACTIVITY_MS
    }
    observation.ids.set(node.id, now)
  }
}

function detachActivityPage() {
  const old = activityObservation
  activityObservation = null
  if (old) {
    try { old.page.off('nodechange', old.listener) } catch { /* Figma may already have closed the page. */ }
    old.ids.clear()
    old.bridge.clear()
  }
}

function bindActivityPage() {
  if (activityClosed) return
  const page = figma.currentPage
  if (activityObservation?.page === page) return
  detachActivityPage()
  if (figma.editorType !== 'figma' || page?.type !== 'PAGE' || typeof page.on !== 'function' || typeof page.off !== 'function') return
  const observation = { page, ids: new Map(), bridge: new Map(), truncatedUntil: 0 }
  observation.listener = event => observeActivity(observation, event)
  try {
    page.on('nodechange', observation.listener)
    activityObservation = observation
  } catch { /* Unsupported Figma runtime. Keep ordinary heatmap geometry available. */ }
}

function recordBridgeActivity(node, { created = false, properties = [], descendantProperties = [] } = {}) {
  const observation = activityObservation
  if (!observation || figma.currentPage !== observation.page || !activityAncestors(node, observation.page)) return
  const now = Date.now(), id = node.id
  trimActivity(observation, now)
  const previous = observation.bridge.get(id)
  observation.bridge.delete(id)
  if (observation.bridge.size >= MAX_BRIDGE_ACTIVITY_IDS) observation.bridge.delete(observation.bridge.keys().next().value)
  observation.bridge.set(id, { created: created || previous?.created === true,
    properties: new Set([...(previous?.properties || []), ...properties]),
    descendantProperties: new Set([...(previous?.descendantProperties || []), ...descendantProperties]), expiresAt: now + BRIDGE_ACTIVITY_MS })
  // A synchronous CREATE callback can arrive before Figma returns the fresh ID.
  if (created) observation.ids.delete(id)
}

const activityPatchProperties = {
  'set-image-mode': ['fills'], 'set-image-filter': ['fills'], 'set-fill-color': ['fills'],
  'set-font-size': ['fontSize', 'styledTextSegments', 'width', 'height'],
  'set-line-height': ['lineHeight', 'styledTextSegments', 'width', 'height'],
  'set-corner-radius': ['cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius'],
  'replace-text': ['characters', 'styledTextSegments', 'name', 'width', 'height'],
  'set-opacity': ['opacity'], resize: ['width', 'height'], scale: BRIDGE_DERIVED_GEOMETRY,
  move: ['x', 'y', 'relativeTransform'], 'set-visible': ['visible'], rename: ['name', 'autoRename'],
}

function recordBridgePatchActivity(item) {
  if (!activityObservation) return
  const properties = new Set()
  let adjustsChildren = false
  for (const patch of item.patches) {
    if (patch.kind === 'set-layout-spacing') properties.add(patch.property)
    for (const property of activityPatchProperties[patch.kind] || []) properties.add(property)
    if (['resize', 'scale', 'set-layout-spacing'].includes(patch.kind)) adjustsChildren = true
  }
  recordBridgeActivity(item.node, { properties, descendantProperties: adjustsChildren ? BRIDGE_DERIVED_GEOMETRY : [] })
}

function finiteNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum)
}

function isMixed(value) {
  return value === figma.mixed
}

async function ensureFont() {
  try {
    const font = { family: 'Inter', style: 'Regular' }
    await figma.loadFontAsync(font)
    return font
  } catch {
    const font = { family: 'Roboto', style: 'Regular' }
    await figma.loadFontAsync(font)
    return font
  }
}

async function loadFontsForTextNode(node) {
  const fonts = []

  if (node.characters.length > 0 && typeof node.getRangeAllFontNames === 'function') {
    const rangeFonts = node.getRangeAllFontNames(0, node.characters.length)
    for (const font of rangeFonts) fonts.push(font)
  } else if (!isMixed(node.fontName)) {
    fonts.push(node.fontName)
  }

  if (fonts.length === 0) {
    fonts.push(await ensureFont())
  }

  const uniqueFonts = new Map()
  for (const font of fonts) {
    if (!font || typeof font.family !== 'string' || typeof font.style !== 'string') continue
    uniqueFonts.set(font.family + '\u0000' + font.style, font)
  }

  for (const font of uniqueFonts.values()) {
    await figma.loadFontAsync(font)
  }
}

function normalizeColor(color) {
  if (!color || typeof color !== 'object') {
    throw new Error('填充颜色无效')
  }

  return {
    r: clamp(finiteNumber(color.r, 0), 0, 1),
    g: clamp(finiteNumber(color.g, 0), 0, 1),
    b: clamp(finiteNumber(color.b, 0), 0, 1),
    a: clamp(finiteNumber(color.a, 1), 0, 1),
  }
}

function solidPaint(color) {
  const normalized = normalizeColor(color)
  return {
    type: 'SOLID',
    color: {
      r: normalized.r,
      g: normalized.g,
      b: normalized.b,
    },
    opacity: normalized.a,
  }
}

function solidPaints(fills) {
  if (!Array.isArray(fills) || fills.length === 0) return []
  return fills.map(solidPaint)
}

function paintsWithUpdatedSolid(fills, color) {
  const nextSolid = solidPaint(color)
  if (!Array.isArray(fills)) return [nextSolid]

  let replaced = false
  const next = fills.map((paint) => {
    if (!replaced && paint && paint.type === 'SOLID') {
      replaced = true
      return Object.assign({}, paint, nextSolid)
    }
    return paint
  })

  // Preserve gradients and images. If no SOLID paint existed, add a solid
  // layer instead of deleting the existing visual treatment.
  if (!replaced) next.unshift(nextSolid)
  return next
}

async function resolveParent(parentId) {
  if (!parentId) return figma.currentPage
  const node = await figma.getNodeByIdAsync(parentId)
  if (node && 'appendChild' in node) return node
  return figma.currentPage
}

function supportsFreePosition(node) {
  if (!('x' in node) || !('y' in node)) return false
  const parent = node.parent
  if (
    parent
    && 'layoutMode' in parent
    && parent.layoutMode !== 'NONE'
  ) {
    return 'layoutPositioning' in node && node.layoutPositioning === 'ABSOLUTE'
  }
  return true
}

function serializeFills(node) {
  if (!('fills' in node)) return undefined
  const fills = node.fills
  if (isMixed(fills)) return 'MIXED'
  if (!Array.isArray(fills)) return []

  return fills
    .filter((paint) => paint && paint.type === 'SOLID')
    .slice(0,8)
    .map((paint) => ({
      r: clamp(finiteNumber(paint.color && paint.color.r, 0), 0, 1),
      g: clamp(finiteNumber(paint.color && paint.color.g, 0), 0, 1),
      b: clamp(finiteNumber(paint.color && paint.color.b, 0), 0, 1),
      a: clamp(finiteNumber(paint.opacity, 1), 0, 1),
    }))
}

function serializeSelectedNode(node) {
  const parent = node.parent
  const imageFillIndices = replaceableImageFills(node)
  const snapshot = {
    id: node.id,
    name: typeof node.name === 'string' ? node.name.slice(0,200) : node.type,
    type: node.type,
    parentId: parent && typeof parent.id === 'string' ? parent.id : undefined,
    visible: 'visible' in node ? node.visible !== false : true,
    locked: 'locked' in node ? node.locked === true : false,
    supports: {
      text: node.type === 'TEXT',
      fill: 'fills' in node,
      opacity: 'opacity' in node,
      resize: typeof node.resize === 'function' && 'width' in node && 'height' in node,
      move: supportsFreePosition(node),
      visibility: 'visible' in node,
      rename: 'name' in node,
      prototype: supportsPrototypeLinks(node),
      prototypeActions: supportsPrototypeLinks(node),
      annotations: supportsAnnotations(node),
      ...(supportsNativeMotion(node) && {motion: true}),
      ...(imageFillIndices.length > 0 && {imageFill: true}),
    },
  }

  if ('opacity' in node) snapshot.opacity = finiteNumber(node.opacity, 1)
  if ('x' in node) snapshot.x = finiteNumber(node.x, 0)
  if ('y' in node) snapshot.y = finiteNumber(node.y, 0)
  if ('width' in node) snapshot.width = finiteNumber(node.width, 0)
  if ('height' in node) snapshot.height = finiteNumber(node.height, 0)
  if (node.type === 'TEXT') snapshot.characters = node.characters.slice(0, 500)

  const fills = serializeFills(node)
  if (fills !== undefined) snapshot.fills = fills
  if (imageFillIndices.length > 0) snapshot.imageFillIndices = imageFillIndices
  return snapshot
}

function currentFileKey() {
  return typeof figma.fileKey === 'string' && figma.fileKey.length > 0
    ? figma.fileKey
    : undefined
}

function selectionSnapshot({documentChanged = false} = {}) {
  const page = figma.currentPage
  const selected = page.selection
  const snapshot = {
    sessionId: BRIDGE_SESSION_ID,
    fileKey: currentFileKey(),
    documentName: figma.root && typeof figma.root.name === 'string'
      ? figma.root.name
      : undefined,
    pageId: page.id,
    pageName: page.name,
    nodes: selected.slice(0,100).map(serializeSelectedNode),
    totalSelectedNodes: selected.length,
    selectionTruncated: selected.length>100,
    supportsLayoutClipping: true,
    supportsLayoutImages: layoutImagesAvailable(),
    supportsLayoutGif: layoutImagesAvailable(),
    supportsLayoutVectors: layoutVectorsAvailable(),
    ...(svgImportAvailable() && {supportsSvgImport: true}),
    supportsAuthorshipGeometry: typeof figma.getNodeByIdAsync === 'function',
    supportsAuthorshipViewport: typeof figma.ui.getPosition === 'function',
    supportsAuthorshipActivity: activityObservation?.page === page && typeof figma.getNodeByIdAsync === 'function',
  }
  // Figma can emit a native selection event after a command has already
  // published its new selection. Only actual context changes and writes
  // invalidate the revision returned by that command's receipt.
  // Image paints are not otherwise serialized. Keep the full paint stack's
  // identity local to the plugin so reorderings and crop edits also invalidate
  // a pending replacement, including when Figma sends no selection event.
  const imageFillBasis = selected.length === 1 && snapshot.nodes[0]?.supports.imageFill
    ? paintStackIdentity(selected[0].fills) : undefined
  const state = JSON.stringify([snapshot, selected.slice(100).map(node => node.id), imageFillBasis])
  if (documentChanged || state !== lastSelectionState) selectionRevision += 1
  lastSelectionState = state
  return {
    ...snapshot,
    revision: selectionRevision,
    updatedAt: Date.now(),
  }
}

function publishSelection(options) {
  figma.ui.postMessage({
    type: 'selection-snapshot',
    snapshot: selectionSnapshot(options),
  })
}

function resultFor(command, values) {
  return Object.assign(
    {
      id: command.id,
      ok: false,
      sessionId: BRIDGE_SESSION_ID,
      fileKey: currentFileKey(),
      selectionRevision,
      changedNodeIds: [],
      summary: typeof command.summary === 'string' ? command.summary : undefined,
      completedAt: Date.now(),
    },
    values,
  )
}

function fitClonesInFrame(frame, clones) {
  if (!clones.length) return
  const paddingX = Math.max(frame.width * 0.08, 24)
  const paddingTop = Math.max(frame.height * 0.2, 64)
  const paddingBottom = Math.max(frame.height * 0.12, 36)
  const boxW = Math.max(frame.width - paddingX * 2, 1)
  const boxH = Math.max(frame.height - paddingTop - paddingBottom, 1)

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const clone of clones) {
    if (!('x' in clone) || !('width' in clone)) continue
    minX = Math.min(minX, clone.x)
    minY = Math.min(minY, clone.y)
    maxX = Math.max(maxX, clone.x + clone.width)
    maxY = Math.max(maxY, clone.y + clone.height)
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return

  const srcW = Math.max(maxX - minX, 1)
  const srcH = Math.max(maxY - minY, 1)
  const scale = Math.min(boxW / srcW, boxH / srcH, 4)

  for (const clone of clones) {
    if (!('x' in clone) || !('width' in clone)) continue
    const relX = clone.x - minX
    const relY = clone.y - minY
    if ('resize' in clone) {
      try {
        clone.resize(Math.max(clone.width * scale, 1), Math.max(clone.height * scale, 1))
      } catch {
        if ('rescale' in clone) {
          try { clone.rescale(scale) } catch { /* ignore */ }
        }
      }
    } else if ('rescale' in clone) {
      try { clone.rescale(scale) } catch { /* ignore */ }
    }
    clone.x = relX * scale + paddingX + (boxW - srcW * scale) / 2
    clone.y = relY * scale + paddingTop + (boxH - srcH * scale) / 2
  }
}

async function applyCloneIntoFrame(command) {
  const frame = figma.createFrame()
  frame.name = command.name || 'Frame'
  frame.x = finiteNumber(command.x, 0)
  frame.y = finiteNumber(command.y, 0)
  frame.resize(
    Math.max(finiteNumber(command.width, 100), 1),
    Math.max(finiteNumber(command.height, 100), 1),
  )
  const paints = solidPaints(command.fills)
  if (paints.length) frame.fills = paints
  figma.currentPage.appendChild(frame)

  const changedNodeIds = [frame.id]
  const clones = []
  for (const sourceId of command.sourceNodeIds || []) {
    const source = await figma.getNodeByIdAsync(sourceId)
    if (!source || !('clone' in source)) continue
    if ('locked' in source && source.locked) continue
    const clone = source.clone()
    frame.appendChild(clone)
    clones.push(clone)
    changedNodeIds.push(clone.id)
  }
  fitClonesInFrame(frame, clones)

  if (Array.isArray(command.labels) && command.labels.length > 0) {
    const font = await ensureFont()
    for (const label of command.labels) {
      const text = figma.createText()
      text.fontName = font
      text.characters = String(label.characters || '')
      text.fontSize = finiteNumber(label.fontSize, 24)
      text.x = finiteNumber(label.x, 24)
      text.y = finiteNumber(label.y, 24)
      if (label.name) text.name = label.name
      const labelPaints = solidPaints(label.fills)
      if (labelPaints.length) text.fills = labelPaints
      frame.appendChild(text)
      changedNodeIds.push(text.id)
    }
  }

  figma.currentPage.selection = [frame]
  figma.viewport.scrollAndZoomIntoView([frame])
  publishSelection({documentChanged: true})
  figma.notify(`已写入「${frame.name}」`)
  return resultFor(command, {
    ok: true,
    nodeId: frame.id,
    changedNodeIds,
    summary: `已在 Figma 创建 ${frame.name}`,
  })
}

// Paint edits preserve the image bytes, masks and unrelated fills.
const IMAGE_FILTER_KEYS = ['exposure', 'contrast', 'saturation', 'temperature']
const LAYOUT_SPACING_KEYS = ['itemSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']
function validateDesignPatch(node, patch) {
  const numeric = (min, max) => {
    if (typeof patch.value !== 'number' || !Number.isFinite(patch.value) || patch.value < min || patch.value > max) {
      throw new Error(`调整值必须在 ${min} 到 ${max} 之间`)
    }
  }
  if (patch.kind === 'set-image-mode' || patch.kind === 'set-image-filter') {
    if (!Array.isArray(node.fills) || !node.fills.some(paint => paint.type === 'IMAGE')) {
      throw new Error(`图层“${node.name}”没有可修改的图片填充，请直接选择图片图层`)
    }
    if (patch.kind === 'set-image-mode') {
      if (!['FIT', 'FILL'].includes(patch.value)) throw new Error('图片填充方式无效')
    } else {
      if (!IMAGE_FILTER_KEYS.includes(patch.filter)) throw new Error('图片调整属性无效')
      numeric(-1, 1)
    }
    return true
  }
  if (patch.kind === 'set-font-size' || patch.kind === 'set-line-height') {
    if (node.type !== 'TEXT') throw new Error(`图层“${node.name}”不是文本图层`)
    numeric(1, 10000)
    return true
  }
  if (patch.kind === 'set-corner-radius') {
    if (!('cornerRadius' in node)) throw new Error(`图层“${node.name}”不支持圆角`)
    numeric(0, 10000)
    return true
  }
  if (patch.kind === 'set-layout-spacing') {
    if (!['HORIZONTAL', 'VERTICAL'].includes(node.layoutMode) || !LAYOUT_SPACING_KEYS.includes(patch.property) || !(patch.property in node)) {
      throw new Error(`请选中水平或垂直自动布局容器后调整间距和内边距`)
    }
    if (patch.property === 'itemSpacing' && node.primaryAxisAlignItems === 'SPACE_BETWEEN') {
      throw new Error('当前容器使用自动间距，请先在 Figma 中切换为固定间距')
    }
    numeric(0, 10000)
    return true
  }
  return false
}

function validatePatchForNode(node, patch) {
  if (!patch || typeof patch !== 'object') throw new Error('修改参数无效')

  if (validateDesignPatch(node, patch)) return
  switch (patch.kind) {
    case 'replace-text':
      if (node.type !== 'TEXT') throw new Error(`图层“${node.name}”不是文本图层`)
      if (typeof patch.value !== 'string') throw new Error('文本内容无效')
      if (patch.value.length > 20000) throw new Error('文本内容过长')
      break
    case 'set-fill-color':
      if (!('fills' in node)) throw new Error(`图层“${node.name}”不支持填充`)
      if (isMixed(node.fills)) {
        throw new Error(`图层“${node.name}”包含混合填充，为避免破坏图片请先拆分图层`)
      }
      if (
        Array.isArray(node.fills)
        && node.fills.some((paint) => paint && paint.type === 'IMAGE')
        && !node.fills.some((paint) => paint && paint.type === 'SOLID')
      ) {
        throw new Error(`图层“${node.name}”是纯图片填充，没有可安全修改的纯色填充`)
      }
      normalizeColor(patch.color)
      break
    case 'set-opacity': {
      if (!('opacity' in node)) throw new Error(`图层“${node.name}”不支持透明度`)
      const opacity = finiteNumber(patch.value, NaN)
      if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
        throw new Error('透明度必须在 0 到 1 之间')
      }
      break
    }
    case 'resize':
      if (typeof node.resize !== 'function' || !('width' in node) || !('height' in node)) {
        throw new Error(`图层“${node.name}”不支持调整尺寸`)
      }
      validateAxisChange(patch.width, '宽度')
      validateAxisChange(patch.height, '高度')
      if (!patch.width && !patch.height) throw new Error('没有提供宽度或高度')
      break
    case 'scale': {
      if (typeof node.resize !== 'function' || !('width' in node) || !('height' in node)) {
        throw new Error(`图层“${node.name}”不支持等比缩放`)
      }
      const factor = finiteNumber(patch.factor, NaN)
      if (!Number.isFinite(factor) || factor < 0.05 || factor > 20) {
        throw new Error('缩放比例必须在 0.05 到 20 之间')
      }
      break
    }
    case 'move':
      if (!supportsFreePosition(node)) {
        throw new Error(`图层“${node.name}”不支持移动`)
      }
      validateAxisChange(patch.x, 'X')
      validateAxisChange(patch.y, 'Y')
      if (!patch.x && !patch.y) throw new Error('没有提供移动方向')
      break
    case 'set-visible':
      if (!('visible' in node)) throw new Error(`图层“${node.name}”不支持显隐`)
      if (typeof patch.value !== 'boolean') throw new Error('显隐参数无效')
      break
    case 'rename':
      if (!('name' in node)) throw new Error(`图层“${node.name}”不支持重命名`)
      if (typeof patch.value !== 'string' || patch.value.trim().length === 0) {
        throw new Error('图层名称不能为空')
      }
      if (patch.value.trim().length > 300) throw new Error('图层名称过长')
      break
    default:
      throw new Error(`未知修改类型: ${String(patch.kind || '')}`)
  }
}

function validateAxisChange(change, label) {
  if (change === undefined) return
  if (!change || !['set','absolute','delta'].includes(change.mode)) {
    throw new Error(label + '修改模式无效')
  }
  if (!Number.isFinite(Number(change.value))) {
    throw new Error(label + '数值无效')
  }
}

function axisValue(current, change) {
  if (!change) return current
  const value = Number(change.value)
  return change.mode === 'delta' ? current + value : value
}

function patchExecutionMode(command) {
  return command.executionMode === 'best-effort' ? 'best-effort' : 'atomic'
}

function nodeResult(target, values) {
  return Object.assign({
    nodeId: target && typeof target.nodeId === 'string' ? target.nodeId : '',
    nodeName: undefined,
    ok: false,
    status: 'error',
    patchCount: target && Array.isArray(target.patches) ? target.patches.length : 0,
    changedPatchKinds: [],
    summary: target && typeof target.summary === 'string' ? target.summary : undefined,
  }, values)
}

function commandExpectedFileKey(command) {
  if (typeof command.expectedFileKey === 'string') return command.expectedFileKey
  if (typeof command.fileKey === 'string') return command.fileKey
  return undefined
}

function commandLocksToNodeIds(command) {
  return command && command.lock === 'nodes'
}

function assertPatchCommandContext(command) {
  if (typeof command.sessionId !== 'string' || command.sessionId !== BRIDGE_SESSION_ID) {
    throw new Error('命令属于另一个 Figma 文件会话')
  }
  if (command.pageId !== undefined && command.pageId !== figma.currentPage.id) {
    throw new Error('Figma 页面已变化，请重新发送指令')
  }
  if (
    !commandLocksToNodeIds(command)
    && (!Number.isInteger(command.selectionRevision) || command.selectionRevision !== selectionRevision)
  ) {
    throw new Error('选区已变化，请重新发送指令')
  }

  const fileKey = currentFileKey()
  const expectedFileKey = commandExpectedFileKey(command)
  if (fileKey && expectedFileKey !== fileKey) {
    throw new Error('命令与当前 Figma 文件不匹配')
  }
  if (!fileKey && expectedFileKey) {
    throw new Error('当前 Figma 文件无法校验 fileKey，已拒绝写入')
  }
  if (!Array.isArray(command.targets) || command.targets.length === 0) {
    throw new Error('没有可修改的目标图层')
  }
}

function containingPage(node) {
  let current = node
  while (current && current.type !== 'PAGE') current = current.parent
  return current && current.type === 'PAGE' ? current : null
}

async function revealNodesOnCurrentPage(nodes) {
  const firstPage = containingPage(nodes[0])
  if (firstPage && firstPage !== figma.currentPage) {
    if (typeof figma.setCurrentPageAsync === 'function') {
      await figma.setCurrentPageAsync(firstPage)
    } else {
      figma.currentPage = firstPage
    }
  }
  const selectable = nodes.filter((node) => containingPage(node) === figma.currentPage)
  if (selectable.length === 0) return
  try {
    figma.currentPage.selection = selectable
  } catch {
    // lock=nodes 不依赖选区；跨页或不可选节点时仍继续写。
  }
}

function assertTargetsStillSelected(command, targetIds) {
  if (commandLocksToNodeIds(command)) return
  assertPatchCommandContext(command)
  const selectedIds = new Set(figma.currentPage.selection.map((node) => node.id))
  for (const nodeId of targetIds) {
    if (!selectedIds.has(nodeId)) throw new Error('选区已变化，请重新发送指令')
  }
}

async function preparePatchTarget(target, selectedIds, targetIds, requireSelected) {
  if (!target || typeof target.nodeId !== 'string' || target.nodeId.length === 0) {
    throw new Error('目标图层无效')
  }
  if (requireSelected && !selectedIds.has(target.nodeId)) throw new Error('目标图层已不在锁定选区')
  if (targetIds.has(target.nodeId)) throw new Error('命令包含重复的目标图层')
  targetIds.add(target.nodeId)

  const targetFileKey = typeof target.expectedFileKey === 'string'
    ? target.expectedFileKey
    : typeof target.fileKey === 'string'
      ? target.fileKey
      : undefined
  if (targetFileKey && targetFileKey !== currentFileKey()) {
    throw new Error('目标图层与当前 Figma 文件不匹配')
  }

  const node = await figma.getNodeByIdAsync(target.nodeId)
  if (!node || node.type === 'DOCUMENT' || node.type === 'PAGE') {
    throw new Error('找不到目标图层 ' + target.nodeId)
  }
  if (typeof target.expectedType === 'string' && target.expectedType !== node.type) {
    throw new Error(`图层“${node.name}”类型已变化`)
  }
  if ('locked' in node && node.locked) {
    throw new Error(`图层“${node.name}”已锁定，请先解锁`)
  }
  if (!Array.isArray(target.patches) || target.patches.length === 0) {
    throw new Error(`图层“${node.name}”没有修改内容`)
  }

  let simulatedWidth = 'width' in node ? Number(node.width) : undefined
  let simulatedHeight = 'height' in node ? Number(node.height) : undefined
  let simulatedX = 'x' in node ? Number(node.x) : undefined
  let simulatedY = 'y' in node ? Number(node.y) : undefined
  for (const patch of target.patches) {
    validatePatchForNode(node, patch)
    if (patch.kind === 'resize') {
      simulatedWidth = axisValue(simulatedWidth, patch.width)
      simulatedHeight = axisValue(simulatedHeight, patch.height)
      if (
        !Number.isFinite(simulatedWidth)
        || !Number.isFinite(simulatedHeight)
        || simulatedWidth <= 0
        || simulatedHeight <= 0
        || simulatedWidth > 100000
        || simulatedHeight > 100000
      ) {
        throw new Error('调整后的尺寸必须在 0 到 100000 之间')
      }
    }
    if (patch.kind === 'scale') {
      const previousWidth = simulatedWidth
      const previousHeight = simulatedHeight
      simulatedWidth *= Number(patch.factor)
      simulatedHeight *= Number(patch.factor)
      if (supportsFreePosition(node)) {
        simulatedX -= (simulatedWidth - previousWidth) / 2
        simulatedY -= (simulatedHeight - previousHeight) / 2
      }
      if (
        !Number.isFinite(simulatedWidth)
        || !Number.isFinite(simulatedHeight)
        || simulatedWidth <= 0
        || simulatedHeight <= 0
        || simulatedWidth > 100000
        || simulatedHeight > 100000
      ) {
        throw new Error('缩放后的尺寸必须在 0 到 100000 之间')
      }
      if (
        !Number.isFinite(simulatedX)
        || !Number.isFinite(simulatedY)
        || Math.abs(simulatedX) > 10000000
        || Math.abs(simulatedY) > 10000000
      ) {
        throw new Error('缩放后的位置超出安全范围')
      }
    }
    if (patch.kind === 'move') {
      simulatedX = axisValue(simulatedX, patch.x)
      simulatedY = axisValue(simulatedY, patch.y)
      if (
        !Number.isFinite(simulatedX)
        || !Number.isFinite(simulatedY)
        || Math.abs(simulatedX) > 10000000
        || Math.abs(simulatedY) > 10000000
      ) {
        throw new Error('调整后的位置超出安全范围')
      }
    }
  }
  return { target, node, patches: target.patches }
}

async function loadPatchFonts(item) {
  if (
    item.node.type === 'TEXT'
    && item.patches.some((patch) => ['replace-text', 'set-font-size', 'set-line-height'].includes(patch.kind))
  ) {
    await loadFontsForTextNode(item.node)
  }
}

function capturePatchState(item) {
  const node = item.node
  const kinds = new Set(item.patches.map((patch) => patch.kind))
  const state = {}
  if (kinds.has('replace-text')) state.characters = node.characters
  if (kinds.has('set-fill-color') || kinds.has('set-image-mode') || kinds.has('set-image-filter')) state.fills = Array.isArray(node.fills) ? node.fills.slice() : node.fills
  if (kinds.has('set-font-size') || kinds.has('set-line-height')) {
    const fields = ['fontSize', 'lineHeight'].filter(key => kinds.has(key === 'fontSize' ? 'set-font-size' : 'set-line-height'))
    state.textStyles = { fields, values: Object.fromEntries(fields.map(key => [key, node[key]])),
      segments: node.characters.length ? node.getStyledTextSegments(fields) : [] }
  }
  if (kinds.has('set-corner-radius')) {
    state.corners = isMixed(node.cornerRadius)
      ? { topLeftRadius: node.topLeftRadius, topRightRadius: node.topRightRadius, bottomLeftRadius: node.bottomLeftRadius, bottomRightRadius: node.bottomRightRadius }
      : { cornerRadius: node.cornerRadius }
  }
  if (kinds.has('set-layout-spacing')) {
    state.spacing = Object.fromEntries(item.patches.filter(patch => patch.kind === 'set-layout-spacing').map(patch => [patch.property, node[patch.property]]))
  }
  if (kinds.has('set-opacity')) state.opacity = node.opacity
  if (kinds.has('resize') || kinds.has('scale')) {
    state.width = node.width
    state.height = node.height
  }
  if (kinds.has('move') || (kinds.has('scale') && supportsFreePosition(node))) {
    state.x = node.x
    state.y = node.y
  }
  if (kinds.has('set-visible')) state.visible = node.visible
  if (kinds.has('rename')) state.name = node.name
  return state
}

function restorePatchState(item, state) {
  const node = item.node
  recordBridgePatchActivity(item)
  if (Object.prototype.hasOwnProperty.call(state, 'characters')) node.characters = state.characters
  if (Object.prototype.hasOwnProperty.call(state, 'fills')) node.fills = state.fills
  if (state.textStyles) {
    for (const key of state.textStyles.fields) {
      const value = state.textStyles.values[key]
      if (!isMixed(value)) node[key] = value
      else for (const segment of state.textStyles.segments) {
        if (key === 'fontSize') node.setRangeFontSize(segment.start, segment.end, segment.fontSize)
        else node.setRangeLineHeight(segment.start, segment.end, segment.lineHeight)
      }
    }
  }
  if (state.corners) Object.assign(node, state.corners)
  if (state.spacing) Object.assign(node, state.spacing)
  if (
    Object.prototype.hasOwnProperty.call(state, 'width')
    && Object.prototype.hasOwnProperty.call(state, 'height')
  ) {
    node.resize(state.width, state.height)
  }
  if (Object.prototype.hasOwnProperty.call(state, 'x')) node.x = state.x
  if (Object.prototype.hasOwnProperty.call(state, 'y')) node.y = state.y
  if (Object.prototype.hasOwnProperty.call(state, 'opacity')) node.opacity = state.opacity
  if (Object.prototype.hasOwnProperty.call(state, 'visible')) node.visible = state.visible
  if (Object.prototype.hasOwnProperty.call(state, 'name')) node.name = state.name
}

function applyPreparedPatch(item) {
  const node = item.node
  recordBridgePatchActivity(item)
  for (const patch of item.patches) {
    switch (patch.kind) {
      case 'set-image-mode':
      case 'set-image-filter':
        node.fills = node.fills.map(paint => {
          if (paint.type !== 'IMAGE') return paint
          if (patch.kind === 'set-image-filter') return { ...paint, filters: { ...paint.filters, [patch.filter]: patch.value } }
          const updated = { ...paint, scaleMode: patch.value }
          delete updated.imageTransform
          delete updated.scalingFactor
          return updated
        })
        break
      case 'set-font-size': node.fontSize = patch.value; break
      case 'set-line-height': node.lineHeight = { unit: 'PIXELS', value: patch.value }; break
      case 'set-corner-radius': node.cornerRadius = patch.value; break
      case 'set-layout-spacing': node[patch.property] = patch.value; break
      case 'replace-text':
        node.characters = patch.value
        break
      case 'set-fill-color':
        // IMAGE and gradient paints are retained. This only adjusts supported
        // properties and never pretends to generate or replace a person.
        node.fills = paintsWithUpdatedSolid(node.fills, patch.color)
        break
      case 'set-opacity':
        node.opacity = Number(patch.value)
        break
      case 'resize':
        node.resize(
          axisValue(node.width, patch.width),
          axisValue(node.height, patch.height),
        )
        break
      case 'scale': {
        const previousWidth = node.width
        const previousHeight = node.height
        const nextWidth = previousWidth * Number(patch.factor)
        const nextHeight = previousHeight * Number(patch.factor)
        if (supportsFreePosition(node)) {
          node.x -= (nextWidth - previousWidth) / 2
          node.y -= (nextHeight - previousHeight) / 2
        }
        node.resize(nextWidth, nextHeight)
        break
      }
      case 'move':
        node.x = axisValue(node.x, patch.x)
        node.y = axisValue(node.y, patch.y)
        break
      case 'set-visible':
        node.visible = patch.value
        break
      case 'rename':
        node.name = patch.value.trim()
        break
    }
  }
}

function samePatchState(left, right) {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
    Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && samePatchState(left[key], right[key]))
}

function patchCommandResult(command, mode, nodeResults, changedNodeIds, actualChangedNodeIds) {
  const succeededCount = nodeResults.filter((item) => item.ok).length
  const failedCount = nodeResults.length - succeededCount
  const partial = succeededCount > 0 && failedCount > 0
  const requestedSummary = typeof command.summary === 'string' && command.summary
    ? command.summary
    : `已处理 ${nodeResults.length} 个图层`
  const summary = failedCount === 0
    ? requestedSummary
    : partial
      ? `${requestedSummary}：成功 ${succeededCount} 个，失败 ${failedCount} 个`
      : `未修改图层：${failedCount} 个目标执行失败`

  return resultFor(command, {
    ok: failedCount === 0,
    executionMode: mode,
    partial,
    succeededCount,
    failedCount,
    changedNodeIds,
    ...(actualChangedNodeIds !== undefined && { actualChangedNodeIds }),
    ...(command.pageId !== undefined && { pageId: figma.currentPage.id }),
    nodeResults,
    summary,
    ...(failedCount > 0 ? { message: summary } : {}),
  })
}

async function applyAtomicPatchCommand(command) {
  const selectedIds = new Set(figma.currentPage.selection.map((node) => node.id))
  const targetIds = new Set()
  const prepared = []
  const nodeResults = []

  for (const target of command.targets) {
    try {
      const item = await preparePatchTarget(
        target,
        selectedIds,
        targetIds,
        !commandLocksToNodeIds(command),
      )
      prepared.push(item)
      nodeResults.push(nodeResult(target, {
        nodeName: item.node.name,
        status: 'skipped',
        message: '等待原子执行',
      }))
    } catch (error) {
      nodeResults.push(nodeResult(target, {
        message: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  if (commandLocksToNodeIds(command) && prepared.length > 0) {
    await revealNodesOnCurrentPage(prepared.map((item) => item.node))
  }

  if (prepared.length !== command.targets.length) {
    for (const item of nodeResults) {
      if (item.status === 'skipped') item.message = '原子模式预检未通过，未执行'
    }
    return patchCommandResult(command, 'atomic', nodeResults, [])
  }

  for (let index = 0; index < prepared.length; index += 1) {
    try {
      await loadPatchFonts(prepared[index])
    } catch (error) {
      nodeResults[index] = nodeResult(prepared[index].target, {
        nodeName: prepared[index].node.name,
        message: error instanceof Error ? error.message : String(error),
      })
      for (let other = 0; other < nodeResults.length; other += 1) {
        if (other !== index) nodeResults[other].message = '原子模式字体预加载失败，未执行'
      }
      return patchCommandResult(command, 'atomic', nodeResults, [])
    }
  }

  try {
    assertTargetsStillSelected(command, targetIds)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    for (const item of nodeResults) item.message = message
    return patchCommandResult(command, 'atomic', nodeResults, [])
  }

  const states = prepared.map(capturePatchState)
  let failedIndex = -1
  try {
    for (let index = 0; index < prepared.length; index += 1) {
      failedIndex = index
      applyPreparedPatch(prepared[index])
    }
  } catch (error) {
    const applyMessage = error instanceof Error ? error.message : String(error)
    let rollbackMessage = ''
    for (let index = prepared.length - 1; index >= 0; index -= 1) {
      try {
        restorePatchState(prepared[index], states[index])
      } catch (rollbackError) {
        rollbackMessage = rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError)
      }
    }
    for (let index = 0; index < nodeResults.length; index += 1) {
      nodeResults[index] = nodeResult(prepared[index].target, {
        nodeName: prepared[index].node.name,
        status: index < failedIndex ? 'rolled-back' : index === failedIndex ? 'error' : 'skipped',
        message: rollbackMessage
          ? `执行失败且回滚异常：${applyMessage}；${rollbackMessage}`
          : index < failedIndex
            ? '其他图层执行失败，已回滚'
            : applyMessage,
      })
    }
    if (typeof figma.commitUndo === 'function') figma.commitUndo()
    return patchCommandResult(command, 'atomic', nodeResults, [])
  }

  for (let index = 0; index < prepared.length; index += 1) {
    nodeResults[index] = nodeResult(prepared[index].target, {
      nodeName: prepared[index].node.name,
      ok: true,
      status: 'success',
      changedPatchKinds: prepared[index].patches.map((patch) => patch.kind),
    })
  }
  let actualChangedNodeIds
  try {
    actualChangedNodeIds = prepared.filter((item, index) => !samePatchState(states[index], capturePatchState(item)))
      .map(item => item.node.id)
  } catch {
    // The assignment completed, but the current property state could not be
    // measured. Do not report uncertain changes as verified provenance.
  }
  if (typeof figma.commitUndo === 'function') figma.commitUndo()
  return patchCommandResult(command, 'atomic', nodeResults, prepared.map((item) => item.node.id), actualChangedNodeIds)
}

async function applyBestEffortPatchCommand(command) {
  const selectedIds = new Set(figma.currentPage.selection.map((node) => node.id))
  const targetIds = new Set()
  const nodeResults = command.targets.map((target) => nodeResult(target, {
    status: 'skipped',
    message: '等待尽力执行',
  }))
  const preparedByIndex = new Map()
  const changedNodeIds = []
  let mutationAttempted = false

  // Resolve nodes and load every required font before the first mutation. This
  // keeps the selected-id lock meaningful while still allowing invalid targets
  // to fail independently in best-effort mode.
  for (let index = 0; index < command.targets.length; index += 1) {
    const target = command.targets[index]
    try {
      assertPatchCommandContext(command)
      const item = await preparePatchTarget(
        target,
        selectedIds,
        targetIds,
        !commandLocksToNodeIds(command),
      )
      await loadPatchFonts(item)
      preparedByIndex.set(index, item)
      nodeResults[index] = nodeResult(target, {
        nodeName: item.node.name,
        status: 'skipped',
        message: '等待尽力执行',
      })
    } catch (error) {
      nodeResults[index] = nodeResult(target, {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  try {
    assertTargetsStillSelected(
      command,
      Array.from(preparedByIndex.values()).map((item) => item.node.id),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    for (const [index, item] of preparedByIndex.entries()) {
      nodeResults[index] = nodeResult(item.target, {
        nodeName: item.node.name,
        message,
      })
    }
    return patchCommandResult(command, 'best-effort', nodeResults, [])
  }

  for (const [index, item] of preparedByIndex.entries()) {
    try {
      const state = capturePatchState(item)
      try {
        mutationAttempted = true
        applyPreparedPatch(item)
      } catch (error) {
        restorePatchState(item, state)
        throw error
      }
      changedNodeIds.push(item.node.id)
      nodeResults[index] = nodeResult(item.target, {
        nodeName: item.node.name,
        ok: true,
        status: 'success',
        changedPatchKinds: item.patches.map((patch) => patch.kind),
      })
    } catch (error) {
      nodeResults[index] = nodeResult(item.target, {
        nodeName: item.node.name,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (mutationAttempted && typeof figma.commitUndo === 'function') figma.commitUndo()
  return patchCommandResult(command, 'best-effort', nodeResults, changedNodeIds)
}

async function applyPatchCommand(command) {
  const mode = patchExecutionMode(command)
  try {
    assertPatchCommandContext(command)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const targets = Array.isArray(command.targets) ? command.targets : []
    if (targets.length === 0) {
      return resultFor(command, {
        ok: false,
        executionMode: mode,
        partial: false,
        succeededCount: 0,
        failedCount: 0,
        nodeResults: [],
        message,
        summary: message,
      })
    }
    return patchCommandResult(
      command,
      mode,
      targets.map((target) => nodeResult(target, { message })),
      [],
    )
  }
  const result = mode === 'best-effort'
    ? await applyBestEffortPatchCommand(command)
    : await applyAtomicPatchCommand(command)

  figma.notify(result.summary || (result.ok ? '批量修改完成' : '批量修改失败'))
  if (result.changedNodeIds.length > 0) publishSelection({documentChanged: true})
  result.selectionRevision=selectionRevision
  return result
}


const M0_PAIRING_KEY = 'm0-local-figma-bridge-v1'
const ASTRIX_PAIRINGS_KEY = 'astrix-figma-bridge-pairings-v2'
let pairingStatePromise
let pairingWrites = Promise.resolve()
let bridgeExecutions = Promise.resolve()
const connectionEpochs = new Map()

// The plugin main sandbox does not expose browser URL APIs. Match only the
// two loopback host spellings; the UI and manifest enforce the port whitelist.
function pairingEndpoint(value) {
  const match = /^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})\/?$/.exec(value || '')
  if (!match || Number(match[2]) > 65535) return null
  return 'http://127.0.0.1:' + Number(match[2])
}
function storedPairing(value, endpoint) {
  const origin = pairingEndpoint(endpoint || value?.base)
  if (!origin || !value || typeof value.token !== 'string' || value.token.length > 256
    || typeof value.fileKey !== 'string' || typeof value.sessionId !== 'string') return null
  if (value.base && pairingEndpoint(value.base) !== origin) return null
  return { ...value, base: origin }
}
async function pairingState() {
  if (!pairingStatePromise) pairingStatePromise = (async () => {
    const saved = await figma.clientStorage.getAsync(ASTRIX_PAIRINGS_KEY)
    const state = { version: 2, endpoints: {} }
    if (saved?.version === 2 && saved.endpoints && typeof saved.endpoints === 'object') {
      for (const endpoint of Object.keys(saved.endpoints).slice(0,32)) {
        const value = storedPairing(saved.endpoints[endpoint], endpoint)
        if (value) state.endpoints[value.base] = value
      }
    }
    const previous = storedPairing(await figma.clientStorage.getAsync(M0_PAIRING_KEY))
    if (previous) {
      if (!state.endpoints[previous.base]) state.endpoints[previous.base] = previous
      // Commit the complete new map before removing the old single-end record.
      await figma.clientStorage.setAsync(ASTRIX_PAIRINGS_KEY, state)
      await figma.clientStorage.deleteAsync(M0_PAIRING_KEY)
    }
    return state
  })().catch(error => { pairingStatePromise = undefined; throw error })
  return pairingStatePromise
}
function updatePairings(action) {
  const operation = pairingWrites.catch(() => {}).then(async () => {
    const state = await pairingState()
    const next = { version: 2, endpoints: { ...state.endpoints } }
    action(next.endpoints)
    await figma.clientStorage.setAsync(ASTRIX_PAIRINGS_KEY, next)
    pairingStatePromise = Promise.resolve(next)
    return next
  })
  pairingWrites = operation
  return operation
}
function assertBridgeBinding(command) {
  if (!currentFileKey()) throw new Error('当前插件无法读取 fileKey；请用 Desktop 开发插件或组织私有插件')
  if (command.fileKey !== currentFileKey() || command.sessionId !== BRIDGE_SESSION_ID) throw new Error('文件或插件会话不匹配，已拒绝命令')
}
function assertWriteRevision(command) {
  if (!Number.isInteger(command.selectionRevision) || command.selectionRevision !== selectionRevision) throw new Error('选区已改变，请刷新后重试')
}

function supportsPrototypeLinks(node) {
  return typeof node.setReactionsAsync === 'function' && Array.isArray(node.reactions)
}

function prototypeSelection(command) {
  assertWriteRevision(command)
  const page = figma.currentPage
  const [source] = page.selection
  if (page.id !== command.pageId || page.selection.length !== 1 || source?.id !== command.nodeId ||
      source.removed || containingPage(source) !== page) {
    throw new Error('请重新选择当前页面唯一的原型触发图层')
  }
  if (!supportsPrototypeLinks(source)) throw new Error('当前图层不支持编辑原型交互')
  return {page, source}
}

function prototypeNode(node) {
  return {id: node.id, name: String(node.name || node.type).slice(0, 200), type: node.type}
}

function reactionActions(reaction) {
  return Array.isArray(reaction.actions) ? reaction.actions : reaction.action ? [reaction.action] : []
}

function prototypeActionDescriptor(action) {
  if (action?.type === 'BACK') return {action: 'BACK'}
  if (action?.type === 'NODE' && ['NAVIGATE', 'OVERLAY'].includes(action.navigation) &&
      typeof action.destinationId === 'string' && action.destinationId) {
    return {action: action.navigation, destinationId: action.destinationId}
  }
  return null
}

function samePrototypeAction(left, right) {
  if (!left || !right) return left === right
  return left.action === right.action && left.destinationId === right.destinationId
}

function parsePrototypeAction(action, destinationId) {
  if (action === 'BACK' && destinationId === undefined) return {action}
  if (['NAVIGATE', 'OVERLAY'].includes(action) && typeof destinationId === 'string' && destinationId) {
    return {action, destinationId}
  }
  throw new Error('请明确设置原型动作和所需的目标画框')
}

function clickReaction(reactions) {
  const clicks = reactions.map((reaction, index) => ({reaction, index}))
    .filter(item => item.reaction.trigger?.type === 'ON_CLICK')
  if (clicks.length === 0) return {kind: 'none'}
  if (clicks.length === 1) {
    const {reaction, index} = clicks[0]
    const actions = reactionActions(reaction)
    const descriptor = actions.length === 1 ? prototypeActionDescriptor(actions[0]) : null
    if (descriptor) return {kind: 'simple', index, descriptor}
  }
  return {kind: 'complex'}
}

function isPrototypeFrame(node, page) {
  if (node?.type !== 'FRAME' || node.removed) return false
  let parent = node.parent
  while (parent?.type === 'SECTION') parent = parent.parent
  return parent === page
}

function prototypeReceipt(command, source, content, changed = false) {
  return resultFor(command, {
    ok: true,
    nodeId: source.id,
    changedNodeIds: changed ? [source.id] : [],
    data: {format: 'PROTOTYPE_LINKS', mimeType: 'application/json', encoding: 'json', content},
  })
}

function readPrototypeLinks(command) {
  const {page, source} = prototypeSelection(command)
  const click = clickReaction(source.reactions)
  const frames = []
  const limit = 100
  const queue = [page]
  let framesTruncated = false
  while (queue.length && !framesTruncated) {
    for (const child of queue.pop().children) {
      if (child.type === 'SECTION') {
        queue.push(child)
      } else if (child.id !== source.id && isPrototypeFrame(child, page) &&
          (!command.destinationName || child.name === command.destinationName)) {
        if (frames.length === limit) {
          framesTruncated = true
          break
        }
        frames.push(prototypeNode(child))
      }
    }
  }
  const reactions = source.reactions.slice(0, 40).map(reaction => ({
    trigger: reaction.trigger?.type || null,
    actions: reactionActions(reaction).slice(0, 8).map(action => ({
      type: action.type,
      ...(action.type === 'NODE' ? {destinationId: action.destinationId, navigation: action.navigation} : {}),
    })),
  }))
  return prototypeReceipt(command, source, {
    source: prototypeNode(source),
    pageId: page.id,
    click: {kind: click.kind, ...click.descriptor},
    reactions,
    frames,
    framesTruncated,
  })
}

async function writePrototypeLink(command) {
  const {source} = prototypeSelection(command)
  if (prototypeWrites.has(source.id)) throw new Error('当前图层有正在处理的原型连线，请稍后查看')
  prototypeWrites.add(source.id)
  try {
    const target = parsePrototypeAction(command.action === undefined ? 'NAVIGATE' : command.action, command.destinationId)
    if (target.destinationId === source.id) {
      throw new Error('请选择不同于触发图层的目标画框')
    }
    const destination = target.action === 'BACK' ? null : await figma.getNodeByIdAsync(target.destinationId)
    const {page} = prototypeSelection(command)
    if (source.locked) throw new Error('触发图层已锁定，请在 Figma 解锁后重试')
    if (target.action !== 'BACK' && !isPrototypeFrame(destination, page)) {
      throw new Error('目标必须是当前页面的顶层画框')
    }

    const reactions = source.reactions
    const click = clickReaction(reactions)
    if (click.kind === 'complex') throw new Error('已有复杂或多条点击交互，请先在 Figma 中处理')
    const previousClickAction = click.descriptor ?? null
    let expected
    if (Object.prototype.hasOwnProperty.call(command, 'expectedClickAction')) {
      if (Object.prototype.hasOwnProperty.call(command, 'expectedClickDestinationId')) {
        throw new Error('请只提供一种原型动作确认方式')
      }
      expected = command.expectedClickAction === null ? null :
        parsePrototypeAction(command.expectedClickAction?.action, command.expectedClickAction?.destinationId)
    } else if (Object.prototype.hasOwnProperty.call(command, 'expectedClickDestinationId')) {
      if (target.action !== 'NAVIGATE') throw new Error('请用当前点击动作确认替换')
      expected = command.expectedClickDestinationId === null ? null :
        parsePrototypeAction('NAVIGATE', command.expectedClickDestinationId)
    }
    if (expected !== undefined && !samePrototypeAction(expected, previousClickAction)) {
      throw new Error('现有点击动作已变化，请重新读取后确认')
    }
    const changed = !samePrototypeAction(previousClickAction, target)
    if (previousClickAction && changed && expected === undefined) throw new Error('已有点击交互，请确认替换后提交')
    const content = {
      source: prototypeNode(source), destination: destination ? prototypeNode(destination) : null, pageId: page.id,
      previousDestinationId: previousClickAction?.destinationId ?? null,
      previousClickAction, changed, trigger: 'ON_CLICK', action: target.action,
      navigation: target.action === 'BACK' ? null : target.action,
    }
    if (!changed) return prototypeReceipt(command, source, content)

    // Preserve the full Figma reaction objects, including hover, variables,
    // transitions and advanced actions. Only the explicit click link changes.
    const next = JSON.parse(JSON.stringify(reactions))
    let replacement = {type: 'BACK'}
    if (target.action !== 'BACK') {
      const matchingAction = previousClickAction?.action === target.action
        ? reactionActions(next[click.index])[0]
        : {type: 'NODE', navigation: target.action, transition: null, preserveScrollPosition: false}
      replacement = {...matchingAction, destinationId: target.destinationId}
    }
    if (click.kind === 'simple') {
      const reaction = next[click.index]
      reaction.actions = [replacement]
      delete reaction.action
    } else {
      next.push({
        trigger: {type: 'ON_CLICK'},
        actions: [replacement],
      })
    }
    recordBridgeActivity(source, {properties: ['reactions']})
    await source.setReactionsAsync(next)
    const verified = clickReaction(source.reactions)
    if (verified.kind !== 'simple' || !samePrototypeAction(verified.descriptor, target)) {
      throw new Error('Figma 未确认原型连线，请在原型面板核对后再提交')
    }
    if (typeof figma.commitUndo === 'function') figma.commitUndo()
    if (figma.currentPage === page && page.selection.length === 1 && page.selection[0].id === source.id &&
        selectionRevision === command.selectionRevision) publishSelection({documentChanged: true})
    return prototypeReceipt(command, source, content, true)
  } finally {
    prototypeWrites.delete(source.id)
  }
}

const LAYOUT_NODE_TYPES = ['FRAME', 'RECTANGLE', 'TEXT']
const LAYOUT_IMAGE_ID = /^[a-f0-9]{64}$/
const LAYOUT_IMAGE_COUNT = 4
const LAYOUT_IMAGE_BYTES = 512 * 1024
const LAYOUT_IMAGE_TOTAL_BYTES = 2 * 1024 * 1024
const LAYOUT_IMAGE_PIXELS = 16 * 1024 * 1024
const LAYOUT_VECTOR_COUNT = 12
const LAYOUT_VECTOR_BYTES = 64 * 1024
const LAYOUT_VECTOR_TOTAL_BYTES = 384 * 1024
const LAYOUT_VECTOR_NATIVE_NODES = 512
const SVG_IMPORT_NATIVE_NODES = 12000
const SVG_IMPORT_EDGE_LIMIT = 100000
const LAYOUT_VECTOR_ATTRIBUTES = new Set(('d x y width height rx ry cx cy r x1 y1 x2 y2 points transform fill stroke opacity ' +
  'fill-opacity stroke-opacity stroke-width stroke-linecap stroke-linejoin fill-rule stroke-miterlimit stroke-dasharray stroke-dashoffset').split(' '))
const LAYOUT_FONT_STYLES = {
  regular: ['Regular'],
  medium: ['Medium'],
  semibold: ['Semi Bold', 'SemiBold', 'Semibold'],
  bold: ['Bold'],
}

function requireLayoutNumber(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error('布局数值超出范围')
}

function layoutVectorsAvailable() {
  return figma.editorType === 'figma' && typeof figma.createNodeFromSvg === 'function'
}

function svgImportAvailable() {
  return Boolean(validateSvgMarkup) && layoutVectorsAvailable()
}

function validLayoutSvg(markup, width, height) {
  // This is the bounded grammar emitted by the server serializer. The plug-in
  // never imports arbitrary XML or follows links/resources in a markup string.
  if (typeof markup !== 'string' || markup.length > LAYOUT_VECTOR_BYTES) return false
  const root = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="([\d.eE+-]+)" height="([\d.eE+-]+)" viewBox="[\d.eE+ -]+" preserveAspectRatio="(?:none|xMidYMid (?:meet|slice))">(.+)<\/svg>$/.exec(markup)
  if (!root || Number(root[1]) !== width || Number(root[2]) !== height) return false
  const tags = root[3].match(/<[^>]+>/g)
  if (!tags?.length || tags.length > 128 || tags.join('') !== root[3]) return false
  let groups = 0
  for (const tag of tags) {
    if (tag === '</g>') {
      if (--groups < 0) return false
      continue
    }
    const element = /^<(g|path|rect|circle|ellipse|line|polyline|polygon)((?: [a-z][a-z0-9-]*="[\w ,.#+()\-]*")*)(\/?)>$/.exec(tag)
    if (!element || (element[1] === 'g') !== (element[3] === '')) return false
    if (element[1] === 'g' && ++groups > 8) return false
    for (const [, key, value] of element[2].matchAll(/ ([a-z][a-z0-9-]*)="([^"]*)"/g)) {
      if (!LAYOUT_VECTOR_ATTRIBUTES.has(key) ||
        ((key === 'fill' || key === 'stroke') && !/^(?:none|#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8}))$/.test(value))) return false
    }
  }
  return groups === 0
}

function validateLayoutNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 80) throw new Error('布局需要 1 至 80 个图层')
  const depths = []
  let vectors = 0, vectorBytes = 0
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]
    if (!node || !LAYOUT_NODE_TYPES.includes(node.type) || typeof node.name !== 'string' ||
        !node.name.trim() || node.name.length > 200) throw new Error('布局图层的类型或名称无效')
    if (index === 0) {
      if (node.type !== 'FRAME' || node.parentIndex !== undefined) throw new Error('布局需要一个根画板')
      depths.push(1)
    } else {
      const parent = node.parentIndex
      if (!Number.isInteger(parent) || parent < 0 || parent >= index || nodes[parent].type !== 'FRAME') {
        throw new Error('布局图层必须归属于前面的画板')
      }
      if (nodes[parent].vectorId !== undefined) throw new Error('网页 SVG 不能作为外部图层的父容器')
      const depth = depths[parent] + 1
      if (depth > 8) throw new Error('布局最多嵌套 8 层')
      depths.push(depth)
    }

    requireLayoutNumber(node.x ?? 0, -100000, 100000)
    requireLayoutNumber(node.y ?? 0, -100000, 100000)
    if (node.type !== 'TEXT' || node.width !== undefined || node.height !== undefined) {
      requireLayoutNumber(node.width, 0.01, 100000)
      requireLayoutNumber(node.height, 0.01, 100000)
    }
    if (node.fill !== undefined) {
      if (!node.fill || typeof node.fill !== 'object' || Array.isArray(node.fill)) throw new Error('布局填充颜色无效')
      for (const channel of ['r', 'g', 'b']) requireLayoutNumber(node.fill[channel], 0, 1)
      requireLayoutNumber(node.fill.a ?? 1, 0, 1)
    }
    if (node.imageId !== undefined || node.imageScaleMode !== undefined) {
      if (node.type !== 'RECTANGLE' || node.fill !== undefined || typeof node.imageId !== 'string' ||
          !LAYOUT_IMAGE_ID.test(node.imageId) || !['FIT', 'FILL'].includes(node.imageScaleMode)) {
        throw new Error('网页图片只能作为矩形的图片填充')
      }
    }
    if (node.vectorId !== undefined || node.vectorSvg !== undefined) {
      if (!layoutVectorsAvailable() || node.type !== 'FRAME' || node.imageId !== undefined || node.fill !== undefined ||
        node.cornerRadius !== undefined || node.layout !== undefined || node.gap !== undefined || node.padding !== undefined ||
        typeof node.vectorId !== 'string' || !LAYOUT_IMAGE_ID.test(node.vectorId) || !validLayoutSvg(node.vectorSvg, node.width, node.height)) {
        throw new Error('网页 SVG 数据无效或当前插件不支持导入矢量')
      }
      vectors++
      vectorBytes += node.vectorSvg.length
      if (vectors > LAYOUT_VECTOR_COUNT || vectorBytes > LAYOUT_VECTOR_TOTAL_BYTES) throw new Error('网页 SVG 超出总大小限制')
    }
    if (node.cornerRadius !== undefined) {
      if (node.type === 'TEXT') throw new Error('文本图层不支持圆角')
      requireLayoutNumber(node.cornerRadius, 0, 10000)
    }
    if (node.clipsContent !== undefined && (node.type !== 'FRAME' || typeof node.clipsContent !== 'boolean')) {
      throw new Error('只有画框可裁剪内部内容')
    }
    if (node.type === 'TEXT') {
      if (typeof node.characters !== 'string' || node.characters.length > 2000 || node.characters.includes('\0')) {
        throw new Error('布局文本无效或超过 2000 字符')
      }
      requireLayoutNumber(node.fontSize ?? 16, 1, 1000)
      const weight = node.fontWeight ?? 'regular'
      if (typeof weight !== 'string' || !Object.prototype.hasOwnProperty.call(LAYOUT_FONT_STYLES, weight)) {
        throw new Error('布局字重无效')
      }
    }
    if (node.layout !== undefined || node.gap !== undefined || node.padding !== undefined) {
      if (node.type !== 'FRAME' || !['horizontal', 'vertical'].includes(node.layout)) throw new Error('自动布局仅支持画板')
      requireLayoutNumber(node.gap ?? 0, 0, 10000)
      requireLayoutNumber(node.padding ?? 0, 0, 10000)
    }
  }
}

function layoutImagesAvailable() {
  return typeof figma.createImage === 'function' && typeof figma.base64Decode === 'function'
}

function validateLayoutGif(asset, bytes) {
  const signature = String.fromCharCode(...bytes.subarray(0, 6))
  const width = bytes[6] | (bytes[7] << 8)
  const height = bytes[8] | (bytes[9] << 8)
  if (bytes.length < 14 || !['GIF87a', 'GIF89a'].includes(signature) || bytes[bytes.length - 1] !== 0x3b ||
      width !== asset.width || height !== asset.height || width > 4096 || height > 4096) {
    throw new Error('布局 GIF 数据或尺寸无效')
  }
}

const IMAGE_FILL_BYTE_LIMIT = 3 * 1024 * 1024
const IMAGE_FILL_EDGE_LIMIT = 4096
const IMAGE_FILL_SCALE_MODES = ['FILL', 'FIT', 'CROP', 'TILE']

function replaceableImageFills(node) {
  if (figma.editorType !== 'figma' || !layoutImagesAvailable() || typeof figma.getImageByHash !== 'function') return []
  try {
    const paints = node.fills
    if (!Array.isArray(paints) || paints.length > 1024 ||
      node.fillStyleId || node.boundVariables?.fills?.length || paints.some(paint => paint.type === 'PATTERN')) return []
    const indices = paints.flatMap((paint, index) => paint.type === 'IMAGE' ? [index] : [])
    if (indices.length > 100 || indices.some(index => !IMAGE_FILL_SCALE_MODES.includes(paints[index].scaleMode))) return []
    for (let ancestor = node; ancestor && ancestor.type !== 'PAGE'; ancestor = ancestor.parent) {
      if (ancestor.locked || ancestor.removed) return []
    }
    return indices
  } catch {
    return []
  }
}

function paintStackIdentity(paints) {
  if (!Array.isArray(paints)) return null
  const normalized = paints.map(paint => {
    const result = {...paint, visible: paint.visible ?? true, opacity: paint.opacity ?? 1, blendMode: paint.blendMode ?? 'NORMAL'}
    if (paint.type === 'IMAGE') {
      result.rotation = paint.rotation ?? 0
      result.filters = Object.fromEntries(Object.entries(paint.filters || {}).filter(([, value]) => value !== 0))
    }
    return result
  })
  return JSON.stringify(normalized, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
}

function decodeReplacementImage(asset) {
  if (!asset || !/^[a-f\d]{64}$/.test(asset.id) ||
    !['image/png', 'image/jpeg', 'image/gif'].includes(asset.contentType) ||
    !['width', 'height'].every(edge => Number.isSafeInteger(asset[edge]) && asset[edge] > 0 && asset[edge] <= IMAGE_FILL_EDGE_LIMIT) ||
    typeof asset.base64 !== 'string' || !asset.base64 || asset.base64.length % 4 !== 0 ||
    asset.base64.length > 4 * Math.ceil(IMAGE_FILL_BYTE_LIMIT / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(asset.base64)) {
    throw new Error('图片填充素材无效或过大')
  }
  const bytes = figma.base64Decode(asset.base64)
  if (!bytes?.length || bytes.length > IMAGE_FILL_BYTE_LIMIT) throw new Error('图片填充素材无效或过大')
  if (asset.contentType === 'image/gif') validateLayoutGif(asset, bytes)
  if (asset.contentType === 'image/png' && ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte) ||
    asset.contentType === 'image/jpeg' && ![255, 216, 255].every((byte, index) => bytes[index] === byte)) {
    throw new Error('图片填充素材的格式与内容不符')
  }
  return bytes
}

function imageFillSelection(command) {
  selectionSnapshot()
  assertWriteRevision(command)
  const page = figma.currentPage
  const [source] = page.selection
  if (page.id !== command.pageId || page.selection.length !== 1 || !source || source.id !== command.nodeId ||
    command.expectedType !== source.type || source.removed || containingPage(source) !== page) {
    throw new Error('请重新选择当前页面唯一的图片填充图层')
  }
  const indices = replaceableImageFills(source)
  if (!indices.length) throw new Error('当前图层没有可替换的图片填充')
  if (indices.length > 1 && command.fillIndex === undefined) throw new Error('图层有多个图片填充，请先指定要替换的填充')
  const fillIndex = command.fillIndex === undefined ? indices[0] : command.fillIndex
  if (!indices.includes(fillIndex)) throw new Error('指定的图片填充已变化，请重新选择')
  return {page, source, fillIndex}
}

function imageFillLayerShape(node) {
  return JSON.stringify([node.name, node.width, node.height, node.x, node.y, node.rotation, node.opacity,
    node.relativeTransform, node.type === 'TEXT' ? node.characters : null])
}

async function replaceImageFill(command) {
  const {page, source, fillIndex} = imageFillSelection(command)
  const originalShape = imageFillLayerShape(source)
  const before = source.fills
  const originalPaints = paintStackIdentity(before)
  const original = before[fillIndex]
  const asset = command.imageAsset
  const bytes = decodeReplacementImage(asset)
  let image
  try { image = figma.createImage(bytes) }
  catch { throw new Error('Figma 无法读取这份图片填充素材') }
  const imageHash = image?.hash
  if (typeof imageHash !== 'string' || !imageHash.trim() || imageHash.length > 256)
    throw new Error('Figma 未返回有效的图片资源')
  imageFillSelection(command)
  if (imageFillLayerShape(source) !== originalShape || paintStackIdentity(source.fills) !== originalPaints)
    throw new Error('图片填充或图层属性已变化，请重新选择')
  const changed = original.imageHash !== imageHash
  const expected = before.map((paint, index) => index === fillIndex ? {...paint, imageHash} : paint)
  const expectedPaints = paintStackIdentity(expected)
  const readback = () => !source.removed && containingPage(source) === page &&
    imageFillLayerShape(source) === originalShape && paintStackIdentity(source.fills) === expectedPaints
  if (changed) {
    recordBridgeActivity(source, {properties: ['fills']})
    source.fills = expected
    try { if (typeof figma.commitUndo === 'function') figma.commitUndo() }
    catch { /* Verify the actual image even if Figma cannot mark the undo checkpoint. */ }
  }
  const unconfirmed = () => new Error('未能核对图片填充或图层属性，请先检查原稿')
  if (!readback()) throw unconfirmed()
  const actualImage = figma.getImageByHash(source.fills[fillIndex].imageHash)
  if (actualImage?.hash !== imageHash) throw unconfirmed()
  let writtenBytes
  try { writtenBytes = await actualImage.getBytesAsync() }
  catch { throw unconfirmed() }
  if (!writtenBytes || writtenBytes.length !== bytes.length || !bytes.every((byte, index) => byte === writtenBytes[index]) ||
    !readback()) throw unconfirmed()

  let selectionRevisionAfter
  if (changed && figma.currentPage === page && page.selection.length === 1 && page.selection[0] === source) {
    try {
      const snapshot = selectionSnapshot()
      if (snapshot.revision === command.selectionRevision + 1) selectionRevisionAfter = snapshot.revision
      figma.ui.postMessage({type: 'selection-snapshot', snapshot})
    } catch { /* The verified receipt still describes the original written layer. */ }
  }
  return resultFor(command, {
    ok: true, nodeId: source.id, pageId: page.id, selectionRevision: command.selectionRevision,
    ...(selectionRevisionAfter !== undefined && {selectionRevisionAfter}),
    changedNodeIds: changed ? [source.id] : [],
    data: {
      format: 'IMAGE_FILL', encoding: 'json', mimeType: 'application/json', nodeId: source.id,
      content: {...prototypeNode(source), fillIndex, imageHash, scaleMode: original.scaleMode, changed, assetId: asset.id, bytesVerified: true},
    },
  })
}

function validateLayoutImages(nodes, assets = []) {
  const required = new Set(nodes.filter(node => node.imageId).map(node => node.imageId))
  if (!Array.isArray(assets) || assets.length > LAYOUT_IMAGE_COUNT || assets.length !== required.size) {
    throw new Error('布局图片资产与图层不匹配')
  }
  if (required.size && !layoutImagesAvailable()) throw new Error('当前环境无法创建 Figma 图片填充')
  let totalBytes = 0
  let totalPixels = 0
  for (const asset of assets) {
    if (!asset || !required.delete(asset.id) || !['image/png', 'image/jpeg', 'image/gif'].includes(asset.contentType) ||
        !Number.isSafeInteger(asset.width) || asset.width < 1 || !Number.isSafeInteger(asset.height) || asset.height < 1 ||
        typeof asset.base64 !== 'string' || !asset.base64 || asset.base64.length % 4 !== 0 ||
        asset.base64.length > 4 * Math.ceil(LAYOUT_IMAGE_BYTES / 3)) {
      throw new Error('布局图片资产无效或过大')
    }
    const encoded = asset.base64.replace(/={1,2}$/, '')
    if (!encoded || /[^A-Za-z0-9+/]/.test(encoded)) throw new Error('布局图片编码无效')
    const size = asset.base64.length / 4 * 3 - (asset.base64.length - encoded.length)
    totalBytes += size
    totalPixels += asset.width * asset.height
    if (size > LAYOUT_IMAGE_BYTES || totalBytes > LAYOUT_IMAGE_TOTAL_BYTES || totalPixels > LAYOUT_IMAGE_PIXELS) {
      throw new Error('布局图片超过体积或像素限制')
    }
  }
  return assets.map(asset => {
    const bytes = figma.base64Decode(asset.base64)
    if (asset.contentType === 'image/gif') validateLayoutGif(asset, bytes)
    return {id: asset.id, bytes}
  })
}

async function loadLayoutFont(weight) {
  if (weight === 'regular') return ensureFont()
  for (const family of ['Inter', 'Roboto']) {
    for (const style of LAYOUT_FONT_STYLES[weight]) {
      const font = { family, style }
      try {
        await figma.loadFontAsync(font)
        return font
      } catch { /* Try the next installed name for this weight. */ }
    }
  }
  throw new Error('无法加载布局文本所需的字重')
}

function layoutParent(command, page) {
  assertWriteRevision(command)
  if (figma.currentPage.id !== page.id || (command.pageId !== undefined && command.pageId !== page.id)) {
    throw new Error('Figma 页面已改变，请重新确认后重试')
  }
  if (command.parentId === undefined) return page
  const [selected] = page.selection
  if (page.selection.length !== 1 || selected.id !== command.parentId || selected.type !== 'FRAME') {
    throw new Error('请仅选中要放置布局的画板')
  }
  let ancestor = selected
  while (ancestor && ancestor.type !== 'PAGE') {
    if (ancestor.locked || ancestor.type === 'INSTANCE') throw new Error('目标画板处于锁定图层或组件实例内')
    ancestor = ancestor.parent
  }
  if (ancestor?.id !== page.id) throw new Error('目标画板已离开当前页面')
  return selected
}

function configureLayoutNode(node, spec, font, imageHash) {
  if (spec.vectorId) {
    if (node.type !== 'FRAME' || !layoutMeasurementMatches(node, spec, ['width', 'height'])) {
      throw new Error('Figma 未按网页尺寸创建 SVG 画框')
    }
    node.fills = []
  }
  if (font) {
    node.fontName = font
    node.fontSize = spec.fontSize ?? 16
    node.textAutoResize = spec.width === undefined ? 'WIDTH_AND_HEIGHT' : 'NONE'
    node.characters = spec.characters
  }
  if (spec.layout) {
    node.layoutMode = spec.layout === 'horizontal' ? 'HORIZONTAL' : 'VERTICAL'
    node.primaryAxisSizingMode = 'FIXED'
    node.counterAxisSizingMode = 'FIXED'
    node.itemSpacing = spec.gap ?? 0
    node.paddingLeft = node.paddingRight = node.paddingTop = node.paddingBottom = spec.padding ?? 0
  }
  if (spec.width !== undefined && !spec.vectorId) node.resize(spec.width, spec.height)
  node.name = spec.name
  if (spec.fill) node.fills = [solidPaint(spec.fill)]
  if (spec.imageId) node.fills = [{ type: 'IMAGE', imageHash, scaleMode: spec.imageScaleMode }]
  if (spec.cornerRadius !== undefined) node.cornerRadius = spec.cornerRadius
  if (spec.clipsContent !== undefined) {
    node.clipsContent = spec.clipsContent
    if (node.clipsContent !== spec.clipsContent) throw new Error('Figma 未应用画框裁剪')
  }
}

function placeLayoutNode(node, parent, spec, absolute = false) {
  parent.appendChild(node)
  if (parent.layoutMode && parent.layoutMode !== 'NONE') {
    if (!absolute) return
    node.layoutPositioning = 'ABSOLUTE'
    if (!spec.vectorId && (node.width !== spec.width || node.height !== spec.height)) node.resize(spec.width, spec.height)
  }
  node.x = spec.x ?? 0
  node.y = spec.y ?? 0
}

function layoutMeasurementMatches(node, spec, fields) {
  return fields.every(key => Number.isFinite(node[key]) && Math.abs(node[key] - spec[key]) <= 0.02)
}

function vectorEditableCount(root, {recordCreation = false, attachment = false} = {}) {
  const editable = ['VECTOR', 'RECTANGLE', 'ELLIPSE', 'LINE', 'POLYGON', 'STAR', 'BOOLEAN_OPERATION']
  if (attachment) editable.push('TEXT')
  const limit = attachment ? SVG_IMPORT_NATIVE_NODES : LAYOUT_VECTOR_NATIVE_NODES
  const pending = [root]
  let visited = 0, count = 0
  while (pending.length) {
    const node = pending.pop()
    const paintStacks = attachment ? [node.fills, node.strokes] : [node.fills]
    if (node.removed || ++visited > limit || paintStacks.some(paints => Array.isArray(paints) &&
      paints.some(paint => paint.type === 'IMAGE' || attachment && paint.type === 'VIDEO'))) {
      throw new Error('Figma 返回了无效或已栅格化的 SVG 图层')
    }
    if (recordCreation) recordBridgeActivity(node, {created: true})
    if (node.children?.length) {
      if (!['FRAME', 'GROUP', 'BOOLEAN_OPERATION'].includes(node.type)) throw new Error('Figma 返回了无效的 SVG 结构')
      if (pending.length + node.children.length + visited > limit) throw new Error('SVG 图层过于复杂')
      pending.push(...node.children)
      continue
    }
    if (!editable.includes(node.type) || ![node.width, node.height].every(Number.isFinite) ||
      node.width < 0 || node.height < 0 || node.width + node.height === 0 ||
      (node.type === 'TEXT' && !node.characters?.trim()) ||
      (node.type === 'VECTOR' && !node.vectorPaths?.some(path => typeof path.data === 'string' && path.data.trim()) &&
        !(node.vectorNetwork?.vertices?.length >= 2))) throw new Error('Figma 未返回可编辑的 SVG 形状')
    count++
  }
  return count
}

function svgImportParent(command, page) {
  if (!Array.isArray(command.targetNodeIds) || command.targetNodeIds.length > 100) {
    throw new Error('SVG 导入需要完整选区')
  }
  const targetIds = new Set(command.targetNodeIds)
  if (page.id !== command.pageId || targetIds.size !== command.targetNodeIds.length || page.selection.length !== targetIds.size ||
      !page.selection.every(node => targetIds.has(node.id) && !node.removed && containingPage(node) === page)) {
    throw new Error('Figma 页面或选区已变化，请重新发送 SVG 导入请求')
  }
  return layoutParent(command, page)
}

function importSvgAttachment(command) {
  if (!svgImportAvailable()) throw new Error('当前 Figma 插件未开放可编辑 SVG 导入')
  const asset = command.vectorAsset
  if (!asset || typeof asset.id !== 'string' || !/^[a-f\d]{64}$/.test(asset.id) ||
      typeof command.name !== 'string' || !command.name || command.name !== command.name.trim() || command.name.length > 180) {
    throw new Error('SVG 附件信息无效')
  }
  const markup = validateSvgMarkup(asset.markup)
  selectionSnapshot()
  const page = figma.currentPage
  const parent = svgImportParent(command, page)
  const previousRootIds = new Set(page.children.map(node => node.id))
  let root, content
  try {
    const created = figma.createNodeFromSvg(markup)
    if (!created?.id || created.parent !== page || previousRootIds.has(created.id)) {
      throw new Error('Figma 未返回当前页面的新 SVG 图层，请先检查原稿')
    }
    root = created
    const {width, height} = root
    if (root.type !== 'FRAME' || ![width, height].every(edge => Number.isFinite(edge) && edge > 0 && edge <= SVG_IMPORT_EDGE_LIMIT)) {
      throw new Error('Figma 返回了无效的 SVG 画框尺寸')
    }
    if (svgImportParent(command, page) !== parent) throw new Error('接收 SVG 的画框已变化')
    const center = figma.viewport.center
    const position = parent === page
      ? {x: Number.isFinite(center?.x) ? center.x - width / 2 : root.x,
        y: Number.isFinite(center?.y) ? center.y - height / 2 : root.y}
      : {x: Math.max(0, (parent.width - width) / 2), y: Math.max(0, (parent.height - height) / 2)}
    const absolute = Boolean(parent.layoutMode && parent.layoutMode !== 'NONE')
    root.name = command.name
    placeLayoutNode(root, parent, {...position, vectorId: asset.id}, absolute)
    if (svgImportParent(command, page) !== parent || root.parent !== parent || containingPage(root) !== page || root.name !== command.name ||
        (absolute && root.layoutPositioning !== 'ABSOLUTE') ||
        !layoutMeasurementMatches(root, {...position, width, height}, ['x', 'y', 'width', 'height'])) {
      throw new Error('Figma 未确认 SVG 的图层位置或尺寸')
    }
    const vectorCount = vectorEditableCount(root, {attachment: true, recordCreation: true})
    content = {id: root.id, type: root.type, name: root.name, pageId: page.id, parentId: parent.id,
      width: root.width, height: root.height, assetId: asset.id, vectorCount}
  } catch (error) {
    if (root && !root.removed) {
      try { root.remove() } catch { /* Check rollback below. */ }
      if (!root.removed) throw new Error('SVG 导入失败且新图层无法清理，请先检查原稿')
    }
    throw error
  }

  let selectionRevisionAfter
  try { if (typeof figma.commitUndo === 'function') figma.commitUndo() }
  catch { /* The verified layer still exists if the undo checkpoint fails. */ }
  try {
    if (svgImportParent(command, page) === parent) {
      const snapshot = selectionSnapshot({documentChanged: true})
      if (snapshot.revision === command.selectionRevision + 1) selectionRevisionAfter = snapshot.revision
      figma.ui.postMessage({type: 'selection-snapshot', snapshot})
    }
  } catch { /* Preserve the verified receipt if the editor or selection has changed. */ }
  return resultFor(command, {
    ok: true, nodeId: content.id, pageId: content.pageId, selectionRevision: command.selectionRevision,
    ...(selectionRevisionAfter !== undefined && {selectionRevisionAfter}),
    changedNodeIds: [content.id],
    data: {format: 'SVG_IMPORT', encoding: 'json', mimeType: 'application/json', nodeId: content.id, content},
  })
}

function readLayoutReceipt(nodes, specs, parent, imageHashes, rootSpec) {
  const ids = new Set()
  const verifyAssets = imageHashes.size > 0 || specs.some(spec => spec.vectorId)
  return nodes.map((node, index) => {
    const { id, name, type, clipsContent, width, height } = node
    const spec = specs[index]
    const receipt = { id, name, type, ...(spec.clipsContent !== undefined && { clipsContent, width, height }) }
    if (!verifyAssets) return receipt
    const actualParent = node.parent
    const expectedParent = index === 0 ? parent : nodes[spec.parentIndex]
    if (!id || ids.has(id) || node.removed || actualParent?.id !== expectedParent.id || name !== spec.name || type !== spec.type) {
      throw new Error('Figma 图层或父级回读与网页素材布局不匹配')
    }
    ids.add(id)
    receipt.parentId = actualParent.id
    if (spec.imageId) {
      const fills = node.fills
      const paint = Array.isArray(fills) && fills.length === 1 ? fills[0] : null
      if (!paint || paint.type !== 'IMAGE' || !paint.imageHash || paint.imageHash !== imageHashes.get(spec.imageId) ||
          paint.scaleMode !== spec.imageScaleMode) throw new Error('Figma 未应用网页图片填充')
      Object.assign(receipt, { imageId: spec.imageId, imageHash: paint.imageHash, imageScaleMode: paint.scaleMode })
    }
    if (spec.vectorId) {
      if (!Array.isArray(node.fills) || node.fills.length ||
        !layoutMeasurementMatches(node, index === 0 ? rootSpec : spec, ['x', 'y', 'width', 'height'])) {
        throw new Error('Figma 未确认网页 SVG 的几何或透明画框')
      }
      Object.assign(receipt, {vectorId: spec.vectorId, vectorNodeCount: vectorEditableCount(node), width, height})
    }
    return receipt
  })
}

async function applyCreateLayout(command) {
  const page = figma.currentPage
  layoutParent(command, page)
  validateLayoutNodes(command.nodes)
  const specs = command.nodes
  const imageAssets = validateLayoutImages(specs, command.imageAssets)
  const fonts = new Map()
  for (const spec of specs) {
    const weight = spec.fontWeight ?? 'regular'
    if (spec.type === 'TEXT' && !fonts.has(weight)) fonts.set(weight, await loadLayoutFont(weight))
  }
  assertBridgeBinding(command)
  const parent = layoutParent(command, page)
  const rootSpec = command.placement === 'after-content' && parent === page
    ? {...specs[0], x: page.children.reduce((right, child) => {
      const bounds = child.absoluteBoundingBox
      return bounds ? Math.max(right, bounds.x + bounds.width + 80) : right
    }, 0)}
    : specs[0]
  const nodes = []
  let staging, receiptNodes
  try {
    // Complete the entire tree before attaching anything to the selected frame.
    staging = figma.createFrame()
    recordBridgeActivity(staging, {created: true})
    staging.visible = false
    const imageHashes = new Map()
    for (const asset of imageAssets) {
      const image = figma.createImage(asset.bytes)
      if (typeof image?.hash !== 'string' || !image.hash.trim()) throw new Error('Figma 未创建有效的图片资产')
      imageHashes.set(asset.id, image.hash)
    }
    for (const spec of specs) {
      let node
      if (spec.vectorId) node = figma.createNodeFromSvg(spec.vectorSvg)
      else if (spec.type === 'FRAME') node = figma.createFrame()
      else if (spec.type === 'RECTANGLE') node = figma.createRectangle()
      else node = figma.createText()
      if (!node) throw new Error('Figma 未返回新图层')
      nodes.push(node)
      if (spec.vectorId) vectorEditableCount(node, {recordCreation: true})
      else recordBridgeActivity(node, {created: true})
      configureLayoutNode(node, spec, spec.type === 'TEXT' ? fonts.get(spec.fontWeight ?? 'regular') : undefined,
        imageHashes.get(spec.imageId))
      placeLayoutNode(node, nodes[spec.parentIndex] || staging, spec, Boolean(spec.vectorId))
    }
    placeLayoutNode(nodes[0], parent, rootSpec, true)
    receiptNodes = readLayoutReceipt(nodes, specs, parent, imageHashes, rootSpec)
    staging.remove()
    staging = undefined
    if (typeof figma.commitUndo === 'function') figma.commitUndo()
  } catch (error) {
    const cleanup = staging ? [staging, ...nodes] : nodes
    let cleanupFailed = false
    for (const node of cleanup.reverse()) {
      try { node.remove() } catch { cleanupFailed = true }
    }
    if (cleanupFailed && cleanup.some(node => !node.removed)) throw new Error('布局创建失败，部分图层无法清理，请检查画布')
    throw error
  }

  const root = nodes[0]
  // The write is committed; selection and zoom are presentation steps.
  try {
    page.selection = [root]
    publishSelection({documentChanged: true})
    figma.viewport.scrollAndZoomIntoView([root])
  } catch { /* Preserve the actual write receipt if the editor is closing. */ }
  return resultFor(command, {
    ok: true,
    nodeId: root.id,
    changedNodeIds: nodes.map(node => node.id),
    summary: `已在 Figma 创建「${root.name}」`,
    data: {
      format: 'CONTEXT',
      mimeType: 'application/json',
      encoding: 'json',
      content: { nodes: receiptNodes },
    },
  })
}

const ANNOTATION_PREVIEW_LIMIT = 20
const ANNOTATION_LABEL_LIMIT = 500

function supportsAnnotations(node) {
  try {
    return 'annotations' in node && Array.isArray(node.annotations)
  } catch {
    return false
  }
}

function annotationSelection(command) {
  assertWriteRevision(command)
  const page = figma.currentPage
  const [source] = page.selection
  if (page.id !== command.pageId || page.selection.length !== 1 || source?.id !== command.nodeId ||
      source.removed || containingPage(source) !== page) throw new Error('请重新选择当前页面唯一的标注图层')
  if (!supportsAnnotations(source)) throw new Error('当前图层或 Figma 文件不提供原生标注能力')
  return {page, source}
}

function annotationFingerprint(annotation) {
  return JSON.stringify([
    annotation.label || '',
    annotation.labelMarkdown || '',
    annotation.categoryId || '',
    (annotation.properties || []).map(property => property.type).sort(),
  ])
}

function annotationPreview(annotation) {
  return {
    label: typeof annotation.label === 'string' ? annotation.label.slice(0, ANNOTATION_LABEL_LIMIT) : '',
    labelMarkdown: typeof annotation.labelMarkdown === 'string' ? annotation.labelMarkdown.slice(0, ANNOTATION_LABEL_LIMIT) : '',
    categoryId: typeof annotation.categoryId === 'string' ? annotation.categoryId.slice(0, 256) : '',
    propertyCount: annotation.properties?.length || 0,
  }
}

function annotationReceipt(command, source, page, notes, extra) {
  const annotations = notes.slice(0, ANNOTATION_PREVIEW_LIMIT).map(annotationPreview)
  const trimmed = notes.slice(0, ANNOTATION_PREVIEW_LIMIT).some(note =>
    note.label?.length > ANNOTATION_LABEL_LIMIT || note.labelMarkdown?.length > ANNOTATION_LABEL_LIMIT)
  return resultFor(command, {
    ok: true,
    nodeId: source.id,
    changedNodeIds: extra?.changed ? [source.id] : [],
    data: {
      format: 'ANNOTATIONS', mimeType: 'application/json', encoding: 'json',
      content: {
        source: {id: source.id, name: String(source.name || source.type).slice(0, 200), type: source.type},
        pageId: page.id,
        annotations,
        total: notes.length,
        truncated: notes.length !== annotations.length || trimmed === true,
        ...extra,
      },
    },
  })
}

function readAnnotations(command) {
  const {page, source} = annotationSelection(command)
  return annotationReceipt(command, source, page, source.annotations)
}

function appendAnnotation(command) {
  const {page, source} = annotationSelection(command)
  if (source.locked) throw new Error('图层已锁定，请在 Figma 解锁后再添加标注')
  const label = typeof command.label === 'string' ? command.label.replace(/\r\n?/g, '\n').trim() : ''
  if (!label || label.length > ANNOTATION_LABEL_LIMIT || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(label)) {
    throw new Error('请输入不超过 500 字符的纯文本标注')
  }

  const before = source.annotations.slice()
  const existing = before.find(note => note.label === label)
  if (existing) {
    return annotationReceipt(command, source, page, before, {annotation: annotationPreview(existing), changed: false})
  }

  // The setter replaces the entire array. Pass the native entries through so
  // existing notes retain categories, formatting and pinned properties.
  const counts = new Map()
  for (const note of before) {
    const key = annotationFingerprint(note)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  try {
    recordBridgeActivity(source, {properties: ['annotations']})
    source.annotations = [...before, {label}]
  } catch {
    throw new Error('Figma 未能添加原生标注，请检查文件编辑权限及席位是否支持标注')
  }
  const saved = source.annotations
  if (!Array.isArray(saved)) {
    throw new Error('Figma 回读未能确认标注已完整保存，请在原稿核对后再试')
  }
  const added = []
  for (const note of saved) {
    const key = annotationFingerprint(note), count = counts.get(key) || 0
    if (count > 0) counts.set(key, count - 1)
    else added.push(note)
  }
  if (saved.length !== before.length + 1 || added.length !== 1 || added[0].label !== label ||
      [...counts.values()].some(Boolean)) {
    throw new Error('Figma 回读未能确认标注已完整保存，请在原稿核对后再试')
  }
  // Keep the verified receipt if the current viewport or plugin is closing.
  try {
    if (typeof figma.commitUndo === 'function') figma.commitUndo()
    if (figma.currentPage === page && page.selection.length === 1 && page.selection[0] === source &&
        selectionRevision === command.selectionRevision) publishSelection({documentChanged: true})
  } catch { /* The annotation was independently read back above. */ }
  return annotationReceipt(command, source, page, saved, {annotation: annotationPreview(added[0]), changed: true})
}

function supportsNativeMotion(node) {
  return figma.editorType === 'figma' && nativeMotion?.supports(node) === true
}

function executeMotionCommand(command) {
  // Refresh even if Figma has not delivered its latest selection event.
  selectionSnapshot()
  assertWriteRevision(command)
  const page = figma.currentPage
  const [source] = page.selection
  if (page.id !== command.pageId || page.selection.length !== 1 || source?.id !== command.nodeId ||
      source.removed || containingPage(source) !== page || (command.expectedType && source.type !== command.expectedType)) {
    throw new Error('请重新选择当前页面唯一的动效图层')
  }
  const applying = command.type === 'apply-motion'
  if (applying ? !Array.isArray(command.preset) || !command.preset.length || typeof command.expected !== 'string' || !command.expected
    : command.preset !== undefined || command.expected !== undefined) {
    throw new Error('Figma 动效命令缺少有效的预设或轨道版本')
  }
  const content = supportsNativeMotion(source)
    ? nativeMotion.execute(source, {pageId: page.id, preset: command.preset, expected: command.expected})
    : {status: 'unavailable'}
  const applied = applying && content.status === 'ready' && content.applied === true
  let selectionRevisionAfter
  if (applied) {
    // The runtime has already read back its native tracks. An undo or an
    // editor lifecycle failure must not cause another attempt at this write.
    try {
      if (typeof figma.commitUndo === 'function') figma.commitUndo()
      if (figma.currentPage === page && page.selection.length === 1 && page.selection[0] === source) {
        const snapshot = selectionSnapshot()
        selectionRevisionAfter = snapshot.revision
        figma.ui.postMessage({type: 'selection-snapshot', snapshot})
      }
    } catch { /* Preserve the verified write receipt. */ }
  }
  return resultFor(command, {
    ok: true,
    nodeId: source.id,
    pageId: page.id,
    selectionRevision: command.selectionRevision,
    ...(selectionRevisionAfter !== undefined && {selectionRevisionAfter}),
    changedNodeIds: applied ? [source.id] : [],
    data: {mimeType: 'application/json', encoding: 'json', nodeId: source.id, content},
  })
}

async function explicitNode(command) {
  if (typeof command.nodeId !== 'string' || !command.nodeId) throw new Error('必须明确指定 nodeId')
  const node = await figma.getNodeByIdAsync(command.nodeId)
  if (!node || node.type === 'DOCUMENT' || node.type === 'PAGE') throw new Error('目标节点不存在或不是可操作图层')
  if (command.expectedType && node.type !== command.expectedType) throw new Error('节点类型已改变')
  return node
}

function authorshipGeometryRow(node, page, selected) {
  if (!node || node === page) return null
  let matches = !selected
  let current = node
  while (current && current.type !== 'PAGE' && current.type !== 'DOCUMENT') {
    if (current.removed || current.visible === false || current.opacity === 0) return null
    if (selected?.has(current.id)) matches = true
    current = current.parent
  }
  if (!matches || current !== page) return null
  const box = node.absoluteBoundingBox
  if (!box) return null
  const {x, y, width, height} = box
  const max = 1e9
  if (![x, y, width, height].every(Number.isFinite) || x < -max || y < -max || width < 0 || height < 0 ||
    x + width > max || y + height > max) return null
  const name = String(node.name || '').replace(/\0/g, '').trim().slice(0, 200) || node.type
  return {id: node.id, name, x, y, width, height}
}

async function readAuthorshipGeometry(command) {
  const limit = 120, maxAnchors = 80, maxAnchorScan = 1200
  if (!['page', 'selection'].includes(command.scope) || !Array.isArray(command.nodeIds) ||
    command.nodeIds.length > limit || command.nodeIds.some(id => !authorshipNodeId(id)) ||
    new Set(command.nodeIds).size !== command.nodeIds.length) throw new Error('AI 热区图层读取范围无效')
  const usesSelection = command.scope === 'selection'
  if (usesSelection && (!Array.isArray(command.selectionNodeIds) || !command.selectionNodeIds.length ||
    command.selectionNodeIds.length > 100 || command.selectionNodeIds.some(id => !authorshipNodeId(id)) ||
    new Set(command.selectionNodeIds).size !== command.selectionNodeIds.length)) throw new Error('AI 热区选区无效')
  const selected = usesSelection ? new Set(command.selectionNodeIds) : null
  function assertContext() {
    assertBridgeBinding(command)
    const page = figma.currentPage
    // Refresh the revision before and after async node reads, including when
    // Figma has not yet delivered the native selection event.
    const state = selectionSnapshot()
    if (page.id !== command.pageId || state.revision !== command.selectionRevision ||
      (selected && (state.selectionTruncated || page.selection.length !== selected.size ||
        page.selection.some(node => !selected.has(node.id))))) throw new Error('Figma 页面或选区已变化，请重新读取 AI 热区')
    return page
  }
  const originalPage = assertContext()
  const observation = command.includeActivity === true && activityObservation?.page === originalPage ? activityObservation : null
  if (observation) trimActivity(observation, Date.now())
  const activityIds = observation ? [...observation.ids.keys()].reverse() : []
  const ids = [...new Set([...command.nodeIds, ...activityIds])]
  const resolved = new Map(await Promise.all(ids.map(async id => [id, await figma.getNodeByIdAsync(id)])))
  const page = assertContext()
  const toGeometry = id => {
    const node = resolved.get(id)
    if (node?.id !== id) return []
    const row = authorshipGeometryRow(node, page, selected)
    return row ? [row] : []
  }
  const nodes = command.nodeIds.flatMap(toGeometry)
  const currentActivity = observation && observation === activityObservation ? observation : null
  if (currentActivity) trimActivity(currentActivity, Date.now())
  const activity = currentActivity ? activityIds.filter(id => currentActivity.ids.has(id)).flatMap(toGeometry) : []
  const candidates = usesSelection ? page.selection : page.children
  const anchors = []
  let truncated = candidates.length > maxAnchorScan || Boolean(currentActivity && currentActivity.truncatedUntil > Date.now())
  for (const candidate of candidates.slice(0, maxAnchorScan)) {
    const row = authorshipGeometryRow(candidate, page, selected)
    if (!row) continue
    if (anchors.length >= maxAnchors) {
      truncated = true
      break
    }
    anchors.push(row)
  }
  const rows = [...anchors, ...nodes, ...activity]
  let bounds = null
  if (rows.length) {
    const x = Math.min(...rows.map(row => row.x)), y = Math.min(...rows.map(row => row.y))
    const right = Math.max(...rows.map(row => row.x + row.width)), bottom = Math.max(...rows.map(row => row.y + row.height))
    bounds = {x, y, width: right - x, height: bottom - y}
  }
  const pageName = String(page.name || '').replace(/\0/g, '').trim().slice(0, 200) || 'Figma 页面'
  return resultFor(command, {ok: true, data: {format: 'AUTHORSHIP_GEOMETRY', mimeType: 'application/json', encoding: 'json',
    content: {pageId: page.id, pageName, bounds, anchors, nodes, truncated, ...(observation && {activity})},
  }})
}

function readAuthorshipViewport(command) {
  if (figma.currentPage.id !== command.pageId) throw new Error('Figma 当前页面已变化，请重新读取视口')
  if (typeof figma.ui.getPosition !== 'function') throw new Error('当前 Figma 插件未提供视口定位')
  const position = figma.ui.getPosition()
  const zoom = figma.viewport.zoom
  const box = figma.viewport.bounds
  const point = value => value && [value.x, value.y].every(number => Number.isFinite(number) && Math.abs(number) <= 1e9)
  if (!Number.isFinite(zoom) || zoom <= 0 || zoom > 1000 || !point(box) ||
    !Number.isFinite(box.width) || !Number.isFinite(box.height) || box.width <= 0 || box.height <= 0 ||
    box.x + box.width > 1e9 || box.y + box.height > 1e9 || !point(position?.windowSpace) || !point(position?.canvasSpace)) {
    throw new Error('Figma 当前没有可用的视口坐标')
  }
  assertBridgeBinding(command)
  if (figma.currentPage.id !== command.pageId) throw new Error('Figma 当前页面已变化，请重新读取视口')
  return resultFor(command, {ok: true, data: {format: 'AUTHORSHIP_VIEWPORT', mimeType: 'application/json', encoding: 'json', content: {
    pageId: command.pageId,
    zoom,
    bounds: {x: box.x, y: box.y, width: box.width, height: box.height},
    windowSpace: {x: position.windowSpace.x, y: position.windowSpace.y},
    canvasSpace: {x: position.canvasSpace.x, y: position.canvasSpace.y},
    sampledAt: Date.now(),
  }}})
}

function utf8Length(text) {
  let length=0
  for(let index=0;index<text.length;index++){const code=text.charCodeAt(index);if(code<0x80)length++;else if(code<0x800)length+=2;else if(code>=0xd800&&code<=0xdbff&&index+1<text.length){length+=4;index++}else length+=3}
  return length
}
function exportLimit(value, maximum=3*1024*1024) {
  if (utf8Length(JSON.stringify(value)) > maximum) throw new Error('导出超过大小限制，请缩小选区')
  return value
}
async function exportNodeData(node, format) {
  if (typeof node.exportAsync !== 'function') throw new Error('当前节点不支持导出')
  if (format === 'JSON_REST_V1') return {nodeId:node.id,format,mimeType:'application/json',encoding:'json',content:exportLimit(await node.exportAsync({format}))}
  if (format === 'SVG') {
    const content = await node.exportAsync({format:'SVG_STRING'})
    if (typeof content !== 'string' || utf8Length(content) > 2*1024*1024) throw new Error('SVG 导出无效或超过 2 MB')
    return {nodeId:node.id,format,mimeType:'image/svg+xml',encoding:'utf-8',content}
  }
  if (format !== 'PNG') throw new Error('不支持的导出格式')
  const bytes = await node.exportAsync({format:'PNG',constraint:{type:'SCALE',value:1}})
  if (bytes.length > 2*1024*1024) throw new Error('PNG 超过 2 MB，请选择较小图层')
  return {nodeId:node.id,format,mimeType:'image/png',encoding:'base64',content:figma.base64Encode(bytes)}
}
async function exportM0Schema(root) {
  let count=0
  const imageMap={},notes=[]
  const rgba=paint=>{const c=paint.color;return 'rgba('+Math.round(c.r*255)+','+Math.round(c.g*255)+','+Math.round(c.b*255)+','+(paint.opacity===undefined?1:paint.opacity)+')'}
  async function convert(node,isRoot,depth) {
    if (++count>1000 || depth>50) throw new Error('Schema 导出最多 1000 个节点 / 50 层')
    const fills=Array.isArray(node.fills)?node.fills.filter(p=>p.visible!==false):[]
    const complex=fills.some(p=>p.type!=='SOLID') || fills.length>1 || (node.effects&&node.effects.some(e=>e.visible!==false)) || Math.abs(Number(node.rotation)||0)>0.01 || ['VECTOR','BOOLEAN_OPERATION','STAR','POLYGON','LINE'].includes(node.type) || node.type==='TEXT'&&(isMixed(node.fontName)||isMixed(node.fontSize)||isMixed(node.fills))
    const styles={width:node.width+'px',height:node.height+'px',opacity:node.opacity===undefined?1:node.opacity}
    if(!isRoot)Object.assign(styles,{position:'absolute',left:node.x+'px',top:node.y+'px'})
    const base={id:node.id,nodeType:'view',name:node.name,uniqueStyleName:'figmaLayer'+count,styles,props:[],children:[]}
    if(complex) {
      const data=await exportNodeData(node,'PNG'),imageId='figma-'+node.id.replace(/[^a-zA-Z0-9_-]/g,'-')
      imageMap[imageId]={fileName:imageId+'.png',dataURL:'data:image/png;base64,'+data.content}
      styles.opacity=1
      base.nodeType='image';base.imageId=imageId;notes.push('图层 '+node.name+' 的复杂外观已由真实 Figma PNG 导出保留；该子树作为图片。');return base
    }
    if(fills[0])styles[node.type==='TEXT'?'color':'backgroundColor']=rgba(fills[0])
    else if(node.type!=='TEXT')styles.backgroundColor='transparent'
    if(typeof node.cornerRadius==='number')styles.borderRadius=node.cornerRadius+'px'
    if(node.type==='ELLIPSE')styles.borderRadius=Math.max(node.width,node.height)/2+'px'
    if(node.clipsContent)styles.overflow='hidden'
    if(Array.isArray(node.strokes)&&node.strokes[0]&&node.strokes[0].type==='SOLID'&&typeof node.strokeWeight==='number')Object.assign(styles,{borderColor:rgba(node.strokes[0]),borderWidth:node.strokeWeight+'px',borderStyle:'solid'})
    if(node.type==='TEXT') {
      base.nodeType='text';base.characters=node.characters;styles.fontSize=node.fontSize+'px';styles.fontFamily=node.fontName.family
      styles.fontWeight=/bold/i.test(node.fontName.style)?'700':'400';styles.textAlign=String(node.textAlignHorizontal||'LEFT').toLowerCase()
      if(node.lineHeight&&node.lineHeight.unit==='PIXELS')styles.lineHeight=node.lineHeight.value+'px'
      if(node.letterSpacing&&node.letterSpacing.unit==='PIXELS')styles.letterSpacing=node.letterSpacing.value+'px'
    }
    for(const child of node.children||[])if(child.visible!==false)base.children.push(await convert(child,false,depth+1))
    return base
  }
  const nodeTree=await convert(root,true,0)
  return exportLimit({nodeTree,imageMap,componentsMap:{},metadata:{source:'paired-figma-plugin',fileKey:currentFileKey(),nodeId:root.id,notes,layout:'Captured absolute positions; no live Figma component binding.'}})
}
async function applyCommand(command) {
  assertBridgeBinding(command)
  if(command.type==='read-context') {
    const snapshot=selectionSnapshot();figma.ui.postMessage({type:'selection-snapshot',snapshot})
    return resultFor(command,{ok:true,data:{format:'CONTEXT',mimeType:'application/json',encoding:'json',content:snapshot}})
  }
  if(['get-node','export-node','export-schema','select-node'].includes(command.type)) {
    const node=await explicitNode(command)
    if(command.type==='select-node') {
      await revealNodesOnCurrentPage([node])
      if(figma.currentPage.selection.length!==1||figma.currentPage.selection[0]?.id!==node.id)
        throw new Error('Figma 未能选择此图层')
      figma.viewport.scrollAndZoomIntoView([node])
      publishSelection()
      return resultFor(command,{ok:true,nodeId:node.id,data:{format:'CONTEXT',mimeType:'application/json',encoding:'json',content:{selectedNodeId:node.id}}})
    }
    const data=command.type==='export-schema'?await exportM0Schema(node):await exportNodeData(node,command.type==='get-node'?'JSON_REST_V1':command.format)
    return resultFor(command,{ok:true,nodeId:node.id,data})
  }
  if(command.type==='patch-nodes')return applyPatchCommand(command)
  if(command.type==='replace-image-fill')return replaceImageFill(command)
  if(command.type==='import-svg')return importSvgAttachment(command)
  if(command.type==='create-layout')return applyCreateLayout(command)
  if(command.type==='get-prototype-links')return readPrototypeLinks(command)
  if(command.type==='set-prototype-link')return writePrototypeLink(command)
  if(command.type==='get-annotations')return readAnnotations(command)
  if(command.type==='append-annotation')return appendAnnotation(command)
  if(command.type==='get-motion'||command.type==='apply-motion')return executeMotionCommand(command)
  if(command.type==='get-authorship-geometry')return readAuthorshipGeometry(command)
  if(command.type==='get-authorship-viewport')return readAuthorshipViewport(command)
  if(!['create-frame','create-text'].includes(command.type))throw new Error('不支持的桥接命令')
  assertWriteRevision(command)
  const parent=command.parentId?await figma.getNodeByIdAsync(command.parentId):figma.currentPage
  if(!parent||typeof parent.appendChild!=='function')throw new Error('父容器不存在')
  const font=command.type==='create-text'?await ensureFont():null
  assertWriteRevision(command)
  const node=command.type==='create-frame'?figma.createFrame():figma.createText()
  recordBridgeActivity(node, {created: true})
  try {
    if(font){node.fontName=font;node.characters=command.characters;node.fontSize=command.fontSize||16}
    else node.resize(command.width,command.height)
    node.name=command.name||'Astrix '+node.type;node.x=command.x||0;node.y=command.y||0
    if(command.fills&&command.fills.length)node.fills=solidPaints(command.fills)
    parent.appendChild(node);figma.currentPage.selection=[node];figma.viewport.scrollAndZoomIntoView([node])
    if(typeof figma.commitUndo==='function')figma.commitUndo()
    publishSelection({documentChanged: true});return resultFor(command,{ok:true,nodeId:node.id,changedNodeIds:[node.id]})
  }catch(error){try{node.remove()}catch{}throw error}
}

async function executeCommand(command, connectionId = 'legacy') {
  assertBridgeBinding(command)
  const commandId = command && typeof command.id === 'string' ? command.id : ''
  const cacheKey = connectionId + '\0' + commandId
  if (commandId && processedResults.has(cacheKey)) {
    return processedResults.get(cacheKey)
  }
  if (commandId && processingCommands.has(cacheKey)) {
    return processingCommands.get(cacheKey)
  }

  const execution = (async () => {
    let result
    try {
      result = await applyCommand(command)
    } catch (error) {
      result = resultFor(command || { id: commandId }, {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    if (commandId) {
      processedResults.set(cacheKey, result)
      if (processedResults.size > 100) {
        const oldestId = processedResults.keys().next().value
        processedResults.delete(oldestId)
      }
    }
    return result
  })()

  if (commandId) processingCommands.set(cacheKey, execution)
  try {
    return await execution
  } finally {
    if (commandId) processingCommands.delete(cacheKey)
  }
}

figma.ui.onmessage = async (msg) => {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'ui-ready') {
    const state = await pairingState()
    figma.ui.postMessage({type:'bridge-ready',credentials:null,pairings:state})
    publishSelection()
    return
  }
  if (msg.type === 'save-pairing') {
    const value = storedPairing(msg.credentials, msg.endpoint)
    if (value && value.fileKey === currentFileKey() && value.sessionId === BRIDGE_SESSION_ID) {
      try { await updatePairings(endpoints => { endpoints[value.base] = value }) }
      catch { figma.ui.postMessage({type:'pairing-storage-error',endpoint:value.base}) }
    }
    return
  }
  if (msg.type === 'clear-pairing') {
    const endpoint = msg.endpoint === undefined ? null : pairingEndpoint(msg.endpoint)
    if (msg.endpoint !== undefined && !endpoint) return
    try {
      await updatePairings(endpoints => {
        if (endpoint) delete endpoints[endpoint]
        else for (const key of Object.keys(endpoints)) delete endpoints[key]
      })
      if (!endpoint) await figma.clientStorage.deleteAsync(M0_PAIRING_KEY)
    } catch { figma.ui.postMessage({type:'pairing-storage-error',endpoint}) }
    return
  }
  if (msg.type === 'cancel-connection') {
    const endpoint = pairingEndpoint(msg.connectionId)
    if (endpoint) connectionEpochs.set(endpoint, (connectionEpochs.get(endpoint) || 0) + 1)
    return
  }

  if (msg.type === 'apply-commands') {
    const connectionId = msg.connectionId === undefined ? 'legacy' : pairingEndpoint(msg.connectionId)
    if (!connectionId || !Array.isArray(msg.commands) || msg.commands.length > 10) return
    if (connectionId !== 'legacy' && (typeof msg.dispatchId !== 'string' || msg.dispatchId.length > 160)) return
    const epoch = connectionEpochs.get(connectionId) || 0
    // Serialize scene mutations from both services. A disconnect cancels work
    // that has not started; an already executed Plugin API call is not undone.
    const operation = bridgeExecutions.catch(() => {}).then(async () => {
      const results = []
      for (const command of msg.commands) {
        if ((connectionEpochs.get(connectionId) || 0) !== epoch) break
        try { results.push(await executeCommand(command, connectionId)) }
        catch (error) { results.push(resultFor(command||{}, {ok:false,message:String(error.message||error)})) }
      }
      figma.ui.postMessage({type:'ack-results',results,...(connectionId!=='legacy'?{connectionId,dispatchId:msg.dispatchId}:{})})
    })
    bridgeExecutions = operation
    await operation
  }
}

figma.on('selectionchange', () => publishSelection())
function onActivityPageChange() {
  bindActivityPage()
  publishSelection()
}
function closeActivity() {
  activityClosed = true
  detachActivityPage()
  figma.off?.('currentpagechange', onActivityPageChange)
  figma.off?.('close', closeActivity)
}
figma.on('currentpagechange', onActivityPageChange)
figma.on('close', closeActivity)
bindActivityPage()

// The UI also sends ui-ready; this initial publish covers hosts that finish
// loading the plugin UI synchronously.
setTimeout(publishSelection, 0)
