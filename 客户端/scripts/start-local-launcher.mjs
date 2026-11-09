import { startLocalLauncher } from './local-launcher.mjs'

if (process.platform !== 'darwin') throw Error('The local Astrix launcher requires macOS')
if (process.argv.length !== 2) throw Error('Usage: node scripts/start-local-launcher.mjs')
console.log(JSON.stringify(await startLocalLauncher()))
