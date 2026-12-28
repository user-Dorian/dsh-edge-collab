// 模块解析桩（测试专用）：宿主插件的 @deepseek-ai/* 依赖只在 dsh 运行时
// profile 里可用；单测把这两个入口换成最小桩（defineTool 原样返回定义对象、
// TypertRemoteService 空基类），让 lib/index.js 可被裸 node --test 加载。
const MAP = {
  '@deepseek-ai/dsh-tools': new URL('./stub-dsh-tools.mjs', import.meta.url).href,
  '@deepseek-ai/dsh-typert-protocol': new URL('./stub-typert.mjs', import.meta.url).href,
}

export async function resolve(specifier, context, next) {
  const hit = MAP[specifier]
  if (hit) return { url: hit, shortCircuit: true }
  return next(specifier, context)
}
