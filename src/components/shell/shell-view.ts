export type ShellView =
  | 'chat'
  | 'scheduler'
  | 'skills'
  | 'memory'
  | 'world'
  | 'moments'
  | 'journal'
  | 'keepsakes'
  | 'assets'
  | 'cast'
  | 'wardrobe'
  | 'culture'
  | 'home'
  | 'footprints'
  | 'settings'
  | 'debug'
  | 'playground'

export type WorldTab = 'moments' | 'journal' | 'keepsakes' | 'assets' | 'cast' | 'wardrobe' | 'culture' | 'home' | 'footprints'

/**
 * 背景：此前 isWorldView / worldTabFromView 与 WorldTab 定义在 WorldHub.tsx 内并被 shell/index.ts、NavigationRail、PrimarySidebar 静态导入，
 * 导致 App.tsx 对 WorldHub 的 React.lazy 拆包失效，首屏主包被迫打入整套人物世界面板。
 * 设计意图：将纯视图类型与路由辅助函数留在零组件依赖的 shell-view.ts，保证首屏侧栏与导轨静态导入链彻底与 WorldHub 解耦。
 * 关键约束：WorldHub.tsx 可继续重导出这些符号兼容测试与样张，但壳层入口文件禁止再静态导入 ./WorldHub。
 */
export function isWorldView(view: ShellView): boolean {
  return view === 'world' || view === 'moments' || view === 'journal' || view === 'keepsakes' || view === 'assets' || view === 'cast' || view === 'wardrobe' || view === 'culture' || view === 'home' || view === 'footprints'
}

export function worldTabFromView(view: ShellView): WorldTab {
  if (view === 'assets') return 'wardrobe'
  if (view === 'cast' || view === 'moments' || view === 'journal' || view === 'keepsakes' || view === 'wardrobe' || view === 'culture' || view === 'home' || view === 'footprints') return view
  return 'moments'
}
