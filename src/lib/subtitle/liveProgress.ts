// Progress shown in the live subtitle placeholder while it waits for a chunk.

// Payload of "live-subtitle-chunk-start" from src-tauri/src/live_subtitles.rs: the worker
// started making subtitles for the audio from `start` to `end` (seconds).
export interface LiveSubtitleChunkStart {
  session_id: number;
  start: number;
  end: number;
  // How long the chunk is expected to take, from how long the last ones took; null
  // until one has been timed.
  expected_ms: number | null;
}

// The chunk the worker is on, with when the player heard of it (performance.now()).
export interface LiveChunkWork {
  start: number;
  end: number;
  expectedMs: number | null;
  startedAt: number;
}

// Whether the chunk holds the moment `at` (seconds), so its subtitles are the ones the
// viewer is waiting for.
export function chunkCovers(work: LiveChunkWork, at: number): boolean {
  return at >= work.start && at < work.end;
}

// The percent slows as it climbs and never reaches this, so a chunk slower than expected
// keeps creeping up instead of stopping at a number.
const PERCENT_CEILING = 95;
// How fast it climbs: 80% at the expected time, 89% at one and a half times it, 94% from
// three times it.
const PERCENT_RATE = 1.85;

// How far along the chunk is at `now`, as a whole percent, or null without an estimate.
// An estimate from earlier chunks, not measured progress: chunk times vary a lot, so the
// count eases off towards the end rather than promising when it will be done. The
// placeholder goes away when the subtitles arrive.
export function chunkPercent(work: LiveChunkWork, now: number): number | null {
  if (work.expectedMs === null || work.expectedMs <= 0) return null;
  const share = Math.max(0, (now - work.startedAt) / work.expectedMs);
  const percent = Math.floor(PERCENT_CEILING * (1 - Math.exp(-PERCENT_RATE * share)));
  // Very late, the curve rounds up to the ceiling itself.
  return Math.min(PERCENT_CEILING - 1, percent);
}

// "Generating subtitles..." without a percent, "Generating subtitles 46%" with one.
export function withPercent(text: string, percent: number | null): string {
  return percent === null ? `${text}...` : `${text} ${percent}%`;
}
