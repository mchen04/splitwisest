import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const legacy = new RegExp(["Split", "[Ww]isest"].join(""));
const textFiles = /\.(ts|tsx|js|mjs|cjs|json|md|css|html|sql|yml|yaml|txt|svg)$/;
const skipped = new Set([".git", "node_modules", ".next", "coverage", ".migration-snapshots", ".vercel", "test-results"]);

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".claude" && entry.name !== ".github") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skipped.has(entry.name)) walk(full, found);
    } else if (entry.isFile() && textFiles.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

describe("brand", () => {
  it("keeps the legacy product name out of every repository text file", () => {
    const hits = walk(root)
      .filter((file) => legacy.test(readFileSync(file, "utf8")))
      .map((file) => relative(root, file))
      .sort();
    expect(hits).toEqual([]);
  });

  it("names the app in the package and the web manifest", () => {
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name).toBe("splitsies");
    const manifest = JSON.parse(readFileSync(join(root, "public/manifest.json"), "utf8"));
    expect(manifest.name).toBe("Splitsies");
    expect(manifest.short_name).toBe("Splitsies");
    expect(manifest.description).toBe("Track shared expenses with your friends.");
  });
});
