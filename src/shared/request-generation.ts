/** 卸载或切换数据源时，异步读取可能仍未返回。递增同一计数器使旧响应失效，
 * 必须使用清理时的最新代数，不能恢复到挂载时捕获的值。 */
export function invalidateRequests(...generations: Array<{ current: number }>): void {
  for (const generation of generations) generation.current++
}
