import { describe, expect, it } from "vitest";
import { whatsNewReleases } from "./whatsNew";

const versions = (current: string, lastSeen: string | null, existingUser = true) =>
  whatsNewReleases(current, lastSeen, existingUser).map((r) => r.version);

describe("whatsNewReleases", () => {
  it("shows nothing on a fresh install", () => {
    expect(versions("4.1.0", null, false)).toEqual([]);
  });

  it("shows nothing for a patch update", () => {
    expect(versions("4.1.1", "4.1.0")).toEqual([]);
  });

  it("shows nothing when the version was already seen, or for a downgrade", () => {
    expect(versions("4.1.0", "4.1.0")).toEqual([]);
    expect(versions("4.0.0", "4.1.0")).toEqual([]);
  });

  it("shows the one feature version updated to", () => {
    expect(versions("4.1.0", "4.0.0")).toEqual(["4.1"]);
    expect(versions("4.1.1", "4.0.2")).toEqual(["4.1"]);
  });

  it("shows every feature version since the last one seen, newest first", () => {
    expect(versions("4.1.1", "3.7.1")).toEqual(["4.1", "4.0"]);
  });

  it("does not show versions newer than the installed one", () => {
    expect(versions("4.0.0", "3.7.1")).toEqual(["4.0"]);
  });

  it("shows the newest few when the last version is not known", () => {
    // An update from a Glucose that never stored the version.
    expect(versions("4.1.0", null)).toEqual(["4.1", "4.0"]);
    // A stored value that is not a version.
    expect(versions("4.1.0", "abc")).toEqual(["4.1", "4.0"]);
    // Not the format the app writes, even though it starts like one.
    expect(versions("4.1.0", "4.1.invalid")).toEqual(["4.1", "4.0"]);
    expect(versions("4.1.0", "4.1")).toEqual(["4.1", "4.0"]);
    expect(versions("4.1.0", " 4.1.0")).toEqual(["4.1", "4.0"]);
  });

  it("reads pre-release versions as their feature version", () => {
    expect(versions("4.1.0", "4.1.0-beta.1")).toEqual([]);
    expect(versions("4.1.0", "4.0.0-beta.2")).toEqual(["4.1"]);
  });

  it("gives each version its summary and highlights", () => {
    const [release] = whatsNewReleases("4.1.0", "4.0.0", true);
    expect(release.summary.length).toBeGreaterThan(0);
    expect(release.highlights.length).toBeGreaterThan(0);
  });
});
