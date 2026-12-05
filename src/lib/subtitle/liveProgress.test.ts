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

  it("starts at 0 and climbs to about 80% at the expected time", () => {
    expect(chunkPercent(work(2000), 1000)).toBe(0);
    expect(chunkPercent(work(2000), 2000)).toBe(57);
    expect(chunkPercent(work(2000), 3000)).toBe(80);
  });

  it("keeps creeping up while the chunk runs late, without reaching 95", () => {
    const late = [4000, 5000, 7000, 11000, 60000].map((now) => chunkPercent(work(2000), now)!);
    expect(late).toEqual([89, 92, 94, 94, 94]);
    for (let i = 1; i < late.length; i++) expect(late[i]).toBeGreaterThanOrEqual(late[i - 1]);
    expect(Math.max(...late)).toBeLessThan(95);
  });

  it("never goes down as time passes", () => {
    let last = 0;
    for (let now = 1000; now <= 20000; now += 50) {
      const p = chunkPercent(work(2000), now)!;
      expect(p).toBeGreaterThanOrEqual(last);
      last = p;
    }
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
