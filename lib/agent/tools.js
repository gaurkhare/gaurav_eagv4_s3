// The agent's action space: five small tools, each with one job.
// `run(args, browser)` gets every chrome.* call through `browser`
// (see browser.js), so all of this can be unit-tested in Node.

import { isSavable, makeSession, matches } from "../sessions.js";
import { evaluate } from "./calc.js";

const MAX_LISTED = 60;      // tabs returned by one call
const EXCERPT_CHARS = 1500; // page text returned when look_for is not given
const MAX_PASSAGES = 5;

const shortUrl = url => String(url).replace(/#.*$/, "").slice(0, 140);
const countWords = text => (text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu) || []).length;

/** Text around each place `needle` appears, so the model gets lines and not whole pages. */
export function passages(text, needle, radius = 120) {
  const hay = text.toLowerCase(), n = needle.toLowerCase();
  const out = [];
  let from = 0, at;
  while (out.length < MAX_PASSAGES && (at = hay.indexOf(n, from)) >= 0) {
    const end = Math.min(text.length, at + n.length + radius);
    out.push(text.slice(Math.max(0, at - radius), end).replace(/\s+/g, " ").trim());
    from = end;
  }
  return out;
}

async function openTabs(browser, scope = "this_window") {
  return (await browser.tabs(scope))
    .map(t => (t.url ? t : { ...t, url: t.pendingUrl || "" }))
    .filter(t => isSavable(t.url));
}

export const TOOLS = [
  {
    name: "list_open_tabs",
    kind: "read",
    description: "List the user's open browser tabs. Returns each tab's tab_id, title, url and minutes since it was last viewed. Call this first when you need a tab_id.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["this_window", "all_windows"], description: 'Where to look. Example: "this_window" (the default).' },
        query: { type: "string", description: 'Only tabs whose title or url contains this text. Example: "github". Leave out to list all.' },
      },
      required: [],
    },
    async run({ scope, query }, browser) {
      const all = await openTabs(browser, scope);
      const q = (query || "").toLowerCase();
      const hits = all.filter(t => !q || `${t.title} ${t.url}`.toLowerCase().includes(q));
      if (q && !hits.length) throw new Error(`No open tab matches "${query}" among ${all.length} tabs. Try a shorter query, or leave query out to list all of them.`);
      return {
        total: hits.length,
        tabs: hits.slice(0, MAX_LISTED).map(t => ({
          tab_id: t.id, title: t.title, url: shortUrl(t.url),
          minutes_since_viewed: t.lastAccessed ? Math.max(0, Math.round((browser.now() - t.lastAccessed) / 60000)) : null,
        })),
        ...(hits.length > MAX_LISTED ? { note: `Only the first ${MAX_LISTED} are shown. Use query to narrow the list.` } : {}),
      };
    },
  },
  {
    name: "read_tab",
    kind: "read",
    description: "Read the live text of one open tab. Returns its exact word_count and either the passages around look_for or the start of the page. Use it for any fact that is on a page, such as a price, a date or the length.",
    parameters: {
      type: "object",
      properties: {
        tab_id: { type: "integer", description: "A tab_id returned by list_open_tabs. Example: 412." },
        look_for: { type: "string", description: 'Exact text to find on the page. Example: "Price" or "£". Leave out to get the start of the page.' },
      },
      required: ["tab_id"],
    },
    async run({ tab_id, look_for }, browser) {
      const tab = (await openTabs(browser, "all_windows")).find(t => t.id === tab_id);
      if (!tab) throw new Error(`There is no open web page with tab_id ${tab_id}. Call list_open_tabs to get the current ids.`);
      let page;
      try { page = await browser.readPage(tab_id); }
      catch (e) { throw new Error(`Chrome could not read tab ${tab_id} ("${tab.title}"): ${e.message}. PDFs, the Chrome Web Store and error pages can't be read; continue with the other tabs and tell the user.`); }
      const out = { tab_id, title: tab.title, word_count: countWords(page.main) };
      if (look_for?.trim()) {
        out.passages = passages(page.all, look_for.trim());
        if (out.passages.length) return out;
        out.note = `"${look_for}" is not on this page. Try a shorter word or a currency symbol. The start of the page is below.`;
      }
      out.text = page.main.replace(/\s+/g, " ").trim().slice(0, EXCERPT_CHARS);
      return out;
    },
  },
  {
    name: "search_saved_sessions",
    kind: "read",
    description: "Search the tab sessions the user saved earlier with this extension. Returns each matching session's name, date and its matching tabs.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Text to find in session names, tab titles and urls. Example: "goa". Use "" to list everything saved.' },
      },
      required: ["query"],
    },
    async run({ query }, browser) {
      const all = await browser.sessions();
      if (!all.length) return { total_sessions: 0, sessions: [], note: "The user has no saved sessions yet." };
      const q = query.trim().toLowerCase();
      const hits = all.filter(s => matches(s, q));
      if (!hits.length) throw new Error(`Nothing saved matches "${query}". There are ${all.length} saved sessions; try one shorter word, or "" to list them all.`);
      let left = MAX_LISTED;
      const sessions = hits.map(s => {
        const byTab = q ? s.tabs.filter(t => `${t.title} ${t.url}`.toLowerCase().includes(q)) : s.tabs;
        const tabs = (byTab.length ? byTab : s.tabs).slice(0, left); // a match on the name returns the whole session
        left -= tabs.length;
        return { name: s.name, saved_on: new Date(s.createdAt).toISOString().slice(0, 10), total_tabs: s.tabs.length, tabs: tabs.map(t => ({ title: t.title, url: shortUrl(t.url) })) };
      }).filter(s => s.tabs.length);
      return { total_sessions: hits.length, sessions, ...(left <= 0 ? { note: `Only the first ${MAX_LISTED} tabs are shown. Use a narrower query.` } : {}) };
    },
  },
  {
    name: "calculate",
    kind: "read",
    description: "Work out an arithmetic expression exactly. Use it for every sum, average, percentage or rounding instead of doing the maths yourself.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: 'Plain numbers with + - * / ^ ( ) and sum, avg, min, max, round, ceil, floor, sqrt, exp, ln, log10, abs. Example: "round(sum(12.5, 30) * 1.18, 2)".' },
      },
      required: ["expression"],
    },
    async run({ expression }) {
      return { expression, result: evaluate(expression) };
    },
  },
  {
    name: "save_tabs_as_session",
    kind: "act",
    description: "Save open tabs as a named session the user can reopen later. It closes nothing, and the user can delete the session. Use it only when the user asked to save something.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: 'Short name, 3 to 60 characters. Example: "Book shortlist".' },
        tab_ids: { type: "array", items: { type: "integer" }, description: "The tab_ids to save, from list_open_tabs. Example: [412, 415]." },
      },
      required: ["name", "tab_ids"],
    },
    async run({ name, tab_ids }, browser) {
      const title = name.trim();
      if (title.length < 3 || title.length > 60) throw new Error(`"name" must be 3 to 60 characters (got ${title.length}). Example: "Book shortlist".`);
      if (!tab_ids.length) throw new Error('"tab_ids" is empty. Pass at least one tab_id from list_open_tabs.');
      const all = await openTabs(browser, "all_windows");
      const missing = tab_ids.filter(id => !all.some(t => t.id === id));
      if (missing.length) throw new Error(`Nothing was saved: no open web page has tab_id ${missing.join(", ")}. Call list_open_tabs to get the current ids.`);
      const session = makeSession({ tabs: all.filter(t => tab_ids.includes(t.id)), groups: await browser.groups(), name: title, now: browser.now() });
      await browser.addSession(session);
      return { saved: true, name: session.name, tabs_saved: session.tabs.length };
    },
  },
];

const typeOk = (v, spec) => ({
  string: () => typeof v === "string",
  integer: () => Number.isInteger(v),
  array: () => Array.isArray(v) && v.every(x => typeOk(x, spec.items)),
}[spec.type]());

/** Check arguments against a tool's schema. Every message says what to send instead. */
export function checkArgs(tool, args) {
  const { properties, required } = tool.parameters;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return ['"tool_arguments" must be a JSON object.'];
  const errs = [];
  for (const k of required) if (args[k] === undefined) errs.push(`Missing "${k}": ${properties[k].description}`);
  for (const [k, v] of Object.entries(args)) {
    const spec = Object.hasOwn(properties, k) ? properties[k] : null;
    if (!spec) errs.push(`Unknown argument "${k}". ${tool.name} accepts: ${Object.keys(properties).join(", ")}.`);
    else if (!typeOk(v, spec)) errs.push(`"${k}" must be ${spec.type === "array" ? `a list of ${spec.items.type}s` : `of type ${spec.type}`} (got ${JSON.stringify(v)}). ${spec.description}`);
    else if (spec.enum && !spec.enum.includes(v)) errs.push(`"${k}" must be one of ${spec.enum.join(", ")} (got "${v}").`);
  }
  return errs;
}

/** Run one tool call. Never throws: a failure becomes a message the model can act on. */
export async function runTool(name, args, browser) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return { ok: false, error: `There is no tool called "${name}". Available tools: ${TOOLS.map(t => t.name).join(", ")}.` };
  const errs = checkArgs(tool, args);
  if (errs.length) return { ok: false, error: `Bad arguments for ${name}. ${errs.join(" ")}` };
  try { return { ok: true, data: await tool.run(args, browser) }; }
  catch (e) { return { ok: false, error: e.message }; }
}
