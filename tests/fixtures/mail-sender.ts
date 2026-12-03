import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { executeSend } from "../../handlers.ts";
import type { Dirs, MessengerState } from "../../lib.ts";
import { register, unregister } from "../../store.ts";

const [cwd] = process.argv.slice(2);
const base = join(cwd, "mesh");
const dirs: Dirs = { base, registry: join(base, "registry"), inbox: join(base, "inbox") };
const state = {
  agentName: "Peer", registered: false, cwd, reservations: [],
  session: { toolCalls: 0, tokens: 0, filesModified: [] },
  activity: { lastActivityAt: new Date().toISOString() },
} as MessengerState;
const ctx = {
  cwd,
  hasUI: false,
  sessionManager: { getSessionId: () => "peer-session" },
} as ExtensionContext;

if (!register(state, dirs, ctx)) throw new Error("Could not register sender");
try {
  console.log(JSON.stringify(executeSend(state, dirs, cwd, "Reviewer", false, "new-mail").details));
} finally {
  unregister(state, dirs);
}
