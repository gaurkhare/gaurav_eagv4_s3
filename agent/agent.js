// Side panel: starts the agent and draws its step events as they arrive.
import { runAgent } from "../lib/agent/loop.js";
import { browser } from "../lib/agent/browser.js";
import { markdownLog, toolsUsed } from "../lib/agent/log.js";
import { TOOLS } from "../lib/agent/tools.js";
import { getAiSettings } from "../lib/ai/settings.js";
import { fmtUsd } from "../lib/ai/pricing.js";

const MAX_RUNS = 20;
const EXAMPLES = [
  "How many minutes will it take me to read every tab in this window at 200 words per minute? Tell me which one is the longest.",
  "Find the price on each product tab in this window. What do they cost together after a 10% discount? Save those tabs as a session called \"Shopping shortlist\".",
  "Which tabs in this window are not in any of my saved sessions yet? Save only those as \"Not saved before\", and tell me what percentage of my tabs that was.",
];

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls || ""; if (text !== undefined) n.textContent = text; return n; };
let live = null, tool = null;

/** One event in, one piece of the page out. Text is set with textContent, never as HTML. */
function draw(e) {
  const trace = $("trace");
  const drop = () => { live?.remove(); live = null; };
  const add = node => { trace.append(node); node.scrollIntoView({ block: "nearest" }); return node; };
  if (e.type === "query") {
    const q = el("div", "query", `Iteration ${e.n} `);
    q.append(el("span", "muted", e.n === 1 ? "query sends your question" : `query sends all ${e.messages} messages so far`));
    add(q);
    live = add(el("div", "step live", "Waiting for the model…"));
  }
  if (e.type === "wait") live.textContent = `Gemini's rate limit was reached. Trying again in ${Math.ceil(e.ms / 1000)} s…`;
  if (e.type === "text") { live.textContent = e.text; live.scrollIntoView({ block: "nearest" }); }
  if (e.type === "thought") { drop(); if (e.text) add(el("div", "step thought", e.text)); }
  if (e.type === "invalid") { drop(); add(el("div", "step bad", `The reply was not usable: ${e.error} Asking again.`)); }
  if (e.type === "tool_call") {
    tool = el("div", "step tool");
    const call = el("div", "call");
    call.append(el("b", "", e.name), `(${JSON.stringify(e.args)})`);
    tool.append(call);
    add(tool);
  }
  if (e.type === "tool_result") {
    const d = el("details");
    const s = el("summary");
    s.append(el("span", e.ok ? "ok" : "bad", e.ok ? "Result" : "Error"), ` in ${e.ms} ms${e.ok ? `: ${headline(e)}` : ", sent back to the model"}`);
    d.append(s, el("pre", "", e.ok ? JSON.stringify(e.data, null, 2) : e.error));
    d.open = !e.ok;
    tool.append(d);
    tool.scrollIntoView({ block: "nearest" });
  }
  if (e.type === "answer" || e.type === "error") {
    drop();
    const a = el("div", e.type === "answer" ? "answer" : "answer bad");
    a.append(el("b", "", e.type === "answer" ? "Answer" : "The agent stopped"), e.text);
    add(a);
  }
}

/** The one line shown before a result is opened. */
function headline({ data, name }) {
  return {
    list_open_tabs: () => `${data.total} tabs`,
    read_tab: () => `${data.word_count} words, ${data.title}`,
    search_saved_sessions: () => `${data.total_sessions} sessions`,
    calculate: () => String(data.result),
    save_tabs_as_session: () => `saved ${data.tabs_saved} tabs as "${data.name}"`,
  }[name]();
}

const loadRuns = async () => (await chrome.storage.local.get("agentRuns")).agentRuns || [];
async function showLogInfo() {
  const n = (await loadRuns()).length;
  $("logInfo").textContent = n ? `${n} run${n === 1 ? "" : "s"} logged (the last ${MAX_RUNS} are kept)` : "No runs logged yet";
  $("download").disabled = $("clear").disabled = !n;
}

$("form").onsubmit = async ev => {
  ev.preventDefault();
  const question = $("question").value.trim();
  if (!question) return $("question").focus();
  const s = await getAiSettings();
  $("trace").replaceChildren();
  if (!s.apiKey) return draw({ type: "error", text: "Add your Gemini API key in Settings first." });
  const ctrl = new AbortController();
  $("stop").onclick = () => ctrl.abort();
  $("run").disabled = true; $("stop").hidden = false;
  try {
    const run = await runAgent({ question, browser, apiKey: s.apiKey, model: s.agentModel, base: s.aiBase, signal: ctrl.signal, onEvent: draw });
    const used = [...new Set(toolsUsed(run))].length;
    $("trace").append(el("p", "muted", `${run.queries} loop iterations (one LLM query each), ${used} of ${TOOLS.length} tools used, ${(run.ms / 1000).toFixed(1)} s, ${fmtUsd(run.cost)} at paid rates`));
    await chrome.storage.local.set({ agentRuns: [...await loadRuns(), run].slice(-MAX_RUNS) });
  } finally {
    $("run").disabled = false; $("stop").hidden = true;
    showLogInfo();
  }
};
$("question").onkeydown = e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!$("run").disabled) $("form").requestSubmit(); } };

$("examples").replaceChildren(...EXAMPLES.map(text => {
  const b = el("button", "", text);
  b.type = "button";
  b.onclick = () => { $("question").value = text; $("question").focus(); };
  return b;
}));

$("download").onclick = async () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([markdownLog(await loadRuns())], { type: "text/markdown" }));
  a.download = "LLM_LOGS.md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$("clear").onclick = async () => { await chrome.storage.local.remove("agentRuns"); showLogInfo(); };
$("settings").onclick = () => chrome.runtime.openOptionsPage();

const syncState = async () => {
  $("model").textContent = (await getAiSettings()).agentModel;
  await showLogInfo();
};
chrome.storage.onChanged.addListener(syncState);
syncState();
