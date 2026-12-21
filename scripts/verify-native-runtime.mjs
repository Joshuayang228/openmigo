import process from 'node:process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const targetPlatform = process.argv[2] ?? process.platform
const targetArch = process.argv[3] ?? process.arch

const sharpPackageByTarget = {
  'darwin-arm64': { sharp: '@img/sharp-darwin-arm64', libvips: '@img/sharp-libvips-darwin-arm64' },
  'darwin-x64': { sharp: '@img/sharp-darwin-x64', libvips: '@img/sharp-libvips-darwin-x64' },
  'win32-x64': { sharp: '@img/sharp-win32-x64', libvips: null },
  'linux-x64': { sharp: '@img/sharp-linux-x64', libvips: '@img/sharp-libvips-linux-x64' },
}
const targetPackages = sharpPackageByTarget[`${targetPlatform}-${targetArch}`]
if (!targetPackages) {
  console.log(`跳过 sharp 原生模块校验：未登记目标 ${targetPlatform}-${targetArch}。`)
  process.exit(0)
}

try {
  const sharpResolved = require.resolve(`${targetPackages.sharp}/sharp.node`)
  const libvipsResolved = targetPackages.libvips
    ? require.resolve(`${targetPackages.libvips}/package`)
    : '随 sharp 原生包一并提供'
  if (targetPlatform === process.platform && targetArch === process.arch) {
    require('sharp')
  }
  console.log(`sharp 原生模块已就绪：${targetPackages.sharp} (${sharpResolved})`)
  console.log(`sharp libvips 运行库已就绪：${targetPackages.libvips ?? '内置于 sharp 原生包'} (${libvipsResolved})`)
} catch (error) {
  console.error(`缺少 ${targetPlatform}-${targetArch} 的 sharp 原生模块或 libvips 运行库。请在目标平台执行 npm ci --include=optional --os=${targetPlatform} --cpu=${targetArch} 后重新打包。`)
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
