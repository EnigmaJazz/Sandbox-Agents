/**
 * lineage-owner-release S1-S6 acceptance. Refusals are checked on the REAL
 * socket where a boundary matters and as direct primitive calls where an
 * earlier credential guard prevents the path check. No live provider, no real
 * credential and no host mutation: everything lives in a fresh temp root.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  CAPTURE_LINEAGE_NON_OWNER, CAPTURE_LINEAGE_UNKNOWN, CaptureBindingError,
  inspectLineageOwner, readLineageOwner, recordLineageOwner, releaseLineageOwner,
} from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import { buildReviewLineageReleaseOp } from "../src/lineage-release.ts";
import {
  buildOwnerProof, ensureOwnerCredential, OWNER_PROOF_WINDOW_MS, ownerCredentialPath,
  readOwnerCredential, registerOwnerCredentialAgentRoots,
} from "../src/owner-auth.ts";
import { reviewClonePathFor, reviewCloneRoot } from "../src/review-clone.ts";
import { reviewConsentRecord } from "../src/review-consent.ts";
import { classifyOperation, decide, ROLES } from "../src/role-policy.ts";
import {
  assertCaptureOwner, buildReviewRecoverOp, buildReviewStartOp, buildReviewStatusOp,
  classifyProjectDir, type SddOpContext,
} from "../src/sdd-service.ts";
import { chainCreate } from "../src/staging-chain.ts";
import { BrokerServer } from "../src/server.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import { ALLOWED_PAYLOAD_KEYS, baseProjectID, HOST_MUTATION_OPERATIONS, HOST_READ_OPERATIONS } from "../src/validation.ts";
import { OPERATIONS, SANDBOX_GUARD_CLASS, type BrokerRequestEnvelope } from "../src/types.ts";
import { parseReleaseArgs } from "../../cli/sandboxctl";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

/** Q196: the candidate tree the stub provider negotiates; the consent label names it. */
const CANDIDATE_TREE = "f".repeat(40);
const BASE_TREE = "e".repeat(40);
const LINEAGE = "review-d9dc8d39a643d727";
const OTHER = "review-aaaa1111bbbb2222";
const TARGET = `sha256:${"b".repeat(64)}`;
const BASE_COMMIT = "a".repeat(40);
const OWNER = "ses_owner";
const OTHER_SESSION = "ses_other";
const REASON = "abandoned in gentle-ai 18/12";
const CLI = "cli/sandboxctl";
const repoRoot = join(import.meta.dir, "..", "..");
const recordBody = (projectId: string, sid = OWNER) =>
  JSON.stringify({ schema: "advisor-lineage-owner/v1", sessionID: sid, agent: null, projectId });

const roots: string[] = [];
const clients: { end(): void }[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.end();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Reply { ok: boolean; result?: unknown; error?: { code: string; message: string } }
interface Harness {
  root: string; repo: string; state: string; socket: string;
  ctx: OpContext; logs: unknown[];
  request(op: string, sid: string, payload?: unknown): Promise<Reply>;
}
interface HarnessOpts {
  exposeState?: boolean;
  projectId?: string;
  stateName?: string;
  projects?: (repo: string, state: string) => { id: string; path: string }[];
}

async function harness(opts: HarnessOpts = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "lineage-release-")); roots.push(root);
  const repo = join(root, "repo");
  const state = join(root, opts.stateName ?? "state");
  const socket = join(root, "broker.sock");
  mkdirSync(repo); mkdirSync(state);
  ensureOwnerCredential(state);
  const projects = opts.projects
    ? opts.projects(repo, state)
    : [{ id: opts.projectId ?? "repo", path: repo }];
  const config = defaultConfig({
    stateDir: state, socketPath: socket, projects, readOnlyAgents: ["gentle-orchestrator"],
  });
  await new BrokerServer(config).start();
  const logs: unknown[] = [];
  const ctx = { config, store: new SessionStore(state), logger: { log: (e: unknown) => logs.push(e) } } as unknown as OpContext;
  let rx = ""; let seq = 0;
  const pending = new Map<string, (r: Reply) => void>();
  const client = await Bun.connect({
    unix: socket,
    socket: {
      data(_s, data: Buffer) {
        rx += data.toString("utf8");
        let n: number;
        while ((n = rx.indexOf("\n")) !== -1) {
          const line = rx.slice(0, n); rx = rx.slice(n + 1);
          try {
            const frame = JSON.parse(line) as Reply & { id: string };
            pending.get(frame.id)?.(frame); pending.delete(frame.id);
          } catch { /* ignore a partial frame */ }
        }
      },
      error() { /* the request timeout reports the failure */ },
    },
  });
  clients.push(client);
  return {
    root, repo, state, socket, ctx, logs,
    request(op, sid, payload) {
      const id = `${op}-${++seq}`;
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`no answer for ${op}`)); }, 4000);
        pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
        client.write(`${JSON.stringify({ version: 1, id, operation: op, sessionID: sid, payload })}\n`);
      });
    },
  };
}

function proof(h: Harness, operation: string, projectDir: string, lineage = LINEAGE, reason = REASON, now = new Date()): string {
  return buildOwnerProof(readOwnerCredential(h.state), operation, { projectDir, labels: [lineage], note: reason }, now);
}
function ownerPath(h: Harness, projectId: string, lineage = LINEAGE): string {
  return join(h.state, "advisor", projectId, "external-lineages", `${lineage}.owner`);
}
function releasedDir(h: Harness, projectId = "repo"): string {
  return join(h.state, "advisor", projectId, "external-lineages-released");
}
function recordOwner(h: Harness, projectId: string, lineage: string, sid: string): void {
  recordLineageOwner({ config: h.ctx.config }, projectId, lineage, sid);
}
function token(r: Reply): string {
  expect(r.ok).toBe(false);
  return r.error?.message ?? "";
}
function opRequest(
  _h: Harness,
  payload: unknown,
  operation: "reviewLineageRelease" | "reviewRecover" = "reviewLineageRelease",
  sessionID = "sandboxctl",
): BrokerRequestEnvelope {
  return { version: 1, id: `direct-${operation}`, operation, sessionID, payload };
}

interface Primitive { state: string; root: string; ctx: Pick<OpContext, "config" | "logger"> }
function primitive(): Primitive {
  const root = mkdtempSync(join(tmpdir(), "lineage-primitive-")); roots.push(root);
  const state = join(root, "state"); mkdirSync(state);
  const config = defaultConfig({ stateDir: state, projects: [{ id: "repo", path: join(root, "repo") }] });
  return { state, root, ctx: { config, logger: { log: () => {} } } };
}
function primitiveOwner(p: Primitive, lineage = LINEAGE): { dir: string; owner: string } {
  const dir = join(p.state, "advisor", "repo", "external-lineages");
  mkdirSync(dir, { recursive: true });
  const owner = join(dir, `${lineage}.owner`);
  return { dir, owner };
}
function refusal(fn: () => unknown): string {
  try { fn(); } catch (err) { return err instanceof Error ? err.message : String(err); }
  throw new Error("expected a refusal");
}

// --- Real-TTY CLI helpers (S2): a fake broker socket plus a python3 PTY. ---
interface FakeFrame {
  id: string;
  operation: string;
  sessionID: string;
  payload: { projectDir?: string; lineage?: string; reason?: string; ownerProof?: string; [key: string]: unknown };
}
interface FakeBroker { received: FakeFrame[]; close(): void }

function fakeBroker(socketPath: string, resultFor: (frame: FakeFrame) => unknown): FakeBroker {
  const received: FakeFrame[] = [];
  let rx = "";
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, data: Buffer) {
        rx += data.toString("utf8");
        let n: number;
        while ((n = rx.indexOf("\n")) !== -1) {
          const line = rx.slice(0, n); rx = rx.slice(n + 1);
          let frame: FakeFrame;
          try { frame = JSON.parse(line) as FakeFrame; } catch { continue; }
          received.push(frame);
          const result = resultFor(frame);
          socket.write(`${JSON.stringify({ version: 1, id: frame.id, ok: true, result })}\n`);
        }
      },
    },
  });
  return { received, close: () => server.stop() };
}

const PTY_SCRIPT = `
import os, pty, select, sys, time
sock, state, answer = sys.argv[1], sys.argv[2], sys.argv[3]
argv = sys.argv[4:]
pid, fd = pty.fork()
if pid == 0:
    os.environ["BROKER_SOCKET"] = sock
    os.environ["BROKER_STATE_DIR"] = state
    os.execv(argv[0], argv)
out = b""
want = b"Type the "
deadline = time.time() + 15
while want not in out and time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.5)
    if not ready: continue
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    out += chunk
os.write(fd, answer.encode() + b"\\n")
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.5)
    if not ready: continue
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    out += chunk
try: os.waitpid(pid, 0)
except ChildProcessError: pass
sys.stdout.buffer.write(b"<<PTY>>" + out)
`;

async function ptyRun(args: string[], answer: string, socketPath: string, state: string): Promise<string> {
  // Async spawn keeps the event loop free so the in-process fake broker can
  // answer the CLI while the PTY child is running.
  const proc = Bun.spawn(
    ["python3", "-c", PTY_SCRIPT, socketPath, state, answer, process.execPath, CLI, ...args],
    { cwd: repoRoot, env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return `${out}\n<PYERR>${err}</PYERR>`;
}

describe("S1 owner-only operation", () => {
  test("registered as exempt, structured-admin, four-key, not a host allowlist member", () => {
    expect(OPERATIONS).toContain("reviewLineageRelease");
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("reviewLineageRelease", "exempt-from-sandbox-guard");
    expect(ALLOWED_PAYLOAD_KEYS.reviewLineageRelease).toEqual(["projectDir", "lineage", "reason", "ownerProof"]);
    expect(HOST_MUTATION_OPERATIONS).not.toContain("reviewLineageRelease");
    expect(HOST_READ_OPERATIONS).not.toContain("reviewLineageRelease");
    expect(classifyOperation("reviewLineageRelease")).toBe("HOST_ADMIN_STRUCTURED");
  });

  test("every agent role and the read-only orchestrator are denied", () => {
    const capability = classifyOperation("reviewLineageRelease")!;
    for (const role of ROLES) {
      expect(decide({ role, capability, sessionState: "HOST_READ_ONLY", authoritativeLocation: "repo" }).decision).toBe("deny");
    }
    expect(decide({
      role: "general", capability, sessionState: "HOST_READ_ONLY",
      authoritativeLocation: "repo", isReadOnlyOrchestrator: true,
    }).decision).toBe("deny");
  });

  test("valid sandboxctl request over a real socket succeeds and creates no session record", async () => {
    const h = await harness();
    recordOwner(h, "repo", LINEAGE, OWNER);
    const r = await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON,
      ownerProof: proof(h, "reviewLineageRelease", h.repo),
    });
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ released: true, lineage: LINEAGE, quarantine: expect.stringContaining(LINEAGE) });
    expect(new SessionStore(h.state).list().some((s) => s.sessionID === "sandboxctl")).toBe(false);
  });

  test("missing, malformed, stale, revoke and mismatched proofs refuse; owner is unchanged", async () => {
    const h = await harness();
    recordOwner(h, "repo", LINEAGE, OWNER);
    const before = readFileSync(ownerPath(h, "repo"));
    const cases: [unknown, string][] = [
      [undefined, "OWNER_PROOF_REQUIRED"],
      ["garbage", "OWNER_PROOF_INVALID"],
      [proof(h, "reviewLineageRelease", h.repo, LINEAGE, REASON, new Date(Date.now() - OWNER_PROOF_WINDOW_MS - 5000)), "OWNER_PROOF_STALE"],
      [proof(h, "reviewConsentRevoke", h.repo), "OWNER_PROOF_INVALID"],
      [proof(h, "reviewLineageRelease", h.root), "OWNER_PROOF_INVALID"],
      [proof(h, "reviewLineageRelease", h.repo, OTHER), "OWNER_PROOF_INVALID"],
      [proof(h, "reviewLineageRelease", h.repo, LINEAGE, "another reason"), "OWNER_PROOF_INVALID"],
    ];
    for (const [ownerProof, want] of cases) {
      const r = await h.request("reviewLineageRelease", "sandboxctl", {
        projectDir: h.repo, lineage: LINEAGE, reason: REASON, ...(ownerProof === undefined ? {} : { ownerProof }),
      });
      expect(token(r)).toContain(want);
    }
    expect(readFileSync(ownerPath(h, "repo"))).toEqual(before);
  });

  test("missing proof outranks an unregistered, well-formed project", async () => {
    const h = await harness();
    const r = await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: join(h.root, "nowhere"), lineage: LINEAGE, reason: REASON,
    });
    expect(token(r)).toContain("OWNER_PROOF_REQUIRED");
  });

  test("credential-access failure becomes fixed proof refusal with no path", async () => {
    const h = await harness();
    // Expose the state dir only AFTER the broker provisioned its credential.
    registerOwnerCredentialAgentRoots(h.state, {
      reviewCloneRoot: h.state, projectRoots: [h.state], approvedExternalReadRoots: [],
    });
    const forged = buildOwnerProof(Buffer.alloc(32), "reviewLineageRelease", {
      projectDir: h.repo, labels: [LINEAGE], note: REASON,
    });
    const msg = token(await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: forged,
    }));
    expect(msg).toContain("OWNER_PROOF_INVALID");
    expect(msg).not.toContain(h.state);
    expect(msg).not.toContain("owner-credential");
  });

  test("a proof token inside a credential path cannot leak from the release handler", async () => {
    const sentinel = "OWNER_PROOF_REQUIRED";
    const h = await harness({ stateName: `state-${sentinel}-sentinel` });
    recordOwner(h, "repo", LINEAGE, OWNER);
    const valid = proof(h, "reviewLineageRelease", h.repo);
    // The mode diagnostic names the credential path, which now contains the
    // sentinel. The old regex forwarded that message because the path matched.
    chmodSync(ownerCredentialPath(h.state), 0o644);
    const msg = token(await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: valid,
    }));
    expect(msg).toBe("owner proof could not be verified (OWNER_PROOF_INVALID)");
    expect(msg).not.toContain(sentinel);
    expect(msg).not.toContain(h.state);
    expect(msg).not.toContain("owner-credential");
  });
});

describe("S3 input and project resolution", () => {
  test("bad shape, key, path, lineage and reason refuse with one fixed token", async () => {
    const h = await harness();
    const sentinel = "SENTINEL_SHOULD_NOT_LEAK";
    const base = { projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: "ignored" };
    const bad: unknown[] = [
      { ...base, [sentinel]: "value" }, "not an object",
      { ...base, projectDir: "relative/path" }, { ...base, projectDir: "" },
      { ...base, lineage: "review-../escape" }, { ...base, lineage: "bad" },
      { ...base, reason: "" }, { ...base, reason: "a".repeat(257) },
      { ...base, reason: `bad\u0000reason` }, { ...base, reason: "😀".repeat(70) },
      { ...base, reason: `bad\u0085reason` }, { ...base, reason: `bad\u009freason` },
    ];
    for (const payload of bad) {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", payload));
      expect(msg).toContain("lineage_release_input_invalid");
      expect(msg).not.toContain(sentinel);
    }
  });

  test("live socket envelope refuses non-object and unknown-key payloads with one fixed token", async () => {
    const h = await harness();
    const sentinel = "SENTINEL_ENVELOPE_SHOULD_NOT_LEAK";
    const bad: unknown[] = [
      "not-an-object", 42,
      { projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: "x", [sentinel]: "y" },
    ];
    for (const payload of bad) {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", payload));
      expect(msg).toBe("lineage_release_input_invalid");
      expect(msg).not.toContain(sentinel);
    }
  });

  test("live socket refuses null and omitted payloads at the envelope", async () => {
    const h = await harness();
    // JSON.stringify drops an undefined payload, so that frame has no payload
    // key at all; null is sent as an explicit "payload":null.
    for (const payload of [null, undefined]) {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", payload));
      expect(msg).toBe("lineage_release_input_invalid");
      expect(msg).not.toContain(LINEAGE);
      expect(msg).not.toContain(REASON);
      expect(msg).not.toContain(h.state);
      expect(msg).not.toContain(h.repo);
    }
  });

  test("unregistered and clone-namespace paths refuse with a valid proof", async () => {
    const h = await harness();
    const outside = join(h.root, "outside"); mkdirSync(outside);
    const clone = join(reviewCloneRoot(h.state), "repo", "stage-1"); mkdirSync(clone, { recursive: true });
    for (const dir of [outside, clone]) {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", {
        projectDir: dir, lineage: LINEAGE, reason: REASON, ownerProof: proof(h, "reviewLineageRelease", dir),
      }));
      expect(msg).toContain("lineage_release_project_refused");
    }
    expect(classifyProjectDir(h.state, clone)).toBe("inside");
  });

  test("worktree base id is used and an identical record in another project stays", async () => {
    const h = await harness({
      projects: (repo) => [
        { id: "worktrees", path: repo },
        { id: "other", path: join(dirname(repo), "other") },
      ],
    });
    const otherDir = join(h.root, "other"); mkdirSync(otherDir);
    recordOwner(h, "worktrees", LINEAGE, OWNER);
    const otherOwner = ownerPath(h, "other"); mkdirSync(dirname(otherOwner), { recursive: true });
    writeFileSync(otherOwner, recordBody("other", OTHER_SESSION));
    const before = readFileSync(otherOwner);
    expect(baseProjectID("worktrees~feature-x")).toBe("worktrees");
    const r = await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: proof(h, "reviewLineageRelease", h.repo),
    });
    expect(r.ok).toBe(true);
    expect(existsSync(ownerPath(h, "worktrees"))).toBe(false);
    expect(readFileSync(otherOwner)).toEqual(before);

    // A real linked worktree under the registered root resolves to the same base id.
    const worktree = join(h.repo, "demo", "wt"); mkdirSync(worktree, { recursive: true });
    const gitEntry = join(h.root, "git-store", ".git", "worktrees", "wt"); mkdirSync(gitEntry, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${gitEntry}\n`);
    writeFileSync(join(gitEntry, "gitdir"), `${join(worktree, ".git")}\n`);
    recordOwner(h, "worktrees", OTHER, OWNER);
    const viaWorktree = await h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: worktree, lineage: OTHER, reason: REASON,
      ownerProof: proof(h, "reviewLineageRelease", worktree, OTHER),
    });
    expect(viaWorktree.ok).toBe(true);
    expect(existsSync(ownerPath(h, "worktrees", OTHER))).toBe(false);
  });
});

describe("S4 source and binding", () => {
  test("absent, corrupt and wrong-project records give fixed refusals", () => {
    const p = primitive();
    const { dir, owner } = primitiveOwner(p);
    expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON))).toContain("lineage_release_absent");
    writeFileSync(owner, "not json");
    expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON))).toContain("lineage_release_unreadable");
    writeFileSync(owner, recordBody("other"));
    expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON))).toContain("lineage_release_unreadable");
    expect(existsSync(dir)).toBe(true);
  });

  test("clone-bound record is refused byte-identically", () => {
    const p = primitive();
    const { owner } = primitiveOwner(p);
    const body = JSON.stringify({
      schema: "advisor-lineage-owner/v1", sessionID: OWNER, agent: null, projectId: "repo",
      clone: { root: "/r", path: "/r/repo/stage-1", projectID: "repo", chainID: "c", n: 1, attempt: 1,
        ref: "refs/opencode-sandbox/chain/cabcdef123456/stage/1", result: "a".repeat(40) },
    });
    writeFileSync(owner, body);
    expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON))).toContain("lineage_release_clone_bound");
    expect(readFileSync(owner, "utf8")).toBe(body);
  });

  test("after clone-bound refusal the owner still reads STATUS through its bound clone", async () => {
    const root = mkdtempSync(join(tmpdir(), "lineage-clone-status-")); roots.push(root);
    const state = join(root, "state"); const repo = join(root, "repo");
    mkdirSync(state); mkdirSync(repo);
    const config = defaultConfig({
      stateDir: state, projects: [{ id: "repo", path: repo }], readOnlyAgents: ["gentle-orchestrator"],
    });
    const chainID = "cabcdef123456";
    const clonePath = reviewClonePathFor(state, "repo", chainID, 1, 1);
    makeFakeGitDir(clonePath);
    const clone = {
      root: reviewCloneRoot(state), path: clonePath, projectID: "repo", chainID,
      n: 1, attempt: 1, ref: "refs/opencode-sandbox/chain/cabcdef123456/stage/1", result: BASE_COMMIT,
    };
    const body = JSON.stringify({
      schema: "advisor-lineage-owner/v1", sessionID: OWNER, agent: "gentle-orchestrator",
      projectId: "repo", clone,
    });
    const owner = join(state, "advisor", "repo", "external-lineages", `${LINEAGE}.owner`);
    mkdirSync(dirname(owner), { recursive: true });
    writeFileSync(owner, body);
    const primitiveCtx = { config, logger: { log: () => {} } } as Pick<OpContext, "config" | "logger">;
    expect(refusal(() => releaseLineageOwner(primitiveCtx, "repo", LINEAGE, REASON)))
      .toContain("lineage_release_clone_bound");
    expect(readFileSync(owner, "utf8")).toBe(body);

    const statusCalls: unknown[] = [];
    const ctx = {
      config,
      store: { get: (sid: string) => (sid === OWNER ? {
        sessionID: OWNER, state: "HOST_READ_ONLY", agent: "gentle-orchestrator",
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      } : undefined) },
      sddRuntime: {
        reviewStatus: async (args: unknown, dispatch: unknown) => {
          statusCalls.push({ args, dispatch });
          return { status: 0, json: {}, stderr: "" };
        },
      },
    } as unknown as SddOpContext;
    const request: BrokerRequestEnvelope = {
      version: 1, id: "status", operation: "reviewStatus", sessionID: OWNER,
      payload: { projectDir: clonePath, lineage: LINEAGE },
    };
    const result = await buildReviewStatusOp(ctx)(request);
    expect(result).toEqual({ status: 0, json: {}, stderr: "" });
    expect(statusCalls).toHaveLength(1);
    expect(readFileSync(owner, "utf8")).toBe(body);
  });

  test("symlinked components or target and a non-regular target refuse without changes", () => {
    const cases = ["state", "advisor", "project", "external", "target", "directory"] as const;
    for (const component of cases) {
      const p = primitive();
      let ctx = p.ctx;
      let targetPath: string;
      if (component === "state") {
        ({ owner: targetPath } = primitiveOwner(p));
        const alias = join(p.root, "alias"); symlinkSync(p.state, alias, "dir");
        ctx = { ...p.ctx, config: { ...p.ctx.config, stateDir: alias } };
      } else {
        const { dir, owner } = primitiveOwner(p);
        if (component === "advisor") {
          const real = join(p.root, "real-advisor"); mkdirSync(real, { recursive: true });
          rmSync(join(p.state, "advisor"), { recursive: true, force: true });
          symlinkSync(real, join(p.state, "advisor"), "dir");
        } else if (component === "project") {
          const real = join(p.root, "real-project"); mkdirSync(real);
          rmSync(join(p.state, "advisor", "repo"), { recursive: true, force: true });
          symlinkSync(real, join(p.state, "advisor", "repo"), "dir");
        } else if (component === "external") {
          const real = join(p.root, "real-external"); mkdirSync(real);
          rmSync(dir, { recursive: true, force: true });
          symlinkSync(real, dir, "dir");
        } else if (component === "target") {
          writeFileSync(owner, recordBody("repo"));
          rmSync(owner); symlinkSync(join(p.root, "elsewhere"), owner);
        } else {
          writeFileSync(owner, recordBody("repo"));
          rmSync(owner); mkdirSync(owner);
        }
        targetPath = owner;
      }
      expect(refusal(() => releaseLineageOwner(ctx, "repo", LINEAGE, REASON))).toContain("lineage_release_path_refused");
      expect(existsSync(join(p.state, "advisor", "repo", "external-lineages-released"))).toBe(false);
      if (component === "target") expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    }
  });

  test("real socket refuses absent, unreadable and clone-bound records with no leak", async () => {
    const h = await harness();
    const owner = ownerPath(h, "repo");
    mkdirSync(dirname(owner), { recursive: true });
    const secrets = [OWNER, OTHER_SESSION, h.state, h.repo, LINEAGE, REASON];
    const send = () => h.request("reviewLineageRelease", "sandboxctl", {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON,
      ownerProof: proof(h, "reviewLineageRelease", h.repo),
    });
    const noLeak = (msg: string, extra: string[] = []) => {
      for (const secret of [...secrets, ...extra]) expect(msg).not.toContain(secret);
    };

    const absent = token(await send());
    expect(absent).toBe("lineage_release_absent");
    noLeak(absent);

    const corrupt = "not json";
    writeFileSync(owner, corrupt);
    const unreadable = token(await send());
    expect(unreadable).toBe("lineage_release_unreadable");
    noLeak(unreadable, [corrupt]);

    const wrongProject = recordBody("other");
    writeFileSync(owner, wrongProject);
    const wrong = token(await send());
    expect(wrong).toBe("lineage_release_unreadable");
    noLeak(wrong, [wrongProject]);

    const cloneBody = JSON.stringify({
      schema: "advisor-lineage-owner/v1", sessionID: OWNER, agent: null, projectId: "repo",
      clone: { root: "/r", path: "/r/repo/stage-1", projectID: "repo", chainID: "c", n: 1, attempt: 1,
        ref: "refs/opencode-sandbox/chain/cabcdef123456/stage/1", result: "a".repeat(40) },
    });
    writeFileSync(owner, cloneBody);
    const bound = token(await send());
    expect(bound).toBe("lineage_release_clone_bound");
    noLeak(bound, [cloneBody, "/r", "cabcdef123456"]);
    expect(readFileSync(owner, "utf8")).toBe(cloneBody);
  });
});

describe("S5 quarantine", () => {
  test("owner, external marker and relay lock move with exact bytes, mode and audit", () => {
    const p = primitive();
    const { dir, owner } = primitiveOwner(p);
    writeFileSync(owner, recordBody("repo")); chmodSync(owner, 0o600);
    const before = readFileSync(owner);
    writeFileSync(join(dir, LINEAGE), "external-marker");
    const relayed = join(p.state, "advisor", "repo", "relayed"); mkdirSync(relayed);
    writeFileSync(join(relayed, `${LINEAGE}.review-risk`), "risk-lock");
    writeFileSync(join(relayed, `${OTHER}.review-risk`), "other-lock");
    const logs: unknown[] = [];
    const stem = `${LINEAGE}.20261219T120000Z-deadbeef`;
    const result = releaseLineageOwner({ ...p.ctx, logger: { log: (e) => logs.push(e) } }, "repo", LINEAGE, REASON, stem);
    expect(result).toEqual({ released: true, lineage: LINEAGE, quarantine: stem });
    expect(existsSync(owner)).toBe(false);
    const released = releasedDir(p);
    expect(lstatSync(released).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(released, `${stem}.owner`)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(released, `${stem}.owner`))).toEqual(before);
    expect(readFileSync(join(released, `${stem}.external`), "utf8")).toBe("external-marker");
    expect(readFileSync(join(released, `${stem}.relayed.review-risk`), "utf8")).toBe("risk-lock");
    expect(existsSync(join(relayed, `${OTHER}.review-risk`))).toBe(true);
    expect(logs).toHaveLength(1);
    const entry = logs[0] as Record<string, unknown>;
    expect(entry.operation).toBe("reviewLineageRelease");
    expect(entry.projectID).toBe("repo");
    expect(entry.result).toBe("ok");
    expect(String(entry.detail)).toContain(LINEAGE);
    expect(String(entry.detail)).toContain(REASON);
  });

  test("quarantine mode is 0700 under umask 0002 and 0022", () => {
    for (const mask of [0o002, 0o022]) {
      const p = primitive();
      const { owner } = primitiveOwner(p);
      writeFileSync(owner, recordBody("repo"));
      const old = process.umask(mask);
      try {
        releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON, `${LINEAGE}.20261219T120000Z-${mask.toString(16).padStart(8, "0")}`);
        expect(lstatSync(releasedDir(p)).mode & 0o777).toBe(0o700);
      } finally { process.umask(old); }
    }
  });

  test("quarantine mkdir failure over the socket gives a fixed path token without the state path", async () => {
    const h = await harness();
    recordOwner(h, "repo", LINEAGE, OWNER);
    const projectDir = join(h.state, "advisor", "repo");
    // A read-only parent makes the non-recursive mkdir fail with EACCES; the
    // raw error would otherwise reach the socket's internal-error fallback.
    chmodSync(projectDir, 0o500);
    try {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", {
        projectDir: h.repo, lineage: LINEAGE, reason: REASON,
        ownerProof: proof(h, "reviewLineageRelease", h.repo),
      }));
      expect(msg).toBe("lineage_release_path_refused");
      expect(msg).not.toContain(h.state);
    } finally {
      chmodSync(projectDir, 0o700);
    }
  });

  test("symlink in quarantine, relayed or at a marker prevents all links and unlinks", () => {
    for (const kind of ["quarantine", "relayed", "external", "lock"] as const) {
      const p = primitive();
      const { dir, owner } = primitiveOwner(p);
      writeFileSync(owner, recordBody("repo")); const before = readFileSync(owner);
      const released = releasedDir(p);
      if (kind === "quarantine") {
        const real = join(p.root, "real-released"); mkdirSync(real);
        symlinkSync(real, released, "dir");
      } else if (kind === "relayed") {
        symlinkSync(dir, join(p.state, "advisor", "repo", "relayed"), "dir");
      } else if (kind === "external") {
        writeFileSync(join(dir, LINEAGE), "marker");
        rmSync(join(dir, LINEAGE)); symlinkSync(join(p.root, "elsewhere"), join(dir, LINEAGE));
      } else {
        const relayed = join(p.state, "advisor", "repo", "relayed"); mkdirSync(relayed);
        const lock = join(relayed, `${LINEAGE}.review-risk`);
        writeFileSync(lock, "lock"); rmSync(lock); symlinkSync(join(p.root, "elsewhere"), lock);
      }
      expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON, `${LINEAGE}.st-${kind}`)))
        .toContain("lineage_release_path_refused");
      expect(readFileSync(owner)).toEqual(before);
      expect(existsSync(join(released, `${LINEAGE}.st-${kind}.owner`))).toBe(false);
    }
  });

  test("exclusive link collision leaves the earlier entry and the owner intact", () => {
    const p = primitive();
    const { owner } = primitiveOwner(p);
    writeFileSync(owner, recordBody("repo")); const before = readFileSync(owner);
    const stem = `${LINEAGE}.20261219T120000Z-collision`;
    mkdirSync(releasedDir(p), { recursive: true });
    writeFileSync(join(releasedDir(p), `${stem}.owner`), "earlier");
    expect(refusal(() => releaseLineageOwner(p.ctx, "repo", LINEAGE, REASON, stem))).toContain("lineage_release_path_refused");
    expect(readFileSync(join(releasedDir(p), `${stem}.owner`), "utf8")).toBe("earlier");
    expect(readFileSync(owner)).toEqual(before);
  });

  test("a real second START and release leaves both quarantine copies and audits", async () => {
    const root = mkdtempSync(join(tmpdir(), "lineage-two-release-")); roots.push(root);
    const state = join(root, "state"); const project = join(root, "repo");
    mkdirSync(state); mkdirSync(project);
    ensureOwnerCredential(state);
    const agent = "gentle-orchestrator";
    const session = (sid: string) => ({
      sessionID: sid, state: "HOST_READ_ONLY", agent,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const logs: unknown[] = [];
    const ctx = {
      config: defaultConfig({
        stateDir: state, projects: [{ id: "repo", path: project }], readOnlyAgents: [agent],
      }),
      store: { get: (sid: string) => (sid === OWNER || sid === OTHER_SESSION ? session(sid) : undefined) },
      logger: { log: (e: unknown) => logs.push(e) },
      sddRuntime: {
        reviewStartCandidate: async () => ({
          target: "target-root",
          targetEvidence: `v1:base-diff:workspace:${BASE_TREE}:${CANDIDATE_TREE}:sha256:${"c".repeat(64)}`,
          candidateTree: CANDIDATE_TREE,
          baseTree: BASE_TREE,
        }),
        reviewStart: async () => ({ status: 0, json: { lineage_id: LINEAGE, state: "reviewing" }, stderr: "" }),
        reviewRecover: async () => ({ status: 0, json: { lineage_id: OTHER, recovery: { predecessor_lineage_id: LINEAGE } }, stderr: "" }),
      },
      pool: { allocations: [] }, hostRead: { has: () => false },
      resources: {}, budget: {}, adapter: {},
      git: {
        runnerMode: "planned",
        spawn: async (argv: string[]) => ({
          status: 0,
          stdout: argv.some((arg) => arg.endsWith("^{commit}"))
            ? `${BASE_COMMIT}\n`
            : argv.some((arg) => arg.endsWith("^{tree}")) ? `${BASE_TREE}\n` : "",
          stderr: "", timedOut: false,
        }),
      },
    } as unknown as SddOpContext;
    const req = (operation: BrokerRequestEnvelope["operation"], sid: string, payload: Record<string, unknown>) =>
      ({ version: 1, id: `two-${sid}-${operation}`, operation, sessionID: sid, payload }) as BrokerRequestEnvelope;
    const fund = (): string => {
      const label = "change-a";
      reviewConsentRecord(ctx, "repo", { labels: [`${label}:${CANDIDATE_TREE}`], note: "owner confirmed the review day" });
      return chainCreate(ctx, { projectID: "repo", lane: "feature", label }).id;
    };
    const start = (sid: string) => buildReviewStartOp(ctx)(req("reviewStart", sid, {
      projectDir: project, externalLenses: true, target: TARGET, baseRef: BASE_COMMIT, chainID: fund(),
    }));
    const release = (sid: string) => {
      const ownerProof = buildOwnerProof(readOwnerCredential(state), "reviewLineageRelease", {
        projectDir: project, labels: [LINEAGE], note: REASON,
      });
      return buildReviewLineageReleaseOp(ctx)(req("reviewLineageRelease", sid, {
        projectDir: project, lineage: LINEAGE, reason: REASON, ownerProof,
      }));
    };
    const owner = join(state, "advisor", "repo", "external-lineages", `${LINEAGE}.owner`);
    const released = join(state, "advisor", "repo", "external-lineages-released");

    // Owner A starts and releases; the quarantine keeps A's exact record bytes.
    await start(OWNER);
    const firstBytes = readFileSync(owner);
    expect(await release(OWNER)).toMatchObject({ released: true, lineage: LINEAGE });

    // Owner B starts the same lineage through the real START handler, then releases.
    await start(OTHER_SESSION);
    const secondBytes = readFileSync(owner);
    expect(firstBytes.equals(secondBytes)).toBe(false);
    expect(await release(OTHER_SESSION)).toMatchObject({ released: true, lineage: LINEAGE });

    const copies = readdirSync(released).filter((name) => name.endsWith(".owner")).sort();
    expect(copies).toHaveLength(2);
    expect(new Set(copies.map((name) => name.slice(0, -".owner".length))).size).toBe(2);
    const bodies = copies.map((name) => readFileSync(join(released, name)));
    expect(bodies).toContainEqual(firstBytes);
    expect(bodies).toContainEqual(secondBytes);

    const audits = logs.filter((e) => (e as Record<string, unknown>).operation === "reviewLineageRelease");
    expect(audits).toHaveLength(2);
  });
});

describe("S6 ownership and recovery", () => {
  function captureCtx(h: Harness): SddOpContext {
    const session = (sid: string) => ({ sessionID: sid, state: "HOST_READ_ONLY", agent: "gentle-orchestrator",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    return {
      ...h.ctx,
      store: { get: (sid: string) => (sid === OWNER || sid === OTHER_SESSION ? session(sid) : undefined) },
      sddRuntime: {
        reviewStatus: async () => ({ status: 0, json: {}, stderr: "" }),
        reviewRecover: async () => ({ status: 0, json: { lineage_id: OTHER, recovery: { predecessor_lineage_id: LINEAGE } }, stderr: "" }),
      },
    } as unknown as SddOpContext;
  }
  async function captureCode(ctx: SddOpContext, sid: string): Promise<string> {
    try {
      await assertCaptureOwner(ctx, {
        projectDir: (ctx.config as { projects: { path: string }[] }).projects[0]!.path,
        projectId: "repo", sessionID: sid, operation: "reviewCaptureResult",
        lineage: LINEAGE, expectedRevision: "rev",
      });
    } catch (err) { return (err as CaptureBindingError).code; }
    throw new Error("expected a capture refusal");
  }

  test("create-only START, release absence, then new START changes capture and recovery", async () => {
    const h = await harness();
    const ctx = captureCtx(h);
    recordOwner(h, "repo", LINEAGE, OWNER);
    expect(refusal(() => recordOwner(h, "repo", LINEAGE, OTHER_SESSION))).toContain("already bound");
    // Before release, B cannot name A's lineage as a predecessor.
    const recoverBefore = buildReviewRecoverOp(ctx);
    try {
      await recoverBefore(opRequest(h, { projectDir: h.repo, predecessorLineage: LINEAGE }, "reviewRecover", OTHER_SESSION));
      throw new Error("expected predecessor refusal");
    } catch (err) { expect((err as CaptureBindingError).code).toBe(CAPTURE_LINEAGE_NON_OWNER); }

    await buildReviewLineageReleaseOp(h.ctx)(opRequest(h, {
      projectDir: h.repo, lineage: LINEAGE, reason: REASON, ownerProof: proof(h, "reviewLineageRelease", h.repo),
    }));
    expect(readLineageOwner(h.ctx, "repo", LINEAGE)).toBeUndefined();
    expect(inspectLineageOwner(h.ctx, "repo", LINEAGE)).toEqual({ state: "absent" });
    expect(await captureCode(ctx, OWNER)).toBe(CAPTURE_LINEAGE_UNKNOWN);

    // B starts the same lineage through the existing create-only path.
    recordOwner(h, "repo", LINEAGE, OTHER_SESSION);
    expect(await captureCode(ctx, OWNER)).toBe(CAPTURE_LINEAGE_NON_OWNER);
    try {
      await recoverBefore(opRequest(h, { projectDir: h.repo, predecessorLineage: LINEAGE }, "reviewRecover", OWNER));
      throw new Error("expected predecessor refusal");
    } catch (err) { expect((err as CaptureBindingError).code).toBe(CAPTURE_LINEAGE_NON_OWNER); }
  });

  test("real START handler establishes the new owner after release", async () => {
    const root = mkdtempSync(join(tmpdir(), "lineage-start-release-")); roots.push(root);
    const state = join(root, "state"); const projectPath = join(root, "repo");
    mkdirSync(state); mkdirSync(projectPath);
    ensureOwnerCredential(state);
    const agent = "gentle-orchestrator";
    const session = (sid: string) => ({
      sessionID: sid, state: "HOST_READ_ONLY", agent,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const ctx = {
      config: defaultConfig({
        stateDir: state, projects: [{ id: "repo", path: projectPath }], readOnlyAgents: [agent],
      }),
      store: { get: (sid: string) => (sid === OWNER || sid === OTHER_SESSION ? session(sid) : undefined) },
      logger: { log: () => {} },
      sddRuntime: {
        reviewStartCandidate: async () => ({
          target: "target-root",
          targetEvidence: `v1:base-diff:workspace:${BASE_TREE}:${CANDIDATE_TREE}:sha256:${"c".repeat(64)}`,
          candidateTree: CANDIDATE_TREE,
          baseTree: BASE_TREE,
        }),
        reviewStart: async () => ({ status: 0, json: { lineage_id: LINEAGE, state: "reviewing" }, stderr: "" }),
        reviewRecover: async () => ({ status: 0, json: { lineage_id: OTHER, recovery: { predecessor_lineage_id: LINEAGE } }, stderr: "" }),
      },
      pool: { allocations: [] }, hostRead: { has: () => false },
      resources: {}, budget: {}, adapter: {},
      git: {
        runnerMode: "planned",
        spawn: async (argv: string[]) => ({
          status: 0,
          stdout: argv.some((arg) => arg.endsWith("^{commit}"))
            ? `${BASE_COMMIT}\n`
            : argv.some((arg) => arg.endsWith("^{tree}")) ? `${BASE_TREE}\n` : "",
          stderr: "", timedOut: false,
        }),
      },
    } as unknown as SddOpContext;
    const req = (operation: BrokerRequestEnvelope["operation"], sid: string, payload: Record<string, unknown>) =>
      ({ version: 1, id: `start-${sid}`, operation, sessionID: sid, payload }) as BrokerRequestEnvelope;
    const fund = (): string => {
      const label = "change-a";
      reviewConsentRecord(ctx, "repo", { labels: [`${label}:${CANDIDATE_TREE}`], note: "owner confirmed the review day" });
      return chainCreate(ctx, { projectID: "repo", lane: "feature", label }).id;
    };
    const start = (sid: string) => buildReviewStartOp(ctx)(req("reviewStart", sid, {
      projectDir: projectPath, externalLenses: true, target: TARGET,
      baseRef: BASE_COMMIT, chainID: fund(),
    }));
    const recover = buildReviewRecoverOp(ctx);
    const capCode = async (sid: string): Promise<string> => {
      try {
        await assertCaptureOwner(ctx, {
          projectDir: projectPath, projectId: "repo", sessionID: sid,
          operation: "reviewCaptureResult", lineage: LINEAGE, expectedRevision: "rev",
        });
      } catch (err) { return (err as CaptureBindingError).code; }
      throw new Error("expected a capture refusal");
    };

    // A starts through the real START path; B cannot take over before release.
    await start(OWNER);
    expect(readLineageOwner(ctx, "repo", LINEAGE)).toMatchObject({ sessionID: OWNER, projectId: "repo" });
    await expect(start(OTHER_SESSION)).rejects.toThrow(/already bound/);
    await expect(recover(req("reviewRecover", OTHER_SESSION, {
      projectDir: projectPath, predecessorLineage: LINEAGE,
    }))).rejects.toMatchObject({ code: CAPTURE_LINEAGE_NON_OWNER });

    // Release with a real proof through the release handler.
    const ownerProof = buildOwnerProof(readOwnerCredential(state), "reviewLineageRelease", {
      projectDir: projectPath, labels: [LINEAGE], note: REASON,
    });
    const released = await buildReviewLineageReleaseOp(ctx)(req("reviewLineageRelease", "sandboxctl", {
      projectDir: projectPath, lineage: LINEAGE, reason: REASON, ownerProof,
    }));
    expect(released).toMatchObject({ released: true, lineage: LINEAGE });
    expect(readLineageOwner(ctx, "repo", LINEAGE)).toBeUndefined();
    expect(inspectLineageOwner(ctx, "repo", LINEAGE)).toEqual({ state: "absent" });
    expect(await capCode(OWNER)).toBe(CAPTURE_LINEAGE_UNKNOWN);

    // B starts the same lineage through the real START handler and becomes owner.
    await start(OTHER_SESSION);
    expect(readLineageOwner(ctx, "repo", LINEAGE)).toMatchObject({ sessionID: OTHER_SESSION, projectId: "repo" });
    expect(await capCode(OWNER)).toBe(CAPTURE_LINEAGE_NON_OWNER);
    await expect(recover(req("reviewRecover", OWNER, {
      projectDir: projectPath, predecessorLineage: LINEAGE,
    }))).rejects.toMatchObject({ code: CAPTURE_LINEAGE_NON_OWNER });
  });

  test("refusal messages leak no session id, path, lineage, reason, key name or proof", async () => {
    const h = await harness();
    const secrets = [OWNER, OTHER_SESSION, h.state, h.repo, LINEAGE, REASON, "SENTINEL_SHOULD_NOT_LEAK"];
    const requests: unknown[] = [
      { projectDir: h.repo, lineage: LINEAGE, reason: REASON, SENTINEL_SHOULD_NOT_LEAK: "x" },
      { projectDir: h.repo, lineage: LINEAGE, reason: REASON },
      { projectDir: join(h.root, "outside"), lineage: LINEAGE, reason: REASON, ownerProof: proof(h, "reviewLineageRelease", join(h.root, "outside")) },
    ];
    for (const payload of requests) {
      const msg = token(await h.request("reviewLineageRelease", "sandboxctl", payload));
      for (const secret of secrets) expect(msg).not.toContain(secret);
    }
  });
});

describe("S2 sandboxctl command", () => {
  test("help documents the command and the exact warning; non-TTY refuses before broker contact", () => {
    const dead = join(mkdtempSync(join(tmpdir(), "sandboxctl-release-")), "none.sock");
    const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, BROKER_SOCKET: dead }, timeout: 10_000,
    });
    const help = run(["--help"]);
    expect(help.stdout).toContain("lineage-release <projectDir> <lineage> <reason...>");
    expect(help.stdout).toContain("Abandon the lineage in gentle-ai first. Release cannot be undone.");
    const tty = run(["lineage-release", repoRoot, LINEAGE, REASON]);
    expect(tty.stderr).toContain("lineage-release requires an interactive terminal");
    expect(tty.stderr).not.toContain("Failed to connect");
  });

  test("parser selects project, lineage and reason and accepts no flags", () => {
    expect(parseReleaseArgs([repoRoot, LINEAGE, "abandoned", "in", "gentle-ai"]))
      .toEqual({ projectDir: repoRoot, lineage: LINEAGE, reason: "abandoned in gentle-ai" });
    expect(refusal(() => parseReleaseArgs([repoRoot, "bad", REASON]))).toContain("requires a lineage");
    expect(refusal(() => parseReleaseArgs([repoRoot, LINEAGE]))).toContain("requires a reason");
    expect(parseReleaseArgs([repoRoot, LINEAGE, "--force", "x"]).reason).toBe("--force x");
  });

  test("real TTY: warning precedes prompt, exact answer sends the request, padded answer aborts", async () => {
    // PTY + two CLI spawns need more than bun test's 5 s default.
    const root = mkdtempSync(join(tmpdir(), "lineage-pty-")); roots.push(root);
    const state = join(root, "state"); const project = join(root, "repo");
    mkdirSync(state); mkdirSync(project);
    ensureOwnerCredential(state);
    const socket = join(root, "pty-broker.sock");
    const broker = fakeBroker(socket, () => ({ released: true, lineage: LINEAGE, quarantine: `${LINEAGE}.pty` }));
    const args = ["lineage-release", project, LINEAGE, "abandoned", "in", "gentle-ai"];
    try {
      const exact = await ptyRun(args, LINEAGE, socket, state);
      const marker = exact.indexOf("<<PTY>>");
      if (marker < 0) throw new Error(`PTYOUT: ${exact.slice(0, 4000)}`);
      expect(marker).toBeGreaterThanOrEqual(0);
      const text = exact.slice(marker + "<<PTY>>".length);
      const warning = "Abandon the lineage in gentle-ai first. Release cannot be undone.";
      const warnAt = text.indexOf(warning);
      const promptAt = text.indexOf("Type the lineage ID to confirm:");
      expect(warnAt).toBeGreaterThanOrEqual(0);
      expect(promptAt).toBeGreaterThan(warnAt);
      expect(broker.received).toHaveLength(1);
      const frame = broker.received[0]!;
      expect(frame.operation).toBe("reviewLineageRelease");
      expect(frame.sessionID).toBe("sandboxctl");
      expect(frame.payload.projectDir).toBe(project);
      expect(frame.payload.lineage).toBe(LINEAGE);
      expect(frame.payload.reason).toBe("abandoned in gentle-ai");
      expect(typeof frame.payload.ownerProof).toBe("string");
      expect(text).not.toContain(frame.payload.ownerProof as string);

      // Surrounding whitespace is a wrong answer for lineage-release: no request,
      // so no proof is generated either. force-release keeps its trim elsewhere.
      broker.received.length = 0;
      const padded = await ptyRun(args, `  ${LINEAGE}  `, socket, state);
      expect(padded).toContain("aborted");
      expect(broker.received).toHaveLength(0);
    } finally {
      broker.close();
    }
  }, 30_000);

  test("real TTY: a wrong answer aborts before any proof is made without a credential", async () => {
    // No owner credential exists in this state dir. If the CLI generated a
    // proof after the wrong answer, readOwnerCredential would fail with an
    // OWNER_CREDENTIAL_* error visible in the PTY output.
    const root = mkdtempSync(join(tmpdir(), "lineage-pty-no-credential-")); roots.push(root);
    const emptyState = join(root, "no-credential-state"); const project = join(root, "repo");
    mkdirSync(emptyState); mkdirSync(project);
    const socket = join(root, "pty-no-credential.sock");
    const broker = fakeBroker(socket, () => ({ released: true }));
    const args = ["lineage-release", project, LINEAGE, "abandoned", "in", "gentle-ai"];
    try {
      const text = await ptyRun(args, `  ${LINEAGE}  `, socket, emptyState);
      expect(text).toContain("aborted");
      expect(text).not.toContain("OWNER_CREDENTIAL");
      expect(text).not.toContain("OWNER_PROOF");
      expect(text).not.toMatch(/\d{13}\.[a-f0-9]{64}/);
      expect(broker.received).toHaveLength(0);
    } finally {
      broker.close();
    }
  }, 30_000);

  test("real TTY: force-release still trims the session ID and keeps its result path", async () => {
    const root = mkdtempSync(join(tmpdir(), "force-release-pty-")); roots.push(root);
    const socket = join(root, "force-broker.sock");
    const session = "ses_force1";
    const report = {
      sessionID: session, state: "SANDBOX_ACTIVE", workerName: "w1",
      exportedCommit: "refs/opencode-sandbox/result/abcdef",
      outerStatus: [], outerRefs: "", gitlinks: [], nestedRepos: [],
      fingerprint: { meta: "m", content: "c", files: 1 }, lossDigest: "digest",
    };
    const broker = fakeBroker(socket, (frame) => (frame.operation === "inspectUnexported"
      ? report
      : { released: true, sessionID: session }));
    try {
      const text = await ptyRun(["force-release", session], `  ${session}  `, socket, join(root, "no-state"));
      const marker = text.indexOf("<<PTY>>");
      if (marker < 0) throw new Error(`PTYOUT: ${text.slice(0, 4000)}`);
      const shown = text.slice(marker + "<<PTY>>".length);
      expect(shown).toContain("Type the session ID to confirm:");
      expect(broker.received.map((frame) => frame.operation)).toEqual(["inspectUnexported", "forceReleaseUnexported"]);
      expect(broker.received[1]!.payload).toEqual({
        confirm: "DESTROY_UNEXPORTED", lossDigest: "digest",
      });
      expect(shown).toContain(`"sessionID":"${session}"`);
    } finally {
      broker.close();
    }
  }, 30_000);
});
