import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { tmpdir } from 'node:os'
import vm from 'node:vm'
import test from 'node:test'

type ReceiveDesktopEvent = (type: string, payload: Record<string, unknown>) => void

// Run the complete authored page against an isolated real HTTP application.
// The DOM adapter observes state and clicks; it does not emulate live Figma.
async function fixture(context: { after: (fn: () => Promise<void>) => void }) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'astrix-figma-page-'))
  const { createWorkbenchApplication } = await import(new URL('../workbench/server/application.mjs', import.meta.url).href)
  let application: ReturnType<typeof createWorkbenchApplication>
  const server = createServer((req, res) => { void application.handle(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  application = createWorkbenchApplication({ port, surface: 'web', dataDir: path.join(temporary, 'data'), workspaceRoot: path.join(temporary, 'workspace') })
  context.after(async () => { await application.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(temporary, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${port}`
  const html = await readFile(new URL('../workbench/frontend-tools/figma-workspace.html', import.meta.url), 'utf8')
  const figmaTargets = await import(new URL('../workbench/frontend-tools/figma-file-path.mjs', import.meta.url).href)
  const script = (await readFile(new URL('../workbench/frontend-tools/figma-workspace.js', import.meta.url), 'utf8'))
    .replace(/^import \{[^\n]+\} from ['"]\.\/figma-file-path\.mjs['"];\n/m, '')
  const calls: string[] = []
  async function load(query = '', unavailable = false, native = false, hooks: {
    beforeFetch?: (url: string, options?: RequestInit) => Promise<void | Response>
    onShow?: (params: { url: string; projectId: string }) => Record<string, unknown> | void
    onMount?: (receive: ReceiveDesktopEvent) => void
  } = {}) {
    const elements = new Map<string, any>()
    for (const match of html.matchAll(/<[^>]+\bid="([^"]+)"[^>]*>/g)) {
      const tag = match[0]
      elements.set(match[1], { textContent: '', value: '', disabled: /\bdisabled\b/.test(tag), hidden: /\bhidden\b/.test(tag), dataset: {}, classList: { toggle() {} }, addEventListener() {}, replaceChildren() {}, showModal() { this.open = true }, close() { this.open = false }, getBoundingClientRect() { return { x: 0, y: 0, width: 900, height: 600 } } })
    }
    const listeners = new Map<string, Array<(event?: any) => void>>()
    const document = { hidden: false, activeElement: null, getElementById: (id: string) => elements.get(id), querySelector: () => null, querySelectorAll: (selector: string) => selector === 'dialog' ? [elements.get('pair-dialog'), elements.get('edit-dialog')] : [] }
    const sandbox: any = { document, URL, URLSearchParams, structuredClone, crypto, console, location: new URL(base + '/figma-workspace.html' + query), history: { replaceState() {} }, fetch: async (url: string, options?: RequestInit) => { calls.push(url); if (unavailable) return new Response(JSON.stringify({ error: '测试服务不可用' }), { status: 503 }); return await hooks.beforeFetch?.(url, options) || fetch(base + url, options) }, addEventListener: (name: string, fn: (event?: any) => void) => { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list) }, dispatchEvent() {}, CustomEvent: class {}, ResizeObserver: class { observe() {} }, Option: class { text: string; value: string; constructor(text: string, value: string) { this.text = text; this.value = value } }, setInterval() {}, setTimeout() {}, clearTimeout() {}, open() { throw Error('This test must not open Figma') } }
    const nativeCalls: string[] = []
    if (native) sandbox.m0LocalDesktop = { figmaHost: { available: async () => true, show: async (params: { url: string; projectId: string }) => { nativeCalls.push('show'); return hooks.onShow?.(params) || {} }, hide: async () => { nativeCalls.push('hide') }, updateBounds: async () => ({}), onStatus() {} } }
    sandbox.window = sandbox; sandbox.parent = sandbox
    Object.assign(sandbox, figmaTargets, { AbortController, AbortSignal })
    vm.runInNewContext(script, sandbox, { filename: 'figma-workspace.js' })
    const receive = (type: string, payload: Record<string, unknown>) => {
      const data = { source: 'm0-local-figma-parent', type, payload }
      const event = vm.runInNewContext('({ origin: location.origin, source: parent })', sandbox)
      for (const listener of listeners.get('message') || []) listener({ ...event, data })
    }
    hooks.onMount?.(receive)
    for (let count = 0; count < 100; count++) { if (sandbox.m0FigmaWorkspace.getStatus().phase !== 'loading') return { sandbox, elements, listeners, nativeCalls, receive }; await new Promise(resolve => setTimeout(resolve, 5)) }
    throw Error('Figma page did not finish initialization')
  }
  return { application, base, load, calls }
}

test('没有项目时显示选择入口并结束载入，不误报服务失败或启动原生宿主', async context => {
  const f = await fixture(context)
  const page = await f.load('', false, true)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'project-required')
  assert.equal(page.elements.get('choose-project').hidden, false)
  assert.equal(page.elements.get('host-status').textContent, '请先选择项目')
  assert.equal(page.elements.get('ai-status').textContent, '选择项目后读取 AI 权限')
  assert.equal(page.elements.get('connect-bridge').disabled, true)
  assert.equal(page.elements.get('open-file').disabled, true)
  assert.equal(f.calls.some(url => url.includes('/metadata') || url.includes('/__local/model')), false)
  for (const callback of page.listeners.get('message') || []) callback({ origin: f.base, source: page.sandbox, data: { source: 'm0-local-figma-parent', type: 'capabilities', payload: { nativeAvailable: true } } })
  for (const callback of page.listeners.get('visibilitychange') || []) callback()
  assert.equal(page.elements.get('host-status').textContent, '请先选择项目')
  assert.deepEqual(page.nativeCalls, [])
})

test('已有项目加载真实本地 metadata 与权限，并可通过页面生成 Bridge 配对码', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '临时页面测试' })
  const binding = await fetch(f.base + '/__local/figma/workspace?projectId=' + project.id, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://www.figma.com/design/PageFixture_123' }) })
  assert.equal(binding.status, 200)
  const page = await f.load('?projectId=' + project.id)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'ready')
  assert.equal(page.elements.get('connect-bridge').disabled, false)
  assert.equal(page.elements.get('bridge-base').value, f.base)
  assert.equal(page.elements.get('ai-status').textContent, '聊天写入未开启')
  await page.elements.get('create-pair').onclick()
  assert.match(page.elements.get('pair-code').textContent, /^[A-Z0-9-]{6,}$/)
})

test('画布在插件准备与聊天写入配置返回前即可打开', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '画布启动测试' })
  const url = 'https://www.figma.com/design/StartupFixture123'
  const binding = await fetch(f.base + '/__local/figma/workspace?projectId=' + project.id, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url })
  })
  assert.equal(binding.status, 200)

  let release = () => {}
  const allowSidecars = new Promise<void>(resolve => { release = resolve })
  const shown: Array<{ url: string; projectId: string }> = []
  const page = await f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async path => {
      if (path.startsWith('/__local/figma/metadata?') || path === '/__local/model') await allowSidecars
    },
    onShow: ({ url, projectId }) => { shown.push({ url, projectId }); release() }
  })
  assert.deepEqual(shown, [{ url, projectId: String(project.id) }])
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'ready')
  assert.equal(page.elements.get('ai-status').textContent, '聊天写入未开启')
})

test('真正的初始化错误保留错误状态并结束权限载入', async context => {
  const f = await fixture(context)
  const page = await f.load('', true)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'error')
  assert.equal(page.elements.get('host-status').textContent, '工作区初始化失败')
  assert.equal(page.elements.get('ai-status').textContent, '聊天写入状态不可用')
  assert.equal(page.elements.get('connect-bridge').disabled, true)
})

test('恢复期间新建的 Figma 界面只收到 ready 也能恢复', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '恢复中挂载的工作区' })
  const path = '/__local/figma/workspace?projectId=' + project.id
  let attempts = 0
  const page = await f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async url => {
      if (url === path && ++attempts === 1) return Response.json({ error: '后台正在恢复' }, { status: 503 })
    }
  })
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'error')

  const ready = vm.runInContext(`({ origin: location.origin, source: parent,
    data: { source: 'm0-local-figma-parent', type: 'service-status', payload: { state: 'ready' } } })`, page.sandbox)
  for (const listener of page.listeners.get('message') || []) { listener(ready); listener(ready) }
  for (let attempt = 0; attempt < 50 && page.sandbox.m0FigmaWorkspace.getStatus().phase !== 'ready'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(attempts, 2)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'ready')
  assert.equal(page.elements.get('open-file').disabled, false)
})

test('服务恢复后自动核对聊天写入设置', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '恢复写入设置' })
  let checks = 0
  const page = await f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async url => {
      if (url !== '/__local/model') return
      checks++
      return checks === 1
        ? Response.json({ error: '后台正在恢复' }, { status: 503 })
        : Response.json({ allowFigmaWriteTools: true })
    }
  })
  assert.equal(page.elements.get('ai-status').textContent, '聊天写入状态不可用')
  const getStatus = page.sandbox.m0FigmaWorkspace.getStatus
  page.receive('service-status', { state: 'ready' })
  for (let attempt = 0; attempt < 25 && !getStatus().aiWrite; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(checks, 2)
  assert.equal(getStatus().aiWrite, true)
  page.receive('service-status', { state: 'recovering' })
  assert.equal(getStatus().aiWrite, false)
})

test('已恢复的工作区忽略断线前迟到的写入设置', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '防止过期写入设置' })
  let resolvePrevious: (value: Response) => void = () => {}
  const previous = new Promise<Response>(resolve => { resolvePrevious = resolve })
  let checks = 0
  let receive: ReceiveDesktopEvent = () => {}
  const loading = f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async url => {
      if (url === '/__local/model') return ++checks === 1 ? previous : Response.json({ allowFigmaWriteTools: false })
    },
    onShow: () => {
      // Sidecar requests start synchronously before native availability settles.
      setImmediate(() => {
        receive('service-status', { state: 'recovering' })
        receive('service-status', { state: 'ready' })
        resolvePrevious(Response.json({ allowFigmaWriteTools: true }))
      })
    },
    onMount: mounted => { receive = mounted }
  })
  const page = await loading
  assert.equal(checks, 2)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().aiWrite, false)
  assert.equal(page.elements.get('ai-status').textContent, '聊天写入未开启')
})

test('ready 早于初次工作区请求失败时重新读取绑定', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '恢复初次加载' })
  let resolvePrevious: (value: Response) => void = () => {}
  const previous = new Promise<Response>(resolve => { resolvePrevious = resolve })
  let reads = 0
  const page = await f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async url => {
      if (url.startsWith('/__local/figma/workspace?') && ++reads === 1) return previous
    },
    onMount: receive => {
      receive('service-status', { state: 'recovering' })
      receive('service-status', { state: 'ready' })
      resolvePrevious(Response.json({ error: '首次连接已中断' }, { status: 503 }))
    }
  })
  assert.equal(reads, 2)
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().phase, 'ready')
  assert.equal(page.elements.get('open-file').disabled, false)
})

test('后台恢复后只保存画布最后确认的文件', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '恢复画布绑定' })
  const original = 'https://www.figma.com/design/OriginalCanvas',
    intervening = 'https://www.figma.com/design/SkippedCanvas',
    latest = 'https://www.figma.com/design/LatestCanvas'
  const url = '/__local/figma/workspace?projectId=' + project.id
  const initial = await fetch(f.base + url, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: original })
  })
  assert.equal(initial.status, 200)
  let connected = true
  const puts: string[] = []
  const page = await f.load('?projectId=' + project.id, false, true, {
    beforeFetch: async (path, options) => {
      if (path !== url || options?.method !== 'PUT') return
      puts.push(JSON.parse(String(options.body)).url)
      if (!connected) return Response.json({ error: '后台正在恢复' }, { status: 503 })
    }
  })
  connected = false
  page.receive('service-status', { state: 'recovering' })
  for (const target of [intervening, latest]) {
    page.receive('host-status', { url: target, fileKey: target.split('/').at(-1), projectId: project.id })
  }
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().url, latest)
  await new Promise(resolve => setImmediate(resolve))
  connected = true
  page.receive('service-status', { state: 'ready' })
  for (let attempt = 0; attempt < 25; attempt++) {
    const workspace = await fetch(f.base + url).then(result => result.json())
    if (workspace.url === latest) {
      assert.deepEqual(puts, [latest])
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('恢复后未保存当前已确认的画布绑定')
})

test('取消原生切稿后恢复原稿件和保存绑定', async context => {
  const f = await fixture(context)
  const project = f.application.api.createProject({ projectName: '保留原稿测试' })
  const original = 'https://www.figma.com/design/OriginalTestFile', next = 'https://www.figma.com/design/ReplacementTestFile'
  const path = '/__local/figma/workspace?projectId=' + project.id
  const binding = await fetch(f.base + path, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: original })
  })
  assert.equal(binding.status, 200)

  const page = await f.load('?projectId=' + project.id, false, true, {
    onShow: ({ url, projectId }) => ({ url: original, projectId, fileKey: 'OriginalTestFile', loading: false,
      visible: true, canceledNavigation: url === next, title: '原稿件' })
  })
  page.elements.get('file-url').value = next
  page.sandbox.document.activeElement = page.elements.get('file-url')
  await page.elements.get('open-form').onsubmit({ preventDefault() {} })
  assert.equal(page.sandbox.m0FigmaWorkspace.getStatus().fileKey, 'OriginalTestFile')
  assert.equal(page.elements.get('file-url').value, original)
  assert.match(page.elements.get('host-status').textContent, /原稿件/)
  for (let attempt = 0; attempt < 25; attempt++) {
    const workspace = await fetch(f.base + path).then(result => result.json())
    if (workspace.url === original) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('恢复画布后没有保存原稿件绑定')
})
