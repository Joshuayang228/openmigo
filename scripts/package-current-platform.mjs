import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const electronBuilderCli = require.resolve('electron-builder/cli.js')
const targetArgs = process.platform === 'darwin'
  ? ['--mac', `--${process.arch}`]
  : process.platform === 'win32'
    ? ['--win', '--x64']
    : ['--linux', `--${process.arch}`]

const result = spawnSync(process.execPath, [electronBuilderCli, ...targetArgs], { stdio: 'inherit', shell: false })
if (result.error) {
  console.error(`无法启动 electron-builder：${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
