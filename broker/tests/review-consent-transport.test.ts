/**
 * P1e t2 correction (F1 + F2): owner-only consent operations exercised through
 * the REAL Unix-socket request path, not direct handler calls.
 *
 * F1 — the broker must demand POSITIVE owner proof. A client that invents a
 * session id the store has never seen (the exact bypass the absence-based check
 * allowed) is refused with a typed policy error, while the same request carrying
 * a valid owner proof succeeds. A proof is bound to the operation and payload, so
 * a captured one cannot be replayed for a different project, label set or note,
 * and it expires after OWNER_PROOF_WINDOW_MS.
 *
 * F2 — record -> list -> revoke must work in sequence on one socket and across a
 * broker restart with the fixed `sandboxctl` identity, which requires these
 * operations to stay out of the session-touch path entirely (no state record is
 * created for that identity; asserted directly on the store, with a
 * session-touching operation as the positive control).
 *
 * Why an agent process cannot reach the credential is pinned here too: it is a
 * 0600 file directly under the broker state dir, NOT under review-clones (the
 * only state-dir path the installed nono profile grants the confined OpenCode
 * process), and sandbox workers have no host mount at all.
 *
 * F3 — the proof timestamp is INSIDE the HMAC, so a captured proof cannot be
 * renewed by swapping in a current in-window timestamp (which would re-arm a
 * revoked or expired consent). The tamper test below swaps the timestamp of a
 * captured, otherwise valid proof and expects OWNER_PROOF_INVALID; the
 * untampered proof is the positive control. Replay of the same payload inside the
 * 120 s window is a recorded, PARKED follow-up (bounded window is the accepted
 * mitigation).
 *
 * F4 — the credential is refused when the canonical state dir IS or LIES INSIDE a
 * root the confined agent can read (an S6 external read root, a registered
 * project root, or the review-clone root): mode 0600 does not exclude a same-UID
 * agent, so location is part of the boundary. A symlinked ancestor cannot hide an
 * exposed location.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import {
  OWNER_CREDENTIAL_FILE_NAME,
  OWNER_PROOF_WINDOW_MS,
  buildOwnerProof,
  ensureOwnerCredential,
  ownerCredentialPath,
  readOwnerCredential,
} from "../src/owner-auth.ts";
import { BrokerServer } from "../src/server.ts";
import { SessionStore } from "../src/state.ts";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Harness {
  root: string;
  repo: string;
  stateDir: string;
  socketPath: string;
  server: BrokerServer;
}

async function harness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "review-consent-transport-"));
  roots.push(root);
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  const socketPath = join(root, "broker.sock");
  mkdirSync(repo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const server = new BrokerServer(
    defaultConfig({ stateDir, socketPath, projects: [{ id: "repo", path: repo }] }),
  );
  await server.start();
  return { root, repo, stateDir, socketPath, server };
}

interface TransportResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

interface Client {
  request(operation: string, sessionID: string, payload?: unknown): Promise<TransportResponse>;
  close(): void;
}

/** One NDJSON connection, usable for a whole request sequence (the F2 shape). */
async function connect(socketPath: string): Promise<Client> {
  let rx = "";
  const pending = new Map<string, (response: TransportResponse) => void>();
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
          let frame: TransportResponse;
          try {
            frame = JSON.parse(line) as TransportResponse;
          } catch {
            continue;
          }
          pending.get(frame.id)?.(frame);
          pending.delete(frame.id);
        }
      },
      error() {
        /* the request timeout reports the failure */
      },
    },
  });
  return {
    request(operation, sessionID, payload) {
      const id = `${operation}-${++seq}`;
      return new Promise<TransportResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`broker did not answer ${operation}`));
        }, 5_000);
        pending.set(id, (response) => {
          clearTimeout(timer);
          resolve(response);
        });
        socket.write(`${JSON.stringify({ version: 1, id, operation, sessionID, payload })}\n`);
      });
    },
    close() {
      socket.end();
    },
  };
}

/** A refusal must be a typed policy error, never an internal failure. */
function refusal(response: TransportResponse): string {
  expect(response.ok).toBe(false);
  expect(response.error?.code).toBe("policy");
  return response.error?.message ?? "";
}

/** Q196: chain consent is recorded for one exact candidate tree. */
const bound = (label: string) => `${label}:${"b".repeat(40)}`;

function proofFor(h: Harness, operation: string, projectDir: string, labels: string[], note: string, now?: Date): string {
  return buildOwnerProof(readOwnerCredential(h.stateDir), operation, { projectDir, labels, note }, now);
}

describe("F1: forged fresh session ids are refused; a valid owner proof succeeds", () => {
  test("record and revoke without proof are refused over the main socket, then succeed with proof", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const labels = [bound("change-a")];
      const note = "owner confirmed";

      // The F1 bypass: a session id the store has never seen.
      const forgedRecord = await client.request("reviewConsentRecord", "forged-fresh-id", {
        projectDir: h.repo,
        labels,
        note,
      });
      expect(refusal(forgedRecord)).toMatch(/OWNER_PROOF_REQUIRED/);

      const forgedRevoke = await client.request("reviewConsentRevoke", "forged-fresh-id", {
        projectDir: h.repo,
        labels,
        note,
      });
      expect(refusal(forgedRevoke)).toMatch(/OWNER_PROOF_REQUIRED/);

      // A malformed proof and a stale proof are distinct typed refusals.
      const malformed = await client.request("reviewConsentRecord", "forged-fresh-id", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: "not-a-proof",
      });
      expect(refusal(malformed)).toMatch(/OWNER_PROOF_INVALID/);

      const stale = proofFor(h, "reviewConsentRecord", h.repo, labels, note, new Date(Date.now() - 600_000));
      const staleResponse = await client.request("reviewConsentRecord", "forged-fresh-id", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: stale,
      });
      expect(refusal(staleResponse)).toMatch(/OWNER_PROOF_STALE/);

      // Positive control: the same requests with the owner proof succeed.
      const valid = proofFor(h, "reviewConsentRecord", h.repo, labels, note);
      const recorded = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: valid,
      });
      expect(recorded.ok).toBe(true);
      const records = (recorded.result as { records: Array<{ label: string }> }).records;
      expect(records.map((record) => record.label)).toEqual([bound("change-a")]);

      const revoked = await client.request("reviewConsentRevoke", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: proofFor(h, "reviewConsentRevoke", h.repo, labels, note),
      });
      expect(revoked.ok).toBe(true);
      const revokedRecords = (revoked.result as { records: Array<{ revokedAt?: string }> }).records;
      expect(revokedRecords[0]!.revokedAt).toBeDefined();
    } finally {
      client.close();
      h.server.shutdown();
    }
  });

  test("a captured proof cannot be replayed for a different label set or note", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const captured = proofFor(h, "reviewConsentRecord", h.repo, [bound("change-a")], "owner confirmed");
      const widened = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels: [bound("change-a"), bound("change-b")],
        note: "owner confirmed",
        ownerProof: captured,
      });
      expect(refusal(widened)).toMatch(/OWNER_PROOF_INVALID/);

      const renoted = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels: [bound("change-a")],
        note: "a different statement",
        ownerProof: captured,
      });
      expect(refusal(renoted)).toMatch(/OWNER_PROOF_INVALID/);

      // Positive control: the untouched payload is accepted, so the refusals above
      // are about the binding, not about a broken proof.
      const exact = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels: [bound("change-a")],
        note: "owner confirmed",
        ownerProof: captured,
      });
      expect(exact.ok).toBe(true);
    } finally {
      client.close();
      h.server.shutdown();
    }
  });
});

describe("F3: the proof timestamp is inside the HMAC and cannot be renewed", () => {
  test("swapping in a current in-window timestamp is refused; the untampered proof is accepted", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const labels = [bound("change-a")];
      const note = "owner confirmed";
      // Signed one minute ago: still inside the 120 s window, so the proof is
      // genuinely usable. Only the timestamp will be swapped below.
      const captured = proofFor(h, "reviewConsentRecord", h.repo, labels, note, new Date(Date.now() - 60_000));
      const [capturedAt, tag] = captured.split(".") as [string, string];
      expect(Date.now() - Number(capturedAt)).toBeLessThan(OWNER_PROOF_WINDOW_MS);

      // F3: a captured proof could be renewed indefinitely when the timestamp sat
      // OUTSIDE the HMAC — the unchanged tag still verified against a current
      // timestamp, re-arming revoked or expired consent. It must now be refused.
      const renewed = `${Date.now()}.${tag}`;
      const tampered = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: renewed,
      });
      expect(refusal(tampered)).toMatch(/OWNER_PROOF_INVALID/);

      // Positive control: the same proof with its own timestamp is accepted, so
      // the refusal above is about the timestamp binding, not a broken proof.
      const accepted = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: captured,
      });
      expect(accepted.ok).toBe(true);
    } finally {
      client.close();
      h.server.shutdown();
    }
  });
});

describe("F2: record -> list -> revoke with the fixed sandboxctl identity", () => {
  test("the sequence succeeds on one socket", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const labels = [bound("change-a"), bound("change-b")];
      const note = "owner confirmed the schedule";
      const recorded = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: proofFor(h, "reviewConsentRecord", h.repo, labels, note),
      });
      expect(recorded.ok).toBe(true);

      const listed = await client.request("reviewConsentList", "sandboxctl", {
        projectDir: h.repo,
        ownerProof: proofFor(h, "reviewConsentList", h.repo, [], ""),
      });
      expect(listed.ok).toBe(true);
      expect((listed.result as { records: unknown[] }).records).toHaveLength(2);

      const revoked = await client.request("reviewConsentRevoke", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note: "scope revised",
        ownerProof: proofFor(h, "reviewConsentRevoke", h.repo, labels, "scope revised"),
      });
      expect(revoked.ok).toBe(true);
      for (const record of (revoked.result as { records: Array<{ revokedAt?: string }> }).records) {
        expect(record.revokedAt).toBeDefined();
      }
    } finally {
      client.close();
      h.server.shutdown();
    }
  });

  test("the sequence succeeds across a broker restart on the same state dir", async () => {
    const h = await harness();
    const labels = [bound("change-a")];
    const note = "owner confirmed";

    const first = await connect(h.socketPath);
    try {
      const recorded = await first.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: proofFor(h, "reviewConsentRecord", h.repo, labels, note),
      });
      expect(recorded.ok).toBe(true);
    } finally {
      first.close();
      h.server.shutdown();
    }

    // New server instance, same stateDir: the previously persisted record must be
    // readable and revocable — a session record left by the first process would
    // have blocked exactly this.
    const restarted = new BrokerServer(
      defaultConfig({ stateDir: h.stateDir, socketPath: h.socketPath, projects: [{ id: "repo", path: h.repo }] }),
    );
    await restarted.start();
    const second = await connect(h.socketPath);
    try {
      const listed = await second.request("reviewConsentList", "sandboxctl", {
        projectDir: h.repo,
        ownerProof: proofFor(h, "reviewConsentList", h.repo, [], ""),
      });
      expect(listed.ok).toBe(true);
      expect((listed.result as { records: Array<{ label: string }> }).records.map((record) => record.label)).toEqual([bound("change-a")]);

      const revoked = await second.request("reviewConsentRevoke", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note: "revoked after restart",
        ownerProof: proofFor(h, "reviewConsentRevoke", h.repo, labels, "revoked after restart"),
      });
      expect(revoked.ok).toBe(true);
    } finally {
      second.close();
      restarted.shutdown();
    }
  });

  test("these operations never create a session record for the owner identity", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const labels = [bound("change-a")];
      const note = "owner confirmed";
      expect(
        (
          await client.request("reviewConsentRecord", "sandboxctl", {
            projectDir: h.repo,
            labels,
            note,
            ownerProof: proofFor(h, "reviewConsentRecord", h.repo, labels, note),
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await client.request("reviewConsentList", "sandboxctl", {
            projectDir: h.repo,
            ownerProof: proofFor(h, "reviewConsentList", h.repo, [], ""),
          })
        ).ok,
      ).toBe(true);

      const store = new SessionStore(h.stateDir);
      expect(store.get("sandboxctl")).toBeUndefined();

      // Positive control: the assertion above is observable — a session-touching
      // operation DOES persist a record for its identity.
      const metrics = await client.request("metrics", "touch-probe");
      expect(metrics.ok).toBe(true);
      expect(store.get("touch-probe")).toBeDefined();
    } finally {
      client.close();
      h.server.shutdown();
    }
  });
});

describe("owner credential: provisioning and refusals", () => {
  function credentialDir(): string {
    const root = mkdtempSync(join(tmpdir(), "owner-credential-"));
    roots.push(root);
    return root;
  }

  test("startup provisions a 0600 secret directly under the state dir, outside review-clones", () => {
    const stateDir = credentialDir();
    const { path, created } = ensureOwnerCredential(stateDir);
    expect(created).toBe(true);
    expect(path).toBe(join(stateDir, OWNER_CREDENTIAL_FILE_NAME));
    expect(readOwnerCredential(stateDir)).toHaveLength(32);
    // R4: the published credential is exactly 0600 and no temp file survives.
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(stateDir)).toEqual([OWNER_CREDENTIAL_FILE_NAME]);
    // Not under review-clones: that is the ONLY state-dir path the installed nono
    // profile grants the confined OpenCode process, so no agent can read this.
    expect(path.startsWith(`${join(stateDir, "review-clones")}/`)).toBe(false);
    // A second call re-validates without rewriting.
    expect(ensureOwnerCredential(stateDir).created).toBe(false);
  });

  test("refuses a symlinked credential, a non-0600 credential and a missing credential", () => {
    const symlinked = credentialDir();
    mkdirSync(symlinked, { recursive: true });
    const target = join(symlinked, "elsewhere");
    ensureOwnerCredential(target);
    symlinkSync(ownerCredentialPath(target), ownerCredentialPath(symlinked));
    expect(() => ensureOwnerCredential(symlinked)).toThrow(/OWNER_CREDENTIAL_SYMLINK/);
    expect(() => readOwnerCredential(symlinked)).toThrow(/OWNER_CREDENTIAL_SYMLINK/);

    const loose = credentialDir();
    mkdirSync(loose, { recursive: true });
    writeFileSync(ownerCredentialPath(loose), Buffer.alloc(32, 1), { mode: 0o644 });
    expect(() => ensureOwnerCredential(loose)).toThrow(/OWNER_CREDENTIAL_MODE/);

    const missing = credentialDir();
    mkdirSync(missing, { recursive: true });
    expect(() => readOwnerCredential(missing)).toThrow(/OWNER_CREDENTIAL_MISSING/);

    const empty = credentialDir();
    mkdirSync(empty, { recursive: true });
    ensureOwnerCredential(empty);
    unlinkSync(ownerCredentialPath(empty));
    expect(() => readOwnerCredential(empty)).toThrow(/OWNER_CREDENTIAL_MISSING/);
  });

  test("R3: a state dir behind a symlinked ancestor provisions and reads", () => {
    const root = credentialDir();
    const real = join(root, "real");
    mkdirSync(real, { recursive: true });
    const alias = join(root, "alias");
    symlinkSync(real, alias, "dir");
    const stateDir = join(alias, "state");

    const { path, created } = ensureOwnerCredential(stateDir);
    expect(created).toBe(true);
    expect(path).toBe(join(stateDir, OWNER_CREDENTIAL_FILE_NAME));
    expect(readOwnerCredential(stateDir)).toHaveLength(32);
    // A second startup re-validates through the aliased path instead of aborting.
    expect(ensureOwnerCredential(stateDir).created).toBe(false);
  });

  test("R3: broker startup listens with a state dir behind a symlinked ancestor", async () => {
    const root = credentialDir();
    const repo = join(root, "repo");
    const real = join(root, "real");
    const socketPath = join(root, "broker.sock");
    mkdirSync(repo, { recursive: true });
    mkdirSync(real, { recursive: true });
    symlinkSync(real, join(root, "alias"), "dir");
    const stateDir = join(root, "alias", "state");
    const server = new BrokerServer(defaultConfig({ stateDir, socketPath, projects: [{ id: "repo", path: repo }] }));

    await server.start();
    try {
      expect(existsSync(socketPath)).toBe(true);
      expect(readOwnerCredential(stateDir)).toHaveLength(32);
    } finally {
      server.shutdown();
    }
  });

  test("R4: an interrupted provision is refused with a typed repair error, never trusted", () => {
    // A short credential left by an interrupted write: refused, named, not rotated.
    const shortDir = credentialDir();
    mkdirSync(shortDir, { recursive: true });
    writeFileSync(ownerCredentialPath(shortDir), Buffer.alloc(7, 3), { mode: 0o600 });
    expect(() => ensureOwnerCredential(shortDir)).toThrow(/OWNER_CREDENTIAL_INVALID/);
    expect(() => ensureOwnerCredential(shortDir)).toThrow(ownerCredentialPath(shortDir));
    expect(readFileSync(ownerCredentialPath(shortDir))).toHaveLength(7);

    // A wrong-mode credential is refused too (never silently chmod-repaired).
    const looseDir = credentialDir();
    mkdirSync(looseDir, { recursive: true });
    writeFileSync(ownerCredentialPath(looseDir), Buffer.alloc(32, 4), { mode: 0o644 });
    expect(() => ensureOwnerCredential(looseDir)).toThrow(/OWNER_CREDENTIAL_MODE/);

    // A leftover temp file is never mistaken for the credential.
    const tempDir = credentialDir();
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(tempDir, `${OWNER_CREDENTIAL_FILE_NAME}.tmp-1-deadbeef`), Buffer.alloc(32, 5), { mode: 0o600 });
    expect(() => readOwnerCredential(tempDir)).toThrow(/OWNER_CREDENTIAL_MISSING/);
    expect(ensureOwnerCredential(tempDir).created).toBe(true);
    expect(readOwnerCredential(tempDir)).toHaveLength(32);
  });

  /**
   * Owner-authorized 2026-11-17 (verbatim "Yes"): a healthy restart must not
   * create a file. Before this fix every startup wrote and fsync'd a temp
   * credential even with a valid credential already in place, so a full disk or
   * exhausted inodes failed a valid restart with OWNER_CREDENTIAL_WRITE.
   */
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  test.skipIf(isRoot)("a read-only state dir validates an existing credential and starts the broker", async () => {
    const root = credentialDir();
    const repo = join(root, "repo");
    const stateDir = join(root, "state");
    const socketPath = join(root, "broker.sock");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    // The previous run provisioned the credential and its store directories.
    ensureOwnerCredential(stateDir);
    const server = new BrokerServer(
      defaultConfig({ stateDir, socketPath, projects: [{ id: "repo", path: repo }] }),
    );
    // 0500: readable and searchable, but no entry may be created inside.
    chmodSync(stateDir, 0o500);
    try {
      // No temp file: the existing credential is validated in place.
      expect(ensureOwnerCredential(stateDir)).toEqual({
        path: join(stateDir, OWNER_CREDENTIAL_FILE_NAME),
        created: false,
      });
      await server.start();
      expect(existsSync(socketPath)).toBe(true);
      expect(readOwnerCredential(stateDir)).toHaveLength(32);
    } finally {
      chmodSync(stateDir, 0o700);
      server.shutdown();
    }
  });

  test.skipIf(isRoot)("positive control: a missing credential in a non-writable dir fails OWNER_CREDENTIAL_WRITE", () => {
    const stateDir = join(credentialDir(), "state");
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o500);
    try {
      // Provisioning IS attempted when nothing exists, so the test above cannot
      // pass vacuously: the blocked write is reported here.
      expect(() => ensureOwnerCredential(stateDir)).toThrow(/OWNER_CREDENTIAL_WRITE/);
      expect(existsSync(ownerCredentialPath(stateDir))).toBe(false);
    } finally {
      chmodSync(stateDir, 0o700);
    }
  });
});

/**
 * F4: a relocated state dir must never place the same-UID agent's owner
 * credential inside a root that agent can read. Mode 0600 is not an isolation
 * boundary against a same-UID process, so the LOCATION is enforced instead, on
 * both the provisioning and the read path.
 */
describe("F4: the owner credential may not live in an agent-readable root", () => {
  /** A tmp base with a project root the agent reads and its sibling state dir. */
  function layout(): { base: string; repo: string; stateDir: string; socketPath: string } {
    const base = mkdtempSync(join(tmpdir(), "owner-credential-f4-"));
    roots.push(base);
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    const socketPath = join(base, "broker.sock");
    mkdirSync(repo, { recursive: true });
    return { base, repo, stateDir, socketPath };
  }

  test("a state dir inside a registered project root is refused for provisioning AND reading", () => {
    const { repo, socketPath } = layout();
    const exposed = join(repo, "state");
    // The broker's own configuration registers the project root as agent-readable.
    defaultConfig({ stateDir: exposed, socketPath, projects: [{ id: "repo", path: repo }] });

    expect(() => ensureOwnerCredential(exposed)).toThrow(/OWNER_CREDENTIAL_EXPOSED/);
    // The refusal names the offending ROOT (never a secret) ...
    expect(() => ensureOwnerCredential(exposed)).toThrow(realpathSync(repo));
    // ... and provisioning never happened: nothing was created in the root.
    expect(existsSync(exposed)).toBe(false);

    // Read path: a 0600 credential already sitting there is never opened.
    mkdirSync(exposed, { recursive: true });
    writeFileSync(ownerCredentialPath(exposed), Buffer.alloc(32, 7), { mode: 0o600 });
    expect(() => readOwnerCredential(exposed)).toThrow(/OWNER_CREDENTIAL_EXPOSED/);
  });

  test("a symlinked state-dir ancestor cannot hide an exposed location", () => {
    const { base, repo, socketPath } = layout();
    const alias = join(base, "alias");
    symlinkSync(repo, alias, "dir");
    const throughAlias = join(alias, "state");
    defaultConfig({ stateDir: throughAlias, socketPath, projects: [{ id: "repo", path: repo }] });

    // Provisioning: the canonical location is inside the project root, so the
    // refusal fires before anything is created.
    expect(() => ensureOwnerCredential(throughAlias)).toThrow(/OWNER_CREDENTIAL_EXPOSED/);
    expect(existsSync(join(repo, "state"))).toBe(false);

    // Reading through the same alias is refused too, before any file is opened.
    mkdirSync(join(repo, "state"), { recursive: true });
    writeFileSync(ownerCredentialPath(join(repo, "state")), Buffer.alloc(32, 7), { mode: 0o600 });
    expect(() => readOwnerCredential(throughAlias)).toThrow(/OWNER_CREDENTIAL_EXPOSED/);
  });

  test("positive control: the default sibling state dir is provisioned and read under the same guard", () => {
    const { repo, stateDir, socketPath } = layout();
    defaultConfig({ stateDir, socketPath, projects: [{ id: "repo", path: repo }] });
    const { path, created } = ensureOwnerCredential(stateDir);
    expect(created).toBe(true);
    expect(path).toBe(join(stateDir, OWNER_CREDENTIAL_FILE_NAME));
    // The read path accepts it: only review-clones INSIDE the state dir is
    // agent-readable, and the credential is not under it.
    expect(readOwnerCredential(stateDir)).toHaveLength(32);
  });

  test("broker startup refuses to listen when the configured state dir is exposed", async () => {
    const { repo, socketPath } = layout();
    const exposed = join(repo, "state");
    const server = new BrokerServer(
      defaultConfig({ stateDir: exposed, socketPath, projects: [{ id: "repo", path: repo }] }),
    );
    await expect(server.start()).rejects.toThrow(/OWNER_CREDENTIAL_EXPOSED/);
    expect(existsSync(socketPath)).toBe(false);
    // The constructor may have created the state directory itself, but startup
    // never provisioned a credential inside the agent-readable root.
    expect(existsSync(ownerCredentialPath(exposed))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// S1: the owner proof binds an explicit per-label budget (Q175 U1).
// ---------------------------------------------------------------------------

describe("S1: the owner proof binds an explicit per-label budget", () => {
  test("an explicit-budget proof records; changing, removing or adding maxReviews invalidates it", async () => {
    const h = await harness();
    const client = await connect(h.socketPath);
    try {
      const secret = readOwnerCredential(h.stateDir);
      const note = "owner confirmed";
      const fieldsFor = (labels: string[], maxReviews?: number) => ({
        projectDir: h.repo,
        labels,
        note,
        ...(maxReviews === undefined ? {} : { maxReviews }),
      });
      const store = () => join(h.stateDir, "review-consent", "repo.json");

      const positive = buildOwnerProof(secret, "reviewConsentRecord", fieldsFor([bound("change-a")], 2));
      const recorded = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo, labels: [bound("change-a")], note, maxReviews: 2, ownerProof: positive,
      });
      expect(recorded.ok).toBe(true);
      const events = (recorded.result as { records: Array<{ events: Array<{ event: string; maxReviews?: number }> }> }).records[0]!.events;
      expect(events[0]!.maxReviews).toBe(2);

      const cases: Array<[string, string, string, Record<string, unknown>]> = [
        ["changed", bound("change-b"), buildOwnerProof(secret, "reviewConsentRecord", fieldsFor([bound("change-b")], 3)), { maxReviews: 2 }],
        ["removed", bound("change-c"), buildOwnerProof(secret, "reviewConsentRecord", fieldsFor([bound("change-c")])), { maxReviews: 2 }],
        ["added", bound("change-d"), buildOwnerProof(secret, "reviewConsentRecord", fieldsFor([bound("change-d")], 2)), {}],
      ];
      for (const [label, lab, proof, extra] of cases) {
        const before = readFileSync(store(), "utf8");
        const response = await client.request("reviewConsentRecord", "sandboxctl", {
          projectDir: h.repo, labels: [lab], note, ...extra, ownerProof: proof,
        });
        expect(refusal(response)).toMatch(/OWNER_PROOF_INVALID/);
        expect(readFileSync(store(), "utf8")).toBe(before);
      }

      // Absent-budget bytes are unchanged: a legacy proof still authorizes a
      // legacy payload and carries no budget. The seven-element candidate vector
      // is pinned by the candidate suite in review-consent.test.ts.
      const legacy = buildOwnerProof(secret, "reviewConsentRecord", fieldsFor([bound("legacy")]));
      const legacyRecord = await client.request("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo, labels: [bound("legacy")], note, ownerProof: legacy,
      });
      expect(legacyRecord.ok).toBe(true);
      const legacyEvents = (legacyRecord.result as { records: Array<{ events: Array<{ maxReviews?: number }> }> }).records[0]!.events;
      expect(legacyEvents[0]!.maxReviews).toBeUndefined();
    } finally {
      client.close();
      h.server.shutdown();
    }
  });
});
