import type { Register, SessionRateLimit } from 'claude-code'

// Writes Claude's rate-limit windows to ~/.claude/usage-status.json from any
// session, desktop and web app included. The statusline script only runs in the
// CLI, so without this the router saw a stale Claude meter and always drove Codex.
// Same file format and merge rules as scripts/claude-statusline.mjs.

type Window = { used_percentage?: number; resets_at?: number }
type Cache = { rate_limits?: Record<string, Window>; ts?: number; [key: string]: unknown }

// Within one reset window usage only rises, so keep the higher percent; an older
// resets_at is a stale previous-window reading and loses to the cache wholesale.
// Cached windows the reading does not mention, and other top-level keys, survive.
export function merge(cached: Cache | null, limits: SessionRateLimit[], now: number): Cache {
  const merged: Record<string, Window> = { ...cached?.rate_limits }

  for (const limit of limits) {
    const incoming: Window = {
      used_percentage: limit.percentUsed,
      resets_at: limit.resetsAt === undefined ? undefined : Date.parse(limit.resetsAt) / 1000,
    }
    const prior = merged[limit.kind]

    if (prior?.resets_at !== undefined && incoming.resets_at !== undefined) {
      if (prior.resets_at > incoming.resets_at) continue
      if (prior.resets_at === incoming.resets_at && (prior.used_percentage ?? 0) > (incoming.used_percentage ?? 0)) continue
    }
    merged[limit.kind] = incoming
  }

  return { ...cached, ts: Math.floor(now / 1000), rate_limits: merged }
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) {
      try {
        const path = `${await $.env.get('HOME')}/.claude/usage-status.json`
        let cached: Cache | null = null
        try {
          cached = JSON.parse(await $.fs.read(path))
        } catch {
          // No readable cache: nothing to merge against.
        }
        await $.fs.write(path, JSON.stringify(merge(cached, e.rateLimits, Date.now())))
      } catch {
        // Usage reporting must never interrupt the session.
      }
    }
    return next(e)
  })
}
