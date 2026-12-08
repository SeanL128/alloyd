// Typecheck-only stand-in for the mod runtime's 'claude-code' types, which the
// desktop app supplies at load time and which have no package to install.
// Covers only what hooks/usage-writer.ts uses (it is imported by a src test).
// ponytail: hand-written subset; replace if the runtime ever ships its .d.ts.
declare module "claude-code" {
  export type SessionRateLimit = { kind: string; percentUsed?: number; resetsAt?: string };

  type MeasureEvent = { changed: string[]; rateLimits: SessionRateLimit[] };
  type Engine = {
    env: { get(name: string): Promise<string | undefined> };
    fs: { read(path: string): Promise<string>; write(path: string, data: string): Promise<void> };
  };
  type On = (
    event: "session.measure",
    handler: ($: Engine, e: MeasureEvent, next: (e: MeasureEvent) => unknown) => unknown,
  ) => void;

  export type Register = (on: On) => void;
}
