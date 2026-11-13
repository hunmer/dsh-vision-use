/**
 * dsh-vision-use / agent-preset
 *
 * 挂载在「只读视觉预设」里的最小插件，双保险地把子会话变成"零工具执行"：
 * 1. tools.restrict({ allow: [] })：屏蔽从全局层/祖先层继承来的所有工具
 *    （本插件的 vision_describe、MCP 工具等都不再出现在子会话的工具列表里）；
 * 2. tools.guard()：任何工具调用一律拒绝执行，连第三方插件直接注册到
 *    子会话自有层里的工具（例如 OPS 发现类工具）也无法真正运行。
 *
 * 视觉子会话不需要任何工具，只用文字描述图片，因此这里选择最严格的限制。
 *
 * @module dsh-vision-use/agent-preset
 */

export const inject = ['tools']

export function apply(ctx) {
  ctx.effect(() => ctx.tools.restrict({ allow: [] }), 'dsh-vision-use:preset-deny-inherited-tools')
  ctx.tools.guard(() => '只读视觉会话不执行任何工具调用：请直接阅读随附图片并用文字回答读图请求。')
}
