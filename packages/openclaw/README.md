# openclaw

给 OpenClaw 在 magpie 里的流量配一张自己的图标（龙虾），而不是默认的灰图标。

## 它解决什么

magpie 画一个请求的客户端，靠的是请求的 agent id 去查一张**写死在代码里**的客户端表
（`internal/agent/agents.go` 的 `others`：只有 magpie、curl、pi-desktop）。表里没有的
客户端一律落到 `generic`——OpenClaw 就是这种情况，所以它在这些地方都是同一个默认图标：

- Routing 页的实时请求行（`plugins/routing/client.js`）
- Usage → Agents 分组（`plugins/usage/page.js`）
- Usage → Requests 每行
- Sessions 页的网关会话（`internal/gui/sessions.go`）

magpie 没有「给某个客户端挑图标」的设置项，能配图标的只有**供应商**（Providers 里的
`Icon`，可上传图片）。客户端图标只能来自 agent 表，或 agent 插件。

这个插件走 agent 插件路径：用一个 `id: "openclaw"` 的 agent 顶上这个名字，并把它自己的
图标作为 `icon` 交出去。magpie 会把 data URI 存成 `~/.config/magpie/icons/<hash>.svg`，
前端再用 `/api/icons/` 画出来——这四处就都是龙虾了。

## 安装

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/openclaw
```

装完 `magpie ls` 里会多一行 OpenClaw：

```
  OpenClaw          magpie/auto/deepseek-v4-flash                 ~/.openclaw/openclaw.json
```

窗口里的图标随 agent 列表刷新；没变就重开 magpie。

卸载（本地路径装的插件按**路径**移除，不是按包名）：

```sh
magpie plugin rm /Users/you/Code/magpie-plugins/packages/openclaw
```

`~/.config/magpie/icons/` 里那张图会留着，无害，也可以手动删。

## 它写什么，不写什么

**加载插件本身不碰 OpenClaw 的任何文件。** 只有你在 Agents 页给 OpenClaw 点 Connect
（或 `magpie openclaw <model>`）时，magpie 才写一个键：

```
agents.defaults.model.primary = "magpie/<model>"
```

这跟 OpenClaw 现在的写法一致（`magpie/auto/deepseek-v4-flash`）。写之前原值会进 stash，
Disconnect 会原样放回。

**故意没有 `connect()`。** OpenClaw 的 `models.providers.magpie` 是用户自己的，里面除了
`baseUrl` / `apiKey` 还有每个模型的 `contextWindow`、`maxTokens`、`input`、`reasoning`、
`compat`。agent 插件的 `connect()` 返回值会**整块重写** magpie 认识的那些键，magpie 不认识
的字段会丢——所以这个插件不碰 provider 块，只动模型选择。

## 会话页里的 OpenClaw

会话页的数据有两处来源，OpenClaw 现在两边都有：

- **网关记录**：OpenClaw 的请求带 `X-Magpie-Session: openclaw`，magpie 记成一条只读的会话
  （有模型、token、耗时，没有对话内容）。
- **OpenClaw 自己的会话文件**：`~/.openclaw/agents/<agent>/sessions/<id>.jsonl`。这是 Pi 的
  格式（OpenClaw 跑的就是 Pi 的 agent runtime），magpie 直接按 Pi 读：会话标题、工作目录、
  每个模型的 token、工具调用和整段对话都能看到，和 Codex、dsh 的会话一样点开就有内容。
  旁边的 `<id>.trajectory.jsonl`（工具轨迹）和 `<id>.checkpoint.*.jsonl` 不算会话，已跳过；
  OpenClaw 自己注入的 `[System] …` 提示既不当标题也不当用户发言。

第二处靠的是 magpie 侧的 `internal/sessions/openclaw.go`（本仓库 `3rdparty/magpie` 已有）。
只装插件、不重建 magpie 的话，会话页仍然只有那条网关记录。

构建与替换（替换前先备份 App 里的二进制，然后重启 magpie）：

```sh
cd 3rdparty/magpie && make build
cp /Applications/magpie.app/Contents/MacOS/magpie /tmp/magpie.before-openclaw
cp magpie /Applications/magpie.app/Contents/MacOS/magpie
```

想让网关记录直接落到某个本地会话上，把 OpenClaw 的 `X-Magpie-Session` 设成那次会话的 id
（uuid），而不是固定的 `openclaw`：两边 id 相同，会话页会合并成一条，用量也算进那次会话。

## 副作用

- OpenClaw 会作为一行 agent 出现在 Agents 页，可以接线，也可以用
  `magpie visible openclaw <family>` 收窄它被展示的模型。只想换图标就别点开关。
- 它默认看见全部供应商的模型（`magpie models openclaw` 会说 `openclaw is shown every
  provider's models`），因为 magpie 对新 agent 的可见性默认是全开。

## 换图标

图标是 OpenClaw 控制台自带的 favicon（MIT），去掉了 SMIL 动画，源文件在
`icon/openclaw.svg`。改完之后重新编码进 `openclaw.agent.mjs` 的 `ICON`：

```sh
sed 's/  */ /g' icon/openclaw.svg | tr -d '\n' | base64
```

把输出接在 `"data:image/svg+xml;base64,"` 后面即可。magpie 按 base64 的哈希缓存图片，
换了内容会生成新文件，旧的不清。

## 验证

```sh
magpie ls | grep OpenClaw                     # 行在了
ls -lt ~/.config/magpie/icons | head -1       # 刚落的 .svg
jq -r 'keys[]' ~/.config/magpie/stash.json | grep openclaw   # 没点 Connect 时应为空
```

## License

MIT
