import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../lib/agent/calc.js";
import { TOOLS, checkArgs, passages, runTool } from "../lib/agent/tools.js";
import { runAgent, MAX_QUERIES, SYSTEM_PROMPT } from "../lib/agent/loop.js";
import { markdownLog, toolsUsed } from "../lib/agent/log.js";
import { extractPageFromHtml, generateDemoLogs } from "../eval/agent-logs.mjs";

function fakeBrowser() {
  const saved = [{ name: "Goa trip", createdAt: 0, tabs: [{ title: "Flights", url: "https://fly.test/goa" }, { title: "Hotels", url: "https://stay.test/" }], groups: [] }];
  return {
    saved,
    now: () => 660000,
    tabs: async () => [
      { id: 1, title: "Lamp", url: "https://shop.test/lamp", groupId: -1, lastAccessed: 60000 },
      { id: 2, title: "Desk", url: "https://shop.test/desk", groupId: -1, lastAccessed: 600000 },
      { id: 3, title: "Extensions", url: "chrome://extensions/", groupId: -1 },
    ],
    groups: async () => [],
    sessions: async () => saved,
    addSession: async s => { saved.unshift(s); },
    readPage: async id => { const t = id === 1 ? "Lamp\nPrice: ₹1,200\nIn stock" : "Desk\nPrice: ₹8,000"; return { main: t, all: t }; },
  };
}

/** Stands in for Gemini: replies with the given texts in order and records each request. */
function scripted(replies) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(JSON.parse(init.body));
    const reply = replies[Math.min(requests.length, replies.length) - 1];
    const text = typeof reply === "string" ? reply : JSON.stringify(reply);
    return new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } })}\n\n`);
  };
  return { requests, fetchImpl };
}
const ask = (llm, extra = {}) => runAgent({ question: "How much?", browser: fakeBrowser(), apiKey: "SECRET", model: "gemini-3.5-flash-lite", fetchImpl: llm.fetchImpl, ...extra });

test("calculate follows precedence and supports the functions it advertises", () => {
  for (const [src, want] of [["2+3*4", 14], ["-2^2", -4], ["2^3^2", 512], ["2*-3", -6], ["(1+2)*3", 9], ["10-4-3", 3], ["round(sum(12.5, 30) * 1.18, 2)", 50.15], ["ceil(1301/200)", 7], ["1e3/4", 250], ["0.1+0.2", 0.3], ["max(1, 5, 3)", 5], ["10**2", 100]]) assert.equal(evaluate(src), want, src);
  // The brief's own example: e^x summed over the first six Fibonacci numbers.
  assert.ok(Math.abs(evaluate("sum(exp(0), exp(1), exp(1), exp(2), exp(3), exp(5))") - 182.3246) < 1e-3);
});

test("calculate rejects bad input with a message that says what to send", () => {
  assert.throws(() => evaluate("₹1200 * 2"), /plain numbers only/);
  assert.throws(() => evaluate("1200 * 18%"), /18% is 0.18/);
  assert.throws(() => evaluate("1,200 + 5"), /thousands commas/);
  assert.throws(() => evaluate("5 / 0"), /Division by zero/);
  assert.throws(() => evaluate("2 +"), /incomplete/);
  assert.throws(() => evaluate("constructor(1)"), /don't understand "constructor"/);
});

test("every tool has a description, and every argument is described with an example", () => {
  assert.equal(TOOLS.length, 5);
  for (const t of TOOLS) {
    assert.ok(t.description.length > 40, t.name);
    for (const [k, p] of Object.entries(t.parameters.properties)) assert.match(p.description, /Example/, `${t.name}.${k}`);
    assert.ok(SYSTEM_PROMPT.includes(t.name));
  }
});

test("checkArgs names the bad argument", () => {
  const read = TOOLS.find(t => t.name === "read_tab"), save = TOOLS.find(t => t.name === "save_tabs_as_session");
  assert.deepEqual(checkArgs(read, { tab_id: 1 }), []);
  assert.match(checkArgs(read, {})[0], /Missing "tab_id"/);
  assert.match(checkArgs(read, { tab_id: "1" })[0], /must be of type integer \(got "1"\)/);
  assert.match(checkArgs(read, { tab_id: 1, tab: 2 })[0], /Unknown argument "tab"/);
  assert.match(checkArgs(save, { name: "Abc", tab_ids: [1, "2"] })[0], /a list of integers/);
  assert.match(checkArgs(TOOLS[0], { scope: "everywhere" })[0], /one of this_window, all_windows/);
  assert.match(checkArgs(read, null)[0], /JSON object/);
});

test("tools return real data, and failures come back as messages", async () => {
  const b = fakeBrowser();
  const list = await runTool("list_open_tabs", {}, b);
  assert.deepEqual(list.data.tabs.map(t => [t.tab_id, t.minutes_since_viewed]), [[1, 10], [2, 1]]);
  assert.match((await runTool("list_open_tabs", { query: "zzz" }, b)).error, /No open tab matches/);
  assert.deepEqual((await runTool("read_tab", { tab_id: 1, look_for: "price" }, b)).data.passages, ["Lamp Price: ₹1,200 In stock"]);
  assert.match((await runTool("read_tab", { tab_id: 1, look_for: "€" }, b)).data.note, /not on this page/);
  assert.match((await runTool("read_tab", { tab_id: 3 }, b)).error, /Call list_open_tabs/);
  assert.equal((await runTool("search_saved_sessions", { query: "flights" }, b)).data.sessions[0].tabs.length, 1);
  assert.equal((await runTool("search_saved_sessions", { query: "" }, b)).data.sessions[0].tabs.length, 2);
  assert.match((await runTool("save_tabs_as_session", { name: "Desk set", tab_ids: [1, 99] }, b)).error, /Nothing was saved.*99/);
  assert.equal(b.saved.length, 1);
  assert.deepEqual((await runTool("save_tabs_as_session", { name: "Desk set", tab_ids: [2, 1] }, b)).data, { saved: true, name: "Desk set", tabs_saved: 2 });
  assert.equal(b.saved[0].tabs.length, 2);
  assert.match((await runTool("get_weather", {}, b)).error, /Available tools: list_open_tabs/);

  const loadingBrowser = { ...fakeBrowser(), tabs: async () => [{ id: 9, title: "New page", url: "", pendingUrl: "https://shop.test/new", groupId: -1 }] };
  const pending = await runTool("list_open_tabs", {}, loadingBrowser);
  assert.deepEqual(pending.data.tabs.map(t => [t.tab_id, t.url]), [[9, "https://shop.test/new"]]);
});

test("passages keeps a few short excerpts", () => {
  const out = passages("x".repeat(500) + " £10 " + "y ".repeat(400) + "£20", "£");
  assert.equal(out.length, 2);
  assert.ok(out.every(p => p.length <= 245));
});

test("the loop sends the whole history with every query and recovers from errors", async () => {
  const llm = scripted([
    { thought: "Need the tabs.", tool_name: "list_open_tabs", tool_arguments: {} },
    "Sure, let me read it",
    { thought: "Read it.", tool_name: "read_tab", tool_arguments: { tab_id: 77 } },
    { thought: "Fix the id.", tool_name: "read_tab", tool_arguments: { tab_id: 1, look_for: "Price" } },
    { thought: "Add tax.", tool_name: "calculate", tool_arguments: { expression: "1200 * 1.18" } },
    { thought: "Done.", answer: "₹1,416" },
  ]);
  const events = [];
  const run = await ask(llm, { onEvent: e => events.push(e.type) });
  assert.equal(run.answer, "₹1,416");
  assert.equal(run.error, null);
  assert.equal(run.queries, 6);
  assert.deepEqual(toolsUsed(run), ["list_open_tabs", "read_tab", "read_tab", "calculate"]);
  // 1 question, then +2 messages (model reply, tool result) for each step.
  assert.deepEqual(llm.requests.map(r => r.contents.length), [1, 3, 5, 7, 9, 11]);
  for (let i = 1; i < llm.requests.length; i++) assert.deepEqual(llm.requests[i].contents.slice(0, llm.requests[i - 1].contents.length), llm.requests[i - 1].contents);
  const said = JSON.stringify(llm.requests.at(-1).contents);
  assert.match(said, /not valid JSON/);
  assert.match(said, /no open web page with tab_id 77/);
  assert.match(said, /1416/);
  assert.deepEqual(llm.requests[0].generationConfig.thinkingConfig, { thinkingLevel: "medium" });
  assert.equal(llm.requests[0].generationConfig.maxOutputTokens, 8192);
  assert.ok(events.includes("invalid") && events.at(-1) === "answer");

  const md = markdownLog([run]);
  for (const want of ["### Iteration 1: Query 1", "### Iteration 6: Query 6", "**Tool call** `call_4`", "### Final result", "`list_open_tabs` → `read_tab` → `read_tab` → `calculate`"]) assert.ok(md.includes(want), want);
  assert.ok(!md.includes("SECRET"));
});

test("the loop stops at the query limit and when the user stops it", async () => {
  const same = { thought: "Again.", tool_name: "list_open_tabs", tool_arguments: {} };
  const llm = scripted([same]);
  const run = await ask(llm);
  assert.equal(llm.requests.length, MAX_QUERIES);
  assert.match(run.error, /without a final answer/);
  assert.match(llm.requests.at(-1).contents.at(-1).parts[0].text, /last reply/);

  const ctrl = new AbortController();
  const stopped = await ask(scripted([same]), { signal: ctrl.signal, onEvent: e => { if (e.type === "tool_result") ctrl.abort(); } });
  assert.equal(stopped.error, "Stopped by the user.");
  assert.equal(stopped.queries, 1);
});

test("stopping during a rate-limit wait ends the run", async () => {
  const ctrl = new AbortController();
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 429 });
  const run = await ask({ fetchImpl }, { signal: ctrl.signal, onEvent: e => { if (e.type === "wait") setTimeout(() => ctrl.abort(), 5); } });
  assert.equal(run.error, "Stopped by the user.");
});

test("extractPageFromHtml and generateDemoLogs handle single-article, main-content and multi-run session state", async () => {
  const book = extractPageFromHtml(`<html><head><title>A Light in the Attic | Books</title><style>.x{}</style></head><body><nav>Home</nav><article class="product_page"><h1>A Light in the Attic</h1><p class="price_color">&pound;51.77</p></article></body></html>`);
  assert.equal(book.title, "A Light in the Attic | Books");
  assert.match(book.main, /£51\.77/);
  assert.ok(!book.main.includes("Home") && book.all.includes("Home"));

  const wiki = extractPageFromHtml(`<html><head><title>Tab (interface) - Wikipedia</title></head><body><header>Menu</header><main id="content"><p>A tab is a graphical control element.</p></main></body></html>`);
  assert.match(wiki.main, /graphical control element/);
  assert.ok(!wiki.main.includes("Menu"));

  const fetchPage = async url => {
    const html = url.includes("wikipedia")
      ? `<title>${url.split("/").pop()}</title><body><main><p>${"word ".repeat(200)}</p></main></body>`
      : `<title>${url.split("/").at(-2)}</title><body><article class="product_page"><p>Price: £50.00</p></article></body>`;
    return new Response(new TextEncoder().encode(html), { status: 200 });
  };
  const llm = scripted([
    // Run 1 (6 queries)
    { thought: "List tabs.", tool_name: "list_open_tabs", tool_arguments: {} },
    { thought: "Read 101.", tool_name: "read_tab", tool_arguments: { tab_id: 101 } },
    { thought: "Read 102.", tool_name: "read_tab", tool_arguments: { tab_id: 102 } },
    { thought: "Read 103.", tool_name: "read_tab", tool_arguments: { tab_id: 103 } },
    { thought: "Calc.", tool_name: "calculate", tool_arguments: { expression: "(200 + 200 + 200) / 200" } },
    { thought: "Done.", answer: "3 minutes total." },
    // Run 2 (7 queries)
    { thought: "List tabs.", tool_name: "list_open_tabs", tool_arguments: {} },
    { thought: "Read 201.", tool_name: "read_tab", tool_arguments: { tab_id: 201, look_for: "£" } },
    { thought: "Read 202.", tool_name: "read_tab", tool_arguments: { tab_id: 202, look_for: "£" } },
    { thought: "Read 203.", tool_name: "read_tab", tool_arguments: { tab_id: 203, look_for: "£" } },
    { thought: "Calc.", tool_name: "calculate", tool_arguments: { expression: "(50 + 50 + 50) * 0.9" } },
    { thought: "Save.", tool_name: "save_tabs_as_session", tool_arguments: { name: "Shopping shortlist", tab_ids: [201, 202, 203] } },
    { thought: "Done.", answer: "£135.00 after 10% off." },
    // Run 3 (5 queries)
    { thought: "List tabs.", tool_name: "list_open_tabs", tool_arguments: {} },
    { thought: "Search saved.", tool_name: "search_saved_sessions", tool_arguments: { query: "" } },
    { thought: "Calc.", tool_name: "calculate", tool_arguments: { expression: "(1 / 4) * 100" } },
    { thought: "Save new.", tool_name: "save_tabs_as_session", tool_arguments: { name: "Not saved before", tab_ids: [204] } },
    { thought: "Done.", answer: "25% (1 of 4 tabs)." },
  ]);

  const { runs, markdown, savedSessions } = await generateDemoLogs({ apiKey: "SECRET", gapMs: 0, fetchPage, fetchImpl: llm.fetchImpl });
  assert.deepEqual(runs.map(r => r.queries), [6, 7, 5]);
  assert.deepEqual(savedSessions.map(s => [s.name, s.tabs.length]), [["Not saved before", 1], ["Shopping shortlist", 3]]);
  assert.ok(markdown.includes("## Run 3:") && !markdown.includes("SECRET"));
});
