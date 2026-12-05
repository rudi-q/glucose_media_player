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

// How far along the chunk is at `now`, as a whole percent, or null without an estimate.
// Stops at 99: a chunk that takes longer than expected is not done until its subtitles
// arrive, and then the placeholder goes away.
export function chunkPercent(work: LiveChunkWork, now: number): number | null {
  if (work.expectedMs === null || work.expectedMs <= 0) return null;
  const percent = Math.floor(((now - work.startedAt) / work.expectedMs) * 100);
  return Math.min(99, Math.max(0, percent));
}

// "Generating subtitles..." without a percent, "Generating subtitles 46%" with one.
export function withPercent(text: string, percent: number | null): string {
  return percent === null ? `${text}...` : `${text} ${percent}%`;
}
