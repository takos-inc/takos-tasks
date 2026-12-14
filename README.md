# Takos Tasks

Pure-edge task manager and lightweight schedule tracker built with `@takos-inc/edge-kit`, SQLite FTS5 search, RFC 5545 `.ics` calendar export, and a Streamable-HTTP MCP server (`2025-11-25`).

## Features

- **Projects & task metadata**: Organize tasks by project, status (`todo`, `in_progress`, `done`, `cancelled`), priority (`low`, `medium`, `high`, `urgent`), due dates, tags, and notes.
- **Schedule views**: Filter by All, Today, Upcoming, Overdue, Inbox, or Completed, and toggle between List and date-grouped Schedule views.
- **SQLite FTS5 search**: Fast full-text search across titles, notes, and tags.
- **RFC 5545 iCalendar export**: Download open or completed tasks as a standards-compliant `.ics` feed (`GET /api/calendar.ics`) with `VEVENT` and `VTODO` entries.
- **Pure-edge runtime**: Runs on Takoform Edge v1 (`edge_module_worker`, `edge_sqlite_database`, `edge_static_asset_bundle`) or Cloudflare D1 with zero `node:*` or `bun:*` runtime imports and zero idle compute cost.
- **Streamable-HTTP MCP (`2025-11-25`)**: Stateless JSON-RPC 2.0 endpoint at `/mcp` protected by Takosumi Interface OAuth (`taksrv_*` + RFC 9728 metadata) or write-only `MCP_AUTH_TOKEN`.

## MCP Tools (`/mcp`)

| Tool | Description |
| --- | --- |
| `list_tasks` | List or FTS5-search tasks with view, project, status, priority, and tag filters. |
| `get_task` | Fetch a single task by ID. |
| `create_task` | Create a task with optional project, due date, priority, tags, and notes. |
| `update_task` | Update an existing task's fields. |
| `complete_task` | Mark a task complete (or reopen with `completed: false`). |
| `delete_task` | Permanently delete a task by ID. |
| `export_ics` | Generate a standard RFC 5545 `.ics` calendar string. |

## Authentication

- **Takosumi Accounts OIDC** (`takosumi_accounts_issuer_url` + `takosumi_accounts_client_id`): PKCE S256 sign-in with JWKS verification and HMAC-signed `HttpOnly` session cookies.
- **Access token** (`app_access_token`): Passphrase/Bearer token gate when OIDC is not configured.
- **Personal open mode** (`allow_unauthenticated_access = true`, default): Active only when neither OIDC nor `app_access_token` is set.
- **MCP**: Always authenticated by default via auto-generated write-only `MCP_AUTH_TOKEN` or Takosumi Interface OAuth unless `mcp_allow_unauthenticated = true` is explicitly set.

## Deploy (OpenTofu / Takoform Edge v1)

```sh
cd deploy/takoform-edge-v1
tofu init -lockfile=readonly
tofu apply
```

Outputs: `launch_url`, `app_url`, `mcp_url`, `worker_name`, `edge_resource_ids`.

## Local Development & Release Pinning

```sh
env -u NODE_ENV bun install
env -u NODE_ENV bun run build
env -u NODE_ENV bun run check
```

Artifact pinning uses the 3-commit immutable `raw.githubusercontent.com` flow:

1. Commit rebuilt payloads under `deploy/takoform-edge-v1/artifacts/` (`SHA1`).
2. Run `env -u NODE_ENV bun scripts/pin-manifests.ts --write-manifests takos-inc/takos-tasks <SHA1>` and commit the generated manifests (`SHA2`).
3. Run `env -u NODE_ENV bun scripts/pin-manifests.ts --pin-variables takos-inc/takos-tasks <SHA2>` and commit `deploy/takoform-edge-v1/variables.tf`.

## License

MIT — see [LICENSE](LICENSE).
