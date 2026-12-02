import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-tui", () => ({
  matchesKey: () => false,
  truncateToWidth: (value: string) => value,
  visibleWidth: (value: string) => value.length,
}));

vi.mock("typebox", () => ({
  Type: {
    Unsafe: (schema: unknown) => schema,
    Optional: (schema: unknown) => schema,
    String: (schema: unknown) => schema,
    Number: (schema: unknown) => schema,
    Boolean: (schema: unknown) => schema,
    Any: (schema: unknown) => schema,
    Array: (schema: unknown) => schema,
    Object: (schema: unknown) => schema,
  },
}));

function createMockPi() {
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  const tools: any[] = [];

  return {
    handlers,
    tools,
    on: vi.fn((event: string, handler: (event: unknown, ctx: any) => unknown) => {
      const existing = handlers.get(event) ?? [];
      existing.push(handler);
      handlers.set(event, existing);
    }),
    registerTool: vi.fn((tool: any) => {
      tools.push(tool);
    }),
    registerCommand: vi.fn(),
    registerMessageRenderer: vi.fn(),
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
}

function createEventContext(cwd: string, hasUI: () => boolean) {
  return {
    cwd,
    get hasUI() {
      return hasUI();
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      custom: vi.fn(),
      theme: { fg: (_color: string, text: string) => text },
    },
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => "test-session",
    },
    model: { id: "test-model" },
  } as any;
}

async function loadExtension() {
  const pi = createMockPi();
  const { default: piMessengerExtension } = await import("../index.ts");
  piMessengerExtension(pi as any);
  return pi;
}

function workerInfo(tokens = 0) {
  return {
    taskId: "task-1",
    agent: "crew-worker",
    name: "TestWorker",
    startedAt: Date.now(),
    progress: { agent: "crew-worker", status: "running" as const, recentTools: [], toolCallCount: 0, tokens, durationMs: 0 },
  };
}

describe("status heartbeat", () => {
  const tempHomes: string[] = [];
  const tempCwds: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-home-"));
    tempHomes.push(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_MESSENGER_DIR", path.join(home, ".pi", "agent", "messenger"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const cwd of tempCwds) {
      fs.rmSync(cwd, { force: true, recursive: true });
    }
    for (const home of tempHomes) {
      fs.rmSync(home, { force: true, recursive: true });
    }
    tempCwds.length = 0;
    tempHomes.length = 0;
  });

  it("stops the heartbeat when a captured context becomes stale and restarts when a fresh tool context arrives", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-cwd-"));
    tempCwds.push(cwd);
    const pi = await loadExtension();
    const sessionStart = pi.handlers.get("session_start")?.[0];
    expect(sessionStart).toBeTruthy();

    let stale = false;
    let staleCtxReads = 0;
    const staleCtx = createEventContext(cwd, () => {
      staleCtxReads += 1;
      if (stale) {
        throw new Error("This extension ctx is stale after session replacement or reload.");
      }
      return false;
    });

    await sessionStart?.({}, staleCtx);
    staleCtxReads = 0;
    stale = true;

    vi.advanceTimersByTime(15_000);
    expect(staleCtxReads).toBe(1);

    vi.advanceTimersByTime(30_000);
    expect(staleCtxReads).toBe(1);

    const tool = pi.tools.find(tool => tool.name === "pi_messenger");
    expect(tool).toBeTruthy();

    let freshCtxReads = 0;
    const freshCtx = createEventContext(cwd, () => {
      freshCtxReads += 1;
      return false;
    });

    await tool.execute("tool-call", { action: "status" }, new AbortController().signal, undefined, freshCtx);
    vi.advanceTimersByTime(15_000);

    expect(freshCtxReads).toBeGreaterThan(0);
  });

  it("does not swallow non-stale status update errors", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-cwd-"));
    tempCwds.push(cwd);
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-messenger.json"), JSON.stringify({ autoRegister: true }));

    const pi = await loadExtension();
    const sessionStart = pi.handlers.get("session_start")?.[0];
    expect(sessionStart).toBeTruthy();

    const ctx = createEventContext(cwd, () => true);
    ctx.ui.setStatus.mockImplementation(() => {
      throw new Error("status render failed");
    });

    await expect(sessionStart?.({}, ctx)).rejects.toThrow("status render failed");
  });

  it("unregisters on session_shutdown even when the shutdown context is stale", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-cwd-"));
    tempCwds.push(cwd);
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-messenger.json"), JSON.stringify({ autoRegister: true }));

    const pi = await loadExtension();
    await pi.handlers.get("session_start")?.[0]?.({}, createEventContext(cwd, () => false));

    const registryDir = path.join(process.env.PI_MESSENGER_DIR!, "registry");
    expect(fs.readdirSync(registryDir)).toHaveLength(1);

    const staleError = () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    const staleCtx = { get cwd() { return staleError(); }, get hasUI() { return staleError(); }, get ui() { return staleError(); } };

    await expect(pi.handlers.get("session_shutdown")?.[0]?.({}, staleCtx)).resolves.toBeUndefined();
    expect(fs.readdirSync(registryDir)).toHaveLength(0);
  });

  async function startRegisteredSession(autoOverlay = false) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-cwd-"));
    tempCwds.push(cwd);
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-messenger.json"), JSON.stringify({ autoRegister: true, autoOverlay, stuckNotify: true }));
    const registry = path.join(process.env.PI_MESSENGER_DIR!, "registry");
    fs.mkdirSync(registry, { recursive: true });
    fs.writeFileSync(path.join(registry, "Peer.json"), JSON.stringify({
      name: "Peer", cwd, pid: process.pid, startedAt: new Date().toISOString(),
    }));

    const pi = await loadExtension();
    const ctx = createEventContext(cwd, () => true);
    ctx.ui.custom.mockResolvedValue(undefined);
    await pi.handlers.get("session_start")?.[0]({}, ctx);
    return { cwd, ctx, shutdown: () => pi.handlers.get("session_shutdown")?.[0]({}, ctx) };
  }

  it.each([false, true])("skips repeated status renders and task reads for the same worker (autonomous: %s)", async (autonomous) => {
    const { cwd, ctx, shutdown } = await startRegisteredSession();
    const crewStore = await import("../crew/store.ts");
    const { startAutonomous } = await import("../crew/state.ts");
    const { updateLiveWorker, removeLiveWorker } = await import("../crew/live-progress.ts");
    if (autonomous) {
      crewStore.createPlan(cwd, "PRD.md");
      startAutonomous(cwd, 2); // Leaves the auto-overlay pending flag set, but the overlay is disabled.
    }
    const taskReads = vi.spyOn(crewStore, "getTasks");
    ctx.ui.setStatus.mockClear();
    try {
      updateLiveWorker(cwd, "task-1", workerInfo());
      if (autonomous) {
        expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("messenger", expect.stringContaining("🔨1"));
      }
      const rendersWithOneWorker = ctx.ui.setStatus.mock.calls.length;
      const readsWithOneWorker = taskReads.mock.calls.length;
      expect(readsWithOneWorker).toBeGreaterThan(0);
      for (let i = 0; i < 1_000; i++) updateLiveWorker(cwd, "task-1", workerInfo(i));
      expect({ renders: ctx.ui.setStatus.mock.calls.length, taskReads: taskReads.mock.calls.length })
        .toEqual({ renders: rendersWithOneWorker, taskReads: readsWithOneWorker });

      removeLiveWorker(cwd, "task-1");
      expect(ctx.ui.setStatus).toHaveBeenCalledTimes(2);
      expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("messenger", expect.not.stringContaining("🔨"));
    } finally {
      await shutdown();
    }
  });

  it("opens a pending autonomous overlay on a live update even when the worker count is unchanged", async () => {
    const { cwd, ctx, shutdown } = await startRegisteredSession(true);
    const { updateLiveWorker, removeLiveWorker } = await import("../crew/live-progress.ts");
    const { startAutonomous } = await import("../crew/state.ts");
    const crewStore = await import("../crew/store.ts");

    try {
      crewStore.createPlan(cwd, "PRD.md");
      updateLiveWorker(cwd, "task-1", workerInfo());
      startAutonomous(cwd, 2);
      updateLiveWorker(cwd, "task-1", workerInfo(1));
      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      await Promise.resolve(); // Let the mocked overlay close before issuing another update.
      updateLiveWorker(cwd, "task-1", workerInfo(2));
      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      removeLiveWorker(cwd, "task-1");
    } finally {
      await shutdown();
    }
  });

  it("retries a rejected planning overlay on the next same-count live update without repeated status work after close", async () => {
    const { cwd, ctx, shutdown } = await startRegisteredSession();
    const { updateLiveWorker, removeLiveWorker } = await import("../crew/live-progress.ts");
    const { getPlanningOverlayPending, startPlanningRun } = await import("../crew/state.ts");

    try {
      ctx.ui.custom.mockRejectedValueOnce(new Error("overlay unavailable"));
      startPlanningRun(cwd, 2);
      updateLiveWorker(cwd, "task-1", workerInfo());
      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0); // Let the rejection re-queue the overlay without a heartbeat.
      expect(getPlanningOverlayPending(cwd)).not.toBeNull();

      updateLiveWorker(cwd, "task-1", workerInfo(1));
      expect(ctx.ui.custom).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0); // Let the successful overlay close while planning is still active.

      ctx.ui.setStatus.mockClear();
      const realpaths = vi.spyOn(fs.realpathSync, "native");
      for (let i = 0; i < 1_000; i++) updateLiveWorker(cwd, "task-1", workerInfo(i + 2));
      expect(ctx.ui.custom).toHaveBeenCalledTimes(2);
      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
      expect(realpaths.mock.calls.length).toBe(0);
    } finally {
      removeLiveWorker(cwd, "task-1");
      await shutdown();
    }
  });

  it.each(["planning", "autonomous"] as const)("ignores a pending %s overlay owned by another project", async kind => {
    const { cwd, ctx, shutdown } = await startRegisteredSession(true);
    const { updateLiveWorker } = await import("../crew/live-progress.ts");
    const { startPlanningRun, startAutonomous } = await import("../crew/state.ts");
    const crewStore = await import("../crew/store.ts");
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-other-"));
    tempCwds.push(other);

    try {
      updateLiveWorker(cwd, "task-1", workerInfo());
      if (kind === "planning") startPlanningRun(other, 2);
      else startAutonomous(other, 2);
      const reads = vi.spyOn(crewStore, "getTasks");
      const paths = vi.spyOn(fs.realpathSync, "native");
      ctx.ui.setStatus.mockClear();
      for (let i = 0; i < 1_000; i++) updateLiveWorker(cwd, "task-1", workerInfo(i));
      expect(paths).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
      vi.advanceTimersByTime(15_000); // Even a normal refresh must leave the other project's pending alone.
      expect(ctx.ui.custom).not.toHaveBeenCalled();
    } finally {
      await shutdown();
    }
  });

  it("keeps a rejected planning overlay pending through foreign updates until its own worker changes", async () => {
    const { cwd, ctx, shutdown } = await startRegisteredSession();
    const { updateLiveWorker, removeLiveWorker } = await import("../crew/live-progress.ts");
    const { getPlanningOverlayPending, startPlanningRun } = await import("../crew/state.ts");
    const crewStore = await import("../crew/store.ts");
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-other-"));
    const alias = path.join(other, "alias");
    fs.symlinkSync(cwd, alias, "dir");
    tempCwds.push(other);

    try {
      ctx.ui.custom.mockRejectedValueOnce(new Error("unavailable"));
      startPlanningRun(alias, 2);
      updateLiveWorker(cwd, "task-1", workerInfo());
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      expect(getPlanningOverlayPending(alias)).not.toBeNull();

      const reads = vi.spyOn(crewStore, "getTasks");
      const paths = vi.spyOn(fs.realpathSync, "native");
      ctx.ui.setStatus.mockClear();
      for (let i = 0; i < 1_000; i++) updateLiveWorker(other, "task-1", workerInfo(i));
      removeLiveWorker(other, "task-1");
      expect(paths).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
      expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
      // A continuation may publish through another spelling of the same project path.
      updateLiveWorker(alias, "task-1", { ...workerInfo(1), canonicalCwd: fs.realpathSync.native(alias) });
      expect(ctx.ui.custom).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      await shutdown();
    }
  });

  it("stops reading a stale cwd from live updates and unsubscribes on shutdown", async () => {
    const live = await import("../crew/live-progress.ts");
    const onChange = live.onLiveWorkersChanged;
    const unsubscribe = vi.fn();
    vi.spyOn(live, "onLiveWorkersChanged").mockImplementation(listener => {
      const off = onChange(listener);
      unsubscribe.mockImplementation(off);
      return unsubscribe;
    });
    const { cwd, ctx, shutdown } = await startRegisteredSession();
    const cwdRead = vi.fn(() => { throw new Error("This extension ctx is stale after session replacement or reload."); });
    Object.defineProperty(ctx, "cwd", { get: cwdRead });
    ctx.ui.setStatus.mockClear();

    expect(() => live.updateLiveWorker(cwd, "task-1", workerInfo())).not.toThrow();
    expect(cwdRead).toHaveBeenCalledTimes(1);
    live.updateLiveWorker(cwd, "task-1", workerInfo(1));
    vi.advanceTimersByTime(30_000);
    expect(cwdRead).toHaveBeenCalledTimes(1);

    await shutdown();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    live.removeLiveWorker(cwd, "task-1");
    expect(cwdRead).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it("renders a plain status line when the host UI has no theme", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-cwd-"));
    tempCwds.push(cwd);
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".pi", "pi-messenger.json"), JSON.stringify({ autoRegister: true }));

    const pi = await loadExtension();
    const ctx = createEventContext(cwd, () => true);
    ctx.ui.theme = undefined;

    await pi.handlers.get("session_start")?.[0]({}, ctx);
    await pi.handlers.get("turn_end")?.[0]({ message: { role: "user" } }, ctx);

    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("messenger", expect.stringMatching(/^msg: \S+ \(0 peers\)/));
  });
});
