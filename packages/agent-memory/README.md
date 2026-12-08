# magpie-agent-memory

把本机**所有 agent 的过往会话**统一收进来，用硅基流动的免费嵌入模型
**BAAI/bge-m3** 向量化，再通过 magpie 的 plugin-tools MCP 服务器，暴露成
**每个 agent 都能调用的记忆召回工具**。

装一次，openclaw / dsh / codex / opencode / claude / zcode / qoder / workbuddy
这些 agent 就都能「想起」彼此以前做过什么。插件自带一个 magpie 设置页
（侧边栏 → Plugins → 记忆 / Memory），点几下就能调召回条数、相似度阈值、
分块大小、来源开关等 RAG 参数。

换嵌入模型时不会原地改老向量：插件在后台把索引重建成新的一代，全部写完后
**原子切换**，页面显示进度条；切换期间检索继续用旧索引。

## 覆盖的会话来源

| agent | 位置 | 格式 |
|-------|------|------|
| dsh | `~/.dsh/sessions/**/session.v4.jsonl[.zstd]` | 事件流 JSONL（zstd 压缩） |
| codex | `~/.codex/sessions`、`~/.codex/archived_sessions` 下 `rollout-*.jsonl[.zst]` | Responses 事件 JSONL |
| claude | `~/.claude/projects/**/*.jsonl` | Messages JSONL |
| opencode | `~/.local/share/opencode/opencode.db` | sqlite（`session_message` + `session_part`） |
| openclaw | `~/.openclaw/agents/*/agent/openclaw-agent.sqlite` | sqlite（`transcript_events`） |
| zcode | `~/.zcode/cli/db/db.sqlite` | sqlite（`session` + `message` + `part`） |
| qoder | `~/Library/Application Support/com.qoder.app.stable/main.sqlite` | sqlite（`chat_sessions` + `chat_session_messages`） |
| workbuddy | `~/.workbuddy/workbuddy.db`（sessions 表）+ `~/.workbuddy/memory/*_memory.md` | sqlite 元数据 + 记忆 markdown |

只抽**用户说的话 + 助手最终回答**，丢弃 reasoning / thinking / tool-call /
tool_result，以及系统注入的噪音（`<system-reminder>`、`# Environment` 环境
快照、运行时上下文、时间快照等）。

三个 sqlite 新来源的说明：

- **zcode**：桌面端与 CLI 共用同一个库，消息本体齐全，完整对话可直接入索引；
  已删除（`time_deleted` 非空）的会话跳过。
- **qoder**：消息落在 `chat_session_messages.payload_json`，结构随版本变化，
  适配器做防御式抽取（字符串 / 数组 / `{content|parts|segments|text}` 都认）。
  若本地只有会话元数据（消息在云端），会把标题做成一条可检索记录。
- **workbuddy**：会话消息在服务端，本地只有标题级元数据 + 自己的记忆档案
  markdown；两者都入索引，标题记录形如 `会话标题：…`。

## 安装

```sh
magpie plugin add ~/Code/magpie-plugins/packages/agent-memory
```

装好后 `magpie` 的 plugin-tools MCP 服务器会列出六个工具，所有接了 magpie MCP
的 agent 自动获得。可在 `magpie plugin list` / 设置 → Plugins 里看到。

## 先建索引

插件首次使用时索引是空的。可以在设置页（侧边栏 → Plugins → 记忆）分块一组里
点「建立索引」，进度直接显示在页面顶部的「索引」一组；也可以用命令行跑全量
（不受 55 秒工具超时限制）：

```sh
# 用 magpie 自带的 bun 跑，sqlite 来源（opencode/openclaw/zcode/qoder/workbuddy）才可用
~/.cache/magpie/bun/1.4.4/magpie-bun \
  ~/Code/magpie-plugins/packages/agent-memory/bin/index.mjs --full

# 只建某几个 agent、最近 30 天
.../bin/index.mjs --agent dsh --agent codex --days 30
```

普通 `node bin/index.mjs` 也能跑，但 node 没有 `bun:sqlite`，会跳过所有
sqlite 来源。之后索引是增量的：会话没变就跳过。

## 工具

| 工具 | 作用 |
|------|------|
| `memory_search` | 语义召回。参数 `query`、`k`(默认8)、`agent`、`cwd`、`days`。返回片段+来源+时间+会话id+相似度 |
| `memory_get` | 用 `memory_search` 返回的 `id` 取该片段全文 |
| `memory_index` | 增量建索引（单次约 45s 上限，`truncated=true` 就再调一次） |
| `memory_embed` | 把索引切到当前的嵌入模型（原子重建，换模型后自动进行；也可手动推进/续跑，不重读会话源） |
| `memory_add` | 把一段文字在线向量化写入索引，作为自定义记忆条目；同 `id` 再调即更新 |
| `memory_stats` | 看索引规模、各 agent 分布、维度、存储位置 |

示例（agent 视角）：

```
memory_search(query="上次重构 qwen4 架构图是怎么做的", k=5)
→ 1. [claude] 相似度 0.61 · 2026-11-08T07:37Z
     session=c882b6ae… · /Users/…/embodied-model-architecture-gallery
     id=claude:c882b6ae…:0
     用户：帮我重构 … 结构图 …
memory_get(id="claude:c882b6ae…:0")
```

## 换嵌入模型（原子切换）

改设置页的 `embedModel` / `embedUrl` 并保存后，插件宿主重启，发现「当前索引的
模型」和配置不一致，就在后台把索引重建成新的一代：

1. 在 `generations/` 下新建一代，逐会话用新模型重新嵌入**已存的分块文本**
   （不重读任何 agent 的会话源）；
2. 全部写完后，清单 `index.json` 一次原子替换，把 `active` 指过去；
3. 切完之前，检索一直用旧的一代：不会出现半新半旧的库，也不会拿新模型的查询
   向量去比旧向量。

进度同时写进设置页轮询的 `page/status.js` 和清单的 `pending`。宿主重启、进程被
杀都没关系——新代留在磁盘上，下次从已经写好的会话继续，最后再原子激活。

`memory_embed` 用来手动推进或续跑（单次约 45 秒上限，`truncated=true` 再调一次），
`full=true` 连模型相同的会话也全部重嵌，做修复用。

命令行：

```sh
# 切到配置里的模型（已经在切就接着跑，画一行进度条）
~/.cache/magpie/bun/*/magpie-bun ~/Code/magpie-plugins/packages/agent-memory/bin/index.mjs --reembed

# 全部重嵌（修复）
... --reembed --full

# 本次只处理 50 个会话（看进度 / 试跑）
... --reembed --limit 50
```

### 2. `memory_add` — 直接往索引里写记忆

```
memory_add(text="YG 决定：agent-memory 的向量统一用 bge-m3，不动维度", id="emb-decision")
→ {"ok":true,"id":"note:emb-decision:0","chunks":1}
```

- 传相同 `id` 再调用 = **更新**这条记忆（重新向量化后覆盖）；
- 内容没变（按内容签名判断）会跳过，`unchanged: true`；
- `agent` 参数是来源标签（默认 `note`），之后 `memory_search(agent="note")`
  可单独过滤这批条目。

## 设置页面（magpie 侧边栏 → Plugins → 记忆 / Memory）

插件自带一个 magpie 页面，调 RAG 参数不用改代码也不用记 CLI。页面按
**改动什么时候生效**分四组：

| 分组 | 参数 | 生效时机 |
|------|------|----------|
| 来源 | dsh / codex / claude / opencode / openclaw / zcode / qoder / workbuddy 各自开关 | 下次建索引 |
| 召回 | `k` 返回条数、`minScore` 最低相似度、`days` 默认时间范围 | 保存后立刻 |
| 分块 | 每块字符数、相邻重叠 | 下次建索引（已有会话要重建） |
| 嵌入 | 模型名、网关地址 | 换模型后自动重建并原子切换，页面有进度条 |

每组下面都有一句按当前值算出来的话——「每次召回 8 条，不过滤相似度，不限时间」
「每块 1800 字符，相邻重叠 200 字符（11%），一万字符的会话约 7 块」——改数字时
就能看到它的后果。来源行上标了各 agent 的会话路径，方便判断「我的会话为什么没进来」。

保存走 magpie 的 `magpie.options`，值落在 `plugins.json` 里本插件的 `options`，
保存后插件宿主立即重启、工具按新参数工作。底部操作条一直贴着窗口底边：改动没保存
时显示「有未保存的改动」，⌘S / Ctrl+S 也能保存，没有改动时「保存」是灰的。
页面跟随 magpie 的浅色/深色主题，文案中英文跟随窗口语言。

**分块大小与来源**改了，在分块一组里点「重建索引」：页面会先保存当前参数，
插件随即派一个**脱离宿主**的后台进程去重建（magpie 重启插件宿主不会打断它），
重新读取勾选的来源、按当前分块设置重建；进度显示在页面顶部的「索引」一组
（「87 / 421 个会话」），每 5 秒至少刷新一次。重建时逐个会话原子替换，检索一直
可用。索引还是空的时这个按钮叫「建立索引」。

重建过程中每批最多 8 条 / 12000 字符、单次请求 30 秒超时；一批失败会拆成两半
再试，连续 3 个会话失败就停下（多半是上游不可用），不会对着几百个会话挨个试。
**15 分钟没有新会话、或整场超过 1 小时**会停下并报错；读单个会话超过 60 秒
也会跳过。失败会写进清单并在页面顶部留一行「上次重建失败：…」，再点一次按钮就是重试；
后台进程起不来/崩了的原因在 `~/.config/magpie/agent-memory/rebuild.log`。

页面顶部的「索引」一组显示当前索引用的模型、多少会话/块，以及正在进行的重建或
切换：换模型保存后这里出现切换进度条（「12 / 45 个会话 · 27%」）和「完成前检索
继续用旧索引」的说明；失败时给出原因，下次启动会重试。旧的一代留作回滚，检索
始终只读 `active` 那一代。

命令行等价写法（同一份 options）：

```sh
magpie plugin options agent-memory '{"k":6,"minScore":0.15,"days":60,"sources":{"dsh":true,"codex":true,"claude":true,"opencode":true,"openclaw":true,"zcode":true,"qoder":true,"workbuddy":true}}'
```

`bin/index.mjs` 也会读这份 options，所以页面/CLI 设的值对命令行同样生效。

## 向量化配置

默认走**本机 magpie 网关**里已配好的 `siliconflow/BAAI/bge-m3`（localhost 免 key）：

```
http://127.0.0.1:3425/v1   model=siliconflow/BAAI/bge-m3
```

官方兜底只在用内置默认模型 `siliconflow/BAAI/bge-m3` 时启用；换过模型名后
不会兜底（拿 bge-m3 的向量混进另一种模型的空间是错的）。

网关不可用时自动退回硅基流动官方 API（key 读 `SILICONFLOW_API_KEY` 或
`~/.config/siliconflow/env`）。可用环境变量覆盖：

| 变量 | 默认 |
|------|------|
| `MEMORY_EMBED_URL` | `http://127.0.0.1:3425/v1` |
| `MEMORY_EMBED_MODEL` | `siliconflow/BAAI/bge-m3` |
| `MEMORY_DIRECT_URL` | `https://api.siliconflow.cn/v1` |
| `MEMORY_DIRECT_MODEL` | `BAAI/bge-m3` |
| `MEMORY_EMBED_KEY` | 空（网关模式不需要） |

向量维度 1024（bge-m3 固定）。

## 存储

每会话一个 JSON 边车，向量 base64 内联。索引按「代」组织，清单说哪一代在服务：

```
~/.config/magpie/agent-memory/
  index.json              # active / previous / pending（原子写，读改写有锁）
  sessions/               # 第一代（历史布局；迁移后仍是默认的一代）
  generations/<id>/       # 换模型时新建的一代：meta.json + <agent>/<sessionId>.json
```

选边车而不是向量库，是为了零 native 依赖、增量简单、可直接查看。代价是查询时
把所有边车读进内存做暴力余弦——几万片段以内都很快，规模再大再换 sqlite-vec。

`memory_add` 的自定义条目落在当前 `active` 那一代的 `<agent标签>/<id>.json`。
上一代（`previous`）留一代用于回滚，下一次切换成功后才清掉更早的那一代；
`sessions/` 永远不会被删。

## 设计边界

- **只读**：打开各 agent 的库都是 `readonly`，不改任何 agent 的数据。
- **增量**：边车自带来源签名（文件大小+mtime / sqlite 的 max(updated_at)+行数），
  没变就跳过，`--full` 才重建。
- **去噪**：不回填 reasoning 与工具调用，避免把内部草稿当成"记忆"。
- **单会话单向量集**：一个会话切成 1800 字、200 字重叠的若干块，每块一个向量。
- **re-embed 不动来源**：`memory_embed` 只碰边车文件，各 agent 的会话数据
  原封不动。
- **切换原子**：换模型的重建写进新的一代，清单一次替换才生效；检索只读
  `active` 且只用一个模型的向量（维度对不上会直接说明，不硬算）；中途失败
  不激活，老索引照常服务。

## 测试

```sh
# 插件逻辑
node --test packages/agent-memory/test/memory.test.mjs

# 设置页：参数表、默认值、中文/英文案跟运行时那几份对得上
node --test packages/agent-memory/test/page.test.mjs

# 索引的代与原子切换：迁移、边切边用、失败不激活、断点续跑
node --test packages/agent-memory/test/switch.test.mjs
```

> 工具在 MCP 里的名字是 `<插件短名>_<工具名>`，本插件短名为 `memory`，所以六个工具分别是
> `memory_search` / `memory_get` / `memory_index` / `memory_embed` / `memory_add` / `memory_stats`。
