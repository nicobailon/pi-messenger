import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { executeRename } from "../../handlers.ts";
import type { AgentMailMessage, Dirs, MessengerState } from "../../lib.ts";
import { processAllPendingMessages, register, sendMessageToAgent, stopWatcher } from "../../store.ts";
import { createMockContext } from "../helpers/mock-context.ts";

const sender = fileURLToPath(new URL("../fixtures/mail-sender.ts", import.meta.url));

it.each(["vacant", "stale"])("keeps acknowledged mail when renaming into a %s inbox", (inbox) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-messenger-rename-mail-"));
  const base = join(cwd, "mesh");
  const dirs: Dirs = { base, registry: join(base, "registry"), inbox: join(base, "inbox") };
  const state = {
    agentName: "Original", registered: false, cwd, reservations: [], watcherRetries: 0,
    session: { toolCalls: 0, tokens: 0, filesModified: [] },
    activity: { lastActivityAt: new Date().toISOString() },
  } as MessengerState;
  const ctx = createMockContext(cwd);
  const delivered: AgentMailMessage[] = [];
  const sends: ReturnType<typeof sendFromPeer>[] = [];

  function sendFromPeer() {
    return spawnSync(process.execPath, [sender, cwd], { cwd, encoding: "utf8", timeout: 5000 });
  }
  function report(send: ReturnType<typeof sendFromPeer>) {
    expect(send.error).toBeUndefined();
    expect(send.status, send.stderr).toBe(0);
    return JSON.parse(send.stdout);
  }
  function deliver(msg: AgentMailMessage) {
    delivered.push(msg);
    // Block at the real old-mail delivery boundary while a peer sends to the new name.
    if (msg.text === "old-mail") sends.push(sendFromPeer());
  }

  try {
    expect(register(state, dirs, ctx)).toBe(true);
    sendMessageToAgent(state, dirs, "Original", "old-mail");
    if (inbox === "stale") sendMessageToAgent(state, dirs, "Reviewer", "stale-mail");

    expect(executeRename(state, dirs, ctx, "Reviewer", deliver, () => {}).details)
      .toEqual({ mode: "rename", oldName: "Original", newName: "Reviewer" });
    expect(state.agentName).toBe("Reviewer");
    expect(existsSync(join(dirs.registry, "Original.json"))).toBe(false);
    expect(sends).toHaveLength(1);

    let sent = report(sends[0]);
    if (sent.sent.length === 0) {
      expect(sent.failed).toEqual([{ name: "Reviewer", error: "not found" }]);
      sent = report(sendFromPeer());
    }
    expect(sent).toEqual({ mode: "send", sent: ["Reviewer"], failed: [] });
    processAllPendingMessages(state, dirs, deliver);
    expect(delivered.map(({ text, to }) => [text, to])).toEqual([
      ["old-mail", "Original"], ["new-mail", "Reviewer"],
    ]);
    expect(readdirSync(join(dirs.inbox, "Reviewer"))).toEqual([]);
  } finally {
    stopWatcher(state);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
