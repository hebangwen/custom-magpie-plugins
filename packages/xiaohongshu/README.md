# magpie-xiaohongshu

A magpie plugin that puts a local [xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp)
server's tools on magpie's plugin-tools MCP server, so every agent that
already takes magpie's MCP endpoint gets 小红书 too — no second MCP server
in every agent's config.

Each tool is named `xiaohongshu_<tool>` on magpie's endpoint
(`http://127.0.0.1:3425/mcp/magpie/tools`), which is `mcp__magpie__xiaohongshu_<tool>`
in dsh.

## The server it drives

The plugin talks to xiaohongshu-mcp over Streamable HTTP. It is a browser
driver holding the account's cookies, so it is a separate process — and nothing
else supervises it:

```sh
~/Code/xiaohongshu-mcp/xiaohongshu-mcp-bin -headless -port :18060
```

**The plugin starts it when it isn't there.** A call that finds the port closed
spawns the binary, waits up to 30 s for `GET /health` to answer, then puts the
same call through again — so the first call after a reboot costs a browser
boot (~5 s) instead of an error, and no terminal has to be open first. Only a
refused connection triggers it: a timeout or a 5xx means the service is up and
busy, which another process would not fix, and a refused request never reached
anything, so a write tool cannot be run twice by the retry.

- One start per burst: concurrent calls share a single start, and a start that
  just failed is not retried for 15 s.
- The service is spawned detached, in the directory holding the binary (so it
  reads the `cookies.json` saved there) with `COOKIES_PATH` named explicitly.
  It outlives the call and magpie's plugin host, so the next call finds it up.
- Its output goes to `~/.config/magpie/xiaohongshu-mcp.log`.
- Set `XIAOHONGSHU_AUTOSTART=0` when something else owns the process (launchd,
  a container, another agent) — the error then names the command to run.

`GET /health` answering `{"data":{"status":"healthy"}}` means it is up;
`xiaohongshu_check_login_status` says whether the account is still signed in.

| Environment | |
| --- | --- |
| `XIAOHONGSHU_MCP_URL` | Its MCP endpoint; default `http://127.0.0.1:18060/mcp` |
| `XIAOHONGSHU_MCP_BIN` | The binary to start; default `~/Code/xiaohongshu-mcp/xiaohongshu-mcp-bin` |
| `XIAOHONGSHU_AUTOSTART` | `0` turns auto-start off; on by default |
| `XIAOHONGSHU_AUTH_TOKEN` | The `-token`/`AUTH_TOKEN` the server was started with, if any |

## Install

```sh
magpie plugin add ~/Code/magpie-plugins/packages/xiaohongshu
```

Plugins are loaded when magpie starts, and an agent learns the tool list
when it connects: restart magpie after installing, and reconnect the agent
(dsh: restart it) to see the new tools.

## The tools

Read: `check_login_status`, `get_login_qrcode`, `list_feeds`,
`search_feeds`, `get_feed_detail`, `user_profile`, `get_my_profile`,
`list_notifications`, `get_unread_count`.

Write: `like_feed`, `favorite_feed`, `post_comment_to_feed`,
`reply_comment_in_feed`, `like_notification`, `reply_notification`,
`publish_content`, `publish_with_video`.

Destructive: `delete_cookies` signs the account out — the cookies file goes
away and a QR code login is needed again.

`tools.json` is the tool list as the server reported it. Magpie notes a
plugin's tools when it loads it, so this cannot be asked for on the fly;
re-dump it after upgrading the server:

```sh
curl -s -X POST http://127.0.0.1:18060/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).result.tools.map(({name,description,inputSchema})=>({name,description:description||"",inputSchema:inputSchema||{type:"object",properties:{}}}));require("node:fs").writeFileSync("tools.json",JSON.stringify(t,null,2)+"\n")})'
```

## Limits

- magpie ends a tool call at 55 s; the plugin gives up at 50 s. A publish
  that drives the composer longer than that answers with the timeout, not
  with a half-done note — check the account before retrying.
- The server is `-headless`: 小红书's risk control may answer a signed-in
  status while a feed call lands on the login wall. Verify with
  `list_feeds` before a long run.
- An inline image over 4 KB is written to a temp file and named in the
  answer, rather than pasted into the agent's context.
