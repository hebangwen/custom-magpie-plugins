# magpie-overleaf

把 **Overleaf 项目**变成一组 agent 工具，挂在 magpie 的 plugin-tools MCP 服务器上，
每个已经连了 magpie 的 agent（dsh / openclaw / codex / claude …）都能直接用：

- 列项目、看文件树、主文档和你的权限 → 找到「那份简历」
- 读 `.tex`，拿到 `revision`
- **定点改稿**（替换 1–100 处文字）或整篇重写，带 revision 校验，不会静默覆盖你同时在网页端的编辑
- 编译，拿到页数、错误列表；顺手把 PDF 存到本地
- 读编译日志、列审阅评论、下载项目里的文件

工具在 magpie 端点上是 `overleaf_<tool>`，在 dsh 里是 `mcp__magpie__overleaf_<tool>`。

## 零依赖：不需要装任何东西

只用了 Node 自带的能力：`fetch` 调网页接口，`tls`/`net` 说 Overleaf 的实时协议，
`crypto` 算哈希。**没有 npm 依赖，也没有外部命令。**

为什么是"自己实现"而不是包一层现成的 CLI：Overleaf 的**读取**用 REST 还凑合，但
**保存**走的是 Socket.IO 0.9 + ShareJS 的 OT（操作变换）——`joinDoc` 拿版本号和正文，
`applyOtUpdate` 提交一次操作，再用 `otUpdateApplied` 确认落地。这一段没有 REST 等价物，
必须照着协议实现：

| 文件 | 负责 |
| --- | --- |
| [lib/ws.mjs](lib/ws.mjs) | RFC 6455 客户端。Node 内置的 `WebSocket` 不能带请求头，而 Overleaf 用 `Cookie` 认证实时连接 |
| [lib/socketio.mjs](lib/socketio.mjs) | Socket.IO 0.9：握手、心跳、事件与 ack |
| [lib/project.mjs](lib/project.mjs) | `joinProject` / `joinDoc` / `applyOtUpdate` / `leaveDoc`，以及文件树 |
| [lib/ot.mjs](lib/ot.mjs) | 文本 diff → OT 操作、revision 的签发与校验 |
| [lib/ops.mjs](lib/ops.mjs) | 11 个工具背后的操作层（读、写、搜、编译、下载、评论） |
| [lib/logparse.mjs](lib/logparse.mjs) | LaTeX 日志解析（错误、警告、页数） |
| [lib/http.mjs](lib/http.mjs) · [lib/cookies.mjs](lib/cookies.mjs) | 浏览器的 REST 路由 + CSRF + cookie jar |
| [index.mjs](index.mjs) | 工具定义与「结果怎么说人话」 |

## 准备：给它一份会话（约 30 秒）

Overleaf 没有公开 API，这些接口是网页端在用的那套，所以需要**你已登录的会话 cookie**。

1. 浏览器打开并登录 `overleaf.com`
2. DevTools → **Application** → **Cookies** → `https://www.overleaf.com`
3. 找到 **`overleaf_session2`**，复制它的 Value（很长，形如 `s%3A...`）
4. 写进约定位置：

```sh
mkdir -p ~/.config/magpie/overleaf && chmod 700 ~/.config/magpie/overleaf
printf 'overleaf_session2=%s\n' '把复制的值粘在这里' > ~/.config/magpie/overleaf/session.txt
chmod 600 ~/.config/magpie/overleaf/session.txt
```

也支持 Netscape 格式的 `cookies.txt`（浏览器导出插件给的都行），放在同一目录：

```
~/.config/magpie/overleaf/cookies.txt
```

两种放好任意一个就行。**验证**：装好插件后跑一次 `overleaf_status`，它会说会话到什么时候。

> 这份 cookie **等同于整个账号的登录态**：不是单个项目、不能单独吊销、有效期约 5 天
> （滑动续期）。放 `600` 权限，别提交进仓库。想让会话立刻失效，去 Overleaf 点一次
> 「登出所有设备」。
>
> 用 `cookies.txt` 时，插件每次请求都会把刷新后的 cookie **写回这个 jar**（原子写、
> `600`），所以日常用不会突然过期；`session.txt` 是只读的单值，值过期了要重新复制一次。

旧版本的插件（基于 `overleaf-web-mcp` CLI）留下的
`~/Library/Application Support/overleaf-web-mcp/cookies.txt` 也会被自动认出来，不用搬家。

## 装到 magpie

```sh
magpie plugin add ~/Code/magpie-plugins/packages/overleaf
```

（等价于在 magpie 的 **Settings → Plugins** 里添加这个本地目录。）

插件在 magpie 启动时加载，agent 在连接时拿到工具清单：**装完重启 magpie，
再重连 agent**（dsh 要重启），新工具才会出现。

## 工具

| 工具 | 做什么 |
| --- | --- |
| `overleaf_status` | 会话是否有效、到期时间、能访问几个项目 |
| `overleaf_projects` | 列项目（名称、id、权限、更新时间），可按名字过滤 |
| `overleaf_tree` | 文件树 + 主文档 + 编译器 + 你的权限 |
| `overleaf_read` | 读一个文本文件，返回**全文 + revision** |
| `overleaf_edit` | 定点替换：`edits: [{oldText, newText}]`，一次最多 100 处 |
| `overleaf_write` | 整篇替换 |
| `overleaf_search` | 全文搜字面文字，返回 `文件:行:列` + 上下文 |
| `overleaf_compile` | 编译；给 `downloadTo` 就顺手把 PDF 存到本地 |
| `overleaf_log` | 读编译日志（默认只给错误行），不重新编译 |
| `overleaf_download` | 把项目里的文件存到本地 |
| `overleaf_comments` | 列审阅评论 |

两个约定值得知道：

- **`project` 可以写 id，也可以写名字**（`resume`）。名字匹配到多个项目时会
  直接报错并列出候选，不猜。
- **写必须带 `revision`**（`overleaf_read` 给的）。文档在你读完之后被改过，写入
  会被拒绝——这是防止覆盖别人（或你在网页端自己）的修改。写完返回新的 `revision`，
  接着改就用新的那个。

## 典型用法

```
先看看我 Overleaf 上那份简历，读一下 main.tex
  → overleaf_projects → overleaf_tree(project="resume") → overleaf_read(path="main.tex")

把简历里 2024.07 改成 2024.06，再把 64% 改成 71%
  → overleaf_read 拿 revision → overleaf_edit(edits=[{oldText:"2024.07",newText:"2024.06"},…])

编译一下，PDF 存到 ~/Desktop/resume.pdf
  → overleaf_compile(project="resume", downloadTo="/Users/…/Desktop/resume.pdf")

编译失败了，看下日志
  → overleaf_log(project="resume")     # 不用带 buildRef，默认读上一次编译
```

编译成功时大概长这样：

```
编译成功 · 1 页 · 0 error / 0 warning · 1 次 latex 运行
项目 resume（6b16a865ca4bee015d883e8c） · 主文档 main.tex · build 1a2562a4b2f-930a2acf967d2f8e

PDF 已保存到 /Users/…/Desktop/resume.pdf（119 KB）

看完整日志：overleaf_log（默认读这一次编译；想读更早的构建就带 buildRef）。
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `OVERLEAF_SESSION` | 直接给 `overleaf_session2` 的值，优先于文件 |
| `OVERLEAF_COOKIE_JAR_FILE` | 指到别处的 Netscape cookie jar |
| `OVERLEAF_BASE_URL` | 自建 Overleaf 实例，默认 `https://www.overleaf.com` |
| `OVERLEAF_TIMEOUT_MS` | 单次请求超时，默认 30000、上限 50000 |

## 边界与坑

- **一次工具调用最多 50 秒**（magpie 在 55 秒切断）。编译给了 45 秒；大文档可能撞线，
  那时报「编译超时」，用 `draft: true` 或减少内容再试。
- **免费账号的编译有配额**，连续编译会被限流（`RATE_LIMITED`），等一会儿再来。
- **会话约 5 天过期**。`overleaf_status` 会告诉你还有多久；用 `cookies.txt` 时插件
  会把续期写回，用 `session.txt` 时要重新复制一次。
- **项目 socket 空闲 60 秒自动关闭**：同一个项目的连续操作（tree → read → write）共用
  一次握手，闲下来就断开，免得协作者一直看到你「在线」。
- **只读协作者写不了**：`overleaf_tree` 会显示你的权限；`review` 权限可以发 track
  changes，`readOnly` 只能看。
- **表情/非 BMP 字符**：Overleaf 的编辑器拒绝某些涉及这类字符的更新，插件会明确报
  `UPDATE_TOO_LARGE` 而不是写出一个坏文档——把改动拆小、避开那个字符。
- **不要在网页端和 agent 同时改同一份文档**。revision 校验会挡住覆盖，你会看到
  「被改过了」的报错——说明真有人改了，重新读一遍再改。
- **评论只给内容**：定位到行需要额外的 ranges 索引，暂未实现；评论本身（谁、说了什么、
  是否已解决）都能读到。

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| `没有找到 Overleaf 会话` | 按上面「准备」放 `session.txt` 或 `cookies.txt`；报错里带具体路径 |
| `Overleaf 会话无效或已过期` | cookie 过期或被登出：重新复制一次 `overleaf_session2` |
| `匹配到 N 个项目` | 项目名有歧义，用 id（`overleaf_projects` 里有） |
| `被改过了…重新读一次` | revision 过期（你或别人改了文档），重读再写 |
| `Overleaf 限流了` | 免费账号编译/请求配额，等几分钟 |
| `部署了但工具没出现` | magpie 没重启，或 agent 没重连 |

## License

MIT。Overleaf 是第三方服务，这里用的是网页端在用的接口（非官方公开 API），
账号风险自担；读写的都是你自己账号里的项目。