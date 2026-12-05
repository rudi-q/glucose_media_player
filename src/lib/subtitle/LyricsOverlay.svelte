<script lang="ts">
  // Lyric-video style display for live subtitles on audio files: the line being sung
  // sits big in the middle and lights up word by word, the one before drifts up and
  // fades, the next waits dimmed below. Instrumental breaks show three dots that fill
  // as the next line approaches.
  //
  // Whisper gives one time span per line, not per word, so the word timing is an
  // estimate: the line's span is shared out by word length.
  //
  // The parent sets --beat (0..1, bass energy) and --hue (the visualizer's colour) on an
  // ancestor, so the glow pulses with the music and matches the backdrop.
  import { onMount } from "svelte";
  import type { VttCue } from "./vttParser";

  interface Props {
    cues: VttCue[];
    // Untranslated lines while the lyrics are translated; shown small under each line.
    originalCues?: VttCue[];
    // The audio's position, read every frame.
    getTime: () => number;
    // Shown when no lyric is ready for this moment: loading, listening, an error.
    status?: string | null;
  }

  let { cues, originalCues = [], getTime, status = null }: Props = $props();

  interface Word {
    text: string;
    start: number;
    end: number;
  }
  interface Line {
    key: string;
    start: number;
    end: number;
    text: string;
    words: Word[];
  }

  // How long a line stays up after it ends when nothing follows straight away.
  const HOLD_SECS = 2;
  // A line lights up this much before its cue starts, so the eye is there in time.
  const LEAD_SECS = 0.2;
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

  function toLine(cue: VttCue): Line | null {
    const text = cleanText(cue.text);
    if (!text) return null;
    const tokens = text.split(" ");
    // Most cues end with a breath or a held note; the words fill the first 90%.
    const span = Math.max(0.4, (cue.end - cue.start) * 0.9);
    const weights = tokens.map((t) => t.replace(/[^\p{L}\p{N}]/gu, "").length + 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let at = cue.start;
    const words = tokens.map((t, i) => {
      const len = (span * weights[i]) / total;
      const word = { text: t, start: at, end: at + len };
      at += len;
      return word;
    });
    return { key: cue.start.toFixed(2), start: cue.start, end: cue.end, text, words };
  }

  // Keyed by start time, so rows keep their identity as new cues arrive. Cues can share a
  // start (Whisper clamps timestamps that step back, and CJK cues are often one word
  // each), so a repeated start gets a counter to stay unique.
  let lines = $derived.by(() => {
    const seen = new Map<string, number>();
    const out: Line[] = [];
    for (const cue of cues) {
      const line = toLine(cue);
      if (!line) continue;
      const count = seen.get(line.key) ?? 0;
      seen.set(line.key, count + 1);
      if (count > 0) line.key = `${line.key}#${count}`;
      out.push(line);
    }
    return out;
  });

  let originals = $derived(
    originalCues
      .map((c) => ({ start: c.start, end: c.end, text: cleanText(c.text) }))
      .filter((c) => c.text),
  );

  function originalFor(line: Line): string | null {
    const match = originals.find((o) => o.start < line.end && o.end > line.start);
    return match && match.text !== line.text ? match.text : null;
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

  let now = $state(0);

  onMount(() => {
    let frame = 0;
    const tick = () => {
      const t = getTime();
      if (Math.abs(t - now) > 0.008) now = t;
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  });

  type Role = "prev" | "current" | "next";
  type Item =
    | { kind: "line"; key: string; role: Role; line: Line }
    | { kind: "dots"; key: string; progress: number | null }
    | { kind: "status"; key: string; text: string };

  let items = $derived.by((): Item[] => {
    const t = now + LEAD_SECS;
    const i = lineIndexAt(t);
    const at = i >= 0 ? lines[i] : null;
    const current = at && now < at.end + HOLD_SECS ? i : -1;
    const out: Item[] = [];

    if (current >= 0) {
      const prev = lines[current - 1];
      if (prev && now - prev.end < 12) out.push({ kind: "line", key: prev.key, role: "prev", line: prev });
      out.push({ kind: "line", key: lines[current].key, role: "current", line: lines[current] });
      const next = lines[current + 1];
      if (next && next.start - now < PREVIEW_SECS) {
        out.push({ kind: "line", key: next.key, role: "next", line: next });
      }
      return out;
    }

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

  // 0 before the word is sung, 1 once it has been.
  function wordProgress(word: Word, role: Role): number {
    if (role === "prev") return 1;
    if (role === "next") return 0;
    const len = Math.max(0.16, word.end - word.start);
    return Math.min(1, Math.max(0, (now + LEAD_SECS - word.start) / len));
  }

  // Rows fade and focus in, and blur away as they leave.
  function rowFade(_node: Element, { rise = 1 }: { rise?: number } = {}) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return { duration: 300, css: (t: number) => `opacity: ${t};` };
    }
    return {
      duration: 650,
      css: (t: number, u: number) =>
        `opacity: ${t}; filter: blur(${u * 10}px); translate: 0 ${u * 28 * rise}px;`,
    };
  }
</script>

<div class="lyrics" aria-live="polite">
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
            <span class="word" style="--p: {wordProgress(word, item.role)}">{word.text}</span>{" "}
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
      transform 0.8s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.8s ease,
      filter 0.8s ease;
    will-change: transform, opacity;
  }

  .row-prev {
    opacity: 0.32;
    filter: blur(1.5px);
  }

  .row-next {
    opacity: 0.9;
    filter: blur(0.6px);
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
  }

  /* The line being sung breathes with the bass. */
  .row-current .line {
    transform: scale(calc(1 + var(--beat, 0) * 0.035));
    transform-origin: 50% 50%;
  }

  .word {
    display: inline-block;
    opacity: calc(0.26 + 0.74 * var(--p));
    transform: translateY(calc((1 - var(--p)) * 0.1em));
    text-shadow:
      0 2px 18px rgba(0, 0, 0, 0.55),
      0 0 calc(var(--p) * (14px + var(--beat, 0) * 26px))
        hsla(var(--hue, 210), 95%, 66%, calc(var(--p) * 0.7));
  }

  .row-prev .word,
  .row-next .word {
    text-shadow: 0 2px 18px rgba(0, 0, 0, 0.55);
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
    transform: scale(calc(0.8 + 0.35 * var(--p) + var(--beat, 0) * 0.25));
    box-shadow: 0 0 calc(var(--p) * 18px) hsla(var(--hue, 210), 95%, 66%, calc(var(--p) * 0.8));
    transition: opacity 0.2s linear;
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
    .row-current .line,
    .word {
      transform: none;
    }
    .status,
    .dots.waiting .dot {
      animation: none;
    }
  }
</style>
