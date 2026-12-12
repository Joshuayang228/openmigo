import { describe, expect, it } from 'vitest'
import {
  filterToolsForTurn,
  shouldAllowAppIconChange,
  shouldAllowCharacterAuthoring,
} from '../../electron/main/tools/context-filter'
import type { ToolDefinition } from '../../src/shared/types'

function stubTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  }
}

describe('filterToolsForTurn (context-aware tool slimming)', () => {
  const sampleTools = [
    'file_read',
    'file_edit',
    'apply_patch',
    'think',
    'office_doc',
    'reminder_manage',
    'git_status',
    'git_diff',
    'rag_search',
    'companion_character_draft',
    'companion_set_app_icon',
  ].map(stubTool)

  it('hides git, rag, character draft, app icon, think, and apply_patch in plain chat', () => {
    const names = filterToolsForTurn(sampleTools, {
      hasGitRepo: false,
      hasKnowledgeDocs: false,
      allowCharacterAuthoring: false,
      allowAppIconChange: false,
    }).map((t) => t.name)

    expect(names).toEqual(['file_read', 'file_edit', 'office_doc', 'reminder_manage'])
  })

  it('enables git and rag tools when workspace has .git and knowledge base has docs', () => {
    const names = filterToolsForTurn(sampleTools, {
      hasGitRepo: true,
      hasKnowledgeDocs: true,
      allowCharacterAuthoring: false,
      allowAppIconChange: false,
    }).map((t) => t.name)

    expect(names).toContain('git_status')
    expect(names).toContain('git_diff')
    expect(names).toContain('rag_search')
    expect(names).not.toContain('companion_character_draft')
    expect(names).not.toContain('think')
  })

  it('unlocks character authoring and app icon tools on matching intent or Skill allowed_tools', () => {
    expect(shouldAllowCharacterAuthoring('帮我捏一个新伙伴角色')).toBe(true)
    expect(shouldAllowCharacterAuthoring('今天天气怎么样', 'character-system-builder')).toBe(true)
    expect(shouldAllowCharacterAuthoring('帮我改一下表格')).toBe(false)
    expect(shouldAllowAppIconChange('帮我换一个应用图标')).toBe(true)
    expect(shouldAllowAppIconChange('帮我写个报告')).toBe(false)

    const names = filterToolsForTurn(sampleTools, {
      hasGitRepo: false,
      hasKnowledgeDocs: false,
      allowCharacterAuthoring: true,
      allowAppIconChange: false,
      skillAllowedTools: ['apply_patch'],
    }).map((t) => t.name)

    expect(names).toContain('companion_character_draft')
    expect(names).toContain('apply_patch')
    expect(names).not.toContain('companion_set_app_icon')
  })
})
