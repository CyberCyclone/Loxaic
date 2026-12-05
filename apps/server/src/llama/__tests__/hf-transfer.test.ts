import { describe, expect, it } from "vitest";
import { bytesWritten, contiguousEnd, parseRanges, planRanges, serializeRanges, splitLargest, type Range } from "../hf-transfer.ts";

/** How a file is cut into ranges, how an idle connection takes work, and how
 * the record of a parallel transfer is read back. The transfer itself runs
 * against a mock HuggingFace in downloads.test.ts. */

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
