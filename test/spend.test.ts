import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildSpend, clearSpendCache, excludePatterns } from "../server/spend.ts";
import { DEFAULT_PRICING, ratesFor } from "../server/pricing.ts";
import { buildMetrics } from "../server/metrics.ts";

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

test("regression: cache writes a split doesn't account for are priced as 1-hour, never dropped", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    // Empty split: all 1M unaccounted.
    asst("m1", "claude-opus-5", { cache_creation_input_tokens: 1_000_000, cache_creation: {} }),
    // Short split: 1M at 5 minutes, the other 1M unaccounted.
    asst("m2", "claude-opus-5", {
      cache_creation_input_tokens: 2_000_000,
      cache_creation: { ephemeral_5m_input_tokens: 1_000_000 },
    }),
    // Split larger than the total: the split wins, nothing added.
    asst("m3", "claude-opus-5", {
      cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 },
    }),
  ]);
  const s = await buildSpend(logDir);
  assert.equal(s.totals.tokens.cacheWrite5m, 1_000_000);
  assert.equal(s.totals.tokens.cacheWrite1h, 3_000_000);
  // 1M 5m × $6.25 + 3M 1h × $10 (Opus 5: $5 input)
  assert.equal(s.totals.cost, 36.25);

  const m = await buildMetrics(logDir);
  assert.equal(m.totals.tokCacheWrite, 4_000_000, "Data Viz counts the same writes");
  assert.equal(m.totals.cost, 36.25);
});

test("regression: copies of one message that disagree on the TTL split never count a write in both buckets", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  const total = { cache_creation_input_tokens: 1_000_000 };
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    asst("m1", "claude-opus-5", { ...total, cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 0 } }),
    asst("m2", "claude-opus-5", { ...total, cache_creation: { ephemeral_5m_input_tokens: 600_000, ephemeral_1h_input_tokens: 400_000 } }),
  ]);
  // Replays of the same ids: m1 with an empty split, m2 with only its 1-hour half.
  await write(path.join(logDir, PROJ, "22222222-2222-3333-4444-555555555555.jsonl"), [
    asst("m1", "claude-opus-5", { ...total, cache_creation: {} }),
    asst("m2", "claude-opus-5", { ...total, cache_creation: { ephemeral_1h_input_tokens: 400_000 } }),
  ]);
  const s = await buildSpend(logDir);
  assert.equal(s.totals.tokens.cacheWrite5m, 1_600_000);
  assert.equal(s.totals.tokens.cacheWrite1h, 400_000);
  // 1.6M 5m × $6.25 + 0.4M 1h × $10 (Opus 5)
  assert.equal(s.totals.cost, 14);
  const m = await buildMetrics(logDir);
  assert.equal(m.totals.cost, 14);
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
  // The file read first holds only a partial streamed chunk (7 output tokens);
  // a later copy holds the full message. The largest copy must win, and the
  // charge still lands on the file read first.
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    asst("msg_55", "claude-opus-5-5", { ...u, output_tokens: 7 }),
  ]);
  await write(path.join(logDir, PROJ, SID, "subagents", "agent-z.jsonl"), [
    asst("msg_55", "claude-opus-5-5", { ...u, output_tokens: 5 }),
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

test("regression: no-id lines dedupe by requestId; unlisted ids are flagged estimated; family overrides never beat per-model rates", async () => {
  clearSpendCache();
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-spend-"));
  const noId = (requestId: string, uuid: string, out: number) =>
    line({ type: "assistant", uuid, requestId, timestamp: "2026-07-01T10:00:00.000Z", message: { role: "assistant", model: "claude-opus-5", usage: { input_tokens: 0, output_tokens: out }, content: [] } });
  await write(path.join(logDir, PROJ, `${SID}.jsonl`), [
    noId("req_1", "u1", 3),
    noId("req_1", "u2", 1_000_000), // same response, second content block
    asst("m_unlisted", "claude-opus-5-1", { input_tokens: 1_000_000, output_tokens: 0 }),
  ]);
  const s = await buildSpend(logDir);
  // req_1 once: 1M out × $25. claude-opus-5-1 at the opus family rate: 1M in × $5.
  assert.equal(s.totals.messages, 2);
  assert.equal(s.totals.cost, 30);
  assert.deepEqual(s.estimatedModels, ["claude-opus-5-1"]);

  // An OLD-style pricing.json that sets every family must not re-price Haiku 5.5
  // at Haiku 4.5's rate; a model-id key still overrides that model.
  const old = { rates: { ...DEFAULT_PRICING }, source: "pricing.json" as const, effective: "2026-08-11", modelRates: {} };
  assert.equal(ratesFor("claude-haiku-5-5", old)?.input, 0.1);
  assert.equal(ratesFor("claude-haiku-4-1", old)?.estimated, true);
  const byId = { ...old, modelRates: { "claude-haiku-5-5": [0.2, 1, 0.25, 0.02] as [number, number, number, number] } };
  assert.equal(ratesFor("claude-haiku-5-5-20261101", byId)?.input, 0.2);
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

test("Opus 5.6 prices at its own $4/$20 rate, not the Opus 5 row or the opus family", () => {
  const p = { rates: DEFAULT_PRICING, source: "built-in" as const, effective: "x" };
  const r = ratesFor("claude-opus-5-6", p);
  assert.deepEqual(r, { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, estimated: false });
  assert.equal(ratesFor("claude-opus-5-6[1m]", p)?.output, 20);
  assert.equal(ratesFor("us.anthropic.claude-opus-5-6-20261215", p)?.input, 4);
});

test("Sonnet 5.6 prices at its own $2/$10 rate with $0.10 cache reads, not the Sonnet 5 row or the sonnet family", () => {
  const p = { rates: DEFAULT_PRICING, source: "built-in" as const, effective: "x" };
  const r = ratesFor("claude-sonnet-5-6", p);
  assert.deepEqual(r, { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4, estimated: false });
  assert.equal(ratesFor("claude-sonnet-5-6[1m]", p)?.cacheRead, 0.1);
});
