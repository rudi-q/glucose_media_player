import { describe, expect, it } from 'vitest';
import {
  estimateSpeed,
  formatWait,
  parsePatience,
  parseSpeedTable,
  planModel,
  projectedWait,
  recordChunk,
  recordStartup,
} from './lyricsPlan';

const MODELS = ['large-v3-turbo', 'small', 'base'];

describe('projectedWait', () => {
  const base = { duration: 240, playhead: 0, from: 0, ranges: [] as [number, number][], startSecs: 0 };

  it('is near zero when the worker is much faster than the song', () => {
    // First chunk: 20 s of audio at 10x is 2 s, with the safety margin a little more.
    const wait = projectedWait({ ...base, x: 10 });
    expect(wait).toBeGreaterThan(2);
    expect(wait).toBeLessThan(5);
  });

  it('waits for the difference when the worker is slower than the song', () => {
    // 240 s at 0.5x takes 480 s, planned with a margin; the song lasts 240 s.
    const wait = projectedWait({ ...base, x: 0.5 });
    expect(wait).toBeGreaterThan(240);
    expect(wait).toBeLessThan(420);
  });

  it('is zero when everything is transcribed', () => {
    expect(projectedWait({ ...base, x: 0.5, ranges: [[0, 240]] })).toBe(0);
  });

  it('counts the loading time', () => {
    expect(projectedWait({ ...base, x: 10, startSecs: 5 })).toBeGreaterThan(projectedWait({ ...base, x: 10 }) + 4.9);
  });

  it('counts whole chunks the worker transcribes before it can skip cached lyrics', () => {
    // The worker does a whole 20 s window before skipping past 25-240:
    // 6 + 1.05 * 20 / 0.5 = 48 s, not just the 5 s gap.
    const wait = projectedWait({ ...base, x: 0.5, startSecs: 6, playhead: 20, from: 20, ranges: [[0, 20], [25, 240]] });
    expect(wait).toBeGreaterThan(48);
    expect(wait).toBeLessThan(50);
    // So a faster model that only just covers the gap does not fit 30 s either.
    expect(projectedWait({ ...base, x: 0.8, startSecs: 6, playhead: 20, from: 20, ranges: [[0, 20], [25, 240]] })).toBeGreaterThan(30);
  });

  it('plans chunks short, since the worker can cut one before 20 s', () => {
    // 18 s to the cached part takes two chunks, not one: about 69 s, over a minute.
    const wait = projectedWait({ ...base, x: 0.45, startSecs: 6, playhead: 20, from: 20, ranges: [[0, 20], [38, 240]] });
    expect(wait).toBeGreaterThan(60);
  });

  it('waits for the chunk under way even when its time is up', () => {
    const inProgress = { start: 100, end: 120, elapsedSecs: 60 };
    const wait = projectedWait({
      ...base,
      x: 2,
      playhead: 101,
      from: 120,
      ranges: [[0, 100], [110, 240]],
      inProgress,
    });
    // Due now by the estimate, so the song may play: the player also checks that the
    // lyrics at the playhead have arrived before it does.
    expect(wait).toBe(0);
    expect(projectedWait({ ...base, x: 2, playhead: 101, from: 120, ranges: [[0, 100], [110, 240]], inProgress: { ...inProgress, elapsedSecs: 5 } })).toBeGreaterThan(5);
  });

  it('is never ready where nothing will transcribe', () => {
    expect(projectedWait({ ...base, x: 4, playhead: 10, from: 50 })).toBe(Infinity);
  });

  it('is never ready without a duration or speed', () => {
    expect(projectedWait({ ...base, duration: 0, x: 4 })).toBe(Infinity);
    expect(projectedWait({ ...base, x: 0 })).toBe(Infinity);
  });
});

describe('estimateSpeed', () => {
  it('uses a guess for small until something is measured', () => {
    expect(estimateSpeed('small', {}).x).toBe(4);
    expect(estimateSpeed('large-v3-turbo', {}).x).toBe(1);
  });

  it('scales from a measured model', () => {
    const table = { small: { x: 8, startMs: 1000 } };
    expect(estimateSpeed('small', table)).toEqual({ x: 8, startSecs: 1 });
    expect(estimateSpeed('large-v3-turbo', table).x).toBe(2);
  });
});

describe('recordChunk and recordStartup', () => {
  it('learns a speed and moves towards new measurements', () => {
    let t = recordChunk({}, 'small', 20, 5000);
    expect(t.small.x).toBe(4);
    t = recordChunk(t, 'small', 20, 2500);
    expect(t.small.x).toBeGreaterThan(4);
    expect(t.small.x).toBeLessThan(8);
    t = recordStartup(t, 'small', 4000);
    expect(t.small.startMs).toBeGreaterThan(2500);
  });

  it('ignores chunks too short to time', () => {
    expect(recordChunk({}, 'small', 0.2, 100)).toEqual({});
  });
});

describe('planModel', () => {
  const song = { duration: 240, playhead: 0, from: 0, ranges: [] as [number, number][] };
  // large plays at 0.6x, small at 6x, base at 15x here.
  const table = {
    'large-v3-turbo': { x: 0.6, startMs: 5000 },
    small: { x: 6, startMs: 1500 },
    base: { x: 15, startMs: 800 },
  };

  it('takes the most accurate model with no limit', () => {
    expect(planModel({ ...song, models: MODELS, patience: null, table })?.model).toBe('large-v3-turbo');
  });

  it('drops to a faster model when the best would take too long', () => {
    const plan = planModel({ ...song, models: MODELS, patience: 30, table })!;
    expect(plan.model).toBe('small');
    expect(plan.wait).toBeLessThanOrEqual(30);
  });

  it('takes the fastest when nothing fits', () => {
    const slow = { ...table, small: { x: 0.5, startMs: 1500 }, base: { x: 0.9, startMs: 800 } };
    expect(planModel({ ...song, models: MODELS, patience: 10, table: slow })?.model).toBe('base');
  });

  it('keeps the best model when the song is already mostly transcribed', () => {
    const plan = planModel({ ...song, ranges: [[0, 230]], from: 230, models: MODELS, patience: 30, table })!;
    expect(plan.model).toBe('large-v3-turbo');
  });

  it('needs models and a duration', () => {
    expect(planModel({ ...song, models: [], patience: 30, table })).toBeNull();
    expect(planModel({ ...song, duration: 0, models: MODELS, patience: 30, table })).toBeNull();
  });
});

describe('parsing', () => {
  it('reads patience', () => {
    expect(parsePatience(null)).toBeUndefined();
    expect(parsePatience('any')).toBeNull();
    expect(parsePatience('30')).toBe(30);
    expect(parsePatience('31')).toBeUndefined();
  });

  it('reads a speed table and drops bad entries', () => {
    expect(parseSpeedTable('{"small":{"x":4,"startMs":900},"bad":{"x":-1,"startMs":0}}')).toEqual({
      small: { x: 4, startMs: 900 },
    });
    expect(parseSpeedTable('nope')).toEqual({});
  });

  it('formats waits', () => {
    expect(formatWait(0.2)).toBe('now');
    expect(formatWait(7.2)).toBe('~8s');
    expect(formatWait(150)).toBe('~3 min');
  });
});
