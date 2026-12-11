// Runs page.js against a fake Messenger client to check the history walk:
// it must page all the way back, unsend only your own messages, respect the
// date window, and never touch a protected chat.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SOURCE = fs.readFileSync(new URL("../extension/page.js", import.meta.url), "utf8");
const ME = "1";
const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 1);

function makeWorld({ messagesPerThread = 1000, cachedNewest = 30 } = {}) {
  let clock = NOW;
  const I64 = {
    of_string: (s) => ({ v: String(s), toString() { return this.v; } }),
    to_string: (x) => x.v,
    zero: { v: "0", toString() { return "0"; } },
  };
  const key = (x) => (x && typeof x === "object" ? x.v : String(x));

  // "Server" history per thread, newest first; the client cache starts with a few.
  const server = new Map();
  const cache = [];
  for (const thread of ["100", "300"]) {
    const rows = [];
    for (let i = 0; i < messagesPerThread; i += 1) {
      rows.push({
        threadKey: thread,
        messageId: `mid.${thread}.${i}`,
        timestampMs: NOW - i * 3.6 * DAY, // ~10 years for 1000 messages
        senderId: i % 2 === 0 ? ME : thread === "100" ? "200" : "400",
        isUnsent: false,
        cannotUnsendReason: "0",
      });
    }
    server.set(thread, rows);
    cache.push(...rows.slice(0, cachedNewest));
  }

  const tables = {
    threads: { name: "threads" },
    messages: { name: "messages" },
    participants: { name: "participants" },
    contacts: { name: "contacts" },
  };
  const data = {
    threads: [
      { threadKey: "100", threadType: 1, parentThreadKey: "0", threadName: "", folderName: "inbox", lastActivityTimestampMs: NOW },
      { threadKey: "300", threadType: 1, parentThreadKey: "0", threadName: "", folderName: "inbox", lastActivityTimestampMs: NOW - DAY },
    ],
    messages: cache,
    participants: [
      { threadKey: "100", contactId: ME }, { threadKey: "100", contactId: "200" },
      { threadKey: "300", contactId: ME }, { threadKey: "300", contactId: "400" },
    ],
    contacts: [{ id: "200", name: "Old Acquaintance" }, { id: "400", name: "Mum" }],
  };

  class Query {
    constructor(table, desc) { Object.assign(this, { table, desc, k: null, filters: [], limit: Infinity }); }
    getKeyRange(k) { const q = this.clone(); q.k = key(k); return q; }
    filter(fn) { const q = this.clone(); q.filters.push(fn); return q; }
    take(n) { const q = this.clone(); q.limit = n; return q; }
    clone() { const q = new Query(this.table, this.desc); Object.assign(q, this, { filters: [...this.filters] }); return q; }
  }
  const ReQL = {
    fromTableAscending: (t) => new Query(t, false),
    fromTableDescending: (t) => new Query(t, true),
    toArrayAsync: async (q) => {
      let rows = data[q.table.name].filter((r) => q.k == null || String(r.threadKey) === q.k);
      if (q.table.name === "messages") rows = rows.slice().sort((a, b) => (q.desc ? b.timestampMs - a.timestampMs : a.timestampMs - b.timestampMs));
      for (const f of q.filters) rows = rows.filter(f);
      return rows.slice(0, q.limit).map((r) => ({ ...r }));
    },
  };

  const unsent = [];
  const modules = {
    ReQL,
    I64,
    LSDatabaseSingleton: { LSDatabaseSingleton: Promise.resolve({ tables, runInTransaction: async (fn) => fn({}) }) },
    LSFactory: (tx) => tx,
    LSIntEnum: { ofNumber: (n) => n },
    CurrentUserInitialData: { ACCOUNT_ID: ME },
    // Loads the next 50 older messages from the "server" into the cache.
    LSIssueMessagesRangeQueryStoredProcedure: (_f, { threadKey, referenceTimestampMs }) => {
      const ref = Number(key(referenceTimestampMs));
      const older = server.get(key(threadKey)).filter((r) => r.timestampMs < ref);
      for (const row of older.slice(0, 50)) if (!data.messages.includes(row)) data.messages.push(row);
    },
    LSOptimisticUnsendMessageStoredProcedure: (_f, { messageId }) => {
      const row = data.messages.find((r) => r.messageId === messageId);
      row.isUnsent = true;
      unsent.push(row);
    },
  };

  const context = {
    require: (name) => {
      if (!(name in modules)) throw new Error(`no module ${name}`);
      return modules[name];
    },
    document: { cookie: "" },
    location: { href: "https://www.messenger.com/t/100", origin: "https://www.messenger.com" },
    console,
    Math,
    Promise,
  };
  context.window = { postMessage() {}, addEventListener() {}, location: context.location };
  // Fake clock: every sleep advances time instantly.
  context.setTimeout = (fn, ms = 0) => { clock += ms; queueMicrotask(fn); return 0; };
  context.clearTimeout = () => {};
  context.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { engine: context.__MC_ENGINE__, unsent, data };
}

test("walks the whole history, unsends only my messages, skips protected chats", async () => {
  const { engine, unsent, data } = makeWorld();
  const chats = await engine.listChats();
  assert.deepEqual([...chats.map((c) => c.name)].sort(), ["Mum", "Old Acquaintance"]);

  await engine.run({ chatIds: ["100", "300"], protectedKeys: ["300"], opts: { dryRun: false, delayMs: 300 } });

  assert.equal(unsent.length, 500, "all 500 of my messages in chat 100");
  assert.ok(unsent.every((r) => r.senderId === ME && r.threadKey === "100"));
  assert.ok(data.messages.filter((r) => r.threadKey === "300").every((r) => !r.isUnsent), "protected chat untouched");
  assert.ok(data.messages.filter((r) => r.senderId !== ME).every((r) => !r.isUnsent), "other people untouched");
});

test("dry run removes nothing", async () => {
  const { engine, unsent } = makeWorld();
  await engine.listChats();
  await engine.run({ chatIds: ["100"], protectedKeys: [], opts: { dryRun: true, delayMs: 300 } });
  assert.equal(unsent.length, 0);
});

test("respects the 'older than' and 'stop at' window", async () => {
  const { engine, unsent } = makeWorld();
  await engine.listChats();
  const to = NOW - 365 * DAY;
  const from = NOW - 5 * 365 * DAY;
  await engine.run({ chatIds: ["100"], protectedKeys: [], opts: { dryRun: false, delayMs: 300, to, from } });
  assert.ok(unsent.length > 200 && unsent.length < 300, `got ${unsent.length}`);
  assert.ok(unsent.every((r) => r.timestampMs <= to && r.timestampMs >= from));
});

test("per-run limit stops early", async () => {
  const { engine, unsent } = makeWorld();
  await engine.listChats();
  await engine.run({ chatIds: ["100"], protectedKeys: [], opts: { dryRun: false, delayMs: 300, maxRemovals: 25 } });
  assert.equal(unsent.length, 25);
});
