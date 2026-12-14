-- Takos Tasks initial schema (Takoform Edge SQLiteDatabase 1.0.0 / Cloudflare D1)
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#646873',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_position ON projects (position ASC, name ASC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  due_date TEXT,
  due_all_day INTEGER NOT NULL DEFAULT 1 CHECK (due_all_day IN (0, 1)),
  tags_json TEXT NOT NULL DEFAULT '[]',
  completed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON tasks (status, due_date ASC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks (project_id, status, due_date ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks (due_date ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks (updated_at DESC);

CREATE TABLE IF NOT EXISTS task_tags (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (task_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags (tag);

CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
  task_id UNINDEXED,
  title,
  notes,
  tags,
  tokenize = 'unicode61'
);
