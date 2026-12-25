/**
 * 真实 Electron + app.asar 只读应用路径首次切换世界观夹具入口。
 *
 * 背景：打包后应用运行在只读 app.asar 且 cwd 与源码目录分离，纯 Vitest mock 无法验证 asar 内置资源寻址与真实 SQLite 首次切换事务。
 * 设计意图：在真实 Electron 主进程内调用生产 loader / orchestrator / world-codec / assets / profile，验证从默认世界首次切换至内置与用户世界观的完整闭环。
 * 关键约束：不访问用户真实数据目录、不连网、结束前关闭数据库并写回 JSON 结果供外层断言。
 */

import fs from 'node:fs'
import { app } from 'electron'
import { closeDatabase } from '../../electron/main/storage/database'
import { getSetting } from '../../electron/main/storage/settings-store'
import {
  getUniversesRoot,
  listAvailableUniverseIds,
  loadUniverseManifest,
} from '../../electron/main/companion/identity/loader'
import {
  formatRoleProfileForPrompt,
  formatRoleWorldDefaultsForPrompt,
} from '../../electron/main/companion/identity/profile'
import {
  getActiveRole,
  loadActiveAssembleInput,
  requestUniverseSwitch,
} from '../../electron/main/companion/orchestrator'
import { ensureStarterAssets, listAssets } from '../../electron/main/companion/life/assets'
import { getCompanionRuntimeReadModel } from '../../electron/main/companion/core/read-models/runtime-read-model'

const resultPath = process.env.UNIVERSE_ASAR_RESULT_PATH || ''

interface FixtureReport {
  ok: boolean
  appPath: string
  cwd: string
  userData: string
  universesRoot: string
  availableUniverses: string[]
  defaultTitle: string
  userFirstSwitch?: unknown
  userRuntime?: unknown
  userActiveRoleId?: string
  userProfilePrompt?: string
  userWorldPrompt?: string
  userAssetNames?: string[]
  builtinFirstSwitch?: unknown
  switchBackDefault?: unknown
  finalUniverseId?: string
  finalRoleId?: string
  error?: { message: string; stack?: string }
}

app.whenReady().then(async () => {
  const report: FixtureReport = {
    ok: false,
    appPath: app.getAppPath(),
    cwd: process.cwd(),
    userData: app.getPath('userData'),
    universesRoot: '',
    availableUniverses: [],
    defaultTitle: '',
  }
  try {
    report.universesRoot = getUniversesRoot()
    report.availableUniverses = listAvailableUniverseIds()
    report.defaultTitle = loadUniverseManifest('default').title

    // 1. 首次切换至用户世界观（world.default.json 缺 initialState/routines，复现 v0.1.11 故障现场）
    report.userFirstSwitch = await requestUniverseSwitch('clear-advisor')
    report.userRuntime = await getCompanionRuntimeReadModel('clear-advisor-advisor')
    const activeAfterUser = await getActiveRole()
    report.userActiveRoleId = activeAfterUser.id
    const assemble = await loadActiveAssembleInput()
    report.userProfilePrompt = assemble.pack.profile ? formatRoleProfileForPrompt(assemble.pack.profile) : ''
    report.userWorldPrompt = assemble.pack.worldDefaults ? formatRoleWorldDefaultsForPrompt(assemble.pack.worldDefaults) : ''
    await ensureStarterAssets(activeAfterUser.id, activeAfterUser.universeId)
    report.userAssetNames = (await listAssets(activeAfterUser.id)).map((a) => a.name)

    // 2. 首次切换至打包在只读 app.asar 内的内置第二世界观
    report.builtinFirstSwitch = await requestUniverseSwitch('builtin-advisor')

    // 3. 切回默认主角团，验证状态一致
    report.switchBackDefault = await requestUniverseSwitch('default')
    report.finalUniverseId = await getSetting('universeId')
    report.finalRoleId = await getSetting('activeRoleId')
    report.ok = true
  } catch (err) {
    report.error = {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    }
  } finally {
    try { closeDatabase() } catch { /* ignore */ }
    if (resultPath) {
      fs.writeFileSync(resultPath, JSON.stringify(report, null, 2), 'utf8')
    }
    app.exit(report.ok ? 0 : 1)
  }
})
