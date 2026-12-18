import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import type { Board, Member, Post, SwarmPlan } from "./board.ts";

type Ref = { member?: string; seq?: number };
type Copy = { title: string; line: string };
type Workstream = {
  id: string;
  title: string;
  owners: string[];
  state: "queued" | "active" | "blocked" | "review" | "done" | "failed";
  note: string;
  short: Copy;
  refs: Ref[];
  stale: boolean;
};
type Attention = {
  id: string;
  kind: "failure" | "review" | "stuck";
  severity: "high" | "med";
  title: string;
  why: string;
  short: Copy;
  refs: Ref[];
};
type Frame = { path: string; seq: number; caption: string };
export type OverviewView = {
  version: 1;
  as_of_seq: number;
  updated_at: string;
  completed: boolean;
  goal: Copy;
  headline: string;
  running_summary: string;
  threads: { id: string; title: string; goal: string; now: string; workstreams: string[]; attention: string[] }[];
  workstreams: Workstream[];
  attention: Attention[];
  now: Record<string, string>;
  reel: { frames: Frame[] };
};
export type Overview = { plan: SwarmPlan; view: OverviewView };
type Options = { now?: number; staleMs?: number; imageRoots?: readonly string[] };

function clip(text: string, max: number) {
  const chars = Array.from(text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
  return chars.length <= max ? chars.join("") : chars.slice(0, max - 1).join("") + "…";
}

// Never copy multi-line reports, screenshot declarations or a raw member into the projection.
function excerpt(text: string, max: number) {
  const line = text.split(/\r?\n/).find((s) => s.trim() && !/^\s*Screenshot:/i.test(s));
  return clip(line ?? "", max);
}

type Progress = { assignment?: Post; latest?: Post; report?: Post; delivery?: Post };

function coordinatorProgress(post: Post, name: string, previous: Progress | undefined, completed: boolean): Progress {
  if (post.brief || !previous) return { assignment: post };
  // Broadcasts and incidental mentions wake workers without reassigning them.
  if (/^@([\w-]+)/.exec(post.body)?.[1].toLowerCase() !== name) return previous;
  if (!completed) return post.to.length === 1 ? { assignment: post } : previous;

  // At close, a blocked follow-up can be handed back by citing the owner's original delivery.
  const { delivery, report } = previous;
  if (report?.stage === "blocked" && delivery && post.body.match(/#\d+/g)?.includes(`#${delivery.id}`))
    return { assignment: previous.assignment, latest: delivery, report: delivery };
  return previous;
}

// Replay public assignments rather than trusting a retained stage or private wake.
// A task boundary leaves previous posts available on the board but not in the new totals.
function currentProgress(board: Board) {
  const facts = new Map<string, Progress>();
  for (const post of board.posts) {
    if (post.id <= board.taskAfter || post.final) continue;
    if (post.author === "coordinator") {
      const targets = post.brief ? post.to.slice(0, 1) : post.to;
      for (const name of targets) facts.set(name, coordinatorProgress(post, name, facts.get(name), board.completed));
    } else {
      const progress = facts.get(post.author) ?? {};
      progress.latest = post;
      if (post.stage) progress.report = post;
      if (post.stage === "done") progress.delivery = post;
      facts.set(post.author, progress);
    }
  }
  const workers = board.tasks.filter((m) => !board.taskAfter || facts.has(m.name));
  return { workers, facts };
}

export function overviewWorkers(board: Board) {
  return currentProgress(board).workers;
}

function projectPlan(board: Board, { workers, facts }: ReturnType<typeof currentProgress>): SwarmPlan {
  const input = board.plan;
  const goal = {
    title: excerpt(input?.goal.title || board.title || board.goal, 80),
    line: excerpt(input?.goal.line || board.goal, 140),
  };
  const tasks = Object.fromEntries(workers.map(({ name, brief }) => {
    const assignment = facts.get(name)?.assignment;
    const fallback = assignment?.body.replace(/^@[\w-]+\s+/, "") ?? (board.taskAfter ? name : brief);
    const title = input && Object.hasOwn(input.tasks, name) ? input.tasks[name] : fallback;
    return [name, excerpt(title, 80) || name];
  }));
  // Keep explicit outcome groups after membership changes. Don't invent a taxonomy from worker names.
  const pending = new Set(Object.keys(tasks));
  const threads = (input?.threads ?? []).slice(0, 6).map((t) => ({
    id: t.id, title: clip(t.title, 64), goal: clip(t.goal, 120), tasks: t.tasks.filter((name) => pending.delete(name)),
  })).filter((t) => t.tasks.length);
  if (pending.size) {
    if (threads.length === 6) threads[5].tasks.push(...pending);
    else {
      let id = "t-goal";
      while (threads.some((t) => t.id === id)) id += "-1";
      threads.push({ id, title: goal.title, goal: goal.line, tasks: [...pending] });
    }
  }
  return { goal, tasks, threads };
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function stateOf(m: Member, report?: Post): Workstream["state"] {
  if (m.state === "paused") return "failed";
  // A new run can retain the previous stage until its first status post.
  if (m.state === "working" && (!report || m.started > report.time)) return "active";
  switch (report?.stage) {
    case "failed": case "done": case "blocked": case "review": return report.stage;
    case "working": return "active";
    default: return "queued";
  }
}

function summarize(streams: Workstream[]) {
  if (!streams.length) return "Awaiting assignments";
  const count = (state: Workstream["state"]) => streams.filter((s) => s.state === state).length;
  const parts = [`${count("done")}/${streams.length} done`];
  for (const state of ["active", "blocked", "failed", "review", "queued"] as const) {
    const n = count(state);
    if (n) parts.push(`${n} ${state}`);
  }
  return parts.join(" · ");
}

function attentionFor(w: Workstream): Attention | undefined {
  const reason = w.stale ? "stale" : w.state;
  if (!["blocked", "failed", "review", "stale"].includes(reason)) return;
  const title = `@${w.owners[0]} ${reason}`;
  const why = w.stale ? "No recent public update" : w.note;
  return {
    id: `att-${w.id.slice(3)}`, title, why, refs: w.refs, short: { title, line: clip(why, 64) },
    kind: reason === "failed" ? "failure" : reason === "review" ? "review" : "stuck",
    severity: reason === "failed" || reason === "blocked" ? "high" : "med",
  };
}

function workstream(m: Member, title: string, staleBefore: number, progress: Progress = {}): Workstream {
  const { report, latest, assignment } = progress;
  const state = stateOf(m, report);
  const last = latest ?? assignment;
  const stale = (state === "active" || state === "queued") && Math.max(m.started, last?.time ?? 0) <= staleBefore;
  const refs: Ref[] = [{ member: m.name }];
  if (last) refs.push({ seq: last.id });
  if (report && report !== last) refs.push({ seq: report.id });
  const note = m.state === "paused" ? "Paused" : excerpt(latest?.body ?? "", 140) || state;
  return {
    id: `ws-${digest(m.name)}`, owners: [m.name], state, stale, title, note, refs,
    short: { title: clip(title, 48), line: clip(note, 64) },
  };
}

function groupProgress(plan: SwarmPlan, workstreams: Workstream[]) {
  const rank = { failure: 0, review: 1, stuck: 2 };
  const attention = workstreams.map(attentionFor).filter((a) => a !== undefined)
    .sort((a, b) => rank[a.kind] - rank[b.kind]);
  const threads = plan.threads.map(({ id, title, goal, tasks }) => {
    const group = workstreams.filter((w) => tasks.includes(w.owners[0]));
    const asks = attention.filter((a) => tasks.includes(a.refs[0].member!));
    const priority = asks.length ? 0 : group.some((w) => w.state === "active") ? 1
      : group.every((w) => w.state === "done") ? 3 : 2;
    const thread = {
      id, title, goal, now: summarize(group),
      workstreams: group.map((w) => w.id), attention: asks.map((a) => a.id),
    };
    return { priority, thread };
  }).sort((a, b) => a.priority - b.priority).map(({ thread }) => thread);
  return { attention, threads };
}

export function buildOverview(board: Board, options: Options = {}): Overview {
  const now = options.now ?? Date.now();
  const progress = currentProgress(board);
  const plan = projectPlan(board, progress);
  const staleBefore = board.completed || board.done ? -Infinity : now - (options.staleMs ?? 180_000);
  const workstreams = progress.workers.map((m) => workstream(m, plan.tasks[m.name], staleBefore, progress.facts.get(m.name)));
  const { attention, threads } = groupProgress(plan, workstreams);
  const seq = board.posts.at(-1)?.id ?? 0;
  // The first post of a new task may still be pending when a previous narrator run returns.
  const narration = seq > board.taskAfter && board.narration?.as_of_seq === seq
    ? excerpt(board.narration.running_summary, 240) : "";
  const phase = board.completed ? "Completed" : board.done ? "Stopped" : "";
  const summary = phase ? `${phase} · ${summarize(workstreams)}` : narration || summarize(workstreams);
  const current = Object.fromEntries(board.roster.map((m) => [m.name, m.state === "killed" ? "Retired" : m.state]));
  current.coordinator = phase || "Coordinating";
  for (const w of workstreams) current[w.owners[0]] = w.stale ? "Stale" : w.state;
  const view: OverviewView = {
    version: 1, as_of_seq: seq, updated_at: new Date(now).toISOString(), completed: board.completed,
    goal: plan.goal, headline: `${plan.goal.title}: ${summary}`, running_summary: summary,
    workstreams, threads, attention, now: current, reel: { frames: [] },
  };
  if (options.imageRoots?.length) {
    view.reel.frames = screenshots(board, options.imageRoots);
    // Deep paths can otherwise make an entire snapshot unreadable by the pane.
    while (view.reel.frames.length && Buffer.byteLength(JSON.stringify(view)) >= 65536) view.reel.frames.shift();
  }
  return { plan, view };
}

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function imageType(path: string, header: Buffer) {
  switch (extname(path).toLowerCase()) {
    case ".png": return header.toString("hex", 0, 8) === "89504e470d0a1a0a" ? "image/png" : undefined;
    case ".jpg": case ".jpeg": return header.toString("hex", 0, 3) === "ffd8ff" ? "image/jpeg" : undefined;
    case ".webp": return header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8) === "WEBP" ? "image/webp" : undefined;
  }
}

function withImage<T>(path: string, roots: readonly string[], use: (real: string, type: string, fd: number, size: number) => T) {
  if (!isAbsolute(path) || /[\p{Cc}\p{Cf}]/u.test(path) || !/\.(png|jpe?g|webp)$/i.test(path)) return;
  try {
    const root = roots.find((dir) => isAbsolute(dir) && inside(dir, path));
    if (!root || !lstatSync(root).isDirectory()) return;
    const real = realpathSync.native(path);
    if (!inside(realpathSync.native(root), real) || !lstatSync(real).isFile()) return;
    // Only a signature check, not a decoder. Never copy image contents to the export.
    const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
      const header = Buffer.alloc(12);
      readSync(fd, header);
      const type = imageType(real, header);
      if (type) return use(real, type, fd, stat.size);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, inaccessible or malformed paths are not frames.
  }
}

// Revalidate when a frame is requested and read only from the checked descriptor, never a second open.
export function readFrame(path: string, root: string) {
  return withImage(path, [root], (real, type, fd, size) => {
    if (real !== path) return;
    const bytes = Buffer.alloc(size);
    if (readSync(fd, bytes, 0, size, 0) === size && imageType(real, bytes) === type) return { type, bytes };
  });
}

function screenshots(board: Board, roots: readonly string[]) {
  const frames = new Map<string, Frame>();
  for (let i = board.posts.length - 1; i >= 0 && frames.size < 24; i--) {
    const post = board.posts[i];
    if (post.id <= board.taskAfter) break;
    if (!board.members.has(post.author) || ["coordinator", "monitor", "narrator"].includes(post.author)) continue;
    for (const line of post.body.split(/\r?\n/).reverse()) {
      const match = /^\s*Screenshot:\s*([^|]+)\|\s*(.+)$/.exec(line);
      if (!match) continue;
      const caption = clip(match[2], 80);
      const path = caption && withImage(match[1].trim(), roots, (real) => real);
      if (path && !frames.has(path)) frames.set(path, { path, seq: post.id, caption });
      if (frames.size === 24) break;
    }
  }
  return [...frames.values()].reverse();
}

function segment(id: string) {
  if (!id) throw new Error("Missing overview identifier");
  return /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) ? id : `~${digest(id)}`;
}

export function overviewDir(root: string, sessionId: string, swarmId: string) {
  if (!isAbsolute(root)) throw new Error("Expected absolute overview root");
  return join(root, segment(sessionId), segment(swarmId));
}

// Creates the private per-session, per-swarm directory and returns its path.
export function ensureOverviewDir(root: string, sessionId: string, swarmId: string) {
  const dir = overviewDir(root, sessionId, swarmId);
  privateDir(root);
  privateDir(join(root, segment(sessionId)));
  privateDir(dir);
  return dir;
}

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Expected a private overview directory");
  }
}

// The plan is static across status updates. Keep its inode/mtime until the assignments change.
function samePlan(path: string, json: string) {
  const size = Buffer.byteLength(json);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== size || (process.getuid && (stat.mode & 0o077))) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buf = Buffer.alloc(size);
    return readSync(fd, buf) === size && buf.toString() === json;
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, json: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function writeOverview(root: string, sessionId: string, swarmId: string, overview: Overview) {
  const plan = JSON.stringify(overview.plan);
  const view = JSON.stringify(overview.view);
  if ([plan, view].some((data) => Buffer.byteLength(data) >= 65536)) throw new Error("Overview exceeds 64 KiB");
  const dir = ensureOverviewDir(root, sessionId, swarmId);
  const planPath = join(dir, "plan.json");
  if (!samePlan(planPath, plan)) atomicWrite(planPath, plan);
  atomicWrite(join(dir, "view.json"), view);
  return dir;
}
