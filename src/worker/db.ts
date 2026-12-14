/**
 * Transactional SQLite repository layer for Takos Tasks.
 * Powered by `@takos-inc/edge-kit/sqlite` (dual Edge SQLiteDatabase/1.0.0 + Cloudflare D1).
 * Hardened against:
 * - 8 MiB Edge SQLite result envelope limits (lightweight list projections + bounded export paging)
 * - Concurrent update lost-updates & orphaned FTS rows (optimistic `revision` guards in atomic transactions)
 * - Project ID vs slug namespace collisions (exact ID priority + UUID slug rejection)
 * - Surrogate-pair corruption (code-point length validation) & NFKC FTS normalization parity
 */

import {
  createEdgeSqliteClient,
  type AnySqliteBinding,
  type EdgeSqlValue,
  type SqlStatement,
} from "@takos-inc/edge-kit/sqlite";
import {
  codePointLength,
  hasLoneSurrogate,
  isUuidLike,
  normalizeDueDate,
  normalizeHexColor,
  normalizeSlug,
  normalizeTags,
  truncateCodePoints,
  VALID_PRIORITIES,
  VALID_STATUSES,
  type TaskPriority,
  type TaskStatus,
} from "../shared/ics";

const textEncoder = new TextEncoder();
const MAX_NOTES_BYTES = 128 * 1024;
const MAX_TITLE_CODE_POINTS = 240;
const MAX_PROJECT_NAME_CODE_POINTS = 120;
const MAX_EXPORT_TASKS = 2000;
const MAX_EXPORT_BYTES = 4 * 1024 * 1024;
const EXPORT_PAGE_SIZE = 25;

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export interface ProjectRecord {
  id: string;
  name: string;
  slug: string;
  color: string;
  position: number;
  open_count: number;
  total_count: number;
  created_at: string;
  updated_at: string;
}

export interface TaskSummary {
  id: string;
  project_id: string | null;
  project_name: string | null;
  project_color: string | null;
  title: string;
  notes_excerpt: string;
  has_notes: boolean;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string | null;
  due_all_day: boolean;
  tags: string[];
  completed_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface TaskRecord extends TaskSummary {
  notes: string;
}

export type TaskView = "all" | "inbox" | "today" | "upcoming" | "overdue" | "completed";

interface RawTaskSummaryRow {
  id: string;
  project_id: string | null;
  project_name: string | null;
  project_color: string | null;
  title: string;
  notes_excerpt: string;
  has_notes: number;
  status: string;
  priority: string;
  due_date: string | null;
  due_all_day: number;
  tags_json: string;
  completed_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface RawTaskFullRow extends Omit<RawTaskSummaryRow, "notes_excerpt" | "has_notes"> {
  notes: string;
}

interface RawProjectRow {
  id: string;
  name: string;
  slug: string;
  color: string;
  position: number;
  open_count: number;
  total_count: number;
  created_at: string;
  updated_at: string;
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

function makeNotesExcerpt(notes: string): string {
  const flat = notes.replace(/\s+/gu, " ").trim();
  if (codePointLength(flat) <= 200) return flat;
  return `${truncateCodePoints(flat, 197)}...`;
}

function rowToTaskSummary(row: RawTaskSummaryRow): TaskSummary {
  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name ?? null,
    project_color: row.project_color ?? null,
    title: row.title,
    notes_excerpt: makeNotesExcerpt(row.notes_excerpt ?? ""),
    has_notes: Number(row.has_notes) === 1,
    status: (VALID_STATUSES.includes(row.status as TaskStatus)
      ? row.status
      : "todo") as TaskStatus,
    priority: (VALID_PRIORITIES.includes(row.priority as TaskPriority)
      ? row.priority
      : "medium") as TaskPriority,
    due_date: row.due_date ?? null,
    due_all_day: Number(row.due_all_day) === 1,
    tags: parseTagsJson(row.tags_json),
    completed_at: row.completed_at ?? null,
    revision: Number(row.revision ?? 1),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToTask(row: RawTaskFullRow): TaskRecord {
  const notes = row.notes ?? "";
  return {
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name ?? null,
    project_color: row.project_color ?? null,
    title: row.title,
    notes,
    notes_excerpt: makeNotesExcerpt(notes),
    has_notes: notes.length > 0,
    status: (VALID_STATUSES.includes(row.status as TaskStatus)
      ? row.status
      : "todo") as TaskStatus,
    priority: (VALID_PRIORITIES.includes(row.priority as TaskPriority)
      ? row.priority
      : "medium") as TaskPriority,
    due_date: row.due_date ?? null,
    due_all_day: Number(row.due_all_day) === 1,
    tags: parseTagsJson(row.tags_json),
    completed_at: row.completed_at ?? null,
    revision: Number(row.revision ?? 1),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeFtsText(raw: string): string {
  return raw.normalize("NFKC");
}

export function buildSafeFtsQuery(raw: string): string | null {
  const tokens = raw
    .normalize("NFKC")
    .trim()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tok) => tok.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((tok) => `"${tok}"*`).join(" ");
}

export function clampLimit(raw: unknown, fallback = 50, max = 90): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

export function clampOffset(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(100_000, Math.floor(n));
}

function validateBoundedText(value: string, fieldName: string, maxCodePoints: number): string {
  if (hasLoneSurrogate(value)) {
    throw new ValidationError(`${fieldName} contains invalid UTF-16 surrogate code units`);
  }
  const trimmed = value.trim();
  if (codePointLength(trimmed) > maxCodePoints) {
    throw new ValidationError(`${fieldName} exceeds ${maxCodePoints} characters`);
  }
  return trimmed;
}

function buildGuardedIndexStatements(task: {
  id: string;
  revision: number;
  title: string;
  notes: string;
  tags: readonly string[];
}): SqlStatement[] {
  const stmts: SqlStatement[] = [];
  stmts.push({
    sql: "DELETE FROM task_tags WHERE task_id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND revision = ?)",
    params: [task.id, task.id, task.revision],
  });
  for (let i = 0; i < task.tags.length; i += 25) {
    const chunk = task.tags.slice(i, i + 25);
    const valuesSql = chunk.map(() => "(?, ?)").join(", ");
    const params: EdgeSqlValue[] = [];
    for (const tag of chunk) params.push(task.id, tag);
    params.push(task.id, task.revision);
    stmts.push({
      sql: `INSERT OR IGNORE INTO task_tags (task_id, tag)
            SELECT v.column1, v.column2
            FROM (VALUES ${valuesSql}) AS v
            WHERE EXISTS (SELECT 1 FROM tasks WHERE id = ? AND revision = ?)`,
      params,
    });
  }
  stmts.push({
    sql: "DELETE FROM tasks_fts WHERE task_id = ? AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND revision = ?)",
    params: [task.id, task.id, task.revision],
  });
  stmts.push({
    sql: `INSERT INTO tasks_fts (task_id, title, notes, tags)
          SELECT id, ?, ?, ? FROM tasks WHERE id = ? AND revision = ?`,
    params: [
      normalizeFtsText(task.title),
      normalizeFtsText(task.notes),
      normalizeFtsText(task.tags.join(" ")),
      task.id,
      task.revision,
    ],
  });
  return stmts;
}

export async function listProjects(binding: AnySqliteBinding): Promise<ProjectRecord[]> {
  const db = createEdgeSqliteClient(binding);
  const rows = await db.query<RawProjectRow>(
    `SELECT p.id, p.name, p.slug, p.color, p.position, p.created_at, p.updated_at,
            COUNT(t.id) AS total_count,
            SUM(CASE WHEN t.status IN ('todo', 'in_progress') THEN 1 ELSE 0 END) AS open_count
     FROM projects p
     LEFT JOIN tasks t ON t.project_id = p.id
     GROUP BY p.id
     ORDER BY p.position ASC, p.name ASC, p.id ASC
     LIMIT 200`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    color: r.color,
    position: Number(r.position ?? 0),
    open_count: Number(r.open_count ?? 0),
    total_count: Number(r.total_count ?? 0),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export async function findProjectById(
  binding: AnySqliteBinding,
  id: string,
): Promise<ProjectRecord | null> {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const db = createEdgeSqliteClient(binding);
  const row = await db.queryFirst<RawProjectRow>(
    `SELECT p.id, p.name, p.slug, p.color, p.position, p.created_at, p.updated_at,
            COUNT(t.id) AS total_count,
            SUM(CASE WHEN t.status IN ('todo', 'in_progress') THEN 1 ELSE 0 END) AS open_count
     FROM projects p
     LEFT JOIN tasks t ON t.project_id = p.id
     WHERE p.id = ?
     GROUP BY p.id
     LIMIT 1`,
    [trimmed],
  );
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    color: row.color,
    position: Number(row.position ?? 0),
    open_count: Number(row.open_count ?? 0),
    total_count: Number(row.total_count ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Resolves a project by exact ID first; falls back to slug lookup only when no ID matches.
 */
export async function findProjectByIdOrSlug(
  binding: AnySqliteBinding,
  idOrSlug: string,
): Promise<ProjectRecord | null> {
  const byId = await findProjectById(binding, idOrSlug);
  if (byId) return byId;
  const slug = normalizeSlug(idOrSlug);
  if (!slug) return null;
  const db = createEdgeSqliteClient(binding);
  const row = await db.queryFirst<RawProjectRow>(
    `SELECT p.id, p.name, p.slug, p.color, p.position, p.created_at, p.updated_at,
            COUNT(t.id) AS total_count,
            SUM(CASE WHEN t.status IN ('todo', 'in_progress') THEN 1 ELSE 0 END) AS open_count
     FROM projects p
     LEFT JOIN tasks t ON t.project_id = p.id
     WHERE p.slug = ?
     GROUP BY p.id
     LIMIT 1`,
    [slug],
  );
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    color: row.color,
    position: Number(row.position ?? 0),
    open_count: Number(row.open_count ?? 0),
    total_count: Number(row.total_count ?? 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function createProject(
  binding: AnySqliteBinding,
  input: { name: string; slug?: string; color?: string },
): Promise<ProjectRecord> {
  const name = validateBoundedText(input.name, "Project name", MAX_PROJECT_NAME_CODE_POINTS);
  if (!name) throw new ValidationError("Project name is required");

  const id = crypto.randomUUID();
  let slug: string;
  if (input.slug && input.slug.trim()) {
    slug = normalizeSlug(input.slug);
    if (!slug) throw new ValidationError("Project slug is invalid");
    if (isUuidLike(slug)) {
      throw new ValidationError("Project slug cannot use UUID format");
    }
  } else {
    const derived = normalizeSlug(name);
    slug = derived && !isUuidLike(derived) ? derived : `project-${id.slice(0, 8)}`;
  }

  const color = normalizeHexColor(input.color);
  const now = new Date().toISOString();

  const db = createEdgeSqliteClient(binding);
  try {
    await db.execute(
      `INSERT INTO projects (id, name, slug, color, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
      [id, name, slug, color, now, now],
    );
  } catch (err) {
    if (err instanceof Error && /UNIQUE/iu.test(err.message)) {
      throw new ConflictError(`Project with slug "${slug}" already exists`);
    }
    throw err;
  }

  return {
    id,
    name,
    slug,
    color,
    position: 0,
    open_count: 0,
    total_count: 0,
    created_at: now,
    updated_at: now,
  };
}

export async function updateProject(
  binding: AnySqliteBinding,
  id: string,
  input: { name?: string; color?: string },
): Promise<ProjectRecord | null> {
  const existing = await findProjectById(binding, id);
  if (!existing) return null;
  const name =
    input.name !== undefined
      ? validateBoundedText(input.name, "Project name", MAX_PROJECT_NAME_CODE_POINTS)
      : existing.name;
  if (!name) throw new ValidationError("Project name cannot be empty");
  const color = input.color !== undefined ? normalizeHexColor(input.color) : existing.color;
  const now = new Date().toISOString();
  const db = createEdgeSqliteClient(binding);
  await db.execute("UPDATE projects SET name = ?, color = ?, updated_at = ? WHERE id = ?", [
    name,
    color,
    now,
    existing.id,
  ]);
  return { ...existing, name, color, updated_at: now };
}

export async function deleteProject(
  binding: AnySqliteBinding,
  id: string,
): Promise<ProjectRecord | null> {
  const existing = await findProjectById(binding, id);
  if (!existing) return null;
  const db = createEdgeSqliteClient(binding);
  await db.transaction([
    { sql: "UPDATE tasks SET project_id = NULL WHERE project_id = ?", params: [existing.id] },
    { sql: "DELETE FROM projects WHERE id = ?", params: [existing.id] },
  ]);
  return existing;
}

export async function getTaskById(
  binding: AnySqliteBinding,
  id: string,
): Promise<TaskRecord | null> {
  const trimmed = id.trim();
  if (!trimmed) return null;
  const db = createEdgeSqliteClient(binding);
  const row = await db.queryFirst<RawTaskFullRow>(
    `SELECT t.id, t.project_id, p.name AS project_name, p.color AS project_color,
            t.title, t.notes, t.status, t.priority, t.due_date, t.due_all_day,
            t.tags_json, t.completed_at, t.revision, t.created_at, t.updated_at
     FROM tasks t
     LEFT JOIN projects p ON p.id = t.project_id
     WHERE t.id = ?
     LIMIT 1`,
    [trimmed],
  );
  return row ? rowToTask(row) : null;
}

export interface ListTasksOptions {
  query?: string;
  view?: TaskView;
  project_id?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  tag?: string;
  limit?: number;
  offset?: number;
  nowIso?: string;
}

export interface TaskCounts {
  all_open: number;
  inbox: number;
  today: number;
  upcoming: number;
  overdue: number;
  completed: number;
}

export async function getTaskCounts(
  binding: AnySqliteBinding,
  nowIso = new Date().toISOString(),
): Promise<TaskCounts> {
  const db = createEdgeSqliteClient(binding);
  const todayStr = nowIso.slice(0, 10);
  const row = await db.queryFirst<{
    all_open: number;
    inbox: number;
    today: number;
    upcoming: number;
    overdue: number;
    completed: number;
  }>(
    `SELECT
       SUM(CASE WHEN status IN ('todo', 'in_progress') THEN 1 ELSE 0 END) AS all_open,
       SUM(CASE WHEN status IN ('todo', 'in_progress') AND project_id IS NULL THEN 1 ELSE 0 END) AS inbox,
       SUM(CASE WHEN status IN ('todo', 'in_progress') AND due_date IS NOT NULL AND substr(due_date, 1, 10) = ? THEN 1 ELSE 0 END) AS today,
       SUM(CASE WHEN status IN ('todo', 'in_progress') AND due_date IS NOT NULL AND substr(due_date, 1, 10) >= ? THEN 1 ELSE 0 END) AS upcoming,
       SUM(CASE WHEN status IN ('todo', 'in_progress') AND due_date IS NOT NULL AND substr(due_date, 1, 10) < ? THEN 1 ELSE 0 END) AS overdue,
       SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS completed
     FROM tasks`,
    [todayStr, todayStr, todayStr],
  );
  return {
    all_open: Number(row?.all_open ?? 0),
    inbox: Number(row?.inbox ?? 0),
    today: Number(row?.today ?? 0),
    upcoming: Number(row?.upcoming ?? 0),
    overdue: Number(row?.overdue ?? 0),
    completed: Number(row?.completed ?? 0),
  };
}

export async function listTasks(
  binding: AnySqliteBinding,
  options: ListTasksOptions = {},
): Promise<{
  tasks: TaskSummary[];
  total: number;
  limit: number;
  offset: number;
  counts: TaskCounts;
}> {
  const db = createEdgeSqliteClient(binding);
  const limit = clampLimit(options.limit, 50, 90);
  const offset = clampOffset(options.offset);
  const nowIso = options.nowIso ?? new Date().toISOString();
  const todayStr = nowIso.slice(0, 10);
  const rawQuery = options.query?.trim() ?? "";
  const ftsQuery = rawQuery ? buildSafeFtsQuery(rawQuery) : null;
  const tag = options.tag ? normalizeTags([options.tag])[0] : undefined;

  // Non-empty query containing zero searchable tokens (e.g. punctuation/emoji only) returns empty set
  if (rawQuery.length > 0 && !ftsQuery) {
    return {
      tasks: [],
      total: 0,
      limit,
      offset,
      counts: await getTaskCounts(binding, nowIso),
    };
  }

  const whereParts: string[] = [];
  const params: EdgeSqlValue[] = [];

  if (ftsQuery) {
    whereParts.push("tasks_fts MATCH ?");
    params.push(ftsQuery);
  }

  if (options.project_id) {
    if (options.project_id === "none") {
      whereParts.push("t.project_id IS NULL");
    } else {
      whereParts.push("t.project_id = ?");
      params.push(options.project_id);
    }
  }

  // Apply explicit status and schedule view independently so combinations compose predictably
  if (options.status && VALID_STATUSES.includes(options.status)) {
    whereParts.push("t.status = ?");
    params.push(options.status);
  }

  if (options.view) {
    switch (options.view) {
      case "inbox":
        whereParts.push("t.status IN ('todo', 'in_progress') AND t.project_id IS NULL");
        break;
      case "today":
        whereParts.push(
          "t.status IN ('todo', 'in_progress') AND t.due_date IS NOT NULL AND substr(t.due_date, 1, 10) = ?",
        );
        params.push(todayStr);
        break;
      case "upcoming":
        whereParts.push(
          "t.status IN ('todo', 'in_progress') AND t.due_date IS NOT NULL AND substr(t.due_date, 1, 10) >= ?",
        );
        params.push(todayStr);
        break;
      case "overdue":
        whereParts.push(
          "t.status IN ('todo', 'in_progress') AND t.due_date IS NOT NULL AND substr(t.due_date, 1, 10) < ?",
        );
        params.push(todayStr);
        break;
      case "completed":
        whereParts.push("t.status = 'done'");
        break;
      case "all":
        break;
    }
  }

  if (options.priority && VALID_PRIORITIES.includes(options.priority)) {
    whereParts.push("t.priority = ?");
    params.push(options.priority);
  }

  if (tag) {
    whereParts.push("EXISTS (SELECT 1 FROM task_tags tg WHERE tg.task_id = t.id AND tg.tag = ?)");
    params.push(tag);
  }

  const fromSql = ftsQuery
    ? "FROM tasks_fts f JOIN tasks t ON t.id = f.task_id LEFT JOIN projects p ON p.id = t.project_id"
    : "FROM tasks t LEFT JOIN projects p ON p.id = t.project_id";
  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

  const orderSql = ftsQuery
    ? "ORDER BY bm25(tasks_fts), CASE WHEN t.status = 'done' THEN 1 ELSE 0 END ASC, t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC, t.id ASC"
    : options.view === "completed"
      ? "ORDER BY t.completed_at DESC, t.updated_at DESC, t.id ASC"
      : `ORDER BY
           CASE WHEN t.status IN ('todo', 'in_progress') THEN 0 ELSE 1 END ASC,
           t.due_date IS NULL ASC,
           t.due_date ASC,
           CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END ASC,
           t.updated_at DESC,
           t.id ASC`;

  const countRow = await db.queryFirst<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt ${fromSql} ${whereSql}`,
    params,
  );

  // Project bounded notes_excerpt (240 chars) instead of full 128 KiB notes to stay far under 8 MiB result cap
  const rows = await db.query<RawTaskSummaryRow>(
    `SELECT t.id, t.project_id, p.name AS project_name, p.color AS project_color,
            t.title, substr(t.notes, 1, 240) AS notes_excerpt,
            CASE WHEN length(t.notes) > 0 THEN 1 ELSE 0 END AS has_notes,
            t.status, t.priority, t.due_date, t.due_all_day,
            t.tags_json, t.completed_at, t.revision, t.created_at, t.updated_at
     ${fromSql}
     ${whereSql}
     ${orderSql}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  const counts = await getTaskCounts(binding, nowIso);
  return {
    tasks: rows.map(rowToTaskSummary),
    total: Number(countRow?.cnt ?? 0),
    limit,
    offset,
    counts,
  };
}

export async function listTags(
  binding: AnySqliteBinding,
): Promise<{ tag: string; count: number }[]> {
  const db = createEdgeSqliteClient(binding);
  const rows = await db.query<{ tag: string; count: number }>(
    `SELECT tag, COUNT(*) AS count
     FROM task_tags
     GROUP BY tag
     ORDER BY count DESC, tag ASC
     LIMIT 200`,
  );
  return rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
}

export interface CreateTaskInput {
  title: string;
  notes?: string;
  project_id?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  due_date?: string | null;
  due_all_day?: boolean;
  tags?: string[];
}

export async function createTask(
  binding: AnySqliteBinding,
  input: CreateTaskInput,
): Promise<TaskRecord> {
  const db = createEdgeSqliteClient(binding);
  const title = validateBoundedText(input.title, "Task title", MAX_TITLE_CODE_POINTS);
  if (!title) throw new ValidationError("Task title is required");

  const rawNotes = input.notes ?? "";
  if (hasLoneSurrogate(rawNotes)) {
    throw new ValidationError("Task notes contain invalid UTF-16 surrogate code units");
  }
  const notes = rawNotes.trim();
  if (textEncoder.encode(notes).byteLength > MAX_NOTES_BYTES) {
    throw new ValidationError("Task notes exceed 128 KiB UTF-8 limit");
  }

  const status: TaskStatus = input.status ?? "todo";
  if (!VALID_STATUSES.includes(status)) {
    throw new ValidationError(`Invalid status: ${String(status)}`);
  }

  const priority: TaskPriority = input.priority ?? "medium";
  if (!VALID_PRIORITIES.includes(priority)) {
    throw new ValidationError(`Invalid priority: ${String(priority)}`);
  }

  let projectId: string | null = null;
  if (input.project_id && input.project_id.trim()) {
    const project = await findProjectByIdOrSlug(binding, input.project_id.trim());
    if (!project) {
      throw new ValidationError(`Project not found: ${input.project_id}`);
    }
    projectId = project.id;
  }

  let normalizedDue: { dueDate: string | null; allDay: boolean };
  try {
    normalizedDue = normalizeDueDate(input.due_date, input.due_all_day);
  } catch (err) {
    throw new ValidationError(err instanceof Error ? err.message : "Invalid due_date");
  }

  const tags = normalizeTags(input.tags);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const completedAt = status === "done" ? now : null;

  await db.transaction([
    {
      sql: `INSERT INTO tasks (
              id, project_id, title, notes, status, priority, due_date, due_all_day,
              tags_json, completed_at, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        id,
        projectId,
        title,
        notes,
        status,
        priority,
        normalizedDue.dueDate,
        normalizedDue.allDay ? 1 : 0,
        JSON.stringify(tags),
        completedAt,
        now,
        now,
      ],
    },
    ...buildGuardedIndexStatements({ id, revision: 1, title, notes, tags }),
  ]);

  return (await getTaskById(binding, id))!;
}

export interface UpdateTaskInput {
  title?: string;
  notes?: string;
  project_id?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  due_date?: string | null;
  due_all_day?: boolean;
  tags?: string[];
  expected_revision?: number;
}

export async function updateTask(
  binding: AnySqliteBinding,
  id: string,
  input: UpdateTaskInput,
): Promise<TaskRecord | null> {
  const existing = await getTaskById(binding, id);
  if (!existing) return null;

  if (
    input.expected_revision !== undefined &&
    input.expected_revision !== existing.revision
  ) {
    throw new ConflictError("Task was modified concurrently; please reload and retry");
  }

  const title =
    input.title !== undefined
      ? validateBoundedText(input.title, "Task title", MAX_TITLE_CODE_POINTS)
      : existing.title;
  if (!title) throw new ValidationError("Task title cannot be empty");

  let notes = existing.notes;
  if (input.notes !== undefined) {
    if (hasLoneSurrogate(input.notes)) {
      throw new ValidationError("Task notes contain invalid UTF-16 surrogate code units");
    }
    notes = input.notes.trim();
    if (textEncoder.encode(notes).byteLength > MAX_NOTES_BYTES) {
      throw new ValidationError("Task notes exceed 128 KiB UTF-8 limit");
    }
  }

  const status: TaskStatus = input.status ?? existing.status;
  if (!VALID_STATUSES.includes(status)) {
    throw new ValidationError(`Invalid status: ${String(status)}`);
  }

  const priority: TaskPriority = input.priority ?? existing.priority;
  if (!VALID_PRIORITIES.includes(priority)) {
    throw new ValidationError(`Invalid priority: ${String(priority)}`);
  }

  let projectId = existing.project_id;
  if (input.project_id !== undefined) {
    if (input.project_id === null || input.project_id.trim() === "") {
      projectId = null;
    } else {
      const project = await findProjectByIdOrSlug(binding, input.project_id.trim());
      if (!project) {
        throw new ValidationError(`Project not found: ${input.project_id}`);
      }
      projectId = project.id;
    }
  }

  let dueDate = existing.due_date;
  let dueAllDay = existing.due_all_day;
  if (input.due_date !== undefined) {
    try {
      const norm = normalizeDueDate(input.due_date, input.due_all_day);
      dueDate = norm.dueDate;
      dueAllDay = norm.allDay;
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : "Invalid due_date");
    }
  } else if (input.due_all_day !== undefined && dueDate) {
    try {
      const norm = normalizeDueDate(dueDate, input.due_all_day);
      dueDate = norm.dueDate;
      dueAllDay = norm.allDay;
    } catch (err) {
      throw new ValidationError(err instanceof Error ? err.message : "Invalid due_date");
    }
  }

  const tags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
  const now = new Date().toISOString();
  const completedAt = status === "done" ? existing.completed_at ?? now : null;
  const nextRevision = existing.revision + 1;

  // Build narrow SET clause for only fields explicitly provided in `input`
  const setParts: string[] = [];
  const setParams: EdgeSqlValue[] = [];
  if (input.project_id !== undefined) {
    setParts.push("project_id = ?");
    setParams.push(projectId);
  }
  if (input.title !== undefined) {
    setParts.push("title = ?");
    setParams.push(title);
  }
  if (input.notes !== undefined) {
    setParts.push("notes = ?");
    setParams.push(notes);
  }
  if (input.status !== undefined) {
    setParts.push("status = ?", "completed_at = ?");
    setParams.push(status, completedAt);
  }
  if (input.priority !== undefined) {
    setParts.push("priority = ?");
    setParams.push(priority);
  }
  if (input.due_date !== undefined || input.due_all_day !== undefined) {
    setParts.push("due_date = ?", "due_all_day = ?");
    setParams.push(dueDate, dueAllDay ? 1 : 0);
  }
  if (input.tags !== undefined) {
    setParts.push("tags_json = ?");
    setParams.push(JSON.stringify(tags));
  }
  setParts.push("revision = revision + 1", "updated_at = ?");
  setParams.push(now);

  const needsIndexSync =
    input.title !== undefined || input.notes !== undefined || input.tags !== undefined;

  const db = createEdgeSqliteClient(binding);
  const stmts: SqlStatement[] = [
    {
      sql: `UPDATE tasks SET ${setParts.join(", ")} WHERE id = ? AND revision = ?`,
      params: [...setParams, existing.id, existing.revision],
    },
    ...(needsIndexSync
      ? buildGuardedIndexStatements({
          id: existing.id,
          revision: nextRevision,
          title,
          notes,
          tags,
        })
      : []),
  ];

  const results = await db.transaction(stmts);
  if ((results[0]?.rowsWritten ?? 0) === 0) {
    const current = await getTaskById(binding, existing.id);
    if (!current) return null;
    throw new ConflictError("Task was modified concurrently; please reload and retry");
  }

  return (await getTaskById(binding, existing.id))!;
}

/**
 * Narrow atomic completion update that never overwrites concurrent title/notes/tags edits.
 */
export async function completeTask(
  binding: AnySqliteBinding,
  id: string,
  completed = true,
): Promise<TaskRecord | null> {
  const db = createEdgeSqliteClient(binding);
  const now = new Date().toISOString();
  const status: TaskStatus = completed ? "done" : "todo";
  const res = await db.execute(
    `UPDATE tasks
     SET status = ?,
         completed_at = CASE WHEN ? = 'done' THEN COALESCE(completed_at, ?) ELSE NULL END,
         revision = revision + 1,
         updated_at = ?
     WHERE id = ?`,
    [status, status, now, now, id.trim()],
  );
  if (res.rowsWritten === 0) return null;
  return getTaskById(binding, id);
}

export async function deleteTask(
  binding: AnySqliteBinding,
  id: string,
): Promise<TaskRecord | null> {
  const existing = await getTaskById(binding, id);
  if (!existing) return null;
  const db = createEdgeSqliteClient(binding);
  await db.transaction([
    { sql: "DELETE FROM tasks_fts WHERE task_id = ?", params: [existing.id] },
    { sql: "DELETE FROM task_tags WHERE task_id = ?", params: [existing.id] },
    { sql: "DELETE FROM tasks WHERE id = ?", params: [existing.id] },
  ]);
  return existing;
}

export interface ExportFilterContext {
  whereSql: string;
  baseParams: EdgeSqlValue[];
  total: number;
}

export async function prepareTasksExport(
  binding: AnySqliteBinding,
  options: { project_id?: string; include_completed?: boolean } = {},
): Promise<ExportFilterContext> {
  const db = createEdgeSqliteClient(binding);
  const whereParts: string[] = [];
  const baseParams: EdgeSqlValue[] = [];

  if (options.project_id) {
    const project = await findProjectByIdOrSlug(binding, options.project_id);
    if (!project) {
      throw new NotFoundError(`Project not found: ${options.project_id}`);
    }
    whereParts.push("t.project_id = ?");
    baseParams.push(project.id);
  }
  if (!options.include_completed) {
    whereParts.push("t.status IN ('todo', 'in_progress')");
  }

  const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
  const countRow = await db.queryFirst<{ count: number }>(
    `SELECT COUNT(*) AS count FROM tasks t ${whereSql}`,
    baseParams,
  );
  return { whereSql, baseParams, total: Number(countRow?.count ?? 0) };
}

/**
 * Fetches one small bounded page (<= 25 rows) for incremental streaming or paginated MCP export
 * so even 128 KiB notes stay safely below SQLiteDatabase/1.0.0's 8 MiB result envelope limit.
 */
export async function fetchTasksExportPage(
  binding: AnySqliteBinding,
  ctx: ExportFilterContext,
  offset: number,
  pageSize = EXPORT_PAGE_SIZE,
): Promise<TaskRecord[]> {
  const db = createEdgeSqliteClient(binding);
  const safeLimit = Math.max(1, Math.min(pageSize, EXPORT_PAGE_SIZE));
  const safeOffset = Math.max(0, Math.floor(offset));
  const rows = await db.query<RawTaskFullRow>(
    `SELECT t.id, t.project_id, p.name AS project_name, p.color AS project_color,
            t.title, t.notes, t.status, t.priority, t.due_date, t.due_all_day,
            t.tags_json, t.completed_at, t.revision, t.created_at, t.updated_at
     FROM tasks t
     LEFT JOIN projects p ON p.id = t.project_id
     ${ctx.whereSql}
     ORDER BY t.due_date IS NULL ASC, t.due_date ASC, t.updated_at DESC, t.id ASC
     LIMIT ? OFFSET ?`,
    [...ctx.baseParams, safeLimit, safeOffset],
  );
  return rows.map(rowToTask);
}

/**
 * Paginated bounded export used by MCP `export_ics` with explicit continuation metadata.
 */
export async function listTasksForExport(
  binding: AnySqliteBinding,
  options: {
    project_id?: string;
    include_completed?: boolean;
    offset?: number;
    limit?: number;
    max_bytes?: number;
  } = {},
): Promise<{
  tasks: TaskRecord[];
  total: number;
  offset: number;
  next_offset: number | null;
  has_more: boolean;
}> {
  const ctx = await prepareTasksExport(binding, {
    project_id: options.project_id,
    include_completed: options.include_completed,
  });
  const startOffset = Math.max(0, Math.floor(options.offset ?? 0));
  const maxItems = Math.max(1, Math.min(Math.floor(options.limit ?? 100), 200));
  const maxBytes = Math.max(4096, Math.min(options.max_bytes ?? 512 * 1024, MAX_EXPORT_BYTES));

  if (ctx.total === 0 || startOffset >= ctx.total) {
    return { tasks: [], total: ctx.total, offset: startOffset, next_offset: null, has_more: false };
  }

  const collected: TaskRecord[] = [];
  let approxBytes = 0;
  let cursor = startOffset;

  while (collected.length < maxItems && cursor < ctx.total) {
    const remaining = maxItems - collected.length;
    const page = await fetchTasksExportPage(
      binding,
      ctx,
      cursor,
      Math.min(EXPORT_PAGE_SIZE, remaining),
    );
    if (page.length === 0) break;

    let hitByteCap = false;
    for (const task of page) {
      const taskBytes =
        textEncoder.encode(task.title).byteLength + textEncoder.encode(task.notes).byteLength + 512;
      if (collected.length > 0 && approxBytes + taskBytes > maxBytes) {
        hitByteCap = true;
        break;
      }
      collected.push(task);
      approxBytes += taskBytes;
      cursor += 1;
      if (collected.length >= maxItems) break;
    }
    if (hitByteCap || page.length < Math.min(EXPORT_PAGE_SIZE, remaining)) break;
  }

  const hasMore = cursor < ctx.total;
  return {
    tasks: collected,
    total: ctx.total,
    offset: startOffset,
    next_offset: hasMore ? cursor : null,
    has_more: hasMore,
  };
}
