import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFeedEvents } from "../../feed.ts";

const fixture = fileURLToPath(new URL("../fixtures/registry-contender.ts", import.meta.url));

function nextMessage(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      child.off("message", message).off("exit", exit).off("error", error);
    }
    function message(value: unknown) {
      cleanup();
      resolve(value);
    }
    function exit(code: number | null, signal: NodeJS.Signals | null) {
      error(new Error(`Registry contender exited before replying (${code ?? signal})`));
    }
    function error(err: Error) {
      cleanup();
      reject(err);
    }
    child.once("message", message).once("exit", exit).once("error", error);
  });
}

describe("same-name registration across processes", () => {
  let cwd: string;
  const spawned: { child: ChildProcess; closed: Promise<void> }[] = [];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-messenger-join-race-"));
  });

  afterEach(async () => {
    for (const { child } of spawned) child.kill("SIGKILL");
    await Promise.all(spawned.splice(0).map(({ closed }) => closed));
    rmSync(cwd, { recursive: true, force: true });
  });

  async function start(id: string, mode = "join") {
    const child = fork(fixture, [cwd, id, mode], { cwd, execArgv: [] });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    spawned.push({ child, closed });
    expect(await nextMessage(child)).toEqual({ ready: true });
    return {
      pid: child.pid,
      async claim() {
        const reply = nextMessage(child);
        writeFileSync(join(cwd, `${id}.go`), "");
        return reply;
      },
      async kill() {
        child.kill("SIGKILL");
        await closed;
      },
    };
  }

  function readRegistration(name = "Reviewer") {
    return JSON.parse(readFileSync(join(cwd, "mesh", "registry", `${name}.json`), "utf8"));
  }

  it.each(["vacant", "dead owner"])("gives a %s name to exactly one join", async (initial) => {
    let previousJoinCount = 0;
    if (initial === "dead owner") {
      const prior = await start("prior");
      expect(await prior.claim()).toMatchObject({ registered: true, agentName: "Reviewer" });
      await prior.kill();
      expect(readRegistration()).toMatchObject({ pid: prior.pid });
      previousJoinCount = 1;
    }

    const [first, second] = await Promise.all([start("first"), start("second")]);
    const winner = await first.claim();
    const loser = await second.claim();
    expect(winner).toMatchObject({ details: { name: "Reviewer" }, registered: true, agentName: "Reviewer" });
    expect(loser).toMatchObject({ details: { error: "name_taken" }, registered: false, agentName: "" });
    expect(readRegistration()).toMatchObject({ pid: first.pid, sessionId: "first" });
    expect(readFeedEvents(cwd, 10)).toEqual(Array.from({ length: previousJoinCount + 1 }, () => (
      expect.objectContaining({ agent: "Reviewer", type: "join" })
    )));
  }, 15_000);

  it("publishes a single registration and join when both processes try at once", async () => {
    const contenders = await Promise.all([start("first"), start("second")]);
    const replies = await Promise.all(contenders.map(({ claim }) => claim()));
    const winners = replies.flatMap((reply, i) => (reply as { registered: boolean }).registered ? [i] : []);
    expect(winners).toHaveLength(1);
    const [winner] = winners;
    expect(replies[winner]).toMatchObject({ details: { name: "Reviewer" } });
    expect(replies[1 - winner]).toMatchObject({ details: { error: "name_taken" } });
    expect(readRegistration()).toMatchObject({ pid: contenders[winner].pid });
    expect(readFeedEvents(cwd, 10)).toMatchObject([{ agent: "Reviewer", type: "join" }]);
  }, 15_000);

  it("does not let a concurrent rename replace a successful join", async () => {
    const [first, second] = await Promise.all([start("first"), start("second", "rename")]);
    expect(await first.claim()).toMatchObject({ registered: true, agentName: "Reviewer" });
    expect(await second.claim()).toMatchObject({ details: { error: "name_taken" }, registered: true, agentName: "Original" });
    expect(readRegistration()).toMatchObject({ pid: first.pid });
    expect(readRegistration("Original")).toMatchObject({ pid: second.pid });
  }, 15_000);

  it("releases a claim if the process dies between staging and publishing", async () => {
    const interrupted = await start("interrupted", "interrupt");
    expect(await interrupted.claim()).toEqual({ staged: true });
    expect(existsSync(join(cwd, "mesh", "registry", "Reviewer.json"))).toBe(false);
    expect(readFeedEvents(cwd, 10)).toEqual([]);
    await interrupted.kill();

    const next = await start("next");
    expect(await next.claim()).toMatchObject({ registered: true, agentName: "Reviewer" });
    expect(readRegistration()).toMatchObject({ pid: next.pid, sessionId: "next" });
    expect(readFeedEvents(cwd, 10)).toMatchObject([{ agent: "Reviewer", type: "join" }]);
  }, 15_000);
});
