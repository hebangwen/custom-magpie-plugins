# ModelBest（面壁智能）插件 for magpie

一个 magpie / OpenCode provider 插件，把 [ModelBest 开放平台](https://platform.modelbest.cn/console/docs) 接进 magpie：

- **模型**：通过 OpenAI 兼容的 `https://api.modelbest.cn/v1` 提供 MiniCPM 等对话模型，模型列表实时读取 `GET /v1/models`。
- **余额**：在 Usage 页、托盘和 Provider 卡片显示当前积分余额与欠费/未开通状态。
- **自动签到**：接入 magpie 的每日签到循环，按北京时间的自然日自动领取每日积分。
- **VoxCPM 语音**：通过 magpie 的插件工具 MCP 服务器给所有 agent 一个 `modelbest_speech` 工具，调用 `POST /v1/audio/speech`，支持声音描述、参考音色复刻，输出 WAV。
- **音频模型展示**：provider 的模型列表像 SiliconFlow 一样列出厂商 `GET /v1/models` 的全部模型（8 个），含 TTS 模型 `VoxCPM2` 与实时音视频模型 `MiniCPM-o-4.5-Realtime`；`VoxCPM2` 可作 magpie `/v1/audio/speech` 的文字转语音模型，返回标准 WAV。ModelBest 暂无 ASR 接口（详见下文）。

## 安装

从本地文件夹安装（开发时）：

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/modelbest
```

也可以发布到 npm 后 `magpie plugin add opencode-modelbest-auth`。

在 magpie 的 **Providers → Add provider → Plugins** 里找到 **ModelBest 面壁智能**，然后登录。

## 登录

插件提供两种登录方式：

1. **ModelBest API Key（含控制台令牌，推荐）**：模型 + 余额 + 自动签到。
2. **ModelBest API Key（仅模型）**：只接模型，不显示余额、不签到。

### 1. API Key

打开 <https://platform.modelbest.cn/console/keys>，创建一个 API Key 并复制。它用于所有模型请求和 VoxCPM 语音。

### 2. 控制台令牌 `map_token`（余额与签到）

余额和签到属于控制台账号操作，需要控制台自己的登录令牌：

1. 登录 <https://platform.modelbest.cn/console>。
2. 打开浏览器开发者工具（F12）→ Console，执行：

   ```js
   localStorage.getItem('map_token')
   ```

3. 复制输出的 JWT，粘贴到登录流程的「控制台令牌」一栏。**可以留空**；留空时模型照常工作，只是不显示余额、跳过签到（等同于「仅模型」方式）。
4. 令牌会过期。过期后按下面「令牌失效后重新登录」自己换一枚即可。API Key 本身通常不会过期。

> 控制台令牌必须和 API Key 属于**同一个 ModelBest 账号**，否则余额和签到操作的是另一个账号。
>
> 令牌和 API Key 一样保存在 magpie 的 `plugin-auth.json` 里，权限与 magpie 其它插件的登录信息相同。插件只把它发给 `platform.modelbest.cn`，不会写日志。

### 令牌失效后重新登录

`map_token` 是一枚会过期的 JWT（在面板注销、换浏览器、超过有效期都会失效）。失效时插件做两件事，让「自己去重新登录」一步到位：

1. **把账号标成需要重新登录**（`usage` 返回 `signIn: "expired"`）。于是 magpie 的 **Providers** 页里 ModelBest 账号行会出现 **Sign in again**，Usage 页、托盘卡片和账号行同时显示「需要登录」，而不是只报一句余额读取失败。
2. **在提示里写清地址**：余额卡、托盘卡片和 `magpie quota` 的报错里都带登录页和 API Key 页，可直接复制：

   - 登录页：<https://platform.modelbest.cn/console>
   - API Key 页：<https://platform.modelbest.cn/console/keys>

换令牌的完整动作：

1. 打开登录页，在浏览器控制台执行 `localStorage.getItem('map_token')`，复制新的 JWT；
2. magpie → **Providers** → ModelBest 账号行 → **Sign in again**；
3. 选 **ModelBest API Key（含控制台令牌）**，粘贴新的 `map_token`，再填一次同一枚 API Key（同一枚 Key 会落回原来那个账号，不会多出一个）。

只有控制台真的拒绝令牌（401 / 业务码 10001、10003）或本地已判定 JWT 过期时才标记「需要重新登录」；网络失败、5xx、代理不通只报读取失败，不动账号的登录状态，下次刷新会自动恢复。

## 余额

登录带控制台令牌的账号后，magpie 的 **Usage** 页、托盘和 Provider 卡片会显示：

- `123.45 积分` 形式的当前余额；
- `欠费`（`financial_status=ARREARS`）或 `未开通计费`（`billing_enabled=false`）。

余额读取的是 `GET https://platform.modelbest.cn/api/billing/account`。

## 作为 magpie 的识图模型

magpie 的 **Settings → Models → Image recognition** 可以选择本插件的 MiniCPM-V：

- `modelbest/MiniCPM-V-4.7-35B-A3B`：效果最好，推荐；
- `modelbest/MiniCPM-V-4.7-1B`：更轻量、更快。

也可以在 `~/.config/magpie/settings.json` 里直接设置：

```json
"vision": "modelbest/MiniCPM-V-4.7-35B-A3B"
```

插件会把 magpie 透传下来的 `modelbest/MiniCPM-V-…` 还原成 ModelBest 需要的裸模型 ID（`MiniCPM-V-…`），否则上游会以 `model_not_found` 返回 404。

## 自动签到

1. 用带控制台令牌的账号登录。
2. 打开 **Settings → Usage → Plugins → ModelBest → Daily check-in** 并开启。
3. magpie 会在北京时间每个自然日检查一次；也可以在 Usage 页点 **Check in now**，或运行：

   ```sh
   magpie accounts checkin
   ```

magpie 只会为已登录且在用的账号签到；「仅模型」账号不签到。插件调用 `GET /api/rewards` 判断今天是否已领取、签到是否开启，再 `POST /api/rewards/daily-checkins` 领取。已领取会记为 `done`，未开启记为 `ineligible`，令牌过期记为 `failed`。如果当天先以「仅模型」方式添加、之后才补上令牌，可以在 Usage 页点 **Check in now** 或运行上面的命令，不必等到第二天。

## VoxCPM 语音

插件给 magpie 的插件工具 MCP 服务器增加一个工具，MCP 名称为 **`modelbest_speech`**（服务器地址在 Plugins 页的 ModelBest 行上可以复制，默认是 `http://127.0.0.1:3425/mcp/magpie/tools`）。把这个地址加到 Claude Code、Codex、OpenCode 等 agent 的 MCP 配置里即可。

工具需要 magpie 的内置 **Plugin tools** 插件处于开启状态（默认开启），否则 MCP 服务器不会列出任何插件工具。若把本插件文件夹改名，工具前缀会跟着变成 `<文件夹名>_speech`。

工具参数：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `text` | 是 | 要合成的文本，最多 20000 字符。声音/情绪/语速描述可以写在开头，例如 `(温柔、语速平缓)你好`。 |
| `model` | 否 | `speech_synthesis` 模型 ID；默认 `VoxCPM2`，也可用 `MODELBEST_SPEECH_MODEL` 设置。 |
| `voice` | 否 | 音色名；ModelBest 目前只支持 `default`。 |
| `ref_audio` | 否 | 参考音色：本地 `.wav` 文件路径，或 `data:audio/wav;base64,...`；解码后最大 5 MiB。不接受 mp3 和 URL。 |
| `cfg_value` | 否 | 引导强度，有效范围由模型决定。 |
| `denoise` | 否 | 对参考音频降噪。 |
| `do_normalize` | 否 | 对输入文本做规范化。 |
| `output` | 否 | WAV 输出路径；默认写到系统临时目录，相对路径相对于 magpie 配置目录。 |

返回：

```json
{
  "file": "/tmp/modelbest-speech-2026-10-22T00-10-00-000Z.wav",
  "bytes": 183420,
  "format": "wav",
  "model": "VoxCPM2",
  "voice": "default",
  "usage": { "…": "…" }
}
```

实现细节：

- 请求 `POST https://api.modelbest.cn/v1/audio/speech`，`Accept: text/event-stream`。
- 按顺序拼接 `speech.audio.delta` 里的 Base64 音频分片，收到 `speech.audio.done` 后结束。
- 如果服务端直接返回 `audio/wav`，也会直接保存。
- 工具使用当前登录的 ModelBest 账号的 API Key（读取 magpie 的 `plugin-auth.json`）；也支持环境变量 `MODELBEST_API_KEY` 覆盖。
- 参考音频较大时优先传本地文件路径：MCP 请求体有 4 MiB 上限，`data:` URI 会按 Base64 放大。
- 单次调用 50 秒超时（magpie 的工具上限是 55 秒）。

### 作为工具调用示例

```json
{
  "text": "(自然、语速平缓)欢迎回来。今天想听点什么？",
  "model": "VoxCPM2",
  "voice": "default",
  "output": "/tmp/welcome.wav"
}
```

## magpie 网关的语音接口（TTS / ASR）

magpie 0.1.4759 起提供两个 OpenAI 形状的语音接口：`POST /v1/audio/speech`
（文字转语音）与 `POST /v1/audio/transcriptions`（语音转文字）。插件已把
ModelBest 的 TTS 接进前者：

```sh
# 模型写 modelbest/VoxCPM2；插件会把 ModelBest 的 SSE 分片合成一个 WAV 返回
curl -s http://127.0.0.1:3425/v1/audio/speech \
  -H "Authorization: Bearer <gateway key>" \
  -H "Content-Type: application/json" \
  -d '{"model":"modelbest/VoxCPM2","input":"你好，欢迎使用 magpie。","voice":"default"}' \
  --output speech.wav
```

- **模型**：`modelbest/VoxCPM2`，或带别名的 `modelbest/VoxCPM2-tts`（插件
  会换回 ModelBest 的 `VoxCPM2`）。供应商列表里显示的名字仍是 VoxCPM2。
- **供应商列表**：和 SiliconFlow 一样，插件把厂商 `GET /v1/models` 的模型
  全列出来（8 个）：6 个对话模型 + `VoxCPM2`（TTS）+ 
  `MiniCPM-o-4.5-Realtime`（实时音视频）。VoxCPM2 的 magpie id 用
  `VoxCPM2-tts`，是为了让 magpie 的语音模型识别（`catalog.ServesOf` 只认
  `tts-`/`-tts` 这类 id）；显示名仍是 VoxCPM2。`MiniCPM-o-4.5-Realtime`
  只能走 `WSS /v1/realtime`，不是文件转写模型。
- **返回**：默认返回一个 `audio/wav` 文件，而不是 ModelBest 原生的 SSE
  事件流；OpenAI SDK 或其它语音客户端可以直接保存播放。
- **格式**：ModelBest 只支持 `response_format=wav`，所以即使客户端传
  `mp3` 等格式，插件也会向 ModelBest 要 WAV，并按 `audio/wav` 返回。
- **音色**：ModelBest 目前只接受 `voice=default`；OpenAI 客户端常用的
  `alloy`、`echo` 等会被插件换成 `default`（音色克隆请用 `ref_audio`）。
- **流式**：传 `"stream_format":"sse"` 时按原样透传 ModelBest 的 SSE
  （`speech.audio.delta` / `speech.audio.done`）。
- **音色克隆**：OpenAI 请求体里额外带 `ref_audio`（`data:audio/wav;base64,...`）
  会被原样转到 ModelBest，可用于 In-Context Voice Cloning。

**ASR（语音转文字）目前接不了**：ModelBest 开放平台没有
`/v1/audio/transcriptions` 路由，也没有专门的 ASR 模型（控制台模型列表里
只有 MiniCPM-OCR / MiniCPM-V / MiniCPM5、实时对话模型
`MiniCPM-o-4.5-Realtime` 和 TTS 模型 `VoxCPM2`）。`MiniCPM-o` 只能通过
`WSS /v1/realtime` 做全双工实时对话，协议里没有文件转写接口，也不返回
输入侧的转写文本。因此把 `modelbest/...` 传给 magpie 的
`/v1/audio/transcriptions` 时，ModelBest 会回 404；等 ModelBest 提供 ASR
接口后再在插件里加一段转发即可。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MODELBEST_SITE` | `legacy` | `legacy`（国内站）或 `gcp`（国际站）。 |
| `MODELBEST_API_BASE` | `https://api.modelbest.cn` | 可写根地址或带 `/v1` 的地址。 |
| `MODELBEST_CONSOLE_BASE` | `https://platform.modelbest.cn/api` | 控制台 API 根地址；会补上 `/api`。 |
| `MODELBEST_API_KEY` | 空 | VoxCPM 工具优先使用的 API Key。 |
| `MODELBEST_SPEECH_MODEL` | `VoxCPM2` | 默认语音模型。 |

国际站：`MODELBEST_SITE=gcp` 会使用 `https://api.modelbest.ai` 和 `https://platform.modelbest.ai/api`。

## 故障排查：模型列表为空

1. 先看插件自己怎么说：

   ```sh
   magpie plugin list
   magpie plugin list --json   # 看 listError / fellBack / models
   ```

2. 检查 `MODELBEST_API_BASE`：

   ```sh
   echo "$MODELBEST_API_BASE"
   ```

   它应该是根地址，例如 `https://api.modelbest.cn` 或 `https://api.modelbest.cn/v1`，**不是** `.../v1/chat/completions`。如果误填了完整对话地址，新版插件会自动去掉 `/chat/completions`、`/responses`、`/models`、`/audio/speech` 和末尾的 `/v1`；但仍建议把变量改回根地址或直接 `unset`。

3. 改过插件代码或环境变量后，需要重启 magpie（退出后重开），或者在 Plugins 页把 ModelBest 关掉再打开，让插件 host 重新加载。只在终端里跑 `magpie plugin list` 看到模型，不等于正在运行的窗口已经刷新。

4. 如果 Providers 里曾经手动添加过 id 为 `modelbest` 的自定义供应商，magpie 会把插件供应商命名为 **`modelbest-plugin`**，两者会同时出现：
   - 手动添加的 `modelbest` 只是一个普通 API Key 供应商；
   - 余额、签到和 `modelbest_speech` 工具属于 `modelbest-plugin`。

   推荐在 Providers 里删掉手动的 `modelbest`（以及空白的 `modelbest-plugin` 行），重启后插件供应商会恢复为 `modelbest`，模型列表也会直接显示在这个名称下。

## 兼容性

- **magpie**：完整支持（provider、余额、签到、插件工具）。
- **OpenCode**：作为 OpenCode provider 插件提供模型；余额、签到和工具是 magpie 的扩展，OpenCode 会忽略。API 方法的控制台令牌提问依赖 magpie 的登录界面。

## 开发

```sh
cd magpie-plugins/packages/modelbest
node --test
```

测试覆盖控制台令牌解析、JWT 过期、余额字段、签到结果、SSE 音频拼接、参考音频校验、模型过滤和 `plugin-auth.json` 读取。测试不访问真实 ModelBest API。

## 使用的接口

| 用途 | 接口 |
| --- | --- |
| 模型列表 | `GET https://api.modelbest.cn/v1/models` |
| 对话 | `POST https://api.modelbest.cn/v1/chat/completions`（由 magpie 转发） |
| 余额 | `GET https://platform.modelbest.cn/api/billing/account` |
| 签到状态 | `GET https://platform.modelbest.cn/api/rewards` |
| 签到 | `POST https://platform.modelbest.cn/api/rewards/daily-checkins` |
| VoxCPM | `POST https://api.modelbest.cn/v1/audio/speech` |

模型和语音接口来自公开文档；余额和签到用的是控制台网页自己调用的 `/api/...` 接口，不是公开文档承诺的稳定 API，平台改版时可能需要跟着调整。

文档：<https://platform.modelbest.cn/console/docs>。

## License

MIT
