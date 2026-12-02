import type { AgentProgress } from "./utils/progress.ts";

export interface LiveWorkerInfo {
  cwd: string;
  /** Physical project directory captured at launch; the live table keeps its original cwd keys. */
  canonicalCwd?: string;
  taskId: string;
  agent: string;
  name: string;
  progress: AgentProgress;
  startedAt: number;
}

const liveWorkers = new Map<string, LiveWorkerInfo>();
const listeners = new Set<(cwd: string) => void>();

function getWorkerKey(cwd: string, taskId: string): string {
  return `${cwd}::${taskId}`;
}

export function updateLiveWorker(cwd: string, taskId: string, info: Omit<LiveWorkerInfo, "cwd">): void {
  liveWorkers.set(getWorkerKey(cwd, taskId), {
    ...info,
    cwd,
  });
  notifyListeners(info.canonicalCwd ?? cwd);
}

export function removeLiveWorker(cwd: string, taskId: string): void {
  const key = getWorkerKey(cwd, taskId);
  const project = liveWorkers.get(key)?.canonicalCwd ?? cwd;
  liveWorkers.delete(key);
  notifyListeners(project);
}

export function getLiveWorkers(cwd?: string): ReadonlyMap<string, LiveWorkerInfo> {
  if (!cwd) return new Map(liveWorkers);

  const filtered = new Map<string, LiveWorkerInfo>();
  for (const info of liveWorkers.values()) {
    if (info.cwd !== cwd) continue;
    filtered.set(info.taskId, info);
  }
  return filtered;
}

export function hasLiveWorkers(cwd?: string): boolean {
  if (!cwd) return liveWorkers.size > 0;
  for (const info of liveWorkers.values()) {
    if (info.cwd === cwd) return true;
  }
  return false;
}

export function onLiveWorkersChanged(fn: (cwd: string) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(cwd: string): void {
  for (const fn of listeners) fn(cwd);
}
