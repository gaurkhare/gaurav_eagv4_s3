// Turn agent runs into a readable Markdown log: Query 1, LLM response, tool call,
// tool result, Query 2, ... final result. The API key is never part of a run.
import { SYSTEM_PROMPT } from "./loop.js";

export const toolsUsed = run => run.steps.filter(s => s.type === "tool_call").map(s => s.name);

/** A fence longer than any run of backticks inside the text. */
function block(text, lang = "") {
  const longest = Math.max(2, ...(String(text).match(/`+/g) || []).map(x => x.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}\n`;
}
const cell = s => String(s).replace(/\|/g, "\\|").replace(/\s+/g, " ");

function runLog(run, i) {
  const out = [`## Run ${i + 1}: ${run.question.replace(/\s+/g, " ")}\n`,
    `Model \`${run.model}\` · ${new Date(run.startedAt).toISOString()} · ${run.queries} loop iterations (one LLM query each) · ${(run.ms / 1000).toFixed(1)} s · ${run.usage.input} tokens in, ${run.usage.output + run.usage.thoughts} out\n`];
  for (const s of run.steps) {
    if (s.type === "query") out.push(`### Iteration ${s.n}: Query ${s.n}\n`, s.n === 1 ? "Sent: the system prompt and the user's question.\n" : `Sent: the system prompt and all ${s.messages} messages so far. The newest one:\n`, block(s.sent));
    if (s.type === "thought") out.push("**LLM response**\n", block(s.raw, "json"));
    if (s.type === "invalid") out.push("**LLM response (rejected)**\n", block(s.raw), `Problem: ${s.error}\n`);
    if (s.type === "tool_call") out.push(`**Tool call** \`${s.id}\`: \`${s.name}\`\n`, block(JSON.stringify(s.args, null, 2), "json"));
    if (s.type === "tool_result") out.push(`**Tool result** \`${s.id}\`: ${s.ok ? "ok" : "error"}, ${s.ms} ms\n`, block(s.ok ? JSON.stringify(s.data, null, 2) : s.error, s.ok ? "json" : ""));
    if (s.type === "answer") out.push("### Final result\n", block(s.text));
    if (s.type === "error") out.push(`### Run failed\n\n${s.text}\n`);
  }
  return out.join("\n");
}

export function markdownLog(runs) {
  const rows = runs.map((r, i) => `| ${i + 1} | ${cell(r.question)} | ${toolsUsed(r).map(n => `\`${n}\``).join(" → ") || "none"} | ${r.queries} | ${r.error ? "failed" : "answered"} |`);
  return [`# Tab Agent: LLM logs\n`,
    `Recorded by the extension while it ran. Nothing is edited.\n`,
    `| Run | Question | Tools used, in order | Loop iterations | Outcome |\n|---|---|---|---|---|\n${rows.join("\n")}\n`,
    `<details><summary>System prompt (sent with every query)</summary>\n\n${block(SYSTEM_PROMPT)}\n</details>\n`,
    ...runs.map(runLog)].join("\n");
}
