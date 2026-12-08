# llamacpp-gate

给 llama-server 加一道「就绪屏障」：模型预热期间的请求排队等待，而不是 503 失败。

## 它解决什么

llama.cpp 的 `llama-server` 在加载 GGUF 的那几十秒里，对任何请求回：

```json
{"error":{"code":503,"message":"Loading model","type":"unavailable_error"}}
```

agent 按时到达第一条请求时正好撞进这个窗口，整轮对话按失败计。把 provider 直接指向
`http://127.0.0.1:8080/v1` 时没有任何东西替你等。

这个插件不改变 llama-server 的启动与退出——进程生命周期留在原处。它注册一个同模型表的
provider，转发请求，直到服务真能出词才放行。预热付出的是延迟，不是失败。

## 安装

```sh
magpie plugin add /Users/you/Code/magpie-plugins/packages/llamacpp-gate
magpie plugin options llamacpp-gate '{
  "baseUrl": "http://127.0.0.1:8080/v1",
  "models": [{"id": "qwen3-8b", "name": "Qwen3 8B", "limit": {"context": 32768, "output": 4096}}]
}'
```

`baseUrl` 必填，其余有默认值。装完在 Providers 里选 `llama.cpp (gate)` 的模型。

## 选项

| 选项 | 默认 | |
| --- | --- | --- |
| `baseUrl` | — | 必填，llama-server 的 `/v1` 地址 |
| `models` | `[]` | `{id, name, limit:{context, output}, tool_call, reasoning}`；留空则模型表为空，调用方写什么名字就转发什么名字 |
| `timeoutSeconds` | `180` | 一次请求最多等多久 |
| `apiKey` | `llamacpp` | 发给 llama-server 的 `authorization`；llama-server 默认不校验，但有些人用 `--api-key` 开了校验 |
| `maxConcurrency` | `4` | 这个 provider 的并发上限 |
| `name` | `llama.cpp (gate)` | Providers 里显示的名字 |
| `signIn` | `true` | 插件自动写入一个空的 api 类型登录，免得手动点登录 |

## 等待逻辑

两层，缺一层都会漏：

1. 先打 `/health`，`200` 且 `status == "ok"` 才算就绪，否则每 400 ms 再问一次。
2. 转发后如果仍拿到 503，且响应体里出现 `loading model` 这类措辞，说明撞在探测与到达之间的空档，或者这台服务压根没实现 `/health`——继续等，然后重发。

服务预热完成后才出现的 503（真正的忙、真正的错）原样透传，不会被吞掉。请求被 agent 取消时，
等待随之中断，返回最后一次的 503，不会挂住。

响应头带上观测量：`X-Magpie-Gate-Waited-Ms`（这次等了多久）、`X-Magpie-Gate-Retries`（重发了几次）。

## 与「按需拉起 llama-server」的区别

`not-enough-llama` 那类插件管的是**进程**：请求来了才 spawn，闲着就杀。本插件管的是**等待**：
进程怎么活不关它的事。两个一起用也成立——只是别把 baseUrl 指错。

## 测试

```sh
node --test test/*.test.mjs
```

七个用例覆盖：预热期间排队、已就绪直通、`/v1` 与裸路径、就绪后的真 503 不被吞、abort
打断等待、config 声明、缺 `baseUrl` 时立刻报错。
