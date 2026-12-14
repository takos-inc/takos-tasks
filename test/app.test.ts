import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createMockD1Database,
  createMockEdgeSqlite,
  createMockInterfaceOAuthFetch,
} from "@takos-inc/edge-kit/testing";
import { createEdgeSqliteClient } from "@takos-inc/edge-kit/sqlite";
import { escapeIcsText, foldIcsLine, generateIcsCalendar, normalizeDueDate } from "../src/shared/ics";
import { completeTask, createTask, deleteTask, updateTask } from "../src/worker/db";
import { handleFetch } from "../src/worker/index";
import type { TasksEnv } from "../src/worker/types";

const schemaSql = readFileSync(resolve(import.meta.dir, "../migrations/0001_init.sql"), "utf8");

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function makeEdgeEnv(overrides: Partial<TasksEnv> = {}): Promise<TasksEnv> {
  const mock = await createMockEdgeSqlite({ schemaSql });
  cleanups.push(mock.close);
  return {
    DB: mock.db,
    ALLOW_UNAUTHENTICATED_ACCESS: "1",
    MCP_AUTH_TOKEN: "test-mcp-secret-token",
    APP_URL: "https://tasks.example.test",
    ...overrides,
  };
}

async function makeD1Env(overrides: Partial<TasksEnv> = {}): Promise<TasksEnv> {
  const mock = await createMockD1Database({ schemaSql });
  cleanups.push(mock.close);
  return {
    DB: mock.db,
    ALLOW_UNAUTHENTICATED_ACCESS: "1",
    MCP_AUTH_TOKEN: "test-mcp-secret-token",
    APP_URL: "https://tasks.example.test",
    ...overrides,
  };
}

async function callMcp(
  env: TasksEnv,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handleFetch(
    new Request("https://tasks.example.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-mcp-secret-token",
        "MCP-Protocol-Version": "2025-11-25",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    env,
  );
}

describe("Takos Tasks — RFC 5545 iCalendar & date helpers", () => {
  test("validates civil all-day dates, requires explicit offsets for timed dates, and enforces year bounds", () => {
    expect(normalizeDueDate("2026-06-15")).toEqual({ dueDate: "2026-06-15", allDay: true });
    expect(normalizeDueDate("2026-01-01T00:15:00+09:00", true)).toEqual({
      dueDate: "2026-01-01",
      allDay: true,
    });
    expect(normalizeDueDate("2026-06-15T14:30:00Z")).toEqual({
      dueDate: "2026-06-15T14:30:00Z",
      allDay: false,
    });
    expect(normalizeDueDate("2026-06-15T14:30:00+02:00")).toEqual({
      dueDate: "2026-06-15T12:30:00Z",
      allDay: false,
    });
    // Missing timezone offset on timed input must be rejected
    expect(() => normalizeDueDate("2026-01-01T00:15", false)).toThrow();
    // Impossible date & out-of-range calendar years rejected
    expect(() => normalizeDueDate("2026-02-31")).toThrow();
    expect(() => normalizeDueDate("0099-01-01")).toThrow();
    expect(() => normalizeDueDate("9999-12-31")).toThrow();
    expect(() => normalizeDueDate("not-a-date")).toThrow();
  });

  test("escapes RFC 5545 TEXT and strips control characters to prevent property injection", () => {
    const escaped = escapeIcsText("Ship v1; review, release\\notes\r\nSUMMARY:FAKE\x00");
    expect(escaped).toBe("Ship v1\\; review\\, release\\\\notes\\nSUMMARY:FAKE");
    expect(escaped).not.toContain("\r");
    expect(escaped).not.toContain("\n");
  });

  test("folds lines exceeding 75 UTF-8 octets cleanly with CRLF+SPACE", () => {
    const longLine = `SUMMARY:${"あ".repeat(40)}`;
    const folded = foldIcsLine(longLine);
    const encoder = new TextEncoder();
    for (const part of folded.split("\r\n")) {
      expect(encoder.encode(part).byteLength).toBeLessThanOrEqual(75);
    }
  });

  test("generateIcsCalendar conforms to RFC 5545 snapshot profile (no METHOD:PUBLISH, per-task DTSTAMP, no COMPLETED on cancelled)", () => {
    const ics = generateIcsCalendar([
      {
        id: "abc-123",
        project_id: null,
        title: "Timed meeting",
        notes: "Room 4B",
        status: "in_progress",
        priority: "medium",
        due_date: "2026-07-01T09:00:00Z",
        due_all_day: false,
        tags: ["sync"],
        completed_at: null,
        created_at: "2026-06-01T00:00:00Z",
        updated_at: "2026-06-02T12:34:56Z",
      },
      {
        id: "def-456",
        project_id: null,
        title: "Cancelled item",
        notes: "",
        status: "cancelled",
        priority: "low",
        due_date: "2026-07-02",
        due_all_day: true,
        tags: [],
        completed_at: "2026-06-01T00:00:00Z",
        created_at: "2026-06-01T00:00:00Z",
        updated_at: "2026-06-03T01:02:03Z",
      },
    ]);
    expect(ics).not.toContain("METHOD:PUBLISH");
    expect(ics).toContain("DTSTAMP:20260602T123456Z\r\n");
    expect(ics).toContain("DTSTART:20260701T090000Z\r\n");
    expect(ics).toContain("DTEND:20260701T100000Z\r\n");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260702\r\n");
    expect(ics).not.toContain("DTEND;VALUE=DATE:");
    expect(ics).toContain("STATUS:IN-PROCESS\r\n");
    expect(ics).toContain("STATUS:CANCELLED\r\n");
    expect(ics).not.toContain("COMPLETED:");
  });
});

describe("Takos Tasks — REST API, FTS5 search, views, concurrency, and .ics export", () => {
  test("full CRUD lifecycle, NFKC FTS5, independent status+view filters, Japanese projects, and streaming .ics", async () => {
    const env = await makeEdgeEnv();

    // Empty calendar export returns 204 instead of component-free VCALENDAR
    const emptyIcsRes = await handleFetch(
      new Request("https://tasks.example.test/api/calendar.ics"),
      env,
    );
    expect(emptyIcsRes.status).toBe(204);

    // Unknown project returns 404 on export
    const missingProjIcs = await handleFetch(
      new Request("https://tasks.example.test/api/calendar.ics?project_id=nonexistent"),
      env,
    );
    expect(missingProjIcs.status).toBe(404);

    // Japanese-only project name creates a deterministic fallback slug
    const jpProjRes = await handleFetch(
      new Request("https://tasks.example.test/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "仕事" }),
      }),
      env,
    );
    expect(jpProjRes.status).toBe(201);
    const { project: jpProj } = (await jpProjRes.json()) as {
      project: { id: string; slug: string; name: string };
    };
    expect(jpProj.slug).toMatch(/^project-[0-9a-f]{8}$/u);

    // Create normal project
    const pRes = await handleFetch(
      new Request("https://tasks.example.test/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Q2 Launch", color: "#2563eb" }),
      }),
      env,
    );
    expect(pRes.status).toBe(201);
    const { project } = (await pRes.json()) as { project: { id: string; slug: string } };
    expect(project.slug).toBe("q2-launch");

    const today = new Date().toISOString().slice(0, 10);
    const past = "2020-01-10";
    const future = "2099-12-31";

    for (const payload of [
      {
        title: "Fix critical DNS record",
        notes: "Audit zone apex and CNAME targets",
        project_id: project.id,
        priority: "urgent",
        due_date: past,
        tags: ["ops", "dns"],
      },
      {
        title: "Publish release notes",
        notes: "Include RFC 5545 calendar details",
        project_id: project.id,
        priority: "high",
        due_date: today,
        tags: ["release"],
      },
      {
        title: "Ｗｅｅｋｌｙ plan",
        notes: "Venue checklist",
        priority: "low",
        due_date: future,
        tags: ["team"],
      },
    ]) {
      const res = await handleFetch(
        new Request("https://tasks.example.test/api/tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }),
        env,
      );
      expect(res.status).toBe(201);
    }

    // Overdue view combined with status=todo must NOT return future tasks (P2-03)
    const overdueTodoRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks?view=overdue&status=todo"),
      env,
    );
    const overdueTodoData = (await overdueTodoRes.json()) as {
      tasks: { id: string; title: string; notes?: string; notes_excerpt: string }[];
      counts: { overdue: number; today: number; upcoming: number };
    };
    expect(overdueTodoData.tasks.length).toBe(1);
    expect(overdueTodoData.tasks[0]!.title).toBe("Fix critical DNS record");
    // Lightweight list projection excludes full `notes`
    expect(overdueTodoData.tasks[0]!.notes).toBeUndefined();
    expect(overdueTodoData.tasks[0]!.notes_excerpt).toContain("Audit zone apex");

    // NFKC FTS5 parity: searching fullwidth matches normalized index, emoji-only returns 0 rows
    const nfkcRes = await handleFetch(
      new Request(`https://tasks.example.test/api/tasks?q=${encodeURIComponent("Ｗｅｅｋｌｙ")}`),
      env,
    );
    const nfkcData = (await nfkcRes.json()) as { tasks: { title: string }[] };
    expect(nfkcData.tasks.map((t) => t.title)).toEqual(["Ｗｅｅｋｌｙ plan"]);

    const emojiSearchRes = await handleFetch(
      new Request(`https://tasks.example.test/api/tasks?q=${encodeURIComponent("🎯🚀")}`),
      env,
    );
    const emojiSearchData = (await emojiSearchRes.json()) as { tasks: unknown[] };
    expect(emojiSearchData.tasks.length).toBe(0);

    // Complete then cancel clears completed_at
    const overdueId = overdueTodoData.tasks[0]!.id;
    const compRes = await handleFetch(
      new Request(`https://tasks.example.test/api/tasks/${overdueId}/complete`, { method: "POST" }),
      env,
    );
    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as { task: { status: string; completed_at: string } };
    expect(compJson.task.completed_at).toBeTruthy();

    const cancelRes = await handleFetch(
      new Request(`https://tasks.example.test/api/tasks/${overdueId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "cancelled" }),
      }),
      env,
    );
    const cancelJson = (await cancelRes.json()) as {
      task: { status: string; completed_at: string | null };
    };
    expect(cancelJson.task.status).toBe("cancelled");
    expect(cancelJson.task.completed_at).toBeNull();

    // Streaming .ics export
    const icsRes = await handleFetch(new Request("https://tasks.example.test/api/calendar.ics"), env);
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get("content-type")).toContain("text/calendar");
    const icsText = await icsRes.text();
    expect(icsText).toContain("BEGIN:VCALENDAR\r\n");
    expect(icsText).toContain("SUMMARY:Publish release notes\r\n");
    expect(icsText).not.toContain("SUMMARY:Fix critical DNS record");
    expect(icsText).toContain("END:VCALENDAR\r\n");
  });

  test("handles 64 maximum-size (128 KiB) notes without exceeding SQLite 8 MiB result envelope on Edge SQLite and D1", async () => {
    for (const makeEnv of [makeEdgeEnv, makeD1Env]) {
      const env = await makeEnv();
      const bigNote = "a".repeat(120 * 1024);
      for (let i = 0; i < 64; i++) {
        await createTask(env.DB, {
          title: `Large task ${i}`,
          notes: bigNote,
          due_date: "2026-10-01",
        });
      }

      // Listing 90 rows succeeds because list query uses lightweight projection
      const listRes = await handleFetch(
        new Request("https://tasks.example.test/api/tasks?limit=90"),
        env,
      );
      expect(listRes.status).toBe(200);
      const listData = (await listRes.json()) as { tasks: unknown[]; total: number };
      expect(listData.total).toBe(64);
      expect(listData.tasks.length).toBe(64);

      // Streaming REST .ics export succeeds across all 64 huge tasks without hitting 8 MiB limit
      const icsRes = await handleFetch(
        new Request("https://tasks.example.test/api/calendar.ics"),
        env,
      );
      expect(icsRes.status).toBe(200);
      const ics = await icsRes.text();
      expect((ics.match(/BEGIN:VTODO/gu) ?? []).length).toBe(64);
    }
  });

  test("concurrent update + complete never loses edits, stale revision returns 409, and delete+update leaves zero orphan FTS rows", async () => {
    const env = await makeEdgeEnv();
    const task = await createTask(env.DB, { title: "Race test", notes: "first" });

    // Concurrent notes edit + completeTask (narrow update)
    const [uRes, cRes] = await Promise.all([
      updateTask(env.DB, task.id, { notes: "updated" }).catch((e) => e),
      completeTask(env.DB, task.id, true),
    ]);
    expect(cRes).toBeTruthy();

    // If updateTask won before completeTask, both notes="updated" AND status="done" persist;
    // if completeTask won first, updateTask returned ConflictError (never silently clobbered!).
    const db = createEdgeSqliteClient(env.DB);
    const row = await db.queryFirst<{ notes: string; status: string; revision: number }>(
      "SELECT notes, status, revision FROM tasks WHERE id = ?",
      [task.id],
    );
    expect(row?.status).toBe("done");
    if (!(uRes instanceof Error)) {
      expect(row?.notes).toBe("updated");
    }

    // Explicit stale expected_revision returns 409 via REST
    const conflictRes = await handleFetch(
      new Request(`https://tasks.example.test/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notes: "stale write", expected_revision: 1 }),
      }),
      env,
    );
    expect(conflictRes.status).toBe(409);

    // Concurrent delete + update leaves zero orphaned FTS rows
    const t2 = await createTask(env.DB, { title: "Delete race", notes: "alpha" });
    await Promise.allSettled([
      deleteTask(env.DB, t2.id),
      updateTask(env.DB, t2.id, { notes: "beta" }),
    ]);
    const taskCount = await db.queryFirst<{ c: number }>(
      "SELECT COUNT(*) AS c FROM tasks WHERE id = ?",
      [t2.id],
    );
    const ftsCount = await db.queryFirst<{ c: number }>(
      "SELECT COUNT(*) AS c FROM tasks_fts WHERE task_id = ?",
      [t2.id],
    );
    expect(Number(taskCount?.c)).toBe(0);
    expect(Number(ftsCount?.c)).toBe(0);
  });

  test("project ID and slug namespaces cannot collide on delete, and UUID-shaped slugs are rejected", async () => {
    const env = await makeEdgeEnv();
    const p1Res = await handleFetch(
      new Request("https://tasks.example.test/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Original" }),
      }),
      env,
    );
    const { project: p1 } = (await p1Res.json()) as { project: { id: string } };

    // Reject UUID-shaped slug on new project
    const uuidSlugRes = await handleFetch(
      new Request("https://tasks.example.test/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Spoofed", slug: p1.id }),
      }),
      env,
    );
    expect(uuidSlugRes.status).toBe(400);

    // Even if an imported row had a slug equal to p1.id, deleting by p1.id removes ONLY p1!
    const db = createEdgeSqliteClient(env.DB);
    const importedId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO projects (id, name, slug, color, created_at, updated_at)
       VALUES (?, 'Imported', ?, '#525252', ?, ?)`,
      [importedId, p1.id, now, now],
    );

    const delRes = await handleFetch(
      new Request(`https://tasks.example.test/api/projects/${p1.id}`, { method: "DELETE" }),
      env,
    );
    expect(delRes.status).toBe(200);
    const remaining = await db.query<{ id: string }>("SELECT id FROM projects");
    expect(remaining.map((r) => r.id)).toEqual([importedId]);
  });

  test("code-point-safe Unicode validation handles supplementary emoji without unpaired surrogates", async () => {
    const env = await makeEdgeEnv();
    const exact240 = `${"あ".repeat(239)}😀`;
    const okRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: exact240 }),
      }),
      env,
    );
    expect(okRes.status).toBe(201);

    const over241 = `${"あ".repeat(240)}😀`;
    const badRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: over241 }),
      }),
      env,
    );
    expect(badRes.status).toBe(400);
  });

  test("dual runtime parity: works identically on Cloudflare D1 adapter", async () => {
    const env = await makeD1Env();
    const createRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "D1 compatibility check", tags: ["d1", "edge"] }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const searchRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks?q=compatibility"),
      env,
    );
    const data = (await searchRes.json()) as { tasks: { title: string }[] };
    expect(data.tasks.map((t) => t.title)).toEqual(["D1 compatibility check"]);
  });
});

describe("Takos Tasks — Streamable-HTTP MCP (2025-11-25) & Security", () => {
  test("fail-closed auth on /api/* and /mcp when unconfigured, plus signed session cookie login/logout and CSRF check", async () => {
    const lockedEnv = await makeEdgeEnv({
      ALLOW_UNAUTHENTICATED_ACCESS: undefined,
      MCP_AUTH_TOKEN: undefined,
      MCP_ALLOW_UNAUTHENTICATED: undefined,
    });

    const apiRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks"),
      lockedEnv,
    );
    expect(apiRes.status).toBe(401);

    const mcpRes = await callMcp(
      lockedEnv,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { Authorization: "" },
    );
    expect(mcpRes.status).toBe(401);
    expect(mcpRes.headers.get("www-authenticate")).toContain("Bearer");

    // Token-based cookie session lifecycle + CSRF rejection
    const tokenEnv = await makeEdgeEnv({
      ALLOW_UNAUTHENTICATED_ACCESS: undefined,
      APP_ACCESS_TOKEN: "workspace-passphrase-1234",
      APP_SESSION_SECRET: "session-secret-key-at-least-32-chars",
    });
    const loginRes = await handleFetch(
      new Request("https://tasks.example.test/api/auth/token-login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tasks.example.test",
        },
        body: JSON.stringify({ token: "workspace-passphrase-1234" }),
      }),
      tokenEnv,
    );
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).toContain("takos_session=");

    // Cross-origin mutation with session cookie is rejected (403)
    const csrfRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ title: "CSRF attempt" }),
      }),
      tokenEnv,
    );
    expect(csrfRes.status).toBe(403);

    // Same-origin request succeeds
    const okApiRes = await handleFetch(
      new Request("https://tasks.example.test/api/tasks", {
        headers: { Cookie: cookie },
      }),
      tokenEnv,
    );
    expect(okApiRes.status).toBe(200);

    // Logout clears cookie
    const logoutRes = await handleFetch(
      new Request("https://tasks.example.test/api/auth/logout", {
        method: "POST",
        headers: { Cookie: cookie, Origin: "https://tasks.example.test" },
      }),
      tokenEnv,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  test("strict CSP & security headers on HTML and JSON responses", async () => {
    const env = await makeEdgeEnv();
    const htmlRes = await handleFetch(new Request("https://tasks.example.test/"), env);
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("supports Takosumi Interface OAuth (taksrv_*) even when browser OIDC_OWNER_SUB is a distinct pairwise subject", async () => {
    const oauthFetch = createMockInterfaceOAuthFetch({
      issuerUrl: "https://accounts.example.test",
      tokens: {
        taksrv_valid_token_123: {
          sub: "wp_workspace_principal_999",
          aud: "https://tasks.example.test/mcp",
          scope: "mcp.invoke",
          takosumi: {
            workspace_id: "ws_123",
            capsule_id: "cap_456",
            interface_id: "if_mcp",
            interface_binding_id: "bind_1",
            interface_resolved_revision: 1,
          },
        },
      },
    });

    const env = await makeEdgeEnv({
      MCP_AUTH_TOKEN: undefined,
      OIDC_ISSUER_URL: "https://accounts.example.test",
      APP_WORKSPACE_ID: "ws_123",
      APP_CAPSULE_ID: "cap_456",
      // Distinct pairwise browser OIDC subject must NOT break Workspace Principal Interface OAuth!
      OIDC_OWNER_SUB: "pairwise_browser_sub_abc",
      __OIDC_FETCH__: oauthFetch.fetch,
    });

    const prmRes = await handleFetch(
      new Request("https://tasks.example.test/.well-known/oauth-protected-resource"),
      env,
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(prm.resource).toBe("https://tasks.example.test/mcp");
    expect(prm.authorization_servers).toEqual(["https://accounts.example.test"]);
    expect(prm.scopes_supported).toEqual(["mcp.invoke"]);

    const okRes = await callMcp(
      env,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { Authorization: "Bearer taksrv_valid_token_123" },
    );
    expect(okRes.status).toBe(200);

    const badRes = await callMcp(
      env,
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { Authorization: "Bearer taksrv_wrong_token" },
    );
    expect(badRes.status).toBe(401);
    expect(badRes.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  test("all 7 MCP tools work end-to-end with 2025-11-25 protocol and paginated export_ics", async () => {
    const env = await makeEdgeEnv();

    const initRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-protocol-version")).toBe("2025-11-25");

    const listToolsRes = await callMcp(env, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolsBody = (await listToolsRes.json()) as { result: { tools: { name: string }[] } };
    expect(toolsBody.result.tools.map((t) => t.name)).toEqual([
      "list_tasks",
      "get_task",
      "create_task",
      "update_task",
      "complete_task",
      "delete_task",
      "export_ics",
    ]);

    const createRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: {
          title: "Prepare quarterly review",
          notes: "Gather key metrics",
          priority: "high",
          due_date: "2026-09-01",
          tags: ["review"],
        },
      },
    });
    const created = (await createRes.json()) as {
      result: { structuredContent: { task: { id: string; title: string; revision: number } } };
    };
    const taskId = created.result.structuredContent.task.id;

    const getRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_task", arguments: { id: taskId } },
    });
    const got = (await getRes.json()) as {
      result: { structuredContent: { task: { title: string } } };
    };
    expect(got.result.structuredContent.task.title).toBe("Prepare quarterly review");

    const updRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "update_task",
        arguments: {
          id: taskId,
          priority: "urgent",
          notes: "Updated metrics",
          expected_revision: 1,
        },
      },
    });
    const upd = (await updRes.json()) as {
      result: { structuredContent: { task: { priority: string; revision: number } } };
    };
    expect(upd.result.structuredContent.task.priority).toBe("urgent");
    expect(upd.result.structuredContent.task.revision).toBe(2);

    const icsRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "export_ics", arguments: { offset: 0, limit: 10 } },
    });
    const icsRpc = (await icsRes.json()) as {
      result: { structuredContent: { total: number; exported_count: number; has_more: boolean; ics: string } };
    };
    expect(icsRpc.result.structuredContent.total).toBe(1);
    expect(icsRpc.result.structuredContent.exported_count).toBe(1);
    expect(icsRpc.result.structuredContent.has_more).toBe(false);
    expect(icsRpc.result.structuredContent.ics).toContain("SUMMARY:Prepare quarterly review");
    expect(icsRpc.result.structuredContent.ics).toContain("PRIORITY:1");

    const compRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "complete_task", arguments: { id: taskId } },
    });
    const comp = (await compRes.json()) as {
      result: { structuredContent: { task: { status: string } } };
    };
    expect(comp.result.structuredContent.task.status).toBe("done");

    const listRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "list_tasks", arguments: { view: "completed" } },
    });
    const listed = (await listRes.json()) as {
      result: { structuredContent: { tasks: { id: string }[] } };
    };
    expect(listed.result.structuredContent.tasks.map((t) => t.id)).toEqual([taskId]);

    const delRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "delete_task", arguments: { id: taskId } },
    });
    const del = (await delRes.json()) as { result: { structuredContent: { deleted: boolean } } };
    expect(del.result.structuredContent.deleted).toBe(true);

    const missingRes = await callMcp(env, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "get_task", arguments: { id: taskId } },
    });
    const missing = (await missingRes.json()) as { result: { isError: boolean } };
    expect(missing.result.isError).toBe(true);
  });

  test("rejects cross-origin MCP requests (DNS rebinding guard)", async () => {
    const env = await makeEdgeEnv();
    const res = await callMcp(
      env,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { Origin: "https://evil.attacker.example" },
    );
    expect(res.status).toBe(403);
  });
});
