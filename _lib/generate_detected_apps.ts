// Regenerates the literal blocks in gatus/detect_apps.ts and homepage/detect_apps.ts from the
// single source of truth in detected_apps_catalog.ts. Run after editing that file:
//   bun _lib/generate_detected_apps.ts
// Each target is regenerated independently and skipped if its file isn't present on this branch
// (gatus/homepage were developed on separate branches before either reached staging). Once both
// exist together, detected_apps_sync.test.ts fails if either ever drifts from what this produces.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { DETECTED_APPS, type DetectedAppEntry } from "./detected_apps_catalog";

const GATUS_PATH = "gatus/detect_apps.ts";
const HOMEPAGE_PATH = "homepage/detect_apps.ts";

function startMarker(name: string): string {
  return `// --- generated:${name}:start (from _lib/detected_apps_catalog.ts via \`bun _lib/generate_detected_apps.ts\` - do not hand-edit) ---`;
}
function endMarker(name: string): string {
  return `// --- generated:${name}:end ---`;
}

/** Replaces everything between a block's markers, keeping the markers and everything outside them. */
export function spliceGenerated(source: string, name: string, body: string): string {
  const start = startMarker(name);
  const end = endMarker(name);
  const startIdx = source.indexOf(start);
  const endIdx = source.indexOf(end);
  if (startIdx === -1 || endIdx === -1) throw new Error(`Markers for "${name}" not found in target file`);
  const before = source.slice(0, startIdx + start.length);
  const after = source.slice(endIdx);
  return `${before}\n${body}\n${after}`;
}

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function renderGatusCandidates(entries: DetectedAppEntry[]): string {
  const lines = entries.map((e) => `  ["${e.id}", "${esc(e.name)}"],`);
  return `const CANDIDATES: [id: string, name: string][] = [\n${lines.join("\n")}\n];`;
}

export function renderGatusTcpCandidates(entries: DetectedAppEntry[]): string {
  const ids = entries.filter((e) => e.protocol === "tcp").map((e) => `"${e.id}"`);
  return `const TCP_CANDIDATES = new Set([${ids.join(", ")}]);`;
}

export function renderGatusCategory(entries: DetectedAppEntry[]): string {
  const lines = entries.map((e) => `  "${e.id}": "${esc(e.category)}",`);
  return `const CATEGORY: Record<string, string> = {\n${lines.join("\n")}\n};`;
}

export function renderHomepageCandidates(entries: DetectedAppEntry[]): string {
  const lines = entries.map((e) => `  ["${e.id}", "${esc(e.name)}"],`);
  return `const CANDIDATES: [id: string, name: string][] = [\n${lines.join("\n")}\n];`;
}

export function renderHomepageNonHttp(entries: DetectedAppEntry[]): string {
  const ids = entries.filter((e) => e.protocol !== "http").map((e) => `"${e.id}"`);
  return `const NON_HTTP = new Set([${ids.join(", ")}]);`;
}

export function renderHomepageCategory(entries: DetectedAppEntry[]): string {
  const lines = entries.map((e) => `  "${e.id}": "${esc(e.category)}",`);
  return `const CATEGORY: Record<string, string> = {\n${lines.join("\n")}\n};`;
}

export function renderHomepageDescription(entries: DetectedAppEntry[]): string {
  const lines = entries.map((e) => `  "${e.id}": "${esc(e.description)}",`);
  return `const DESCRIPTION: Record<string, string> = {\n${lines.join("\n")}\n};`;
}

export function regenerateGatus(entries: DetectedAppEntry[], source: string): string {
  let gatus = source;
  gatus = spliceGenerated(gatus, "candidates", renderGatusCandidates(entries));
  gatus = spliceGenerated(gatus, "tcp-candidates", renderGatusTcpCandidates(entries));
  gatus = spliceGenerated(gatus, "category", renderGatusCategory(entries));
  return gatus;
}

export function regenerateHomepage(entries: DetectedAppEntry[], source: string): string {
  let homepage = source;
  homepage = spliceGenerated(homepage, "candidates", renderHomepageCandidates(entries));
  homepage = spliceGenerated(homepage, "non-http", renderHomepageNonHttp(entries));
  homepage = spliceGenerated(homepage, "category", renderHomepageCategory(entries));
  homepage = spliceGenerated(homepage, "description", renderHomepageDescription(entries));
  return homepage;
}

/** Convenience for callers (the sync test) that have both files and want both outputs at once. */
export function regenerate(entries: DetectedAppEntry[], gatusSource: string, homepageSource: string) {
  return { gatus: regenerateGatus(entries, gatusSource), homepage: regenerateHomepage(entries, homepageSource) };
}

if (import.meta.main) {
  let touched = 0;
  if (existsSync(GATUS_PATH)) {
    writeFileSync(GATUS_PATH, regenerateGatus(DETECTED_APPS, readFileSync(GATUS_PATH, "utf-8")));
    console.log(`Regenerated ${GATUS_PATH}`);
    touched++;
  }
  if (existsSync(HOMEPAGE_PATH)) {
    writeFileSync(HOMEPAGE_PATH, regenerateHomepage(DETECTED_APPS, readFileSync(HOMEPAGE_PATH, "utf-8")));
    console.log(`Regenerated ${HOMEPAGE_PATH}`);
    touched++;
  }
  if (touched === 0) {
    console.error(`Neither ${GATUS_PATH} nor ${HOMEPAGE_PATH} exists on this branch - nothing to regenerate.`);
    process.exit(1);
  }
  console.log(`Done, from ${DETECTED_APPS.length} catalog entries.`);
}
