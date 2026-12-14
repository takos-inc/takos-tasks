/**
 * Takos Tasks — Pure Web-Standard Edge Worker entrypoint.
 * Powered by `@takos-inc/edge-kit` (SQLite, Auth, Streamable-HTTP MCP 2025-11-25, HTTP security).
 */

import {
  jsonResponse,
  readBoundedJson,
  safeDecodePathParam,
  withSecurityHeaders,
} from "@takos-inc/edge-kit/http";
import {
  createMcpHandler,
  MCP_PROTOCOL_VERSION,
  toolError,
  toolJson,
  type McpToolDefinition,
} from "@takos-inc/edge-kit/mcp";
import {
  generateIcsCalendar,
  renderIcsFooter,
  renderIcsHeader,
  renderTaskIcsChunk,
  VALID_PRIORITIES,
  VALID_STATUSES,
  type TaskPriority,
  type TaskStatus,
} from "../shared/ics";
import {
  authorizeMcpRequest,
  checkAppAuth,
  handleAuthRoute,
  handleProtectedResourceMetadata,
  verifySameOriginCsrf,
} from "./auth";
import {
  completeTask,
  ConflictError,
  createProject,
  createTask,
  deleteProject,
  deleteTask,
  fetchTasksExportPage,
  getTaskById,
  listProjects,
  listTags,
  listTasks,
  listTasksForExport,
  NotFoundError,
  prepareTasksExport,
  updateProject,
  updateTask,
  ValidationError,
  type TaskView,
} from "./db";
import type { ExecutionContextLike, TasksEnv } from "./types";

const VALID_VIEWS = new Set<TaskView>(["all", "inbox", "today", "upcoming", "overdue", "completed"]);

const SPA_SHELL_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Takos Tasks — Tasks &amp; Schedule Manager</title>
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <div id="app" class="app-root"></div>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function buildMcpTools(env: TasksEnv): McpToolDefinition[] {
  return [
    {
      name: "list_tasks",
      description:
        "List or full-text search tasks (FTS5) with optional view (all/inbox/today/upcoming/overdue/completed), project, status, priority, and tag filters.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", maxLength: 200, description: "Optional FTS5 search query." },
          view: {
            type: "string",
            enum: ["all", "inbox", "today", "upcoming", "overdue", "completed"],
            description: "Smart schedule view filter.",
          },
          project_id: { type: "string", maxLength: 128, description: "Optional project ID (or 'none')." },
          status: {
            type: "string",
            enum: ["todo", "in_progress", "done", "cancelled"],
            description: "Optional task status filter.",
          },
          priority: {
            type: "string",
            enum: ["low", "medium", "high", "urgent"],
            description: "Optional priority filter.",
          },
          tag: { type: "string", maxLength: 64, description: "Optional tag filter." },
          limit: { type: "integer", minimum: 1, maximum: 90, description: "Max results (default 50)." },
          offset: { type: "integer", minimum: 0, maximum: 100000, description: "Pagination offset." },
        },
      },
      handler: async (args) => {
        const result = await listTasks(env.DB, {
          query: typeof args.query === "string" ? args.query : undefined,
          view: typeof args.view === "string" ? (args.view as TaskView) : undefined,
          project_id: typeof args.project_id === "string" ? args.project_id : undefined,
          status: typeof args.status === "string" ? (args.status as TaskStatus) : undefined,
          priority: typeof args.priority === "string" ? (args.priority as TaskPriority) : undefined,
          tag: typeof args.tag === "string" ? args.tag : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          offset: typeof args.offset === "number" ? args.offset : undefined,
        });
        const projects = await listProjects(env.DB);
        return toolJson({ ...result, projects });
      },
    },
    {
      name: "get_task",
      description: "Fetch a single task by ID, including full notes, tags, due date, revision, and project details.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "Task ID." },
        },
      },
      handler: async (args) => {
        const task = await getTaskById(env.DB, args.id as string);
        if (!task) return toolError(`Task not found: ${String(args.id)}`);
        return toolJson({ task });
      },
    },
    {
      name: "create_task",
      description: "Create a new task with optional project, priority, due date (YYYY-MM-DD or ISO-8601 with offset), notes, and tags.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 240, description: "Task title." },
          notes: { type: "string", maxLength: 65536, description: "Optional task notes." },
          project_id: { type: "string", maxLength: 128, description: "Optional project ID or slug." },
          status: {
            type: "string",
            enum: ["todo", "in_progress", "done", "cancelled"],
            description: "Initial status (default 'todo').",
          },
          priority: {
            type: "string",
            enum: ["low", "medium", "high", "urgent"],
            description: "Priority level (default 'medium').",
          },
          due_date: {
            type: "string",
            maxLength: 64,
            description: "Optional due date ('YYYY-MM-DD' or ISO-8601 timestamp with Z/±HH:MM).",
          },
          due_all_day: { type: "boolean", description: "Whether due date is an all-day date." },
          tags: {
            type: "array",
            maxItems: 20,
            items: { type: "string", maxLength: 48 },
            description: "Optional list of tags.",
          },
        },
      },
      handler: async (args) => {
        try {
          const task = await createTask(env.DB, {
            title: args.title as string,
            notes: typeof args.notes === "string" ? args.notes : undefined,
            project_id: typeof args.project_id === "string" ? args.project_id : undefined,
            status: typeof args.status === "string" ? (args.status as TaskStatus) : undefined,
            priority: typeof args.priority === "string" ? (args.priority as TaskPriority) : undefined,
            due_date: typeof args.due_date === "string" ? args.due_date : undefined,
            due_all_day: typeof args.due_all_day === "boolean" ? args.due_all_day : undefined,
            tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
          });
          return toolJson({ task });
        } catch (err) {
          return toolError(err instanceof Error ? err.message : "Failed to create task");
        }
      },
    },
    {
      name: "update_task",
      description: "Update an existing task's title, notes, project, status, priority, due date, or tags.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "Task ID to update." },
          title: { type: "string", minLength: 1, maxLength: 240, description: "Updated title." },
          notes: { type: "string", maxLength: 65536, description: "Updated notes." },
          project_id: {
            type: "string",
            maxLength: 128,
            description: "Project ID/slug, or empty string to unassign.",
          },
          status: {
            type: "string",
            enum: ["todo", "in_progress", "done", "cancelled"],
            description: "Updated status.",
          },
          priority: {
            type: "string",
            enum: ["low", "medium", "high", "urgent"],
            description: "Updated priority.",
          },
          due_date: {
            type: "string",
            maxLength: 64,
            description: "Updated due date ('YYYY-MM-DD', ISO-8601 with offset, or empty string to clear).",
          },
          due_all_day: { type: "boolean", description: "Whether due date is all-day." },
          tags: {
            type: "array",
            maxItems: 20,
            items: { type: "string", maxLength: 48 },
            description: "Replacement tag list.",
          },
          expected_revision: {
            type: "integer",
            minimum: 1,
            description: "Optional optimistic concurrency revision check.",
          },
        },
      },
      handler: async (args) => {
        try {
          const updated = await updateTask(env.DB, args.id as string, {
            title: typeof args.title === "string" ? args.title : undefined,
            notes: typeof args.notes === "string" ? args.notes : undefined,
            project_id: typeof args.project_id === "string" ? args.project_id : undefined,
            status: typeof args.status === "string" ? (args.status as TaskStatus) : undefined,
            priority: typeof args.priority === "string" ? (args.priority as TaskPriority) : undefined,
            due_date: typeof args.due_date === "string" ? args.due_date : undefined,
            due_all_day: typeof args.due_all_day === "boolean" ? args.due_all_day : undefined,
            tags: Array.isArray(args.tags) ? (args.tags as string[]) : undefined,
            expected_revision:
              typeof args.expected_revision === "number" ? args.expected_revision : undefined,
          });
          if (!updated) return toolError(`Task not found: ${String(args.id)}`);
          return toolJson({ task: updated });
        } catch (err) {
          return toolError(err instanceof Error ? err.message : "Failed to update task");
        }
      },
    },
    {
      name: "complete_task",
      description: "Mark a task as completed (done), or reopen it by setting completed=false.",
      annotations: { idempotentHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "Task ID." },
          completed: {
            type: "boolean",
            description: "Set true to complete (default), false to reopen.",
          },
        },
      },
      handler: async (args) => {
        const done = typeof args.completed === "boolean" ? args.completed : true;
        const task = await completeTask(env.DB, args.id as string, done);
        if (!task) return toolError(`Task not found: ${String(args.id)}`);
        return toolJson({ task });
      },
    },
    {
      name: "delete_task",
      description: "Permanently delete a task by ID.",
      annotations: { destructiveHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 128, description: "Task ID to delete." },
        },
      },
      handler: async (args) => {
        const deleted = await deleteTask(env.DB, args.id as string);
        if (!deleted) return toolError(`Task not found: ${String(args.id)}`);
        return toolJson({ deleted: true, id: deleted.id, title: deleted.title });
      },
    },
    {
      name: "export_ics",
      description:
        "Export tasks as a standard RFC 5545 iCalendar (.ics) snapshot with explicit pagination.",
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          project_id: {
            type: "string",
            maxLength: 128,
            description: "Optional project ID or slug to filter exported tasks.",
          },
          include_completed: {
            type: "boolean",
            description: "Include completed/cancelled tasks (default false).",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Pagination offset for large exports (default 0).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum tasks per page (default 100, max 200; also bounded to 512 KiB).",
          },
        },
      },
      handler: async (args) => {
        try {
          const result = await listTasksForExport(env.DB, {
            project_id: typeof args.project_id === "string" ? args.project_id : undefined,
            include_completed: Boolean(args.include_completed),
            offset: typeof args.offset === "number" ? args.offset : 0,
            limit: typeof args.limit === "number" ? args.limit : 100,
          });
          if (result.tasks.length === 0) {
            return toolJson({
              total: result.total,
              exported_count: 0,
              offset: result.offset,
              next_offset: null,
              has_more: false,
              ics: null,
              message: "No matching tasks to export.",
            });
          }
          const ics = generateIcsCalendar(result.tasks, { calendarName: "Takos Tasks" });
          return toolJson({
            total: result.total,
            exported_count: result.tasks.length,
            offset: result.offset,
            next_offset: result.next_offset,
            has_more: result.has_more,
            ics,
          });
        } catch (err) {
          return toolError(err instanceof Error ? err.message : "Failed to export calendar");
        }
      },
    },
  ];
}

export async function handleFetch(
  request: Request,
  env: TasksEnv,
  _ctx?: ExecutionContextLike,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/healthz" && request.method === "GET") {
    return jsonResponse({
      ok: true,
      service: "takos-tasks",
      version: "0.1.0",
      protocolVersion: MCP_PROTOCOL_VERSION,
    });
  }

  // RFC 9728 OAuth Protected Resource Metadata
  const prm = handleProtectedResourceMetadata(request, url, env);
  if (prm) return prm;

  // Streamable-HTTP MCP (2025-11-25) via @takos-inc/edge-kit/mcp
  if (path === "/mcp") {
    const mcpHandler = createMcpHandler({
      serverInfo: { name: "takos-tasks", version: "0.1.0", title: "Takos Tasks" },
      instructions:
        "Manage projects, tasks, due dates, FTS5 search, and RFC 5545 iCalendar (.ics) exports.",
      tools: buildMcpTools(env),
      canonicalAppUrl: env.APP_URL,
      authorize: async (req) => authorizeMcpRequest(req, env),
    });
    return mcpHandler(request);
  }

  // Auth routes
  if (path.startsWith("/api/auth/")) {
    const authRes = await handleAuthRoute(request, url, env);
    if (authRes) return authRes;
    return jsonResponse({ error: "Not Found" }, 404);
  }

  // Protected REST API routes
  if (path.startsWith("/api/")) {
    const auth = await checkAppAuth(request, env);
    if (!auth.authenticated) {
      return jsonResponse({ error: "Unauthorized", authMode: auth.authMode }, 401);
    }

    const isMutation =
      request.method === "POST" ||
      request.method === "PUT" ||
      request.method === "PATCH" ||
      request.method === "DELETE";
    if (isMutation && auth.viaCookie && !verifySameOriginCsrf(request, env.APP_URL)) {
      return jsonResponse({ error: "Cross-origin mutation rejected" }, 403);
    }

    if (path === "/api/calendar.ics" && request.method === "GET") {
      const projectId = url.searchParams.get("project_id")?.trim() || undefined;
      const includeCompleted =
        url.searchParams.get("include_completed") === "1" ||
        url.searchParams.get("include_completed") === "true";
      try {
        const exportCtx = await prepareTasksExport(env.DB, {
          project_id: projectId,
          include_completed: includeCompleted,
        });
        if (exportCtx.total === 0) {
          return withSecurityHeaders(
            new Response(null, {
              status: 204,
              headers: {
                "Cache-Control": "no-store",
                "X-Export-Empty": "1",
              },
            }),
          );
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              controller.enqueue(
                encoder.encode(renderIcsHeader({ calendarName: "Takos Tasks" })),
              );
              let offset = 0;
              while (true) {
                const page = await fetchTasksExportPage(env.DB, exportCtx, offset);
                if (page.length === 0) break;
                for (const task of page) {
                  controller.enqueue(encoder.encode(renderTaskIcsChunk(task)));
                }
                offset += page.length;
                if (page.length < 25) break;
              }
              controller.enqueue(encoder.encode(renderIcsFooter()));
              controller.close();
            } catch (err) {
              controller.error(err);
            }
          },
        });
        return withSecurityHeaders(
          new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/calendar; charset=utf-8",
              "Content-Disposition": 'attachment; filename="takos-tasks.ics"',
              "Cache-Control": "no-store",
              "X-Export-Total": String(exportCtx.total),
            },
          }),
        );
      } catch (err) {
        if (err instanceof NotFoundError) {
          return jsonResponse({ error: err.message }, 404);
        }
        return jsonResponse({ error: "Failed to export calendar" }, 500);
      }
    }

    if (path === "/api/tags" && request.method === "GET") {
      return jsonResponse({ tags: await listTags(env.DB) });
    }

    if (path === "/api/projects" && request.method === "GET") {
      return jsonResponse({ projects: await listProjects(env.DB) });
    }

    if (path === "/api/projects" && request.method === "POST") {
      const parsed = await readBoundedJson(request, 32 * 1024);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      if (!isRecord(parsed.data)) return jsonResponse({ error: "Expected JSON object" }, 400);
      try {
        const project = await createProject(env.DB, {
          name: typeof parsed.data.name === "string" ? parsed.data.name : "",
          slug: typeof parsed.data.slug === "string" ? parsed.data.slug : undefined,
          color: typeof parsed.data.color === "string" ? parsed.data.color : undefined,
        });
        return jsonResponse({ project }, 201);
      } catch (err) {
        if (err instanceof ConflictError) return jsonResponse({ error: err.message }, 409);
        if (err instanceof ValidationError) return jsonResponse({ error: err.message }, 400);
        return jsonResponse({ error: "Failed to create project" }, 500);
      }
    }

    const projectMatch = /^\/api\/projects\/([^/]+)$/u.exec(path);
    if (projectMatch) {
      const decoded = safeDecodePathParam(projectMatch[1]!);
      if (!decoded.ok) return jsonResponse({ error: decoded.error }, 400);

      if (request.method === "PATCH" || request.method === "PUT") {
        const parsed = await readBoundedJson(request, 32 * 1024);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
        if (!isRecord(parsed.data)) return jsonResponse({ error: "Expected JSON object" }, 400);
        try {
          const project = await updateProject(env.DB, decoded.value, {
            name: typeof parsed.data.name === "string" ? parsed.data.name : undefined,
            color: typeof parsed.data.color === "string" ? parsed.data.color : undefined,
          });
          if (!project) return jsonResponse({ error: "Project not found" }, 404);
          return jsonResponse({ project });
        } catch (err) {
          if (err instanceof ValidationError) return jsonResponse({ error: err.message }, 400);
          return jsonResponse({ error: "Failed to update project" }, 500);
        }
      }

      if (request.method === "DELETE") {
        const deleted = await deleteProject(env.DB, decoded.value);
        if (!deleted) return jsonResponse({ error: "Project not found" }, 404);
        return jsonResponse({ deleted: true, id: deleted.id });
      }
    }

    if (path === "/api/tasks" && request.method === "GET") {
      const q = url.searchParams.get("q")?.trim() || undefined;
      const viewRaw = url.searchParams.get("view")?.trim() as TaskView | undefined;
      const view = viewRaw && VALID_VIEWS.has(viewRaw) ? viewRaw : undefined;
      const project_id = url.searchParams.get("project_id")?.trim() || undefined;
      const statusRaw = url.searchParams.get("status")?.trim() as TaskStatus | undefined;
      const status = statusRaw && VALID_STATUSES.includes(statusRaw) ? statusRaw : undefined;
      const priorityRaw = url.searchParams.get("priority")?.trim() as TaskPriority | undefined;
      const priority = priorityRaw && VALID_PRIORITIES.includes(priorityRaw) ? priorityRaw : undefined;
      const tag = url.searchParams.get("tag")?.trim() || undefined;
      const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
      const offset = url.searchParams.get("offset") ? Number(url.searchParams.get("offset")) : undefined;

      return jsonResponse(
        await listTasks(env.DB, {
          query: q,
          view,
          project_id,
          status,
          priority,
          tag,
          limit,
          offset,
        }),
      );
    }

    if (path === "/api/tasks" && request.method === "POST") {
      const parsed = await readBoundedJson(request, 256 * 1024);
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      if (!isRecord(parsed.data)) return jsonResponse({ error: "Expected JSON object" }, 400);
      try {
        const task = await createTask(env.DB, {
          title: typeof parsed.data.title === "string" ? parsed.data.title : "",
          notes: typeof parsed.data.notes === "string" ? parsed.data.notes : undefined,
          project_id:
            typeof parsed.data.project_id === "string"
              ? parsed.data.project_id
              : parsed.data.project_id === null
                ? null
                : undefined,
          status: typeof parsed.data.status === "string" ? (parsed.data.status as TaskStatus) : undefined,
          priority:
            typeof parsed.data.priority === "string"
              ? (parsed.data.priority as TaskPriority)
              : undefined,
          due_date:
            typeof parsed.data.due_date === "string"
              ? parsed.data.due_date
              : parsed.data.due_date === null
                ? null
                : undefined,
          due_all_day: typeof parsed.data.due_all_day === "boolean" ? parsed.data.due_all_day : undefined,
          tags: Array.isArray(parsed.data.tags)
            ? parsed.data.tags.filter((t): t is string => typeof t === "string")
            : undefined,
        });
        return jsonResponse({ task }, 201);
      } catch (err) {
        if (err instanceof ValidationError) return jsonResponse({ error: err.message }, 400);
        return jsonResponse({ error: "Failed to create task" }, 500);
      }
    }

    const completeMatch = /^\/api\/tasks\/([^/]+)\/complete$/u.exec(path);
    if (completeMatch && request.method === "POST") {
      const decoded = safeDecodePathParam(completeMatch[1]!);
      if (!decoded.ok) return jsonResponse({ error: decoded.error }, 400);
      let completed = true;
      const contentLen = request.headers.get("Content-Length");
      if (contentLen !== "0" && request.headers.get("Content-Type")?.includes("application/json")) {
        const parsed = await readBoundedJson(request, 8 * 1024);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
        if (isRecord(parsed.data) && typeof parsed.data.completed === "boolean") {
          completed = parsed.data.completed;
        }
      }
      const task = await completeTask(env.DB, decoded.value, completed);
      if (!task) return jsonResponse({ error: "Task not found" }, 404);
      return jsonResponse({ task });
    }

    const taskMatch = /^\/api\/tasks\/([^/]+)$/u.exec(path);
    if (taskMatch) {
      const decoded = safeDecodePathParam(taskMatch[1]!);
      if (!decoded.ok) return jsonResponse({ error: decoded.error }, 400);

      if (request.method === "GET") {
        const task = await getTaskById(env.DB, decoded.value);
        if (!task) return jsonResponse({ error: "Task not found" }, 404);
        return jsonResponse({ task });
      }

      if (request.method === "PATCH" || request.method === "PUT") {
        const parsed = await readBoundedJson(request, 256 * 1024);
        if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
        if (!isRecord(parsed.data)) return jsonResponse({ error: "Expected JSON object" }, 400);
        try {
          const task = await updateTask(env.DB, decoded.value, {
            title: typeof parsed.data.title === "string" ? parsed.data.title : undefined,
            notes: typeof parsed.data.notes === "string" ? parsed.data.notes : undefined,
            project_id:
              typeof parsed.data.project_id === "string"
                ? parsed.data.project_id
                : parsed.data.project_id === null
                  ? null
                  : undefined,
            status:
              typeof parsed.data.status === "string" ? (parsed.data.status as TaskStatus) : undefined,
            priority:
              typeof parsed.data.priority === "string"
                ? (parsed.data.priority as TaskPriority)
                : undefined,
            due_date:
              typeof parsed.data.due_date === "string"
                ? parsed.data.due_date
                : parsed.data.due_date === null
                  ? null
                  : undefined,
            due_all_day:
              typeof parsed.data.due_all_day === "boolean" ? parsed.data.due_all_day : undefined,
            tags: Array.isArray(parsed.data.tags)
              ? parsed.data.tags.filter((t): t is string => typeof t === "string")
              : undefined,
            expected_revision:
              typeof parsed.data.expected_revision === "number" &&
              Number.isInteger(parsed.data.expected_revision)
                ? parsed.data.expected_revision
                : undefined,
          });
          if (!task) return jsonResponse({ error: "Task not found" }, 404);
          return jsonResponse({ task });
        } catch (err) {
          if (err instanceof ConflictError) return jsonResponse({ error: err.message }, 409);
          if (err instanceof ValidationError) return jsonResponse({ error: err.message }, 400);
          return jsonResponse({ error: "Failed to update task" }, 500);
        }
      }

      if (request.method === "DELETE") {
        const deleted = await deleteTask(env.DB, decoded.value);
        if (!deleted) return jsonResponse({ error: "Task not found" }, 404);
        return jsonResponse({ deleted: true, id: deleted.id });
      }
    }

    return jsonResponse({ error: "Not Found" }, 404);
  }

  // Serve SPA HTML directly with guaranteed strict CSP headers
  if (
    (path === "/" || path === "/index.html") &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    return withSecurityHeaders(
      new Response(request.method === "HEAD" ? null : SPA_SHELL_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        },
      }),
    );
  }

  if (env.ASSETS) {
    const assetRes = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetRes);
  }

  return withSecurityHeaders(new Response("Not Found", { status: 404 }));
}

export default {
  fetch: handleFetch,
};
