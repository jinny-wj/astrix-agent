import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'

export const LOCAL_BUNDLE_ID = 'com.wj.astrix.localdev'
export const ARCHIVE = 'Contents/Resources/default_app.asar'
export const INFO = 'Contents/Info.plist'
export const RECEIPT = 'Contents/Resources/astrix-local-launcher.json'
const INTEGRITY_KEY = 'Resources/default_app.asar'
const ARGUMENT_MARKER = 'const argv = process.argv.slice(1);'
const BINDING_MARKER = '// Local-only Astrix development entry: always supply the real project.'
const runtimeFiles = [ARCHIVE, INFO, 'Contents/MacOS/Electron', 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework']
const defaultClient = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')

export function launcherPlan({ clientRoot, version }) {
  if (!path.isAbsolute(clientRoot) || /[\u0000-\u001f]/.test(clientRoot)) throw Error('Launcher needs an absolute project directory')
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error('Invalid application version')
  return { clientRoot: path.resolve(clientRoot), version, bundleId: LOCAL_BUNDLE_ID, destination: path.join(clientRoot, 'release/local-launcher/Astrix.app') }
}

export function projectBinding(clientRoot) {
  return BINDING_MARKER + '\nprocess.argv.splice(1, 0, ' + JSON.stringify(clientRoot) + ');\nprocess.chdir(' + JSON.stringify(clientRoot) + ');\n' + ARGUMENT_MARKER
}

export function patchDefaultAppEntry(source, clientRoot) {
  if (source.split(ARGUMENT_MARKER).length !== 2 || source.includes(BINDING_MARKER)) throw Error('Electron default entry changed; refusing an ambiguous patch')
  return source.replace(ARGUMENT_MARKER, projectBinding(clientRoot))
}

export function hasProjectBinding(source, clientRoot) {
  return source.split(ARGUMENT_MARKER).length === 2 && source.split(BINDING_MARKER).length === 2 && source.includes(projectBinding(clientRoot))
}

export function asarHeaderHash(headerString) {
  if (typeof headerString !== 'string') throw Error('ASAR raw header is missing')
  return sha256(headerString)
}

export function launcherInfo(original, plan, headerHash) {
  if (original.CFBundleExecutable !== 'Electron' || original.ElectronAsarIntegrity?.[INTEGRITY_KEY]?.algorithm !== 'SHA256' || !/^[a-f0-9]{64}$/.test(headerHash)) throw Error('Unexpected Electron executable or ASAR integrity metadata')
  return { ...original, CFBundleName: 'Astrix', CFBundleDisplayName: 'Astrix', CFBundleIdentifier: LOCAL_BUNDLE_ID, CFBundleShortVersionString: plan.version, CFBundleVersion: plan.version, CFBundleIconFile: 'astrix.icns', ElectronAsarIntegrity: { ...original.ElectronAsarIntegrity, [INTEGRITY_KEY]: { ...original.ElectronAsarIntegrity[INTEGRITY_KEY], hash: headerHash } } }
}

export function receiptMatches(receipt, plan, runtimeFingerprint) {
  return receipt?.schemaVersion === 1 && receipt.kind === 'local-development-launcher' && receipt.bundleId === LOCAL_BUNDLE_ID && receipt.version === plan.version && receipt.project === plan.clientRoot && receipt.runtimeFingerprint === runtimeFingerprint
}

export function launcherOpenCommand(bundle) {
  if (!path.isAbsolute(bundle) || path.basename(bundle) !== 'Astrix.app') throw Error('Launch requires the absolute Astrix.app bundle path')
  return { command: '/usr/bin/open', args: [bundle] }
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}

async function hashRuntime(runtime) {
  const hashes = Object.fromEntries(await Promise.all(runtimeFiles.map(async file => [file, await hashFile(path.join(runtime, file))])))
  return { hashes, fingerprint: sha256(JSON.stringify(hashes)) }
}

export async function loadInstalledAsar(clientRoot) {
  const require = createRequire(path.join(clientRoot, 'package.json'))
  try { return require('@electron/asar') } catch (error) { if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_REQUIRE_ESM') throw error }
  // pnpm keeps this already-installed transitive dependency outside direct
  // package resolution. Resolve its manifest/main; do not install anything.
  const pnpm = path.join(clientRoot, 'node_modules/.pnpm')
  for (const name of (await fs.readdir(pnpm)).filter(name => name.startsWith('@electron+asar@')).sort().reverse()) {
    const folder = path.join(pnpm, name, 'node_modules/@electron/asar')
    const pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'))
    if (pkg.name !== '@electron/asar') continue
    const imported = await import(pathToFileURL(path.join(folder, pkg.main || 'lib/asar.js')).href)
    const asar = imported.default || imported
    if (['getRawHeader', 'extractAll', 'extractFile', 'createPackage'].every(key => typeof asar[key] === 'function')) return asar
  }
  throw Error('The installed @electron/asar dependency could not be located; run the normal project dependency setup')
}

function productionDriver(clientRoot) {
  return {
    readInfo: async app => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, INFO)], { encoding: 'utf8' })),
    writeInfo: async (app, info) => {
      const temporary = path.join(app, 'Contents/astrix-info.json')
      await fs.writeFile(temporary, JSON.stringify(info))
      try { execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', path.join(app, INFO), temporary]) } finally { await fs.unlink(temporary) }
    },
    copyApp: async (source, target) => execFileSync('/usr/bin/ditto', ['--norsrc', '--noextattr', source, target]),
    sign: async app => execFileSync(process.execPath, [path.join(clientRoot, 'scripts/sign-mac-local.mjs'), app], { cwd: clientRoot, stdio: 'inherit' }),
    signatureValid: async app => spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'ignore' }).status === 0,
  }
}

async function readJSON(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { return null }
}

async function exists(file) {
  try { return await fs.lstat(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

export async function launcherContext({ clientRoot = defaultClient, services = {} } = {}) {
  clientRoot = await fs.realpath(clientRoot)
  const pkg = JSON.parse(await fs.readFile(path.join(clientRoot, 'package.json'), 'utf8'))
  const plan = launcherPlan({ clientRoot, version: pkg.version })
  const runtime = await fs.realpath(path.join(clientRoot, 'node_modules/electron/dist/Electron.app'))
  const driver = { ...productionDriver(clientRoot), ...services }
  const asar = services.asar || await loadInstalledAsar(clientRoot)
  const original = await driver.readInfo(runtime)
  const header = asarHeaderHash(asar.getRawHeader(path.join(runtime, ARCHIVE)).headerString)
  if (original.CFBundleExecutable !== 'Electron' || original.ElectronAsarIntegrity?.[INTEGRITY_KEY]?.algorithm !== 'SHA256' || original.ElectronAsarIntegrity[INTEGRITY_KEY].hash !== header) throw Error('Original Electron ASAR integrity verification failed')
  const source = asar.extractFile(path.join(runtime, ARCHIVE), 'main.js').toString()
  patchDefaultAppEntry(source, clientRoot) // Verify the source, never patch it.
  return { plan, runtime, driver, asar, original, source, runtimeHash: await hashRuntime(runtime) }
}

// Unknown applications and symlinks are never replaced. Legacy 0.7.14 launchers
// need their sibling receipt plus a signed, integrity-checked project binding.
export async function inspectLocalLauncher(app, context, { allowLegacy = false } = {}) {
  const stat = await exists(app)
  if (!stat) return { exists: false, owned: false, reusable: false }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { exists: true, owned: false, reusable: false }
  try {
    const { plan, driver, asar, runtimeHash } = context
    const info = await driver.readInfo(app)
    const receipt = await readJSON(path.join(app, RECEIPT)) || (allowLegacy ? await readJSON(path.join(path.dirname(app), 'launcher.json')) : null)
    const source = asar.extractFile(path.join(app, ARCHIVE), 'main.js').toString()
    const header = asarHeaderHash(asar.getRawHeader(path.join(app, ARCHIVE)).headerString)
    const owned = receipt?.kind === 'local-development-launcher' && receipt.bundleId === LOCAL_BUNDLE_ID && receipt.project === plan.clientRoot && receipt.version === info.CFBundleShortVersionString && receipt.version === info.CFBundleVersion && info.CFBundleIdentifier === LOCAL_BUNDLE_ID && info.CFBundleExecutable === 'Electron' && hasProjectBinding(source, plan.clientRoot) && info.ElectronAsarIntegrity?.[INTEGRITY_KEY]?.algorithm === 'SHA256' && info.ElectronAsarIntegrity[INTEGRITY_KEY].hash === header && await driver.signatureValid(app)
    const reusable = owned && receiptMatches(receipt, plan, runtimeHash.fingerprint) && receipt.asarHeaderHash === header && receipt.boundEntrySha256 === sha256(source)
    return { exists: true, owned: Boolean(owned), reusable: Boolean(reusable), receipt }
  } catch { return { exists: true, owned: false, reusable: false } }
}

async function safeOutputParent(plan) {
  let directory = plan.clientRoot
  for (const component of ['release', 'local-launcher']) {
    directory = path.join(directory, component)
    const stat = await exists(directory)
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw Error('Local launcher output must use real project directories')
    if (!stat) await fs.mkdir(directory)
  }
  return directory
}

export async function ensureLocalLauncher(options = {}) {
  const context = options.context || await launcherContext(options)
  const { plan, runtime, driver, asar, original, source, runtimeHash } = context
  const parent = await safeOutputParent(plan)
  const existing = await inspectLocalLauncher(plan.destination, context, { allowLegacy: true })
  if (existing.reusable) return { app: plan.destination, version: plan.version, reused: true }
  if (existing.exists && !existing.owned) throw Error('Refusing to replace an application without a verified local Astrix project binding')
  const scratch = await fs.mkdtemp(path.join(parent, '.build-'))
  const staged = path.join(scratch, 'Astrix.app')
  const backup = path.join(parent, '.previous-' + crypto.randomUUID() + '.app')
  let backedUp = false
  try {
    await driver.copyApp(runtime, staged)
    const extracted = path.join(scratch, 'default-app')
    asar.extractAll(path.join(staged, ARCHIVE), extracted)
    const patched = patchDefaultAppEntry(source, plan.clientRoot)
    await fs.writeFile(path.join(extracted, 'main.js'), patched)
    await asar.createPackage(extracted, path.join(staged, ARCHIVE))
    asar.uncache?.(path.join(staged, ARCHIVE))
    const header = asarHeaderHash(asar.getRawHeader(path.join(staged, ARCHIVE)).headerString)
    await driver.writeInfo(staged, launcherInfo(original, plan, header))
    await fs.copyFile(path.join(plan.clientRoot, 'build/astrix.icns'), path.join(staged, 'Contents/Resources/astrix.icns'))
    const receipt = { schemaVersion: 1, kind: 'local-development-launcher', bundleId: LOCAL_BUNDLE_ID, version: plan.version, project: plan.clientRoot, runtimeFingerprint: runtimeHash.fingerprint, runtimeHashes: runtimeHash.hashes, asarHeaderHash: header, boundEntrySha256: sha256(patched), originalRuntimeUnchanged: true, privateDataIncluded: false }
    await fs.writeFile(path.join(staged, RECEIPT), JSON.stringify(receipt, null, 2) + '\n')
    await driver.sign(staged)
    if (!(await inspectLocalLauncher(staged, context)).reusable) throw Error('Generated launcher signature, project binding or ASAR integrity did not verify')
    if ((await hashRuntime(runtime)).fingerprint !== runtimeHash.fingerprint) throw Error('Original Electron runtime changed during generation')
    const current = await inspectLocalLauncher(plan.destination, context, { allowLegacy: true })
    if (current.exists && !current.owned) throw Error('Destination changed; refusing to replace another application')
    if (current.exists) { await fs.rename(plan.destination, backup); backedUp = true }
    try { await fs.rename(staged, plan.destination) } catch (error) { if (backedUp) { await fs.rename(backup, plan.destination); backedUp = false } throw error }
    if (backedUp) { await fs.rm(backup, { recursive: true }); backedUp = false }
    await fs.writeFile(path.join(parent, 'launcher.json'), JSON.stringify(receipt, null, 2) + '\n')
    await fs.writeFile(path.join(parent, '本机启动说明.txt'), 'Astrix 本机开发启动入口\n\n双击 Astrix.app 可直接启动当前项目；需要保留项目文件夹及依赖。\n此入口不含用户数据，也不是独立分发安装包。\n当前版本：' + plan.version + '\n')
    return { app: plan.destination, version: plan.version, reused: false }
  } finally { await fs.rm(scratch, { recursive: true, force: true }) }
}

export async function startLocalLauncher(options = {}) {
  const context = options.context || await launcherContext(options)
  const installed = path.join(options.homeDirectory || os.homedir(), 'Applications/Astrix.app')
  const preferred = await inspectLocalLauncher(installed, context)
  const result = preferred.reusable ? { app: installed, version: context.plan.version, reused: true, installed: true } : await ensureLocalLauncher({ context })
  const { command, args } = launcherOpenCommand(result.app)
  ;(options.run || ((file, argv) => execFileSync(file, argv, { stdio: 'inherit' })))(command, args)
  return result
}
