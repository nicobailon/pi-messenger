import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as artifacts from "../../../crew/utils/artifacts.ts";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    mkdirSync: vi.fn(fs.mkdirSync),
    openSync: vi.fn(fs.openSync),
    writeFileSync: vi.fn(fs.writeFileSync),
    closeSync: vi.fn(fs.closeSync),
  };
});

const roots = new Set<string>();

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-messenger-artifacts-"));
  roots.add(dir);
  return dir;
}

afterEach(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots.clear();
  vi.clearAllMocks();
});

describe("crew/utils/artifacts", () => {
  it("removes files older than cleanupDays", () => {
    const dir = createTempDir();
    const oldFile = path.join(dir, "old.jsonl");
    const freshFile = path.join(dir, "fresh.jsonl");
    fs.writeFileSync(oldFile, "old");
    fs.writeFileSync(freshFile, "fresh");

    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, oldDate, oldDate);

    artifacts.ensureArtifactsDir(dir, 7);

    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
  });

  it("appends batches using one directory setup and closes the file once", () => {
    const file = path.join(createTempDir(), "nested", "events.jsonl");
    const initial = '{"type":"existing"}';
    artifacts.appendJsonl(file, initial);
    vi.clearAllMocks();

    const appender = artifacts.createJsonlAppender(file);
    expect(appender.append(['{"type":"first"}', '{"type":"second"}'])).toBe(true);
    expect(appender.append(['{"type":"third"}'])).toBe(true);
    appender.close();
    appender.close();

    expect(fs.mkdirSync).toHaveBeenCalledTimes(1);
    expect(fs.openSync).toHaveBeenCalledTimes(1);
    expect(fs.writeFileSync).toHaveBeenCalledTimes(2);
    expect(fs.closeSync).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(file, "utf-8")).toBe(
      initial + '\n{"type":"first"}\n{"type":"second"}\n{"type":"third"}\n',
    );
  });

  it("closes the descriptor and disables further writes after a write failure", () => {
    const file = path.join(createTempDir(), "events.jsonl");
    const appender = artifacts.createJsonlAppender(file);
    expect(appender.append(['{"type":"first"}'])).toBe(true);
    const fd = vi.mocked(fs.openSync).mock.results[0].value as number;
    vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw new Error("test write failure"); });

    expect(appender.append(['{"type":"failed"}'])).toBe(false);
    expect(appender.append(['{"type":"skipped"}'])).toBe(false);
    appender.close();
    expect(fs.openSync).toHaveBeenCalledTimes(1);
    expect(fs.closeSync).toHaveBeenCalledTimes(1);
    expect(fs.closeSync).toHaveBeenCalledWith(fd);
    expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
    expect(fs.readFileSync(file, "utf-8")).toBe('{"type":"first"}\n');
  });
});
