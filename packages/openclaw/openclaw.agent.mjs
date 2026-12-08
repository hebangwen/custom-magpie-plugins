// OpenClaw's mark, and its model field, for magpie.
//
// magpie draws a request's client by the agent id it heard (see
// internal/agent/agents.go's `others`), and one it doesn't know falls back
// to "generic" — the grey default. OpenClaw isn't a client magpie knows, so
// its traffic in Usage and Routing showed that.
//
// An agent plugin is the one place a picture can come from without changing
// magpie: agentplug keeps the agent's `icon` as a picture given by hand
// (provider/plugin_icon.go), so a data:image URI here is stored in
// ~/.config/magpie/icons and served to the window at /api/icons/.
//
// What this plugin does:
//   • OpenClaw gets a row of its own, and the lobster above its requests in
//     Usage → Agents, Requests and the Routing page's live list;
//   • its one field is agents.defaults.model.primary. magpie writes
//     "magpie/<model>" there only when the user connects it on the Agents
//     page — the same shape OpenClaw's config already spells. Nothing is
//     written before that: loading this plugin touches no file of OpenClaw's.
//
// Why there is no connect(): OpenClaw's models.providers.magpie block
// (baseUrl, apiKey, api, and each model's contextWindow, maxTokens, input,
// reasoning, compat) is the user's own. magpie would rewrite the whole block
// from what connect returns, dropping every field it doesn't know, so the
// plugin leaves the provider alone and only moves the model pick.

// OpenClaw's control-UI favicon (MIT), animation stripped, base64. The SVG
// source beside this file (icon/openclaw.svg) is what to edit; encode it with
//   sed 's/  */ /g' icon/openclaw.svg | tr -d '\n' | base64
const ICON =
  "data:image/svg+xml;base64," +
  [
    "PHN2ZyB2aWV3Qm94PSIwIDAgMTIwIDEyMCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4g",
    "PGRlZnM+IDxsaW5lYXJHcmFkaWVudCBpZD0ibG9ic3Rlci1ncmFkaWVudCIgeDE9IjAlIiB5MT0iMCUiIHgyPSIxMDAlIiB5Mj0i",
    "MTAwJSI+IDxzdG9wIG9mZnNldD0iMCUiIHN0b3AtY29sb3I9IiNmZjRkNGQiLz4gPHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNv",
    "bG9yPSIjOTkxYjFiIi8+IDwvbGluZWFyR3JhZGllbnQ+IDwvZGVmcz4gPCEtLSBPcGVuQ2xhdydzIG1hc2NvdCwgZnJvbSBpdHMg",
    "Y29udHJvbCBVSSdzIGZhdmljb24uc3ZnIChNSVQpLCB3aXRoIHRoZSBTTUlMIGFuaW1hdGlvbiBsZWZ0IG91dDogbWFncGllIGRy",
    "YXdzIGEgY2xpZW50J3MgaWNvbiBhcyBhIHN0aWxsLiAtLT4gPHBhdGggZD0iTTYwIDEwIEMzMCAxMCAxNSAzNSAxNSA1NSBDMTUg",
    "NzUgMzAgOTUgNDUgMTAwIEw0NSAxMTAgTDU1IDExMCBMNTUgMTAwIEM1NSAxMDAgNjAgMTAyIDY1IDEwMCBMNjUgMTEwIEw3NSAx",
    "MTAgTDc1IDEwMCBDOTAgOTUgMTA1IDc1IDEwNSA1NSBDMTA1IDM1IDkwIDEwIDYwIDEwWiIgZmlsbD0idXJsKCNsb2JzdGVyLWdy",
    "YWRpZW50KSIvPiA8cGF0aCBkPSJNMjAgNDUgQzUgNDAgMCA1MCA1IDYwIEMxMCA3MCAyMCA2NSAyNSA1NSBDMjggNDggMjUgNDUg",
    "MjAgNDVaIiBmaWxsPSJ1cmwoI2xvYnN0ZXItZ3JhZGllbnQpIi8+IDxwYXRoIGQ9Ik0xMDAgNDUgQzExNSA0MCAxMjAgNTAgMTE1",
    "IDYwIEMxMTAgNzAgMTAwIDY1IDk1IDU1IEM5MiA0OCA5NSA0NSAxMDAgNDVaIiBmaWxsPSJ1cmwoI2xvYnN0ZXItZ3JhZGllbnQp",
    "Ii8+IDxwYXRoIGQ9Ik00NSAxNSBRMzUgNSAzMCA4IiBzdHJva2U9IiNmZjRkNGQiIHN0cm9rZS13aWR0aD0iMyIgc3Ryb2tlLWxp",
    "bmVjYXA9InJvdW5kIi8+IDxwYXRoIGQ9Ik03NSAxNSBRODUgNSA5MCA4IiBzdHJva2U9IiNmZjRkNGQiIHN0cm9rZS13aWR0aD0i",
    "MyIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+IDxjaXJjbGUgY3g9IjQ1IiBjeT0iMzUiIHI9IjYiIGZpbGw9IiMwNTA4MTAiLz4g",
    "PGNpcmNsZSBjeD0iNzUiIGN5PSIzNSIgcj0iNiIgZmlsbD0iIzA1MDgxMCIvPiA8Y2lyY2xlIGN4PSI0NiIgY3k9IjM0IiByPSIy",
    "LjUiIGZpbGw9IiMwMGU1Y2MiLz4gPGNpcmNsZSBjeD0iNzYiIGN5PSIzNCIgcj0iMi41IiBmaWxsPSIjMDBlNWNjIi8+PC9zdmc+",
  ].join("");

export const agent = {
  id: "openclaw",
  name: "OpenClaw",
  // the file magpie edits, and the one whose presence lists the row
  config: "~/.openclaw/openclaw.json",
  format: "json",
  // the model pick, as OpenClaw spells it: "magpie/auto/deepseek-v4-flash"
  model: "agents.defaults.model.primary",
  prefix: "magpie/",
  // so requests it makes with no magpie key still count as its own
  ua: ["openclaw"],
  icon: ICON,
};
