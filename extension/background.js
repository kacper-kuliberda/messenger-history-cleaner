/*
 * Toolbar button: toggle the panel on a Messenger tab, or open Messenger.
 * If the tab was open before the extension was installed, inject both halves
 * (the engine into the page world, the panel into the extension world).
 * No network access, no stored data.
 */

const MESSENGER = /^https:\/\/www\.(messenger\.com\/|facebook\.com\/messages)/;

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;

  if (!MESSENGER.test(tab.url || "")) {
    await chrome.tabs.create({ url: "https://www.messenger.com/" }).catch(() => {});
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { target: "mc-panel", kind: "toggle" });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["page.js"] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["panel.js"] });
    } catch {
      /* the page refused injection; reloading the tab fixes it */
    }
  }
});
