import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseClaudeUsage,
  applyRefusal,
  parseCodexRefusal,
  parseCodexUsage,
  isStale,
  chooseDriver,
  type VendorUsage,
} from "./usage.ts";

// Real shape captured from ~/.claude/usage-status.json
const CLAUDE_JSON = JSON.stringify({
  rate_limits: {
    five_hour: { used_percentage: 13, resets_at: 1784084400 },
    seven_day: { used_percentage: 54, resets_at: 1784458800 },
  },
  ts: 1784083558.406663,
});

// Real shape: newest rollout-*.jsonl, mixed event lines, last one carries rate_limits
const CODEX_JSONL = [
  JSON.stringify({ timestamp: "2026-07-14T20:00:00.000Z", type: "message", payload: { text: "hi" } }),
  JSON.stringify({
    timestamp: "2026-07-14T21:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 90, window_minutes: 10080, resets_at: 1784666274 }, plan_type: "plus" },
    },
  }),
  // newest rate_limits line — this is the one that should win
  JSON.stringify({
    timestamp: "2026-07-14T21:20:59.260Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 7, window_minutes: 10080, resets_at: 1784666274 }, plan_type: "plus" },
    },
  }),
  "", // trailing blank line, must not crash
].join("\n");

test("parseClaudeUsage extracts both windows and freshness ts", () => {
  const u = parseClaudeUsage(CLAUDE_JSON);
  assert.equal(u.vendor, "claude");
  assert.equal(u.freshnessTs, 1784083558.406663);
  assert.deepEqual(
    u.windows.map((w) => w.usedPercent).sort((a, b) => a - b),
    [13, 54],
  );
});

test("parseCodexUsage takes the LAST rate_limits line and ignores non-rate_limit lines", () => {
  const u = parseCodexUsage(CODEX_JSONL);
  assert.equal(u.vendor, "codex");
  assert.equal(u.windows.length, 1);
  assert.equal(u.windows[0].usedPercent, 7); // newest wins, not the 90
  assert.equal(u.windows[0].minutes, 10080, "the length tells the weekly limit from the 5-hour one");
  // freshness from the ISO timestamp of that event, as epoch seconds
  assert.equal(u.freshnessTs, Date.parse("2026-07-14T21:20:59.260Z") / 1000);
});

test("parseCodexUsage turns an invalid timestamp into zero freshness and normalizes ISO resets", () => {
  const u = parseCodexUsage(JSON.stringify({
    timestamp: "not-a-date",
    payload: {
      rate_limits: {
        primary: { used_percent: 13, resets_at: "2026-07-14T23:30:00.000Z" },
      },
    },
  }));
  assert.equal(u.freshnessTs, 0);
  assert.equal(u.windows[0].resetsAt, Date.parse("2026-07-14T23:30:00.000Z") / 1000);
});

test("isStale is true past the TTL, false within it", () => {
  const now = 1784083558 + 5 * 60; // 5 min later
  assert.equal(isStale(1784083558, now, 10 * 60), false);
  assert.equal(isStale(1784083558, now + 6 * 60, 10 * 60), true); // 11 min later
});

test("chooseDriver picks the vendor with more headroom", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 54, resetsAt: 0 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [{ usedPercent: 7, resetsAt: 0 }], freshnessTs: 0 };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, "codex");
});

test("chooseDriver warns when both meters are hot", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 92, resetsAt: 0 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [{ usedPercent: 85, resetsAt: 0 }], freshnessTs: 0 };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, "codex"); // still more headroom
  assert.match(v.warn ?? "", /both/i);
});

test("chooseDriver falls back to the known vendor when the other is stale", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 54, resetsAt: 0 }], freshnessTs: 0, stale: true };
  const codex: VendorUsage = { vendor: "codex", windows: [{ usedPercent: 30, resetsAt: 0 }], freshnessTs: 0 };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, "codex");
  assert.match(v.reason, /stale|unknown/i);
});

test("chooseDriver warns when its only known vendor has a hot meter", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 80, resetsAt: 0 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [], freshnessTs: 0, stale: true };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, "claude");
  assert.match(v.warn ?? "", /claude meter hot \(80%\).*unknown/i);
});

test("chooseDriver breaks rounded usage ties by the sooner tightest-meter reset", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 13.4, resetsAt: 200 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [{ usedPercent: 13.49, resetsAt: 100 }], freshnessTs: 0 };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, "codex");
  assert.equal(v.reason, "tie → codex resets sooner");
});

test("chooseDriver defaults to claude on an exact usage and reset tie", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 13, resetsAt: 100 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [{ usedPercent: 13, resetsAt: 100 }], freshnessTs: 0 };
  const v = chooseDriver(claude, codex);

  assert.equal(v.driver, "claude");
  assert.match(v.reason, /tie/);
  assert.match(v.reason, /defaulting to claude/);
});

test("chooseDriver rounds percentages in reasons and warnings", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [{ usedPercent: 13.456789, resetsAt: 0 }], freshnessTs: 0 };
  const codex: VendorUsage = { vendor: "codex", windows: [], freshnessTs: 0, stale: true };
  const v = chooseDriver(claude, codex);
  assert.match(v.reason, /13%/);
  assert.doesNotMatch(v.reason, /13\.456789/);
});

test("chooseDriver returns null driver when neither vendor has fresh data", () => {
  const claude: VendorUsage = { vendor: "claude", windows: [], freshnessTs: 0, stale: true };
  const codex: VendorUsage = { vendor: "codex", windows: [], freshnessTs: 0, stale: true };
  const v = chooseDriver(claude, codex);
  assert.equal(v.driver, null);
});

const local = (text: string): number => Date.parse(text) / 1000;
const refusedAt = (ts: number, message: string): string => JSON.stringify({ timestamp: new Date(ts * 1000).toISOString(), type: "event_msg", payload: { type: "task_complete", error: { message, codex_error_info: "usage_limit_exceeded" } } });

test("parseCodexUsage skips a refused turn's empty reading and keeps the last real one", () => {
  const reading = (timestamp: string, primary: unknown): string => JSON.stringify({ timestamp, payload: { rate_limits: { limit_id: primary ? "codex" : "premium", primary, secondary: null } } });
  const u = parseCodexUsage([reading("2026-12-28T01:57:20Z", { used_percent: 99, resets_at: 1798435715 }), reading("2026-12-28T01:57:31Z", null)].join("\n"));
  assert.deepEqual(u.windows, [{ usedPercent: 99, resetsAt: 1798435715 }]);
  assert.equal(u.freshnessTs, Date.parse("2026-12-28T01:57:20Z") / 1000);
  assert.equal(parseCodexUsage(reading("2026-12-28T01:57:31Z", null)).stale, true);
});

test("parseCodexRefusal reads both of Codex's reset formats, and only real refusals", () => {
  const ts = local("Dec 27, 2026 8:57 PM");
  assert.deepEqual(parseCodexRefusal(refusedAt(ts, "You\u2019ve hit your usage limit. Visit x or try again at Dec 28th, 2026 12:28 AM.")), { ts, until: local("Dec 28, 2026 12:28 AM") + 60 });
  assert.deepEqual(parseCodexRefusal(refusedAt(ts, "You\u2019ve hit your usage limit. Try again at 11:05 PM.")), { ts, until: local("Dec 27, 2026 11:05 PM") + 60 });
  for (const message of ["Try again later.", "Try again at 3:00 PM.", "Try again at Jan 30th, 2027 1:00 AM."]) {
    assert.deepEqual(parseCodexRefusal(refusedAt(ts, message)), { ts, until: undefined }, message);
  }
  assert.equal(parseCodexRefusal('{"timestamp":"2026-12-28T01:57:31Z","payload":{"type":"message","text":"usage_limit_exceeded"}}'), undefined);
  assert.equal(parseCodexRefusal("usage_limit_exceeded garbage"), undefined);
  assert.equal(parseCodexRefusal(refusedAt(ts, "You\u2019ve hit your usage limit for GPT-X. Switch to another model now, or try again at 11:05 PM.")), undefined, "one model's limit is not the plan's");
});

test("applyRefusal reads Codex as full until the reset, and a newer reading wins", () => {
  const ts = 1_000_000;
  const seen = (primaryReset: number, freshnessTs = ts - 60) => ({ vendor: "codex" as const, windows: [{ usedPercent: 66, resetsAt: primaryReset }, { usedPercent: 10, resetsAt: ts + 500_000 }], freshnessTs });
  const none = { vendor: "codex" as const, windows: [], freshnessTs: 0, stale: true };
  const windows = (usage: Parameters<typeof applyRefusal>[0], until?: number, now = ts + 1) => applyRefusal(usage, { ts, until }, now).windows.map((w) => [w.usedPercent, w.resetsAt - ts]);
  assert.deepEqual(windows(seen(ts + 9000), ts + 9030), [[100, 9000], [10, 500_000]], "the matching window is the full one");
  assert.deepEqual(windows(seen(ts - 5), ts + 9000), [[66, -5], [10, 500_000], [100, 9000]], "spent by another device");
  assert.deepEqual(windows(none, ts + 9000), [[100, 9000]]);
  assert.deepEqual(applyRefusal(none, { ts, until: ts + 9000 }, ts + 1), { vendor: "codex", windows: [{ usedPercent: 100, resetsAt: ts + 9000 }], freshnessTs: ts });
  assert.deepEqual(windows(seen(ts + 9000)), [[100, 9000], [10, 500_000]], "no time given: the next known reset");
  assert.deepEqual(windows(seen(ts - 5)), [[66, -5], [10, 500_000], [100, 3600]], "a weekly reset days away never sets the block");
  assert.deepEqual(windows(seen(ts - 5), undefined, ts + 3600), [[66, -5], [10, 500_000]], "over after an hour");
  assert.deepEqual(windows(seen(ts + 9000, ts + 1), ts + 9030), [[66, 9000], [10, 500_000]], "a newer reading wins");
});
