import type { VttCue } from '$lib/subtitle/vttParser';

// Event payloads emitted by src-tauri/src/live_subtitles.rs.
export interface LiveSubtitleChunk {
  session_id: number;
  covered_start: number;
  covered_end: number;
  cues: VttCue[];
  // The untranslated cues when `cues` are a translation, else empty.
  original_cues: VttCue[];
  // Every word with Whisper's timing, in the spoken language (for word-by-word lyrics).
  words?: VttCue[];
}

export interface LiveSubtitleStatus {
  session_id: number;
  state: 'loading' | 'running' | 'paused' | 'done' | 'error';
  // What is loading, the error, or for "running" a notice such as a missing translation.
  message: string;
}

export interface LiveSessionInfo {
  session_id: number;
  model: string;
}

// Numbers live subtitle starts and stops (see start_live_subtitles in live_subtitles.rs).
// One counter for the whole window, so the numbers keep rising when the player is opened
// again, whatever the clock does; it starts from the time so that a reloaded window
// continues above the numbers of the one before.
let lastLiveRequest = Date.now();

export function nextLiveRequest(): number {
  return ++lastLiveRequest;
}

// After a start was refused as superseded by `highest` (a number from before a window
// reload, when the clock has since stepped back), later requests continue above it.
export function skipLiveRequestsTo(highest: number) {
  lastLiveRequest = Math.max(lastLiveRequest, highest);
}

// The backend's number in a "superseded:<n>" error, or null for any other error.
export function supersededBy(err: unknown): number | null {
  const match = /^superseded:(\d+)$/.exec(String(err));
  return match ? Number(match[1]) : null;
}

// A processed span of the timeline, [start, end) in seconds.
export type CoveredRange = [number, number];

// Identifies a live cache file: one per video, audio track, language and translation.
export interface LiveCacheKey {
  videoPath: string;
  audioStreamIndex: number | null;
  language: string;
  // Language code subtitles are translated into (see LiveTranslate), else null.
  translateTo: string | null;
}

// Returned by load_live_cache in src-tauri/src/live_cache.rs.
export interface LiveCacheData {
  model: string;
  ranges: CoveredRange[];
  cues: VttCue[];
  original_cues: VttCue[];
  // Word timings; empty in caches written before they were kept, or by the video player.
  words?: VttCue[];
}

// Gaps up to this size between ranges are treated as contiguous, so float rounding
// at chunk boundaries does not leave hairline holes.
const MERGE_EPSILON = 0.05;

export function addRange(ranges: CoveredRange[], start: number, end: number): CoveredRange[] {
  const sorted = [...ranges, [start, end] as CoveredRange].sort((a, b) => a[0] - b[0]);
  const merged: CoveredRange[] = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + MERGE_EPSILON) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

export function findRange(ranges: CoveredRange[], time: number): CoveredRange | undefined {
  return ranges.find(([s, e]) => time >= s && time < e);
}

// Replaces any cues inside [start, end) with the new ones, keeping the list sorted.
export function mergeCues(cues: VttCue[], incoming: VttCue[], start: number, end: number): VttCue[] {
  const kept = cues.filter((c) => c.start < start || c.start >= end);
  return [...kept, ...incoming].sort((a, b) => a.start - b.start);
}
