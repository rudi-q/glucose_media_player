import { describe, expect, it } from "vitest";
import { chunkCovers, chunkPercent, withPercent, type LiveChunkWork } from "./liveProgress";

function work(expectedMs: number | null): LiveChunkWork {
  return { start: 100, end: 118.5, expectedMs, startedAt: 1000 };
}

describe("chunkCovers", () => {
  it("covers moments from the start up to the end", () => {
    expect(chunkCovers(work(2000), 100)).toBe(true);
    expect(chunkCovers(work(2000), 110)).toBe(true);
    expect(chunkCovers(work(2000), 118.49)).toBe(true);
  });

  it("does not cover moments before or at the end", () => {
    expect(chunkCovers(work(2000), 99.9)).toBe(false);
    expect(chunkCovers(work(2000), 118.5)).toBe(false);
    expect(chunkCovers(work(2000), 130)).toBe(false);
  });
});

describe("chunkPercent", () => {
  it("is null without an estimate", () => {
    expect(chunkPercent(work(null), 2000)).toBeNull();
    expect(chunkPercent(work(0), 2000)).toBeNull();
  });

  it("is the share of the expected time that has passed", () => {
    expect(chunkPercent(work(2000), 1000)).toBe(0);
    expect(chunkPercent(work(2000), 1920)).toBe(46);
    expect(chunkPercent(work(2000), 1999)).toBe(49);
  });

  it("stays at 99 while the chunk runs late", () => {
    expect(chunkPercent(work(2000), 2990)).toBe(99);
    expect(chunkPercent(work(2000), 3000)).toBe(99);
    expect(chunkPercent(work(2000), 60000)).toBe(99);
  });

  it("does not go below 0", () => {
    expect(chunkPercent(work(2000), 900)).toBe(0);
  });
});

describe("withPercent", () => {
  it("ends with dots without a percent", () => {
    expect(withPercent("Generating subtitles", null)).toBe("Generating subtitles...");
  });

  it("ends with the percent when there is one", () => {
    expect(withPercent("Waiting for subtitles", 46)).toBe("Waiting for subtitles 46%");
    expect(withPercent("Waiting for subtitles", 0)).toBe("Waiting for subtitles 0%");
  });
});
