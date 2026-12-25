// End-to-end test for Tab Agent: the real extension, real tabs and real tools in
// headless Chrome. Only Gemini is replaced, by a local server that picks each
// next step from the tool results it was sent.
// Run: npm run e2e:agent   (CHROME=/path/to/chrome to choose the browser)
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ext = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };
const listen = async handler => { const s = http.createServer(handler).listen(0, "127.0.0.1"); await new Promise(r => s.once("listening", r)); return [s, `http://127.0.0.1:${s.address().port}`]; };

const [pages, pageBase] = await listen((req, res) => {
  const [title, price] = { "/lamp": ["Desk lamp", "£19.99"], "/chair": ["Office chair", "£120.01"], "/news": ["Morning news", null] }[req.url] || ["?", null];
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<title>${title}</title><nav>Home Help</nav><main><h1>${title}</h1><p>${"word ".repeat(50)}</p>${price ? `<p>Price: ${price}</p>` : ""}</main>`);
});

const turnCounts = [];
const [gemini, geminiBase] = await listen((req, res) => {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  let raw = "";
  req.on("data", c => { raw += c; });
  req.on("end", () => {
    const { contents } = JSON.parse(raw);
    turnCounts.push(contents.length);
    const results = contents.slice(1).filter(c => c.role === "user").map(c => JSON.parse(c.parts[0].text.replace(/^Tool result: /, "")));
    const text = JSON.stringify(nextStep(results));
    res.writeHead(200, { ...cors, "content-type": "text/event-stream" });
    for (let i = 0; i < text.length; i += 40) res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: text.slice(i, i + 40) }] } }] })}\n\n`);
    res.end(`data: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } })}\n\n`);
  });
});

function nextStep(results) {
  const ok = name => results.filter(r => r.tool_name === name && r.ok).map(r => r.data);
  const call = (thought, tool_name, tool_arguments) => ({ thought, tool_name, tool_arguments });
  const [list] = ok("list_open_tabs");
  if (!list) return call("I need the open tabs first.", "list_open_tabs", {});
  const reads = ok("read_tab");
  if (reads.length < list.tabs.length) return call("I need the price on the next page.", "read_tab", { tab_id: list.tabs[reads.length].tab_id, look_for: "Price" });
  const prices = reads.flatMap(r => (r.passages || []).map(p => p.match(/£([\d.]+)/)[1]));
  if (!results.some(r => r.tool_name === "calculate")) return call("Add the prices.", "calculate", { expression: `£${prices.join(" + £")}` });
  const [sum] = ok("calculate");
  if (!sum) return call("The tool wants plain numbers, so I'll drop the currency signs.", "calculate", { expression: `(${prices.join(" + ")}) * 0.9` });
  const ids = reads.filter(r => r.passages?.length).map(r => r.tab_id);
  if (!ok("save_tabs_as_session").length) return call("Now save the product tabs.", "save_tabs_as_session", { name: "Shopping shortlist", tab_ids: ids });
  return { thought: "Everything is done.", answer: `The total after 10% off is £${sum.result}. I saved ${ids.length} tabs.` };
}

const ctx = await chromium.launchPersistentContext(`/tmp/tss-agent-profile-${Date.now()}`, {
  headless: true, executablePath: process.env.CHROME || undefined, acceptDownloads: true, viewport: { width: 400, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--headless=new"],
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;

for (const path of ["lamp", "chair", "news"]) await (await ctx.newPage()).goto(`${pageBase}/${path}`);
const panel = await ctx.newPage();
const pageErrors = [];
panel.on("pageerror", e => pageErrors.push(e.message));
await panel.goto(`chrome-extension://${id}/agent/agent.html`);

await panel.fill("#question", "hello");
await panel.click("#run");
check("Without a key, the panel says what to do", (await panel.textContent("#trace")).includes("Add your Gemini API key"));

await panel.evaluate(base => chrome.storage.local.set({ apiKey: "fake-test-key", aiBase: base }), `${geminiBase}/v1beta`);
await panel.click("#examples button:nth-child(2)");
await panel.click("#run");
await panel.waitForSelector("#trace .answer", { timeout: 20000 });
const trace = await panel.textContent("#trace");
check("The answer uses the real prices from the pages", trace.includes("£126"), await panel.textContent("#trace .answer"));
check("Each query carries the full history", JSON.stringify(turnCounts) === JSON.stringify(turnCounts.map((_, i) => 1 + 2 * i)) && turnCounts.length === 8, turnCounts.join(", "));
const names = await panel.$$eval(".tool .call b", els => els.map(e => e.textContent));
check("The panel shows every tool call with its result", names.join() === "list_open_tabs,read_tab,read_tab,read_tab,calculate,calculate,save_tabs_as_session" && (await panel.$$(".tool details")).length === names.length, names.join(" > "));
check("A failed call is shown and then fixed", (await panel.$$(".tool .bad")).length === 1 && trace.includes("plain numbers only"));
const [session] = await panel.evaluate(async () => (await chrome.storage.local.get("sessions")).sessions);
check("The agent really saved the two product tabs", session.name === "Shopping shortlist" && session.tabs.map(t => t.title).join() === "Desk lamp,Office chair");
if (process.env.SHOT) await panel.screenshot({ path: process.env.SHOT, fullPage: true });

await panel.click("#download", { trial: true });
const [dl] = await Promise.all([panel.waitForEvent("download"), panel.click("#download")]);
const log = readFileSync(await dl.path(), "utf8");
check("The downloaded log has the whole conversation and no key", dl.suggestedFilename() === "LLM_LOGS.md" && log.includes("### Iteration 8: Query 8") && log.includes("### Final result") && !log.includes("fake-test-key"));

const popup = await ctx.newPage();
await popup.goto(`chrome-extension://${id}/popup/popup.html`);
await popup.waitForTimeout(300);
await popup.click("#askAgent");
await new Promise(r => setTimeout(r, 1000));
const open = await sw.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] })).length);
check("The popup button opens the side panel", open === 1);
check("No page errors", !pageErrors.length, pageErrors.join("; "));

await ctx.close(); gemini.close(); pages.close();
console.log(failed ? `\n${failed} checks failed` : "\nAll agent e2e checks passed");
process.exit(failed ? 1 : 0);
