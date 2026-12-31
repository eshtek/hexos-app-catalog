// Writes front.conf, with each panel's own part, and front.js into the `web` service of Pelican and Pterodactyl: `bun game-panels/embed.ts`.
// A box gets only the script, so each carries its own copy, without the comments.
import { readFileSync, writeFileSync } from "node:fs";

export const PANELS = ["pelican", "pterodactyl"] as const;

const read = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

/** front.conf as the app's script carries it. */
export function frontConf(app: (typeof PANELS)[number]): string {
  const lines = read("front.conf").replace(/^PANEL_LOCATION$/m, () => read(`${app}.conf`)).split("\n");
  return `${lines.filter((line) => line.trim() && !line.trim().startsWith("#")).join("\n")}\n`;
}

/** front.js as both scripts carry it. */
export function frontJs(): string {
  return `${read("front.js").split("\n").filter((line) => line.trim() && !line.startsWith("//")).join("\n")}\n`;
}

if (import.meta.main) {
  for (const app of PANELS) {
    const file = new URL(`../${app}.json`, import.meta.url);
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text
        .replace(/"front_conf": ".*"/, () => `"front_conf": ${JSON.stringify(frontConf(app))}`)
        .replace(/"front_js": ".*"/, () => `"front_js": ${JSON.stringify(frontJs())}`),
    );
  }
}
