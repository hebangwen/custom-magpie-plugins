// 记忆插件的设置页：读写 magpie 的插件 options（plugins.json 里本插件的
// options）。页面在沙箱 iframe 里，只能通过 bridge 的 options.get/set 与
// 窗口交互；保存后插件宿主会带着新值重启。
//
// 分组按「什么时候生效」来，而不是按参数长相：来源和分块改了要重建索引，
// 召回参数保存即生效，换嵌入模型会在后台重建并原子切换。所以每组下面都有一句由当前值
// 算出来的话——让这几个数字自己说清楚它们意味着什么。
;(() => {
  const S = globalThis.MemoryPageSchema
  const I = globalThis.MemoryPageI18n
  if (!S || !I) return

  const { AGENTS, DEFAULTS, LIMITS, GROUPS } = S
  const FIELDS = new Map()
  for (const group of GROUPS) for (const f of group.fields) FIELDS.set(f.key, f)
  const NUMERIC = [...FIELDS.values()].filter((f) => f.kind !== "text").map((f) => f.key)
  const KEYS = [...FIELDS.keys()]

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
  const shortcutLabel = isMac ? "⌘S" : "Ctrl S"

  let lang = detectLang(navigator.language)
  let saved = normalize(clone(DEFAULTS))
  // 重建请求号：页面把它写进 options，插件宿主重启时看到新号就开始重建。
  let buildRequest = 0
  const state = { saving: false, building: false, requestedAt: 0, status: null }
  const ui = { sources: new Map(), fields: new Map(), wraps: new Map() }

  const $ = (id) => document.getElementById(id)
  const countEl = $("src-count")
  const toggleEl = $("src-toggle")
  const warnEl = $("src-warn")
  const liveRecall = $("live-recall")
  const liveChunk = $("live-chunk")
  const chunkErr = $("chunk-err")
  const statusEl = $("status")
  const saveBtn = $("save")
  const resetBtn = $("reset")
  const indexSection = $("index")
  const storeBox = $("store")
  const storeModel = $("store-model")
  const storeScale = $("store-scale")
  const lastBuildEl = $("last-build")
  const switchBox = $("switch")
  const switchHead = $("switch-head")
  const switchBar = $("switch-bar")
  const switchFill = $("switch-fill")
  const switchText = $("switch-text")
  const switchNote = $("switch-note")
  const rebuildBtn = $("rebuild")
  const rebuildNote = $("rebuild-note")

  // 运行状态：插件把当前索引/切换进度写成 page/status.js，这里按需轮询。
  // 页面在沙箱里 fetch 不了（CSP connect-src 'none'），但能加载自己目录的 script。
  let pollTimer = 0
  let pollMisses = 0
  let lastStore = null
  let fastPollingUntil = 0

  // ---- 文案 -----------------------------------------------------------------

  function detectLang(tag) {
    return /^zh/i.test(String(tag || "")) ? "zh" : "en"
  }

  function t(key, vars) {
    const table = I[lang] || I.en || {}
    const text = table[key] ?? (I.en && I.en[key]) ?? key
    return vars
      ? String(text).replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole))
      : String(text)
  }

  function applyI18n() {
    const vars = { n: AGENTS.length }
    for (const node of document.querySelectorAll("[data-i18n]")) {
      node.textContent = t(node.dataset.i18n, vars)
    }
  }

  // ---- 值 -------------------------------------------------------------------

  function clone(v) {
    return JSON.parse(JSON.stringify(v))
  }

  function str(v, fallback) {
    return typeof v === "string" && v.trim() ? v.trim() : fallback
  }

  function normalize(raw) {
    const o = { ...DEFAULTS, ...(raw || {}) }
    const out = {}
    for (const key of NUMERIC) {
      const f = FIELDS.get(key)
      const [lo, hi] = LIMITS[key]
      let n = Number(o[key])
      if (o[key] === "" || o[key] == null || !Number.isFinite(n)) n = DEFAULTS[key]
      n = f.kind === "int" ? Math.round(n) : Math.round(n * 100) / 100
      out[key] = Math.min(hi, Math.max(lo, n))
    }
    out.embedModel = str(o.embedModel, DEFAULTS.embedModel)
    out.embedUrl = str(o.embedUrl, DEFAULTS.embedUrl).replace(/\/+$/, "")
    out.sources = {}
    for (const a of AGENTS) {
      out.sources[a.id] = o.sources && o.sources[a.id] !== undefined ? !!o.sources[a.id] : true
    }
    return out
  }

  // 表单里的当前值：没填好的数在这里补默认，越界的夹到允许区间。
  function readForm() {
    const values = {}
    let clamped = false
    for (const [key, input] of ui.fields) {
      const f = FIELDS.get(key)
      const raw = input.value.trim()
      if (f.kind === "text") {
        values[key] = key === "embedUrl" ? raw.replace(/\/+$/, "") || DEFAULTS[key] : raw || DEFAULTS[key]
        continue
      }
      let n = raw === "" ? NaN : Number(raw)
      if (!Number.isFinite(n)) {
        n = DEFAULTS[key]
        clamped = true
      }
      const rounded = f.kind === "int" ? Math.round(n) : Math.round(n * 100) / 100
      const [lo, hi] = LIMITS[key]
      const v = Math.min(hi, Math.max(lo, rounded))
      if (v !== n) clamped = true
      values[key] = v
    }
    values.sources = {}
    for (const a of AGENTS) {
      const cb = ui.sources.get(a.id)
      values.sources[a.id] = cb ? cb.checked : true
    }
    return { values, clamped }
  }

  function signature(v) {
    return JSON.stringify([...KEYS.map((key) => v[key]), AGENTS.map((a) => !!v.sources[a.id])])
  }

  // ---- 画 -------------------------------------------------------------------

  function el(tag, cls, text) {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }

  function render() {
    document.documentElement.lang = lang
    document.title = t("page.title")
    applyI18n()
    renderSources()
    renderFields()
    const kbd = saveBtn.querySelector("kbd")
    if (kbd) kbd.textContent = shortcutLabel
    if (lastStore) applyStoreStatus(lastStore)
    updateRebuildButton()
  }

  function renderSources() {
    const box = $("sources")
    box.replaceChildren()
    ui.sources.clear()
    for (const agent of AGENTS) {
      const row = el("label", "src")
      const cb = el("input")
      cb.type = "checkbox"
      cb.name = "source-" + agent.id
      cb.value = agent.id
      const name = el("span", "src-name", agent.name)
      const path = el("code", "src-path", agent.path)
      path.title = agent.path
      row.append(cb, name, path)
      box.append(row)
      ui.sources.set(agent.id, cb)
      cb.addEventListener("change", () => {
        clearStatus()
        refresh()
      })
    }
  }

  function renderFields() {
    ui.fields.clear()
    ui.wraps.clear()
    for (const group of GROUPS) {
      const box = $(group.id + "-fields")
      if (!box) continue
      box.replaceChildren()
      for (const f of group.fields) box.append(buildField(f))
    }
  }

  function buildField(f) {
    const numeric = f.kind !== "text"
    const [lo, hi] = numeric ? LIMITS[f.key] : []
    const wrap = el("div", "field" + (f.wide ? " wide" : ""))
    const id = "f-" + f.key
    const hintId = id + "-hint"

    const label = el("label", "field-label", t(f.label))
    label.htmlFor = id

    const ctl = el("div", "ctl")
    const input = el("input")
    input.id = id
    input.spellcheck = false
    input.autocomplete = "off"
    if (f.kind === "text") {
      input.type = "text"
    } else {
      input.type = "number"
      input.inputMode = f.kind === "int" ? "numeric" : "decimal"
      input.min = String(lo)
      input.max = String(hi)
      input.step = f.kind === "int" ? "1" : "0.01"
    }
    ctl.append(input)
    if (f.unit) ctl.append(el("span", "unit", t(f.unit)))

    const hint = el("p", "hint", t(f.hint))
    hint.id = hintId
    input.setAttribute("aria-describedby", hintId)

    input.addEventListener("input", () => {
      clearStatus()
      refresh()
    })
    input.addEventListener("blur", () => {
      const v = readForm().values[f.key]
      input.value = String(v)
      clearStatus()
      refresh()
    })

    wrap.append(label, ctl, hint)
    ui.fields.set(f.key, input)
    ui.wraps.set(f.key, wrap)
    return wrap
  }

  function applyValues(values) {
    for (const [key, input] of ui.fields) {
      input.value = String(values[key] ?? "")
    }
    for (const agent of AGENTS) {
      const cb = ui.sources.get(agent.id)
      if (cb) cb.checked = values.sources ? values.sources[agent.id] !== false : true
    }
    refresh()
  }

  function refresh() {
    updateSources()
    updateLive()
    updateFooter()
  }

  function updateSources() {
    const picked = AGENTS.filter((a) => ui.sources.get(a.id)?.checked).length
    countEl.textContent = t("sources.count", { n: picked, total: AGENTS.length })
    toggleEl.textContent = picked === AGENTS.length ? t("sources.none") : t("sources.all")
    warnEl.hidden = picked > 0
    warnEl.textContent = picked > 0 ? "" : t("sources.warn")
  }

  // 一句话说明当前的值意味着什么：数字加粗，其余是解释。
  function fill(node, key, vars = {}) {
    node.replaceChildren()
    for (const piece of t(key).split(/(\{\w+\})/)) {
      if (!piece) continue
      const m = /^\{(\w+)\}$/.exec(piece)
      const got = m ? vars[m[1]] : null
      if (m && got instanceof Node) node.append(got)
      else if (m && got != null) node.append(String(got))
      else node.append(piece)
    }
  }

  function value(text) {
    return el("b", "", String(text))
  }

  function part(key, vars) {
    const node = el("span")
    fill(node, key, vars)
    return node
  }

  function updateLive() {
    const v = readForm().values

    const score =
      v.minScore > 0 ? part("live.score", { v: value(v.minScore.toFixed(2)) }) : part("live.score.none")
    const range = v.days > 0 ? part("live.range", { d: value(v.days) }) : part("live.range.none")
    fill(liveRecall, "live.recall", { k: value(v.k), score, range })

    const overlap =
      v.chunkOverlap > 0
        ? part("live.overlap", {
            o: value(v.chunkOverlap),
            pct: value(Math.max(1, Math.round((v.chunkOverlap / v.chunkSize) * 100))),
          })
        : part("live.overlap.none")
    // 重叠不小于块大小时这句话说不通，交给上面的错误行。
    liveChunk.hidden = v.chunkOverlap >= v.chunkSize
    if (!liveChunk.hidden) {
      const step = v.chunkSize - v.chunkOverlap
      const blocks = value(Math.ceil(10000 / step))
      fill(liveChunk, "live.chunk", { size: value(v.chunkSize), overlap, blocks })
    }
  }

  function updateFooter() {
    const { values } = readForm()
    const overlapBad = values.chunkOverlap >= values.chunkSize
    chunkErr.hidden = !overlapBad
    chunkErr.textContent = overlapBad ? t("field.chunkOverlap.err") : ""
    for (const key of ["chunkSize", "chunkOverlap"]) {
      const wrap = ui.wraps.get(key)
      if (wrap) wrap.classList.toggle("bad", overlapBad)
    }
    const overlapInput = ui.fields.get("chunkOverlap")
    if (overlapInput) {
      if (overlapBad) overlapInput.setAttribute("aria-invalid", "true")
      else overlapInput.removeAttribute("aria-invalid")
    }

    const dirty = signature(values) !== signature(saved)
    saveBtn.disabled = state.saving || !dirty || overlapBad
    resetBtn.disabled = state.saving
    const label = saveBtn.querySelector("span")
    if (label) label.textContent = t(state.saving ? "foot.saving" : "foot.save")
    updateRebuildButton(values)
    renderStatus(dirty)
  }

  function renderStatus(dirty) {
    if (state.status) {
      statusEl.dataset.kind = state.status.kind
      statusEl.textContent = t(state.status.key, state.status.vars)
      return
    }
    statusEl.dataset.kind = dirty ? "dirty" : "idle"
    statusEl.textContent = dirty ? t("foot.dirty") : ""
  }

  function setStatus(kind, key, vars) {
    state.status = { kind, key, vars }
    updateFooter()
  }

  function clearStatus() {
    state.status = null
  }

  // ---- 动作 -----------------------------------------------------------------

  async function save() {
    if (!saveBtn || saveBtn.disabled || state.saving) return
    const { values, clamped } = readForm()
    if (values.chunkOverlap >= values.chunkSize) return
    state.saving = true
    updateFooter()
    try {
      const got = await magpie.options.set({ ...values, buildRequest })
      const next = normalize(got && typeof got === "object" ? got : values)
      saved = next
      if (got && got.buildRequest != null) buildRequest = Number(got.buildRequest) || buildRequest
      applyValues(next)
      setStatus("saved", clamped ? "foot.clamped" : "foot.saved")
    } catch (e) {
      setStatus("bad", "foot.save.error", { msg: (e && e.message) || String(e) })
    } finally {
      state.saving = false
      updateFooter()
    }
    // 保存后插件宿主会重启，状态（可能是刚开始的切换）稍晚才出现
    fastPollingUntil = Date.now() + 15_000
    startPolling(400)
  }

  function reset() {
    if (state.saving) return
    applyValues(normalize(clone(DEFAULTS)))
    const dirty = signature(readForm().values) !== signature(saved)
    setStatus("info", dirty ? "foot.reset.done" : "foot.reset.clean")
  }

  // 重建：把当前参数（分块、来源……）先存好，再带上一个新的 buildRequest。
  // 宿主重启后看到新号就开始重建，进度写到 status.js，页面轮询展示。
  async function rebuild() {
    if (!rebuildBtn || rebuildBtn.disabled || state.building || state.saving) return
    const { values } = readForm()
    if (values.chunkOverlap >= values.chunkSize) return
    state.building = true
    updateFooter()
    try {
      const req = Date.now()
      const got = await magpie.options.set({ ...values, buildRequest: req })
      const next = normalize(got && typeof got === "object" ? got : values)
      saved = next
      buildRequest = Number(got && got.buildRequest) || req
      state.requestedAt = Date.now()
      applyValues(next)
      setStatus("info", "rebuild.requested")
      fastPollingUntil = Date.now() + 60_000
      startPolling(300)
    } catch (e) {
      setStatus("bad", "foot.save.error", { msg: (e && e.message) || String(e) })
    } finally {
      state.building = false
      updateFooter()
    }
  }

  function bind() {
    saveBtn.addEventListener("click", save)
    resetBtn.addEventListener("click", reset)
    rebuildBtn.addEventListener("click", rebuild)
    toggleEl.addEventListener("click", () => {
      const allOn = AGENTS.every((a) => ui.sources.get(a.id)?.checked)
      for (const a of AGENTS) {
        const cb = ui.sources.get(a.id)
        if (cb) cb.checked = !allOn
      }
      clearStatus()
      refresh()
    })
    document.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault()
        save()
      }
    })
  }

  // ---- 运行状态（索引 / 切换进度） -------------------------------------------

  function startPolling(delay) {
    clearTimeout(pollTimer)
    pollTimer = setTimeout(loadStoreStatus, delay)
  }

  function loadStoreStatus() {
    if (document.hidden) {
      startPolling(5000)
      return
    }
    const tag = document.createElement("script")
    let settled = false
    const next = (delay) => {
      if (settled) return
      settled = true
      tag.remove()
      startPolling(delay)
    }
    tag.onload = () => {
      pollMisses = 0
      lastStore = globalThis.__memoryStatus || null
      applyStoreStatus(lastStore)
      const active = lastStore && lastStore.pending
      next(active ? 1000 : Date.now() < fastPollingUntil ? 800 : 8000)
    }
    tag.onerror = () => {
      // 旧版本、只读安装、或插件还没启动：第一次清掉，三次之后不再试
      pollMisses++
      if (pollMisses === 1) {
        lastStore = null
        applyStoreStatus(null)
      }
      if (pollMisses >= 3) return
      next(15000)
    }
    tag.src = "status.js?t=" + Date.now()
    document.head.append(tag)
  }

  function applyStoreStatus(status) {
    if (!status || !status.active) {
      indexSection.hidden = true
      storeBox.hidden = true
      updateRebuildButton()
      return
    }
    indexSection.hidden = false
    storeBox.hidden = false
    const active = status.active
    storeModel.textContent = active.model || "—"
    const sessions = Number(active.sessions) || 0
    storeScale.textContent = sessions ? t("store.scale", { sessions, chunks: Number(active.chunks) || 0 }) : t("store.empty")

    const p = status.pending
    const last = status.lastBuild
    lastBuildEl.hidden = true
    if (!p) {
      switchBox.hidden = true
      if (last && last.ok === false && last.error) {
        lastBuildEl.hidden = false
        lastBuildEl.textContent = t("rebuild.lastFailed", { error: last.error })
      }
      updateRebuildButton()
      return
    }
    switchBox.hidden = false
    state.requestedAt = 0
    const kind = p.kind || "switch"
    const failed = p.state === "failed"
    switchBox.dataset.state = failed ? "failed" : "running"
    switchBox.dataset.kind = kind
    const total = Number(p.total) || 0
    const done = Number(p.done) || 0
    const pct = total ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0
    const stale = !!status.at && Date.now() - status.at > 30_000

    if (kind === "rebuild") {
      switchHead.textContent = failed ? t("rebuild.failed") : t("rebuild.head")
      switchBar.hidden = failed || !total
      const progress = total ? t("rebuild.progress", { done, total }) : t("rebuild.preparing")
      switchText.textContent = failed ? p.error || "" : progress
      switchBar.setAttribute("aria-valuetext", failed ? "" : progress)
      switchNote.textContent = failed ? t("rebuild.retry") : t("rebuild.keep")
      if (stale) switchNote.textContent += " " + t("index.stale")
    } else {
      const model = p.model || "—"
      switchHead.textContent = failed ? t("switch.failed", { model }) : t("switch.to", { model })
      switchBar.hidden = failed || !total
      const progress = total ? t("switch.progress", { done, total, pct }) : t("switch.preparing")
      switchText.textContent = failed ? p.error || "" : progress
      switchBar.setAttribute("aria-valuetext", failed ? "" : progress)
      switchNote.textContent = failed ? t("switch.retry") : t("switch.keep")
      if (stale) switchNote.textContent += " " + t("switch.stale")
    }
    switchFill.style.width = pct + "%"
    switchBar.setAttribute("aria-valuenow", String(pct))
    updateRebuildButton()
  }

  // 重建按钮什么时候能点：没在存/重建、参数没报错、模型不是待切换，
  // 且当前没有正在跑的重建或切换（停更超过 30 秒的重建当作已中断）。
  function updateRebuildButton(values) {
    if (!rebuildBtn) return
    const v = values || readForm().values
    const overlapBad = v.chunkOverlap >= v.chunkSize
    const modelDirty = v.embedModel !== saved.embedModel
    const noSources = AGENTS.every((a) => !ui.sources.get(a.id)?.checked)
    const hasIndex = !!(lastStore && lastStore.active && Number(lastStore.active.sessions) > 0)
    const job = lastStore && lastStore.pending ? lastStore.pending : null
    const stale = !!(lastStore && lastStore.at) && Date.now() - lastStore.at > 30_000
    // 失败/停更的重建不挡按钮：再点一次就是重试；切换失败仍然挡（得先处理模型）。
    const live = job && !(job.kind === "rebuild" && (job.state === "failed" || stale)) ? job : null
    const rebuilding = !!live && live.kind === "rebuild"
    const switching = !!live && live.kind !== "rebuild"
    const justSubmitted = !!state.requestedAt && Date.now() - state.requestedAt < 8000 && !job

    rebuildBtn.disabled = state.saving || state.building || overlapBad || noSources || modelDirty || !!live || justSubmitted
    rebuildBtn.textContent = rebuilding
      ? t("rebuild.runningButton")
      : hasIndex
        ? t("rebuild.button")
        : t("rebuild.buildButton")

    let note = hasIndex ? t("rebuild.note") : t("rebuild.buildNote")
    if (overlapBad) note = t("field.chunkOverlap.err")
    else if (noSources) note = t("sources.warn")
    else if (modelDirty) note = t("rebuild.waitModel")
    else if (switching) note = job.state === "failed" ? t("rebuild.waitSwitchFailed") : t("rebuild.waitSwitch")
    else if (rebuilding) note = t("rebuild.watch")
    if (rebuildNote) rebuildNote.textContent = note
  }

  function onTheme(theme) {
    const next = detectLang(theme && theme.lang)
    if (next === lang) return
    const { values } = readForm()
    lang = next
    render()
    applyValues(values)
  }

  async function boot() {
    if (!globalThis.magpie) {
      setStatus("bad", "foot.offline")
      return
    }
    let theme
    try {
      theme = await magpie.ready
    } catch (e) {
      setStatus("bad", "foot.load.error", { msg: (e && e.message) || String(e) })
      return
    }
    if (theme && theme.lang && detectLang(theme.lang) !== lang) {
      const { values } = readForm()
      lang = detectLang(theme.lang)
      render()
      applyValues(values)
    }
    if (typeof magpie.onTheme === "function") magpie.onTheme(onTheme)
    try {
      const raw = await magpie.options.get()
      buildRequest = Number(raw && raw.buildRequest) || 0
      const cur = normalize(raw)
      saved = cur
      applyValues(cur)
    } catch (e) {
      setStatus("bad", "foot.load.error", { msg: (e && e.message) || String(e) })
    }
    updateFooter()
  }

  render()
  applyValues(normalize(clone(DEFAULTS)))
  bind()
  boot()
  startPolling(0)
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) startPolling(200)
  })
})()
