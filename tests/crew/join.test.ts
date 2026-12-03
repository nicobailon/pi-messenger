import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeCrewAction } from "../../crew/index.ts";
import { readFeedEvents } from "../../feed.ts";
import type { Dirs, MessengerState } from "../../lib.ts";
import { stopWatcher } from "../../store.ts";
import { createMockContext } from "../helpers/mock-context.ts";

const customTheme = {
  nameTheme: { theme: "custom" as const, customWords: { adjectives: ["Quiet"], nouns: ["Owl"] } },
};

function createState(agentName: string): MessengerState {
  const now = new Date().toISOString();
  return {
    agentName,
    registered: false,
    watcher: null,
    watcherRetries: 0,
    watcherRetryTimer: null,
    watcherDebounceTimer: null,
    reservations: [],
    chatHistory: new Map(),
    unreadCounts: new Map(),
    broadcastHistory: [],
    seenSenders: new Map(),
    model: "",
    cwd: "",
    scopeToFolder: false,
    isHuman: false,
    session: { toolCalls: 0, tokens: 0, filesModified: [] },
    activity: { lastActivityAt: now },
    customStatus: false,
    registryFlushTimer: null,
    sessionStartedAt: now,
  };
}

describe("pi_messenger join action", () => {
  let cwd: string;
  let dirs: Dirs;
  let state: MessengerState;

  beforeEach(() => {
    vi.stubEnv("PI_AGENT_NAME", undefined);
    cwd = fs.mkdtempSync(join(tmpdir(), "pi-messenger-join-"));
    const base = join(cwd, "mesh");
    dirs = { base, registry: join(base, "registry"), inbox: join(base, "inbox") };
    fs.mkdirSync(dirs.registry, { recursive: true });
    state = createState("");
  });

  afterEach(() => {
    stopWatcher(state);
    vi.unstubAllEnvs();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  function joinMesh(params: { name?: string; spec?: string } = {}) {
    return executeCrewAction("join", params, state, dirs, createMockContext(cwd), vi.fn(), vi.fn(), vi.fn(), customTheme);
  }

  function registrationPath(name: string): string {
    return join(dirs.registry, `${name}.json`);
  }

  it("registers and announces the exact name on the first join", async () => {
    const spec = join(cwd, "SPEC.md");
    fs.writeFileSync(spec, "# Spec\n");

    const response = await joinMesh({ name: "Reviewer_1-blue", spec: "SPEC.md" });

    expect(response.details).toMatchObject({ mode: "join", name: "Reviewer_1-blue" });
    expect(state).toMatchObject({ registered: true, agentName: "Reviewer_1-blue", spec });
    expect(fs.readdirSync(dirs.registry)).toEqual(["Reviewer_1-blue.json"]);
    expect(JSON.parse(fs.readFileSync(registrationPath("Reviewer_1-blue"), "utf8"))).toMatchObject({
      name: "Reviewer_1-blue", pid: process.pid, spec,
    });
    expect(readFeedEvents(cwd, 10)).toMatchObject([{ agent: "Reviewer_1-blue", type: "join" }]);
  });

  it.each(["two words", "review!", ""])("rejects invalid names (%j) without registering", async (name) => {
    state.agentName = "Original";
    const response = await joinMesh({ name });

    expect(response.details).toMatchObject({ mode: "join", error: "invalid_name" });
    expect(response.content[0].text).toContain("Invalid name");
    expect(state).toMatchObject({ registered: false, agentName: "Original", watcher: null });
    expect(fs.readdirSync(dirs.registry)).toEqual([]);
    expect(readFeedEvents(cwd, 10)).toEqual([]);
  });

  it("rejects a name held by a live peer without modifying the peer registration", async () => {
    const peer = JSON.stringify({ name: "Reviewer", pid: process.ppid, sessionId: "peer", cwd });
    fs.writeFileSync(registrationPath("Reviewer"), peer);

    const response = await joinMesh({ name: "Reviewer" });

    expect(response.details).toMatchObject({ mode: "join", error: "name_taken" });
    expect(response.content[0].text).toContain("already in use");
    expect(state).toMatchObject({ registered: false, agentName: "", watcher: null });
    expect(fs.readdirSync(dirs.registry)).toEqual(["Reviewer.json"]);
    expect(fs.readFileSync(registrationPath("Reviewer"), "utf8")).toBe(peer);
    expect(readFeedEvents(cwd, 10)).toEqual([]);
  });

  it.each([
    ["stale", JSON.stringify({ name: "Reviewer", pid: 2_147_483_647 })],
    ["malformed", "{"],
  ])("replaces a %s registration using the exact name", async (_kind, prior) => {
    fs.writeFileSync(registrationPath("Reviewer"), prior);

    const response = await joinMesh({ name: "Reviewer" });

    expect(response.details).toMatchObject({ mode: "join", name: "Reviewer" });
    expect(fs.readdirSync(dirs.registry)).toEqual(["Reviewer.json"]);
    expect(JSON.parse(fs.readFileSync(registrationPath("Reviewer"), "utf8"))).toMatchObject({
      name: "Reviewer", pid: process.pid,
    });
  });

  it("keeps the current identity when already joined", async () => {
    const first = await joinMesh({ name: "Reviewer" });
    const again = await joinMesh({ name: "Other" });

    expect(again.details).toMatchObject({ mode: "join", alreadyJoined: true, name: first.details.name });
    expect(state.agentName).toBe(first.details.name);
    expect(fs.readdirSync(dirs.registry)).toEqual([`${first.details.name}.json`]);
    expect(readFeedEvents(cwd, 10)).toHaveLength(1);
  });

  it("uses the explicit name instead of PI_AGENT_NAME when both are set", async () => {
    vi.stubEnv("PI_AGENT_NAME", "EnvReviewer");
    state.agentName = process.env.PI_AGENT_NAME!;

    const response = await joinMesh({ name: "Reviewer" });

    expect(response.details).toMatchObject({ mode: "join", name: "Reviewer" });
    expect(fs.readdirSync(dirs.registry)).toEqual(["Reviewer.json"]);
  });

  it("honors PI_AGENT_NAME when name is omitted", async () => {
    vi.stubEnv("PI_AGENT_NAME", "EnvReviewer");
    state.agentName = process.env.PI_AGENT_NAME!;

    const response = await joinMesh();

    expect(response.details).toMatchObject({ mode: "join", name: "EnvReviewer" });
    expect(fs.readdirSync(dirs.registry)).toEqual(["EnvReviewer.json"]);
  });

  it("uses configured memorable-name generation when name and PI_AGENT_NAME are omitted", async () => {
    const response = await joinMesh();

    expect(response.details).toMatchObject({ mode: "join", name: "QuietOwl" });
    expect(fs.readdirSync(dirs.registry)).toEqual(["QuietOwl.json"]);
  });
});
