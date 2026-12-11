/*
 * Messenger internals probe. Paste into the DevTools console on
 * https://www.messenger.com (top frame, after the page has loaded).
 *
 * It only READS: which modules page.js needs are present, what other modules
 * look like candidates when one goes missing, the local database's tables, and
 * the field names (never the content) of one message row.
 *
 * Edit KEYWORDS to hunt for something specific, e.g. ["Unsend", "Revoke"].
 */
(async () => {
  const KEYWORDS = ["Unsend", "Revoke", "RemoveMessage", "RangeQuery", "LoadMessages", "loadMore", "LSDatabase", "ReQL", "MAWBridge", "PutMessages"];

  const NEEDED = [
    "ReQL", "I64", "LSIntEnum", "LSDatabaseSingleton", "LSFactory", "CurrentUserInitialData",
    "LSMessagingThreadTypeUtil", "loadMoreLSThreads", "LSIssueMessagesRangeQueryStoredProcedure",
    "LSOptimisticUnsendMessageStoredProcedure", "MWV2OnlyGlobalRemoveMessageDialog.entrypoint",
    "MAWBridgeSendAndReceive", "qpl", "MpsMessageToLoadResponse", "MAWPutMessagesToDB",
  ];

  const req = window.require;
  if (typeof req !== "function") {
    console.warn("window.require is missing: the module loader changed or the page is not loaded yet.");
    return;
  }
  const tryReq = (name) => {
    try {
      return req(name);
    } catch {
      return undefined;
    }
  };

  console.group("Modules page.js needs");
  console.table(NEEDED.map((name) => {
    const mod = tryReq(name);
    return { name, present: mod != null, type: typeof mod, keys: mod && typeof mod === "object" ? Object.keys(mod).slice(0, 8).join(", ") : "" };
  }));
  console.groupEnd();

  // Module registry: Meta's loader has exposed it as require("__debug").modulesMap.
  // If that is gone too, look for another registry on window (e.g. __d, requireLazy).
  let registry = [];
  try {
    registry = Object.keys(req("__debug").modulesMap || {});
  } catch {
    /* not available */
  }
  console.group(`Registry search (${registry.length} modules known)`);
  if (!registry.length) {
    console.warn('require("__debug").modulesMap is unavailable; search the Sources panel for the keywords instead.');
  } else {
    for (const keyword of KEYWORDS) {
      const hits = registry.filter((name) => name.toLowerCase().includes(keyword.toLowerCase())).slice(0, 40);
      console.log(keyword, hits);
    }
  }
  console.groupEnd();

  try {
    const store = await tryReq("LSDatabaseSingleton").LSDatabaseSingleton;
    const ReQL = tryReq("ReQL");
    console.log("Database tables:", Object.keys(store.tables));
    const rows = await ReQL.toArrayAsync(ReQL.fromTableDescending(store.tables.messages).take(1));
    const row = rows && rows[0];
    console.log("Message row fields (names and types only):", row ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v == null ? "null" : typeof v])) : "no rows");
    const threads = await ReQL.toArrayAsync(ReQL.fromTableDescending(store.tables.threads).take(1));
    const thread = threads && threads[0];
    console.log("Thread row fields:", thread ? Object.fromEntries(Object.entries(thread).map(([k, v]) => [k, v == null ? "null" : typeof v])) : "no rows");
  } catch (error) {
    console.warn("Database probe failed:", error);
  }
})();
