/**
 * dsh-vision-use
 *
 * 让当前不支持视觉能力的主模型借助「只读视觉子会话」读图：
 * - 视觉路由优先选同服务商声明了 image 输入能力的模型，否则取其他服务商的视觉模型；
 * - 调用方显式指定 provider/model 时按选择执行；
 * - 子会话使用只读 agent preset（仅 persona，不挂任何 fs/bash 工具），
 *   通过 `delivery: 'caller'` 同步取回文本结果。
 */
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'

export const inject = ['tools']

const PRESET_ID = 'dsh-vision-reader'
const DEFAULT_PROMPT =
  '详细描述这张图片的内容：主体、场景、文字（尽量逐字转录）、界面元素、配色与任何值得注意的细节。'
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_CATALOG_TTL_MS = 30_000

const PRESET_PERSONA = [
  '你是一个只读的视觉观察会话（vision reader）。',
  '你的唯一职责是查看随附的图片，并用文字回答委派方的读图请求。',
  '你不具备、也永远不会使用任何文件、命令、网络或修改类工具；不要尝试执行操作，也不要索取额外权限。',
  '只描述图片中真实可见的内容，不要臆测画面之外的上下文；无法辨认时直接说明。',
  '涉及文字、代码、表格或界面元素时，尽量逐字、逐项准确转录，并保持结构清晰。',
  '使用与委派方请求相同的语言作答。',
].join('\n')

const jsonOutput = (description) => ({
  schema: { type: 'object', additionalProperties: true, description },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
})

const errText = (error) => (error instanceof Error ? error.message : String(error))

/** 本插件自己抛出的错误，避免被外层统一包装成「执行失败」。 */
class VisionToolError extends Error {
  name = 'VisionToolError'
}

/** 工具返回值必须是 lossless JSON：剔除 undefined 字段与数组空位。 */
function jsonSafe(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map((item) => jsonSafe(item))
  }
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = jsonSafe(item)
    }
    return out
  }
  return value
}

function asString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asPositiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback
}

function resolveConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    provider: asString(config.provider),
    model: asString(config.model),
    prompt: asString(config.prompt) ?? DEFAULT_PROMPT,
    timeoutMs: asPositiveInt(config.timeoutMs, DEFAULT_TIMEOUT_MS),
    catalogTtlMs: asPositiveInt(config.catalogTtlMs, DEFAULT_CATALOG_TTL_MS),
    agentPreset: asString(config.agentPreset) ?? PRESET_ID,
    subagentProvider: asString(config.subagentProvider) ?? 'spawn',
    registerPreset: config.registerPreset !== false,
  }
}

/* ------------------------------------------------------------------ *
 * 只读 agent preset
 * ------------------------------------------------------------------ */

function presetDocument(id) {
  return {
    id,
    name: '视觉读图（只读）',
    description: '只读视觉子会话：仅包含 persona，不挂载任何工具，用于让文本模型查看图片。',
    order: 90,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: PRESET_PERSONA,
          complete: true,
          includeRuntimeContext: false,
        },
      },
      {
        id: 'no-inherited-tools',
        name: 'dsh-vision-use/agent-preset',
      },
    ],
  }
}

/**
 * 确保只读预设已注册。重复注册（插件热重载）时不视为错误。
 * @returns {Promise<{ id: string, owned: boolean }>}
 */
async function ensurePreset(ctx, id) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    throw new Error('agentPresets 服务不可用，无法注册只读视觉预设；请确认 @deepseek-ai/dsh-agent-preset-registry 已启用。')
  }
  const existing = (await presets.list()).find((row) => row.id === id)
  if (existing !== undefined) {
    if (existing.broken) {
      throw new Error(`agent preset「${id}」注册失败：${existing.broken}`)
    }
    return { id, owned: false }
  }
  try {
    const unregister = await presets.register(presetDocument(id))
    const registered = (await presets.list()).find((row) => row.id === id)
    if (registered?.broken) {
      throw new Error(`agent preset「${id}」挂载失败：${registered.broken}`)
    }
    return { id, owned: true, unregister }
  } catch (error) {
    if (!/Duplicate agent preset/i.test(errText(error))) throw error
    return { id, owned: false }
  }
}

/* ------------------------------------------------------------------ *
 * 图片读取
 * ------------------------------------------------------------------ */

function sniffImageMediaType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5])
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return undefined
}

function decodeBase64Payload(input) {
  let payload = input.trim()
  if (payload.startsWith('data:')) {
    const comma = payload.indexOf(',')
    if (comma < 0) throw new Error('base64 参数看起来是 data URI，但缺少逗号分隔的数据部分。')
    payload = payload.slice(comma + 1)
  }
  payload = payload.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (payload === '') throw new Error('base64 参数为空。')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    throw new Error('base64 参数包含非法的 base64 字符。')
  }
  const padding = (4 - (payload.length % 4)) % 4
  if (padding > 0) payload += '='.repeat(padding)
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.length === 0) throw new Error('base64 参数解码后为空。')
  return new Uint8Array(bytes)
}

async function loadImageBytes(args, exec) {
  const path = asString(args.path)
  const base64 = asString(args.base64)
  if (path !== undefined && base64 !== undefined) {
    throw new Error('path 与 base64 只能提供其中一个。')
  }
  if (path === undefined && base64 === undefined) {
    throw new Error('必须提供图片文件路径 path，或图片的 base64 数据 base64。')
  }
  if (base64 !== undefined) {
    return { bytes: decodeBase64Payload(base64), name: 'pasted-image' }
  }
  const sessionCwd = (() => {
    try {
      return exec.agent?.session?.header?.cwd
    } catch {
      return undefined
    }
  })()
  const absolute = isAbsolute(path) ? path : resolvePath(sessionCwd ?? process.cwd(), path)
  let bytes
  try {
    bytes = await readFile(absolute)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error(`图片文件不存在：${absolute}`)
    if (error && error.code === 'EISDIR') throw new Error(`path 指向目录而不是图片文件：${absolute}`)
    throw new Error(`读取图片文件失败（${absolute}）：${errText(error)}`)
  }
  return { bytes: new Uint8Array(bytes), name: absolute.split(/[\\/]/).pop() }
}

async function saveImage(ctx, loaded) {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    throw new Error('attachments 服务不可用，无法读取图片；请确认 @deepseek-ai/dsh-attachment-local 已启用。')
  }
  const mediaType = sniffImageMediaType(loaded.bytes)
  if (mediaType === undefined) {
    throw new Error('无法识别的图片格式：仅支持 PNG、JPEG、GIF、WebP。')
  }
  const limit = attachments.imageLimits?.maxImageBytes
  if (typeof limit === 'number' && loaded.bytes.length > limit) {
    throw new Error(`图片体积 ${loaded.bytes.length} 字节，超过上限 ${limit} 字节。`)
  }
  try {
    return await attachments.saveImage({ data: loaded.bytes, mediaType, name: loaded.name })
  } catch (error) {
    throw new Error(`图片附件保存失败：${errText(error)}`)
  }
}

/* ------------------------------------------------------------------ *
 * 视觉模型目录与路由选择
 * ------------------------------------------------------------------ */

function modalityStatus(inputModalities) {
  if (!Array.isArray(inputModalities)) return 'unknown'
  return inputModalities.includes('image') ? 'vision' : 'text-only'
}

function routeFromModel(info, providerName) {
  return {
    provider: info.provider,
    providerName,
    model: info.id,
    name: info.name ?? info.id,
    description: info.description,
    status: modalityStatus(info.inputModalities),
  }
}

async function collectRoutes(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('llm 服务不可用，无法枚举视觉模型。')
  const providers = llm.listProviders()
  const routes = []
  const errors = []
  for (const provider of providers) {
    let models
    try {
      models = await llm.listModels(provider.id)
    } catch (error) {
      errors.push(`${provider.id}: ${errText(error)}`)
      continue
    }
    for (const model of models ?? []) {
      routes.push(routeFromModel(model, provider.name))
    }
  }
  return { providers: providers.map((p) => ({ id: p.id, name: p.name })), routes, errors }
}

function parentRouteOf(agent) {
  let config
  try {
    config = agent?.session?.requestHeader?.()?.config
  } catch {
    config = undefined
  }
  return {
    provider: asString(config?.provider) ?? asString(agent?.options?.provider),
    model: asString(config?.model) ?? asString(agent?.options?.model),
  }
}

/**
 * 在目录中按优先级挑选一条视觉路由。
 * @returns {{ route: object, reason: string } | undefined}
 */
function pickRoute(routes, parent) {
  const usable = (route) => route.status !== 'text-only'
  const tiers = [
    (r) => r.status === 'vision' && r.provider === parent.provider,
    (r) => r.status === 'vision' && r.provider !== parent.provider,
    (r) => r.status === 'unknown' && r.provider === parent.provider,
    (r) => r.status === 'unknown' && r.provider !== parent.provider,
  ]
  const reasons = ['same-provider-vision', 'cross-provider-vision', 'same-provider-unknown', 'cross-provider-unknown']
  for (let i = 0; i < tiers.length; i += 1) {
    const found = routes.find((route) => usable(route) && tiers[i](route))
    if (found !== undefined) return { route: found, reason: reasons[i] }
  }
  return undefined
}

function visionRouteList(routes) {
  return routes
    .filter((route) => route.status !== 'text-only')
    .map((route) => ({
      provider: route.provider,
      providerName: route.providerName,
      model: route.model,
      name: route.name,
      description: route.description,
      imageInput: route.status === 'vision' ? 'yes' : 'unknown',
    }))
}

function visionHints(catalog) {
  return formatRouteHints(visionRouteList(catalog.routes))
}

async function resolveTargetRoute(ctx, args, config, exec, getCatalog) {
  const llm = ctx.get('llm')
  const parent = parentRouteOf(exec.agent)
  const explicitProvider = asString(args.provider)
  const explicitModel = asString(args.model)

  // 1) 调用参数里显式指定：provider + model / 仅 provider / 仅 model
  if (explicitProvider !== undefined && explicitModel !== undefined) {
    const info = await resolveRouteInfo(llm, explicitProvider, explicitModel, exec.signal)
    const providerName = llm.listProviders().find((provider) => provider.id === explicitProvider)?.name
    const route = routeFromModel(info, providerName)
    if (route.status === 'text-only') {
      const catalog = await getCatalog()
      throw new VisionToolError(
        `指定的模型 ${explicitProvider}/${explicitModel} 未声明 image 输入能力。可用视觉路由：\n${visionHints(catalog)}`,
      )
    }
    return { route, reason: 'explicit' }
  }

  if (explicitProvider !== undefined) {
    const catalog = await getCatalog()
    const candidates = catalog.routes.filter((route) => route.provider === explicitProvider && route.status !== 'text-only')
    const route = candidates.find((item) => item.status === 'vision') ?? candidates[0]
    if (route !== undefined) return { route, reason: 'explicit-provider' }
    const providerName = findProviderName(catalog, explicitProvider)
    throw new Error(
      `服务商「${explicitProvider}」${providerName ? `（${providerName}）` : ''}下没有可用的视觉模型。可用视觉路由：\n${visionHints(catalog)}`,
    )
  }

  if (explicitModel !== undefined) {
    const catalog = await getCatalog()
    const matches = catalog.routes.filter((route) => route.model === explicitModel)
    const preferred = matches
      .filter((route) => route.status === 'vision')
      .sort((a, b) => Number(b.provider === parent.provider) - Number(a.provider === parent.provider))
    const route = preferred[0] ?? matches.find((item) => item.provider === parent.provider) ?? matches[0]
    if (route !== undefined) {
      if (route.status === 'text-only') {
        throw new Error(`模型 ${route.provider}/${explicitModel} 未声明 image 输入能力。可用视觉路由：\n${visionHints(catalog)}`)
      }
      return { route, reason: 'explicit-model' }
    }
    if (parent.provider !== undefined) {
      try {
        const info = await resolveRouteInfo(llm, parent.provider, explicitModel, exec.signal)
        const resolved = routeFromModel(info, findProviderName(catalog, parent.provider))
        if (resolved.status !== 'text-only') return { route: resolved, reason: 'explicit-model' }
      } catch {
        // 继续报错
      }
    }
    throw new Error(`找不到模型「${explicitModel}」的可用视觉路由。可用视觉路由：\n${visionHints(catalog)}`)
  }

  // 2) 插件配置里的默认视觉路由（配置是偏好，不可用时回退到自动选择）
  if (config.provider !== undefined || config.model !== undefined) {
    try {
      const catalog = await getCatalog()
      const provider = config.provider ?? parent.provider
      let model = config.model
      if (model === undefined && provider !== undefined) {
        const candidates = catalog.routes.filter((route) => route.provider === provider && route.status !== 'text-only')
        model = (candidates.find((route) => route.status === 'vision') ?? candidates[0])?.model
      }
      if (provider !== undefined && model !== undefined) {
        const info = await resolveRouteInfo(llm, provider, model, exec.signal)
        const route = routeFromModel(info, findProviderName(catalog, provider))
        if (route.status !== 'text-only') return { route, reason: 'config' }
      }
    } catch {
      // 配置路由不可用：继续自动选择
    }
  }

  // 3) 自动选择：同服务商视觉模型 → 其他服务商视觉模型
  const catalog = await getCatalog()
  const picked = pickRoute(catalog.routes, parent)
  if (picked !== undefined) return picked

  throw new Error(
    `没有任何模型声明了图像输入能力。请在 dsh 配置中启用一个支持 image 输入的模型。\n已枚举到的路由：\n${formatRouteHints(
      catalog.routes.map((route) => ({
        provider: route.provider,
        model: route.model,
        name: route.name,
        imageInput: route.status === 'vision' ? 'yes' : route.status,
      })),
    )}`,
  )
}

function findProviderName(catalog, providerId) {
  return catalog.providers.find((provider) => provider.id === providerId)?.name
}

async function resolveRouteInfo(llm, provider, model, signal) {
  try {
    return await llm.resolveModelInfo(provider, model, signal)
  } catch (error) {
    throw new Error(`无法解析模型路由 ${provider}/${model}：${errText(error)}`)
  }
}

function formatRouteHints(routes) {
  if (routes.length === 0) return '（无）'
  return routes
    .slice(0, 40)
    .map((route) => `- ${route.provider}/${route.model}${route.name ? `（${route.name}）` : ''}`)
    .join('\n')
}

/* ------------------------------------------------------------------ *
 * 子会话
 * ------------------------------------------------------------------ */

function buildInstruction(userPrompt, config) {
  return [
    '你是一个只读的视觉观察子会话。请查看随附图片，并完成下面这次读图委派。',
    '',
    '读图请求：',
    userPrompt || config.prompt,
  ].join('\n')
}

function collectText(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

async function assertPresetAvailable(ctx, config) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    throw new VisionToolError('agentPresets 服务不可用，无法使用只读视觉预设。')
  }
  const row = (await presets.list()).find((item) => item.id === config.agentPreset)
  if (row === undefined) {
    throw new VisionToolError(
      `只读视觉预设「${config.agentPreset}」没有注册（插件配置 registerPreset 可能被关闭）。为保证子会话只读，本工具拒绝在没有该预设的情况下读图。`,
    )
  }
  if (row.broken) {
    throw new VisionToolError(`只读视觉预设「${config.agentPreset}」挂载失败：${row.broken}`)
  }
}

async function runVisionSubagent(ctx, config, exec, route, instruction, attachment) {
  const subagents = ctx.get('subagents')
  if (subagents === undefined) {
    throw new VisionToolError('subagents 服务不可用，无法启动视觉子会话；请确认 @deepseek-ai/dsh-subagent 已启用。')
  }
  await assertPresetAvailable(ctx, config)
  // DSH 0.2.2 起 SubagentRuntime 不再公开 list()，只提供 getProvider(name)。
  // 因此按配置名 → spawn 的顺序探测；fork provider 不支持 agentPreset，
  // 会把只读视觉预设退化成继承父上下文，所以不作为回退目标。
  const candidates = [config.subagentProvider, 'spawn']
  let providerName
  if (typeof subagents.getProvider === 'function') {
    providerName = candidates.find((name) => subagents.getProvider(name) !== undefined)
  } else {
    const providers = typeof subagents.list === 'function' ? subagents.list() : []
    providerName = candidates.find((name) => providers.includes(name)) ?? providers[0]
  }
  if (providerName === undefined) {
    throw new VisionToolError(
      `没有已注册的只读视觉 subagent provider（尝试：${candidates.join('、')}）。` +
        '请确认 @deepseek-ai/dsh-subagent-spawn-in-process 已启用，或用插件配置 subagentProvider 指定。',
    )
  }

  const controller = new AbortController()
  let timedOut = false
  const onParentAbort = () => controller.abort(exec.signal.reason)
  if (exec.signal.aborted) throw exec.signal.reason ?? new Error('调用已取消')
  exec.signal.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`视觉子会话超时（${config.timeoutMs} ms）`))
  }, config.timeoutMs)

  let activation
  try {
    // DSH 0.2.2 的 SubagentRuntime.startActivation(spec) 读取的是扁平 spec：
    // spec.provider / spec.parent / spec.prompt / spec.agentPreset / spec.agentOptions
    // 直接位于顶层（dsh-subagent/lib/index.js startActivation 里访问 spec.parent.id）。
    // 早期实现误把这几项包在 request 对象里，会导致 "Cannot read properties of undefined (reading 'id')"。
    activation = await subagents.startActivation({
      provider: providerName,
      label: 'vision-reader',
      prompt: [
        { type: 'text', text: instruction },
        { type: 'image', attachment },
      ],
      parent: exec.agent,
      agentPreset: config.agentPreset,
      agentOptions: { provider: route.provider, model: route.model },
      signal: controller.signal,
      delivery: 'caller',
    })
    const result = await activation.result
    if (result === undefined || result === null) {
      throw new VisionToolError('视觉子会话没有返回结果。')
    }
    const text = collectText(result.output)
    if (result.stopReason === 'completed') {
      if (text === '') throw new VisionToolError('视觉子会话没有返回任何文本内容。')
      return { text, stopReason: result.stopReason }
    }
    if (result.stopReason === 'max-tokens' && text !== '') {
      return {
        text,
        stopReason: result.stopReason,
        warning: '视觉子会话的回答因输出长度上限被截断，描述可能不完整。',
      }
    }
    const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic.trim() !== '' ? `：${result.diagnostic}` : ''
    throw new VisionToolError(`视觉子会话未正常完成（stopReason: ${result.stopReason}）${diagnostic}`)
  } catch (error) {
    if (error instanceof VisionToolError) throw error
    const reason = controller.signal.reason
    if (timedOut || (reason instanceof Error && reason.message.includes('超时'))) {
      throw new VisionToolError(`视觉子会话超时（${config.timeoutMs} ms），可调大插件配置 timeoutMs。`)
    }
    if (exec.signal.aborted) throw exec.signal.reason ?? new VisionToolError('调用已取消')
    throw new VisionToolError(`视觉子会话执行失败：${errText(error)}`)
  } finally {
    clearTimeout(timer)
    exec.signal.removeEventListener('abort', onParentAbort)
    try {
      activation?.dispose?.()
    } catch {
      // 清理失败不影响结果
    }
  }
}

/* ------------------------------------------------------------------ *
 * 插件主体
 * ------------------------------------------------------------------ */

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const state = { catalog: undefined, catalogAt: 0 }
  const presetState = { ready: undefined }

  async function ensurePresetReady() {
    if (!config.registerPreset) return
    if (presetState.ready === undefined) {
      presetState.ready = ensurePreset(ctx, config.agentPreset).catch((error) => {
        presetState.ready = undefined
        throw error
      })
    }
    await presetState.ready
  }

  async function safeCatalog(cfg, refresh = false) {
    const now = Date.now()
    if (!refresh && state.catalog !== undefined && now - state.catalogAt < cfg.catalogTtlMs) {
      return state.catalog
    }
    const catalog = await collectRoutes(ctx)
    state.catalog = catalog
    state.catalogAt = now
    return catalog
  }

  ctx.effect(() => {
    let disposed = false
    void ensurePresetReady().catch((error) => {
      if (!disposed) ctx.logger?.warn?.(`dsh-vision-use: ${errText(error)}`)
    })
    return () => {
      disposed = true
      void Promise.resolve(presetState.ready)
        .then((preset) => {
          if (preset?.owned && typeof preset.unregister === 'function') return preset.unregister().catch(() => {})
          return undefined
        })
        .catch(() => {})
    }
  }, 'dsh-vision-use:preset')

  const describeTool = {
    name: 'vision_describe',
    description: [
      '让一个只读视觉子会话查看图片，并把视觉模型读到的内容以文本返回给你。',
      '',
      '使用场景：当前模型无法直接看图时，用本工具读取图片并在后续推理中使用返回的描述。',
      '视觉路由选择顺序：显式指定的 provider/model → 插件配置的默认视觉路由 → 同服务商声明了 image 输入能力的模型 → 其他服务商的视觉模型。',
      '子会话是只读的，没有文件/命令/网络工具；它只负责描述图片。',
      'path 与 base64 二选一；base64 支持裸 base64 字符串或 data:image/...;base64,... 形式。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: '图片文件路径（相对路径按当前会话工作目录解析）。与 base64 二选一。',
        },
        base64: {
          type: 'string',
          description: '图片的 base64 数据（裸 base64 或 data URI）。与 path 二选一。支持 PNG/JPEG/GIF/WebP。',
        },
        prompt: {
          type: 'string',
          description: '本次读图的具体问题或关注点；省略时使用插件配置的默认描述指令。',
        },
        provider: {
          type: 'string',
          description: '指定视觉模型所属服务商 id（如 llm-deepseek 中的 provider）。省略则自动选择。',
        },
        model: {
          type: 'string',
          description: '指定视觉模型 id。省略则按同服务商优先的规则自动选择。',
        },
      },
    },
    output: jsonOutput('视觉子会话返回的图片描述与所用路由。'),
    timeoutMs: config.timeoutMs + 15000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      await ensurePresetReady()
      const loaded = await loadImageBytes(input, exec)
      const attachment = await saveImage(ctx, loaded)
      const selection = await resolveTargetRoute(ctx, input, config, exec, () => safeCatalog(config, false))
      const instruction = buildInstruction(asString(input.prompt), config)
      const { text, stopReason, warning } = await runVisionSubagent(ctx, config, exec, selection.route, instruction, attachment)
      return jsonSafe({
        description: text,
        provider: selection.route.provider,
        providerName: selection.route.providerName,
        model: selection.route.model,
        modelName: selection.route.name,
        selection: selection.reason,
        imageInput: selection.route.status === 'vision' ? 'yes' : 'unknown',
        mediaType: attachment.mediaType,
        width: attachment.width,
        height: attachment.height,
        bytes: attachment.bytes,
        stopReason,
        ...(warning === undefined ? {} : { warning }),
      })
    },
  }

  const modelsTool = {
    name: 'vision_models',
    description: [
      '列出当前 dsh 中可用于读图的视觉模型路由，并标出按“同服务商优先”规则会选中的那一个。',
      '返回：当前会话路由、推荐视觉路由、同服务商的视觉模型、其他服务商的视觉模型。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refresh: {
          type: 'boolean',
          description: '忽略短时缓存，重新枚举 llm 模型目录。',
        },
      },
    },
    output: jsonOutput('视觉模型路由清单与推荐项。'),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const catalog = await safeCatalog(config, input.refresh === true)
      const parent = parentRouteOf(exec.agent)
      const picked = pickRoute(catalog.routes, parent)
      const all = visionRouteList(catalog.routes)
      return jsonSafe({
        current: {
          provider: parent.provider,
          model: parent.model,
          imageInput: catalog.routes.find((r) => r.provider === parent.provider && r.model === parent.model)?.status ?? 'unknown',
        },
        recommended:
          picked === undefined
            ? null
            : {
                provider: picked.route.provider,
                providerName: picked.route.providerName,
                model: picked.route.model,
                name: picked.route.name,
                reason: picked.reason,
                configured: config.provider !== undefined || config.model !== undefined,
              },
        sameProvider: all.filter((route) => route.provider === parent.provider),
        otherProviders: all.filter((route) => route.provider !== parent.provider),
        providers: catalog.providers,
        errors: catalog.errors,
      })
    },
  }

  const disposers = [ctx.tools.register(describeTool), ctx.tools.register(modelsTool)]
  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 清理失败不影响其他工具
      }
    }
  }, 'dsh-vision-use:tools')
}
