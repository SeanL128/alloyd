import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterConfig } from "./config.ts";
import { alloydHome } from "./jobs.ts";

export type CodexModel = { slug: string; visibility?: string; upgrade?: unknown };

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CALIBRATION_MAX_DAYS = 90;

// Pure: warnings for bands whose Codex model is gone or legacy, and for a
// calibration date older than 90 days. `models` undefined = list unavailable.
export function stalenessWarnings(config: RouterConfig, models: CodexModel[] | undefined, now = Date.now()): string[] {
  const warnings: string[] = [];
  if (models) {
    for (const band of config.bands) {
      const slug = band.models.codex;
      if (!slug) continue;
      const model = models.find((candidate) => candidate.slug === slug);
      if (!model) warnings.push(`band ${band.name}: codex model ${slug} is not in \`codex debug models\``);
      else if (model.upgrade || model.visibility === "hide") warnings.push(`band ${band.name}: codex model ${slug} is legacy (hidden or has an upgrade); recalibrate`);
    }
  }
  if (config.calibrated) {
    const days = Math.floor((now - Date.parse(config.calibrated)) / 86_400_000);
    if (days > CALIBRATION_MAX_DAYS) warnings.push(`config calibrated ${days} days ago (${config.calibrated}); run the config-setup skill`);
  }
  return warnings;
}

function cachePath(): string {
  return join(alloydHome(), "models-cache.json");
}

// `codex debug models` prints ~800 KB, so keep only slug/visibility/upgrade and
// cache for a day. Any failure returns undefined: staleness never blocks work.
export async function loadCodexModels(now = Date.now()): Promise<CodexModel[] | undefined> {
  try {
    const cached = JSON.parse(readFileSync(cachePath(), "utf8")) as { at: number; models: CodexModel[] };
    if (now - cached.at < CACHE_TTL_MS) return cached.models;
  } catch {
    // No cache yet.
  }
  const stdout = await new Promise<string | undefined>((resolve) => {
    execFile("codex", ["debug", "models"], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }, (error, out) => {
      resolve(error ? undefined : out);
    });
  });
  if (!stdout) return undefined;
  try {
    const parsed = JSON.parse(stdout) as { models?: CodexModel[] };
    const models = (parsed.models ?? []).map(({ slug, visibility, upgrade }) => ({ slug, visibility, upgrade: upgrade ?? undefined }));
    mkdirSync(alloydHome(), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify({ at: now, models }));
    return models;
  } catch {
    return undefined;
  }
}
