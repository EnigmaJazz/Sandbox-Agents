/**
 * OpenCode V2 entry for the DeepSeek peak-hours guard (owner standing rule, 2026-11-25).
 *
 * Decisions live in ./lib/peak-hours-core.ts (tested in broker/tests/v2-peak-hours-guard.test.ts). The session
 * `context` hook runs before every inference and carries the effective model (Q178 S0c); a throw there stops the
 * run before any model call (Q178 S0). The owner file is re-read on each turn, so an exception takes effect
 * without a restart. Sorted after 00-routing-guard.ts so the routing guard still refuses first.
 *
 * NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the exact bytes by hand.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePeakConfig, peakRefusal } from "./lib/peak-hours-core.ts";

interface V2Context {
  session: { hook(name: "context", fn: (event: { model?: unknown }) => Promise<void>): Promise<unknown> };
}

async function readOwnerFile(): Promise<string | null> {
  const root = process.env.XDG_CONFIG_HOME;
  if (!root) return null;
  try {
    return await readFile(join(root, "opencode", "peak-hours.json"), "utf8");
  } catch {
    return null;
  }
}

export default {
  id: "opencode-peak-hours-guard",
  async setup(ctx: V2Context) {
    await ctx.session.hook("context", async (event) => {
      const refusal = peakRefusal(new Date(), parsePeakConfig(await readOwnerFile()), event.model);
      if (refusal) throw new Error(refusal);
    });
  },
};
