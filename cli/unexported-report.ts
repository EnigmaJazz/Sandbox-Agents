/**
 * Q145: the owner-facing text of `sandboxctl inspect-unexported` and
 * `force-release`. Every field comes from inside the worker VM (file names,
 * ref names, commit subjects), so each one is escaped before it reaches the
 * terminal: a name holding ESC sequences, newlines or bidi overrides must not
 * be able to hide or forge lines of the loss report the owner consents to.
 */

export interface UnexportedReportView {
  sessionID: string;
  state: string;
  workerName: string;
  exportedCommit: string;
  outerStatus: string[];
  outerRefs: string;
  gitlinks: Array<{ path: string; commit: string }>;
  nestedRepos: Array<{ path: string; status: string; refs: string; recentCommits: string }>;
  fingerprint: { meta: string; content: string; files: number };
  lossDigest: string;
}

// C0 controls, DEL, C1 controls, line/paragraph separators, bidi embeddings,
// overrides and isolates, plus the backslash so escapes stay unambiguous.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\\]/g;

/** One terminal-safe line: every unsafe character becomes a visible escape. */
export function escapeForTerminal(value: unknown): string {
  return String(value).replace(UNSAFE, (ch) => {
    if (ch === "\\") return "\\\\";
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`;
  });
}

const lines = (text: string) => text.split("\n").filter((line) => line.length > 0);

/** The report as terminal-safe lines; no line can contain a raw control character. */
export function formatUnexportedReport(report: UnexportedReportView): string[] {
  const e = escapeForTerminal;
  const out: string[] = [
    `session:          ${e(report.sessionID)} (${e(report.state)})`,
    `worker:           ${e(report.workerName)}`,
    `exported (KEPT):  ${e(report.exportedCommit)}`,
    `outer changes:    ${report.outerStatus.length === 0 ? "(none)" : ""}`,
    ...report.outerStatus.map((entry) => `  ${e(entry)}`),
    `outer refs (only HEAD's commit is kept):`,
    ...lines(report.outerRefs).map((line) => `  ${e(line)}`),
    `gitlinks:         ${report.gitlinks.length === 0 ? "(none)" : ""}`,
    ...report.gitlinks.map((link) => `  ${e(link.path)} -> ${e(link.commit)}`),
    `nested repositories (contents NOT in the export): ${report.nestedRepos.length === 0 ? "(none)" : ""}`,
  ];
  for (const repo of report.nestedRepos) {
    out.push(`  == ${e(repo.path)}`);
    for (const line of lines(repo.status)) out.push(`     status  ${e(line)}`);
    for (const line of lines(repo.refs)) out.push(`     ref     ${e(line)}`);
    for (const line of lines(repo.recentCommits)) out.push(`     commit  ${e(line)}`);
  }
  out.push(
    `files in /work:   ${e(report.fingerprint.files)} (all destroyed except what the export holds)`,
    `content digest:   ${e(report.fingerprint.content)}`,
    `loss digest:      ${e(report.lossDigest)}`,
  );
  return out;
}
