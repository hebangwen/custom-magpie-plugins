# llama.cpp

magpie 里给 llama.cpp 用的两张图。这里只是图片，不是一个插件。

## 为什么不是插件

magpie 的插件分三类：provider（模型来源）、网关中间件/hook（改请求）、agent（客户端
的图标和接线）。llama.cpp 是**上游**，一个 OpenAI 兼容的本地服务端，不是客户端；它在
magpie 里的位置是「Providers → 自定义供应商」，图标的来源是 `provider.icon`，而自定义
供应商本来就能换图（`Providers` 编辑器里的 Icon 行，或 `magpie provider icon <id> <file>`）。

magpie 本体没有 llama.cpp 预设（本地预设只有 Ollama、LM Studio、oMLX、MLX-Serve），
官方插件市场（`internal/plugin/market.json`）和本仓库也都没有 llama.cpp 插件。所以
不需要等插件：加一个自定义供应商，再把下面一张图给它即可。

## 用法

```sh
# llama-server 默认把模型文件路径当模型 id，先给它一个干净的名字（重启时加 --alias）
llama-server -m model.gguf --alias qwen3-8b --host 127.0.0.1 --port 8080

magpie provider add "llama.cpp" id=llamacpp url=http://127.0.0.1:8080/v1
magpie provider icon llamacpp /Users/you/Code/magpie-plugins/assets/llamacpp/llama-cpp.svg
magpie providers                          # 一行 llama.cpp，模型 llamacpp/<model>
```

图标会出现在 Providers 的行、Routing 页每个请求的候选（`logoOf` 取 `provider.icon`）、
模型选择器里模型名的旁边。Usage → Requests 表的 where 列只印供应商的**名字**，不带图，
所以那里的区分靠 provider 名和 `llamacpp/` 前缀。

## 两张图

| 文件 | 用在哪 |
| ---- | ------ |
| `llama-cpp.svg` | 深色圆角底 + 白色标记。默认用这张，浅色和深色主题下都看得见 |
| `llama-cpp-ink.svg` | 只有墨色标记，给浅色主题，和相邻的浅色图标放在一起更轻 |

标记本身是 llama.cpp 的品牌图形（[`ggml-org/llama.brand`](https://github.com/ggml-org/llama.brand)，
`icon/icon-dark.svg` 与 `icon/icon-light.svg` 的路径），MIT 许可。magpie 不收 1 MB 以上的
图，这两张都不到 1 KB；上传时按内容哈希存进 `~/.config/magpie/icons/`。
