// Decides when the player controls are shown. Every input goes through here, so there
// is one timer and one answer instead of many handlers each setting the flag.
//
// Controls are visible while any hold is on (pointer over the controls, a menu or panel
// open, scrubbing), and for a short while after the last activity (pointer movement, a
// click, a video loading). When that time runs out, the browser is asked whether the
// pointer is over the controls right now, so a missed mouseenter or mouseleave (WebView2
// can drop pointer events while the video decoder is busy) cannot hide them from under
// the pointer or keep them hidden.

// hover: pointer over the controls. subtitle: pointer on a subtitle line, whose chip
// shows with the controls. menu, panel: a controls menu or the style panel is open.
// scrub: dragging the progress bar.
export type ControlsHold = "hover" | "subtitle" | "menu" | "panel" | "scrub";

export type ControlsEvent = {
  // "show" and "hide" change visibility. "kept" means the idle time ran out but the
  // controls stayed, because the pointer is over them without a hover hold (a missed
  // mouseenter): useful when looking into controls that misbehave.
  kind: "show" | "hide" | "kept";
  reason: string;
  holds: ControlsHold[];
};

export type ControlsVisibilityOptions = {
  // Whether the pointer is over the controls at this moment, e.g. `zone.matches(":hover")`.
  isPointerOverControls: () => boolean;
  onEvent: (event: ControlsEvent) => void;
};

// How long the controls stay after activity, unless the caller asks for another time.
export const IDLE_MS = 2000;
// How long they stay after the last hold ends (pointer leaves, a menu closes).
export const RELEASE_MS = 500;
// While the pointer rests over the controls without a hover hold, check again this often.
export const RECHECK_MS = 1000;

export type ControlsVisibility = ReturnType<typeof createControlsVisibility>;

export function createControlsVisibility(options: ControlsVisibilityOptions) {
  let visible = false;
  const holds = new Set<ControlsHold>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function emit(kind: ControlsEvent["kind"], reason: string) {
    options.onEvent({ kind, reason, holds: [...holds] });
  }

  function setVisible(next: boolean, reason: string) {
    if (visible === next) return;
    visible = next;
    emit(next ? "show" : "hide", reason);
  }

  function arm(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(expire, ms);
  }

  function expire() {
    timer = undefined;
    // A hold re-arms the timer when it ends.
    if (holds.size > 0) return;
    if (options.isPointerOverControls()) {
      emit("kept", "pointer over controls");
      arm(RECHECK_MS);
      return;
    }
    setVisible(false, "idle");
  }

  return {
    get visible() {
      return visible;
    },

    // Something happened that should bring the controls up for a while.
    activity(reason: string, ms = IDLE_MS) {
      setVisible(true, reason);
      if (holds.size === 0) arm(ms);
    },

    // Keeps the controls up while `on`; the idle time starts when the last hold ends.
    hold(name: ControlsHold, on: boolean) {
      if (on) {
        if (holds.has(name)) return;
        holds.add(name);
        clearTimeout(timer);
        timer = undefined;
        setVisible(true, name);
      } else {
        if (!holds.delete(name)) return;
        if (holds.size === 0) arm(RELEASE_MS);
      }
    },

    destroy() {
      clearTimeout(timer);
      timer = undefined;
      holds.clear();
    },
  };
}
