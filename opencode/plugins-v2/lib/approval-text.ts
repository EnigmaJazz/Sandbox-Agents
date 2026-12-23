/**
 * Approval text for the OpenChamber permission card (docs/config-manifest-host-tools.md). Pure and dependency-free.
 *
 * For a plugin tool the card shows only the tool name and puts the metadata behind a closed "Show details" line. The card
 * shows `description` (one paragraph) and `content` (a scrolling block that keeps line breaks) without a tap, and then
 * drops "Show details". The two texts together therefore hold EVERY metadata field: nothing that the owner approves is hidden.
 *
 * Parts of the metadata come from an agent (a commit message, a rejection note). Control and invisible characters are made
 * visible BEFORE any trim. Only a real field starts with the field mark, and each row of a multi-line value starts with a
 * bar: a value cannot look like a different field, also when the card wraps a long row.
 *
 * Delivery is manual (S17): the USER reviews this diff and installs the exact bytes.
 */

/** Keys that the card reads itself. A tool value under one of these would replace or hide the text built here. */
const CARD_KEYS = new Set(["command", "content", "action", "operation", "description"]);

/** The fields to read first: the card block shows about five rows before the owner scrolls. */
const FIRST = ["headline", "summary", "candidate", "baseCommit", "target"];
/** Marks for the host and the plugin, then long text: they must not push a useful field out of view. */
const LAST = ["ownerConsent", "ownerOnly", "required", "host_review_start", "hostOperation", "preview"];

/** Fields that `content` leaves out, but only if the paragraph shows their exact text. */
const IN_PARAGRAPH = new Set(["headline", "summary", "consentText"]);

const MARK = "▸";
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800▸]/gu;

function clean(line: string): string {
  return line.replaceAll("\t", "  ").replace(HIDDEN, "\uFFFD");
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) return value.join("\n");
  return JSON.stringify(value) ?? "";
}

function fieldText(name: string, value: unknown): string {
  const lines = textOf(value).replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").map(clean);
  if (lines.length === 1) return `${MARK} ${clean(name)}: ${lines[0]!.trim() ? lines[0] : "(empty)"}`;
  return [`${MARK} ${clean(name)}:`, ...lines.map((line) => `│ ${line}`)].join("\n");
}

/** The metadata of a V2 permission request, plus the two texts that the card shows. The original fields stay as they are. */
export function withApprovalText(metadata: Record<string, unknown>): Record<string, unknown> {
  const fields = Object.entries(metadata)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]): [string, unknown] => [CARD_KEYS.has(name) ? `tool_${name}` : name, value]);
  if (fields.length === 0) return {};

  const rank = (name: string) => (FIRST.includes(name) ? FIRST.indexOf(name) : LAST.includes(name) ? FIRST.length + 1 + LAST.indexOf(name) : FIRST.length);
  const description = [metadata.summary, metadata.consentText]
    .filter((text): text is string => typeof text === "string" && text.trim() !== "")
    .map((text) => text.split(/\r\n?|\n/).map(clean).join(" ").replace(/ +/g, " ").trim().replace(/(?<![.!?])$/, "."))
    .join(" ");
  const content = fields
    .filter(([name, value]) => !(IN_PARAGRAPH.has(name) && typeof value === "string" && value !== "" && description.includes(value) && (name !== "headline" || String(metadata.summary).startsWith(value))))
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, value]) => fieldText(name, value))
    .join("\n");
  return { ...Object.fromEntries(fields), ...(description ? { description } : {}), ...(content ? { content } : {}) };
}
