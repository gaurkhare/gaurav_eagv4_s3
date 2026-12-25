// Node CLI that runs Tab Agent on the three real demo scenarios from
// docs/DEMO_SCRIPT_A3.md against live web pages and the real Gemini API,
// then writes the unedited conversation trace to logs/LLM_LOGS.md.
//
// Usage:
//   GEMINI_API_KEY=... npm run logs
// Optional env vars:
//   AGENT_MODEL=gemini-3.5-flash-lite   model for Tab Agent
//   AI_BASE=...                         custom Gemini API base URL
//   GAP_MS=1000                         pause between scenarios (ms)
//   OUT_FILE=logs/LLM_LOGS.md           output Markdown path

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAgent } from "../lib/agent/loop.js";
import { markdownLog, toolsUsed } from "../lib/agent/log.js";
import { AI_DEFAULTS } from "../lib/ai/settings.js";
import { DEFAULT_BASE } from "../lib/ai/gemini.js";
import { fmtUsd } from "../lib/ai/pricing.js";

export const DEMO_QUESTIONS = [
  "How many minutes will it take me to read every tab in this window at 200 words per minute? Tell me which one is the longest.",
  "Find the price on each product tab in this window. What do they cost together after a 10% discount? Save those tabs as a session called \"Shopping shortlist\".",
  "Which tabs in this window are not in any of my saved sessions yet? Save only those as \"Not saved before\", and tell me what percentage of my tabs that was.",
];

export const WINDOW_A_URLS = [
  "https://en.wikipedia.org/wiki/Tab_(interface)",
  "https://en.wikipedia.org/wiki/Browser_extension",
  "https://en.wikipedia.org/wiki/Bookmark_(digital)",
];

export const WINDOW_B_URLS = [
  "https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html",
  "https://books.toscrape.com/catalogue/tipping-the-velvet_999/index.html",
  "https://books.toscrape.com/catalogue/soumission_998/index.html",
];

export const EXTRA_WINDOW_B_URL =
  "https://books.toscrape.com/catalogue/sharp-objects_997/index.html";

const ENTITIES = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  pound: "£", euro: "€", yen: "¥", copy: "©", reg: "®",
  ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
};

function decodeEntities(str) {
  return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (full, code) => {
    const low = code.toLowerCase();
    if (Object.hasOwn(ENTITIES, low)) return ENTITIES[low];
    if (low.startsWith("#x")) return String.fromCodePoint(parseInt(low.slice(2), 16));
    if (low.startsWith("#")) return String.fromCodePoint(Number(low.slice(1)));
    return full;
  });
}

function htmlToText(fragment) {
  return decodeEntities(
    fragment
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(?:p|div|li|tr|h[1-6]|section|article|main|header|footer|nav|aside|blockquote|pre|ul|ol|table|dl|dt|dd)\b[^>]*>/gi, "\n")
      .replace(/<\/?(?:td|th)\b[^>]*>/gi, " ")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Mirrors browser.js pageText():
 * - `main` is the single <article> when there is exactly one, else <main> / [role=main], else <body>.
 * - `all` is the whole <body>.
 */
export function extractPageFromHtml(html, fallbackTitle = "") {
  const cleaned = String(html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(?:script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|template)>/gi, "");

  const titleMatch = cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? htmlToText(titleMatch[1]).replace(/\s+/g, " ") : fallbackTitle;

  const bodyMatch = cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : cleaned;

  const articles = [...bodyHtml.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)];
  let mainHtml = bodyHtml;
  if (articles.length === 1) {
    mainHtml = articles[0][1];
  } else {
    const mainMatch =
      bodyHtml.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ||
      bodyHtml.match(/<[a-z0-9]+\b[^>]*\brole=["']?main["']?[^>]*>([\s\S]*?)<\/[a-z0-9]+>/i);
    if (mainMatch) mainHtml = mainMatch[1];
  }

  return { title: title || fallbackTitle, main: htmlToText(mainHtml), all: htmlToText(bodyHtml) };
}

async function fetchLivePage(url, fetchPage = globalThis.fetch) {
  const res = await fetchPage(url, {
    headers: {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) TabSessionSaver/3.0.1",
      "accept": "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const html = new TextDecoder("utf-8").decode(await res.arrayBuffer());
  return { url, ...extractPageFromHtml(html, url) };
}

/** Build an in-memory browser adapter over live-fetched tabs and shared saved sessions. */
export function makeDemoBrowser({ windowATabs, windowBTabs, activeWindow, savedSessions, now = () => Date.now() }) {
  const allTabs = () => [...windowATabs, ...windowBTabs];
  return {
    now,
    tabs: async scope => (scope === "all_windows" ? allTabs() : activeWindow() === "A" ? windowATabs : windowBTabs),
    groups: async () => [],
    sessions: async () => savedSessions,
    addSession: async session => { savedSessions.unshift(session); },
    readPage: async tabId => {
      const t = allTabs().find(x => x.id === tabId);
      if (!t) throw new Error(`No tab with id ${tabId}`);
      return { main: t.main, all: t.all };
    },
  };
}

/** Run the three demo questions in order and return { runs, markdown, savedSessions }. */
export async function generateDemoLogs({
  apiKey,
  model = AI_DEFAULTS.agentModel,
  base = DEFAULT_BASE,
  gapMs = 1000,
  minQueries = 4,
  fetchPage = globalThis.fetch,
  fetchImpl,
  onStep = () => {},
} = {}) {
  const urls = [...WINDOW_A_URLS, ...WINDOW_B_URLS, EXTRA_WINDOW_B_URL];
  const pages = new Map(await Promise.all(urls.map(async u => [u, await fetchLivePage(u, fetchPage)])));
  const nowMs = Date.now();
  const toTab = (id, url, minsAgo) => {
    const p = pages.get(url);
    return { id, url, title: p.title, main: p.main, all: p.all, groupId: -1, lastAccessed: nowMs - minsAgo * 60000 };
  };

  const windowATabs = WINDOW_A_URLS.map((u, i) => toTab(101 + i, u, (3 - i) * 4));
  const windowBBase = WINDOW_B_URLS.map((u, i) => toTab(201 + i, u, (3 - i) * 3));
  const extraTab = toTab(204, EXTRA_WINDOW_B_URL, 1);

  let currentWin = "A";
  let windowBTabs = [...windowBBase];
  let savedSessions = [];

  const scenarios = [
    { label: "Window A · Reading time (3 Wikipedia tabs)", win: "A", tabsB: windowBBase, question: DEMO_QUESTIONS[0] },
    { label: "Window B · Shopping shortlist (3 product tabs)", win: "B", tabsB: windowBBase, question: DEMO_QUESTIONS[1] },
    { label: "Window B · Not saved yet (4 tabs, 1 new)", win: "B", tabsB: [...windowBBase, extraTab], question: DEMO_QUESTIONS[2] },
  ];

  const runs = [];
  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    currentWin = sc.win;
    windowBTabs = sc.tabsB;
    const snapshot = structuredClone(savedSessions);

    let run;
    for (let attempt = 1; attempt <= 2; attempt++) {
      savedSessions = structuredClone(snapshot);
      const browser = makeDemoBrowser({
        windowATabs,
        windowBTabs,
        activeWindow: () => currentWin,
        savedSessions,
      });
      onStep({ type: "scenario_start", index: i + 1, attempt, label: sc.label, question: sc.question });
      run = await runAgent({
        question: sc.question,
        browser,
        apiKey,
        model,
        base,
        ...(fetchImpl ? { fetchImpl } : {}),
        onEvent: ev => onStep({ type: "agent_event", index: i + 1, attempt, event: ev }),
      });
      if (!run.error && run.queries >= minQueries) break;
      onStep({ type: "scenario_retry", index: i + 1, attempt, queries: run.queries, error: run.error });
    }
    runs.push(run);
    if (gapMs > 0 && i < scenarios.length - 1) await new Promise(r => setTimeout(r, gapMs));
  }

  return { runs, markdown: markdownLog(runs), savedSessions };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    console.error("Missing GEMINI_API_KEY. Run: GEMINI_API_KEY=... npm run logs");
    process.exit(1);
  }
  const model = (process.env.AGENT_MODEL || AI_DEFAULTS.agentModel).trim();
  const base = (process.env.AI_BASE || DEFAULT_BASE).trim();
  const gapMs = Number(process.env.GAP_MS ?? 1000);
  const outPath = resolve(ROOT, process.env.OUT_FILE || "logs/LLM_LOGS.md");

  console.log(`Recording Tab Agent logs with model "${model}"…\n`);
  const { runs, markdown } = await generateDemoLogs({
    apiKey,
    model,
    base,
    gapMs,
    onStep: s => {
      if (s.type === "scenario_start") {
        console.log(`── Run ${s.index}${s.attempt > 1 ? ` (retry)` : ""}: ${s.label}`);
      } else if (s.type === "agent_event") {
        const e = s.event;
        if (e.type === "tool_call") console.log(`   [${e.n}] ${e.name}(${JSON.stringify(e.args)})`);
        if (e.type === "tool_result" && !e.ok) console.log(`       ↳ error: ${e.error}`);
        if (e.type === "invalid") console.log(`   [${e.n}] invalid reply (${e.error}) — asking again`);
        if (e.type === "wait") console.log(`   ⏳ rate limit — waiting ${Math.ceil(e.ms / 1000)} s`);
        if (e.type === "answer") console.log(`   [${e.n}] answer: ${e.text.replace(/\s+/g, " ").slice(0, 110)}`);
        if (e.type === "error") console.log(`   ✗ failed: ${e.text}`);
      } else if (s.type === "scenario_retry") {
        console.log(`   ↻ retrying (got ${s.queries} iterations${s.error ? `, error: ${s.error}` : ""})`);
      }
    },
  });

  if (markdown.includes(apiKey)) {
    console.error("Refusing to write log: API key appeared in output.");
    process.exit(1);
  }
  const failed = runs.filter(r => r.error || r.queries <= 2);
  if (failed.length) {
    console.error(`\n${failed.length} run(s) failed or had <= 2 loop iterations. Check your key/model and re-run.`);
    process.exit(1);
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown);

  console.log("\nSummary:");
  runs.forEach((r, i) => {
    console.log(`  Run ${i + 1}: ${r.queries} iterations · ${toolsUsed(r).join(" → ")} · ${(r.ms / 1000).toFixed(1)} s · ${fmtUsd(r.cost)}`);
  });
  console.log(`\nWrote ${outPath}`);
}
