# openclaw-tag

magpie 网关异步 hook 插件：识别并记录 OpenClaw 流量。

## 它解决什么

把每一笔经过 magpie 网关的请求追加成一行 JSONL，并对来自 OpenClaw 的请求打标记，供后续分析（区分 OpenClaw 与其它客户端的流量）。

**识别只信身份字段**（`session` / `agent` / `origin`），不匹配 prompt 文本（`query`）——实测里心跳 prompt `[OpenClaw heartbeat poll]` 曾靠文本子串误中标记，任何客户端提到该词都会误报，已从匹配中移除。`query` 仍写入日志供分析，但只作观测、不作判定。

## 安装

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/openclaw-tag
```

装好后在 **Settings → Plugins** 里能看到它（async gateway hook，`onRequest`），默认开启。日志写到：

```text
~/.magpie/openclaw-traffic/requests.jsonl
```

每行形如：

```json
{"ts":"2026-10-22T04:59:20.475Z","isOpenclaw":true,"origin":"local","agent":"curl","session":"openclaw-sess-123","protocol":"responses","model":"group/auto-deepseek-v4-flash","stream":false,"path":"/v1/responses","cwd":"","query":"probe B"}
```

## 关键事实：插件看不到 `X-Openclaw-Client`

magpie 只把固定的 `GatewayContext` 交给插件：`origin / protocol / model / stream / path / agent / session / cwd / query`。**原始 HTTP 请求头不会传给任何插件**（无论是 moejs 中间件还是 Bun hook）。

实测验证（本仓库 hook 记录的探测请求）：

| 请求 | 发送的头 | 日志结果 |
| --- | --- | --- |
| A | `X-Openclaw-Client: openclaw` | `isOpenclaw:false`，`session:""` —— 头被丢弃，插件看不到 |
| B | `X-Magpie-Session: openclaw-sess-123` | `isOpenclaw:true`，`session:"openclaw-sess-123"` —— 命中 |

源码依据：
- 中间件 ctx = `Info(protocol,model,stream,path,agent)` + options + state，见 `3rdparty/magpie/internal/middleware/run.go:87`。中间件跑在 moejs 里，没有 `fs`/`fetch`/定时器，所以也无法落盘。
- 异步 hook ctx = `GatewayContext` + options/state/signal/report，见 `3rdparty/magpie/internal/plugin/host.js:1315` 与 `internal/plugin/gateway.go:79`。hook 跑在 Bun 里，有完整 `fs`，能落盘。
- 两者都没有 headers 字段。`X-Magpie-Session` 是唯一被读取的客户端自定义头（`sessionOf`，`internal/gateway/gateway.go:6438`）。

## 让 OpenClaw 可被识别

把 OpenClaw 那个 `X-Openclaw-Client: openclaw` 换成（或加上）magpie 真正会读的头：

```
X-Magpie-Session: openclaw
```

这样：
1. 本插件的 `isOpenclaw` 会命中（marker 默认匹配 `session/agent/origin/path/query` 里的 `openclaw`）；
2. magpie 的用量日志也会把这条会话命名为 `openclaw`，而不是 `local` —— 正好解决「session 被命名成 local」的原始问题。

> 备选：让 OpenClaw 的 User-Agent 含 `openclaw`，`agent` 字段也会带上（实测 curl 的 UA 被解析成 `agent:"curl"`）。但 session 头最可控。

## 选项

在插件行的 **Options** 里编辑 JSON：

| 选项 | 默认 | 作用 |
| --- | --- | --- |
| `markers` | `["openclaw"]` | 命中即判为 OpenClaw 的子串（大小写不敏感），只查身份字段 `session`/`agent`/`origin`，不查 prompt 文本 |
| `logFile` | `~/.magpie/openclaw-traffic/requests.jsonl` | 日志路径，支持 `~` |

```sh
magpie plugin options openclaw-tag '{"markers":["openclaw","oc-"],"logFile":"~/.magpie/openclaw-traffic/requests.jsonl"}'
```

## 分析

```sh
# OpenClaw vs 其它
jq -r '.isOpenclaw' ~/.magpie/openclaw-traffic/requests.jsonl | sort | uniq -c

# 按 agent 看流量来源
jq -r '.agent' ~/.magpie/openclaw-traffic/requests.jsonl | sort | uniq -c | sort -rn

# 只看 OpenClaw
jq 'select(.isOpenclaw)' ~/.magpie/openclaw-traffic/requests.jsonl
```

## License

MIT
