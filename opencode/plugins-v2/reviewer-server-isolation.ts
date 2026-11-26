/**
 * Q178 S2 — isolation entry for the dedicated reviewer OpenCode V2 server.
 *
 * Every decision lives in ./lib/reviewer-isolation-policy.ts (tested in broker/tests/v2-reviewer-server.test.ts); this
 * file only wires it to the two V2 hooks and supplies the config-bytes reader. It imports the leaf and nothing else:
 * the relay core pulls in `node:child_process`/`fs`, and an isolation entry must not carry a spawn or filesystem
 * surface. The one read it performs is `Bun.file` on the reviewer config path derived below, which adds no import.
 *
 * Two hooks, no others:
 *  - `session.context`: bind the EVENT agent and the EVENT effective model (provider/model/variant, with a `:variant`
 *    suffix inside the model id normalized) against the reviewer `opencode.json` loaded here from disk, require the
 *    fixed location, the null parent and the exact four relay metadata keys, require exactly one user message with
 *    exactly one text part whose SHA-256 is `metadata.expectedSha256`, then replace the system entries in place with
 *    `TRANSPORT_ISOLATION_SYSTEM`. Any mismatch throws before inference. The stored session model is never consulted
 *    (S0c C-c: it is `null` for a create with no model while the event carries the effective one).
 *  - `tool.execute.before`: throw unconditionally, for built-ins, plugin tools and unknown future tools alike.
 *
 * Arming (r5 delta b): the guard arms only when V2 loaded this file from the reviewer root's own plugin directory and
 * the launcher exported the canonical reviewer root, arm directory and fixed location. The plugin directory is
 * `import.meta.dir` — the location V2 actually loaded these bytes from — never a workspace path, never
 * `ctx.location.directory` (which a caller could point anywhere) and never a self-default.
 *
 * V07: `setup` FAILS when the guard is not armed, and it fails BEFORE registering either hook. A logged-and-continuing
 * unarmed plugin would serve with no isolation; a throw refuses setup instead. This is an in-process refusal, not a
 * proof that the pinned consumer aborts the bind, and it is not S2a attestation.
 *
 * Identity authority (T4-C1): the reader below loads `$XDG_CONFIG_HOME/opencode/opencode.json`, the file V2 itself
 * reads, derived from `import.meta.dir` (`config/opencode/plugins/../opencode.json`). The launcher's
 * `OPENCODE_V2_REVIEWER_CONFIG` must agree with that derivation when it is set; a disagreement refuses rather than
 * picking one.
 *
 * NOT installed — S17: the OWNER reviews, commits and installs these bytes. It is registered in the reviewer USER
 * config under the reviewer XDG root (which survives `OPENCODE_DISABLE_PROJECT_CONFIG=1`), never in a project config.
 */
import { createIsolationGuard, REVIEWER_ENV_CONFIG } from "./lib/reviewer-isolation-policy.ts";

interface V2IsolationContext {
  location?: { directory?: string };
  session: {
    get(input: { sessionID: string }): Promise<unknown>;
    hook(name: "context", fn: (event: any) => Promise<void>): Promise<unknown>;
  };
  tool: { hook(name: "execute.before", fn: (event: unknown) => Promise<void>): Promise<unknown> };
}

/** `config/opencode/plugins` -> `config/opencode/opencode.json`. Pure string operation: no path module is imported. */
function reviewerConfigPath(pluginDirectory: string): string {
  const trimmed = pluginDirectory.endsWith("/") ? pluginDirectory.slice(0, -1) : pluginDirectory;
  const suffix = "/plugins";
  if (!trimmed.endsWith(suffix)) return "";
  return `${trimmed.slice(0, -suffix.length)}/opencode.json`;
}

export default {
  id: "reviewer-server-isolation",
  async setup(ctx: V2IsolationContext) {
    // The evidence of where V2 loaded these bytes from. `import.meta.dir` is authoritative for this plugin file; a
    // missing or non-absolute value is a refusal at arming, never a fallback to the environment.
    const pluginDirectory = typeof import.meta.dir === "string" ? import.meta.dir : "";
    const configPath = reviewerConfigPath(pluginDirectory);
    const declaredConfigPath = process.env[REVIEWER_ENV_CONFIG];

    const readReviewerConfig = async (): Promise<string> => {
      if (configPath.length === 0) throw new Error("the reviewer config path cannot be derived from the plugin directory");
      if (declaredConfigPath !== undefined && declaredConfigPath !== configPath) {
        throw new Error("the declared reviewer config path disagrees with the plugin directory");
      }
      return await Bun.file(configPath).text();
    };

    const guard = createIsolationGuard({
      pluginDirectory,
      env: process.env as Record<string, string | undefined>,
      session: async (sessionID: string) => await ctx.session.get({ sessionID }),
      readReviewerConfig,
    });
    // V07: an UNARMED setup FAILS here, before either hook is registered. Logging the verdict and continuing would
    // leave a serve() running with no isolation at all — the exact condition this plugin exists to prevent — and the
    // previous revision did exactly that. The reason is content-free: no config bytes, no prompt, no secret.
    if (!guard.armed) {
      throw new Error(`reviewer isolation refused: the isolation guard is not armed${guard.armingRefusal ? ` (${guard.armingRefusal})` : ""}`);
    }
    // Logged once, content-free: no config bytes, no prompt, no secret. Only the armed verdict.
    console.log("[reviewer-isolation] armed=true");

    await ctx.session.hook("context", async (event: any) => {
      await guard.context(event);
    });
    await ctx.tool.hook("execute.before", async (event: unknown) => {
      await guard.beforeTool(event);
    });
  },
};
