<script lang="ts">
  // Lyric-video style display for live subtitles on audio files: the line being sung
  // sits big in the middle and lights up word by word, the one before drifts up and
  // fades, the next waits dimmed below. Instrumental breaks show three dots that fill
  // as the next line approaches.
  //
  // Words light up at the times Whisper gave for them (`words`). Without those (a
  // translation, or an old cache) the line's span is shared out by word length.
  //
  // Kept light for slower machines: nothing re-renders every frame. A frame loop reads
  // the time and changes state only when the line, the number of words sung or the
  // quarter second changes; each word then fades in by CSS over its own duration. The
  // beat pulse is a transform written straight onto the current line.
  //
  // The parent sets --hue (the visualizer's colour) on an ancestor for the glow.
  import { onMount } from "svelte";
  import type { VttCue } from "./vttParser";

  interface Props {
    cues: VttCue[];
    // Each word with Whisper's timing, in the language of `cues`; empty if not known.
    words?: VttCue[];
    // Untranslated lines while the lyrics are translated; shown small under each line.
    originalCues?: VttCue[];
    // The audio's position, read every frame.
    getTime: () => number;
    // Kick strength, 0 to 1, read every frame; the current line pulses with it.
    getBeat?: () => number;
    // Shown when no lyric is ready for this moment: loading, listening, an error.
    status?: string | null;
    // While the song waits for its lyrics: how far through the wait it is, 0 to 1, shown
    // as a ring with the status under it; null when it is not waiting.
    progress?: number | null;
    // Seconds left of that wait, counted down in the ring; null while not yet known (the
    // ring then spins).
    countdown?: number | null;
  }

  let {
    cues,
    words = [],
    originalCues = [],
    getTime,
    getBeat,
    status = null,
    progress = null,
    countdown = null,
  }: Props = $props();

  // The wait ring: radius and circumference of its arc, in SVG units.
  const RING_R = 26;
  const RING_C = 2 * Math.PI * RING_R;

  // "12" under a minute, "2:05" over.
  function countdownText(secs: number): string {
    const whole = Math.ceil(secs);
    if (whole < 60) return String(whole);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  }

  interface Word {
    text: string;
    start: number;
    end: number;
  }
  interface Line {
    key: string;
    start: number;
    end: number;
    words: Word[];
  }

  // How long a line stays up after it ends when nothing follows straight away.
  const HOLD_SECS = 2;
  // A line comes up this much before it is sung, so the eye is there in time.
  const LINE_LEAD_SECS = 0.25;
  // A word lights up this much before Whisper's start time; its fade takes a moment.
  const WORD_LEAD_SECS = 0.06;
  // A gap this long between two sung words starts a new line.
  const PAUSE_SECS = 0.7;
  // How far ahead the next line is previewed.
  const PREVIEW_SECS = 8;
  // Scale of the lines before and after the current one.
  const SIDE_SCALE = 0.58;
  const GAP_PX = 18;

  // Whisper marks music and sounds with symbols and bracketed tags; a line that is only
  // such a tag is not a lyric. Square brackets are always Whisper's tags ([MUSIC]); a line
  // in parentheses is dropped only when it names a sound, since backing vocals are often
  // written as "(oh, oh)".
  const SOUND_WORDS =
    /\b(music|musical|instrumental|applause|laugh(s|ing|ter)?|cheer(s|ing)?|clap(s|ping)?|sigh(s|ing)?|silence|inaudible|indistinct|humming|whistling|static|noise(s)?|bell(s)?|drum(s)?|guitar|piano|sound(s)?|footsteps|breath(s|ing)?|cough(s|ing)?|gasp(s|ing)?|scream(s|ing)?|crowd noise|ringing|groan(s|ing)?|vocali[sz]ing|speaking|foreign|chatter(ing)?|explosion(s)?|beeps?|sniff(s|ing)?|grunt(s|ing)?)\b/i;

  function isSoundTag(tag: string): boolean {
    return tag.startsWith("[") || SOUND_WORDS.test(tag);
  }

  function cleanText(text: string): string {
    const stripped = text
      .replace(/<[^>]+>/g, "")
      .replace(/[♪♫🎵🎶]/gu, " ")
      .replace(/^\s*-\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    return /^[([][^)\]]*[)\]]$/.test(stripped) && isSoundTag(stripped) ? "" : stripped;
  }

  // Characters that count when lining words up with the cue text.
  function letters(text: string): number {
    return text.replace(/[\s♪♫🎵🎶]/gu, "").length;
  }

  // Times each token of a cue from Whisper's words. Tokens and words usually match one to
  // one; where they do not (punctuation, languages written without spaces) a token takes
  // its times from the words under its characters.
  function timeTokens(tokens: string[], cueWords: VttCue[]): Word[] | null {
    const timed = cueWords.filter((w) => letters(w.text) > 0);
    if (timed.length === 0) return null;
    const wordChars = timed.map((w) => letters(w.text));
    const wordTotal = wordChars.reduce((a, b) => a + b, 0);
    const tokenTotal = tokens.reduce((a, t) => a + Math.max(1, letters(t)), 0);
    const scale = wordTotal / tokenTotal;

    // The time at character position `pos` (0..wordTotal) of the words. A position on
    // the boundary between two words is the next word's start for a token's start, and
    // the word before's end for a token's end, so pauses between words are kept.
    const timeAt = (pos: number, isEnd: boolean): number => {
      let at = 0;
      for (let i = 0; i < timed.length; i++) {
        const next = at + wordChars[i];
        if ((isEnd ? pos <= next + 1e-9 : pos < next - 1e-9) || i === timed.length - 1) {
          const w = timed[i];
          const f = wordChars[i] ? Math.min(1, Math.max(0, (pos - at) / wordChars[i])) : 0;
          return w.start + f * (w.end - w.start);
        }
        at = next;
      }
      return timed[timed.length - 1].end;
    };

    let pos = 0;
    return tokens.map((text) => {
      const len = Math.max(1, letters(text));
      const start = timeAt(pos * scale, false);
      pos += len;
      const end = Math.max(start, timeAt(pos * scale, true));
      return { text, start, end };
    });
  }

  // Shares the cue's span out by word length, for cues without word timing. Most cues end
  // with a breath or a held note, so the words fill the first 90%.
  function estimateTokens(tokens: string[], cue: VttCue): Word[] {
    const span = Math.max(0.4, (cue.end - cue.start) * 0.9);
    const weights = tokens.map((t) => letters(t) + 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let at = cue.start;
    return tokens.map((text, i) => {
      const len = (span * weights[i]) / total;
      const word = { text, start: at, end: at + len };
      at += len;
      return word;
    });
  }

  // Splits a cue at long pauses, so each line is one sung phrase. Pieces of one word are
  // kept with their neighbour rather than shown alone.
  function splitAtPauses(tokens: Word[]): Word[][] {
    const parts: Word[][] = [[]];
    tokens.forEach((t, i) => {
      const prev = tokens[i - 1];
      if (prev && t.start - prev.end >= PAUSE_SECS) parts.push([]);
      parts[parts.length - 1].push(t);
    });
    const merged: Word[][] = [];
    for (const part of parts) {
      const last = merged[merged.length - 1];
      if (last && (part.length < 2 || last.length < 2)) last.push(...part);
      else merged.push(part);
    }
    return merged;
  }

  let lines = $derived.by(() => {
    const sortedWords = [...words].sort((a, b) => a.start - b.start);
    const seen = new Map<string, number>();
    const out: Line[] = [];
    cues.forEach((cue, c) => {
      const text = cleanText(cue.text);
      if (!text) return;
      const tokens = text.split(" ");
      // The words of this cue: from its start up to where the next cue starts. The backend
      // starts each cue exactly at its first word, so the boundaries are exact.
      const next = cues[c + 1]?.start ?? Infinity;
      const upTo = Math.min(next, cue.end + 0.5) - 1e-6;
      const cueWords = sortedWords.filter((w) => w.start >= cue.start - 1e-6 && w.start < upTo);
      // A cue holding only part of a word (a long run of Chinese or Japanese is split over
      // several cues) or text that does not match its words is timed by estimate instead.
      const partial = cueWords.some((w) => w.end > next + 0.01);
      const wordChars = cueWords.reduce((a, w) => a + letters(w.text), 0);
      const ratio = wordChars / Math.max(1, letters(text));
      const timed = partial || ratio < 0.8 || ratio > 1.25 ? null : timeTokens(tokens, cueWords);
      const parts = timed ? splitAtPauses(timed) : [estimateTokens(tokens, cue)];
      for (const part of parts) {
        if (part.length === 0) continue;
        let key = part[0].start.toFixed(2);
        // Cues can share a start (Whisper clamps timestamps that step back), so a repeated
        // one gets a counter to stay unique.
        const count = seen.get(key) ?? 0;
        seen.set(key, count + 1);
        if (count > 0) key = `${key}#${count}`;
        out.push({
          key,
          start: part[0].start,
          end: timed ? part[part.length - 1].end : cue.end,
          words: part,
        });
      }
    });
    return out;
  });

  let originals = $derived(
    originalCues
      .map((c) => ({ start: c.start, end: c.end, text: cleanText(c.text) }))
      .filter((c) => c.text),
  );

  function originalFor(line: Line): string | null {
    const match = originals.find((o) => o.start < line.end && o.end > line.start);
    return match ? match.text : null;
  }

  // The last line starting at or before `t`, or -1.
  function lineIndexAt(t: number): number {
    let lo = 0;
    let hi = lines.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].start <= t) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  // The line being sung at `t`, or -1 during a break.
  function currentAt(t: number): number {
    const i = lineIndexAt(t + LINE_LEAD_SECS);
    return i >= 0 && t < lines[i].end + HOLD_SECS ? i : -1;
  }

  // Set by the frame loop, and only when they change: the line being sung, how many of
  // its words have been sung, and the time to the quarter second (for previews and dots).
  let current = $state(-1);
  let sung = $state(0);
  let tick = $state(0);

  let root: HTMLDivElement;
  const reducedMotion =
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  onMount(() => {
    let frame = 0;
    let lastScale = 1;
    const loop = () => {
      const t = getTime();
      const idx = currentAt(t);
      const count = idx >= 0 ? lines[idx].words.filter((w) => w.start <= t + WORD_LEAD_SECS).length : 0;
      const quarter = Math.floor(t * 4) / 4;
      if (idx !== current) current = idx;
      if (count !== sung) sung = count;
      if (quarter !== tick) tick = quarter;

      if (getBeat && !reducedMotion) {
        const scale = 1 + Math.min(1, Math.max(0, getBeat())) * 0.03;
        if (Math.abs(scale - lastScale) > 0.001) {
          const el = root?.querySelector<HTMLElement>(".row-current .line");
          if (el) el.style.transform = `scale(${scale.toFixed(4)})`;
          lastScale = scale;
        }
      }
      frame = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(frame);
  });

  type Role = "prev" | "current" | "next";
  type Item =
    | { kind: "line"; key: string; role: Role; line: Line }
    | { kind: "dots"; key: string; progress: number | null }
    | { kind: "status"; key: string; text: string };

  let items = $derived.by((): Item[] => {
    const now = tick;
    const out: Item[] = [];
    // While the song waits for its lyrics, the wait ring has the stage to itself.
    if (progress !== null) return out;

    if (current >= 0 && current < lines.length) {
      const prev = lines[current - 1];
      if (prev && now - prev.end < 12) out.push({ kind: "line", key: prev.key, role: "prev", line: prev });
      out.push({ kind: "line", key: lines[current].key, role: "current", line: lines[current] });
      const next = lines[current + 1];
      if (next && next.start - now < PREVIEW_SECS) {
        out.push({ kind: "line", key: next.key, role: "next", line: next });
      }
      return out;
    }

    const i = lineIndexAt(now + LINE_LEAD_SECS);
    const at = i >= 0 ? lines[i] : null;
    const next = lines[i + 1];
    if (status) {
      out.push({ kind: "status", key: "status", text: status });
    } else {
      // A break: the dots fill from the end of the last line to the start of the next.
      const from = at ? at.end : 0;
      const progress = next ? Math.min(1, Math.max(0, (now - from) / (next.start - from))) : null;
      out.push({ kind: "dots", key: `dots-${next?.key ?? "end"}`, progress });
    }
    if (next && next.start - now < PREVIEW_SECS) {
      out.push({ kind: "line", key: next.key, role: "next", line: next });
    }
    return out;
  });

  // Measured heights (unscaled) of the rows, for stacking them around the middle.
  let heights = $state<Record<string, number>>({});

  // Vertical centre of each row, relative to the middle of the screen, and its scale.
  let placement = $derived.by(() => {
    const result: Record<string, { y: number; scale: number }> = {};
    const center = items.find((it) => !(it.kind === "line" && it.role !== "current"));
    const centerH = center ? (heights[center.key] ?? 80) : 0;
    for (const it of items) {
      if (it.kind === "line" && it.role === "prev") {
        const h = (heights[it.key] ?? 80) * SIDE_SCALE;
        result[it.key] = { y: -(centerH / 2 + GAP_PX + h / 2), scale: SIDE_SCALE };
      } else if (it.kind === "line" && it.role === "next") {
        const h = (heights[it.key] ?? 80) * SIDE_SCALE;
        result[it.key] = { y: centerH / 2 + GAP_PX + h / 2, scale: SIDE_SCALE };
      } else {
        result[it.key] = { y: 0, scale: 1 };
      }
    }
    return result;
  });

  // How long a word takes to light up: its own length, within reason.
  function fadeSecs(word: Word): string {
    return Math.min(0.6, Math.max(0.12, word.end - word.start)).toFixed(2);
  }

  // Rows fade in from below and out upwards. Opacity and position only: animating blur
  // is too heavy for slower machines.
  function rowFade(_node: Element, { rise = 1 }: { rise?: number } = {}) {
    if (reducedMotion) {
      return { duration: 300, css: (t: number) => `opacity: ${t};` };
    }
    return {
      duration: 500,
      css: (t: number, u: number) => `opacity: ${t}; translate: 0 ${u * 24 * rise}px;`,
    };
  }
</script>

<div class="lyrics" aria-live="polite" bind:this={root}>
  {#each items as item (item.key)}
    {@const place = placement[item.key] ?? { y: 0, scale: 1 }}
    <div
      class="row row-{item.kind === 'line' ? item.role : item.kind}"
      style="transform: translate(-50%, -50%) translateY({place.y}px) scale({place.scale});"
      bind:offsetHeight={heights[item.key]}
      in:rowFade={{ rise: 1 }}
      out:rowFade={{ rise: -1 }}
    >
      {#if item.kind === "line"}
        <p class="line">
          {#each item.line.words as word, w (w)}
            <span
              class="word"
              class:sung={item.role === "prev" || (item.role === "current" && w < sung)}
              style="--fade: {fadeSecs(word)}s">{word.text}</span
            >{" "}
          {/each}
        </p>
        {#if item.role === "current"}
          {@const original = originalFor(item.line)}
          {#if original}
            <p class="original">{original}</p>
          {/if}
        {/if}
      {:else if item.kind === "dots"}
        <div class="dots" class:waiting={item.progress === null} aria-label="Instrumental">
          {#each [0, 1, 2] as d (d)}
            <span
              class="dot"
              style="--p: {item.progress === null ? 0 : Math.min(1, Math.max(0, item.progress * 3 - d))}; --d: {d}"
            ></span>
          {/each}
        </div>
      {:else}
        <p class="status">{item.text}</p>
      {/if}
    </div>
  {/each}

  {#if progress !== null}
    {@const known = countdown !== null}
    <div class="preparing" role="status" aria-live="polite">
      <div
        class="ring"
        class:spinning={!known}
        role="progressbar"
        aria-label="Lyrics wait"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={known ? Math.round(progress * 100) : undefined}
      >
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <circle class="ring-track" cx="32" cy="32" r={RING_R} />
          <circle
            class="ring-arc"
            cx="32"
            cy="32"
            r={RING_R}
            stroke-dasharray={RING_C}
            stroke-dashoffset={known ? RING_C * (1 - Math.max(0.03, progress)) : RING_C * 0.75}
          />
        </svg>
        {#if known && countdown! >= 0.5}
          <span class="ring-count">{countdownText(countdown!)}</span>
        {/if}
      </div>
      {#if status}<p class="preparing-label">{status}</p>{/if}
    </div>
  {/if}
</div>

<style>
  .lyrics {
    position: absolute;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
    font-family: "Inter Variable", "Inter", system-ui, sans-serif;
  }

  .row {
    position: absolute;
    top: 50%;
    left: 50%;
    width: min(86vw, 1100px);
    text-align: center;
    transform-origin: 50% 50%;
    transition:
      transform 0.7s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.7s ease;
    will-change: transform, opacity;
  }

  .row-prev {
    opacity: 0.3;
  }

  .line {
    margin: 0;
    font-size: clamp(1.75rem, 4.4vw, 4.25rem);
    font-weight: 800;
    line-height: 1.12;
    letter-spacing: -0.02em;
    color: #fff;
    text-wrap: balance;
    overflow-wrap: anywhere;
    transform-origin: 50% 50%;
  }

  .row-current .line {
    will-change: transform;
  }

  .word {
    display: inline-block;
    opacity: 0.3;
    transform: translateY(0.08em);
    text-shadow: 0 2px 14px rgba(0, 0, 0, 0.55);
    transition:
      opacity var(--fade, 0.2s) linear,
      transform var(--fade, 0.2s) ease-out;
  }

  .word.sung {
    opacity: 1;
    transform: none;
  }

  /* The glow only on the line being sung; the lines around it stay plain. */
  .row-current .word.sung {
    text-shadow:
      0 2px 14px rgba(0, 0, 0, 0.55),
      0 0 18px hsla(var(--hue, 210), 95%, 66%, 0.6);
  }

  .original {
    margin: 0.7rem 0 0;
    font-size: clamp(0.95rem, 1.7vw, 1.45rem);
    font-weight: 500;
    color: rgba(255, 255, 255, 0.62);
    letter-spacing: 0.01em;
    text-shadow: 0 2px 12px rgba(0, 0, 0, 0.7);
  }

  .status {
    margin: 0;
    font-size: clamp(0.85rem, 1.4vw, 1.05rem);
    font-weight: 500;
    letter-spacing: 0.04em;
    color: rgba(255, 255, 255, 0.9);
    text-shadow: 0 2px 12px rgba(0, 0, 0, 0.8);
    animation: status-breathe 2.4s ease-in-out infinite;
  }

  /* The wait: a ring counting down, where the lines go. */
  .preparing {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.85rem;
  }

  .ring {
    position: relative;
    width: clamp(56px, 5.5vw, 72px);
    aspect-ratio: 1;
    display: grid;
    place-items: center;
  }

  .ring svg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    transform: rotate(-90deg);
    overflow: visible;
  }

  .ring-track,
  .ring-arc {
    fill: none;
    stroke-width: 2.5;
  }

  .ring-track {
    stroke: rgba(255, 255, 255, 0.12);
  }

  .ring-arc {
    stroke: hsl(var(--hue, 210), 95%, 72%);
    stroke-linecap: round;
    filter: drop-shadow(0 0 6px hsla(var(--hue, 210), 95%, 66%, 0.75));
    transition: stroke-dashoffset 0.3s linear;
  }

  .ring.spinning svg {
    animation: ring-spin 1.2s linear infinite;
  }

  .ring-count {
    font-size: clamp(1.05rem, 1.6vw, 1.35rem);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: #fff;
    text-shadow: 0 2px 10px rgba(0, 0, 0, 0.7);
  }

  .preparing-label {
    margin: 0;
    font-size: clamp(0.75rem, 1.1vw, 0.9rem);
    font-weight: 500;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.7);
    text-shadow: 0 2px 12px rgba(0, 0, 0, 0.8);
  }

  @keyframes ring-spin {
    from {
      transform: rotate(-90deg);
    }
    to {
      transform: rotate(270deg);
    }
  }

  .dots {
    display: inline-flex;
    gap: 0.9rem;
    padding: 1rem 0;
  }

  .dot {
    width: clamp(10px, 1.1vw, 16px);
    height: clamp(10px, 1.1vw, 16px);
    border-radius: 50%;
    background: #fff;
    opacity: calc(0.25 + 0.75 * var(--p));
    transform: scale(calc(0.8 + 0.35 * var(--p)));
    box-shadow: 0 0 calc(var(--p) * 18px) hsla(var(--hue, 210), 95%, 66%, calc(var(--p) * 0.8));
    transition:
      opacity 0.25s linear,
      transform 0.25s linear;
  }

  .dots.waiting .dot {
    animation: breathe 1.6s ease-in-out infinite;
    animation-delay: calc(var(--d) * 0.2s);
  }

  @keyframes status-breathe {
    0%,
    100% {
      opacity: 0.6;
    }
    50% {
      opacity: 1;
    }
  }

  @keyframes breathe {
    0%,
    100% {
      opacity: 0.35;
    }
    50% {
      opacity: 0.9;
    }
  }

  /* A small window (PiP) has room for the line being sung only. */
  @media (max-height: 420px) {
    .row-prev,
    .row-next {
      visibility: hidden;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .row {
      transition: opacity 0.3s ease;
    }
    .word {
      transform: none;
      transition: opacity 0.15s linear;
    }
    .status,
    .dots.waiting .dot,
    .ring.spinning svg {
      animation: none;
    }
    .ring-arc {
      transition: none;
    }
  }
</style>
