import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import syncFS from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { ARCHIVE, INFO, RECEIPT, LOCAL_BUNDLE_ID, launcherPlan, patchDefaultAppEntry, hasProjectBinding, asarHeaderHash, launcherInfo, launcherContext, ensureLocalLauncher, inspectLocalLauncher, startLocalLauncher, launcherOpenCommand } from '../scripts/local-launcher.mjs'

const hash = text => crypto.createHash('sha256').update(text).digest('hex')
const originalEntry = 'const argv = process.argv.slice(1);\nglobalThis.chosen = argv[0];'
const fakeAsar = {
  getRawHeader(file) { const { main } = JSON.parse(syncFS.readFileSync(file, 'utf8')); return { headerString: JSON.stringify({ files: { 'main.js': { size: Buffer.byteLength(main), integrity: hash(main) } } }) } },
  extractFile(file, name) { assert.equal(name, 'main.js'); return Buffer.from(JSON.parse(syncFS.readFileSync(file, 'utf8')).main) },
  extractAll(file, target) { syncFS.mkdirSync(target, { recursive: true }); syncFS.writeFileSync(path.join(target, 'main.js'), this.extractFile(file, 'main.js')) },
  async createPackage(folder, archive) { await fs.writeFile(archive, JSON.stringify({ main: await fs.readFile(path.join(folder, 'main.js'), 'utf8') })) },
}

async function fixture(t, version = '0.7.15') {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'astrix-launcher-'))
  t.after(() => fs.rm(temporary, { recursive: true, force: true }))
  const client = path.join(temporary, '工程 with spaces'), runtime = path.join(client, 'node_modules/electron/dist/Electron.app')
  await fs.mkdir(path.join(runtime, 'Contents/Resources'), { recursive: true })
  await fs.mkdir(path.join(runtime, 'Contents/MacOS'), { recursive: true })
  await fs.mkdir(path.join(runtime, 'Contents/Frameworks/Electron Framework.framework/Versions/A'), { recursive: true })
  await fs.mkdir(path.join(client, 'build'))
  await fs.mkdir(path.join(client, '.local-data'))
  await fs.writeFile(path.join(client, '.local-data/private.json'), 'private fixture state')
  await fs.writeFile(path.join(client, 'package.json'), JSON.stringify({ version }))
  await fs.writeFile(path.join(client, 'build/astrix.icns'), 'fixture icon')
  await fs.writeFile(path.join(runtime, ARCHIVE), JSON.stringify({ main: originalEntry }))
  await fs.writeFile(path.join(runtime, 'Contents/MacOS/Electron'), 'fixture executable')
  await fs.writeFile(path.join(runtime, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'), 'fixture framework')
  const info = { CFBundleExecutable: 'Electron', CFBundleIdentifier: 'com.github.Electron', CFBundleVersion: '40.0.0', ElectronAsarIntegrity: { 'Resources/default_app.asar': { algorithm: 'SHA256', hash: asarHeaderHash(fakeAsar.getRawHeader(path.join(runtime, ARCHIVE)).headerString) } } }
  await fs.writeFile(path.join(runtime, INFO), JSON.stringify(info))
  const calls = { copied: [], signed: [] }
  const services = {
    asar: fakeAsar,
    readInfo: async app => JSON.parse(await fs.readFile(path.join(app, INFO), 'utf8')),
    writeInfo: async (app, value) => fs.writeFile(path.join(app, INFO), JSON.stringify(value)),
    copyApp: async (source, target) => { calls.copied.push({ source, target }); await fs.cp(source, target, { recursive: true }) },
    sign: async app => { calls.signed.push(app); await fs.writeFile(path.join(app, 'Contents/fixture-signature'), 'signed') },
    signatureValid: async app => fs.readFile(path.join(app, 'Contents/fixture-signature'), 'utf8').then(value => value === 'signed', () => false),
  }
  const context = () => launcherContext({ clientRoot: client, services })
  return { temporary, client, runtime, services, calls, context }
}

async function tree(root) {
  const result = {}
  async function visit(directory) { for (const item of await fs.readdir(directory, { withFileTypes: true })) { const file = path.join(directory, item.name); if (item.isDirectory()) await visit(file); else result[path.relative(root, file)] = hash(await fs.readFile(file)) } }
  await visit(root); return result
}

test('fixed project argv and cwd are inserted before parsing for Finder, Dock and extra arguments', () => {
  const project = '/tmp/工程 with spaces/客户端'
  const source = patchDefaultAppEntry(originalEntry, project)
  for (const argv of [['/Electron'], ['/Electron', '--inspect=0'], ['/Electron', '/another-project', '--legacy-ui']]) {
    const fakeProcess = { argv: [...argv], cwd: null, chdir(value) { this.cwd = value } }
    const context = { process: fakeProcess }; vm.runInNewContext(source, context)
    assert.equal(context.chosen, project); assert.equal(fakeProcess.cwd, project); assert.equal(fakeProcess.argv[1], project)
  }
  assert.equal(hasProjectBinding(source, project), true); assert.equal(hasProjectBinding(source, '/another-project'), false)
  assert.throws(() => patchDefaultAppEntry(source, project), /ambiguous/)
  assert.throws(() => patchDefaultAppEntry(originalEntry + originalEntry, project), /ambiguous/)
})

test('plan and integrity helpers keep the Electron executable basename and update only the copied header hash', () => {
  assert.throws(() => launcherPlan({ clientRoot: 'relative', version: '0.7.15' }))
  assert.throws(() => launcherPlan({ clientRoot: '/tmp/project', version: '../bad' }))
  const plan = launcherPlan({ clientRoot: '/tmp/project', version: '0.7.15' })
  const original = { CFBundleExecutable: 'Electron', ElectronAsarIntegrity: { 'Resources/default_app.asar': { algorithm: 'SHA256', hash: 'a'.repeat(64) } } }
  const info = launcherInfo(original, plan, asarHeaderHash('new header'))
  assert.equal(info.CFBundleExecutable, 'Electron'); assert.equal(info.CFBundleIdentifier, LOCAL_BUNDLE_ID)
  assert.equal(info.ElectronAsarIntegrity['Resources/default_app.asar'].hash, hash('new header'))
  assert.equal(original.ElectronAsarIntegrity['Resources/default_app.asar'].hash, 'a'.repeat(64))
  assert.throws(() => launcherInfo({ ...original, CFBundleExecutable: 'Astrix' }, plan, hash('header')))
})

test('isolated generation preserves the source runtime and user state, updates integrity, and reuses a matching receipt', async t => {
  const f = await fixture(t), before = await tree(f.runtime), context = await f.context()
  const result = await ensureLocalLauncher({ context })
  assert.equal(result.reused, false); assert.equal(f.calls.copied.length, 1)
  assert.deepEqual(await tree(f.runtime), before); assert.equal(await fs.readFile(path.join(f.client, '.local-data/private.json'), 'utf8'), 'private fixture state')
  const copied = await tree(result.app); assert.ok(!Object.keys(copied).some(name => name.includes('.local-data')))
  const receipt = JSON.parse(await fs.readFile(path.join(result.app, RECEIPT), 'utf8'))
  const info = await f.services.readInfo(result.app)
  assert.equal(info.ElectronAsarIntegrity['Resources/default_app.asar'].hash, receipt.asarHeaderHash)
  assert.equal((await inspectLocalLauncher(result.app, context)).reusable, true)
  assert.equal((await ensureLocalLauncher({ context })).reused, true); assert.equal(f.calls.copied.length, 1)
})

test('unknown applications and symlink destinations are never overwritten', async t => {
  const f = await fixture(t), context = await f.context(), destination = context.plan.destination
  await fs.mkdir(destination, { recursive: true }); await fs.writeFile(path.join(destination, 'unrelated.txt'), 'keep me')
  const before = await tree(destination)
  await assert.rejects(ensureLocalLauncher({ context }), /Refusing to replace/)
  assert.deepEqual(await tree(destination), before); assert.equal(f.calls.copied.length, 0)
  await fs.rm(destination, { recursive: true }); await fs.symlink(f.runtime, destination)
  await assert.rejects(ensureLocalLauncher({ context }), /Refusing to replace/); assert.equal(f.calls.copied.length, 0)
})

test('a signed legacy 0.7.14 launcher with the exact project binding upgrades without moving its old tag or runtime', async t => {
  const f = await fixture(t, '0.7.14'), oldContext = await f.context(), old = await ensureLocalLauncher({ context: oldContext })
  await fs.unlink(path.join(old.app, RECEIPT))
  await fs.writeFile(path.join(path.dirname(old.app), 'launcher.json'), JSON.stringify({ kind: 'local-development-launcher', bundleId: LOCAL_BUNDLE_ID, version: '0.7.14', project: oldContext.plan.clientRoot }))
  await fs.writeFile(path.join(f.client, 'package.json'), JSON.stringify({ version: '0.7.15' }))
  const context = await f.context(), result = await ensureLocalLauncher({ context })
  assert.equal(result.version, '0.7.15'); assert.equal(result.reused, false); assert.equal((await inspectLocalLauncher(result.app, context)).reusable, true)
})

test('runtime fingerprint changes rebuild a verified local launcher; a signing failure leaves the previous app intact', async t => {
  const f = await fixture(t), old = await ensureLocalLauncher({ context: await f.context() })
  await fs.writeFile(path.join(f.runtime, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'), 'new runtime fixture')
  assert.equal((await ensureLocalLauncher({ context: await f.context() })).reused, false)
  const before = await tree(old.app)
  await fs.writeFile(path.join(f.client, 'package.json'), JSON.stringify({ version: '0.7.16' }))
  const failing = await launcherContext({ clientRoot: f.client, services: { ...f.services, sign: async () => { throw Error('fixture signing failure') } } })
  await assert.rejects(ensureLocalLauncher({ context: failing }), /signing failure/)
  assert.deepEqual(await tree(old.app), before)
})

test('launch prefers a verified matching installed app and otherwise opens only the generated absolute bundle without arguments', async t => {
  const f = await fixture(t), context = await f.context(), generated = await ensureLocalLauncher({ context })
  const home = path.join(f.temporary, 'home'), installed = path.join(home, 'Applications/Astrix.app'), calls = []
  await fs.mkdir(path.dirname(installed), { recursive: true }); await fs.cp(generated.app, installed, { recursive: true })
  const run = (command, args) => calls.push({ command, args })
  assert.equal((await startLocalLauncher({ context, homeDirectory: home, run })).app, installed)
  assert.deepEqual(calls.at(-1), { command: '/usr/bin/open', args: [installed] })
  const info = await f.services.readInfo(installed); info.CFBundleVersion = 'old'; await f.services.writeInfo(installed, info)
  const before = await tree(installed)
  assert.equal((await startLocalLauncher({ context, homeDirectory: home, run })).app, generated.app)
  assert.deepEqual(calls.at(-1), { command: '/usr/bin/open', args: [generated.app] }); assert.deepEqual(await tree(installed), before)
  assert.throws(() => launcherOpenCommand('Electron.app')); assert.throws(() => launcherOpenCommand('/tmp/Electron.app'))
})
