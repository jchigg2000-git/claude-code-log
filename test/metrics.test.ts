import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildMetrics, clearMetricsCache, clearMetricsFileCache, isScaffold } from "../server/metrics.ts";
import { DEFAULT_PRICING, family } from "../server/pricing.ts";
import { buildSpend, clearSpendCache } from "../server/spend.ts";

const line = (o: unknown) => JSON.stringify(o);

/** Write a throwaway log dir. A fresh dir per call also sidesteps the module-level TTL cache. */
async function corpus(projects: Record<string, Record<string, string[]>>): Promise<string> {
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-metrics-"));
  for (const [dirName, sessions] of Object.entries(projects)) {
    const dir = path.join(logDir, dirName);
    await mkdir(dir, { recursive: true });
    for (const [file, lines] of Object.entries(sessions)) {
      await writeFile(path.join(dir, file), lines.join("\n"));
    }
  }
  return logDir;
}

const PROJ = "-Users-me-Projects-demo";

test("cost is per-model list pricing across all four token buckets", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:00:00.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5",
            usage: {
              input_tokens: 1_000_000,
              output_tokens: 100_000,
              cache_creation_input_tokens: 200_000,
              cache_read_input_tokens: 10_000_000,
            },
            content: [{ type: "text", text: "x" }],
          },
        }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  // 1M*5 + 100k*25 + 200k*10 + 10M*0.5, all per 1M tokens. A cache write
  // with no TTL split is priced as 1-hour (2× input), as /api/spend does.
  assert.equal(m.totals.cost, 14.5);
  assert.equal(m.totals.tokIn, 1_000_000);
  assert.equal(m.totals.tokCacheRead, 10_000_000);
  assert.equal(m.pricing.source, "built-in");
});

test("Data Viz counts each message once and prices it like /api/spend", async () => {
  // One opus-5 message streamed as two lines (partial then full output),
  // with a TTL-split cache write, then replayed into a resumed session file.
  const usage = (output: number) => ({
    input_tokens: 1_000_000,
    output_tokens: output,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 2_000_000,
    cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
  });
  const msg = (output: number) =>
    line({
      type: "assistant",
      timestamp: "2026-07-01T10:00:00.000Z",
      message: { id: "msg_1", role: "assistant", model: "claude-opus-5", usage: usage(output), content: [{ type: "text", text: "x" }] },
    });
  const logDir = await corpus({
    [PROJ]: {
      "a.jsonl": [msg(5), msg(100_000)],
      "b.jsonl": [msg(100_000)],
    },
  });

  const m = await buildMetrics(logDir);
  // Once: 1M*5 + 100k*25 + 1M*6.25 (5-minute) + 1M*10 (1-hour), per 1M tokens.
  assert.equal(m.totals.cost, 23.75);
  assert.equal(m.totals.tokIn, 1_000_000);
  assert.equal(m.totals.tokOut, 100_000);
  assert.equal(m.totals.tokCacheWrite, 2_000_000);
  assert.deepEqual(m.byDay.map((d) => d.cost), [23.75]);
  assert.deepEqual(m.models, [{ model: "claude-opus-5", tokens: 3_100_000 }]);

  clearSpendCache();
  const s = await buildSpend(logDir);
  assert.equal(m.totals.cost, s.totals.cost, "Data Viz and Spend agree on a main-thread-only corpus");
});

test("prompts, model turns and tool calls count once despite streaming and resumed replays", async () => {
  const prompt = (uuid: string, text: string, ts: string) =>
    line({ type: "user", uuid, timestamp: ts, message: { role: "user", content: text } });
  // One assistant message streamed as two lines: a text block, then a tool_use block.
  const streamed = (id: string, toolId: string, ts: string) => [
    line({ type: "assistant", uuid: `${id}-a`, timestamp: ts, message: { id, role: "assistant", model: "claude-opus-5", content: [{ type: "text", text: "on it" }] } }),
    line({ type: "assistant", uuid: `${id}-b`, timestamp: ts, message: { id, role: "assistant", model: "claude-opus-5", content: [{ type: "tool_use", id: toolId, name: "Bash", input: {} }] } }),
  ];
  const first = [prompt("u1", "fix the build", "2026-07-01T10:00:00.000Z"), ...streamed("msg_1", "tu_1", "2026-07-01T10:00:05.000Z")];
  const logDir = await corpus({
    [PROJ]: {
      "a.jsonl": first,
      // Resumed: the earlier turn replayed verbatim, then one new turn.
      "b.jsonl": [...first, prompt("u2", "now ship it", "2026-07-02T10:00:00.000Z"), ...streamed("msg_2", "tu_2", "2026-07-02T10:00:05.000Z")],
    },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.totals.userPrompts, 2);
  assert.equal(m.totals.promptChars, "fix the build".length + "now ship it".length);
  assert.equal(m.totals.assistant, 2);
  assert.equal(m.totals.toolCalls, 2);
  assert.deepEqual(m.tools, [{ name: "Bash", count: 2 }]);
  assert.equal(m.topByCost[0].userPrompts, 2);
  assert.equal(m.topByCost[0].assistant, 2);
});

test("an unrecognized model contributes tokens but no cost", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:00:00.000Z",
          message: {
            role: "assistant",
            model: "some-other-vendor-model",
            usage: { input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            content: [{ type: "text", text: "x" }],
          },
        }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.totals.cost, 0);
  assert.equal(m.totals.tokIn, 1_000_000);
});

test("family() classifies model ids and rejects unknowns", () => {
  assert.equal(family("claude-opus-5"), "opus");
  assert.equal(family("claude-opus-4-8"), "opus");
  assert.equal(family("claude-opus-4-5-20251101"), "opus");
  assert.equal(family("claude-opus-4-1"), "opus-legacy", "pre-4.5 opus keeps the $15/$75 rate");
  assert.equal(family("claude-3-opus-20240229"), "opus-legacy");
  assert.equal(family("claude-fable-5"), "fable");
  assert.equal(family("claude-mythos-5"), "fable");
  assert.equal(family("claude-sonnet-5"), "sonnet");
  assert.equal(family("claude-haiku-4-5-20251001"), "haiku");
  assert.equal(family("CLAUDE-OPUS-5"), "opus");
  assert.equal(family("gpt-4"), null);
  assert.equal(family(undefined), null);
  assert.equal(family(42), null);
  assert.deepEqual(DEFAULT_PRICING.opus, [5, 25, 6.25, 0.5]);
  assert.deepEqual(DEFAULT_PRICING.fable, [10, 50, 12.5, 1]);
});

test("subagent dispatches pair to their tool_result by tool_use_id", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:00:00.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5",
            usage: {},
            content: [
              { type: "tool_use", id: "toolu_a", name: "Agent", input: { subagent_type: "Explore", description: "scout the repo" } },
            ],
          },
        }),
        // Result arrives in a LATER message — pairing must survive that.
        line({
          type: "user",
          timestamp: "2026-07-01T10:05:00.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "done" }] },
        }),
        // A `Task`-named dispatch that never returns: counted, but no duration.
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:06:00.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5",
            usage: {},
            content: [{ type: "tool_use", id: "toolu_b", name: "Task", input: { subagent_type: "general-purpose", description: "no result" } }],
          },
        }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.agents.total, 2);
  assert.equal(m.agents.withDuration, 1);
  assert.equal(m.agents.totalSeconds, 300);

  const explore = m.agents.byType.find((t) => t.type === "Explore");
  assert.equal(explore?.count, 1);
  assert.equal(explore?.seconds, 300);
  assert.equal(explore?.maxSeconds, 300);

  const gp = m.agents.byType.find((t) => t.type === "general-purpose");
  assert.equal(gp?.count, 1);
  assert.equal(gp?.seconds, 0, "an unpaired dispatch must not invent a duration");

  assert.equal(m.agents.longest[0].description, "scout the repo");
});

test("a dispatch with no subagent_type is bucketed as unknown, and non-Agent tools are ignored", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:00:00.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5",
            usage: {},
            content: [
              { type: "tool_use", id: "toolu_a", name: "Agent", input: {} },
              { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "ls" } },
            ],
          },
        }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.agents.total, 1, "Bash is a tool call, not a subagent dispatch");
  assert.equal(m.agents.byType[0].type, "unknown");
  assert.ok(m.tools.some((t) => t.name === "Bash"));
  assert.equal(m.totals.toolCalls, 2);
});

test("working time counts model+tool gaps, caps long ones, and excludes human think time", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({ type: "user", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "user", content: "do the thing" } }),
        // +30s of generation
        line({ type: "assistant", timestamp: "2026-07-01T10:00:30.000Z", message: { role: "assistant", model: "claude-opus-5", usage: {}, content: [{ type: "text", text: "ok" }] } }),
        // +30s of tool execution (a tool_result is not a human prompt)
        line({ type: "user", timestamp: "2026-07-01T10:01:00.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "out" }] } }),
        // +19min — clamped to the 600s cap
        line({ type: "assistant", timestamp: "2026-07-01T10:20:00.000Z", message: { role: "assistant", model: "claude-opus-5", usage: {}, content: [{ type: "text", text: "done" }] } }),
        // +40min of the human thinking — excluded entirely
        line({ type: "user", timestamp: "2026-07-01T11:00:00.000Z", message: { role: "user", content: "next thing" } }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.engagement.gapCapSeconds, 600);
  assert.equal(m.engagement.workingSeconds, 30 + 30 + 600);
  assert.equal(m.totals.userPrompts, 2, "a tool_result must not count as a typed prompt");
});

test("sidechain rows are excluded from main-thread working time", async () => {
  const rows = (extra: string[]) => [
    line({ type: "user", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "user", content: "go" } }),
    ...extra,
    line({ type: "assistant", timestamp: "2026-07-01T10:00:30.000Z", message: { role: "assistant", model: "claude-opus-5", usage: {}, content: [{ type: "text", text: "ok" }] } }),
  ];

  const plain = await buildMetrics(await corpus({ [PROJ]: { "s1.jsonl": rows([]) } }));
  const withSidechain = await buildMetrics(
    await corpus({
      [PROJ]: {
        "s1.jsonl": rows([
          line({ type: "assistant", timestamp: "2026-07-01T10:00:10.000Z", isSidechain: true, message: { role: "assistant", model: "claude-opus-5", usage: {}, content: [{ type: "text", text: "subagent" }] } }),
        ]),
      },
    }),
  );

  assert.equal(plain.engagement.workingSeconds, 30);
  assert.equal(
    withSidechain.engagement.workingSeconds,
    30,
    "a sub-agent's own rows already show up as the main thread's tool gap",
  );
});

test("longest missions drop harness noise and bare approvals", async () => {
  const turn = (ts: string, opening: string, endTs: string) => [
    line({ type: "user", timestamp: ts, message: { role: "user", content: opening } }),
    line({ type: "assistant", timestamp: endTs, message: { role: "assistant", model: "claude-opus-5", usage: {}, content: [{ type: "text", text: "ok" }] } }),
  ];

  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        ...turn("2026-07-01T10:00:00.000Z", "y", "2026-07-01T10:01:00.000Z"),
        ...turn("2026-07-01T11:00:00.000Z", "<task-notification>something</task-notification>", "2026-07-01T11:02:00.000Z"),
        ...turn("2026-07-01T12:00:00.000Z", "Caveat: injected by the harness", "2026-07-01T12:03:00.000Z"),
        ...turn("2026-07-01T13:00:00.000Z", "rework the pagination cursor", "2026-07-01T13:00:20.000Z"),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  assert.deepEqual(
    m.topMissions.map((x) => x.opening),
    ["rework the pagination cursor"],
    "bare approvals, harness tags and Caveat: injections are not missions",
  );
  assert.equal(
    m.topMissions[0].file,
    path.join(logDir, PROJ, "s1.jsonl"),
    "a mission must carry its transcript's absolute path, for linking into #/session",
  );
});

test("scaffold directories are counted but never read", async () => {
  const logDir = await corpus({
    [PROJ]: { "s1.jsonl": [line({ type: "assistant", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "assistant", model: "claude-opus-5", usage: { input_tokens: 1_000_000 }, content: [{ type: "text", text: "real" }] } })] },
    "-private-var-folders-tmp-scratch": { "s1.jsonl": [line({ type: "assistant", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "assistant", model: "claude-opus-5", usage: { input_tokens: 9_000_000 }, content: [{ type: "text", text: "throwaway" }] } })] },
    "-Users-me-Projects-app-claude-worktrees-wip": { "s1.jsonl": [line({ type: "assistant", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "assistant", model: "claude-opus-5", usage: { input_tokens: 9_000_000 }, content: [{ type: "text", text: "worktree" }] } })] },
  });

  const m = await buildMetrics(logDir);
  assert.equal(m.totals.humanProjects, 1);
  assert.equal(m.totals.scaffoldProjects, 2);
  assert.equal(m.totals.tokIn, 1_000_000, "scaffold tokens must not reach the totals");
});

test("per-file aggregates are memoized on mtime+size and invalidated on growth", async () => {
  clearMetricsCache();
  clearMetricsFileCache();
  const spend = (tokens: number) =>
    line({
      type: "assistant",
      timestamp: "2026-07-01T10:00:00.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5",
        usage: { input_tokens: tokens },
        content: [{ type: "text", text: "x" }],
      },
    });

  const logDir = await corpus({ [PROJ]: { "s1.jsonl": [spend(1_000_000)] } });
  const file = path.join(logDir, PROJ, "s1.jsonl");
  // Pin a whole-ms mtime before each scan: the filesystem may keep sub-ms
  // precision, so "restore the original stat mtime" would not round-trip.
  const pinned = new Date(1700000000000);
  await utimes(file, pinned, pinned);

  const first = await buildMetrics(logDir);
  assert.equal(first.totals.tokIn, 1_000_000);

  // Same byte length, same pinned mtime, different token count: the memoized
  // aggregate must be served, proving the bytes were not re-read. (Real
  // transcripts are append-only, so this swap can't happen outside a test.)
  assert.equal(spend(2_000_000).length, spend(1_000_000).length, "rewrite must not change the size");
  await writeFile(file, spend(2_000_000));
  await utimes(file, pinned, pinned);
  clearMetricsCache(); // the whole-result TTL memo would otherwise mask the file memo
  const second = await buildMetrics(logDir);
  assert.equal(second.totals.tokIn, 1_000_000, "unchanged mtime+size must serve the memoized aggregate");

  // Growth changes size (and mtime): the entry is stale and the file is
  // re-read in full — the swapped 2M line AND the appended 500k line count.
  await appendFile(file, "\n" + spend(500_000));
  clearMetricsCache();
  const third = await buildMetrics(logDir);
  assert.equal(third.totals.tokIn, 2_500_000, "growth must invalidate and re-read the whole file");
});

test("an unreadable log dir yields empty metrics rather than throwing", async () => {
  const m = await buildMetrics(path.join(os.tmpdir(), "ccl-does-not-exist-abc123"));
  assert.equal(m.totals.sessions, 0);
  assert.equal(m.agents.total, 0);
  assert.equal(m.span.days, 0);
});

test("projects are named from the repo crawl, not by decoding, outside ~/Projects", async () => {
  // The regression this pins: a repo root not named `Projects` used to fall back
  // to decoding the directory name and taking its basename, so every hyphenated
  // repo lost everything before its last dash — `mapkit-demo` rendered `demo`.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "ccl-code-"));
  for (const repo of ["mapkit-demo", "ferry-scheduler"]) {
    await mkdir(path.join(repoRoot, repo), { recursive: true });
  }
  const enc = (p: string) => path.resolve(p).split(path.sep).join("-");
  const spend = (tokens: number) =>
    line({
      type: "assistant",
      timestamp: "2026-07-01T10:00:00.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-5",
        usage: { input_tokens: tokens },
        content: [{ type: "text", text: "work" }],
      },
    });

  const logDir = await corpus({
    [enc(path.join(repoRoot, "mapkit-demo"))]: { "s1.jsonl": [spend(2_000_000)] },
    [enc(path.join(repoRoot, "ferry-scheduler"))]: { "s1.jsonl": [spend(1_000_000)] },
  });

  const m = await buildMetrics(logDir, repoRoot);
  const named = m.topByCost.map((p) => p.name);
  assert.deepEqual(named, ["mapkit-demo", "ferry-scheduler"]);
  assert.ok(!named.includes("demo"), "must not truncate at the last dash");
  assert.deepEqual(
    m.topByCost.map((p) => p.repoPath),
    [path.join(repoRoot, "mapkit-demo"), path.join(repoRoot, "ferry-scheduler")],
    "a crawled match must carry the repo's real path, for linking into #/repo",
  );
});

test("without a repo root, names degrade to verbose but never truncate", async () => {
  // /api/metrics accepts repoRoot optionally, so an older client still gets a
  // name — just a coarser one. What it must never get is half a name.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "ccl-code-"));
  const enc = (p: string) => path.resolve(p).split(path.sep).join("-");
  const logDir = await corpus({
    [enc(path.join(repoRoot, "mapkit-demo"))]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-07-01T10:00:00.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5",
            usage: { input_tokens: 1_000_000 },
            content: [{ type: "text", text: "work" }],
          },
        }),
      ],
    },
  });

  const p = (await buildMetrics(logDir)).topByCost[0];
  assert.ok(p.name.endsWith("mapkit-demo"), `expected the full repo name in ${p.name}`);
  assert.notEqual(p.name, "demo");
  assert.equal(p.repoPath, null, "no crawl means no match — the row must not invent a link target");
});

// ── isScaffold — what counts as a throwaway dir ──
// The rule is deliberately narrow and location-based. It once carried two
// hardcoded project names, which both leaked a private repo name into a public
// file and made the policy unpredictable; these pin the replacement.

test("agent worktrees and a realpath'd macOS $TMPDIR are scaffold", () => {
  assert.equal(isScaffold("-private-var-folders-8q-abc-T-ccl-run"), true);
  assert.equal(isScaffold("-Users-me-Projects-claude-worktrees-feature-x"), true);
});

test("/tmp is not scaffold — `npm run demo` hosts its corpus there", () => {
  // On macOS /tmp realpaths to /private/tmp, so a clone under /tmp encodes this
  // way. Excluding it silently dropped most of the demo corpus.
  assert.equal(isScaffold("-private-tmp-demo-operator-code-mapkit-demo"), false);
  assert.equal(isScaffold("-private-tmp-ccl-clone-fixtures-repos-lint-bot"), false);
});

test("an ordinary repo is never scaffold", () => {
  assert.equal(isScaffold("-Users-me-Projects-mapkit-demo"), false);
  assert.equal(isScaffold("-Users-me-code-ferry-scheduler"), false);
});

test("a corpus hosted under the system temp dir still counts", () => {
  // node:test builds its fixtures here; excluding it would zero out the suite.
  assert.equal(isScaffold("-var-folders-8q-kzwzt-T-ccl-metrics-abc123"), false);
  assert.equal(isScaffold("-tmp-demo-operator-projects"), false);
});

test("Fable 5.2 prices at its own $8/$40 rate, not the fable family's", async () => {
  const logDir = await corpus({
    [PROJ]: {
      "s1.jsonl": [
        line({
          type: "assistant",
          timestamp: "2026-11-16T10:00:00.000Z",
          message: {
            role: "assistant",
            id: "msg_fable52",
            model: "claude-fable-5-2",
            usage: {
              input_tokens: 1_000_000,
              output_tokens: 100_000,
              cache_creation_input_tokens: 200_000,
              cache_creation: { ephemeral_5m_input_tokens: 100_000, ephemeral_1h_input_tokens: 100_000 },
              cache_read_input_tokens: 10_000_000,
            },
            content: [{ type: "text", text: "x" }],
          },
        }),
      ],
    },
  });

  const m = await buildMetrics(logDir);
  // 1M*8 + 100k*40 + 100k*10 (5-minute) + 100k*16 (1-hour) + 10M*0.2, all per 1M tokens.
  assert.equal(m.totals.cost, 16.6);
});
