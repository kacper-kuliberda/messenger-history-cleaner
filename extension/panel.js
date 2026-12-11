/*
 * Messenger History Cleaner: floating panel (extension's isolated world).
 *
 * Talks to page.js through window.postMessage. Keeps the list of protected
 * chats in chrome.storage.local. Nothing is cleaned unless you tick a chat,
 * and protected chats cannot be ticked (the engine refuses them as well).
 */

(function () {
  "use strict";

  if (globalThis.__MC_PANEL__) return;
  globalThis.__MC_PANEL__ = true;

  const CHANNEL = "__msgr_cleaner__";
  const KEY_PROTECTED = "mc_protected";
  const KEY_OPTS = "mc_opts";

  const state = {
    chats: [],
    selected: new Set(),
    protected: {}, // chatId -> { name, keys: [threadKeys] }
    running: false,
    paused: false,
    pending: new Map(),
    counter: 0,
    rows: new Map(), // chatId -> progress row
  };

  // ------------------------------------------------------------------ markup

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: ui-sans-serif, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .shell { width: 460px; max-height: calc(100vh - 40px); display: flex; flex-direction: column;
      background: #11141a; color: #e6e9ef; border: 1px solid #2a3140; border-radius: 12px;
      box-shadow: 0 18px 48px rgba(0,0,0,.5); font-size: 13px; overflow: hidden; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #2a3140; cursor: grab; user-select: none; }
    header h1 { font-size: 14px; margin: 0; flex: 1; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 99px; background: #2a3140; color: #aab3c5; }
    .pill.ok { background: #16351f; color: #7ee2a0; } .pill.busy { background: #1d2b4a; color: #8fb4ff; }
    .pill.warn { background: #3a2e12; color: #f3c969; } .pill.err { background: #3d1717; color: #ff8f8f; }
    .body { overflow: auto; padding: 10px 12px 14px; display: flex; flex-direction: column; gap: 12px; }
    section { background: #161a22; border: 1px solid #232a37; border-radius: 10px; padding: 10px; }
    h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .5px; color: #8d97ab; margin: 0 0 8px; }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
    button { background: #232a37; color: #e6e9ef; border: 1px solid #323b4d; border-radius: 7px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
    button:hover:not(:disabled) { border-color: #4a5670; } button:disabled { opacity: .45; cursor: default; }
    button.primary { background: #2f6fed; border-color: #2f6fed; } button.danger { background: #c9373c; border-color: #c9373c; }
    input, select { background: #0e1116; color: #e6e9ef; border: 1px solid #2f3747; border-radius: 6px; padding: 4px 6px; font-size: 12px; }
    input[type=checkbox] { accent-color: #2f6fed; }
    .grow { flex: 1; min-width: 0; }
    .list { max-height: 260px; overflow: auto; border: 1px solid #232a37; border-radius: 8px; }
    .chat { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-bottom: 1px solid #1d232e; }
    .chat:last-child { border-bottom: 0; }
    .chat .name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chat .meta { font-size: 11px; color: #8d97ab; }
    .chat.is-protected { background: #12241a; }
    .keep { font-size: 11px; padding: 3px 8px; }
    .keep.on { background: #1f7a43; border-color: #1f7a43; }
    .muted { color: #8d97ab; font-size: 11px; }
    label.inline { display: flex; align-items: center; gap: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th, td { text-align: left; padding: 4px; border-bottom: 1px solid #1d232e; vertical-align: top; }
    th { color: #8d97ab; font-weight: 500; }
    .log { max-height: 140px; overflow: auto; font-size: 11px; font-family: ui-monospace, Consolas, monospace; white-space: pre-wrap; }
    .log .error { color: #ff8f8f; } .log .warn { color: #f3c969; }
    pre { max-height: 200px; overflow: auto; font-size: 11px; background: #0e1116; padding: 6px; border-radius: 6px; white-space: pre-wrap; }
    .launcher { position: fixed; right: 20px; bottom: 20px; width: 46px; height: 46px; border-radius: 50%;
      background: #2f6fed; color: #fff; border: 0; font-weight: 700; font-size: 12px; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,.4); }
  `;

  const HTML = `
    <div class="shell" id="shell">
      <header id="drag">
        <h1>Messenger History Cleaner</h1>
        <span class="pill" id="status">connecting…</span>
        <button id="close" title="Hide">×</button>
      </header>
      <div class="body">
        <section>
          <h2>1 · Pick chats</h2>
          <div class="row">
            <button id="load" class="primary">Load chat list</button>
            <button id="load-all" title="Scrolls the whole inbox in; can take a minute">Load all conversations</button>
          </div>
          <div class="row">
            <input id="search" class="grow" placeholder="Search chats…" />
            <select id="filter">
              <option value="all">All</option>
              <option value="selected">To clean</option>
              <option value="protected">Protected</option>
            </select>
          </div>
          <div class="list" id="list"><div class="chat muted">Press “Load chat list”.</div></div>
          <div class="row" style="margin-top:6px">
            <button id="sel-visible">Tick all shown</button>
            <button id="sel-none">Untick all</button>
            <span class="muted grow" id="counts"></span>
          </div>
          <div class="muted">Tick = clean this chat. <b>Keep</b> = protected: never cleaned, remembered between visits.</div>
        </section>

        <section>
          <h2>2 · What to remove</h2>
          <div class="row">
            <span>Your messages older than</span>
            <select id="age">
              <option value="0">any age (everything)</option>
              <option value="30">1 month</option>
              <option value="182">6 months</option>
              <option value="365">1 year</option>
              <option value="730">2 years</option>
              <option value="custom">a date…</option>
            </select>
            <input id="to-date" type="date" style="display:none" />
          </div>
          <div class="row">
            <span>Stop at (optional)</span>
            <input id="from-date" type="date" title="Leave empty to go back to the very first message" />
            <span class="muted">empty = the very beginning</span>
          </div>
          <div class="row">
            <label class="inline"><input id="dry" type="checkbox" checked /> Dry run (count only, remove nothing)</label>
          </div>
          <div class="row">
            <span>Delay between removals</span>
            <input id="delay" type="number" min="300" step="100" value="1500" style="width:80px" /> <span class="muted">ms</span>
            <span>Max per run</span>
            <input id="max" type="number" min="0" value="100" style="width:70px" /> <span class="muted">0 = no limit</span>
          </div>
        </section>

        <section>
          <h2>3 · Run</h2>
          <div class="row">
            <button id="start" class="primary" disabled>Start dry run</button>
            <button id="pause" disabled>Pause</button>
            <button id="stop" disabled>Stop</button>
          </div>
          <table>
            <thead><tr><th>Chat</th><th>Read</th><th>Yours</th><th>Removed</th><th>Failed</th><th>Back to</th></tr></thead>
            <tbody id="progress"></tbody>
          </table>
          <div class="log" id="log"></div>
        </section>

        <section>
          <h2>Diagnose</h2>
          <div class="row"><button id="diag">Report</button><button id="copy">Copy</button>
            <span class="muted">field names only, no message text</span></div>
          <pre id="diag-out">Not run yet.</pre>
        </section>
      </div>
    </div>
  `;

  // ------------------------------------------------------------------- mount

  const host = document.createElement("div");
  Object.assign(host.style, { position: "fixed", top: "20px", right: "20px", zIndex: "2147483647", display: "none" });
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${CSS}</style>${HTML}`;
  document.documentElement.appendChild(host);

  const launcherHost = document.createElement("div");
  const launcherRoot = launcherHost.attachShadow({ mode: "open" });
  launcherRoot.innerHTML = `<style>${CSS}</style><button class="launcher" title="Messenger History Cleaner">MHC</button>`;
  Object.assign(launcherHost.style, { position: "fixed", zIndex: "2147483647" });
  document.documentElement.appendChild(launcherHost);

  const $ = (id) => root.querySelector(`#${id}`);

  function show() {
    host.style.display = "block";
    launcherHost.style.display = "none";
  }
  function hide() {
    host.style.display = "none";
    launcherHost.style.display = "block";
  }
  launcherRoot.querySelector("button").addEventListener("click", show);
  $("close").addEventListener("click", hide);
  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.target === "mc-panel" && message.kind === "toggle") {
      if (host.style.display === "none") show();
      else hide();
    }
    return false;
  });

  // Drag by the header.
  (function enableDrag() {
    const handle = $("drag");
    let start = null;
    handle.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) return;
      const rect = host.getBoundingClientRect();
      start = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
      if (!start) return;
      host.style.left = `${Math.max(0, start.left + event.clientX - start.x)}px`;
      host.style.top = `${Math.max(0, start.top + event.clientY - start.y)}px`;
      host.style.right = "auto";
    });
    handle.addEventListener("pointerup", () => (start = null));
  })();

  // ------------------------------------------------------------------ bridge

  function call(kind, payload, timeoutMs = 20000) {
    return new Promise((resolve) => {
      const id = `p${Date.now().toString(36)}${(state.counter += 1)}`;
      const timer = setTimeout(() => {
        state.pending.delete(id);
        resolve({ error: `Messenger tab did not answer within ${Math.round(timeoutMs / 1000)}s` });
      }, timeoutMs);
      state.pending.set(id, { resolve, timer });
      window.postMessage({ channel: CHANNEL, dir: "to-page", id, kind, payload }, window.location.origin);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== "from-page") return;
    if (data.kind === "reply" && state.pending.has(data.id)) {
      const entry = state.pending.get(data.id);
      clearTimeout(entry.timer);
      state.pending.delete(data.id);
      entry.resolve({ result: data.result, error: data.error });
    } else if (data.kind === "event") {
      onEvent(data);
    }
  });

  // --------------------------------------------------------------- utilities

  function setStatus(text, cls = "") {
    const pill = $("status");
    pill.textContent = text;
    pill.className = `pill ${cls}`;
  }

  function log(text, level = "info") {
    const line = document.createElement("div");
    line.className = level;
    line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
    $("log").prepend(line);
    while ($("log").children.length > 300) $("log").lastChild.remove();
  }

  const fmtDate = (ts) => (ts ? new Date(ts).toLocaleDateString() : "—");
  const isProtected = (chat) => !!state.protected[chat.id];

  async function saveProtected() {
    try {
      await chrome.storage.local.set({ [KEY_PROTECTED]: state.protected });
    } catch {
      log("Could not save the protected list.", "error");
    }
  }

  function readOpts() {
    const age = $("age").value;
    let to = null;
    if (age === "custom") {
      to = $("to-date").value ? new Date(`${$("to-date").value}T00:00:00`).getTime() : null;
    } else if (Number(age) > 0) {
      to = Date.now() - Number(age) * 86400000;
    }
    const from = $("from-date").value ? new Date(`${$("from-date").value}T00:00:00`).getTime() : null;
    return {
      to,
      from,
      dryRun: $("dry").checked,
      delayMs: Math.max(300, Number($("delay").value) || 1500),
      maxRemovals: Math.max(0, Number($("max").value) || 0),
    };
  }

  function saveOpts() {
    try {
      chrome.storage.local.set({
        [KEY_OPTS]: { age: $("age").value, toDate: $("to-date").value, fromDate: $("from-date").value, delay: $("delay").value, max: $("max").value },
      });
    } catch {
      /* not critical */
    }
  }

  // ------------------------------------------------------------------ render

  function visibleChats() {
    const term = $("search").value.trim().toLowerCase();
    const filter = $("filter").value;
    return state.chats.filter((chat) => {
      if (term && !chat.name.toLowerCase().includes(term)) return false;
      if (filter === "selected" && !state.selected.has(chat.id)) return false;
      if (filter === "protected" && !isProtected(chat)) return false;
      return true;
    });
  }

  function renderList() {
    const list = $("list");
    list.textContent = "";
    const chats = visibleChats();
    if (!chats.length) {
      const empty = document.createElement("div");
      empty.className = "chat muted";
      empty.textContent = state.chats.length ? "No chats match." : "Press “Load chat list”.";
      list.appendChild(empty);
    }
    for (const chat of chats) {
      const prot = isProtected(chat);
      const row = document.createElement("div");
      row.className = `chat${prot ? " is-protected" : ""}`;

      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = state.selected.has(chat.id) && !prot;
      box.disabled = prot || state.running;
      box.title = prot ? "Protected: cannot be cleaned" : "Clean this chat";
      box.addEventListener("change", () => {
        if (box.checked) state.selected.add(chat.id);
        else state.selected.delete(chat.id);
        renderCounts();
      });

      const info = document.createElement("div");
      info.className = "grow";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = chat.name;
      name.title = chat.name;
      const meta = document.createElement("div");
      meta.className = "meta";
      const bits = [`last active ${fmtDate(chat.lastTs)}`];
      if (chat.group) bits.push("group");
      if (chat.encrypted) bits.push(chat.parts.length > 1 ? "encrypted + older history" : "encrypted");
      if (chat.folder && chat.folder !== "inbox") bits.push(chat.folder);
      meta.textContent = bits.join(" · ");
      info.append(name, meta);

      const keep = document.createElement("button");
      keep.className = `keep${prot ? " on" : ""}`;
      keep.textContent = prot ? "Kept ✓" : "Keep";
      keep.disabled = state.running;
      keep.title = prot ? "Click to un-protect" : "Protect this chat: it will never be cleaned";
      keep.addEventListener("click", async () => {
        if (isProtected(chat)) {
          if (!window.confirm(`Stop protecting “${chat.name}”?`)) return;
          delete state.protected[chat.id];
        } else {
          state.protected[chat.id] = { name: chat.name, keys: chat.parts.map((part) => part.key) };
          state.selected.delete(chat.id);
        }
        await saveProtected();
        renderList();
      });

      row.append(box, info, keep);
      list.appendChild(row);
    }
    renderCounts();
  }

  function renderCounts() {
    const protectedCount = state.chats.filter(isProtected).length;
    $("counts").textContent = state.chats.length
      ? `${state.chats.length} chats · ${state.selected.size} to clean · ${protectedCount} kept`
      : "";
    const dry = $("dry").checked;
    const start = $("start");
    start.disabled = state.running || state.selected.size === 0;
    start.textContent = dry ? `Start dry run (${state.selected.size})` : `Remove for everyone (${state.selected.size})`;
    start.className = dry ? "primary" : "danger";
    $("pause").disabled = !state.running;
    $("pause").textContent = state.paused ? "Resume" : "Pause";
    $("stop").disabled = !state.running;
    $("load").disabled = state.running;
    $("load-all").disabled = state.running;
  }

  function progressRow(chatId, name) {
    if (state.rows.has(chatId)) return state.rows.get(chatId);
    const tr = document.createElement("tr");
    const cells = {};
    for (const key of ["name", "scanned", "found", "removed", "failed", "oldest"]) {
      const td = document.createElement("td");
      tr.appendChild(td);
      cells[key] = td;
    }
    cells.name.textContent = name || chatId;
    $("progress").appendChild(tr);
    const entry = { tr, cells };
    state.rows.set(chatId, entry);
    return entry;
  }

  function paintStats(entry, stats, phase) {
    if (!stats) return;
    entry.cells.scanned.textContent = String(stats.scanned);
    entry.cells.found.textContent = String(stats.found) + (stats.locked ? ` (+${stats.locked} locked)` : "");
    entry.cells.removed.textContent = String(stats.removed);
    entry.cells.failed.textContent = String(stats.failed);
    entry.cells.oldest.textContent = fmtDate(stats.oldestTs) + (phase ? ` · ${phase}` : "");
  }

  // ------------------------------------------------------------------ events

  function onEvent(data) {
    switch (data.event) {
      case "run-start":
        state.running = true;
        state.paused = false;
        setStatus(data.dryRun ? "dry run…" : "removing…", "busy");
        break;
      case "chat-start":
        progressRow(data.chatId, data.name);
        log(`Started: ${data.name}`);
        break;
      case "progress":
        paintStats(progressRow(data.chatId), data.stats, data.phase);
        break;
      case "chat-done": {
        const chat = state.chats.find((c) => c.id === data.chatId);
        const entry = progressRow(data.chatId, chat && chat.name);
        paintStats(entry, data.stats);
        log(`Done: ${chat ? chat.name : data.chatId} (${data.reason})`);
        break;
      }
      case "paused":
        state.paused = true;
        setStatus("paused", "warn");
        log(data.reason, "warn");
        break;
      case "log":
        log(data.text, data.level);
        break;
      case "run-done":
        state.running = false;
        state.paused = false;
        setStatus(data.stopped ? "stopped" : "finished", data.stopped ? "warn" : "ok");
        log(`Run ${data.stopped ? "stopped" : "finished"}. Removed ${data.removed} message(s).`);
        renderList();
        break;
      default:
        break;
    }
    renderCounts();
  }

  // ----------------------------------------------------------------- actions

  async function loadChats(loadAll) {
    setStatus(loadAll ? "loading all chats…" : "loading chats…", "busy");
    $("load").disabled = $("load-all").disabled = true;
    const res = await call("CHATS", { loadAll }, loadAll ? 15 * 60000 : 120000);
    $("load").disabled = $("load-all").disabled = false;
    if (res.error) {
      setStatus("error", "err");
      log(res.error, "error");
      return;
    }
    state.chats = res.result || [];
    const ids = new Set(state.chats.map((c) => c.id));
    state.selected = new Set([...state.selected].filter((id) => ids.has(id)));
    setStatus("ready", "ok");
    log(`${state.chats.length} chats listed.`);
    renderList();
  }

  async function start() {
    const opts = readOpts();
    const chosen = state.chats.filter((chat) => state.selected.has(chat.id) && !isProtected(chat));
    if (!chosen.length) return;

    if (!opts.dryRun) {
      const names = chosen.slice(0, 15).map((c) => `• ${c.name}`).join("\n") + (chosen.length > 15 ? `\n…and ${chosen.length - 15} more` : "");
      const when = opts.to ? `older than ${new Date(opts.to).toLocaleDateString()}` : "of any age";
      const ok = window.confirm(
        `Remove YOUR messages ${when} for everyone in ${chosen.length} chat(s)?\n\n${names}\n\n` +
          `Other people's messages are not touched. Protected chats are skipped. ` +
          `Each removed message leaves "You unsent a message". This cannot be undone.` +
          (opts.maxRemovals ? `\n\nThis run stops after ${opts.maxRemovals} removals.` : "")
      );
      if (!ok) return;
    }

    const protectedKeys = Object.entries(state.protected).flatMap(([id, entry]) => [id, ...(entry.keys || [])]);
    $("progress").textContent = "";
    state.rows.clear();
    state.running = true;
    renderList();
    const res = await call("RUN", { chatIds: chosen.map((c) => c.id), protectedKeys, opts });
    if (res.error) {
      state.running = false;
      setStatus("error", "err");
      log(res.error, "error");
      renderList();
    }
  }

  $("load").addEventListener("click", () => loadChats(false));
  $("load-all").addEventListener("click", () => loadChats(true));
  $("search").addEventListener("input", renderList);
  $("filter").addEventListener("change", renderList);
  $("sel-visible").addEventListener("click", () => {
    for (const chat of visibleChats()) if (!isProtected(chat)) state.selected.add(chat.id);
    renderList();
  });
  $("sel-none").addEventListener("click", () => {
    state.selected.clear();
    renderList();
  });
  $("age").addEventListener("change", () => {
    $("to-date").style.display = $("age").value === "custom" ? "" : "none";
    saveOpts();
  });
  for (const id of ["to-date", "from-date", "delay", "max"]) $(id).addEventListener("change", saveOpts);
  $("dry").addEventListener("change", renderCounts);
  $("start").addEventListener("click", start);
  $("pause").addEventListener("click", async () => {
    const res = await call(state.paused ? "RESUME" : "PAUSE");
    if (res.result) {
      state.paused = !!res.result.paused;
      setStatus(state.paused ? "paused" : "running…", state.paused ? "warn" : "busy");
      renderCounts();
    }
  });
  $("stop").addEventListener("click", async () => {
    await call("STOP");
    log("Stopping after the current message…", "warn");
  });
  $("diag").addEventListener("click", async () => {
    const res = await call("DIAG", null, 60000);
    $("diag-out").textContent = res.error ? res.error : JSON.stringify(res.result, null, 2);
  });
  $("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("diag-out").textContent);
      log("Report copied.");
    } catch {
      log("Clipboard blocked; select the text by hand.", "warn");
    }
  });

  // -------------------------------------------------------------------- boot

  (async function boot() {
    try {
      const stored = await chrome.storage.local.get([KEY_PROTECTED, KEY_OPTS]);
      state.protected = stored[KEY_PROTECTED] || {};
      const o = stored[KEY_OPTS];
      if (o) {
        if (o.age) $("age").value = o.age;
        if (o.toDate) $("to-date").value = o.toDate;
        if (o.fromDate) $("from-date").value = o.fromDate;
        if (o.delay) $("delay").value = o.delay;
        if (o.max != null && o.max !== "") $("max").value = o.max;
        $("to-date").style.display = $("age").value === "custom" ? "" : "none";
      }
    } catch {
      /* first run */
    }
    hide();
    renderList();

    for (let attempt = 0; attempt < 30; attempt += 1) {
      const res = await call("PING", null, 1500);
      if (res.result && res.result.alive && res.result.ready) {
        setStatus("connected", "ok");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    setStatus("not connected", "err");
    log("The page side did not answer. Reload this tab (F5).", "error");
  })();
})();
