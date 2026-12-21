/**
 * S1.9 full lifecycle through the REAL broker and the REAL sandboxctl CLI.
 *
 * Record -> reserve -> finalize -> list -> revoke -> re-record -> refusal all
 * run against one BrokerServer on a real Unix socket, with the owner credential
 * provisioned in that broker's state dir. The CLI is a real subprocess over an
 * argv vector; no shell string and no synthetic list reply is used. The broker
 * store carries the real append-only audit that the CLI renders.
 *
 * No real consent is used: every project, credential and socket lives in a
 * fresh temp directory and is removed at the end.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { buildOwnerProof, ensureOwnerCredential, readOwnerCredential } from "../src/owner-auth.ts";
import {
  finalizeReviewConsent,
  recordConsentConsumptionFailure,
  reserveReviewConsent,
  reviewConsentList,
} from "../src/review-consent.ts";
import { BrokerServer } from "../src/server.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";

const repoRoot = join(import.meta.dir, "..", "..");
const CLI = "cli/sandboxctl";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Harness {
  repo: string;
  stateDir: string;
  socketPath: string;
  ctx: OpContext;
  server: BrokerServer;
}

async function harness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "sandboxctl-consent-lifecycle-"));
  roots.push(root);
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  const socketPath = join(root, "broker.sock");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  ensureOwnerCredential(stateDir);
  const config = defaultConfig({ stateDir, socketPath, projects: [{ id: "repo", path: repo }] });
  const server = new BrokerServer(config);
  await server.start();
  // The direct reserve/finalize calls share the broker's state dir, so they
  // write the same store file the CLI list reads through the real socket.
  const ctx = { config, store: new SessionStore(stateDir) } as unknown as OpContext;
  return { repo, stateDir, socketPath, ctx, server };
}

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

async function runCli(h: Harness, args: string[], env: Record<string, string> = {}): Promise<CliRun> {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: repoRoot,
    env: { ...process.env, BROKER_SOCKET: h.socketPath, BROKER_STATE_DIR: h.stateDir, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  child.stdin.write("y\n");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { status, stdout, stderr };
}

interface Reply {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

async function connect(socketPath: string): Promise<{
  request(op: string, sessionID: string, payload?: unknown): Promise<Reply>;
  close(): void;
}> {
  let rx = "";
  const pending = new Map<string, (reply: Reply) => void>();
  let seq = 0;
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_socket, data: Buffer) {
        rx += data.toString("utf8");
        let newline: number;
        while ((newline = rx.indexOf("\n")) !== -1) {
          const line = rx.slice(0, newline);
          rx = rx.slice(newline + 1);
          if (line.trim().length === 0) continue;
          try {
            const frame = JSON.parse(line) as Reply & { id: string };
            pending.get(frame.id)?.(frame);
            pending.delete(frame.id);
          } catch {
            continue;
          }
        }
      },
      error() {
        /* the request timeout reports the failure */
      },
    },
  });
  return {
    request(op, sessionID, payload) {
      const id = `${op}-${++seq}`;
      return new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`broker did not answer ${op}`)), 5_000);
        pending.set(id, (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
        socket.write(`${JSON.stringify({ version: 1, id, operation: op, sessionID, payload })}\n`);
      });
    },
    close() {
      socket.end();
    },
  };
}

/** Q196: every recorded daily label names one candidate tree. */
const TREE = "b".repeat(40);
const Q108 = `q108:${TREE}`;
const Q173 = `q173:${TREE}`;
const Q175 = `q175:${TREE}`;
const CHAIN_A = "c000000000001";
const CHAIN_B = "c000000000002";
const CHAIN_C = "c000000000003";
const CHAIN_D = "c000000000004";
const STAGE = {
  n: 1,
  attempt: 1,
  ref: "refs/opencode-sandbox/chain/c000000000001/stage/1",
  commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  baseline: "dddddddddddddddddddddddddddddddddddddddd",
};

describe("S1.9 real broker + CLI lifecycle", () => {
  const dayInZone = (date: Date, timeZone: string): string => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const part = (type: string): string => parts.find((item) => item.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  };
  const localDay = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  /** A zone whose calendar day differs from the broker host's at this instant. */
  const differingZone = (date: Date, brokerDay: string): string => {
    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12", "Asia/Tokyo", "America/New_York"]) {
      if (dayInZone(date, zone) !== brokerDay) return zone;
    }
    throw new Error("no test timezone crosses the broker's calendar day");
  };

  test("record, reserve, finalize, list, revoke, re-record and refusal keep per-arm arithmetic", async () => {
    const h = await harness();
    try {
      const record = await runCli(h, ["consent-record", h.repo, [Q108, Q173, Q175].join(","), "owner note", "--max-reviews", "2"]);
      expect(record.status).toBe(0);
      expect(record.stdout).toContain("2 PER LABEL");

      // Reserve and finalize are INTERNAL broker functions with no socket
      // operation; this harness has no provider-backed START, so they are
      // called on the broker's own store (the same state dir the socket list
      // reads). Record, list, revoke and the refusal all go through the real
      // CLI and the real BrokerServer.
      // q108: slot 1 succeeds, slot 2 is LEFT UNUSED. q173: slot 1 fails and
      // slot 2 succeeds. q175: slot 1 is PENDING. Each outcome is bound to its
      // own label, slot and chain in the checks below.
      const a = reserveReviewConsent(h.ctx, {
        projectID: "repo",
        chainID: CHAIN_A,
        label: Q108,
        stage: STAGE,
      });
      expect(a?.slot).toBe(1);
      expect(finalizeReviewConsent(h.ctx, a!, "lineage-a")).toBe(true);
      const b = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: CHAIN_B, label: Q173 });
      expect(b?.slot).toBe(1);
      expect(recordConsentConsumptionFailure(h.ctx, b!, "runtime failed")).toBe(true);
      const c = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: CHAIN_C, label: Q173 });
      expect(c?.slot).toBe(2);
      expect(finalizeReviewConsent(h.ctx, c!, "lineage-c")).toBe(true);
      const d = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: CHAIN_D, label: Q175 });
      expect(d?.slot).toBe(1);

      const list = await runCli(h, ["consent-list", h.repo]);
      expect(list.status).toBe(0);
      for (const label of [Q108, Q173, Q175]) expect(list.stdout).toContain(label);
      expect(list.stdout).toContain("capacity 2");
      // A nonempty store is visible with the owner proof (the JSON dump below
      // the rendered summary is the authoritative form).
      expect(list.stdout).toContain('"records"');
      expect(list.stdout).not.toContain("(no consent records)");

      const labelBlock = (label: string): string => {
        const lines = list.stdout.split("\n");
        const start = lines.findIndex((line) => line.trim().startsWith(`${label}\t`));
        const end = lines.findIndex(
          (line, index) => index > start && /^  \S/.test(line),
        );
        return lines.slice(start, end === -1 ? undefined : end).join("\n");
      };
      // Outcome rows are asserted INSIDE their own label block, never by
      // searching the whole list output. A row rendered under another label
      // must not satisfy the check.
      const spendFor = (label: string, chain: string): string =>
        labelBlock(label).split("\n").find((line) => line.includes(chain)) ?? "";
      expect(spendFor(Q108, CHAIN_A)).toContain("slot 1");
      expect(spendFor(Q108, CHAIN_A)).toContain("CONSUMED");
      expect(spendFor(Q108, CHAIN_A)).toContain("lineage-a");
      expect(spendFor(Q108, CHAIN_A)).toContain("stage 1.1");
      expect(spendFor(Q173, CHAIN_B)).toContain("slot 1");
      expect(spendFor(Q173, CHAIN_B)).toContain("CONSUME_FAILED");
      expect(spendFor(Q173, CHAIN_B)).toContain("runtime failed");
      expect(spendFor(Q173, CHAIN_C)).toContain("slot 2");
      expect(spendFor(Q173, CHAIN_C)).toContain("CONSUMED");
      expect(spendFor(Q173, CHAIN_C)).toContain("lineage-c");
      expect(spendFor(Q175, CHAIN_D)).toContain("slot 1");
      expect(spendFor(Q175, CHAIN_D)).toContain("pending");
      expect(labelBlock(Q108)).toContain("used 1/2");
      expect(labelBlock(Q108)).toContain("remaining 1");
      expect(labelBlock(Q173)).toContain("used 2/2");
      expect(labelBlock(Q173)).toContain("remaining 0");
      expect(labelBlock(Q175)).toContain("used 1/2");
      expect(labelBlock(Q175)).toContain("remaining 1");

      const revoke = await runCli(h, ["consent-revoke", h.repo, Q108, "scope revised"]);
      expect(revoke.status).toBe(0);
      // START's synchronous reserve IS reserveReviewConsent (sdd-service.ts
      // reserveTreeBoundConsent, called by buildReviewStartOp). This
      // harness has a broker socket and owner credential but no provider-backed
      // START: no real git candidate, stored chain binding or sddRuntime
      // provider is provisioned, so a reviewStart operation fails before the
      // reserve. Assert at the exact entry point START calls, not a store
      // helper. Positive control first: a funded label still reserves there.
      expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c000000000009", label: Q175 })?.slot).toBe(2);
      // The revoked arm refuses outright at that same entry point, and the
      // refusal appends no new RESERVED event to the revoked record.
      expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: CHAIN_A, label: Q108 })).toBeUndefined();
      const revokedRecord = reviewConsentList(h.ctx, "repo").records.find((record) => record.label === Q108)!;
      expect(revokedRecord.events.filter((event) => event.event === "RESERVED")).toHaveLength(1);
      const reArm = await runCli(h, ["consent-record", h.repo, Q108, "owner note", "--max-reviews", "2"]);
      expect(reArm.status).toBe(0);

      const after = await runCli(h, ["consent-list", h.repo]);
      expect(after.status).toBe(0);
      const armLine = (arm: number): string =>
        after.stdout.split("\n").find((line) => line.trim().startsWith(`arm ${arm}\t`)) ?? "";
      // The old arm's revoked state comes from its own REVOKED event, never
      // from the top-level state the re-record cleared. Its unused slot is
      // never spendable; the new arm still has its full capacity.
      const oldArm = armLine(1);
      const newArm = armLine(2);
      expect(oldArm).toContain("not spendable (revoked)");
      expect(oldArm).toContain("1 unused");
      expect(newArm).toContain("remaining 2");
      expect(newArm).not.toContain("not spendable");

      const refused = await runCli(h, ["consent-record", h.repo, Q108, "owner note", "--max-reviews", "2"]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("CONSENT_DUPLICATE_ACTIVE");
    } finally {
      h.server.shutdown();
    }
  });

  test("a CLI/broker day difference refuses CONSENT_DAY_CHANGED and persists no record", async () => {
    // No test clock in the production CLI: the two processes differ only by
    // TZ, and the zones above span 26 hours, so one always crosses the day.
    const h = await harness();
    try {
      const now = new Date();
      const brokerDay = localDay(now);
      const zone = differingZone(now, brokerDay);
      const cliDay = dayInZone(now, zone);
      const run = await runCli(
        h,
        ["consent-record", h.repo, Q108, "owner note", "--max-reviews", "2"],
        { TZ: zone },
      );
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("CONSENT_DAY_CHANGED");
      const bannerDay = /day (\d{4}-\d{2}-\d{2})/.exec(run.stdout)?.[1];
      expect(bannerDay).toBe(cliDay);
      expect(bannerDay).not.toBe(brokerDay);
      // The real broker persisted nothing: no record and no store file.
      expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(0);
      expect(existsSync(join(h.stateDir, "review-consent", "repo.json"))).toBe(false);
    } finally {
      h.server.shutdown();
    }
  });

  test("the banner day equals the day the broker persists", async () => {
    const h = await harness();
    try {
      const run = await runCli(h, ["consent-record", h.repo, Q108, "owner note", "--max-reviews", "2"]);
      expect(run.status).toBe(0);
      const bannerDay = /day (\d{4}-\d{2}-\d{2})/.exec(run.stdout)?.[1];
      const records = reviewConsentList(h.ctx, "repo").records;
      expect(records).toHaveLength(1);
      expect(records[0]!.events[0]!.day).toBe(bannerDay);
    } finally {
      h.server.shutdown();
    }
  });

  test("an owner proof lists and records; a missing or agent proof does neither", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const secret = readOwnerCredential(h.stateDir);
      const proofFor = (operation: string, labels: string[], note: string) =>
        buildOwnerProof(secret, operation, { projectDir: h.repo, labels, note });
      // Seed one record with a valid owner proof: the positive control for the
      // nonempty owner-only list below.
      const seed = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels: [Q108],
        note: "owner note",
        ownerProof: proofFor("reviewConsentRecord", [Q108], "owner note"),
      });
      expect(seed.ok).toBe(true);

      const listed = await client.request("reviewConsentList", "sandboxctl", {
        projectDir: h.repo,
        ownerProof: proofFor("reviewConsentList", [], ""),
      });
      expect(listed.ok).toBe(true);

      const noListProof = await client.request("reviewConsentList", "agent-session", { projectDir: h.repo });
      expect(noListProof.ok).toBe(false);
      expect(noListProof.error?.message).toContain("OWNER_PROOF_REQUIRED");

      const noRecordProof = await client.request("reviewConsentRecord", "agent-session", {
        projectDir: h.repo,
        labels: [Q173],
        note: "agent note",
      });
      expect(noRecordProof.ok).toBe(false);
      expect(noRecordProof.error?.message).toContain("OWNER_PROOF_REQUIRED");

      const forged = await client.request("reviewConsentRecord", "agent-session", {
        projectDir: h.repo,
        labels: [Q173],
        note: "agent note",
        ownerProof: "agent-supplied.invalid",
      });
      expect(forged.ok).toBe(false);
      expect(forged.error?.message).toContain("OWNER_PROOF_INVALID");

      // A forged proof is refused for the read path too, not only for record.
      const forgedList = await client.request("reviewConsentList", "agent-session", {
        projectDir: h.repo,
        ownerProof: "agent-supplied.invalid",
      });
      expect(forgedList.ok).toBe(false);
      expect(forgedList.error?.message).toContain("OWNER_PROOF_INVALID");
    } finally {
      client.close();
      h.server.shutdown();
    }
  });
});
