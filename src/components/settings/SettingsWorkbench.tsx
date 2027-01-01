import type { ComponentProps, CSSProperties, ReactNode } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { LAYOUT_CLASSES, layoutProfileStyle } from '../../shared/content-layout'
import { SETTINGS_PAGE_HEADERS } from '../../shared/settings-page-headers'
import { ActionButton } from '../foundation/ActionButton'
import { IconButton } from '../foundation/IconButton'
import { AboutSettingsContent, type AboutSettingsContentProps } from './AboutSettingsContent'
import { AppearanceSettingsContent } from './AppearanceSettingsContent'
import { CompanionSettingsContent, type CompanionSettingsContentProps } from './CompanionSettingsContent'
import { DataSettingsContent } from './DataSettingsContent'
import { McpServiceCard, type McpServiceState, type McpServiceTool } from './McpServiceCard'
import { McpServiceList } from './McpServiceList'
import { ModelAdvancedSettings } from './ModelAdvancedSettings'
import { ModelRoutingSettings } from './ModelRoutingSettings'
import { PermissionSettingsContent } from './PermissionSettingsContent'
import { SettingsPageHeader } from './SettingsFields'
import { SettingsLayout, type SettingsPageId } from './SettingsLayout'
import { WebSearchSettingsCard } from './WebSearchSettingsCard'
import { ModelSpeechSettings } from '../speech/ModelSpeechSettings'

export type SettingsWorkbenchMcpServer = {
  id: string
  name: string
  transport: string
  status: McpServiceState
  enabled: boolean
  tools: readonly McpServiceTool[] | null
  address?: string
  error?: string
  busy?: boolean
  onEnabledChange: (enabled: boolean) => void
  onToolChange?: (toolId: string, allowed: boolean) => void
  onRetry?: () => void
  onCancel?: () => void
  onConfirm?: () => void
  onRemove?: () => void
}

export interface SettingsWorkbenchProps {
  activeSection: SettingsPageId
  onSelectSection: (section: SettingsPageId) => void
  onClose?: () => void
  prefix?: string
  testIdPrefix?: string
  rootTestId?: string
  rootAriaLabel?: string
  rootClassName?: string
  rootStyle?: CSSProperties
  playgroundTheme?: string
  /** 正式页加载设置中或读取失败时的阻断视图；预览模式通常不传。 */
  blockingContent?: ReactNode
  roleShelfOpen?: boolean
  roleShelfContent?: ReactNode
  onOpenRoleShelf: () => void
  appearance: Omit<ComponentProps<typeof AppearanceSettingsContent>, 'showHeader' | 'prefix' | 'testIdPrefix'>
  companion: Omit<CompanionSettingsContentProps, 'showHeader' | 'testIdPrefix' | 'roleAction'>
  model: {
    preview?: boolean
    resetKey?: string | number
    routing: Omit<ComponentProps<typeof ModelRoutingSettings>, 'preview' | 'testIdPrefix'>
    speech: Omit<ComponentProps<typeof ModelSpeechSettings>, 'testIdPrefix' | 'showGroupHeader'>
    speechModal?: ReactNode
    advanced: Omit<ComponentProps<typeof ModelAdvancedSettings>, 'testIdPrefix'>
    webSearch: Omit<ComponentProps<typeof WebSearchSettingsCard>, 'testIdPrefix'>
  }
  memoryContent: ReactNode
  skills: {
    content: ReactNode
    refreshVisible: boolean
    refreshBusy: boolean
    onRefresh: () => void
  }
  mcp: {
    adding: boolean
    busy: boolean
    onStartAdd: () => void
    readError?: string
    onRetryRead?: () => void
    addFormContent?: ReactNode
    servers: readonly SettingsWorkbenchMcpServer[]
  }
  permissions: Omit<ComponentProps<typeof PermissionSettingsContent>, 'prefix'>
  data: Omit<ComponentProps<typeof DataSettingsContent>, 'showHeader' | 'testIdPrefix'>
  about: Omit<AboutSettingsContentProps, 'showHeader' | 'testIdPrefix'> & {
    modalContent?: ReactNode
  }
}

/**
 * 设置九区唯一共享组装层。
 *
 * 背景：正式 SettingsPanel 与 Playground SettingsExperienceCandidate 曾分别拼装
 *       SettingsLayout、页头动作和九个分区，导致预览遗漏图标、快捷键、托盘、联网搜索、
 *       存储清理、健康卡片等正式控件，且容易随迭代再次漂移。
 * 设计意图：把九区导航壳、页头、页头动作槽与全部九个分区的字段/控件顺序收敛到单一纯渲染组件，
 *           正式环境注入真实 IPC/保存队列，Playground 注入纯内存虚构数据与无副作用回调。
 * 关键约束：本组件不得访问 window.electronAPI、localStorage、window.open、剪贴板或真实后台服务；
 *           SettingsPageHeader 与当前分区根元素必须紧邻，保持 16px 共享间距基线。
 */
export function SettingsWorkbench({
  activeSection,
  onSelectSection,
  onClose,
  prefix = 'settings',
  testIdPrefix = '',
  rootTestId = 'settings-panel',
  rootAriaLabel,
  rootClassName,
  rootStyle,
  playgroundTheme,
  blockingContent,
  roleShelfOpen = false,
  roleShelfContent,
  onOpenRoleShelf,
  appearance,
  companion,
  model,
  memoryContent,
  skills,
  mcp,
  permissions,
  data,
  about,
}: SettingsWorkbenchProps) {
  const embeddedRoleShelf = activeSection === 'companion' && roleShelfOpen && Boolean(roleShelfContent)
  const { modalContent: aboutModalContent, ...aboutProps } = about

  const headerAction = activeSection === 'skills' && skills.refreshVisible ? (
    <IconButton
      label="刷新 Skills"
      disabled={skills.refreshBusy}
      onClick={skills.onRefresh}
      className="border"
      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
      data-testid={`${prefix}-skills-refresh`}
    >
      <RefreshCw size={14} className={skills.refreshBusy ? 'animate-spin' : ''} />
    </IconButton>
  ) : activeSection === 'mcp' ? (
    <ActionButton
      onClick={mcp.onStartAdd}
      disabled={mcp.adding || mcp.busy}
      size="md"
      className="h-8 gap-1 text-[12px]"
      style={{ borderColor: 'var(--accent)', color: 'var(--accent-fg)' }}
      data-testid={`${prefix}-mcp-add`}
    >
      <Plus size={14} aria-hidden="true" />添加连接
    </ActionButton>
  ) : undefined

  const renderSection = () => {
    switch (activeSection) {
      case 'appearance':
        return (
          <AppearanceSettingsContent
            {...appearance}
            showHeader={false}
            prefix={prefix}
            testIdPrefix={testIdPrefix}
          />
        )
      case 'companion':
        return (
          <CompanionSettingsContent
            {...companion}
            showHeader={false}
            testIdPrefix={testIdPrefix}
            roleAction={(
              <ActionButton
                onClick={onOpenRoleShelf}
                data-testid={`${prefix}-open-role-shelf`}
              >
                管理角色架
              </ActionButton>
            )}
          />
        )
      case 'model':
        return (
          <div className={LAYOUT_CLASSES.section} data-testid={`${prefix}-section-model`}>
            <ModelRoutingSettings
              key={model.resetKey}
              {...model.routing}
              preview={model.preview}
              testIdPrefix={prefix}
            />
            <ModelSpeechSettings
              {...model.speech}
              showGroupHeader
              testIdPrefix={testIdPrefix}
            />
            <ModelAdvancedSettings
              {...model.advanced}
              testIdPrefix={`${prefix}-`}
            />
            <WebSearchSettingsCard
              {...model.webSearch}
              testIdPrefix={testIdPrefix}
            />
            {model.speechModal}
          </div>
        )
      case 'memory':
        return <div className="min-w-0" data-testid={`${prefix}-section-memory`}>{memoryContent}</div>
      case 'skills':
        return <div className="min-w-0" data-testid={`${prefix}-section-skills`}>{skills.content}</div>
      case 'mcp':
        return (
          <div className={LAYOUT_CLASSES.section} data-testid={`${prefix}-section-mcp`}>
            <McpServiceList
              count={mcp.servers.length}
              onAdd={mcp.onStartAdd}
              disabled={mcp.adding || mcp.busy}
              showEmpty={mcp.servers.length === 0 && !mcp.adding && !mcp.readError}
              hideActionBar
              testIdPrefix={prefix}
            >
              {mcp.adding && mcp.addFormContent}
              {mcp.readError && (
                <div role="alert" className="flex items-center justify-between gap-3 text-xs" style={{ color: 'var(--danger)' }}>
                  <span>{mcp.readError}</span>
                  {mcp.onRetryRead && (
                    <ActionButton disabled={mcp.busy} onClick={mcp.onRetryRead}>刷新</ActionButton>
                  )}
                </div>
              )}
              {mcp.servers.length > 0 && (
                <div className="space-y-3">
                  {mcp.servers.map((server) => (
                    <McpServiceCard
                      key={server.id}
                      id={server.id}
                      name={server.name}
                      enabled={server.enabled}
                      transport={server.transport}
                      status={server.status}
                      address={server.address}
                      error={server.error}
                      tools={server.tools}
                      busy={server.busy ?? (mcp.busy || mcp.adding)}
                      testId={`${prefix}-mcp-server-${server.id}`}
                      onEnabledChange={server.onEnabledChange}
                      onToolChange={server.onToolChange}
                      onRetry={server.onRetry}
                      onCancel={server.onCancel}
                      onConfirm={server.onConfirm}
                      onRemove={server.onRemove}
                    />
                  ))}
                </div>
              )}
            </McpServiceList>
          </div>
        )
      case 'permissions':
        return (
          <div className={LAYOUT_CLASSES.section} data-testid={`${prefix}-section-permissions`}>
            <PermissionSettingsContent {...permissions} prefix={prefix} />
          </div>
        )
      case 'data':
        return (
          <DataSettingsContent
            {...data}
            showHeader={false}
            testIdPrefix={testIdPrefix}
          />
        )
      case 'about':
        return (
          <>
            <AboutSettingsContent
              {...aboutProps}
              showHeader={false}
              testIdPrefix={testIdPrefix}
            />
            {aboutModalContent}
          </>
        )
    }
  }

  return (
    <div
      aria-label={rootAriaLabel}
      className={rootClassName ?? 'flex h-full min-h-0 w-full min-w-0 flex-1'}
      style={{ ...layoutProfileStyle('settings'), ...rootStyle }}
      data-layout-profile="settings"
      data-playground-theme={playgroundTheme}
      data-testid={rootTestId}
    >
      <SettingsLayout
        activeSection={activeSection}
        showNavigationTitle={false}
        onClose={onClose}
        onSelect={onSelectSection}
        panelOwnsScroll={embeddedRoleShelf}
        prefix={prefix}
      >
        {blockingContent ?? (
          embeddedRoleShelf ? roleShelfContent : (
            <>
              <SettingsPageHeader {...SETTINGS_PAGE_HEADERS[activeSection]} action={headerAction} spacing="layout" />
              {renderSection()}
            </>
          )
        )}
      </SettingsLayout>
    </div>
  )
}
