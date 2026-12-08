# qianfan-search

magpie **搜索 API 供应商**插件：接入百度千帆平台 AI 搜索（Baidu AI Search，`POST /v2/ai_search[/lite][/chat]`）。装好后它出现在 **Settings → Models → 搜索 API** 的可选列表里，agent 发起联网搜索时由 magpie 自动路由到千帆，不需要 agent 自己带任何搜索工具。

## 安装

```sh
magpie plugin add /path/to/magpie-plugins/packages/qianfan-search
```

## 配置

1. 到 [IAM API Key 控制台](https://console.bce.baidu.com/iam/#/iam/apikey/list) 创建应用 API Key（形如 `bce-v3/ALTAK-…/…`），并确认账号已开通「AI搜索」服务；
2. magpie **Settings → Models → 搜索 API** 里选中「百度千帆 AI 搜索」，在条目的 Key 栏粘贴 API Key。条目 URL 栏可留空；走代理/私有网关时填自定义地址（贴成完整接口地址如 `…/v2/ai_search/chat` 也会被自动拉回根）。

Key 也可用环境变量 `QIANFAN_API_KEY` 兜底（`QIANFAN_API_BASE` 同理，条目 URL 优先）。

### 插件 options（Settings → Plugins）

| 字段 | 默认 | 说明 |
|------|------|------|
| `edition` | `standard` | `lite` 用轻量版 `/lite`，更快更便宜 |
| `answer` | `false` | `true` 走 `/chat` 答案版，千帆额外返回大模型参考答案（作为第一条「千帆参考答案」插入） |
| `searchSource` | `baidu_search` | 或 `baidu_search_v2`（支持更全过滤） |
| `recency` | 空 | 时效过滤默认值：`week` / `month` / `semiyear` / `year` |
| `site` / `block` / `safeSearch` | 空 | 站点限定 / 站点屏蔽 / 严格内容过滤默认值 |
| `apiBase` / `apiKey` | 空 | 环境变量之外的兜底 |

## 行为

- magpie 每次搜索传 `query` + `count`（要的条数），插件把它映射成 `resource_type_filter: [{ type: "web", top_k }]`，并截到千帆上限 50；
- 千帆结果映射成宿主形状 `{ title, url, text, age }`（`content` → `text`，`publish_date` → `age`），片段截 4000 字；
- 401/403（Key 无效或未开通）、429（限流）、402（欠费）带 status 抛回，magpie 按该次搜索失败处理，报错里带控制台地址和下一步动作。

## 接口参考

[千帆 AI 搜索文档](https://cloud.baidu.com/doc/qianfan/s/2mh4su4uy)

## License

MIT
