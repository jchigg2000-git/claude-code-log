import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildSpend, clearSpendCache, excludePatterns } from "../server/spend.ts";

const line = (o: unknown) => JSON.stringify(o);

/** One streamed assistant line. Claude Code repeats id + usage per content block. */
function asst(id: string, model: string, usage: Record<string, unknown>, ts = "2026-07-01T10:00:00.000Z"): string {
  return line({ type: "assistant", timestamp: ts, message: { id, role: "assistant", model, usage, content: [{ type: "text", text: "x" }] } });
}

async function write(file: string, lines: string[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, lines.join("\n"));
}

const PROJ = "-Users-me-Projects-demo";
const SID = "11111111-2222-3333-4444-555555555555";

test("spend counts nested subagent/workflow transcripts, each message once, cache writes split by TTL", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  const proj = path.join(logDir, PROJ);

  // Main thread: one message streamed as two lines (partial then full output).
  const mainUsage = { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  await write(path.join(proj, `${SID}.jsonl`), [
    asst("msg_main", "claude-opus-5", { ...mainUsage, output_tokens: 5 }),
    asst("msg_main", "claude-opus-5", { ...mainUsage, output_tokens: 100_000 }),
  ]);
  // A resumed session replays the same message into a second top-level file.
  await write(path.join(proj, "22222222-2222-3333-4444-555555555555.jsonl"), [
    asst("msg_main", "claude-opus-5", { ...mainUsage, output_tokens: 100_000 }),
  ]);

  // Subagent run on sonnet: 1M 5-minute cache writes + 1M 1-hour cache writes.
  const agent = path.join(proj, SID, "subagents", "agent-a1.jsonl");
  await write(agent, [
    asst("msg_sub", "claude-sonnet-5", {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 10_000_000,
      cache_creation_input_tokens: 2_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
    }),
  ]);
  await writeFile(agent.replace(/\.jsonl$/, ".meta.json"), line({ agentType: "Explore", model: "sonnet" }));

  // Workflow agent on haiku; its journal is bookkeeping and must be ignored.
  const wf = path.join(proj, SID, "subagents", "workflows", "wf_x");
  await write(path.join(wf, "agent-b2.jsonl"), [
    asst("msg_wf", "claude-haiku-4-5", { input_tokens: 0, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
  ]);
  await write(path.join(wf, "journal.jsonl"), [
    asst("msg_journal", "claude-opus-5", { input_tokens: 99_000_000, output_tokens: 0 }),
  ]);

  const s = await buildSpend(logDir);

  // main:     1M in × $5 + 100k out × $25                       = 7.50
  // subagent: 10M read × $0.20 + 1M 5m × $2.50 + 1M 1h × $4.00  = 8.50  (Sonnet 5 is $2/$10)
  // workflow: 1M out × $5                                        = 5.00
  assert.equal(s.totals.messages, 3);
  assert.equal(s.totals.usageLines, 5);
  assert.deepEqual(
    s.lanes.map((l) => [l.lane, l.cost]),
    [
      ["main", 7.5],
      ["subagent", 8.5],
      ["workflow", 5],
    ],
  );
  assert.equal(s.totals.cost, 21);
  assert.equal(s.totals.tokens.cacheWrite5m, 1_000_000);
  assert.equal(s.totals.tokens.cacheWrite1h, 1_000_000);
  assert.equal(s.totals.nestedFiles, 2);

  const explore = s.agentTypes.find((a) => a.type === "Explore");
  assert.equal(explore?.lane, "subagent");
  assert.deepEqual(explore?.byTier, { sonnet: 8.5 });
  assert.equal(s.projects[0].delegated, 13.5);
  assert.deepEqual(
    s.tiers.map((t) => t.tier),
    ["opus", "sonnet", "haiku"],
  );
});

test("a usage block with no cache_creation split prices its writes at the 1-hour rate", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    asst("m1", "claude-opus-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 }),
  ]);
  const s = await buildSpend(logDir);
  assert.equal(s.totals.cost, 10); // 1M × (2 × $5 input)
});

test("regression: one charge per message.id, each bucket at the model's own rate (Opus 5.5, not the opus family)", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  const u = {
    input_tokens: 1_000_000,
    cache_read_input_tokens: 10_000_000,
    cache_creation_input_tokens: 2_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  };
  // Streamed twice in the session, then replayed by a resume into a subagent file.
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    asst("msg_55", "claude-opus-5-5", { ...u, output_tokens: 7 }),
    asst("msg_55", "claude-opus-5-5", { ...u, output_tokens: 100_000 }),
  ]);
  await write(path.join(logDir, PROJ, SID, "subagents", "agent-z.jsonl"), [
    asst("msg_55", "claude-opus-5-5", { ...u, output_tokens: 100_000 }),
  ]);
  const s = await buildSpend(logDir);
  // $4 in + $2 out (100k × $20) + $2 reads (10M × $0.20) + $5 5m writes + $8 1h writes.
  // The old family table said 28.75; reads/writes at the input rate would say 54.
  assert.equal(s.totals.messages, 1);
  assert.equal(s.totals.usageLines, 3);
  assert.equal(s.totals.cost, 21);
  assert.deepEqual(s.lanes.map((l) => l.lane), ["main"]);
});

test("the days window drops older messages, and excluded project dirs are never read", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  const today = new Date().toISOString();
  const usage = { input_tokens: 1_000_000, output_tokens: 0 };
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    asst("old", "claude-opus-5", usage, "2020-01-01T00:00:00.000Z"),
    asst("new", "claude-opus-5", usage, today),
  ]);
  await write(path.join(logDir, "-Users-me-Projects-secret", `${SID}.jsonl`), [asst("hidden", "claude-opus-5", usage, today)]);

  const prev = process.env.CLAUDE_CODE_LOG_EXCLUDE;
  process.env.CLAUDE_CODE_LOG_EXCLUDE = " secret , ";
  try {
    assert.deepEqual(excludePatterns(), ["secret"]);
    const week = await buildSpend(logDir, undefined, 7);
    assert.equal(week.totals.messages, 1);
    assert.equal(week.totals.cost, 5);
    assert.equal(week.totals.excludedProjects, 1);
    const all = await buildSpend(logDir);
    assert.equal(all.totals.messages, 2);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CODE_LOG_EXCLUDE;
    else process.env.CLAUDE_CODE_LOG_EXCLUDE = prev;
  }
});
