# responses-max-output

一个 magpie 网关中间件（middleware）插件：**给没写 `max_output_tokens` 的 Responses 请求补上回复上限**，专治上游默认只给 1024 token 的供应商。

## 为什么需要它

magpie 对 Responses 请求只做「下调」：请求自己写了上限、且超过模型上限时才压到模型上限；**请求没写上限时原样转发**（只有 Anthropic Messages 有 `askedOutput` 兜底）。于是上游的默认值直接生效。

friday（`chat.sankuai.com/agentic/v1`）的默认值是 1024，实测（经 magpie `POST /v1/responses`，不带 `max_output_tokens`，让它数到 600）：

| 模型 | status | output_tokens | reason |
| --- | --- | --- | --- |
| `deepseek-v4-flash` | completed | 1697 | — |
| `deepseek-v4-flash-tencent` | incomplete | 1024 | max_output_tokens |
| `glm-5.2` | incomplete | 1024 | max_output_tokens |
| `glm-5.3` | incomplete | 1024 | max_output_tokens |
| `glm-5.3-flash` | incomplete | 1024 | max_output_tokens |
| `kimi-k3` | incomplete | 1027 | max_output_tokens |
| `kimi-k2.6` | incomplete | 1024 | max_output_tokens |
| `kimi-k2.7-code-highspeed` | incomplete | 1024 | max_output_tokens |
| `gemini-3.6-flash` | incomplete | 839 + 181 reasoning | max_output_tokens |

同一个 `glm-5.3-flash` 带上 `max_output_tokens: 4096` 就能输出 2814 token 并 `completed`——1024 是「缺省时的默认值」，不是模型的硬上限。Codex 这类不带该字段的客户端因此会被截断。

本插件在 `onProvider`（已经知道要发给哪个供应商、且每次 try 都从原始 body 重新开始）给这类请求填上限：不覆盖客户端自己写的值，也不影响路由组里其它供应商的成员。

## 安装

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/responses-max-output
```

装好后在 **Settings → Plugins → Gateway middleware** 里能看到它，默认开启；下一笔请求（最多 1 秒内）就生效，不用重启 magpie。

## 选项

在插件行的 **Options** 里编辑 JSON，或：

```sh
magpie plugin options responses-max-output '{"providers":["friday"],"maxOutputTokens":8192}'
```

| 选项 | 默认 | 作用 |
| --- | --- | --- |
| `providers` | `["friday"]` | 对哪些供应商生效（provider id）。`[]` 等于关掉。 |
| `maxOutputTokens` | `8192` | 缺省时填入的上限。 |
| `limits` | 无 | 按 `"provider/model"` 或裸模型名覆盖，优先于 `maxOutputTokens`。 |

```json
{
  "providers": ["friday"],
  "maxOutputTokens": 8192,
  "limits": { "friday/glm-5.3-flash": 4096, "kimi-k3": 16384 }
}
```

## 行为边界

- 只处理 `ctx.protocol === "responses"`；Chat / Anthropic / Gemini 的请求不动。
- 只在 `max_output_tokens` 缺失、为 `0` 或 `null` 时填；客户端写的任何正数（哪怕 1）都原样保留。
- 只对 `providers` 里列出的供应商生效；其它供应商、以及 magpie 自己的请求（标题、分类器）不经中间件。
- 中间件跑在 magpie 网关进程内的 moejs 里：没有 `fetch`、没有定时器、只能相对路径 import；`onProvider` 限时 250 ms，本插件只读写一个字段。

## 验证

```sh
npm test --workspace magpie-plugin-responses-max-output
# 或仓库根目录：npm test
```

装好后实测同一个模型：

```sh
curl -s http://127.0.0.1:3425/v1/responses \
  -H 'Authorization: Bearer magpie' -H 'Content-Type: application/json' \
  -d '{"model":"friday/glm-5.3-flash","input":"从 1 数到 900，每行一个数字，不要省略、不要总结。"}' |
  jq '{status, incomplete_details, out: .usage.output_tokens}'
```

装插件前：`status: "incomplete"`、`out: 1024`；装插件后：`status: "completed"`、`out` 在两千以上。

## License

MIT
