import * as fs from "node:fs";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTempCrewDirs, type TempCrewDirs } from "../helpers/temp-dirs.ts";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    appendFileSync: vi.fn(fs.appendFileSync),
    openSync: vi.fn(fs.openSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});

type MockProcess = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  exitCode: number | null;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
};

function createProcess(): MockProcess {
  const proc = new EventEmitter() as MockProcess;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.killed = false;
  proc.kill = vi.fn(() => {
    proc.killed = true;
    proc.exitCode = 143;
    queueMicrotask(() => {
      proc.emit("exit", proc.exitCode);
      proc.emit("close", proc.exitCode);
    });
    return true;
  });
  return proc;
}

function writeWorkerAgent(cwd: string): void {
  const filePath = path.join(cwd, ".pi", "messenger", "crew", "agents", "crew-worker.md");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `---
name: crew-worker
description: Test worker
crewRole: worker
---
You are a test worker.
`);
}

describe("crew agent event handling", () => {
  let dirs: TempCrewDirs;

  beforeEach(() => {
    dirs = createTempCrewDirs();
    writeWorkerAgent(dirs.cwd);
    spawnMock.mockReset();
  });

  it("publishes only meaningful progress per stdout chunk and persists every compacted event", async () => {
    const proc = createProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnAgents } = await import("../../crew/agents.ts");
    const { getLiveWorkers, onLiveWorkersChanged } = await import("../../crew/live-progress.ts");
    const published = vi.fn(() => getLiveWorkers(dirs.cwd).get("task-1")?.progress);
    const unsubscribe = onLiveWorkersChanged(published);

    const resultPromise = spawnAgents([{
      agent: "crew-worker",
      task: "Implement task",
      taskId: "task-1",
    }], dirs.cwd);
    const initial = getLiveWorkers(dirs.cwd).get("task-1");

    const partial = { role: "assistant", content: [{ type: "text", text: "SNAPSHOT_CONTENT".repeat(100) }] };
    const compactUpdates = Array.from({ length: 1_000 }, (_, i) => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: `流${i}` },
    }));
    const updates = compactUpdates.map(event => ({
      ...event,
      assistantMessageEvent: { ...event.assistantMessageEvent, partial },
      message: partial,
    }));
    const encode = (events: unknown[]) => events.map(event => JSON.stringify(event) + "\n").join("");
    const bytes = Buffer.from(encode(updates));
    // A pipe can split a multibyte character and its JSONL record across chunks.
    const split = bytes.indexOf(Buffer.from("流")) + 1;
    proc.stdout.emit("data", bytes.subarray(0, split));
    proc.stdout.emit("data", bytes.subarray(split));
    const afterDeltas = published.mock.calls.length;

    const start = { type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } };
    const end = { type: "tool_execution_end" };
    const reply = {
      type: "message_end",
      message: { role: "assistant", usage: { input: 8, output: 3 }, content: [{ type: "text", text: "FINAL" }] },
    };
    proc.stdout.emit("data", encode([start]));
    const duringTool = getLiveWorkers(dirs.cwd).get("task-1")?.progress;
    proc.stdout.emit("data", encode([end, reply]));
    const afterReply = getLiveWorkers(dirs.cwd).get("task-1")?.progress;
    proc.exitCode = 0;
    proc.emit("close", 0);

    const [result] = await resultPromise;
    unsubscribe();

    const jsonlPath = result.artifactPaths!.jsonl;
    const jsonlOpens = vi.mocked(fs.openSync).mock.calls.flatMap(([file], i) =>
      file === jsonlPath ? [vi.mocked(fs.openSync).mock.results[i].value as number] : []);
    const writes = vi.mocked(fs.writeFileSync).mock.calls.filter(([file]) => jsonlOpens.includes(file as number));
    const appends = vi.mocked(fs.appendFileSync).mock.calls.filter(([file]) => file === jsonlPath);
    expect({ afterDeltas, notifications: published.mock.calls.length, writes: appends.length + writes.length })
      .toEqual({ afterDeltas: 1, notifications: 4, writes: 3 });
    expect(initial).toBeDefined();
    expect(duringTool).toMatchObject({ currentTool: "bash", toolCallCount: 0 });
    expect(afterReply).toMatchObject({ toolCallCount: 1, tokens: 11, recentTools: [{ tool: "bash" }] });
    expect(getLiveWorkers(dirs.cwd).size).toBe(0);
    expect(result.output).toBe("FINAL");
    expect(result.progress.tokens).toBe(11);

    const jsonl = fs.readFileSync(jsonlPath, "utf-8");
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(jsonl.trimEnd().split("\n").map(line => JSON.parse(line))).toEqual([...compactUpdates, start, end, reply]);
    expect(jsonlOpens.length).toBeLessThanOrEqual(1);
    for (const fd of jsonlOpens) expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
  });

  it("notifies the physical project on progress and removal of a worker launched via a symlink", async () => {
    const alias = path.join(dirs.cwd, "project-alias");
    fs.symlinkSync(dirs.cwd, alias, "dir");
    const proc = createProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnAgents } = await import("../../crew/agents.ts");
    const { onLiveWorkersChanged } = await import("../../crew/live-progress.ts");
    const notified = vi.fn();
    const off = onLiveWorkersChanged(notified);
    try {
      const run = spawnAgents([{ agent: "crew-worker", task: "Implement task", taskId: "task-1" }], alias);
      proc.stdout.emit("data", '{"type":"tool_execution_start","toolName":"bash"}\n');
      proc.exitCode = 0;
      proc.emit("close", 0);
      await run;
      const project = fs.realpathSync.native(dirs.cwd);
      expect(notified.mock.calls).toEqual([[project], [project], [project]]);
    } finally {
      off();
    }
  });

  it("reports only visible progress changes while keeping elapsed time", async () => {
    const { createProgress, updateProgress } = await import("../../crew/utils/progress.ts");
    const progress = createProgress("crew-worker");
    const startTime = Date.now() - 1_000;
    const message = (usage?: { input?: number; output?: number }, errorMessage?: string) =>
      ({ type: "message_end", message: { role: "assistant", usage, errorMessage } });

    expect(updateProgress(progress, { type: "message_update" }, startTime)).toBe(false);
    expect(progress.durationMs).toBeGreaterThanOrEqual(1_000);
    expect(updateProgress(progress, message({ input: 0 }), startTime)).toBe(false);
    expect(updateProgress(progress, message({ output: 3 }), startTime)).toBe(true);
    expect(updateProgress(progress, message(undefined, "failed"), startTime)).toBe(true);
    expect(updateProgress(progress, message(undefined, "failed"), startTime)).toBe(false);
  });

  it("fails fast on terminal provider quota errors", async () => {
    const proc = createProcess();
    spawnMock.mockReturnValue(proc);
    const { spawnAgents } = await import("../../crew/agents.ts");

    const resultPromise = spawnAgents([{
      agent: "crew-worker",
      task: "Implement task",
      taskId: "task-1",
    }], dirs.cwd);

    proc.stdout.emit("data", `${JSON.stringify({
      type: "provider_error",
      error: {
        status: 400,
        type: "invalid_request_error",
        message: "Third-party apps now draw from your extra usage. Add more at claude.ai/settings/usage and keep going.",
      },
    })}\n`);

    const [result] = await resultPromise;

    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("Provider error 400");
    const event = JSON.parse(fs.readFileSync(result.artifactPaths!.jsonl, "utf-8"));
    expect(event).toMatchObject({ type: "provider_error", error: { status: 400 } });
  });
});
