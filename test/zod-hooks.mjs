// 模块解析桩（测试专用）：把 `zod` 指到 test/zod-stub.mjs，供 typert 宿主
// schema 对账测试在裸 node --test 下加载 lib/typert.host.js。
export async function resolve(specifier, context, next) {
	if (specifier === 'zod') {
		return { url: new URL('./zod-stub.mjs', import.meta.url).href, shortCircuit: true }
	}
	return next(specifier, context)
}
