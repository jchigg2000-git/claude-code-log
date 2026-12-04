import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Structural guard for CLAUDE_CODE_LOG_EXCLUDE: server/exclude.ts is the only
 * server module allowed to read the filesystem. Every other module must read
 * through its readFileChecked / readdirChecked / openChecked, which refuse an
 * excluded path. A new direct read anywhere else fails this test.
 *
 * Allowed from node:fs elsewhere: metadata only (stat, lstat, realpath) and
 * type-only imports.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "server");
const ALLOWED = new Set(["stat", "lstat", "realpath"]);
const FS_MODULE = /^(node:)?fs(\/promises)?$/;

test("no server module except exclude.ts reads the filesystem directly", async () => {
  const files = (await readdir(SERVER)).filter((f) => f.endsWith(".ts") && f !== "exclude.ts");
  assert.ok(files.length > 5, "found the server modules");
  const problems: string[] = [];
  for (const f of files) {
    const src = await readFile(path.join(SERVER, f), "utf8");
    // Static imports: `import { a, b as c } from "node:fs/promises"`, default or namespace.
    for (const m of src.matchAll(/^\s*import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/gm)) {
      if (!FS_MODULE.test(m[3]) || m[1]) continue;
      const clause = m[2].trim();
      const named = /^\{([^}]*)\}$/.exec(clause);
      if (!named) {
        problems.push(`${f}: default/namespace import of ${m[3]}`);
        continue;
      }
      for (const part of named[1].split(",").map((s) => s.trim()).filter(Boolean)) {
        if (part.startsWith("type ")) continue;
        const name = part.split(/\s+as\s+/)[0].trim();
        if (!ALLOWED.has(name)) problems.push(`${f}: imports ${name} from ${m[3]}`);
      }
    }
    // Dynamic import / require of fs.
    for (const m of src.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      if (FS_MODULE.test(m[1])) problems.push(`${f}: dynamic import of ${m[1]}`);
    }
  }
  assert.deepEqual(problems, [], "read through server/exclude.ts's checked helpers instead");
});
