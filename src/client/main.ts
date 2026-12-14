/**
 * Takos Tasks — Pure DOM (zero innerHTML) calm monochrome/neutral browser client.
 */

type TaskStatus = "todo" | "in_progress" | "done" | "cancelled";
type TaskPriority = "low" | "medium" | "high" | "urgent";
type TaskView = "all" | "inbox" | "today" | "upcoming" | "overdue" | "completed";
type DisplayMode = "list" | "schedule";

interface Project {
  id: string;
  name: string;
  slug: string;
  color: string;
  open_count: number;
  total_count: number;
}

interface TaskSummary {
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

interface TaskDetail {
  id: string;
  project_id: string | null;
  project_name: string | null;
  project_color: string | null;
  title: string;
  notes: string;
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

interface TaskCounts {
  all_open: number;
  inbox: number;
  today: number;
  upcoming: number;
  overdue: number;
  completed: number;
}

interface AuthStatus {
  authenticated: boolean;
  authMode: "oidc" | "token" | "open" | "locked";
  loginUrl: string | null;
}

const PAGE_SIZE = 50;
let loadSeq = 0;
let loadController: AbortController | null = null;
let detailSeq = 0;
let detailController: AbortController | null = null;
let searchTimer: number | undefined;

const state = {
  auth: null as AuthStatus | null,
  projects: [] as Project[],
  tags: [] as { tag: string; count: number }[],
  tasks: [] as TaskSummary[],
  total: 0,
  counts: { all_open: 0, inbox: 0, today: 0, upcoming: 0, overdue: 0, completed: 0 } as TaskCounts,
  view: "all" as TaskView,
  projectId: "" as string,
  activeTag: "" as string,
  priorityFilter: "" as string,
  searchQuery: "" as string,
  displayMode: "list" as DisplayMode,
  selectedTaskId: null as string | null,
  selectedTask: null as TaskDetail | null,
  loadingDetail: false,
  loadingMore: false,
  statusMsg: "" as string,
  projectErrMsg: "" as string,
  addingProject: false,
  theme: (localStorage.getItem("takos-tasks-theme") === "dark" ? "dark" : "light") as "light" | "dark",
};

function applyTheme(): void {
  document.documentElement.setAttribute("data-theme", state.theme);
  localStorage.setItem("takos-tasks-theme", state.theme);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else node.setAttribute(k, v);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) {
    state.auth = { authenticated: false, authMode: state.auth?.authMode ?? "locked", loginUrl: null };
    render();
    throw new Error("Unauthorized");
  }
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

function buildTaskQueryParams(offset: number): URLSearchParams {
  const params = new URLSearchParams();
  if (state.searchQuery.trim()) params.set("q", state.searchQuery.trim());
  if (state.projectId) params.set("project_id", state.projectId);
  else params.set("view", state.view);
  if (state.activeTag) params.set("tag", state.activeTag);
  if (state.priorityFilter) params.set("priority", state.priorityFilter);
  params.set("limit", String(PAGE_SIZE));
  params.set("offset", String(offset));
  return params;
}

async function loadTaskDetail(taskId: string): Promise<void> {
  detailController?.abort();
  const ctrl = new AbortController();
  detailController = ctrl;
  const seq = ++detailSeq;
  state.selectedTaskId = taskId;
  state.loadingDetail = true;
  state.statusMsg = "";
  render();

  try {
    const res = await api<{ task: TaskDetail }>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      signal: ctrl.signal,
    });
    if (seq !== detailSeq) return;
    state.selectedTask = res.task;
    state.loadingDetail = false;
    render();
  } catch (err) {
    if (ctrl.signal.aborted || seq !== detailSeq) return;
    state.loadingDetail = false;
    state.statusMsg = err instanceof Error ? err.message : "Failed to load task";
    render();
  }
}

async function loadData(): Promise<void> {
  loadController?.abort();
  const ctrl = new AbortController();
  loadController = ctrl;
  const seq = ++loadSeq;
  const params = buildTaskQueryParams(0);

  try {
    const [tasksRes, projectsRes, tagsRes] = await Promise.all([
      api<{ tasks: TaskSummary[]; total: number; counts: TaskCounts }>(
        `/api/tasks?${params.toString()}`,
        { signal: ctrl.signal },
      ),
      api<{ projects: Project[] }>("/api/projects", { signal: ctrl.signal }),
      api<{ tags: { tag: string; count: number }[] }>("/api/tags", { signal: ctrl.signal }),
    ]);
    if (seq !== loadSeq) return;
    state.tasks = tasksRes.tasks;
    state.total = tasksRes.total;
    state.counts = tasksRes.counts;
    state.projects = projectsRes.projects;
    state.tags = tagsRes.tags;
    if (state.selectedTaskId && !state.tasks.some((t) => t.id === state.selectedTaskId)) {
      state.selectedTaskId = null;
      state.selectedTask = null;
    }
    render();
  } catch (err) {
    if (ctrl.signal.aborted || seq !== loadSeq) return;
    state.statusMsg = err instanceof Error ? err.message : "Failed to load tasks";
    render();
  }
}

async function loadMoreTasks(): Promise<void> {
  if (state.loadingMore || state.tasks.length >= state.total) return;
  const seq = loadSeq;
  state.loadingMore = true;
  render();
  try {
    const params = buildTaskQueryParams(state.tasks.length);
    const res = await api<{ tasks: TaskSummary[]; total: number; counts: TaskCounts }>(
      `/api/tasks?${params.toString()}`,
      loadController ? { signal: loadController.signal } : undefined,
    );
    if (seq !== loadSeq) return;
    const seen = new Set(state.tasks.map((t) => t.id));
    for (const t of res.tasks) {
      if (!seen.has(t.id)) state.tasks.push(t);
    }
    state.total = res.total;
    state.counts = res.counts;
  } finally {
    if (seq === loadSeq) {
      state.loadingMore = false;
      render();
    }
  }
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function classifyDue(due: string | null, status: TaskStatus): "overdue" | "today" | "upcoming" | "none" {
  if (!due) return "none";
  const d = due.slice(0, 10);
  const today = todayKey();
  if (status !== "done" && status !== "cancelled" && d < today) return "overdue";
  if (d === today) return "today";
  return "upcoming";
}

function parseDueDateParts(due: string | null, allDay: boolean): { date: string; time: string } {
  if (!due) return { date: "", time: "" };
  if (allDay || due.length === 10) return { date: due.slice(0, 10), time: "" };
  const parsed = new Date(due);
  if (Number.isNaN(parsed.getTime())) return { date: due.slice(0, 10), time: "" };
  const yyyy = String(parsed.getUTCFullYear()).padStart(4, "0");
  const mm = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(parsed.getUTCDate()).padStart(2, "0");
  const hh = String(parsed.getUTCHours()).padStart(2, "0");
  const mi = String(parsed.getUTCMinutes()).padStart(2, "0");
  return { date: `${yyyy}-${mm}-${dd}`, time: `${hh}:${mi}` };
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function renderAuthGate(root: HTMLElement): void {
  const auth = state.auth!;
  const box = el("div", { class: "auth-gate" });
  box.append(
    el("div", { class: "brand-id" }, el("img", { src: "/icon.svg", alt: "Takos Tasks" }), "Takos Tasks"),
  );
  if (auth.authMode === "oidc" && auth.loginUrl) {
    box.append(
      el("p", { class: "status-line" }, "Sign in with your Takosumi workspace account to access your tasks."),
      el("a", { class: "btn btn-primary", href: auth.loginUrl }, "Sign in"),
    );
  } else if (auth.authMode === "token") {
    const tokenInput = el("input", {
      class: "input w-full",
      type: "password",
      placeholder: "Access token",
      autocomplete: "current-password",
    });
    const errEl = el("div", { class: "text-danger" });
    const form = el(
      "form",
      { class: "detail-body" },
      tokenInput,
      errEl,
      el("button", { class: "btn btn-primary", type: "submit" }, "Unlock"),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/auth/token-login", {
          method: "POST",
          body: JSON.stringify({ token: tokenInput.value }),
        });
        await bootstrap();
      } catch (err) {
        errEl.textContent = err instanceof Error ? err.message : "Sign-in failed";
      }
    });
    box.append(el("p", { class: "status-line" }, "Enter your workspace access token to continue."), form);
  } else {
    box.append(
      el(
        "p",
        { class: "status-line" },
        "Access is locked. Configure OIDC, APP_ACCESS_TOKEN, or ALLOW_UNAUTHENTICATED_ACCESS=1.",
      ),
    );
  }
  root.append(box);
}

function renderTaskRow(task: TaskSummary): HTMLElement {
  const isDone = task.status === "done";
  const row = el("div", {
    class: `task-row${isDone ? " done" : ""}${state.selectedTaskId === task.id ? " selected" : ""}`,
  });

  const checkBtn = el(
    "button",
    {
      class: `check-btn${isDone ? " checked" : ""}`,
      type: "button",
      "aria-label": isDone ? "Mark incomplete" : "Mark complete",
    },
    isDone ? "✓" : "",
  );
  checkBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    await api(`/api/tasks/${encodeURIComponent(task.id)}/complete`, {
      method: "POST",
      body: JSON.stringify({ completed: !isDone }),
    });
    await loadData();
    if (state.selectedTaskId === task.id) {
      await loadTaskDetail(task.id);
    }
  });

  const meta = el("div", { class: "task-meta" });
  if (task.due_date) {
    const dueKind = classifyDue(task.due_date, task.status);
    const label = task.due_all_day
      ? task.due_date.slice(0, 10)
      : `${task.due_date.replace("T", " ").slice(0, 16)} UTC`;
    meta.append(
      el(
        "span",
        {
          class: `badge${dueKind === "overdue" ? " badge-overdue" : dueKind === "today" ? " badge-today" : ""}`,
        },
        dueKind === "overdue" ? `Overdue · ${label}` : label,
      ),
    );
  }
  if (task.priority === "urgent" || task.priority === "high") {
    meta.append(el("span", { class: `badge badge-${task.priority}` }, task.priority));
  }
  if (task.project_name) {
    meta.append(el("span", { class: "badge" }, task.project_name));
  }
  for (const tag of task.tags) {
    meta.append(el("span", { class: "badge" }, `#${tag}`));
  }

  row.append(
    checkBtn,
    el("div", { class: "task-main" }, el("div", { class: "task-title" }, task.title), meta),
  );
  row.addEventListener("click", () => {
    void loadTaskDetail(task.id);
  });
  return row;
}

function renderDetailPane(): HTMLElement {
  const pane = el("aside", { class: `detail-pane${state.selectedTaskId ? "" : " hidden-mobile"}` });

  if (!state.selectedTaskId) {
    pane.append(
      el("div", { class: "detail-header" }, "Task details"),
      el("div", { class: "empty-state" }, "Select a task to edit its due date, priority, project, tags, or notes."),
    );
    return pane;
  }

  if (state.loadingDetail || !state.selectedTask || state.selectedTask.id !== state.selectedTaskId) {
    pane.append(
      el("div", { class: "detail-header" }, "Task details"),
      el("div", { class: "empty-state" }, state.statusMsg || "Loading task..."),
    );
    return pane;
  }

  const selected = state.selectedTask;

  const closeBtn = el("button", { class: "btn btn-sm", type: "button" }, "Close");
  closeBtn.addEventListener("click", () => {
    state.selectedTaskId = null;
    state.selectedTask = null;
    render();
  });
  pane.append(el("div", { class: "detail-header" }, "Edit task", closeBtn));

  const titleInput = el("input", { class: "input w-full", value: selected.title, maxlength: "240" });
  const statusSel = el("select", { class: "select w-full" });
  for (const s of ["todo", "in_progress", "done", "cancelled"] as TaskStatus[]) {
    const opt = el("option", { value: s }, s.replace("_", " "));
    if (s === selected.status) opt.selected = true;
    statusSel.append(opt);
  }
  const prioritySel = el("select", { class: "select w-full" });
  for (const p of ["low", "medium", "high", "urgent"] as TaskPriority[]) {
    const opt = el("option", { value: p }, p);
    if (p === selected.priority) opt.selected = true;
    prioritySel.append(opt);
  }
  const projectSel = el("select", { class: "select w-full" });
  projectSel.append(el("option", { value: "" }, "No project (Inbox)"));
  let projectFound = !selected.project_id;
  for (const p of state.projects) {
    const opt = el("option", { value: p.id }, p.name);
    if (p.id === selected.project_id) {
      opt.selected = true;
      projectFound = true;
    }
    projectSel.append(opt);
  }
  if (selected.project_id && !projectFound) {
    const opt = el("option", { value: selected.project_id }, selected.project_name ?? selected.project_id);
    opt.selected = true;
    projectSel.append(opt);
  }

  const initialDue = parseDueDateParts(selected.due_date, selected.due_all_day);
  const dueInput = el("input", {
    class: "input w-full",
    type: "date",
    value: initialDue.date,
  });
  const timeInput = el("input", {
    class: "input w-full",
    type: "time",
    value: initialDue.time,
  });
  const allDayCheck = el("input", { type: "checkbox" });
  allDayCheck.checked = selected.due_all_day;
  timeInput.disabled = allDayCheck.checked;
  let scheduleDirty = false;
  dueInput.addEventListener("change", () => {
    scheduleDirty = true;
  });
  timeInput.addEventListener("change", () => {
    scheduleDirty = true;
  });
  allDayCheck.addEventListener("change", () => {
    scheduleDirty = true;
    timeInput.disabled = allDayCheck.checked;
    if (!allDayCheck.checked && !timeInput.value) {
      timeInput.value = "09:00";
    }
  });

  const tagsInput = el("input", {
    class: "input w-full",
    value: selected.tags.join(", "),
    placeholder: "work, sprint, release",
  });
  const notesArea = el("textarea", {
    class: "textarea w-full",
    rows: "7",
    placeholder: "Notes...",
  });
  notesArea.value = selected.notes;

  const msgEl = el("div", { class: "status-line" }, state.statusMsg);

  const form = el("form", { class: "detail-body" });
  form.append(
    el("label", { class: "field-label" }, "Title", titleInput),
    el(
      "div",
      { class: "field-row" },
      el("label", { class: "field-label" }, "Status", statusSel),
      el("label", { class: "field-label" }, "Priority", prioritySel),
    ),
    el(
      "div",
      { class: "field-row" },
      el("label", { class: "field-label" }, "Due date", dueInput),
      el("label", { class: "field-label" }, "Time (UTC)", timeInput),
    ),
    el(
      "div",
      { class: "field-row" },
      el("label", { class: "field-label" }, "Project", projectSel),
      el("label", { class: "field-label" }, "All day", allDayCheck),
    ),
    el("label", { class: "field-label" }, "Tags (comma-separated)", tagsInput),
    el("label", { class: "field-label" }, "Notes", notesArea),
    msgEl,
  );

  const saveBtn = el("button", { class: "btn btn-primary", type: "submit" }, "Save changes");
  const delBtn = el("button", { class: "btn btn-danger", type: "button" }, "Delete");
  delBtn.addEventListener("click", async () => {
    await api(`/api/tasks/${encodeURIComponent(selected.id)}`, { method: "DELETE" });
    state.selectedTaskId = null;
    state.selectedTask = null;
    state.statusMsg = "";
    await loadData();
  });
  form.append(el("div", { class: "row-gap" }, saveBtn, delBtn));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const patch: Record<string, unknown> = { expected_revision: selected.revision };
      let changed = false;

      if (titleInput.value !== selected.title) {
        patch.title = titleInput.value;
        changed = true;
      }
      if (statusSel.value !== selected.status) {
        patch.status = statusSel.value;
        changed = true;
      }
      if (prioritySel.value !== selected.priority) {
        patch.priority = prioritySel.value;
        changed = true;
      }
      const nextProjId = projectSel.value || null;
      if (nextProjId !== selected.project_id) {
        patch.project_id = nextProjId;
        changed = true;
      }
      if (scheduleDirty) {
        if (!dueInput.value) {
          patch.due_date = null;
          patch.due_all_day = true;
        } else if (allDayCheck.checked) {
          patch.due_date = dueInput.value;
          patch.due_all_day = true;
        } else {
          const t = timeInput.value || "09:00";
          patch.due_date = `${dueInput.value}T${t}:00Z`;
          patch.due_all_day = false;
        }
        changed = true;
      }
      const nextTags = tagsInput.value
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!sameTags(nextTags, selected.tags)) {
        patch.tags = nextTags;
        changed = true;
      }
      if (notesArea.value !== selected.notes) {
        patch.notes = notesArea.value;
        changed = true;
      }

      if (!changed) {
        msgEl.textContent = "No changes to save.";
        return;
      }

      const res = await api<{ task: TaskDetail }>(`/api/tasks/${encodeURIComponent(selected.id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      state.selectedTask = res.task;
      state.statusMsg = "Saved.";
      await loadData();
    } catch (err) {
      msgEl.textContent = err instanceof Error ? err.message : "Save failed";
    }
  });

  pane.append(form);
  return pane;
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();

  if (!state.auth) {
    root.append(el("div", { class: "empty-state" }, "Loading..."));
    return;
  }
  if (!state.auth.authenticated) {
    renderAuthGate(root);
    return;
  }

  const shell = el("div", { class: "shell" });

  // Sidebar
  const sidebar = el("aside", { class: "sidebar" });
  const themeBtn = el(
    "button",
    { class: "btn btn-sm", type: "button" },
    state.theme === "dark" ? "Light" : "Dark",
  );
  themeBtn.addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme();
    render();
  });
  sidebar.append(
    el(
      "div",
      { class: "brand-bar" },
      el("div", { class: "brand-id" }, el("img", { src: "/icon.svg", alt: "Takos Tasks" }), "Takos Tasks"),
      themeBtn,
    ),
  );

  const sidebarBody = el("div", { class: "sidebar-body" });

  // Views
  const viewsList = el("div", { class: "nav-list" });
  const views: { key: TaskView; label: string; count: number; isOverdue?: boolean }[] = [
    { key: "all", label: "All tasks", count: state.counts.all_open },
    { key: "today", label: "Today", count: state.counts.today },
    { key: "upcoming", label: "Upcoming", count: state.counts.upcoming },
    { key: "overdue", label: "Overdue", count: state.counts.overdue, isOverdue: true },
    { key: "inbox", label: "Inbox", count: state.counts.inbox },
    { key: "completed", label: "Completed", count: state.counts.completed },
  ];
  for (const v of views) {
    const active = !state.projectId && state.view === v.key;
    const btn = el(
      "button",
      { class: `nav-item${active ? " active" : ""}`, type: "button" },
      el("span", { class: "nav-item-label" }, v.label),
      el(
        "span",
        { class: `count-badge${v.isOverdue && v.count > 0 ? " overdue" : ""}` },
        String(v.count),
      ),
    );
    btn.addEventListener("click", async () => {
      state.view = v.key;
      state.projectId = "";
      await loadData();
    });
    viewsList.append(btn);
  }
  sidebarBody.append(el("div", undefined, el("div", { class: "section-label" }, "Views"), viewsList));

  // Projects
  const addProjBtn = el("button", { class: "btn btn-sm", type: "button" }, "+");
  addProjBtn.addEventListener("click", () => {
    state.addingProject = !state.addingProject;
    state.projectErrMsg = "";
    render();
  });
  const projSec = el("div", undefined, el("div", { class: "section-label" }, "Projects", addProjBtn));
  const projList = el("div", { class: "nav-list" });
  for (const p of state.projects) {
    const active = state.projectId === p.id;
    const btn = el(
      "button",
      { class: `nav-item${active ? " active" : ""}`, type: "button" },
      el(
        "span",
        { class: "nav-item-left" },
        el("span", { class: "dot" }),
        el("span", { class: "nav-item-label" }, p.name),
      ),
      el("span", { class: "count-badge" }, String(p.open_count)),
    );
    btn.addEventListener("click", async () => {
      state.projectId = p.id;
      await loadData();
    });
    projList.append(btn);
  }
  projSec.append(projList);
  if (state.addingProject) {
    const nameInput = el("input", { class: "input flex-1", placeholder: "Project name", maxlength: "120" });
    const createBtn = el("button", { class: "btn btn-primary btn-sm", type: "submit" }, "Add");
    const errLine = el("div", { class: "text-danger" }, state.projectErrMsg);
    const pForm = el("form", { class: "inline-form" }, nameInput, createBtn);
    pForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!nameInput.value.trim()) return;
      try {
        await api("/api/projects", {
          method: "POST",
          body: JSON.stringify({ name: nameInput.value.trim() }),
        });
        state.addingProject = false;
        state.projectErrMsg = "";
        await loadData();
      } catch (err) {
        state.projectErrMsg = err instanceof Error ? err.message : "Failed to create project";
        errLine.textContent = state.projectErrMsg;
      }
    });
    projSec.append(pForm);
    if (state.projectErrMsg) projSec.append(errLine);
  }
  sidebarBody.append(projSec);

  // Tags
  if (state.tags.length > 0) {
    const pills = el("div", { class: "filter-pills" });
    for (const t of state.tags) {
      const pill = el(
        "button",
        { class: `pill${state.activeTag === t.tag ? " active" : ""}`, type: "button" },
        `#${t.tag} (${t.count})`,
      );
      pill.addEventListener("click", async () => {
        state.activeTag = state.activeTag === t.tag ? "" : t.tag;
        await loadData();
      });
      pills.append(pill);
    }
    sidebarBody.append(el("div", undefined, el("div", { class: "section-label" }, "Tags"), pills));
  }

  sidebar.append(sidebarBody);

  const icsLink = el(
    "a",
    {
      class: "btn btn-sm",
      href: state.projectId
        ? `/api/calendar.ics?project_id=${encodeURIComponent(state.projectId)}`
        : "/api/calendar.ics",
    },
    "Export .ics",
  );
  const footer = el("div", { class: "sidebar-footer" }, icsLink);
  if (state.auth.authMode === "oidc" || state.auth.authMode === "token") {
    const outBtn = el("button", { class: "btn btn-sm", type: "button" }, "Sign out");
    outBtn.addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST" });
      await bootstrap();
    });
    footer.append(outBtn);
  }
  sidebar.append(footer);

  // Main pane
  const main = el("main", { class: "main-pane" });
  const headingText = state.projectId
    ? state.projects.find((p) => p.id === state.projectId)?.name ?? "Project"
    : views.find((v) => v.key === state.view)?.label ?? "Tasks";

  const searchInput = el("input", {
    class: "input",
    type: "search",
    placeholder: "Search tasks (FTS5)...",
    value: state.searchQuery,
  });
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void loadData();
    }, 180);
  });

  const priSel = el("select", { class: "select" });
  for (const [val, lbl] of [
    ["", "All priorities"],
    ["urgent", "Urgent"],
    ["high", "High"],
    ["medium", "Medium"],
    ["low", "Low"],
  ] as const) {
    const opt = el("option", { value: val }, lbl);
    if (val === state.priorityFilter) opt.selected = true;
    priSel.append(opt);
  }
  priSel.addEventListener("change", async () => {
    state.priorityFilter = priSel.value;
    await loadData();
  });

  const listBtn = el(
    "button",
    { class: `btn btn-sm${state.displayMode === "list" ? " btn-active" : ""}`, type: "button" },
    "List",
  );
  listBtn.addEventListener("click", () => {
    state.displayMode = "list";
    render();
  });
  const schedBtn = el(
    "button",
    { class: `btn btn-sm${state.displayMode === "schedule" ? " btn-active" : ""}`, type: "button" },
    "Schedule",
  );
  schedBtn.addEventListener("click", () => {
    state.displayMode = "schedule";
    render();
  });

  main.append(
    el(
      "header",
      { class: "toolbar" },
      el("h1", { class: "toolbar-title" }, headingText),
      el("div", { class: "toolbar-controls" }, searchInput, priSel, listBtn, schedBtn),
    ),
  );

  // Quick-add bar
  const quickTitle = el("input", {
    class: "input flex-1",
    placeholder: "Add a task...",
    maxlength: "240",
    required: "true",
  });
  const quickDue = el("input", { class: "input", type: "date" });
  const quickPri = el("select", { class: "select" });
  for (const p of ["medium", "high", "urgent", "low"]) {
    quickPri.append(el("option", { value: p }, p));
  }
  const quickForm = el(
    "form",
    { class: "quick-add" },
    quickTitle,
    quickDue,
    quickPri,
    el("button", { class: "btn btn-primary", type: "submit" }, "Add task"),
  );
  quickForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!quickTitle.value.trim()) return;
    await api("/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        title: quickTitle.value.trim(),
        due_date: quickDue.value || null,
        due_all_day: true,
        priority: quickPri.value,
        project_id: state.projectId || null,
      }),
    });
    quickTitle.value = "";
    quickDue.value = "";
    await loadData();
  });
  main.append(quickForm);

  // Tasks list or schedule groups
  const listWrap = el("div", { class: "task-list-wrap" });
  if (state.tasks.length === 0) {
    listWrap.append(el("div", { class: "empty-state" }, "No tasks match the current view."));
  } else if (state.displayMode === "schedule") {
    const groups = new Map<string, TaskSummary[]>();
    for (const t of state.tasks) {
      const key = t.due_date ? t.due_date.slice(0, 10) : "Unscheduled";
      const arr = groups.get(key) ?? [];
      arr.push(t);
      groups.set(key, arr);
    }
    for (const [dateKey, items] of groups) {
      const grp = el("section", { class: "task-group" }, el("div", { class: "group-heading" }, dateKey));
      for (const t of items) grp.append(renderTaskRow(t));
      listWrap.append(grp);
    }
  } else {
    const grp = el("section", { class: "task-group" });
    for (const t of state.tasks) grp.append(renderTaskRow(t));
    listWrap.append(grp);
  }

  if (state.tasks.length < state.total) {
    const moreBtn = el(
      "button",
      { class: "btn btn-sm", type: "button" },
      state.loadingMore
        ? "Loading..."
        : `Load more (${state.tasks.length} of ${state.total})`,
    );
    moreBtn.disabled = state.loadingMore;
    moreBtn.addEventListener("click", () => {
      void loadMoreTasks();
    });
    listWrap.append(el("div", { class: "empty-state" }, moreBtn));
  }
  main.append(listWrap);

  shell.append(sidebar, main, renderDetailPane());
  root.append(shell);
}

async function bootstrap(): Promise<void> {
  applyTheme();
  const res = await fetch("/api/auth/status");
  state.auth = (await res.json()) as AuthStatus;
  if (state.auth.authenticated) {
    await loadData();
  } else {
    render();
  }
}

void bootstrap();
