/**
 * Text of the approval details panel (see tui.tsx). Pure: no TUI imports, so broker/tests/ can test it.
 *
 * The TUI prompt of OpenCode V2 shows only `Call tool <name>` for a plugin tool. The metadata of the request holds what the
 * owner approves. Parts of it come from an agent (a commit message, a rejection note), so the text is cleaned, and every
 * continuation row starts with a bar: a value cannot look like a different field.
 */
export interface PendingRequest {
  id: string;
  action: string;
  metadata?: Record<string, unknown>;
}

export interface DetailRow {
  label?: string;
  text: string;
}

/** Actions that the TUI prompt describes itself. */
const DESCRIBED_BY_HOST = new Set([
  "edit", "read", "list", "glob", "grep", "shell", "bash", "subagent", "task", "webfetch", "websearch", "lsp",
  "external_directory", "artifact_publish", "doom_loop",
]);

/** Marks for the host and the plugin, with no information for the owner. */
const MARKS = new Set(["hostOperation", "ownerConsent", "ownerOnly", "required", "host_review_start"]);

/** Text that opencode/plugins-v2/lib/approval-text.ts adds for OpenChamber to a request of our tools: it repeats the other fields. */
const REPEATED = new Set(["description", "content"]);

const FIRST = ["headline", "summary", "candidate", "baseCommit", "target"];
const LAST = ["preview"];
const BAR = "│ ";
const graphemes = new Intl.Segmenter();
const MIN_ROWS = 2;

/** The request that the prompt shows: the host keeps the current one while it is pending, then takes the first. */
export function trackRequest<T extends { id: string }>(pending: readonly T[], currentID: string | undefined): T | undefined {
  return pending.find((request) => request.id === currentID) ?? pending[0];
}

/**
 * The requests to describe, by the tracked one of each mode. In auto accept mode the prompt shows only requests with the
 * boolean mark `required`. A plugin cannot read the mode, so if the modes give different requests, the panel shows both.
 */
export function shownRequests<T extends PendingRequest>(pending: readonly T[], previous: { prompt?: string; auto?: string }) {
  const prompt = trackRequest(pending, previous.prompt);
  const auto = trackRequest(pending.filter((request) => request.metadata?.required === true), previous.auto);
  const requests = [prompt, auto].filter((request, index, all): request is T => request !== undefined && all.indexOf(request) === index);
  return { requests, ids: { prompt: prompt?.id, auto: auto?.id } };
}

/** Rows for one request, without its title. The prompt is below, so a small terminal must keep room for its buttons. */
export function rowBudget(terminalHeight: number, requests = 1): number {
  return Math.max(2, Math.floor(Math.min(31, terminalHeight - 16) / requests) - 1);
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value.join("\n");
  return JSON.stringify(value) ?? "";
}

export function clean(line: string): string {
  return line.replaceAll("\t", "  ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu, "\uFFFD");
}

function wrap(line: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const { segment: char } of graphemes.segment(line)) {
    const size = Bun.stringWidth(char);
    if (used + size > width && row !== "") {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += char;
    used += size;
  }
  rows.push(row);
  return rows;
}

function fieldsOf(metadata: Record<string, unknown>): [string, string][] {
  const fields = Object.entries(metadata)
    .filter(([name, value]) => !MARKS.has(name) && value !== undefined && value !== null)
    .map(([name, value]): [string, string] => [name, textOf(value).replace(/\r\n?/g, "\n").replace(/\n+$/, "")])
    .map(([name, text]): [string, string] => [name, /[^ \n]/.test(text) ? text : "(empty)"])
    .filter(([name, text]) => {
      if (name === "projectRoot") return text !== metadata.projectDir;
      if (name === "summary" && typeof metadata.headline === "string") return !text.startsWith(metadata.headline);
      return true;
    });
  const rank = (name: string) => (FIRST.includes(name) ? 0 : LAST.includes(name) ? 2 : 1);
  return fields.sort(([a], [b]) => rank(a) - rank(b));
}

/**
 * The rows of one request, at most `maxRows`. Undefined: the host prompt is sufficient. If the text is too long, each field
 * first gets two rows, then the fields share the rest in order. Text that is left out is always reported.
 */
export function detailRows(request: PendingRequest, width: number, maxRows: number): DetailRow[] | undefined {
  if (DESCRIBED_BY_HOST.has(request.action) || !request.metadata) return undefined;
  const ours = /^(sandbox|host)_/.test(request.action);
  const metadata = Object.fromEntries(Object.entries(request.metadata).filter(([name]) => !(ours && REPEATED.has(name))));
  const fields = fieldsOf(metadata).map(([name, text]) => {
    const label = `${clean(name)}: `;
    const lines = text.split("\n").map(clean);
    const inner = Math.max(8, width - BAR.length);
    // A one-line value stays beside its label. All other rows get the bar.
    if (lines.length === 1 && Bun.stringWidth(label + lines[0]!) <= width) return { name, rows: [{ label, text: lines[0]! }] as DetailRow[] };
    return { name, rows: [{ label, text: "" }, ...lines.flatMap((line) => wrap(line, inner)).map((row): DetailRow => ({ text: BAR + row }))] };
  });
  if (fields.length === 0) return undefined;
  const total = fields.reduce((sum, field) => sum + field.rows.length, 0);
  if (total <= maxRows) return fields.flatMap((field) => field.rows);

  let left = maxRows - 1; // the last row reports what is not shown
  const shown = fields.map((field) => {
    const count = Math.min(field.rows.length, MIN_ROWS);
    if (count > left) {
      left = 0;
      return 0;
    }
    left -= count;
    return count;
  });
  fields.forEach((field, index) => {
    if (shown[index] === 0) return;
    const extra = Math.min(left, field.rows.length - shown[index]!);
    shown[index]! += extra;
    left -= extra;
  });
  const cut = fields.filter((field, index) => shown[index]! < field.rows.length).map((field) => clean(field.name));
  const hidden = total - shown.reduce((sum, count) => sum + count, 0);
  const report = wrap(`${hidden} more rows not shown (${cut.join(", ")})`, Math.max(8, width - 2));
  return [
    ...fields.flatMap((field, index) => field.rows.slice(0, shown[index])),
    { text: report.length > 1 ? `${report[0]}…` : report[0]! },
  ];
}
