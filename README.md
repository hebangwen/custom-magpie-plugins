# magpie-plugins

magpie 插件集合 — 为 [magpie](https://usemagpie.ai) 提供 provider、网关中间件和工具扩展。

---

## 插件列表

| 插件 | 类型 | 功能 |
|------|------|------|
| [`aiping`](packages/aiping) | Provider | [AI Ping](https://aiping.cn) 接入：平台全部对话/视觉模型，并在用量页显示钱包余额（赠送/充值拆分）与花费趋势；Key 失效时账号行出现 Sign in again 并给出登录页 |
| [`modelbest`](packages/modelbest) | Provider | 面壁智能（ModelBest）集成：MiniCPM 对话模型、积分余额查询、每日自动签到、VoxCPM 语音合成（工具 + magpie `/v1/audio/speech`）；`map_token` 过期即标为需要重新登录，报错里带控制台地址 |
| [`responses-max-output`](packages/responses-max-output) | 网关中间件 | 为 Responses 请求自动补全 `max_output_tokens`，解决上游默认 1024 token 截断问题 |
| [`openclaw-tag`](packages/openclaw-tag) | 网关异步 hook | 记录全部网关流量到 JSONL，并按 `X-Magpie-Session` 识别 OpenClaw 请求 |
| [`openclaw`](packages/openclaw) | Agent | 让 OpenClaw 在 Usage、Requests、Routing、Sessions 里用自己的龙虾图标，而不是默认灰图标 |
| [`agent-memory`](packages/agent-memory) | 工具 (MCP) + 页面 | 把本机所有 agent（dsh/codex/claude/opencode/openclaw）的过往会话用 bge-m3 向量化，暴露成 `memory_search`/`memory_get`/`memory_index`/`memory_stats` 四个记忆召回工具；自带 magpie 设置页可调 RAG 参数 |
| [`qianfan-search`](packages/qianfan-search) | 搜索 API 供应商 | 百度千帆平台 AI 搜索（`/v2/ai_search[/lite][/chat]`）：注册进 Settings → Models → 搜索 API，agent 联网搜索由 magpie 自动路由；支持 lite/答案版、时效过滤、站点限定与自定义网关地址 |
| [`overleaf`](packages/overleaf) | 工具 (MCP) | 把 Overleaf 项目做成 agent 工具：列项目、读/改 `.tex`（revision 校验，不覆盖并发编辑）、编译并把 PDF 存到本地、读编译日志与审阅评论；**零依赖**（Node 自带能力实现 Overleaf 的 Socket.IO 0.9 + ShareJS OT），只需一份浏览器会话 cookie，免费账号可用 |

---

## 快速开始

### 安装插件

插件从本地文件夹加载，无需发布到 npm：

```sh
magpie plugin add /path/to/magpie-plugins/packages/aiping
magpie plugin add /path/to/magpie-plugins/packages/modelbest
magpie plugin add /path/to/magpie-plugins/packages/responses-max-output
magpie plugin add /path/to/magpie-plugins/packages/openclaw
magpie plugin add /path/to/magpie-plugins/packages/overleaf
```

### 配置

- **Provider 插件**：在 **Providers → Add provider → Plugins** 中登录（AI Ping 见 [`packages/aiping/README.md`](packages/aiping/README.md)，ModelBest 见 [`packages/modelbest/README.md`](packages/modelbest/README.md)）。
- **中间件插件**：装好后默认开启，可在 **Settings → Plugins → Gateway middleware** 中查看和配置选项（见 [`packages/responses-max-output/README.md`](packages/responses-max-output/README.md)）。

---

## 开发

```sh
# 运行所有测试
npm test

# 或单独运行某个插件的测试
node --test packages/*/test/*.test.mjs
```

每个插件是 `packages/<name>/` 下的独立 npm 包：

- **Provider 插件**：通过 `package.json` 的 `main` 字段指定入口文件。
- **中间件插件**：不写 `main`，通过 `magpie.middleware` 指向网关模块。
- **Agent 插件**：不写 `main`，通过 `magpie.agent` 指向模块；模块导出 `agent` 对象（`id`、`name`、`config`、`format`、`model`、`prefix`、`icon`），`icon` 可以是 `data:image/…` 或 https 图片地址。

---

## 目录结构

```text
magpie-plugins/
  packages/
    aiping/
      index.mjs              # Provider 主入口：模型同步、钱包余额
      package.json           # main + magpie.icon
      README.md              # 登录、用量卡字段、已知边界
      test/aiping.test.mjs
      LICENSE
    modelbest/
      index.mjs              # Provider 主入口：模型、余额、签到、语音工具
      package.json           # main + magpie.icon
      README.md              # 安装、登录、使用指南
      test/modelbest.test.mjs
      LICENSE
    responses-max-output/
      max-output.middleware.js  # 网关中间件：补全 max_output_tokens
      package.json           # magpie.middleware + magpie.options
      README.md              # 设计原理、配置选项、验证方法
      test/max-output.test.mjs
      LICENSE
    openclaw-tag/
      openclaw.hooks.js      # 网关异步 hook：记录流量并标记 OpenClaw
      package.json           # magpie.hooks + magpie.options
      README.md              # 插件可见字段、实测结论、OpenClaw 配置
      LICENSE
    overleaf/
      index.mjs              # 11 个工具的定义与「结果怎么说人话」
      lib/ws.mjs             # RFC 6455 客户端（内置 WebSocket 带不了 Cookie 头）
      lib/socketio.mjs       # Socket.IO 0.9：握手、心跳、事件与 ack
      lib/project.mjs        # joinProject / joinDoc / applyOtUpdate / 文件树
      lib/ot.mjs             # 文本 diff → OT 操作、revision 签发与校验
      lib/ops.mjs            # 操作层：读、写、搜、编译、下载、评论
      lib/http.mjs           # 网页 REST 路由 + CSRF
      lib/cookies.mjs        # Netscape cookie jar
      lib/logparse.mjs       # LaTeX 日志解析
      package.json           # magpie.icon，无 dependencies
      README.md              # 会话怎么给、工具表、边界与故障排查
      test/*.test.mjs        # 55 个用例，不需要真账号
    openclaw/
      openclaw.agent.mjs     # agent 插件：id + 图标 + 模型字段
      icon/openclaw.svg      # 图标源文件（OpenClaw favicon，MIT）
      package.json           # magpie.agent
      README.md              # 图标链路、写什么不写什么、副作用
  package.json               # 工作区根配置
  README.md                  # 本文件
```

---

## License

MIT
