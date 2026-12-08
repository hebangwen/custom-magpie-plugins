# aiping

把 [AI Ping](https://aiping.cn)（aiping.cn）接到 magpie：一枚 Key 用平台上所有对话模型，并在**用量页显示钱包还剩多少钱**。

## 为什么需要它

AI Ping 是计量中转站：一个 OpenAI 兼容入口 `https://aiping.cn/api/v1`，背后按调用计费，余额分「赠送」和「充值」两部分。magpie 没有内置 aiping 预设，所以这个插件负责三件事：

1. 声明供应商，让所有 agent 都能用 `aiping/<模型>`；
2. 同步平台模型清单（接口不需要 Key）；
3. 把账户余额接到 magpie 的用量体系：供应商账号卡片、`magpie quota`、`GET /v1/magpie/quotas`。

## 安装

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/aiping
```

## 登录

**Providers → Add provider → Plugins → AI Ping**，粘贴 API Key（形如 `QC-…`，在 aiping.cn 控制台的 API Key 页面创建）。只需要这一枚 Key：模型列表和余额查询都用它。

终端等价操作：

```sh
magpie plugin login aiping
```

### Key 失效后重新登录

Key 被删除、手动禁用、写错或额度用尽时，余额接口返回 401。插件随后：

1. **把账号标成需要重新登录**（`usage` 返回 `signIn: "expired"`），magpie 的 **Providers** 页里 AI Ping 账号行会出现 **Sign in again**，托盘和 Usage 卡片同时显示「需要登录」；
2. **在报错里写清地址**，可直接复制：

   - 登录页：<https://aiping.cn/login>
   - API Key 页：<https://aiping.cn/user/apikey>

换 Key 的动作：打开登录页 → 在 API Key 页新建或复制一枚 → **Providers** → AI Ping 账号行 → **Sign in again** → 粘贴。用同一枚 Key 会落回原账号，不会多出一个。

只有 401 才算「需要重新登录」；网络失败、5xx、业务错误码只显示原文，不动登录状态。用量卡里的 `balance` 直接以总额开头，magpie 用第一个金额记余额历史；「需要重新登录」时 `error` 排在余额之前，卡片先说明为什么读不到。

## 用量卡

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| `plan` | `AI Ping 按量计费` | 平台没有套餐概念，按调用扣费 |
| `balance` | `¥100.00（赠送 10.50 · 充值 89.50）` | 总余额在前，赠送/充值拆分在括号里 |
| `balance`（用尽） | `¥0.00（余额已用尽，请到 aiping.cn 充值）` | 只有充值为 0 且赠送为 0 时出现 |

余额字符串**以总额开头**是有意为之：magpie 用 `BalanceNumber` 取其中第一个金额来记余额历史（`balance-history.json`），据此画趋势、估算按当前速度还能用几天。括号里的拆分不参与那次解析，读数不受影响。

所以「用量」这件事由两层给出：平台给当前余额，magpie 把每次读到的余额记成一个点（`balance-history.json`，同一账号最快 5 分钟一点），据此画曲线并用最近 7 天的点拟合，估算按当前速度还能用多久。刷新用量页即可看到新点；余额上升会被识别为充值，拟合线从充值后重新开始。

## 模型列表

插件读 `GET /api/v1/models`（无需 Key），只保留 `model_type` 含 `llm` 或 `vlm` 的模型——当前 136 个模型里 95 个可对话，其中 23 个支持图片输入。图像、视频、语音、embedding、reranker 这些 chat completions 驱动不了的模型不进列表。

- 上下文窗口取 `context_length_range` 的**最大值**：一次请求由平台挑服务商，最宽的那个才是平台能接下的长度。
- 视觉模型带 `attachment`，并把 `image` 加入输入模态。
- 列表缓存 5 分钟；读不到时保留 magpie 已有的模型，不把选择清空。
- 还没登录时先用 4 个平台在售模型垫底（`DeepSeek-V3`、`Qwen3-32B`、`GLM-4.5`、`GLM-4.5V`）。

平台不给单模型的回复上限，所以模型的 `limit` 只写 `context`，不猜 `output`。价格区间（随服务商不同而变）也没有映射到模型的 `cost`：那是 magpie 算费用的输入，用错单位会把用量页的金额算歪。

## 地址覆盖

```sh
AIPING_API_BASE=https://aiping.cn/api/v1
```

粘贴完整端点也能用：`…/chat/completions`、`…/models`、`…/user/remain/points` 会被还原成根地址，不会拼成 `…/models/v1`。

## 已知边界

- **AI Ping 只公开余额查询**（`GET /api/v1/user/remain/points`），没有账单或按次消费明细接口。插件的用量因此只呈现余额及其构成，逐次花费看 magpie 自己的用量日志：那些请求都记在 `aiping` 供应商下。
- Key 被删除或失效时，余额接口返回 401，插件把账号标记为需要重新登录（`signIn: "expired"`），账号行出现 **Sign in again**，报错里带登录页和 API Key 页；其余错误（网络、5xx、业务错误码）只在卡片上显示原文，不动登录状态。
- 账号行上的 **Sign in again** 走的是插件自己的 `api` 登录方式：需要再粘贴一次 Key。同一枚 Key 会按 Key 的哈希落回原来的账号，不会多出一个。
- 只接 chat completions。要用图像、视频、语音模型，请直接调平台接口。

## 验证

```sh
node --test packages/aiping/test/aiping.test.mjs
```

对真实接口的实测（2026-10-22）：

- `GET /api/v1/models` → 136 个模型，插件留下 95 个（72 个 `llm` + 23 个 `vlm`）；
- `GET /api/v1/user/remain/points` 不带 Key → `401 {"code":401,"msg":"unauthorized"}`，带一枚不存在的 Key → `401 {"code":401,"msg":"apikey not found"}`，两者都落到「重新登录」。

端到端（登录后）：

```sh
magpie quota              # 供应商卡片与终端里的余额
curl -s localhost:<port>/v1/magpie/quotas | jq '.quotas[] | select(.provider=="aiping")'
```

## License

MIT
