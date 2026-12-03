import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { executeJoin } from "../../handlers.ts";
import type { Dirs, MessengerState } from "../../lib.ts";
import { registerWithResult, renameAgent } from "../../store.ts";

const [cwd, contestant, mode] = process.argv.slice(2);
const base = join(cwd, "mesh");
const dirs: Dirs = { base, registry: join(base, "registry"), inbox: join(base, "inbox") };
const state = {
  agentName: "", registered: false, cwd, reservations: [],
  session: { toolCalls: 0, tokens: 0, filesModified: [] },
  activity: { lastActivityAt: new Date().toISOString() },
} as MessengerState;

const ctx = {
  cwd,
  hasUI: false,
  sessionManager: { getSessionId: () => contestant },
} as ExtensionContext;

if (mode === "rename" && !registerWithResult(state, dirs, ctx, undefined, "Original").success) {
  throw new Error("Failed to register rename contender's original name");
}

// Pause both processes immediately before they finish constructing their candidate
// registration. In the old implementation this is after the ownership check.
ctx.sessionManager.getSessionId = () => {
  process.send!({ ready: true });
  const delay = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(join(cwd, `${contestant}.go`))) {
    if (Date.now() > deadline) throw new Error("Timed out at registry barrier");
    Atomics.wait(delay, 0, 0, 10);
  }
  return contestant;
};

if (mode === "interrupt") {
  // Stop at the real filesystem boundary after staging but before publication.
  const renameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === join(dirs.registry, "Reviewer.json")) {
      process.send!({ staged: true });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
      throw new Error("Expected the staging process to be killed");
    }
    renameSync(from, to);
  };
  syncBuiltinESMExports();
}

const details = mode === "rename"
  ? renameAgent(state, dirs, ctx, "Reviewer", () => {})
  : executeJoin(state, dirs, ctx, () => {}, () => {}, undefined, undefined, undefined, "Reviewer").details;
process.send!({ details, registered: state.registered, agentName: state.agentName });
// A successful contender must stay alive while the other tries to claim the name.
process.on("disconnect", () => process.exit(0));
