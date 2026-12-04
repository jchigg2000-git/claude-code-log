import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

import { handleApi } from "../server/api.ts";

function req(url: string, host?: string, method = "GET"): IncomingMessage {
  return { url, method, headers: host === undefined ? {} : { host } } as unknown as IncomingMessage;
}

/** Capture status, headers and JSON body the way handleApi's send() writes them. */
function res(): {
  res: ServerResponse;
  status: () => number;
  body: () => unknown;
  header: (name: string) => string | undefined;
} {
  let status = 0;
  let raw = "";
  const headers = new Map<string, string>();
  const stub = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    end(chunk: string) {
      raw = chunk;
    },
    set statusCode(code: number) {
      status = code;
    },
  };
  return {
    res: stub as unknown as ServerResponse,
    status: () => status,
    body: () => JSON.parse(raw),
    header: (name) => headers.get(name.toLowerCase()),
  };
}

test("loopback hosts pass the gate", async () => {
  for (const host of ["127.0.0.1:5189", "localhost:5189", "[::1]:5189", "127.0.0.1"]) {
    const r = res();
    assert.equal(await handleApi(req("/api/health", host), r.res), true);
    assert.equal(r.status(), 200, `host ${host} should be allowed`);
    assert.deepEqual(r.body(), { ok: true });
  }
});

test("cross-host and hostless requests are rejected with 403", async () => {
  for (const host of ["evil.example.com:5189", "192.168.1.20:5189", "localhost.attacker.dev", undefined]) {
    const r = res();
    assert.equal(await handleApi(req("/api/health", host), r.res), true);
    assert.equal(r.status(), 403, `host ${String(host)} should be rejected`);
  }
});

test("non-/api paths are left for the dev server regardless of host", async () => {
  const r = res();
  assert.equal(await handleApi(req("/", "evil.example.com"), r.res), false);
  assert.equal(r.status(), 0, "no response should have been written");
});

test("write verbs get 405 with an Allow header — the API is read-only", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const r = res();
    assert.equal(await handleApi(req("/api/health", "127.0.0.1:5189", method), r.res), true);
    assert.equal(r.status(), 405, `${method} should be rejected`);
    assert.equal(r.header("Allow"), "GET, HEAD");
  }
});

test("responses carry X-Content-Type-Options: nosniff", async () => {
  const r = res();
  await handleApi(req("/api/health", "127.0.0.1:5189"), r.res);
  assert.equal(r.header("X-Content-Type-Options"), "nosniff");
});

// ── /api/session caps ────────────────────────────────────────────────────────

interface SessionBody {
  file: string;
  events: { text: string }[];
  totalEvents: number;
  truncated: boolean;
  sizeBytes: number;
  readBytes: number;
}

/** A 7-event fixture transcript in a dir the containment layer will accept. */
async function sessionFixture(): Promise<{ logDir: string; file: string }> {
  const logDir = await mkdtemp(path.join(os.tmpdir(), "ccl-api-"));
  // os.tmpdir() sits outside $HOME on macOS; allowedRoots() re-reads this env
  // var per request, so adding the fixture root here is enough.
  process.env.CLAUDE_CODE_LOG_ROOTS = logDir;
  const file = path.join(logDir, "sess.jsonl");
  const lines: string[] = [];
  for (let i = 1; i <= 7; i++) {
    lines.push(JSON.stringify({ type: "user", message: { role: "user", content: `prompt ${i}` } }));
  }
  await writeFile(file, lines.join("\n"));
  return { logDir, file };
}

function sessionUrl(logDir: string, file: string, limit?: string): string {
  const params = new URLSearchParams({ logDir, file });
  if (limit !== undefined) params.set("limit", limit);
  return `/api/session?${params.toString()}`;
}

test("/api/session returns the capped payload shape, un-truncated for a small file", async () => {
  const { logDir, file } = await sessionFixture();
  const r = res();
  await handleApi(req(sessionUrl(logDir, file), "127.0.0.1:5189"), r.res);
  assert.equal(r.status(), 200);
  const body = r.body() as SessionBody;
  assert.equal(body.truncated, false);
  assert.equal(body.totalEvents, 7);
  assert.equal(body.events.length, 7);
  assert.equal(body.readBytes, body.sizeBytes);
  assert.ok(body.sizeBytes > 0);
});

test("/api/session limit truncates events but reports the honest total", async () => {
  const { logDir, file } = await sessionFixture();
  const r = res();
  await handleApi(req(sessionUrl(logDir, file, "3"), "127.0.0.1:5189"), r.res);
  assert.equal(r.status(), 200);
  const body = r.body() as SessionBody;
  assert.equal(body.truncated, true);
  assert.equal(body.totalEvents, 7);
  assert.deepEqual(
    body.events.map((e) => e.text),
    ["prompt 1", "prompt 2", "prompt 3"],
    "the head of the timeline, in order",
  );
});

test("/api/session clamps limit like /api/journey's days: junk falls back to the cap", async () => {
  const { logDir, file } = await sessionFixture();
  // Junk and out-of-range values fall back to the default cap (which this tiny
  // file never reaches), and an over-cap ask is clamped down, not honoured up.
  for (const limit of ["0", "-5", "junk", "999999999"]) {
    const r = res();
    await handleApi(req(sessionUrl(logDir, file, limit), "127.0.0.1:5189"), r.res);
    assert.equal(r.status(), 200, `limit=${limit}`);
    const body = r.body() as SessionBody;
    assert.equal(body.events.length, 7, `limit=${limit} should fall back to the cap`);
    assert.equal(body.truncated, false);
  }
});

test("regression: CLAUDE_CODE_LOG_EXCLUDE can't be bypassed by case, symlinks, logDir placement or URL encoding", async () => {
  // Made-up names only. Pattern `secretproj`; the excluded project's files are
  // reached every way the foreman's review found, plus the scanners' own paths.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ccl-excl-")));
  const logDir = path.join(root, "projects");
  const repoRoot = path.join(root, "code");
  const keep = path.join(logDir, "-Users-me-Projects-demo");
  const hide = path.join(logDir, "-Users-me-Projects-secretproj");
  await mkdir(keep, { recursive: true });
  await mkdir(path.join(hide, "sub"), { recursive: true });
  await mkdir(path.join(repoRoot, "secretproj"), { recursive: true });
  await mkdir(path.join(repoRoot, "demo"), { recursive: true });
  const transcript = (word: string) =>
    [
      JSON.stringify({ type: "user", timestamp: "2026-07-01T10:00:00.000Z", message: { role: "user", content: `find the ${word}` } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-07-01T10:00:05.000Z", message: { id: `m-${word}`, role: "assistant", model: "claude-opus-5", usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "text", text: `zebra ${word}` }] } }),
    ].join("\n");
  await writeFile(path.join(keep, "s1.jsonl"), transcript("kept"));
  const hidden = path.join(hide, "s2.jsonl");
  await writeFile(hidden, transcript("hidden"));
  await writeFile(path.join(hide, "sub", "s3.jsonl"), transcript("hidden-sub"));
  // A file symlink inside a KEPT project, a directory symlink with an innocent
  // name as a sibling project, a root symlink, and a repo symlink — all into the
  // excluded project.
  await symlink(hidden, path.join(keep, "link.jsonl"));
  await symlink(hide, path.join(logDir, "-Users-me-Projects-alias"));
  await symlink(hide, path.join(root, "innocent"));
  await symlink(path.join(repoRoot, "secretproj"), path.join(repoRoot, "alias-repo"));
  // A real subagent transcript in the kept project whose .meta.json is a
  // symlink into the excluded one; broken symlinks (file and dir) into it; and
  // an excluded project whose folder name is stored decomposed (NFD).
  const sub = path.join(keep, "sid9", "subagents");
  await mkdir(sub, { recursive: true });
  await writeFile(path.join(sub, "agent-z.jsonl"), transcript("sub"));
  await writeFile(path.join(hide, "agent.meta.json"), JSON.stringify({ agentType: "LeakedAgentType" }));
  await symlink(path.join(hide, "agent.meta.json"), path.join(sub, "agent-z.meta.json"));
  await symlink(path.join(hide, "missing.jsonl"), path.join(keep, "broken.jsonl"));
  await symlink(path.join(hide, "gone"), path.join(logDir, "-Users-me-Projects-ghost"));
  const nfd = path.join(logDir, "-Users-me-Projects-cafe\u0301-notes");
  await mkdir(nfd, { recursive: true });
  await writeFile(path.join(nfd, "s4.jsonl"), transcript("nfd"));
  const now = Date.now();
  await writeFile(
    path.join(root, "history.jsonl"),
    [
      JSON.stringify({ display: "work on the demo", timestamp: now - 1000, project: "/Users/me/Projects/demo", sessionId: "s1" }),
      JSON.stringify({ display: "work on the secret", timestamp: now, project: "/Users/me/Projects/SecretProj", sessionId: "s2" }),
    ].join("\n"),
  );

  const prevRoots = process.env.CLAUDE_CODE_LOG_ROOTS;
  const prevExcl = process.env.CLAUDE_CODE_LOG_EXCLUDE;
  process.env.CLAUDE_CODE_LOG_ROOTS = root;
  process.env.CLAUDE_CODE_LOG_EXCLUDE = "SecretProj, Caf\u00e9"; // case and Unicode form must not matter
  const call = async (url: string) => {
    const r = res();
    await handleApi(req(url, "127.0.0.1:5189"), r.res);
    return { status: r.status(), body: r.body() as Record<string, unknown> };
  };
  const q = (route: string, params: Record<string, string>) => call(`${route}?${new URLSearchParams(params)}`);
  /** Every character percent-encoded, `times` deep. */
  const pct = (s: string, times: number): string => {
    let out = [...s].map((c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    for (let i = 1; i < times; i++) out = out.replace(/%/g, "%25");
    return out;
  };
  const rawSession = (word: string) =>
    `/api/session?logDir=${encodeURIComponent(logDir)}&file=${encodeURIComponent(logDir + "/-Users-me-Projects-")}${word}${encodeURIComponent("/s2.jsonl")}`;

  // Requests that must be refused outright.
  const refused: [string, () => ReturnType<typeof call>][] = [
    ["session, direct", () => q("/api/session", { logDir, file: hidden })],
    ["session, upper-case dir", () => q("/api/session", { logDir, file: path.join(logDir, "-Users-me-Projects-SECRETPROJ", "s2.jsonl") })],
    ["session, file symlink in a kept project", () => q("/api/session", { logDir, file: path.join(keep, "link.jsonl") })],
    ["session, directory symlink", () => q("/api/session", { logDir, file: path.join(logDir, "-Users-me-Projects-alias", "s2.jsonl") })],
    ["session, URL-encoded once", () => call(rawSession(pct("secretproj", 1)))],
    ["session, URL-encoded twice", () => call(rawSession(pct("secretproj", 2)))],
    ["spend, logDir at the excluded project", () => q("/api/spend", { logDir: hide })],
    ["metrics, logDir inside the excluded project", () => q("/api/metrics", { logDir: path.join(hide, "sub") })],
    ["search, logDir upper-cased", () => q("/api/search", { logDir: hide.toUpperCase().replace(root.toUpperCase(), root), q: "zebra" })],
    ["spend, logDir via a symlink", () => q("/api/spend", { logDir: path.join(root, "innocent") })],
    ["repo, direct", () => q("/api/repo", { logDir, repoRoot, path: path.join(repoRoot, "secretproj") })],
    ["repo, upper-case", () => q("/api/repo", { logDir, repoRoot, path: path.join(repoRoot, "SECRETPROJ") })],
    ["session, broken file symlink", () => q("/api/session", { logDir, file: path.join(keep, "broken.jsonl") })],
    ["session, broken directory symlink", () => q("/api/session", { logDir, file: path.join(logDir, "-Users-me-Projects-ghost", "s.jsonl") })],
    ["session, NFD folder vs NFC term", () => q("/api/session", { logDir, file: path.join(nfd, "s4.jsonl") })],
    ["repo, symlink", () => q("/api/repo", { logDir, repoRoot, path: path.join(repoRoot, "alias-repo") })],
  ];
  try {
    for (const [name, run] of refused) {
      const { status, body } = await run();
      assert.equal(status, 404, `${name}: expected 404, got ${status} ${JSON.stringify(body).slice(0, 120)}`);
    }

    // Scans over the healthy logDir see the kept project only — never the
    // file symlink, the directory symlink or the history entry.
    const scans: [string, Record<string, string>, (b: Record<string, unknown>) => void][] = [
      ["/api/overview", { repoRoot }, (b) => assert.ok(!/secretproj|alias|ghost|caf/i.test(JSON.stringify(b)))],
      ["/api/metrics", {}, (b) => assert.equal((b.totals as { sessions: number }).sessions, 1)],
      ["/api/spend", {}, (b) => {
        assert.equal((b.totals as { messages: number }).messages, 2, "s1 + the real subagent transcript");
        assert.ok(!/LeakedAgentType|nfd|hidden/.test(JSON.stringify(b)), "no excluded meta or transcript");
      }],
      ["/api/search", { q: "zebra" }, (b) => assert.equal(b.sessionsSearched, 1)],
      ["/api/words", {}, (b) => assert.ok(!/secretproj|hidden/i.test(JSON.stringify(b)))],
      ["/api/journey", { fresh: "1" }, (b) => assert.deepEqual((b.nodes as { name: string }[]).map((n) => n.name), ["demo"])],
    ];
    for (const [route, params, check] of scans) {
      const { status, body } = await q(route, { logDir, ...params });
      assert.equal(status, 200, route);
      check(body);
    }
  } finally {
    if (prevRoots === undefined) delete process.env.CLAUDE_CODE_LOG_ROOTS;
    else process.env.CLAUDE_CODE_LOG_ROOTS = prevRoots;
    if (prevExcl === undefined) delete process.env.CLAUDE_CODE_LOG_EXCLUDE;
    else process.env.CLAUDE_CODE_LOG_EXCLUDE = prevExcl;
  }
});

test("/api/session still refuses a file outside the log location", async () => {
  const { logDir } = await sessionFixture();
  const r = res();
  await handleApi(req(sessionUrl(logDir, "/etc/passwd.jsonl"), "127.0.0.1:5189"), r.res);
  assert.equal(r.status(), 400);
});
