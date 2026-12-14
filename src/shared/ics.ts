/**
 * Shared validation, code-point safe text helpers, date normalization,
 * and RFC 5545 iCalendar (.ics) serialization for Takos Tasks.
 * Pure Web Standards — zero node:* or bun:* imports.
 */

export type TaskStatus = "todo" | "in_progress" | "done" | "cancelled";
export type TaskPriority = "low" | "medium" | "high" | "urgent";

export const VALID_STATUSES: readonly TaskStatus[] = ["todo", "in_progress", "done", "cancelled"];
export const VALID_PRIORITIES: readonly TaskPriority[] = ["low", "medium", "high", "urgent"];

export interface TaskLike {
  readonly id: string;
  readonly project_id: string | null;
  readonly project_name?: string | null;
  readonly title: string;
  readonly notes: string;
  readonly status: TaskStatus;
  readonly priority: TaskPriority;
  readonly due_date: string | null;
  readonly due_all_day: boolean;
  readonly tags: readonly string[];
  readonly completed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const textEncoder = new TextEncoder();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function codePointLength(str: string): number {
  let count = 0;
  for (const _ of str) count++;
  return count;
}

export function truncateCodePoints(str: string, maxCodePoints: number): string {
  const out: string[] = [];
  for (const ch of str) {
    if (out.length >= maxCodePoints) break;
    out.push(ch);
  }
  return out.join("");
}

export function isUuidLike(value: string): boolean {
  return UUID_RE.test(value.trim());
}

export function normalizeSlug(raw: string): string {
  return truncateCodePoints(
    raw
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, ""),
    64,
  );
}

export function normalizeTags(raw: readonly string[] | undefined): string[] {
  if (!raw || !Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || hasLoneSurrogate(item)) continue;
    const cleaned = truncateCodePoints(
      item
        .normalize("NFKC")
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_-]+/gu, "-")
        .replace(/^-+|-+$/gu, ""),
      48,
    );
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

export function normalizeHexColor(raw: string | undefined, fallback = "#646873"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

function isValidCivilDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 9998 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Validates and normalizes due dates:
 * - Date-only (`YYYY-MM-DD`): stored as civil all-day date (`dueAllDay = true`), years 1970..9998.
 * - Timestamp (`YYYY-MM-DDTHH:MM(:SS)?(Z|±HH:MM)`): requires explicit timezone offset (`Z` or `±HH:MM`).
 *   If `requestedAllDay === true`, preserves the input's civil date `YYYY-MM-DD` without timezone day shift.
 *   Otherwise normalizes to whole-second UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`).
 */
export function normalizeDueDate(
  raw: string | null | undefined,
  requestedAllDay?: boolean,
): { dueDate: string | null; allDay: boolean } {
  if (raw === null || raw === undefined) {
    return { dueDate: null, allDay: true };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { dueDate: null, allDay: true };
  }

  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidCivilDate(year, month, day)) {
      throw new Error(`Invalid calendar date (supported years 1970-9998): ${trimmed}`);
    }
    return { dueDate: trimmed, allDay: true };
  }

  const dateTimeMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/u.exec(
      trimmed,
    );
  if (!dateTimeMatch) {
    throw new Error(
      "due_date must be YYYY-MM-DD or an ISO-8601 timestamp with explicit timezone offset (Z or ±HH:MM)",
    );
  }
  const year = Number(dateTimeMatch[1]);
  const month = Number(dateTimeMatch[2]);
  const day = Number(dateTimeMatch[3]);
  const hour = Number(dateTimeMatch[4]);
  const minute = Number(dateTimeMatch[5]);
  const second = Number(dateTimeMatch[6] ?? "0");
  const tz = dateTimeMatch[7]!;

  if (!isValidCivilDate(year, month, day)) {
    throw new Error(`Invalid calendar date in due_date (supported years 1970-9998): ${trimmed}`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid time in due_date: ${trimmed}`);
  }
  if (tz !== "Z") {
    const tzH = Number(tz.slice(1, 3));
    const tzM = Number(tz.slice(4, 6));
    if (tzH > 23 || tzM > 59) {
      throw new Error(`Invalid timezone offset in due_date: ${trimmed}`);
    }
  }

  // Preserve the caller's civil calendar date when explicitly requesting all-day
  if (requestedAllDay === true) {
    return {
      dueDate: `${dateTimeMatch[1]}-${dateTimeMatch[2]}-${dateTimeMatch[3]}`,
      allDay: true,
    };
  }

  const parsed = new Date(
    `${dateTimeMatch[1]}-${dateTimeMatch[2]}-${dateTimeMatch[3]}T${dateTimeMatch[4]}:${dateTimeMatch[5]}:${String(second).padStart(2, "0")}${tz}`,
  );
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() < 1970 ||
    parsed.getUTCFullYear() > 9998
  ) {
    throw new Error(`due_date out of supported range (1970-9998): ${trimmed}`);
  }
  return { dueDate: parsed.toISOString().replace(/\.\d{3}Z$/u, "Z"), allDay: false };
}

/**
 * Strips disallowed ASCII control characters and escapes RFC 5545 §3.3.11 TEXT metacharacters.
 */
export function escapeIcsText(input: string): string {
  const cleaned = input
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");
  return cleaned
    .replace(/\\/gu, "\\\\")
    .replace(/;/gu, "\\;")
    .replace(/,/gu, "\\,")
    .replace(/\n/gu, "\\n");
}

/**
 * RFC 5545 §3.1 content line folding: wraps lines exceeding 75 UTF-8 octets
 * using CRLF + single space without splitting multi-byte UTF-8 characters.
 */
export function foldIcsLine(line: string): string {
  if (textEncoder.encode(line).byteLength <= 75) {
    return line;
  }
  const segments: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of line) {
    const chBytes = textEncoder.encode(ch).byteLength;
    if (currentBytes + chBytes > 75 && current.length > 0) {
      segments.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments.join("\r\n");
}

function formatUtcStamp(iso: string): string {
  const d = new Date(iso);
  const safe = Number.isNaN(d.getTime()) ? new Date(0) : d;
  const yyyy = String(safe.getUTCFullYear()).padStart(4, "0");
  const mm = String(safe.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(safe.getUTCDate()).padStart(2, "0");
  const hh = String(safe.getUTCHours()).padStart(2, "0");
  const mi = String(safe.getUTCMinutes()).padStart(2, "0");
  const ss = String(safe.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

function formatDateCompact(dateStr: string): string {
  return dateStr.slice(0, 10).replace(/-/gu, "");
}

function addOneHourUtcStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatUtcStamp(iso);
  return formatUtcStamp(new Date(d.getTime() + 60 * 60 * 1000).toISOString());
}

function mapPriorityToIcs(priority: TaskPriority): number {
  switch (priority) {
    case "urgent":
      return 1;
    case "high":
      return 3;
    case "medium":
      return 5;
    case "low":
      return 7;
  }
}

function mapTodoStatusToIcs(status: TaskStatus): string {
  switch (status) {
    case "done":
      return "COMPLETED";
    case "in_progress":
      return "IN-PROCESS";
    case "cancelled":
      return "CANCELLED";
    case "todo":
      return "NEEDS-ACTION";
  }
}

function sanitizeUidToken(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/gu, "-") || "task";
}

export function renderIcsHeader(options: { readonly calendarName?: string } = {}): string {
  const calName = escapeIcsText(options.calendarName ?? "Takos Tasks");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Takos Inc//Takos Tasks 0.1//EN",
    "CALSCALE:GREGORIAN",
    `X-WR-CALNAME:${calName}`,
  ];
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function renderTaskIcsChunk(task: TaskLike): string {
  const lines: string[] = [];
  const uidBase = sanitizeUidToken(task.id);
  const summary = escapeIcsText(task.title);
  const descParts: string[] = [];
  if (task.project_name) descParts.push(`Project: ${task.project_name}`);
  if (task.notes.trim()) descParts.push(task.notes.trim());
  const description = descParts.length > 0 ? escapeIcsText(descParts.join("\n\n")) : "";
  const categories = task.tags.map((t) => escapeIcsText(t)).filter(Boolean);
  const priorityNum = mapPriorityToIcs(task.priority);
  const lastModified = formatUtcStamp(task.updated_at);

  if (task.due_date) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${uidBase}-event@takos-tasks`);
    lines.push(`DTSTAMP:${lastModified}`);
    lines.push(`LAST-MODIFIED:${lastModified}`);
    if (task.due_all_day || task.due_date.length === 10) {
      // Per RFC 5545 §3.6.1, a VALUE=DATE DTSTART without DTEND spans 1 full calendar day
      lines.push(`DTSTART;VALUE=DATE:${formatDateCompact(task.due_date)}`);
    } else {
      lines.push(`DTSTART:${formatUtcStamp(task.due_date)}`);
      lines.push(`DTEND:${addOneHourUtcStamp(task.due_date)}`);
    }
    lines.push(`SUMMARY:${summary}`);
    if (description) lines.push(`DESCRIPTION:${description}`);
    if (categories.length > 0) lines.push(`CATEGORIES:${categories.join(",")}`);
    lines.push(`PRIORITY:${priorityNum}`);
    lines.push(`STATUS:${task.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`);
    lines.push("END:VEVENT");
  }

  lines.push("BEGIN:VTODO");
  lines.push(`UID:${uidBase}-todo@takos-tasks`);
  lines.push(`DTSTAMP:${lastModified}`);
  lines.push(`LAST-MODIFIED:${lastModified}`);
  lines.push(`SUMMARY:${summary}`);
  if (description) lines.push(`DESCRIPTION:${description}`);
  if (task.due_date) {
    if (task.due_all_day || task.due_date.length === 10) {
      lines.push(`DUE;VALUE=DATE:${formatDateCompact(task.due_date)}`);
    } else {
      lines.push(`DUE:${formatUtcStamp(task.due_date)}`);
    }
  }
  if (task.status === "done" && task.completed_at) {
    lines.push(`COMPLETED:${formatUtcStamp(task.completed_at)}`);
  }
  if (categories.length > 0) lines.push(`CATEGORIES:${categories.join(",")}`);
  lines.push(`PRIORITY:${priorityNum}`);
  lines.push(`STATUS:${mapTodoStatusToIcs(task.status)}`);
  lines.push("END:VTODO");

  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

export function renderIcsFooter(): string {
  return "END:VCALENDAR\r\n";
}

/**
 * Generates a standards-compliant RFC 5545 iCalendar (.ics) snapshot.
 * - Omits `METHOD:PUBLISH` (ordinary snapshot export per RFC 5545 §3.7.2 & §3.8.7.2)
 * - Uses each component's `updated_at` timestamp for `DTSTAMP`
 * - Emits a `VEVENT` for every dated task and a `VTODO` for every task
 * - Omits `COMPLETED` unless `status === "done"`
 */
export function generateIcsCalendar(
  tasks: readonly TaskLike[],
  options: { readonly calendarName?: string } = {},
): string {
  let out = renderIcsHeader(options);
  for (const task of tasks) {
    out += renderTaskIcsChunk(task);
  }
  out += renderIcsFooter();
  return out;
}
