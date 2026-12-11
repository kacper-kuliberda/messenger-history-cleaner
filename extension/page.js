/*
 * Messenger History Cleaner: page engine (runs in the page's own JS world).
 *
 * Messenger's web client keeps a local database and ships its own procedures
 * for loading history and for "unsend for everyone". This engine only calls
 * those procedures; it makes no network requests of its own and sends nothing
 * anywhere. The internal module names come from studying the open-source
 * "messenger-unsend" extension (MIT) and may change whenever Meta ships.
 *
 * How a chat is cleaned:
 *   frontier = newest timestamp to consider
 *   loop:
 *     read up to BATCH cached messages at or older than the frontier
 *     if there are new ones: unsend the ones you sent, move the frontier back
 *     else: ask the client to fetch an older page; if nothing arrives twice
 *           in a row, the start of the conversation has been reached
 *
 * The panel talks to this file through window.postMessage.
 */

(function () {
  "use strict";

  if (globalThis.__MC_ENGINE__) return;

  const CHANNEL = "__msgr_cleaner__";
  const BATCH = 300;
  const LOAD_WAIT_MS = 10000;
  const MAX_LOADS_PER_PART = 5000;
  const RATE_LIMIT_COOLDOWN_MS = 60000;
  const MAX_RATE_LIMIT_RETRIES = 4;
  const PAUSE_AFTER_FAILURES = 5;

  const MOD = {
    reql: "ReQL",
    i64: "I64",
    intEnum: "LSIntEnum",
    store: "LSDatabaseSingleton",
    factory: "LSFactory",
    user: "CurrentUserInitialData",
    threadTypes: "LSMessagingThreadTypeUtil",
    loadMoreThreads: "loadMoreLSThreads",
    rangeQuery: "LSIssueMessagesRangeQueryStoredProcedure",
    plainUnsend: "LSOptimisticUnsendMessageStoredProcedure",
    plainUnsendPreload: "MWV2OnlyGlobalRemoveMessageDialog.entrypoint",
    e2eeBridge: "MAWBridgeSendAndReceive",
    qpl: "qpl",
    mpsToResponse: "MpsMessageToLoadResponse",
    putMessages: "MAWPutMessagesToDB",
  };

  // ------------------------------------------------------------------ helpers

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function req(name) {
    const loader = globalThis.require;
    if (typeof loader !== "function") return null;
    try {
      const mod = loader(name);
      return mod == null ? null : mod;
    } catch {
      return null;
    }
  }

  let runtimeCache = null;

  async function runtime() {
    if (runtimeCache) return runtimeCache;
    if (typeof globalThis.require !== "function") throw new Error("Messenger has not finished loading (no module loader yet)");
    const ReQL = req(MOD.reql);
    const I64 = req(MOD.i64);
    const single = req(MOD.store);
    if (!ReQL) throw new Error("ReQL module not found");
    if (!I64) throw new Error("I64 module not found");
    if (!single || !single.LSDatabaseSingleton) throw new Error("LSDatabaseSingleton module not found");
    const store = await single.LSDatabaseSingleton;
    if (!store || !store.tables) throw new Error("Messenger database opened but exposes no tables");
    runtimeCache = { ReQL, I64, store, LSIntEnum: req(MOD.intEnum) };
    return runtimeCache;
  }

  function str(value) {
    if (value == null) return null;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "bigint") return String(value);
    const I64 = runtimeCache && runtimeCache.I64;
    if (I64 && typeof I64.to_string === "function") {
      try {
        return String(I64.to_string(value));
      } catch {
        /* fall through */
      }
    }
    const text = String(value);
    return text && text !== "[object Object]" ? text : null;
  }

  function num(value) {
    const n = Number(str(value));
    return Number.isFinite(n) ? n : 0;
  }

  /** Meta mixes seconds, milliseconds and microseconds; normalise to ms. */
  function ms(value) {
    const n = num(value);
    if (n <= 0) return 0;
    if (n < 1e11) return Math.round(n * 1000);
    if (n >= 1e14) return Math.round(n / 1000);
    return Math.round(n);
  }

  function i64(value) {
    const { I64 } = runtimeCache;
    return typeof I64.of_string === "function" ? I64.of_string(String(value)) : String(value);
  }

  function isZero(value) {
    const text = str(value);
    return text == null || text === "0" || text === "";
  }

  function myUserId() {
    const user = req(MOD.user);
    const fromModule = user && (user.ACCOUNT_ID || user.USER_ID);
    let fromCookie = null;
    try {
      const hit = document.cookie.split(";").map((p) => p.trim()).find((p) => p.startsWith("c_user="));
      fromCookie = hit ? decodeURIComponent(hit.slice(7)) : null;
    } catch {
      /* ignore */
    }
    const id = fromModule || fromCookie;
    return id && String(id) !== "0" ? String(id) : null;
  }

  function parseE2eeId(id) {
    if (typeof id !== "string" || id.startsWith("mid.") || !id.includes("@")) return null;
    const cut = id.lastIndexOf(".");
    if (cut <= 0 || cut === id.length - 1) return null;
    const chatJid = id.slice(0, cut);
    return chatJid.includes("@") ? { chatJid, externalId: id.slice(cut + 1) } : null;
  }

  async function all(query) {
    const { ReQL } = await runtime();
    return (await ReQL.toArrayAsync(query)) || [];
  }

  // ---------------------------------------------------------------- the inbox

  const THREAD_TYPE = {
    1: { oneToOne: true, e2ee: false },
    2: { group: true, e2ee: false },
    15: { oneToOne: true, e2ee: true },
    16: { group: true, e2ee: true },
  };

  function threadKind(rawType) {
    const util = req(MOD.threadTypes);
    const call = (name) => {
      try {
        return util && typeof util[name] === "function" ? !!util[name](rawType) : null;
      } catch {
        return null;
      }
    };
    const fallback = THREAD_TYPE[num(rawType)] || {};
    return {
      e2ee: call("isArmadilloSecure") ?? fallback.e2ee ?? false,
      oneToOne: call("isOneToOne") ?? fallback.oneToOne ?? false,
      group: call("isGroup") ?? fallback.group ?? false,
    };
  }

  async function threadRows() {
    const rt = await runtime();
    return all(rt.ReQL.fromTableAscending(rt.store.tables.threads));
  }

  async function loadMoreThreads(onProgress) {
    const rt = await runtime();
    const loader = req(MOD.loadMoreThreads);
    if (typeof loader !== "function") return { supported: false };

    let count = (await threadRows()).length;
    for (let round = 0; round < 200; round += 1) {
      try {
        await rt.store.runInTransaction((tx) => loader(tx, rt.I64.zero), "readwrite", undefined, undefined, "MCLoadThreads");
      } catch (error) {
        return { supported: true, error: String((error && error.message) || error) };
      }
      let grew = false;
      const started = Date.now();
      while (Date.now() - started < 6000) {
        await sleep(400);
        const now = (await threadRows()).length;
        if (now > count) {
          count = now;
          grew = true;
          break;
        }
      }
      if (onProgress) onProgress(count);
      if (!grew) break;
    }
    return { supported: true, count };
  }

  async function contactNames() {
    const rt = await runtime();
    const table = rt.store.tables.contacts;
    const names = new Map();
    if (!table) return names;
    try {
      for (const row of await all(rt.ReQL.fromTableAscending(table))) {
        const id = str(row.id);
        const name = row.name || row.firstName || row.secondaryName || "";
        if (id && name) names.set(id, String(name));
      }
    } catch {
      /* names are a nicety */
    }
    return names;
  }

  async function participants(threadKey) {
    const rt = await runtime();
    const table = rt.store.tables.participants;
    if (!table) return [];
    try {
      const rows = await all(rt.ReQL.fromTableAscending(table).getKeyRange(i64(threadKey)));
      return rows.map((row) => str(row.contactId)).filter((id) => id && id !== "0");
    } catch {
      return [];
    }
  }

  let chatCache = new Map();

  /**
   * One entry per conversation as the user sees it. An encrypted one-to-one
   * chat is paired with its older unencrypted "sibling" thread (keyed by the
   * other person's id), which usually holds the pre-2024 history.
   */
  async function listChats() {
    const me = myUserId();
    const names = await contactNames();
    const rows = await threadRows();

    const plain = new Map();
    const encrypted = [];
    for (const row of rows) {
      if (!isZero(row.parentThreadKey)) continue;
      const key = str(row.threadKey);
      if (!key) continue;
      const kind = threadKind(row.threadType);
      if (!kind.oneToOne && !kind.group) continue;
      const thread = {
        key,
        e2ee: kind.e2ee,
        group: kind.group,
        title: typeof row.threadName === "string" ? row.threadName.trim() : "",
        folder: typeof row.folderName === "string" ? row.folderName : "",
        lastTs: ms(row.lastActivityTimestampMs),
        locked: !isZero(row.cannotUnsendReason),
      };
      if (kind.e2ee) encrypted.push(thread);
      else plain.set(key, thread);
    }

    const chats = [];
    const used = new Set();

    async function describe(thread) {
      const others = (await participants(thread.key)).filter((id) => id !== me);
      const name =
        thread.title ||
        others.map((id) => names.get(id)).filter(Boolean).slice(0, 4).join(", ") ||
        (thread.group ? "Unnamed group" : `Chat ${thread.key}`);
      return { others, name };
    }

    for (const thread of encrypted) {
      const { others, name } = await describe(thread);
      const jid = !thread.group && others.length ? `${others[0]}@msgr` : null;
      const parts = [{ key: thread.key, e2ee: true, jid }];
      if (!thread.group && others.length && plain.has(others[0])) {
        parts.push({ key: others[0], e2ee: false, jid: null });
        used.add(others[0]);
      }
      chats.push({ id: thread.key, name, group: thread.group, encrypted: true, folder: thread.folder, lastTs: thread.lastTs, parts });
    }

    for (const thread of plain.values()) {
      if (used.has(thread.key)) continue;
      const { name } = await describe(thread);
      chats.push({
        id: thread.key,
        name,
        group: thread.group,
        encrypted: false,
        folder: thread.folder,
        lastTs: thread.lastTs,
        parts: [{ key: thread.key, e2ee: false, jid: null }],
      });
    }

    // Fix the jid of encrypted parts from real message ids when available.
    for (const chat of chats) {
      for (const part of chat.parts) {
        if (!part.e2ee) continue;
        const newest = await readBatch(part.key, Infinity, 5).catch(() => []);
        for (const row of newest) {
          const parsed = parseE2eeId(String(row.messageId || ""));
          if (parsed) {
            part.jid = parsed.chatJid;
            break;
          }
        }
      }
    }

    chats.sort((a, b) => b.lastTs - a.lastTs);
    chatCache = new Map(chats.map((chat) => [chat.id, chat]));
    return chats;
  }

  // ----------------------------------------------------------------- messages

  /** Up to `limit` cached messages of a thread at or older than `frontier`, newest first. */
  async function readBatch(threadKey, frontier, limit) {
    const rt = await runtime();
    const table = rt.store.tables.messages;
    if (!table) throw new Error("messages table not found");
    let query = rt.ReQL.fromTableDescending(table).getKeyRange(i64(threadKey));
    if (Number.isFinite(frontier)) query = query.filter((row) => ms(row.timestampMs) <= frontier);
    const rows = await all(query.take(limit));
    return rows.map((row) => {
      const out = {};
      for (const [k, v] of Object.entries(row)) out[k] = v != null && typeof v === "object" ? str(v) ?? v : v;
      out.ts = ms(row.timestampMs);
      return out;
    });
  }

  async function hasOlderThan(threadKey, ts) {
    return (await readBatch(threadKey, ts - 1, 1)).length > 0;
  }

  /** Ask the client for an older page of an unencrypted thread. */
  async function loadOlderPlain(threadKey, frontier) {
    const rt = await runtime();
    const procedure = req(MOD.rangeQuery);
    const factory = req(MOD.factory);
    if (typeof procedure !== "function" || typeof factory !== "function") {
      throw new Error("history loader (range query) not available in this Messenger build");
    }
    await rt.store.runInTransaction(
      (tx) =>
        procedure(factory(tx), {
          threadKey: i64(threadKey),
          referenceTimestampMs: i64(Math.max(1, Math.round(frontier))),
          direction: rt.LSIntEnum ? rt.LSIntEnum.ofNumber(0) : i64(0),
        }),
      "readwrite",
      undefined,
      undefined,
      "MCLoadHistory"
    );
    const started = Date.now();
    while (Date.now() - started < LOAD_WAIT_MS) {
      await sleep(400);
      if (await hasOlderThan(threadKey, frontier)) return true;
    }
    return false;
  }

  /** Pull one page of an encrypted thread from the client's encrypted store. */
  async function loadEncryptedPage(part, state) {
    const rt = await runtime();
    const bridge = req(MOD.e2eeBridge);
    const converter = req(MOD.mpsToResponse);
    const writer = req(MOD.putMessages);
    if (!bridge || typeof bridge.sendAndReceive !== "function" || !converter || !writer) {
      throw new Error("encrypted history loader not available in this Messenger build");
    }
    if (!part.jid) throw new Error("could not work out the encrypted chat id");
    if (state.e2eeEnd) return false;

    const response = await bridge.sendAndReceive("mps", "mpsLoadMessages", {
      config: { includeVisibilityMetadataMessages: true },
      debug: { purpose: "load-more" },
      direction: "desc",
      from: state.cursor || [Date.now() + 60000, "0"],
      numMessages: 100,
      threadId: part.jid,
    });
    if (!response || response.success === false) {
      throw new Error(String((response && response.error) || "encrypted page load failed"));
    }
    const messages = (response.value && response.value.messages) || [];
    const converted = converter.messageToLoadMsgsResponse(messages, null, { chatJid: part.jid });
    await writer.insertMessageResponseIntoDatabase(rt.store, converted, Date.now());

    const info = response.value && response.value.cursorInfo;
    if (info && Array.isArray(info.endCursor) && info.endCursor.length >= 2) {
      state.cursor = [Number(info.endCursor[0]), String(info.endCursor[1])];
    }
    if (!info || !info.hasNext || !info.endCursor) state.e2eeEnd = true;
    return messages.length > 0;
  }

  // ------------------------------------------------------------------- unsend

  let preloadDone = false;

  async function preloadPlainUnsend() {
    if (typeof req(MOD.plainUnsend) === "function") return true;
    if (preloadDone) return false;
    const entry = req(MOD.plainUnsendPreload);
    if (entry && entry.root && typeof entry.root.load === "function") {
      await Promise.race([Promise.resolve(entry.root.load()).catch(() => {}), sleep(8000)]);
    }
    preloadDone = true;
    return typeof req(MOD.plainUnsend) === "function";
  }

  async function unsendOne(row, threadKey) {
    const id = String(row.messageId);
    const e2ee = parseE2eeId(id);

    if (e2ee) {
      const bridge = req(MOD.e2eeBridge);
      const qpl = req(MOD.qpl);
      if (!bridge || !qpl || typeof qpl._ !== "function") throw new Error("encrypted unsend not available");
      const response = await bridge.sendAndReceive("backend", "sendRevokeMsg", {
        msgId: { author: "@me", chat: e2ee.chatJid, externalId: e2ee.externalId },
        messageExpiryTimestampMs: undefined,
        qplEventType: qpl._(25313175, "1551"),
        qplInstanceKey: Math.floor(Date.now() % 1e9),
      });
      if (response && response.success === false) {
        throw new Error(String((response.error && (response.error.message || response.error)) || "unsend rejected"));
      }
      return;
    }

    if (!(await preloadPlainUnsend())) throw new Error("unsend procedure not available");
    const rt = await runtime();
    const procedure = req(MOD.plainUnsend);
    const factory = req(MOD.factory);
    await rt.store.runInTransaction(
      (tx) => procedure(factory(tx), { messageId: id, pluginType: undefined, threadKey: i64(threadKey) }),
      "readwrite",
      undefined,
      undefined,
      "MCUnsend"
    );
  }

  const RATE_LIMITED = /rate.?limit|too many|checkpoint|try again later|429|throttl|spam/i;

  // ---------------------------------------------------------------------- job

  const job = { running: false, paused: false, stop: false, removedThisRun: 0 };

  function emit(payload) {
    try {
      window.postMessage({ channel: CHANNEL, dir: "from-page", kind: "event", ...payload }, window.location.origin);
    } catch {
      /* page is going away */
    }
  }

  async function waitWhilePaused() {
    while (job.paused && !job.stop) await sleep(300);
  }

  async function pause(reason) {
    job.paused = true;
    emit({ event: "paused", reason });
  }

  function classify(row, me) {
    if (row.isAdminMessage === true || row.isAdminMessage === 1) return "skip";
    if (row.isUnsent === true || row.isUnsent === 1) return "skip";
    if (!me || str(row.senderId) !== me) return "theirs";
    if (row.cannotUnsendReason != null && !isZero(row.cannotUnsendReason)) return "locked";
    return "mine";
  }

  async function removeWithRetry(row, part, stats, opts) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await unsendOne(row, part.key);
        stats.removed += 1;
        job.removedThisRun += 1;
        job.failStreak = 0;
        return;
      } catch (error) {
        const text = String((error && error.message) || error);
        if (RATE_LIMITED.test(text) && attempt < MAX_RATE_LIMIT_RETRIES) {
          emit({ event: "log", level: "warn", text: `Facebook asked to slow down; waiting ${RATE_LIMIT_COOLDOWN_MS / 1000}s.` });
          await sleep(RATE_LIMIT_COOLDOWN_MS * (attempt + 1));
          continue;
        }
        stats.failed += 1;
        job.failStreak = (job.failStreak || 0) + 1;
        emit({ event: "log", level: "error", text: `Could not unsend a message from ${new Date(row.ts).toLocaleString()}: ${text}` });
        if (job.failStreak >= PAUSE_AFTER_FAILURES) {
          await pause(`${job.failStreak} failures in a row; paused to protect your account. Resume or stop.`);
          job.failStreak = 0;
        }
        return;
      }
    }
  }

  /**
   * Walk one thread from `opts.to` back to `opts.from` (or the beginning),
   * unsending your messages along the way. Returns why it stopped.
   */
  async function cleanPart(chat, part, opts, stats, me) {
    let frontier = opts.to != null ? opts.to : Infinity;
    const seen = new Set();
    const loadState = { cursor: null, e2eeEnd: false };
    let emptyLoads = 0;
    let loads = 0;

    for (;;) {
      if (job.stop) return "stopped";
      await waitWhilePaused();
      if (job.stop) return "stopped";

      const rows = await readBatch(part.key, frontier, BATCH);
      const fresh = rows.filter((row) => row.messageId && !seen.has(row.messageId));

      if (fresh.length) {
        emptyLoads = 0;
        for (const row of fresh) {
          seen.add(row.messageId);
          if (opts.from != null && row.ts && row.ts < opts.from) return "reached your From date";

          stats.scanned += 1;
          if (row.ts && (!stats.oldestTs || row.ts < stats.oldestTs)) stats.oldestTs = row.ts;

          const verdict = classify(row, me);
          if (verdict === "locked") stats.locked += 1;
          if (verdict !== "mine") continue;

          stats.found += 1;
          if (!opts.dryRun) {
            if (opts.maxRemovals && job.removedThisRun >= opts.maxRemovals) return "hit the per-run limit";
            await waitWhilePaused();
            if (job.stop) return "stopped";
            await removeWithRetry(row, part, stats, opts);
            emit({ event: "progress", chatId: chat.id, stats: { ...stats } });
            await sleep(opts.delayMs + Math.floor(Math.random() * opts.delayMs * 0.5));
          }
        }
        const oldest = fresh.reduce((min, row) => (row.ts && row.ts < min ? row.ts : min), frontier);
        frontier = oldest;
        emit({ event: "progress", chatId: chat.id, stats: { ...stats } });
        continue;
      }

      if (loads >= MAX_LOADS_PER_PART) return "gave up after too many history loads";
      loads += 1;
      emit({ event: "progress", chatId: chat.id, stats: { ...stats }, phase: "loading older messages" });

      let got = false;
      try {
        got = part.e2ee ? await loadEncryptedPage(part, loadState) : await loadOlderPlain(part.key, frontier);
      } catch (error) {
        emit({ event: "log", level: "error", text: `${chat.name}: ${String((error && error.message) || error)}` });
        return "history could not be loaded (see log)";
      }
      if (!got) {
        emptyLoads += 1;
        if (part.e2ee && loadState.e2eeEnd) return "reached the start of the conversation";
        if (emptyLoads >= 2) return "reached the start of the conversation";
      }
    }
  }

  async function run({ chatIds, protectedKeys, opts }) {
    if (job.running) throw new Error("a run is already in progress");
    const guard = new Set((protectedKeys || []).map(String));
    const me = myUserId();
    if (!me) throw new Error("could not work out your own user id; reload Messenger");

    const options = {
      from: opts && opts.from != null ? Number(opts.from) : null,
      to: opts && opts.to != null ? Number(opts.to) : null,
      dryRun: !(opts && opts.dryRun === false),
      delayMs: Math.max(300, Number(opts && opts.delayMs) || 1500),
      maxRemovals: Math.max(0, Number(opts && opts.maxRemovals) || 0),
    };

    Object.assign(job, { running: true, paused: false, stop: false, removedThisRun: 0, failStreak: 0 });
    emit({ event: "run-start", dryRun: options.dryRun });

    try {
      for (const id of chatIds || []) {
        if (job.stop) break;
        const chat = chatCache.get(String(id));
        if (!chat) {
          emit({ event: "log", level: "warn", text: `Chat ${id} is no longer in the list; skipped.` });
          continue;
        }
        if (guard.has(chat.id) || chat.parts.some((part) => guard.has(part.key))) {
          emit({ event: "chat-done", chatId: chat.id, reason: "protected: not touched" });
          continue;
        }

        const stats = { scanned: 0, found: 0, removed: 0, failed: 0, locked: 0, oldestTs: 0 };
        emit({ event: "chat-start", chatId: chat.id, name: chat.name });
        const reasons = [];
        for (const part of chat.parts) {
          if (job.stop) break;
          const label = chat.parts.length > 1 ? (part.e2ee ? "encrypted" : "older history") : "";
          const reason = await cleanPart(chat, part, options, stats, me);
          reasons.push(label ? `${label}: ${reason}` : reason);
          if (reason === "hit the per-run limit") break;
        }
        emit({ event: "chat-done", chatId: chat.id, stats: { ...stats }, reason: reasons.join("; ") });
        if (options.maxRemovals && job.removedThisRun >= options.maxRemovals) {
          emit({ event: "log", level: "info", text: `Per-run limit of ${options.maxRemovals} reached.` });
          break;
        }
      }
    } finally {
      job.running = false;
      job.paused = false;
      emit({ event: "run-done", stopped: job.stop, removed: job.removedThisRun });
    }
    return { removed: job.removedThisRun };
  }

  // -------------------------------------------------------------- diagnostics

  async function diagnose() {
    const out = { href: location.href, loader: typeof globalThis.require === "function", userId: !!myUserId(), modules: {} };
    for (const name of Object.values(MOD)) out.modules[name] = !!req(name);
    try {
      const rt = await runtime();
      out.tables = Object.keys(rt.store.tables || {});
      out.threadRows = (await threadRows()).length;
      const chats = chatCache.size ? [...chatCache.values()] : [];
      const sample = chats.find((chat) => chat.parts.length) || null;
      if (sample) {
        const rows = await readBatch(sample.parts[0].key, Infinity, 1);
        // Field names and value types only: no message content leaves this tab.
        out.messageFields = rows[0] ? Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, v == null ? "null" : typeof v])) : null;
      }
    } catch (error) {
      out.error = String((error && error.message) || error);
    }
    return out;
  }

  // ------------------------------------------------------------------- router

  const handlers = {
    PING: async () => ({ alive: true, ready: typeof globalThis.require === "function", running: job.running }),
    CHATS: async (payload) => {
      if (payload && payload.loadAll) {
        await loadMoreThreads((count) => emit({ event: "log", level: "info", text: `Loaded ${count} conversations so far…` }));
      }
      return listChats();
    },
    RUN: (payload) => {
      // Reply at once; progress streams back as events.
      run(payload || {}).catch((error) => {
        emit({ event: "log", level: "error", text: String((error && error.message) || error) });
        emit({ event: "run-done", stopped: true, removed: job.removedThisRun });
      });
      return { started: true };
    },
    PAUSE: async () => {
      job.paused = true;
      return { paused: true };
    },
    RESUME: async () => {
      job.paused = false;
      return { paused: false };
    },
    STOP: async () => {
      job.stop = true;
      job.paused = false;
      return { stopping: true };
    },
    DIAG: () => diagnose(),
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.dir !== "to-page") return;
    const reply = (payload) =>
      window.postMessage({ channel: CHANNEL, dir: "from-page", kind: "reply", id: data.id, ...payload }, window.location.origin);
    const handler = handlers[data.kind];
    if (!handler) return reply({ error: `unknown command ${data.kind}` });
    Promise.resolve()
      .then(() => handler(data.payload))
      .then((result) => reply({ result }))
      .catch((error) => reply({ error: String((error && error.message) || error) }));
  });

  globalThis.__MC_ENGINE__ = { listChats, run, cleanPart, readBatch, classify, diagnose, job, _reset: () => { runtimeCache = null; preloadDone = false; } };
})();
