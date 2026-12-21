import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

test("source and prompts contain no U+00B7 separators", () => {
  const hits: string[] = [];
  for (const dir of ["apps/web/src", "apps/server/src", "prompts"]) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      if (readFileSync(file, "utf8").includes("\u00b7")) hits.push(file);
    }
  }
  assert.deepEqual(hits, []);
});
