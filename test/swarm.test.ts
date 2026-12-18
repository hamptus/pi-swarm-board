import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { createCodingTools, createReadOnlyTools, initTheme, type ExtensionAPI, type ExtensionContext, type Theme, type ThemeStyle } from "@earendil-works/pi-coding-agent";
import { colorToHex, getCapabilities, setCapabilities, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { mentions, type BoardEvent } from "../board.ts";
import { Swarm } from "../swarm.ts";
import { BoardView, tray } from "../ui.ts";

type FixtureOptions = { swarm?: Record<string, unknown>; sessionFile?: string; cost?: number };

function fixture(t: TestContext, replies: (ToolCall | string | Error)[] = [], extraTools?: unknown, options: FixtureOptions = {}) {
  const saved: BoardEvent[] = [];
  let assistantMessage: AssistantMessage;
  const calls: Context[] = [];
  const model = { provider: "mock", id: "one", api: "openai-completions" } as const;
  // Finish-mechanics tests predate required verification; verification tests turn it back on.
  const swarmSettings = { requireVerifier: false, ...(extraTools === undefined ? {} : { extraTools }), ...options.swarm };
  const pi = {
    getActiveTools: () => ["read", "write", "bash"],
    getSettings: () => ({ swarm: swarmSettings }),
    appendEntry: (_: string, event: BoardEvent) => saved.push(event),
    appendUsage() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    model,
    mode: "print",
    hasUI: false,
    cwd: process.cwd(),
    scopedModels: [],
    isIdle: () => true,
    ui: { notify() {} },
    sessionManager: {
      getBranch: () => saved.map((data) => ({ type: "custom", customType: "pi-swarm-v1", data })),
      ...(options.sessionFile && { getSessionFile: () => options.sessionFile, getSessionId: () => "session-1" }),
    },
    modelRegistry: {
      getAvailable: () => [model, { ...model, id: "two" }],
      streamSimple(_: unknown, context: Context) {
        calls.push(context);
        const next = replies.shift() ?? call("swarm_wait");
        if (next instanceof Error) throw next;
        const msg: AssistantMessage = {
          ...model,
          role: "assistant",
          model: "one",
          timestamp: Date.now(),
          content: [typeof next === "string" ? { type: "text", text: next } : next],
          stopReason: typeof next === "string" ? "stop" : "toolUse",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost ?? 0 },
          },
        };
        assistantMessage = msg;
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "start", partial: msg });
        stream.push({ type: "done", reason: msg.stopReason === "stop" ? "stop" : "toolUse", message: msg });
        return stream;
      },
    },
  } as unknown as ExtensionContext;
  const s = new Swarm(pi, ctx);
  const tools = createCodingTools(ctx.cwd);
  const nested: ToolCall[] = [];
  s.toolContext = {
    cwd: ctx.cwd,
    tools,
    async executeTool(name, args, options) {
      const toolCall = call(name, args ?? {});
      nested.push(toolCall);
      return runToolCall(toolCall, {
        ...options,
        assistantMessage,
        context: { messages: [], tools },
        tools,
        beforeToolCall: async () => name === "edit" ? { block: true, reason: "Denied by Pi policy" } : undefined,
      });
    },
  };
  t.after(() => s.stop());
  s.start("Investigate 中文 🐝");
  return { s, calls, nested, saved };
}

function call(name: string, args = {}): ToolCall {
  return { name, id: crypto.randomUUID(), type: "toolCall", arguments: args };
}

test("numbered group wakes once each; killed names stay retired", async (t) => {
  const { s, calls } = fixture(t);
  await s.manage({ action: "add", name: "fix", count: 2, brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  assert.equal(calls.length, 2);
  assert.equal(s.agents.has("monitor"), false);
  assert.deepEqual(
    s.agents.get("fix-1")?.state.tools.map((t) => t.name),
    ["read_board", "post_to_board", "swarm_wait", "read"],
  );
  assert.deepEqual(mentions("don't @fix @fix-1 `@monitor` '@name' test@example.org we're @fix"), ["fix", "fix-1"]);
  assert.throws(() => s.post("coordinator", "@name"), /placeholder/);
  assert.match(s.post("coordinator", "@fix @fix-1 @nobody"), /Unknown/);
  await s.waitForWorkers();
  assert.equal(calls.length, 4);
  await s.manage({ action: "kill", name: "fix-1" });
  assert.match(s.post("coordinator", "@all @fix-1"), /killed/);
  await s.waitForWorkers();
  assert.equal(calls.length, 5);
  await assert.rejects(s.manage({ action: "add", name: "fix-1", brief: "again" }), /cannot be reused/);
});

test("UTF-8 pages and latest never skip an unread mention", async (t) => {
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "docs", brief: "inspect" });
  await s.waitForWorkers();
  const m = s.member("docs");
  const b = s.board;
  b.read(m);
  b.post("coordinator", `@docs ${"蜂".repeat(3000)}`);
  b.post("coordinator", `last ${"蜂".repeat(3000)}`);
  const tail = b.read(m, 0, 20, true);
  assert.match(tail, /last/);
  assert.match(tail, /Unread mention #3/);
  assert.equal(m.cursor, 2);
  assert.match(b.read(m), /after=3/);
  assert.equal(m.cursor, 3);
  assert.match(b.read(m), /last/);
  assert.equal(b.read(m), "No new posts.");
});

test("worker post wakes verifier, private reply stays off board; restore spends nothing", async (t) => {
  const { s, calls } = fixture(t, [
    call("swarm_wait"),
    call("post_to_board", { message: "@verifier ready", status: "review" }),
  ]);
  await s.manage({ action: "add", name: "verifier", brief: "review" });
  await s.waitForWorkers();
  await s.manage({ action: "add", name: "parser", brief: "parse" });
  await s.waitForWorkers();
  assert.equal(s.member("parser").stage, "review");
  assert.equal(calls.length, 4);
  const count = s.board.posts.length;
  s.wake(s.member("parser"), { private: true, text: "private note" });
  await s.waitForWorkers();
  assert.equal(s.board.posts.length, count);
  const restored = new Swarm(s.pi, s.ctx);
  t.after(() => restored.stop());
  restored.restore();
  assert.deepEqual(restored.board.posts, s.board.posts);
  assert.deepEqual(restored.board.history, s.board.history);
  restored.checkStall(Date.now() + 200000);
  assert.equal(calls.length, 5);
  await restored.manage({ action: "model", name: "parser", model: "two" });
  await restored.waitForWorkers();
  assert.equal(restored.member("parser").model, "mock/two");
  assert.match(JSON.stringify(calls.at(-1)), /private note/);
  await restored.manage({ action: "add", name: "copy", brief: "fork", fork: "parser" });
  await restored.waitForWorkers();
  assert.match(JSON.stringify(calls.at(-1)), /private note/);
});

async function reportingWorker(t: TestContext, next: ToolCall | string | Error = call("swarm_wait")) {
  const { s } = fixture(t, [call("post_to_board", { message: "@coordinator verified", status: "done" }), next]);
  let report!: () => void, release!: () => void;
  const reported = new Promise<void>((resolve) => (report = resolve));
  const park = new Promise<void>((resolve) => (release = resolve));
  await s.manage({ action: "add", name: "dev", brief: "inspect" });
  s.agents.get("dev")!.subscribe(async (event) => {
    if (event.type === "tool_execution_end" && event.toolName === "post_to_board") {
      report();
      await park;
    }
  });
  await reported;
  assert.equal(s.member("dev").state, "working");
  assert.equal(s.board.posts.at(-1)?.stage, "done");
  return { s, release };
}

test("finish waits for a worker parking after its done report, then shows Done", async (t) => {
  const { s, release } = await reportingWorker(t);
  const finish = s.manage({ action: "finish", summary: "Verified" });
  assert.equal(s.board.completed, false);
  release();
  await s.waitForWorkers();
  assert.match(await finish, /Task complete/);
  assert.equal(s.member("dev").state, "waiting");
  const theme = { fg: (_: string, text: string) => text } as Theme;
  assert.match(tray(s, theme, 120, -1, false)[0], /\bDone\b/);
  assert.equal(s.reports.length, 1); // No redundant park notification.
});

test("repeated finish while parking or on standby records one completion", async (t) => {
  const { s, release } = await reportingWorker(t);
  let completions = 0;
  s.changed = (event) => { if (event?.type === "complete") completions++; };
  const finish = () => s.manage({ action: "finish", summary: "Verified" });
  const pending = [finish(), finish()];
  release();
  await s.waitForWorkers();
  for (const result of await Promise.all([...pending, finish()])) assert.match(result, /Task complete/);
  assert.equal(completions, 1);
  assert.equal(s.board.posts.filter((post) => post.body === "Verified").length, 1);
});

test("finish times out without completing later; park notifies the coordinator to retry", async (t) => {
  const { s, release } = await reportingWorker(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const finish = s.manage({ action: "finish", summary: "Too soon" });
  t.mock.timers.tick(3000);
  await assert.rejects(finish, /still working.*retry finish/);
  release();
  await s.waitForWorkers();
  assert.equal(s.board.completed, false);
  assert.match(s.reports.at(-1)!, /Workers have parked.*retry finish/);
  await s.manage({ action: "finish", summary: "Verified" });
  assert.equal(s.board.completed, true);
});

test("finish cannot reuse a done report after another wake", async (t) => {
  const { s, release } = await reportingWorker(t);
  release();
  await s.waitForWorkers();
  assert.equal(s.board.completed, false);
  s.wake(s.member("dev"), { text: "follow up" });
  await assert.rejects(s.manage({ action: "finish", summary: "Stale" }), /still working/);
  await s.waitForWorkers();
  assert.equal(s.board.completed, false);
});

for (const change of ["new post", "new work", "user input", "another tool", "failure", "cancel", "stop"]) {
  test(`finish while parking rejects on ${change}`, async (t) => {
    const next = change === "another tool" ? call("read_board") : change === "failure" ? new Error("quota") : "";
    const { s, release } = await reportingWorker(t, next);
    const controller = new AbortController();
    const finish = s.manage({ action: "finish", summary: "Stale" }, controller.signal);
    if (change === "new post") s.post("coordinator", "Update");
    if (change === "new work") s.wake(s.member("dev"), { text: "follow up" });
    if (change === "user input") s.beginTurn(true);
    if (change === "cancel") controller.abort();
    if (change === "stop") s.stop();
    if (change === "cancel" || change === "stop") await assert.rejects(finish, /abort/i);
    release();
    await s.waitForWorkers();
    await assert.rejects(finish, /changed|abort/i);
    assert.equal(s.board.completed, false);
    assert.ok(!s.board.posts.some((post) => post.body === "Stale"));
  });
}

test("worker requests a coordinator decision on the board and keeps private replies off it", async (t) => {
  const { s, calls } = fixture(t, [
    call("post_to_board", { message: "@coordinator Decide which file owns the change", status: "blocked" }),
    call("swarm_wait"),
    "private answer",
    "public answer",
  ]);
  await s.manage({ action: "add", name: "docs", brief: "check docs" });
  await s.waitForWorkers();
  const worker = s.member("docs");
  assert.equal(worker.state, "waiting");
  assert.equal(worker.stage, "blocked");
  assert.match(s.reports.at(-1)!, /Decide which file/);
  assert.match(s.agents.get("docs")!.state.systemPrompt!, /post the blocker to @coordinator and then call swarm_wait/);
  assert.match(s.agents.get("docs")!.state.systemPrompt!, /user's language/);
  const count = calls.length;
  s.post("coordinator", "Unaddressed update");
  await s.waitForWorkers();
  assert.equal(calls.length, count);

  s.wake(worker, { private: true, text: "private note" });
  const earlyFinish = s.manage({ action: "finish", summary: "early" });
  s.post("coordinator", "@docs share the public outcome");
  await assert.rejects(earlyFinish, /still working/);
  assert.equal(s.board.completed, false);
  await s.waitForWorkers();
  assert.ok(s.reports.some((report) => report.includes("Workers have parked")));
  assert.equal(calls.length, count + 2);
  assert.match(s.board.posts.at(-1)!.body, /public answer/);
  assert.doesNotMatch(JSON.stringify(s.board.posts), /private/);
  assert.match(JSON.stringify(s.board.history.get("docs")), /private answer/);
});

test("workspace reads work but cannot traverse outside the worker directory", async (t) => {
  const { s } = fixture(t, [call("read", { path: "package.json" }), call("read", { path: "@../" })]);
  await s.manage({ action: "add", name: "docs", brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  const results = s.board.history.get("docs")!.filter((m) => m.role === "toolResult");
  assert.match(JSON.stringify(results[0].content), /pi-swarm-board/);
  assert.match(JSON.stringify(results[1].content), /Outside worker workspace/);
});

test("paused workers don't retry, monitor wakes once on a stall", async (t) => {
  const { s, calls } = fixture(t, [new Error("quota")]);
  await s.manage({ action: "add", name: "check", brief: "inspect" });
  await s.waitForWorkers();
  assert.equal(s.member("check").state, "paused");
  assert.match(s.member("check").error!, /quota/);
  assert.match(s.reports[0], /@coordinator Paused/);
  assert.doesNotMatch(JSON.stringify([s.status(), s.board.posts, s.overview(), s.board.history.get("check")]), /quota/);
  assert.equal(calls.length, 1);
  s.post("coordinator", "@check resume");
  await s.waitForWorkers();
  assert.equal(s.member("check").state, "waiting");
  s.checkStall(Date.now() + 200000);
  await s.waitForWorkers();
  s.checkStall(Date.now() + 400000);
  assert.equal(calls.length, 3);
  assert.ok(s.agents.has("monitor"));
  await s.manage({ action: "finish", summary: "completed" });
  assert.equal(s.active, true);
  s.beginTurn(true);
  assert.equal(s.board.completed, true);
  s.post("coordinator", "Nothing else to do yet.");
  s.checkStall(Date.now() + 600000);
  await s.waitForWorkers();
  assert.equal(calls.length, 3);
  s.post("coordinator", "@check follow up");
  assert.equal(s.board.completed, false);
  await s.waitForWorkers();
  assert.equal(calls.length, 4);
  s.checkStall(Date.now() + 200000);
  await s.waitForWorkers();
  assert.equal(calls.length, 5);
  await s.manage({ action: "finish", summary: "completed again" });
  s.resume();
  s.checkStall(Date.now() + 800000);
  await s.waitForWorkers();
  assert.equal(calls.length, 6);
});

test("private failures never publish provider errors, trigger narration, or expose them via status", async (t) => {
  const { s, calls } = fixture(t, ["", "", new Error("provider echoed PRIVATE")]);
  await s.manage({ action: "add", name: "dev", brief: "inspect" });
  await s.waitForWorkers();
  await s.manage({ action: "add", name: "narrator" });
  await s.waitForWorkers();
  const before = s.board.posts.length;
  s.wake(s.member("dev"), { private: true, text: "PRIVATE" });
  await s.waitForWorkers();
  assert.equal(s.member("dev").state, "paused");
  assert.match(s.member("dev").error!, /PRIVATE/);
  assert.equal(calls.length, 3);
  assert.equal(s.board.posts.length, before);
  assert.doesNotMatch(JSON.stringify([s.status(), s.board.posts, s.overview()]), /PRIVATE/);
});

test("worker tools are the role allowlist intersected with Pi callable tools", async (t) => {
  const { s, calls, nested } = fixture(t, [call("swarm_wait"), call("swarm_wait"), "No unresolved stall."]);
  const ctx = s.toolContext!;
  const inspection = createReadOnlyTools(ctx.cwd);
  const writing = createCodingTools(ctx.cwd).filter((tool) => tool.name !== "read");
  const other = ["powershell", "mcp_browser", "invoke_subagent", "send_message", "load_skill", "manage_task", "swarm", "ask_user"];
  s.toolContext = { ...ctx, tools: [...inspection, ...writing, ...other.map((name) => ({ ...inspection[0], name }))] };
  const names = (name: string) => s.agents.get(name)?.state.tools.map((tool) => tool.name).sort();
  const boardTools = ["read_board", "post_to_board", "swarm_wait"];
  const inspectors = ["read", "ls", "find", "grep"];
  await s.manage({ action: "add", name: "tester", brief: "Run tests without editing" });
  await s.waitForWorkers();
  assert.deepEqual(names("tester"), [...boardTools, ...inspectors, "bash", "edit", "write"].sort());
  await s.manage({ action: "add", name: "reader", brief: "Inspect", readOnly: true });
  await s.waitForWorkers();
  assert.deepEqual(names("reader"), [...boardTools, ...inspectors].sort());

  const before = s.board.posts.length;
  s.checkStall(Date.now() + 200_000);
  await s.waitForWorkers();
  assert.deepEqual(names("monitor"), [...boardTools].sort());
  const prompt = s.agents.get("monitor")?.state.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /relevant post #ids/);
  assert.match(prompt, /language of the swarm goal and board posts/);
  assert.doesNotMatch(prompt, /ask_user|Implement missing operations/);
  assert.ok(calls.at(-1)?.messages.some((m) => JSON.stringify(m.content).includes("relevant post #ids")));
  assert.equal(s.board.posts.length, before); // Plain monitor replies are not stall alerts.
  assert.deepEqual(nested, []);

  s.toolContext = { ...ctx, tools: [inspection[0]] };
  s.wake(s.member("tester"), { text: "Follow up" });
  await s.waitForWorkers();
  assert.deepEqual(names("tester"), [...boardTools, "read"].sort());
});

test("swarm.extraTools appends callable plugins to every role without expanding built-in access", async (t) => {
  const shared = ["read_board", "post_to_board", "swarm_wait"];
  const narration = ["read_board", "read_overview", "publish_overview", "swarm_wait"];
  const reserved = [...shared, ...narration, "swarm", "invoke_subagent", "send_message", "ask_user", "powershell", "codemode"];
  const extras = [" lookup ", "lookup", "missing", "search", "", null, 42, "read", "bash", "edit", "write", ...reserved];
  const { s } = fixture(t, [], extras);
  const ctx = s.toolContext!;
  const plugins = ["search", "other", "lookup", ...reserved].map((name) => ({ ...ctx.tools[0], name }));
  s.toolContext = { ...ctx, tools: [...plugins, ...ctx.tools] };
  const names = (name: string) => s.agents.get(name)?.state.tools.map((tool) => tool.name);
  await s.manage({ action: "add", name: "dev", count: 2, brief: "Check" });
  await s.waitForWorkers();
  for (const name of ["dev-1", "dev-2"])
    assert.deepEqual(names(name), [...shared, ...ctx.tools.map((tool) => tool.name), "lookup", "search"]);
  await s.manage({ action: "add", name: "audit", readOnly: true, fork: "dev-1", brief: "Review" });
  await s.waitForWorkers();
  assert.deepEqual(names("audit"), [...shared, "read", "lookup", "search"]);
  s.checkStall(Date.now() + 200_000);
  await s.waitForWorkers();
  assert.deepEqual(names("monitor"), [...shared, "lookup", "search"]);
  await s.manage({ action: "add", name: "narrator" });
  await s.waitForWorkers();
  assert.deepEqual(names("narrator"), [...narration, "lookup", "search"]);

  s.toolContext = ctx;
  s.wake(s.member("audit"), { private: true, text: "Review again" });
  await s.waitForWorkers();
  assert.deepEqual(names("audit"), [...shared, "read"]);
});

test("workers use Pi's hooks without Swarm prompts in TUI and headless mode", async (t) => {
  for (const mode of ["tui", "print"]) {
    const { s, nested } = fixture(t, [
      call("bash", { command: "printf allowed" }),
      call("edit", { path: "denied.txt", edits: [{ oldText: "a", newText: "b" }] }),
    ]);
    Object.assign(s.ctx, { mode });
    await s.manage({ action: "add", name: "worker", brief: "inspect" });
    await s.waitForWorkers();
    assert.deepEqual(nested.map((c) => c.name), ["bash", "edit"]);
    const results = s.board.history.get("worker")!.filter((m) => m.role === "toolResult");
    assert.equal(results[0].isError, false);
    assert.match(JSON.stringify(results[0].content), /allowed/);
    assert.equal(results[1].isError, true);
    assert.match(JSON.stringify(results[1].content), /Denied by Pi policy/);
  }
});

test("isolated workers give Pi the real paths and shell directory", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi swarm's copy-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { s, nested } = fixture(t, [
    call("swarm_wait"),
    call("write", { path: "out.txt", content: "copy" }),
    call("bash", { command: "pwd" }),
    call("read", { path: "@out.txt" }),
    call("lookup", { path: "remote/key" }),
  ], ["lookup"]);
  const ctx = s.toolContext!;
  let pluginInput: unknown;
  s.toolContext = {
    ...ctx, tools: [...ctx.tools, { ...ctx.tools[0], name: "lookup" }],
    async executeTool(name, args, options) {
      if (name !== "lookup") return ctx.executeTool(name, args, options);
      pluginInput = args;
      return { toolCall: call(name, args ?? {}), result: { content: [], details: {} }, isError: false };
    },
  };
  await s.manage({ action: "add", name: "worker", brief: "inspect" });
  await s.waitForWorkers();
  const worker = s.member("worker");
  worker.cwd = cwd;
  s.wake(worker, { text: "resume" });
  await s.waitForWorkers();
  assert.equal(nested[0].arguments.path, join(cwd, "out.txt"));
  assert.equal(nested[2].arguments.path, join(cwd, "out.txt"));
  assert.deepEqual(pluginInput, { path: "remote/key" });
  assert.equal(await readFile(join(cwd, "out.txt"), "utf8"), "copy");
  const output = s.board.history.get("worker")!.find((m) => m.role === "toolResult" && m.toolName === "bash");
  assert.ok(output?.role === "toolResult" && JSON.stringify(output.content).includes(cwd));
});

test("board keyboard navigation, nested escape and terminal width", async (t) => {
  initTheme("dark", false);
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: null });
  t.after(() => setCapabilities(capabilities));
  const theme = {
    fg: (_: string, s: string) => s,
    bold: (s: string) => s,
    style(s: string, { fg }: ThemeStyle) {
      if (s === "monitor" && typeof fg === "object") assert.equal(colorToHex(fg), "#f1a252");
      return s;
    },
  } as unknown as Theme;
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "docs", brief: "inspect" });
  await s.waitForWorkers();
  for (const name of ["limiter", "monitor"]) s.board.update({ ...s.member("docs"), name });
  s.board.post("docs", `**你好** 🐝\n\n${"line\n".repeat(30)}`);
  let h = 36,
    closed = false;
  const view = new BoardView(
    s,
    theme,
    () => h,
    () => {},
    () => {
      closed = true;
    },
  );
  t.after(() => view.dispose());
  for (const [w, rows] of [
    [120, 36],
    [77, 28],
    [51, 24],
    [32, 12],
    [22, 6],
    [8, 2],
  ]) {
    h = rows;
    const lines = view.render(w);
    assert.equal(lines.length, h);
    assert.ok([...lines, ...tray(s, theme, w, -1, false)].every((l) => visibleWidth(l) <= w));
    assert.doesNotMatch(lines.join("\n"), /^ *Message ·/m);
    if (w < 54) assert.doesNotMatch(lines.join("\n"), /Overview/);
    assert.match(lines.join("\n"), new RegExp(`^ *> #${s.board.posts.at(-1)!.id}`, "m"));
  }
  h = 36;
  const render = () => view.render(120).join("\n");
  assert.match(render(), /🐝 +Swarm board .*\[follow: on\]/);
  assert.match(render(), /🐝 coordinator +○ waiting[^\n]*\n +🐝 docs +○ waiting/);
  const press = (...keys: string[]) => {
    for (const key of keys) view.handleInput(key);
  };
  press("p", "z", "o");
  assert.match(render(), /main › docs/);
  press("\x1b");
  assert.equal(view.filter, "docs");
  assert.equal(view.zoom, true);
  assert.doesNotMatch(render(), /Roster/);
  press("\x1b", "\x1b", "g", "\r", "\t", "]");
  assert.match(render(), /Message · #2/);
  press("G", "[", "\x1b", "\r");
  assert.equal(view.showMessage, false);
  press("\x1b[Z", "j", "\r");
  assert.equal(view.details, true);
  assert.match(render(), /\n +inspect/);
  assert.match(render(), /^ *Posts ·/m);
  h = 10;
  press("G");
  assert.match(view.render(28).join("\n"), /^> 🐝 monitor /m);
  press("\t");
  assert.match(view.render(28).join("\n"), /^Posts ·/m);
  press("q");
  assert.ok(closed);
});


test("board can open Message without taking focus and resets on reopening", (t) => {
  initTheme("dark", false);
  const { s } = fixture(t);
  s.board.post("coordinator", "first message");
  s.board.post("coordinator", "latest message");
  let height = 28;
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const open = () => {
    const view = new BoardView(s, theme, () => height, () => {}, () => {}, undefined, true);
    t.after(() => view.dispose());
    return view;
  };
  const view = open();
  assert.equal(view.pane, "Posts");
  assert.match(view.render(100).join("\n"), /Message · #2/);
  view.handleInput("k");
  assert.match(view.render(100).join("\n"), /Message · #1/);
  view.handleInput("\r");
  assert.doesNotMatch(view.render(100).join("\n"), /Message ·/);
  view.handleInput("\r");
  assert.match(view.render(100).join("\n"), /Message · #1/);
  view.handleInput("\r");
  const reopened = open();
  assert.equal(reopened.pane, "Posts");
  assert.match(reopened.render(100).join("\n"), /Message · #2/);
  height = 10;
  assert.match(reopened.render(30).join("\n"), /Posts ·/);
  reopened.handleInput("\t");
  assert.match(reopened.render(30).join("\n"), /Message · #2/);
});

test("Kitty cards wrap by available width while the non-image roster stays single-column", (t) => {
  const caps = getCapabilities();
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  const leader = s.member("coordinator");
  for (const name of ["cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"])
    s.board.update({ ...leader, name, brief: `Inspect ${name}`, stage: "waiting" });
  s.board.post("cache-auditor", "Post 1", "done");
  for (let i = 2; i <= 5; i++) s.board.post("coordinator", `Post ${i}`);
  let images: typeof caps.images = "kitty";
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style(text: string, { fg, underline }: ThemeStyle) {
      if (text === "monitor" && s.board.members.size === 6) {
        assert.equal(underline, true);
        if (images === "kitty") {
          assert.ok(typeof fg === "object");
          assert.equal(colorToHex(fg), "#f1a252");
        } else assert.equal(fg, undefined);
      }
      return text;
    },
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 28, () => {}, () => {});
  t.after(() => view.dispose());
  view.handleInput("\t");
  for (let i = 0; i < 3; i++) view.handleInput("j");
  for (images of ["kitty", null] as const) {
    setCapabilities({ ...caps, images });
    const lines = view.render(120);
    assert.equal(lines.length, 28);
    assert.ok(lines.every((line) => visibleWidth(line) <= 120));
    assert.equal(lines.some((line) => line.includes("\x1b_G")), images === "kitty");
    const screen = lines.join("\n");
    assert.match(screen, /Overview · 1 of 4 tasks done[\s\S]*● Inspect cache-auditor +■ +1\/1  cache-auditor done[\s\S]*Roster · 6 members[\s\S]*Posts · 5 total[\s\S]*> #5/);
    const roster = screen.slice(screen.indexOf("Roster ·"), screen.indexOf("Posts ·"));
    if (images === "kitty") {
      assert.match(roster, /coordinator ♛.+cache-auditor.+data-auditor/);
      assert.match(roster, /> +monitor.+verifier.+work-auditor/);
      const names = ["coordinator ♛", "cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"];
      for (const [width, columns] of [[164, 6], [104, 3], [64, 2]]) {
        const rows = view.render(width);
        assert.ok(rows.every((line) => visibleWidth(line) <= width));
        const rosterHeader = rows.findIndex((line) => line.includes("Roster ·"));
        assert.notEqual(rosterHeader, -1);
        for (const [i, name] of names.entries())
          assert.ok(rows[rosterHeader + 1 + 3 * Math.floor(i / columns)].includes(name), `${name}: ${width} columns`);
      }
    } else {
      const rows = [...roster.matchAll(/🐝 (\S+) +○ waiting/g)].map((match) => match[1]);
      assert.deepEqual(rows, ["coordinator", "cache-auditor", "data-auditor", "monitor", "verifier", "work-auditor"]);
      assert.match(roster, /> 🐝 monitor/);
    }
  }
  view.handleInput("g");
  for (const name of ["cache-auditor", "data-auditor", "verifier", "work-auditor"]) s.board.members.delete(name);
  assert.doesNotMatch(view.render(120).join("\n"), /Overview/);
});

test("Roster arrows follow the last rendered grid, while j/k stay linear", (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  for (const name of ["a", "b", "c", "d"]) s.board.update({ ...s.member("coordinator"), name });
  let picked = "";
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style(text: string, { underline }: ThemeStyle) {
      if (underline) picked = text.split(" ")[0];
      return text;
    },
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 28, () => {}, () => {});
  t.after(() => view.dispose());
  let width = 104;
  const assertSelection = (name: string) => {
    picked = "";
    view.render(width);
    assert.equal(picked, name);
  };
  const [up, down, right, left] = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D"];
  const move = (key: string, name: string) => { view.handleInput(key); assertSelection(name); };
  view.handleInput("\t");
  assertSelection("coordinator");
  move(left, "coordinator");
  move(up, "coordinator");
  move(right, "a");
  move(right, "b");
  move(right, "b");
  move(down, "d");
  move(down, "d");
  move(up, "a");
  move("j", "b");
  move("j", "c");
  move("k", "b");
  width = 64;
  assertSelection("b");
  move(down, "d");
  width = 28;
  assertSelection("d");
  move(up, "c");
  move(right, "c");
  setCapabilities({ ...caps, images: null });
  width = 104;
  assertSelection("c");
  move(left, "c");
  move(up, "b");
  move(down, "c");
});

test("board wheel keeps pane focus and walks the list in either direction", (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  for (const name of ["a", "b", "c", "d"]) s.board.update({ ...s.member("coordinator"), name });
  for (let i = 1; i <= 12; i++) s.board.post("coordinator", `Post ${i}`);
  const theme = {
    fg: (_: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  let width = 104;
  let height = 17;
  const view = new BoardView(s, theme, () => height, () => {}, () => {});
  t.after(() => view.dispose());
  const render = () => view.render(width);
  const paneRow = (pane: "Posts" | "Roster") => render().findIndex((line) => line.includes(`${pane} ·`));
  const wheel = (y: number, wheelDelta: number, type: TuiMouseEvent["type"] = "wheel") =>
    view.handleMouse({ type, button: "none", x: 10, y, screenX: 10, screenY: y,
      width, height, shift: false, alt: false, ctrl: false, wheelDelta });
  const rosterRow = paneRow("Roster");
  const postRow = paneRow("Posts");
  assert.equal(wheel(rosterRow, -1), undefined); // board itself not focused
  view.focused = true;
  assert.equal(wheel(rosterRow, 1, "click"), undefined);
  assert.equal(view.follow, true);
  assert.deepEqual(wheel(rosterRow, -5), { handled: true });
  assert.equal(view.pane, "Posts");
  assert.equal(view.follow, false);
  assert.match(render().join("\n"), /> #11\s/);
  wheel(rosterRow, 1);
  wheel(rosterRow, 1);
  assert.match(render().join("\n"), /> #12\s/);
  for (let i = 0; i < 12; i++) wheel(rosterRow, -1);
  assert.match(render().join("\n"), /> #1\s/);

  view.handleInput("\t");
  const pickedMember = (name: string) => assert.ok(render().some((line) => new RegExp(`> +${name} +`).test(line)));
  for (const name of ["a", "b", "c", "d", "d"]) {
    assert.deepEqual(wheel(postRow, 6), { handled: true });
    assert.equal(view.pane, "Roster");
    pickedMember(name);
  }
  wheel(postRow, -1);
  pickedMember("c");
  view.handleInput("\x1b[A"); // spatial up, not linear
  pickedMember("coordinator ♛");
  width = 28;
  height = 10;
  assert.equal(paneRow("Posts"), -1);
  wheel(0, 1);
  assert.ok(render().some((line) => line.startsWith("> 🐝 a ")));
  view.handleInput("o");
  assert.equal(wheel(0, 1), undefined);
  view.handleInput("\x1b");
  view.handleInput("\t");
  view.handleInput("\r");
  view.handleInput("\t");
  assert.equal(view.pane, "Message");
  assert.equal(wheel(0, -1), undefined);
});

test("restore only repairs legacy chat resumes, not worker wakes or new tasks", async (t) => {
  const { s } = fixture(t);
  const theme = { fg: (_: string, text: string) => text } as Theme;
  const restore = () => {
    const copy = new Swarm(s.pi, s.ctx);
    t.after(() => copy.stop());
    copy.restore();
    return copy;
  };
  await s.manage({ action: "add", name: "dev", brief: "verify" });
  await s.waitForWorkers();
  await s.manage({ action: "finish", summary: "Verified" });
  // Older versions recorded resume + coordinator even for an ordinary question.
  s.resume();
  const lead = s.member("coordinator");
  lead.state = "working";
  s.board.update(lead);
  const chat = restore();
  assert.equal(chat.board.completed, true);
  assert.match(tray(chat, theme, 100, -1, false)[0], /Done.*alt\+s board.*alt\+x dismiss/);
  // A private wake under the old version left no public post or second resume.
  s.wake(s.member("dev"), { text: "inspect", private: true });
  await s.waitForWorkers();
  assert.equal(restore().board.completed, false);
  await s.manage({ action: "finish", summary: "Verified again" });
  s.resume("New task");
  s.board.update(lead);
  const next = restore();
  assert.equal(next.board.completed, false);
  assert.doesNotMatch(tray(next, theme, 100, -1, false)[0], /Done|Verified/);
});

test("only working bees flap, and a completed swarm has a green Done row", async (t) => {
  const caps = getCapabilities();
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => setCapabilities(caps));
  const { s } = fixture(t);
  const coordinator = s.member("coordinator");
  let now = 720;
  t.mock.method(Date, "now", () => now);
  const theme = {
    fg: (color: string, text: string) => color === "success" && text === "● " ? `\x1b[32m${text}\x1b[39m` : text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const view = new BoardView(s, theme, () => 25, () => {}, () => {});
  t.after(() => view.dispose());
  const sprites = () => view.render(120).filter((line) => line.includes("\x1b_G"));
  coordinator.state = "working";
  const first = sprites();
  assert.equal(first.length, 2);
  now += 200;
  assert.notDeepEqual(sprites(), first);
  s.board.post("coordinator", "Not an explicit finish", "done");
  assert.doesNotMatch(tray(s, theme, 120, -1, false).join(""), /\x1b\[32m●|\bDone\b/);
  await assert.rejects(s.manage({ action: "finish", summary: "Solo" }), /Assign a worker first/);
  await s.manage({ action: "add", name: "dev", brief: "verify" });
  await s.waitForWorkers();
  await s.manage({ action: "finish", summary: "Verified" });
  const done = sprites();
  now += 200;
  assert.deepEqual(sprites(), done);
  assert.match(tray(s, theme, 120, -1, false).join(""), /\x1b\[32m● \x1b\[39mSwarm\(Investigate 中文 🐝\)  Done · 4 posts · alt\+s board · alt\+x dismiss/);
  assert.match(tray(s, theme, 36, -1, false).join(""), /Done.*alt\+s/);
  assert.deepEqual(tray(s, theme, 120, -1, true), []);
  const restored = new Swarm(s.pi, s.ctx);
  t.after(() => restored.stop());
  restored.restore();
  assert.equal(restored.board.completed, true);
  assert.equal(restored.active, true);
  restored.resume();
  assert.equal(restored.board.completed, false);
  restored.board.record({ type: "finish" });
  assert.equal(restored.active, false);
  assert.deepEqual(tray(restored, theme, 120, -1, false), []);
});

test("the narrator observes public changes only and cannot substitute for a worker", async (t) => {
  const { s, calls, nested } = fixture(t, ["Do not repost this reply."]);
  assert.equal(s.overviewDir, undefined);
  await assert.rejects(s.manage({ action: "add", name: "narrator", fork: "coordinator" }), /narrator/i);
  await s.manage({ action: "add", name: "narrator" });
  await s.waitForWorkers();
  assert.equal(s.board.tasks.length, 0);
  assert.ok(!s.board.members.has("monitor"));
  assert.equal(s.board.posts.length, 0);
  const agent = s.agents.get("narrator")!;
  assert.match(agent.state.systemPrompt, /# You are @narrator/);
  assert.deepEqual(agent.state.tools.map((t) => t.name).sort(), ["publish_overview", "read_board", "read_overview", "swarm_wait"]);
  assert.throws(() => s.post("narrator", "@all hi"));
  await assert.rejects(s.manage({ action: "add", name: "copy", brief: "test", fork: "narrator" }), /narrator/i);
  s.wake(s.member("narrator"), { private: true, text: "private note" });
  await s.waitForWorkers();
  assert.equal(calls.length, 1);
  s.post("coordinator", "@narrator hello");
  s.post("coordinator", "second update");
  s.post("coordinator", "third update");
  await s.waitForWorkers();
  assert.ok(calls.length > 1 && calls.length <= 3);
  assert.doesNotMatch(JSON.stringify(calls), /private note/);
  assert.equal(s.needsWorker, true);
  await assert.rejects(s.manage({ action: "finish", summary: "Not yet" }), /Assign a worker/);
  assert.deepEqual(nested, []);
});

test("public plans cover actual workers exactly once, excluding observers", async (t) => {
  const { s } = fixture(t);
  await s.manage({ action: "add", name: "dev", brief: "fix" });
  await s.waitForWorkers();
  const group = { id: "t-code", title: "Code", goal: "Test", tasks: ["dev"] };
  const plan = { goal: { title: "Test", line: "Inspect" }, tasks: { dev: "Inspect" }, threads: [group] };
  for (const bad of [
    { ...plan, tasks: { ...plan.tasks, monitor: "No" } },
    { ...plan, tasks: {} },
    { ...plan, threads: [{ ...group, id: "../x" }] },
    { ...plan, threads: [{ ...group, tasks: ["narrator"] }] },
    { ...plan, threads: [group, { ...group, id: "again" }] },
  ]) await assert.rejects(s.manage({ action: "plan", plan: bad }), /plan/i);
  assert.equal(s.board.plan, undefined);
  await s.manage({ action: "plan", plan });
  assert.deepEqual(s.overview().plan, plan);
});

test("finish requires an independent verifier report after the last writer report", async (t) => {
  const replies: (ToolCall | string | Error)[] = [call("post_to_board", { message: "@coordinator fixed", status: "done" })];
  // requireVerifier undefined is the shipped default: on.
  const { s } = fixture(t, replies, undefined, { swarm: { requireVerifier: undefined } });
  await s.manage({ action: "add", name: "dev", brief: "fix" });
  await s.waitForWorkers();
  await assert.rejects(s.manage({ action: "finish", summary: "Done" }), /@verifier/);
  replies.push(call("post_to_board", { message: "@coordinator npm test passed", status: "done" }));
  await s.manage({ action: "add", name: "verifier", brief: "run the tests, do not edit" });
  await s.waitForWorkers();
  s.post("dev", "@coordinator changed one more line", "done");
  await assert.rejects(s.manage({ action: "finish", summary: "Done" }), /re-check/);
  replies.push(call("post_to_board", { message: "@coordinator re-ran npm test, passed", status: "done" }));
  s.wake(s.member("verifier"), { text: "re-check" });
  await s.waitForWorkers();
  assert.match(await s.manage({ action: "finish", summary: "Done" }), /Task complete/);
});

test("read-only swarms and swarm.requireVerifier=false finish without a verifier", async (t) => {
  const report = () => [call("post_to_board", { message: "@coordinator found it", status: "done" })];
  const readOnly = fixture(t, report(), undefined, { swarm: { requireVerifier: true } });
  await readOnly.s.manage({ action: "add", name: "scout", brief: "inspect", readOnly: true });
  await readOnly.s.waitForWorkers();
  assert.match(await readOnly.s.manage({ action: "finish", summary: "Found" }), /Task complete/);
  const optOut = fixture(t, report(), undefined, { swarm: { requireVerifier: false } });
  await optOut.s.manage({ action: "add", name: "dev", brief: "fix" });
  await optOut.s.waitForWorkers();
  assert.match(await optOut.s.manage({ action: "finish", summary: "Fixed" }), /Task complete/);
});

test("adding writers without enough verifiers suggests one per two to four writers", async (t) => {
  const { s } = fixture(t, [], undefined, { swarm: { requireVerifier: true } });
  assert.doesNotMatch(await s.manage({ action: "add", name: "dev", brief: "fix" }), /Add @verifier/);
  assert.match(await s.manage({ action: "add", name: "fix", count: 4, brief: "fix" }), /Add @verifier/);
  await s.manage({ action: "add", name: "verifier", brief: "check" });
  await s.manage({ action: "add", name: "verifier-2", brief: "check" });
  assert.doesNotMatch(await s.manage({ action: "add", name: "docs", brief: "write" }), /Add @verifier/);
  await s.waitForWorkers();
});

test("spend limit halts workers until the next explicit task", async (t) => {
  const { s, calls } = fixture(t, [], undefined, { swarm: { maxCost: 0.05 }, cost: 0.03 });
  await s.manage({ action: "add", name: "scout", brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  assert.equal(s.reports.length, 0);
  s.wake(s.member("scout"), { text: "again" });
  await s.waitForWorkers();
  assert.match(s.reports.join("\n"), /spend limit/);
  assert.match(s.status(), /Halted/);
  const used = calls.length;
  s.wake(s.member("scout"), { text: "more" });
  await s.waitForWorkers();
  assert.equal(calls.length, used);
  assert.equal(s.reports.filter((r) => /spend limit/.test(r)).length, 1);
  s.resume("Look again");
  s.wake(s.member("scout"), { text: "new task" });
  await s.waitForWorkers();
  assert.equal(calls.length, used + 1);
});

test("time limit halts the swarm from the watch timer", async (t) => {
  const { s, calls } = fixture(t, [], undefined, { swarm: { maxMinutes: 1 } });
  await s.manage({ action: "add", name: "scout", brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  s.checkLimits(Date.now() + 30_000);
  assert.equal(s.reports.length, 0);
  s.checkLimits(Date.now() + 61_000);
  assert.match(s.reports.join("\n"), /time limit/);
  const used = calls.length;
  s.wake(s.member("scout"), { text: "more" });
  await s.waitForWorkers();
  assert.equal(calls.length, used);
});

test("worker conversations go to a private sidecar file, not the session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "swarm-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { s, saved } = fixture(t, [], undefined, { sessionFile: join(dir, "session.jsonl") });
  await s.manage({ action: "add", name: "scout", brief: "inspect", readOnly: true });
  await s.waitForWorkers();
  assert.ok(s.board.history.get("scout")?.length);
  assert.equal(saved.some((event) => event.type === "history"), false);
  const file = s.historyFile!;
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(await readFile(file, "utf8"), /"name":"scout"/);
  const restored = new Swarm(s.pi, s.ctx);
  t.after(() => restored.stop());
  restored.restore();
  // Session entries round-trip through JSON too, which drops undefined fields.
  assert.equal(JSON.stringify([...restored.board.history]), JSON.stringify([...s.board.history]));
});
