import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { PRODUCT_EXPERIENCE_REGISTRY } from '../../src/shared/product-experience-registry'
import { UI_COMPONENT_REGISTRY } from '../../src/shared/ui-component-registry'

function collectRenderedSymbols(files: readonly string[]) {
  const resolved = files.map((file) => resolve(file))
  const options: ts.CompilerOptions = {
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noResolve: true,
    noLib: true,
    types: [],
  }
  const program = ts.createProgram(resolved, options)
  const checker = program.getTypeChecker()
  const inspect = (file: string) => {
    const sf = program.getSourceFile(resolve(file))!
    const found = new Map<string, Set<string>>()
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        let symbol = checker.getSymbolAtLocation(node.tagName)
        if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) symbol = checker.getAliasedSymbol(symbol)
        if (symbol?.declarations?.length) {
          const declFile = resolve(symbol.declarations[0].getSourceFile().fileName)
          const set = found.get(declFile) ?? new Set<string>()
          set.add(symbol.name)
          found.set(declFile, set)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return found
  }
  return { inspect }
}

describe('设置九区与 Playground 同源及隔离门禁', () => {
  it('正式 SettingsPanel 与 Playground SettingsExperienceCandidate 共同渲染唯一 SettingsWorkbench，禁止重复拼装布局与分区', () => {
    const workbenchPath = 'src/components/settings/SettingsWorkbench.tsx'
    const sharedComponents = [
      'src/components/settings/SettingsLayout.tsx',
      'src/components/settings/SettingsFields.tsx',
      'src/components/settings/AppearanceSettingsContent.tsx',
      'src/components/settings/CompanionSettingsContent.tsx',
      'src/components/settings/ModelRoutingSettings.tsx',
      'src/components/speech/ModelSpeechSettings.tsx',
      'src/components/settings/ModelAdvancedSettings.tsx',
      'src/components/settings/WebSearchSettingsCard.tsx',
      'src/components/settings/PermissionSettingsContent.tsx',
      'src/components/settings/McpServiceList.tsx',
      'src/components/settings/McpServiceCard.tsx',
      'src/components/settings/DataSettingsContent.tsx',
      'src/components/settings/AboutSettingsContent.tsx',
    ]
    const { inspect } = collectRenderedSymbols([
      'src/components/SettingsPanel.tsx',
      'src/components/playground/SettingsExperienceCandidate.tsx',
      workbenchPath,
      ...sharedComponents,
    ])

    const prodRendered = inspect('src/components/SettingsPanel.tsx')
    const previewRendered = inspect('src/components/playground/SettingsExperienceCandidate.tsx')
    const wbRendered = inspect(workbenchPath)

    expect(prodRendered.get(resolve(workbenchPath))?.has('SettingsWorkbench')).toBe(true)
    expect(previewRendered.get(resolve(workbenchPath))?.has('SettingsWorkbench')).toBe(true)

    // 防止候选侧回流重复的布局壳或分区拼装
    expect(previewRendered.get(resolve('src/components/settings/SettingsLayout.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/SettingsFields.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/AppearanceSettingsContent.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/CompanionSettingsContent.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/ModelRoutingSettings.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/DataSettingsContent.tsx'))).toBeUndefined()
    expect(previewRendered.get(resolve('src/components/settings/AboutSettingsContent.tsx'))).toBeUndefined()

    // 共享工作台必须真实渲染九区全部业务共享组件与统一页头
    expect(wbRendered.get(resolve('src/components/settings/SettingsLayout.tsx'))?.has('SettingsLayout')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/SettingsFields.tsx'))?.has('SettingsPageHeader')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/AppearanceSettingsContent.tsx'))?.has('AppearanceSettingsContent')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/CompanionSettingsContent.tsx'))?.has('CompanionSettingsContent')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/ModelRoutingSettings.tsx'))?.has('ModelRoutingSettings')).toBe(true)
    expect(wbRendered.get(resolve('src/components/speech/ModelSpeechSettings.tsx'))?.has('ModelSpeechSettings')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/ModelAdvancedSettings.tsx'))?.has('ModelAdvancedSettings')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/WebSearchSettingsCard.tsx'))?.has('WebSearchSettingsCard')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/PermissionSettingsContent.tsx'))?.has('PermissionSettingsContent')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/McpServiceList.tsx'))?.has('McpServiceList')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/McpServiceCard.tsx'))?.has('McpServiceCard')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/DataSettingsContent.tsx'))?.has('DataSettingsContent')).toBe(true)
    expect(wbRendered.get(resolve('src/components/settings/AboutSettingsContent.tsx'))?.has('AboutSettingsContent')).toBe(true)
  })

  it('共享工作台与预览宿主严格隔离，禁止直接访问真实 IPC、本地存储、系统外链、剪贴板或真实健康采集器', () => {
    const collectForbiddenCodeHits = (fileName: string, source: string): string[] => {
      const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
      const hits: string[] = []
      const forbiddenIdentifiers = new Set([
        'electronAPI',
        'localStorage',
        'RealHealthFeedbackPreviewModal',
        'appHealthCollector',
        'setActiveAppShortcuts',
      ])
      const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node) && forbiddenIdentifiers.has(node.text)) {
          hits.push(node.text)
        }
        if (ts.isStringLiteral(node) && node.text === 'beforeunload') {
          hits.push('beforeunload')
        }
        if (ts.isPropertyAccessExpression(node)) {
          const expr = node.expression.getText(sf)
          const prop = node.name.text
          if (expr === 'window' && prop === 'open') hits.push('window.open')
          if (expr === 'navigator' && prop === 'clipboard') hits.push('navigator.clipboard')
          if (expr === 'document' && prop === 'documentElement') hits.push('document.documentElement')
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
          hits.push('fetch()')
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      return hits
    }

    // 反例验证：注释中的禁用词不误报，真实代码中的禁用调用必须命中
    expect(collectForbiddenCodeHits('ok.tsx', '/* 不得访问 window.electronAPI / localStorage */ export const ok = () => <div />')).toEqual([])
    expect(collectForbiddenCodeHits('bad.tsx', 'export const bad = () => { window.electronAPI.settings.get(); localStorage.setItem("a", "b"); window.open("https://x"); navigator.clipboard.writeText("x"); fetch("https://x"); document.documentElement.dataset.a = "1"; window.addEventListener("beforeunload", () => {}) }'))
      .toEqual(expect.arrayContaining(['electronAPI', 'localStorage', 'window.open', 'navigator.clipboard', 'fetch()', 'document.documentElement', 'beforeunload']))

    const isolatedFiles = [
      'src/components/settings/SettingsWorkbench.tsx',
      'src/components/speech/ModelSpeechSettings.tsx',
      'src/components/speech/SpeechConsentDialog.tsx',
      'src/components/speech/ChatSpeechDictation.tsx',
      'src/components/playground/SettingsExperienceCandidate.tsx',
      'src/components/playground/ChatDisplayCandidate.tsx',
      'src/components/playground/MacArchitectureCandidate.tsx',
      'src/components/updater/MacArchStartupBanner.tsx',
      'src/components/updater/MacArchAboutSection.tsx',
    ]
    for (const file of isolatedFiles) {
      const hits = collectForbiddenCodeHits(file, readFileSync(resolve(file), 'utf8'))
      expect(hits, `${file} 违反隔离门禁`).toEqual([])
    }
  })

  it('未验收的对话显示实验和卡顿诊断场景保持独立实验入口，不混入 SettingsExperienceCandidate 九区同源样张', () => {
    const previewHost = readFileSync(resolve('src/components/playground/SettingsExperienceCandidate.tsx'), 'utf8')
    const baseline = readFileSync(resolve('src/components/playground/SurfaceBaselinePanel.tsx'), 'utf8')

    expect(previewHost).not.toContain('ChatDisplayCandidate')
    expect(previewHost).not.toContain('AppHealthDiagnosticsCandidate')
    expect(previewHost).not.toContain('MacArchitectureCandidate')
    expect(baseline).toContain('<ChatDisplayCandidate')
    expect(baseline).toContain('<AppHealthDiagnosticsCandidate')
    expect(baseline).toContain('<MacArchitectureCandidate')
  })

  it('组件与产品体验注册表已登记 SettingsWorkbench 与独立 ChatDisplayCandidate', () => {
    expect(UI_COMPONENT_REGISTRY['layout.settings-workbench']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/settings/SettingsWorkbench.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.model-speech-settings']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/speech/ModelSpeechSettings.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['state.speech-consent-dialog']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/speech/SpeechConsentDialog.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.chat-speech-dictation']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/speech/ChatSpeechDictation.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.deepseek-speech-candidate']).toMatchObject({
      status: 'playground',
      sourcePath: 'src/components/playground/DeepSeekSpeechCandidate.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.chat-display-candidate']).toMatchObject({
      status: 'playground',
      sourcePath: 'src/components/playground/ChatDisplayCandidate.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.mac-architecture-candidate']).toMatchObject({
      status: 'playground',
      sourcePath: 'src/components/playground/MacArchitectureCandidate.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['state.mac-arch-startup-banner']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/updater/MacArchStartupBanner.tsx',
    })
    expect(UI_COMPONENT_REGISTRY['layout.mac-arch-about-section']).toMatchObject({
      status: 'adopted',
      sourcePath: 'src/components/updater/MacArchAboutSection.tsx',
    })
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].sourcePaths).toContain('src/components/settings/SettingsWorkbench.tsx')
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].formalEntryPaths).toContain('src/components/settings/SettingsWorkbench.tsx')
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].sourcePaths).toContain('src/components/playground/ChatDisplayCandidate.tsx')
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].sourcePaths).toContain('src/components/playground/MacArchitectureCandidate.tsx')
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].formalEntryPaths).toContain('src/components/updater/MacArchStartupHost.tsx')
    expect(PRODUCT_EXPERIENCE_REGISTRY['experience.settings'].formalEntryPaths).toContain('src/components/updater/MacArchAboutSection.tsx')
  })

  it('正式入口与 Playground Mac 架构引导单源复用 MacArchStartupBanner 与 MacArchAboutSection，无重复布局副本', () => {
    const bannerPath = 'src/components/updater/MacArchStartupBanner.tsx'
    const aboutSectionPath = 'src/components/updater/MacArchAboutSection.tsx'
    const { inspect } = collectRenderedSymbols([
      'src/components/updater/MacArchStartupHost.tsx',
      'src/components/settings/AboutSettingsContent.tsx',
      'src/components/playground/MacArchitectureCandidate.tsx',
      bannerPath,
      aboutSectionPath,
    ])

    expect(inspect('src/components/updater/MacArchStartupHost.tsx').get(resolve(bannerPath))?.has('MacArchStartupBanner')).toBe(true)
    expect(inspect('src/components/playground/MacArchitectureCandidate.tsx').get(resolve(bannerPath))?.has('MacArchStartupBanner')).toBe(true)
    expect(inspect('src/components/settings/AboutSettingsContent.tsx').get(resolve(aboutSectionPath))?.has('MacArchAboutSection')).toBe(true)
    expect(inspect('src/components/playground/MacArchitectureCandidate.tsx').get(resolve(aboutSectionPath))?.has('MacArchAboutSection')).toBe(true)
  })

  it('正式入口与 Playground 语音故事单源复用 ModelSpeechSettings、ChatComposer、ChatSpeechDictation 与 SpeechConsentDialog', () => {
    const speechSettingsPath = 'src/components/speech/ModelSpeechSettings.tsx'
    const speechConsentPath = 'src/components/speech/SpeechConsentDialog.tsx'
    const speechDictationPath = 'src/components/speech/ChatSpeechDictation.tsx'
    const composerPath = 'src/components/chat/ChatComposer.tsx'
    const { inspect } = collectRenderedSymbols([
      'src/components/settings/SettingsWorkbench.tsx',
      'src/components/SettingsPanel.tsx',
      'src/components/playground/SettingsExperienceCandidate.tsx',
      'src/components/playground/DeepSeekSpeechCandidate.tsx',
      'src/App.tsx',
      speechSettingsPath,
      speechConsentPath,
      speechDictationPath,
      composerPath,
    ])

    expect(inspect('src/components/settings/SettingsWorkbench.tsx').get(resolve(speechSettingsPath))?.has('ModelSpeechSettings')).toBe(true)
    expect(inspect('src/components/playground/DeepSeekSpeechCandidate.tsx').get(resolve(speechSettingsPath))?.has('ModelSpeechSettings')).toBe(true)

    expect(inspect('src/components/SettingsPanel.tsx').get(resolve(speechConsentPath))?.has('SpeechConsentDialog')).toBe(true)
    expect(inspect('src/components/playground/SettingsExperienceCandidate.tsx').get(resolve(speechConsentPath))?.has('SpeechConsentDialog')).toBe(true)
    expect(inspect('src/components/playground/DeepSeekSpeechCandidate.tsx').get(resolve(speechConsentPath))?.has('SpeechConsentDialog')).toBe(true)

    expect(inspect('src/App.tsx').get(resolve(composerPath))?.has('ChatComposer')).toBe(true)
    expect(inspect('src/components/playground/DeepSeekSpeechCandidate.tsx').get(resolve(composerPath))?.has('ChatComposer')).toBe(true)

    for (const host of ['src/App.tsx', 'src/components/playground/DeepSeekSpeechCandidate.tsx']) {
      const dictationSymbols = inspect(host).get(resolve(speechDictationPath))
      expect(dictationSymbols?.has('ChatDictationPreview')).toBe(true)
      expect(dictationSymbols?.has('ChatDictationBar')).toBe(true)
      expect(dictationSymbols?.has('ChatMicButton')).toBe(true)
    }
  })
})
