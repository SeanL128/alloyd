import { execFile } from "node:child_process";
import type { Vendor } from "./usage.ts";

// One tiny prompt on the vendor's cheapest model, so its CLI writes a fresh
// rate-limit reading. Async: a blocking probe froze the MCP server's event loop.
export function probeArgv(vendor: Vendor, model: string): [string, string[]] {
  return vendor === "claude"
    ? ["claude", ["-p", "--model", model, "reply with only: ok"]]
    : ["codex", ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-m", model, "reply with only: ok"]];
}

export async function probeVendor(
  vendor: Vendor,
  model: string,
  exec: (cmd: string, args: string[]) => Promise<void> = (cmd, args) =>
    new Promise((resolve, reject) => {
      const child = execFile(cmd, args, { timeout: 120_000, env: { ...process.env, ALLOYD_DISPATCH: "1" } }, (error) => (error ? reject(error) : resolve()));
      child.stdin?.end();
    }),
): Promise<boolean> {
  try {
    const [cmd, args] = probeArgv(vendor, model);
    await exec(cmd, args);
    return true;
  } catch {
    return false;
  }
}
