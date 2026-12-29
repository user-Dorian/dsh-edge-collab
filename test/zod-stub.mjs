// 测试桩：最小 zod 语义（仅覆盖 lib/typert.host.js 使用的链式 API）。
// 单测环境无 zod 包（宿主 profile 树 hoist）；此桩做真实结构校验：必填缺失/
// 类型不符/nullable/optional/passthrough 与 zod v3 同语义，供 schema 对账测试用。
class Schema {
	constructor(check) {
		this._check = check
	}
	parse(value) { return this._parse(value, '$') }
	_parse(value, path) { return this._check(value, path) }
	nullable() {
		const self = this
		return new Schema((v, p) => (v === null ? null : self._parse(v, p)))
	}
	optional() {
		const self = this
		return new Schema((v, p) => (v === undefined ? undefined : self._parse(v, p)))
	}
	passthrough() { return this }
}

const fail = (path, expected, value) => {
	throw new Error(`zod-stub: expected ${expected} at ${path}, got ${JSON.stringify(value)}`)
}

const parseInner = (schema, value, path) => (typeof schema?._parse === 'function' ? schema._parse(value, path) : schema.parse(value))

const z = {
	string: () => new Schema((v, p) => { if (typeof v !== 'string') fail(p, 'string', v); return v }),
	number: () => new Schema((v, p) => { if (typeof v !== 'number' || Number.isNaN(v)) fail(p, 'number', v); return v }),
	boolean: () => new Schema((v, p) => { if (typeof v !== 'boolean') fail(p, 'boolean', v); return v }),
	any: () => new Schema((v) => v),
	array: (inner) => new Schema((v, p) => {
		if (!Array.isArray(v)) fail(p, 'array', v)
		return v.map((item, i) => parseInner(inner, item, `${p}[${i}]`))
	}),
	enum: (values) => new Schema((v, p) => {
		if (!values.includes(v)) fail(p, `enum(${values.join('|')})`, v)
		return v
	}),
	object: (shape) => new Schema((v, p) => {
		if (v === null || typeof v !== 'object' || Array.isArray(v)) fail(p, 'object', v)
		const out = { ...v }
		for (const [key, field] of Object.entries(shape)) {
			const val = parseInner(field, key in v ? v[key] : undefined, `${p}.${key}`)
			if (val === undefined) delete out[key]
			else out[key] = val
		}
		return out
	}),
}

export default z
