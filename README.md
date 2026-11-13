# dsh-vision-use

[![npm version](https://img.shields.io/npm/v/dsh-vision-use.svg)](https://www.npmjs.com/package/dsh-vision-use)
[![license](https://img.shields.io/npm/l/dsh-vision-use.svg)](./LICENSE)

让**不支持视觉能力的主模型**（例如纯文本模型）通过一个**只读视觉子会话**读图，并把视觉模型看到的内容作为工具结果返回。

> Let a text-only model "see" images through a read-only vision sub-session. Supports image paths and base64, and prefers a vision model from the same provider.

![icon](./icon.svg)

## 能力

- `vision_describe`：传入图片文件路径或 base64（裸 base64 / `data:image/...;base64,...` 均可），由一个只读视觉子会话读图并返回文字描述。
- `vision_models`：列出当前 dsh 中的视觉模型路由，标出当前会话路由、同服务商视觉模型、其他服务商视觉模型，以及按规则会被选中的推荐路由。

## 视觉路由选择顺序

1. 调用参数显式指定 `provider` + `model`（或单独 `provider` / `model`）；
2. 插件配置里的默认 `provider` / `model`；
3. 当前会话所属服务商下、声明了 `image` 输入能力的模型；
4. 其他服务商的视觉模型；
5. 若某模型未声明 `inputModalities`，视为“能力未知”，排在明确支持视觉的模型之后作为兜底。

显式指定的模型若明确不支持 `image` 输入，会直接报错并列出可用视觉路由，不会静默换模型。

## 只读子会话

插件安装时注册一个只读 agent preset `dsh-vision-reader`：

- 只包含 `@deepseek-ai/dsh-persona`（`complete: true`）与工具封锁插件 `dsh-vision-use/agent-preset`（`agent-preset.js`）；
- `agent-preset.js` 用 `tools.restrict({ allow: [] })` 屏蔽所有继承来的全局工具，并用 `tools.guard()` 拒绝任何工具执行；
- 子会话通过 `subagents.startActivation` 以 `delivery: 'caller'` 启动，同步等待结果，不向父会话发通知。

因此视觉子会话只能看图并作答，无法读写文件或执行命令。

## 安装

### 通过 npm 安装

```bash
npm install dsh-vision-use
```

然后把包作为 bundle 装进当前 profile：

```
plugin_manager({ action: 'install_bundle', target: 'dsh-vision-use' })
```

### 通过本地目录安装

在 dsh 中使用插件管理器安装本目录（bundle）：

```
plugin_manager({ action: 'install_bundle', target: 'E:\\dsh-plugins\\dsh-vision-use' })
```

安装后插件行出现在 profile 的 `cordis.patch.yml`（由插件管理器写入），工具在下一轮对话可用。

## 配置

`cordis.patch.yml` 中本插件的 `config`：

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `provider` | string | 无 | 默认视觉模型服务商 id |
| `model` | string | 无 | 默认视觉模型 id |
| `prompt` | string | 内置描述指令 | 未在调用中提供 `prompt` 时使用的读图指令 |
| `timeoutMs` | number | `180000` | 单次读图子会话超时（毫秒） |
| `catalogTtlMs` | number | `30000` | 模型目录缓存时长（毫秒） |
| `agentPreset` | string | `dsh-vision-reader` | 子会话使用的 agent preset id |
| `subagentProvider` | string | `spawn` | subagent provider 名称，不存在时回退到 `spawn` 或第一个可用 provider |
| `registerPreset` | boolean | `true` | 是否自动注册只读视觉 preset |

示例：

```yaml
- insert:
    - id: dsh-vision-use
      name: 'dsh-vision-use'
      config:
        provider: llm-deepseek
        model: deepseek-flash
        timeoutMs: 180000
```

## 工具参数

### `vision_describe`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 二选一 | 图片路径；相对路径按会话工作目录解析 |
| `base64` | string | 二选一 | 图片 base64，或 data URI |
| `prompt` | string | 否 | 本次读图的具体问题 |
| `provider` | string | 否 | 指定视觉模型服务商 id |
| `model` | string | 否 | 指定视觉模型 id |

返回：`description`、`provider`、`providerName`、`model`、`modelName`、`selection`（选择原因）、`imageInput`、`mediaType`、`width`、`height`、`bytes`、`stopReason`；输出被长度上限截断时额外带 `warning`。

支持的图片格式：PNG、JPEG、GIF、WebP。

### `vision_models`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `refresh` | boolean | 否 | 忽略缓存重新枚举模型目录 |

## 依赖

- `@deepseek-ai/dsh-tools`（工具注册）
- `@deepseek-ai/dsh-llm`（模型目录与 `inputModalities`）
- `@deepseek-ai/dsh-subagent`（`spawn` provider）
- `@deepseek-ai/dsh-agent-preset-registry` + `@deepseek-ai/dsh-persona`（只读 preset）
- `@deepseek-ai/dsh-attachment-local`（图片附件存储）

## 限制

- **只读由预设保证**：子会话挂载 `dsh-vision-reader` 预设，预设只含 persona 与一个「工具封锁」小插件（`agent-preset.js`）：
  - `tools.restrict({ allow: [] })` 屏蔽从全局层/祖先层继承的全部工具（本插件的 `vision_describe`、MCP 工具、shell/文件工具都不再出现）；
  - `tools.guard()` 对任何工具调用一律拒绝执行，连第三方插件直接注册到子会话自有层的工具也无法运行。
  因此子会话无法读文件、跑命令、访问网络或修改任何内容。
- 子会话的沙箱与权限继承遵循 dsh subagent 的内置规则（父会话的显式 sandbox 覆盖会被继承，审批固定为 `never`，即需要审批的操作自动拒绝）；`startActivation` 本身不接受权限预设参数。
- 只读预设注册失败（例如 `agentPresets` 服务不可用时）工具会直接报错，而不会退化成带工具的子会话。
- 图片需先落盘为 dsh 附件；超过 attachment 图片大小/像素上限时返回明确错误。
- 子会话与主会话共享同一个视觉模型的路由能力上限：模型未声明 `inputModalities` 时按“能力未知”处理并允许尝试。
- 输出被 `max-tokens` 截断时仍会返回已获得的部分描述，并在结果里附带 `warning` 字段。

## 链接

- GitHub：<https://github.com/hunmer/dsh-vision-use>
- npm：<https://www.npmjs.com/package/dsh-vision-use>

## 许可

[MIT](./LICENSE)

