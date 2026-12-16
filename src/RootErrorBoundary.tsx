import React from 'react'

interface RootErrorBoundaryState {
  hasError: boolean
}

/**
 * 根级渲染错误边界：防止任意子树渲染异常导致整个桌面窗口白屏且无恢复入口。
 */
export class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  RootErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false }
  }

  static getDerivedStateFromError(): RootErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error): void {
    console.error('[RootErrorBoundary] Uncaught render error:', error.name)
  }

  private handleReload = () => {
    window.location.reload()
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            height: '100vh',
            padding: '24px',
            textAlign: 'center',
            background: 'var(--bg-canvas, #f7f8fa)',
            color: 'var(--text-primary, #1f2328)',
            gap: '12px',
          }}
        >
          <div style={{ fontSize: '18px', fontWeight: 600 }}>界面遇到了意外错误</div>
          <div style={{ fontSize: '13px', opacity: 0.72, maxWidth: '400px' }}>
            你的对话与本地数据都安全保存在本地数据库中，点击下方按钮即可重新加载恢复。
          </div>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              marginTop: '8px',
              padding: '8px 18px',
              borderRadius: '8px',
              border: 'none',
              background: 'var(--accent, #2563eb)',
              color: '#ffffff',
              fontSize: '13px',
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            重新加载界面
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
