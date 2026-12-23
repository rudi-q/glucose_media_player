// Plans how lyrics prepared for a whole song are made without trying the listener's
// patience: which speech model to use and how long the song has to wait before it can
// play with its lyrics staying ahead of it all the way to the end.
//
// The worker transcribes from where the lyrics start to be missing through to the end of
// the song. A song does not need all of its lyrics before it starts: it only has to start
// late enough that the worker is never overtaken. When the worker is faster than the song,
// that is a few seconds; when it is slower, the song waits for the difference.

import type { CoveredRange } from './liveSubtitles';

// The worker reads WINDOW_SECS (20 s) of audio at a time (src-tauri/src/live_subtitles.rs)
// and transcribes it, then cuts at the quietest moment of its last CUT_SEARCH_SECS (3 s)
// and goes back to the start of a line the cut runs through, so a chunk can end well
// short of 20 s. A chunk is planned as the work of a whole window that gets only
// CHUNK_ADVANCE_SECS further; together that keeps a margin (about a quarter) on top of
// the measured speed. The last stretch of a song, up to a window, is one chunk.
const CHUNK_WORK_SECS = 20;
const CHUNK_ADVANCE_SECS = 16;
// Transcription times vary from chunk to chunk; plan as if it were this much slower.
const SAFETY = 1.05;
// And keep this much in hand (seconds), so a slow chunk near the start does not stop the song.
const MARGIN_SECS = 1;

// How long the listener said they are willing to wait for lyrics, in seconds; null means
// as long as it takes (the most accurate model whatever the wait).
export type Patience = number | null;
export const PATIENCE_OPTIONS: { secs: Patience; label: string }[] = [
  { secs: 10, label: '10s' },
  { secs: 30, label: '30s' },
  { secs: 60, label: '1 min' },
  { secs: null, label: 'Any' },
];
export const DEFAULT_PATIENCE: Patience = 30;

export function parsePatience(raw: string | null): Patience | undefined {
  if (raw === null) return undefined;
  if (raw === 'any') return null;
  const secs = Number(raw);
  return PATIENCE_OPTIONS.some((o) => o.secs === secs) ? secs : undefined;
}

export function formatPatience(patience: Patience): string {
  return patience === null ? 'any' : String(patience);
}

// Measured speed of a model on this computer.
export interface SpeedRecord {
  // Seconds of audio transcribed per second of work.
  x: number;
  // Time from asking for a session to its first chunk starting (model load included), ms.
  startMs: number;
}
export type SpeedTable = Record<string, SpeedRecord>;

// Work per second of audio relative to tiny, for models not measured yet: their speed is
// scaled from one that is. Rough, and only used until the model has run once.
const MODEL_COST: Record<string, number> = {
  tiny: 1,
  base: 2,
  'small-q5_1': 5,
  small: 6,
  'large-v3-turbo': 24,
};
const DEFAULT_COST = 6;
// Without any measurement: small is assumed to run this many times faster than the song.
const SMALL_PRIOR_X = 4;
const PRIOR_START_MS: Record<string, number> = {
  tiny: 800,
  base: 1200,
  'small-q5_1': 2000,
  small: 2500,
  'large-v3-turbo': 6000,
};
// Weight of a new measurement against the ones before.
const LEARN_RATE = 0.35;

function cost(model: string): number {
  return MODEL_COST[model] ?? DEFAULT_COST;
}

// How fast `model` runs here: measured if it has run, else scaled from a model that has
// (or from a guess for small), adjusted by how much more work one model does than another.
export function estimateSpeed(model: string, table: SpeedTable): { x: number; startSecs: number } {
  const own = table[model];
  if (own) return { x: own.x, startSecs: own.startMs / 1000 };
  const known = Object.entries(table).find(([label]) => label in MODEL_COST);
  const x = known ? (known[1].x * cost(known[0])) / cost(model) : (SMALL_PRIOR_X * cost('small')) / cost(model);
  return { x, startSecs: (PRIOR_START_MS[model] ?? 2500) / 1000 };
}

function learn(old: number | undefined, value: number): number {
  return old === undefined ? value : old + LEARN_RATE * (value - old);
}

// A chunk of `audioSecs` took `wallMs` with `model`.
export function recordChunk(table: SpeedTable, model: string, audioSecs: number, wallMs: number): SpeedTable {
  if (!model || audioSecs <= 0.5 || wallMs <= 0) return table;
  const x = audioSecs / (wallMs / 1000);
  const old = table[model];
  return {
    ...table,
    [model]: { x: learn(old?.x, x), startMs: old?.startMs ?? PRIOR_START_MS[model] ?? 2500 },
  };
}

// A session with `model` took `ms` to start its first chunk.
export function recordStartup(table: SpeedTable, model: string, ms: number): SpeedTable {
  if (!model || ms <= 0) return table;
  const old = table[model];
  if (!old) return table; // Kept with the first chunk's speed, which always follows.
  return { ...table, [model]: { ...old, startMs: learn(old.startMs, ms) } };
}

export function parseSpeedTable(raw: string | null): SpeedTable {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: SpeedTable = {};
    for (const [label, rec] of Object.entries(parsed as Record<string, unknown>)) {
      const r = rec as Partial<SpeedRecord> | null;
      if (r && Number.isFinite(r.x) && r.x! > 0 && Number.isFinite(r.startMs) && r.startMs! >= 0) {
        out[label] = { x: r.x!, startMs: r.startMs! };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface WaitInput {
  duration: number;
  // Where the song plays from once it starts.
  playhead: number;
  // Where the worker's next chunk starts (or the worker will start).
  from: number;
  ranges: CoveredRange[];
  // Seconds of audio per second of work.
  x: number;
  // Seconds before the worker's next chunk is under way (loading the model, say).
  startSecs: number;
  // The chunk the worker is part way through, if any: `from` is then where it ends.
  inProgress?: { start: number; end: number; elapsedSecs: number } | null;
}

// A worker restarting past a cached stretch: FFmpeg starts again (the model stays loaded).
const RESTART_SECS = 0.5;

// When the worker will have the lyrics of each stretch of audio. It works in chunks (see
// CHUNK_WORK_SECS), transcribing a chunk whole even where part of it is cached already, and
// skips a cached stretch only once a chunk ends inside it (handleLiveChunk in the audio
// player restarts it past that stretch).
function workerSchedule(input: WaitInput): { start: number; end: number; ready: number }[] {
  const { duration, from, ranges, x, startSecs, inProgress } = input;
  const out: { start: number; end: number; ready: number }[] = [];
  let pos = from;
  let t = startSecs;
  if (inProgress) {
    const left = Math.max(0, (SAFETY * (inProgress.end - inProgress.start)) / x - inProgress.elapsedSecs);
    t = left;
    out.push({ start: inProgress.start, end: inProgress.end, ready: t });
  }
  while (pos < duration - 0.01) {
    const cached = ranges.find(([s, e]) => pos >= s && pos < e);
    if (cached) {
      pos = cached[1];
      t += RESTART_SECS;
      continue;
    }
    const last = duration - pos <= CHUNK_WORK_SECS;
    const end = last ? duration : pos + CHUNK_ADVANCE_SECS;
    t += (SAFETY * (last ? duration - pos : CHUNK_WORK_SECS)) / x;
    out.push({ start: pos, end, ready: t });
    pos = end;
  }
  return out;
}

// The first moment from `time` on that is not transcribed.
function firstMissing(ranges: CoveredRange[], time: number): number {
  let t = time;
  for (;;) {
    const range = ranges.find(([s, e]) => t >= s && t < e);
    if (!range) return t;
    t = range[1];
  }
}

// How long the song has to wait (seconds) before it can play from `playhead` to the end
// without overtaking its lyrics. 0 when it can play now.
export function projectedWait(input: WaitInput): number {
  const { duration, playhead, ranges, x } = input;
  if (!(duration > 0) || !(x > 0)) return Infinity;
  const end = duration - 0.5;
  const chunks = workerSchedule(input);
  // The lyrics of a chunk all arrive together, so within it the song is closest to
  // overtaking at the first moment still missing. The wait covers the worst of those.
  let wait = 0;
  let missing = firstMissing(ranges, playhead);
  for (const chunk of chunks) {
    if (missing >= end) break;
    if (chunk.end <= missing) continue;
    if (chunk.start > missing) return Infinity; // Nothing will transcribe it.
    wait = Math.max(wait, chunk.ready - (missing - playhead));
    missing = firstMissing(ranges, chunk.end);
  }
  if (missing < end) return Infinity;
  return wait > 0 ? wait + MARGIN_SECS : 0;
}

export interface Plan {
  model: string;
  // Expected wait before the song plays, seconds.
  wait: number;
}

// The most accurate of `models` (most accurate first) whose wait fits `patience`; when
// none does, the one with the shortest wait. Null without models or a known duration.
export function planModel(input: {
  models: string[];
  patience: Patience;
  duration: number;
  playhead: number;
  from: number;
  ranges: CoveredRange[];
  table: SpeedTable;
  // The model already loaded, if any: it needs no loading time.
  loaded?: string;
}): Plan | null {
  const { models, patience, table, loaded } = input;
  if (models.length === 0 || !(input.duration > 0)) return null;
  const plans = models.map((model) => {
    const speed = estimateSpeed(model, table);
    const startSecs = model === loaded ? Math.min(speed.startSecs, 0.5) : speed.startSecs;
    return { model, wait: projectedWait({ ...input, x: speed.x, startSecs }) };
  });
  if (patience === null) return plans[0];
  return plans.find((p) => p.wait <= patience) ?? plans.reduce((a, b) => (b.wait < a.wait ? b : a));
}

// Whole-song models, most accurate first (WHOLE_FILE_MODELS in live_subtitles.rs).
const ACCURACY_ORDER = ['large-v3-turbo', 'small', 'small-q5_1', 'base', 'tiny'];

// Lower is more accurate; unknown models come last.
export function accuracyRank(model: string): number {
  const i = ACCURACY_ORDER.indexOf(model);
  return i < 0 ? ACCURACY_ORDER.length : i;
}

// A plain word for how good a model's lyrics are, for the listener.
export function qualityLabel(model: string): string {
  if (model.startsWith('large')) return 'Best quality';
  if (model.startsWith('small')) return 'Good quality';
  if (model === 'base') return 'Basic quality';
  return 'Rough quality';
}

// "now", "~8s", "~2 min"
export function formatWait(secs: number): string {
  if (!Number.isFinite(secs)) return 'a while';
  if (secs < 1) return 'now';
  if (secs < 90) return `~${Math.ceil(secs)}s`;
  return `~${Math.round(secs / 60)} min`;
}
