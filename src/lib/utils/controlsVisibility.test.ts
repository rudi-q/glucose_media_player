import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createControlsVisibility,
  IDLE_MS,
  RECHECK_MS,
  RELEASE_MS,
  type ControlsEvent,
} from "./controlsVisibility";

function setup() {
  const events: ControlsEvent[] = [];
  let pointerOver = false;
  const controls = createControlsVisibility({
    isPointerOverControls: () => pointerOver,
    onEvent: (e) => events.push(e),
  });
  return {
    controls,
    events,
    kinds: () => events.map((e) => e.kind),
    setPointerOver: (v: boolean) => {
      pointerOver = v;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("controls visibility", () => {
  it("starts hidden", () => {
    const { controls } = setup();
    expect(controls.visible).toBe(false);
  });

  it("shows on activity and hides after the idle time", () => {
    const { controls, kinds } = setup();
    controls.activity("pointer");
    expect(controls.visible).toBe(true);
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(controls.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controls.visible).toBe(false);
    expect(kinds()).toEqual(["show", "hide"]);
  });

  it("restarts the idle time on each activity and reports each change once", () => {
    const { controls, kinds } = setup();
    controls.activity("pointer");
    vi.advanceTimersByTime(IDLE_MS - 100);
    controls.activity("pointer");
    vi.advanceTimersByTime(IDLE_MS - 100);
    expect(controls.visible).toBe(true);
    vi.advanceTimersByTime(100);
    expect(controls.visible).toBe(false);
    expect(kinds()).toEqual(["show", "hide"]);
  });

  it("uses a custom idle time, e.g. when a video loads", () => {
    const { controls } = setup();
    controls.activity("video loaded", 3000);
    vi.advanceTimersByTime(2999);
    expect(controls.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controls.visible).toBe(false);
  });

  it("stays up while hovered, however long, and hides shortly after leaving", () => {
    const { controls } = setup();
    controls.activity("pointer");
    controls.hold("hover", true);
    vi.advanceTimersByTime(60_000);
    expect(controls.visible).toBe(true);
    controls.hold("hover", false);
    vi.advanceTimersByTime(RELEASE_MS - 1);
    expect(controls.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controls.visible).toBe(false);
  });

  it("shows when the pointer enters the controls even with no pointermove", () => {
    // WebView2 can drop pointermove while decoding; entering the controls is enough.
    const { controls } = setup();
    controls.hold("hover", true);
    expect(controls.visible).toBe(true);
  });

  it("does not let activity while hovered start a hide timer", () => {
    // The bug the old code guarded against: a bubbling mousemove re-armed the timer
    // after mouseenter cleared it, hiding the controls under the pointer.
    const { controls } = setup();
    controls.hold("hover", true);
    controls.activity("pointer");
    vi.advanceTimersByTime(IDLE_MS * 5);
    expect(controls.visible).toBe(true);
  });

  it("keeps the controls while the pointer is over them even if the enter was missed", () => {
    const { controls, kinds, setPointerOver } = setup();
    controls.activity("pointer");
    setPointerOver(true); // the pointer is there, but no hover hold arrived
    vi.advanceTimersByTime(IDLE_MS);
    expect(controls.visible).toBe(true);
    expect(kinds()).toEqual(["show", "kept"]);
    // It keeps checking, and hides once the pointer has gone.
    setPointerOver(false);
    vi.advanceTimersByTime(RECHECK_MS);
    expect(controls.visible).toBe(false);
  });

  it("stays up while any hold lasts, not just the first one to end", () => {
    const { controls } = setup();
    controls.hold("hover", true);
    controls.hold("menu", true);
    controls.hold("hover", false); // pointer leaves, menu still open
    vi.advanceTimersByTime(IDLE_MS * 5);
    expect(controls.visible).toBe(true);
    controls.hold("menu", false);
    vi.advanceTimersByTime(RELEASE_MS);
    expect(controls.visible).toBe(false);
  });

  it("keeps a subtitle-line hover separate from the controls hover", () => {
    // Before, leaving a subtitle line cleared the flag the controls hover used.
    const { controls } = setup();
    controls.hold("hover", true);
    controls.hold("subtitle", true);
    controls.hold("subtitle", false);
    vi.advanceTimersByTime(IDLE_MS * 5);
    expect(controls.visible).toBe(true);
  });

  it("keeps the controls up while scrubbing and through a long style panel visit", () => {
    const { controls } = setup();
    controls.hold("scrub", true);
    vi.advanceTimersByTime(30_000);
    expect(controls.visible).toBe(true);
    controls.hold("scrub", false);
    controls.hold("panel", true);
    vi.advanceTimersByTime(30_000);
    expect(controls.visible).toBe(true);
  });

  it("ignores a hold being turned on twice or off when not held", () => {
    const { controls, kinds } = setup();
    controls.hold("menu", false);
    expect(kinds()).toEqual([]);
    controls.hold("menu", true);
    controls.hold("menu", true);
    controls.hold("menu", false);
    vi.advanceTimersByTime(RELEASE_MS);
    expect(kinds()).toEqual(["show", "hide"]);
  });

  it("does not hide after destroy", () => {
    const { controls, kinds } = setup();
    controls.activity("pointer");
    controls.destroy();
    vi.advanceTimersByTime(IDLE_MS * 2);
    expect(kinds()).toEqual(["show"]);
  });

  it("reports the reason and current holds with each event", () => {
    const { controls, events } = setup();
    controls.hold("scrub", true);
    expect(events[0]).toEqual({ kind: "show", reason: "scrub", holds: ["scrub"] });
  });
});
