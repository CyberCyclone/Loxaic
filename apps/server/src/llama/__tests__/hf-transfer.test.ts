import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesWritten, contiguousEnd, parseRanges, planRanges, serializeRanges, splitLargest, transfer, type Range } from "../hf-transfer.ts";

/** How a file is cut into ranges, how an idle connection takes work, how the
 * record of a parallel transfer is read back, and what a transfer does when
 * the disk under it fails. The network side of the transfer runs against a
 * mock HuggingFace in downloads.test.ts. */

/** The disk as the transfer sees it: each save of the ranges record and each
 * sync of the `.part` logged in order, and failures switched on per test. */
const io = vi.hoisted(() => ({
  log: [] as string[],
  /** Saves of the record that succeed before every later one throws. */
  savesBeforeFailing: Number.POSITIVE_INFINITY,
  /** The error code reading the record throws, if any. */
  readError: null as string | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const failure = (code: string) => Object.assign(new Error(code), { code });
  return {
    ...real,
    readFile: ((file: string, options: "utf8") => {
      if (io.readError && file.endsWith(".ranges")) return Promise.reject(failure(io.readError));
      return real.readFile(file, options);
    }) as typeof real.readFile,
    rename: (async (from: string, to: string) => {
      if (to.endsWith(".ranges")) {
        io.log.push("save");
        if (io.log.filter((x) => x === "save").length > io.savesBeforeFailing) throw failure("EPERM");
      }
      await real.rename(from, to);
    }) as typeof real.rename,
    open: (async (file: string, flags: string) => {
      const fh = await real.open(file, flags);
      const datasync = fh.datasync.bind(fh);
      fh.datasync = async () => {
        io.log.push("sync");
        await datasync();
      };
      return fh;
    }) as typeof real.open,
  };
});

const MB = 1024 * 1024;

describe("planRanges", () => {
  it("cuts the file into one range per connection, covering it exactly", () => {
    const r = planRanges(100 * MB, 0, 4, 10 * MB);
    expect(r).toEqual([
      { start: 0, end: 25 * MB, pos: 0 },
      { start: 25 * MB, end: 50 * MB, pos: 25 * MB },
      { start: 50 * MB, end: 75 * MB, pos: 50 * MB },
      { start: 75 * MB, end: 100 * MB, pos: 75 * MB },
    ]);
  });

  it("makes fewer ranges than connections rather than any smaller than the minimum", () => {
    expect(planRanges(25 * MB, 0, 8, 10 * MB)).toHaveLength(2);
    expect(planRanges(5 * MB, 0, 8, 10 * MB)).toEqual([{ start: 0, end: 5 * MB, pos: 0 }]);
  });

  it("keeps a prefix already on disk as one finished range and splits only the rest", () => {
    const r = planRanges(100 * MB, 40 * MB, 2, 10 * MB);
    expect(r).toEqual([
      { start: 0, end: 40 * MB, pos: 40 * MB },
      { start: 40 * MB, end: 70 * MB, pos: 40 * MB },
      { start: 70 * MB, end: 100 * MB, pos: 70 * MB },
    ]);
    expect(bytesWritten(r)).toBe(40 * MB);
    expect(contiguousEnd(r)).toBe(40 * MB);
  });

  it("covers an uneven size to its last byte", () => {
    const r = planRanges(10 * MB + 3, 0, 3, MB);
    expect(r.at(-1)?.end).toBe(10 * MB + 3);
    for (let i = 1; i < r.length; i++) expect(r[i].start).toBe(r[i - 1].end);
  });
});

describe("splitLargest", () => {
  it("gives an idle connection the second half of the running range with the most left", () => {
    const ranges: Range[] = [
      { start: 0, end: 100, pos: 90 },
      { start: 100, end: 200, pos: 110 },
      { start: 200, end: 300, pos: 300 },
    ];
    const running = new Set([ranges[0], ranges[1]]);
    const tail = splitLargest(ranges, running, 10);
    expect(tail).toEqual({ start: 155, end: 200, pos: 155 });
    expect(ranges[1]).toEqual({ start: 100, end: 155, pos: 110 });
    // Inserted after the range it came from: the list stays in file order.
    expect(ranges.map((r) => r.start)).toEqual([0, 100, 155, 200]);
  });

  it("leaves a range alone when either half would be under the minimum", () => {
    const ranges: Range[] = [{ start: 0, end: 100, pos: 81 }];
    expect(splitLargest(ranges, new Set(ranges), 10)).toBeNull();
    expect(ranges).toEqual([{ start: 0, end: 100, pos: 81 }]);
  });

  it("does not split a range no connection is working on", () => {
    const ranges: Range[] = [{ start: 0, end: 100, pos: 0 }];
    expect(splitLargest(ranges, new Set(), 10)).toBeNull();
  });
});

describe("contiguousEnd", () => {
  it("stops at the first range not yet finished", () => {
    expect(contiguousEnd([{ start: 0, end: 10, pos: 10 }, { start: 10, end: 20, pos: 15 }, { start: 20, end: 30, pos: 30 }])).toBe(15);
  });

  it("reaches the end of the file once every range is finished", () => {
    expect(contiguousEnd([{ start: 0, end: 10, pos: 10 }, { start: 10, end: 20, pos: 20 }])).toBe(20);
  });
});

describe("the ranges record", () => {
  const sha = "a".repeat(64);
  const ranges: Range[] = [{ start: 0, end: 50, pos: 20 }, { start: 50, end: 100, pos: 100 }];

  it("reads back what it wrote", () => {
    expect(parseRanges(serializeRanges(ranges, 100, sha), 100, sha)).toEqual(ranges);
  });

  it("is no record of a different file, size or checksum", () => {
    const text = serializeRanges(ranges, 100, sha);
    expect(parseRanges(text, 101, sha)).toBeNull();
    expect(parseRanges(text, 100, "b".repeat(64))).toBeNull();
  });

  it("refuses ranges with a gap, an overlap, a position outside its range, or short of the end", () => {
    const write = (rs: number[][], size = 100) => JSON.stringify({ v: 1, size, sha256: sha, ranges: rs });
    expect(parseRanges(write([[0, 40, 40], [50, 100, 50]]), 100, sha)).toBeNull();
    expect(parseRanges(write([[0, 60, 60], [50, 100, 50]]), 100, sha)).toBeNull();
    expect(parseRanges(write([[0, 50, 51], [50, 100, 50]]), 100, sha)).toBeNull();
    expect(parseRanges(write([[0, 50, 50], [50, 90, 50]]), 100, sha)).toBeNull();
    expect(parseRanges(write([[0, 50, 1.5], [50, 100, 50]]), 100, sha)).toBeNull();
    expect(parseRanges("not json", 100, sha)).toBeNull();
    expect(parseRanges(JSON.stringify({ v: 2, size: 100, sha256: sha, ranges: [[0, 100, 0]] }), 100, sha)).toBeNull();
  });
});

describe("a parallel transfer on a failing disk", () => {
  const body = randomBytes(1024 * 1024);
  const sha = createHash("sha256").update(body).digest("hex");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hf-transfer-"));
  let server: Server;
  let url = "";
  let n = 0;
  /** Closed-range requests served: four or more is the parallel path. */
  let ranged = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
      const start = m ? Number(m[1]) : 0;
      const end = m?.[2] ? Number(m[2]) + 1 : body.length;
      if (m?.[2]) ranged++;
      res.writeHead(m ? 206 : 200, m ? { "content-range": `bytes ${String(start)}-${String(end - 1)}/${String(body.length)}` } : {});
      res.end(body.subarray(start, end));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const endpoint = `http://127.0.0.1:${String(typeof addr === "object" && addr ? addr.port : 0)}`;
    vi.stubEnv("HF_ENDPOINT", endpoint);
    vi.stubEnv("LLAMA_DOWNLOAD_CONNECTIONS", "4");
    vi.stubEnv("LLAMA_DOWNLOAD_MIN_RANGE_BYTES", String(64 * 1024));
    url = `${endpoint}/file.gguf`;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => { r(); }));
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    io.log.length = 0;
    io.savesBeforeFailing = Number.POSITIVE_INFINITY;
    io.readError = null;
    ranged = 0;
  });

  const run = async (part: string) => {
    const got = await transfer({ url, part, size: body.length, sha256: sha, signal: new AbortController().signal, stallMs: 5000, onBytes: () => undefined });
    expect(ranged).toBeGreaterThanOrEqual(4);
    return got;
  };

  it("syncs the `.part` before every save of the record after the first", async () => {
    const part = path.join(dir, `${String(++n)}.part`);
    await expect(run(part)).resolves.toBe(sha);
    const saves = io.log.flatMap((x, i) => (x === "save" ? [i] : []));
    expect(saves.length).toBeGreaterThan(1);
    // The first save comes before any byte is written, so has nothing to sync.
    expect(saves[0]).toBe(0);
    expect(saves.slice(1).every((i) => io.log[i - 1] === "sync")).toBe(true);
  });

  it("finishes a download whose last save of the record fails", async () => {
    io.savesBeforeFailing = 1;
    const part = path.join(dir, `${String(++n)}.part`);
    await expect(run(part)).resolves.toBe(sha);
    expect(io.log.filter((x) => x === "save").length).toBeGreaterThan(1);
  });

  it("starts over, rather than taking the `.part` for a prefix, when the record cannot be read", async () => {
    io.readError = "EACCES";
    const part = path.join(dir, `${String(++n)}.part`);
    // A `.part` a parallel transfer left, with gaps that read as anything.
    writeFileSync(part, randomBytes(512 * 1024));
    await expect(run(part)).resolves.toBe(sha);
  });
});
