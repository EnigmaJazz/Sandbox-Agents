/*
 * Broker entry point.
 *
 * Usage:
 *   bun src/main.ts [--socket PATH] [--state-dir PATH] [--log-file PATH]
 *
 * Environment overrides: BROKER_SOCKET, BROKER_STATE_DIR, BROKER_LOG_FILE,
 * BROKER_GIT_MODE (real|planned), MSB_BINARY, MSB_WORKER_IMAGE,
 * BROKER_GENTLE_AI_BINARY, BROKER_LEGACY_SDD (auto|on|off), BROKER_ADVISOR_PROJECTS,
 * BROKER_REAP_INTERVAL_MS,
 * BROKER_REAP_IDLE_MS, BROKER_QUEUE_TIMEOUT_MS, BROKER_QUEUE_MAX_LENGTH.
 *
 * Gate 1: nothing is installed; run manually for local testing only.
 * The systemd unit (systemd-user/sandbox-broker.service) is the intended
 * production launcher after Gate 4 manual review.
 */
import { defaultConfig } from "./config.ts";
import {
  detectGentleAiMajor,
  parseLegacySddMode,
  resolveLegacySdd,
  type LegacySddMode,
} from "./legacy-sdd.ts";
import { spawnArgv } from "./msb.ts";
import { BrokerServer, SocketInUseError } from "./server.ts";

interface CliArgs {
  socket?: string;
  stateDir?: string;
  logFile?: string;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--socket") {
      out.socket = argv[++i];
    } else if (arg === "--state-dir") {
      out.stateDir = argv[++i];
    } else if (arg === "--log-file") {
      out.logFile = argv[++i];
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function usage(): string {
  return [
    "sandbox-broker — trusted OpenCode sandbox broker",
    "",
    "Usage: bun src/main.ts [options]",
    "  --socket PATH     Unix socket path (default: $XDG_RUNTIME_DIR/opencode-sandbox-broker.sock)",
    "  --state-dir PATH  State directory (default: ~/.local/state/opencode-sandbox)",
    "  --log-file PATH   JSONL log file (default: stdout)",
    "  -h, --help        Show this help",
    "",
    "NOT installed at Gate 1. See docs/manual-verification.md for the gates.",
  ].join("\n");
}

/**
 * Env-driven policy overrides: BROKER_PROJECTS (JSON array of {id, path}),
 * BROKER_EXTERNAL_ROOTS (JSON array of approved read-only paths, S6),
 * BROKER_EXTERNAL_COPY_TARGETS (JSON array of approved copy file targets, S15),
 * BROKER_CODEX_MODEL and BROKER_CODEX_ROLE_CONTRACT_PATH (Q195 S9/S11), and
 * BROKER_WORKER_ROOT_DISK. Projects/roots/targets/binaries/models come from
 * trusted configuration — never from request payloads (§7). There is no
 * Codex-review wait knob: the receipt route (S17) never waits for a verdict.
 */
function parseBrokerEnv(): {
  projects?: { id: string; path: string }[];
  approvedExternalReadRoots?: string[];
  protectedSecurityFiles?: string[];
  resource?: { maxApplyDiffLines?: number };
  externalCopyTargets?: string[];
  sddRuntime?: { binary: string };
  codexReview?: { roleContractPath?: string; codexModel?: string };
  advisorProjects?: string[];
} {
  const raw = process.env.BROKER_PROJECTS;
  const out: {
    projects?: { id: string; path: string }[];
    approvedExternalReadRoots?: string[];
    protectedSecurityFiles?: string[];
    resource?: { maxApplyDiffLines?: number };
    externalCopyTargets?: string[];
    sddRuntime?: { binary: string };
    codexReview?: { roleContractPath?: string; codexModel?: string };
    advisorProjects?: string[];
  } = {};
  const gentleAiBinary = process.env.BROKER_GENTLE_AI_BINARY;
  if (gentleAiBinary !== undefined) {
    if (gentleAiBinary.length === 0 || gentleAiBinary.includes("\u0000")) {
      console.error("invalid BROKER_GENTLE_AI_BINARY: must be a non-empty executable name or path");
      process.exit(1);
    }
    out.sddRuntime = { binary: gentleAiBinary };
  }
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) throw new Error("BROKER_PROJECTS must be a JSON array");
      out.projects = parsed.map((p, i) => {
        const o = p as { id?: unknown; path?: unknown };
        if (typeof o?.id !== "string" || typeof o?.path !== "string") {
          throw new Error(`BROKER_PROJECTS[${i}] must have string id and path`);
        }
        return { id: o.id, path: o.path };
      });
    } catch (err) {
      console.error(`invalid BROKER_PROJECTS: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const roots = process.env.BROKER_EXTERNAL_ROOTS;
  if (roots) {
    try {
      const parsed = JSON.parse(roots) as unknown;
      if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string")) {
        throw new Error("BROKER_EXTERNAL_ROOTS must be a JSON array of strings");
      }
      out.approvedExternalReadRoots = parsed as string[];
    } catch (err) {
      console.error(`invalid BROKER_EXTERNAL_ROOTS: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const protectedFiles = process.env.BROKER_PROTECTED_SECURITY_FILES;
  if (protectedFiles) {
    try {
      const parsed = JSON.parse(protectedFiles) as unknown;
      if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string")) {
        throw new Error("BROKER_PROTECTED_SECURITY_FILES must be a JSON array of strings");
      }
      out.protectedSecurityFiles = parsed as string[];
    } catch (err) {
      console.error(`invalid BROKER_PROTECTED_SECURITY_FILES: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const maxApplyDiffLines = process.env.BROKER_MAX_APPLY_DIFF_LINES;
  if (maxApplyDiffLines !== undefined && maxApplyDiffLines !== "") {
    const parsed = Number(maxApplyDiffLines);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      console.error(`invalid BROKER_MAX_APPLY_DIFF_LINES: ${maxApplyDiffLines}`);
      process.exit(1);
    }
    out.resource = { maxApplyDiffLines: parsed };
  }
  const copyTargets = process.env.BROKER_EXTERNAL_COPY_TARGETS;
  if (copyTargets) {
    try {
      const parsed = JSON.parse(copyTargets) as unknown;
      if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string")) {
        throw new Error("BROKER_EXTERNAL_COPY_TARGETS must be a JSON array of strings");
      }
      out.externalCopyTargets = parsed as string[];
    } catch (err) {
      console.error(`invalid BROKER_EXTERNAL_COPY_TARGETS: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const advisorProjects = process.env.BROKER_ADVISOR_PROJECTS;
  if (advisorProjects) {
    try {
      const parsed = JSON.parse(advisorProjects) as unknown;
      if (!Array.isArray(parsed) || parsed.some((p) => typeof p !== "string")) {
        throw new Error("BROKER_ADVISOR_PROJECTS must be a JSON array of project ids");
      }
      out.advisorProjects = parsed as string[];
    } catch (err) {
      console.error(`invalid BROKER_ADVISOR_PROJECTS: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  const codexModel = process.env.BROKER_CODEX_MODEL;
  if (codexModel !== undefined) {
    if (codexModel.length === 0 || /[\u0000-\u001f\u007f]/.test(codexModel)) {
      console.error(
        "invalid BROKER_CODEX_MODEL: must be a non-empty string without control characters",
      );
      process.exit(1);
    }
    out.codexReview = { ...out.codexReview, codexModel };
  }
  const codexRoleContractPath = process.env.BROKER_CODEX_ROLE_CONTRACT_PATH;
  if (codexRoleContractPath !== undefined) {
    if (
      codexRoleContractPath.length === 0 ||
      /[\u0000-\u001f\u007f]/.test(codexRoleContractPath)
    ) {
      console.error(
        "invalid BROKER_CODEX_ROLE_CONTRACT_PATH: must be a non-empty string without control characters",
      );
      process.exit(1);
    }
    out.codexReview = { ...out.codexReview, roleContractPath: codexRoleContractPath };
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    process.exit(0);
  }
  const config = defaultConfig({
    socketPath: args.socket ?? process.env.BROKER_SOCKET,
    stateDir: args.stateDir ?? process.env.BROKER_STATE_DIR,
    logPath: args.logFile ?? process.env.BROKER_LOG_FILE,
    ...parseBrokerEnv(),
  });
  // Legacy SDD dormancy (gentle-ai 4): resolve once, before serving.
  let legacySddMode: LegacySddMode;
  try {
    legacySddMode = parseLegacySddMode(process.env.BROKER_LEGACY_SDD);
  } catch (err) {
    console.error(`invalid BROKER_LEGACY_SDD: ${(err as Error).message}`);
    process.exit(1);
  }
  const gentleAiMajor = await detectGentleAiMajor(config.sddRuntime.binary, spawnArgv);
  const legacySdd = resolveLegacySdd(legacySddMode, gentleAiMajor);
  config.sddRuntime.legacySddEnabled = legacySdd.enabled;
  console.error(
    `legacy SDD ${legacySdd.enabled ? "enabled" : "dormant"} (BROKER_LEGACY_SDD=${legacySddMode}, gentle-ai major ${gentleAiMajor ?? "unknown"})`,
  );
  if (legacySdd.warning) console.error(`warning: ${legacySdd.warning}`);
  const server = new BrokerServer(config);
  const shutdown = () => {
    server.shutdown?.();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await server.start();
  } catch (error) {
    if (error instanceof SocketInUseError) {
      console.error(error.message);
      process.exit(0);
    }
    throw error;
  }
  // Feature 1: idle reaper sweeps every reapIntervalMs; shutdown stops it.
  server.startReaper();
  console.error(`sandbox broker listening on ${config.socketPath} (state: ${config.stateDir})`);
}

await main();
