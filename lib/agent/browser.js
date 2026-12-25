// The only chrome.* calls the agent's tools can make.
import { loadSessions, addSession } from "../store.js";

export const browser = {
  now: () => Date.now(),
  tabs: scope => chrome.tabs.query(scope === "all_windows" ? { windowType: "normal" } : { currentWindow: true }),
  groups: () => chrome.tabGroups.query({}),
  sessions: loadSessions,
  addSession,
  async readPage(tabId) {
    if ((await chrome.tabs.get(tabId)).discarded) await wake(tabId); // Memory Saver unloads idle tabs
    const [{ result }] = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: pageText }), 10000);
    return result;
  },
};

/** Runs inside the page. `main` is the article when there is exactly one, `all` is the whole page. */
function pageText() {
  const articles = document.querySelectorAll("article");
  const main = articles.length === 1 ? articles[0] : document.querySelector("main, [role=main]") || document.body;
  return { main: main?.innerText || "", all: document.body?.innerText || "" };
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error(`no response after ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t));
}

async function wake(tabId) {
  let done;
  const loaded = new Promise(r => { done = (id, info) => { if (id === tabId && info.status === "complete") r(); }; });
  chrome.tabs.onUpdated.addListener(done);
  try { await chrome.tabs.reload(tabId); await withTimeout(loaded, 20000); }
  finally { chrome.tabs.onUpdated.removeListener(done); }
}
