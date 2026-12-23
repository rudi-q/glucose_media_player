<script lang="ts">
  import { readStorage } from "$lib/utils/storage";
  import { onMount, onDestroy, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { convertFileSrc } from '@tauri-apps/api/core';
  import { invoke } from '@tauri-apps/api/core';
  import { listen, type UnlistenFn } from '@tauri-apps/api/event';
  import { appSettings } from '$lib/stores/appStore';
  import { watchProgressStore } from '$lib/stores/watchProgressStore';
  import { createFadedMediaPlayback } from '$lib/utils/fadedMediaPlayback';
  import { getFadeDurationMs } from '$lib/utils/playerPreferences';
  import { formatDuration } from '$lib/utils/time';
  import { X, Minus, Maximize, Minimize, Minimize2, Play, Pause, Volume1, Volume2, VolumeX, Home, MicVocal, Check } from 'lucide-svelte';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { setWindowTitle } from '$lib/utils/windowTitle';
  import {
    enterBorderlessFullscreen,
    exitBorderlessFullscreen,
  } from '$lib/utils/windowChrome';
  import {
    createPipWindowSettler,
    enterNativePipWindow,
    exitNativePipWindow,
    resetPipBodyBackground,
    savePipWindowLayout,
  } from '$lib/utils/pipWindow';
  import PipWindowFrame from '$lib/components/PipWindowFrame.svelte';
  import LyricsOverlay from '$lib/subtitle/LyricsOverlay.svelte';
  import type { VttCue } from '$lib/subtitle/vttParser';
  import {
    addRange,
    findRange,
    mergeCues,
    nextLiveRequest,
    skipLiveRequestsTo,
    supersededBy,
    type CoveredRange,
    type LiveCacheData,
    type LiveCacheKey,
    type LiveSessionInfo,
    type LiveSubtitleChunk,
    type LiveSubtitleStatus,
  } from '$lib/subtitle/liveSubtitles';
  import {
    getLiveDualSubtitles,
    getLiveTranslate,
    LIVE_DUAL_SUBTITLES_KEY,
    LIVE_TRANSLATE_KEY,
  } from '$lib/utils/playerPreferences';
  import { writeStorage } from '$lib/utils/storage';
  import type { LiveSubtitleChunkStart } from '$lib/subtitle/liveProgress';
  import {
    accuracyRank,
    DEFAULT_PATIENCE,
    estimateSpeed,
    formatPatience,
    formatWait,
    parsePatience,
    parseSpeedTable,
    PATIENCE_OPTIONS,
    planModel,
    projectedWait,
    qualityLabel,
    recordChunk,
    recordStartup,
    type Patience,
    type SpeedTable,
  } from '$lib/subtitle/lyricsPlan';

  let { data } = $props();
  const audioPath: string = $derived(data.audioPath);
  const fileName = $derived(audioPath.split(/[\\/]/).pop() ?? audioPath);
  const displayName = $derived(fileName.replace(/\.[^.]+$/, ''));

  $effect(() => { setWindowTitle(displayName); });

  // DOM refs
  let audioEl: HTMLAudioElement;
  let canvas: HTMLCanvasElement;

  // Web Audio API
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let gainNode: GainNode | null = null;
  let sourceConnected = false;

  // Visualizer state
  let animId: number;
  let smoothed: Float32Array = new Float32Array(512);
  let freqData = new Uint8Array(new ArrayBuffer(0));
  let waveData = new Uint8Array(new ArrayBuffer(0));

  // Cinematic Engine State
  let bassEnergy = 0;
  let midEnergy = 0;
  let trebleEnergy = 0;
  // Slow average of the bass, so a kick shows as the bass rising above it.
  let bassFloor = 0;
  let globalRotation = 0;
  let pumpScale = 1;
  let hueOffset = 210;
  let idleClock = 0;

  type Particle = { angle: number; radius: number; speed: number; length: number; life: number; maxLife: number; hue: number; alpha: number; thickness: number; };
  const MAX_PARTICLES = 200; // Optimized count
  let particles: Particle[] = [];

  // Playback state
  let isPlaying = $state(false);
  let currentTime = $state(0);
  let duration = $state(0);
  let isScrubbing = $state(false);
  let scrubValue = $state(0);

  // Volume (persisted via appSettings store)
  let volume = $state($appSettings.volume ?? 1);
  let isMuted = $state($appSettings.isMuted ?? false);
  let showVolumeMenu = $state(false);

  // Progress autosave
  let progressSaveInterval: ReturnType<typeof setInterval>;
  let pendingRestoreTime: number | null = null;
  let progressRestorePromise: Promise<void> = Promise.resolve();
  let currentLoadId = 0;

  // UI
  let showCloseBtn = $state(false);
  let hideCloseBtnTimer: ReturnType<typeof setTimeout>;
  let controlsVisible = $state(true);
  let hideControlsTimer: ReturnType<typeof setTimeout>;
  let controlsEl: HTMLElement;
  let volumeMenuAutoTimer: ReturnType<typeof setTimeout>;
  let previousAudioPath = '';

  // ── Live lyrics ─────────────────────────────────────────────────────────────
  // The video player's live subtitles, shown lyric-video style (LyricsOverlay). The
  // same backend worker transcribes ahead of the playhead and the same cache keeps what
  // it wrote, so a song plays back with its lyrics at once the second time.

  // Whether the viewer wants lyrics; remembered, so the next song starts with them.
  const LYRICS_KEY = 'glucose_audio_lyrics';
  let lyricsOn = $state(false);
  // How lyrics keep up with the song, like the video player's live subtitle options:
  // "live" plays at once and the lyrics catch up, "wait" pauses the song where its lyrics
  // are not ready yet, "whole" prepares the lyrics of the whole song before it plays.
  type LyricsMode = 'live' | 'wait' | 'whole';
  const LYRICS_MODE_KEY = 'glucose_audio_lyrics_mode';
  const LYRICS_MODES: { id: LyricsMode; label: string; detail: string }[] = [
    { id: 'live', label: 'Live', detail: 'Plays now, lyrics catch up' },
    { id: 'wait', label: 'Live, wait if behind', detail: 'Pauses when lyrics fall behind' },
    { id: 'whole', label: 'Whole song first', detail: 'Best lyrics that fit your wait' },
  ];
  function readLyricsMode(): LyricsMode {
    const raw = readStorage(LYRICS_MODE_KEY);
    return raw === 'wait' || raw === 'whole' ? raw : 'live';
  }
  let lyricsMode = $state<LyricsMode>(readLyricsMode());
  let showLyricsMenu = $state(false);
  let lyricsButton: HTMLButtonElement | undefined = $state();
  // Installed models whole-song lyrics can use, most accurate first (from the last check).
  let wholeSongModels = $state.raw<string[]>([]);
  // How long the listener is willing to wait for whole-song lyrics before the song plays
  // (seconds, null for any wait); undefined until they have been asked.
  const LYRICS_PATIENCE_KEY = 'glucose_audio_lyrics_patience';
  let lyricsPatience = $state<Patience | undefined>(parsePatience(readStorage(LYRICS_PATIENCE_KEY)));
  // The lyrics menu asks how long the listener will wait, before whole-song mode starts.
  let askLyricsPatience = $state(false);
  // How fast each model runs on this computer, learnt from every chunk (lyricsPlan.ts).
  const LYRICS_SPEED_KEY = 'glucose_lyrics_speed';
  let lyricsSpeeds = $state.raw<SpeedTable>(parseSpeedTable(readStorage(LYRICS_SPEED_KEY)));
  // The model planned for whole-song lyrics, the one the worker runs, and the one known to
  // be loaded (a session with it has started a chunk), which needs no loading time.
  let plannedModel = '';
  let workerModel = '';
  let loadedModel = '';
  // Timing of the worker's chunks, for learning its speed and counting down a wait.
  let sessionAskedAt = 0;
  let sessionStarted = false;
  let chunkStartedAt = 0;
  let chunkStart = 0;
  let chunkEnd = 0;
  let sessionStartupMs = 0;
  // While the song waits for whole-song lyrics: seconds left (shown, eased), and progress.
  let lyricsWaitLeft = $state<number | null>(null);
  let lyricsWaitProgress = $state(0);
  // True while the player has paused the song itself to wait for lyrics; only then does
  // it resume it, so a pause the listener made is never undone.
  let lyricsHold = $state(false);
  // Play pressed during a wait: don't wait for these lyrics after all.
  let lyricsHoldOverride = false;
  // Lyrics are being turned back on from the last song (the model check is pending);
  // in whole-song mode the song waits for that rather than starting.
  let lyricsRestorePending = false;
  // A switch to this mode still waiting on its model check, if any.
  let pendingLyricsMode: LyricsMode | null = null;
  let lyricsLayer = $state<HTMLElement | null>(null);
  let liveCues = $state<VttCue[]>([]);
  let liveOriginalCues = $state<VttCue[]>([]);
  let liveWords = $state<VttCue[]>([]);
  // Kick strength for the lyrics' pulse, written by the visualizer each frame.
  let lyricsBeat = 0;
  let lyricsHue = -1;
  let liveRanges = $state<CoveredRange[]>([]);
  let liveState = $state<LiveSubtitleStatus['state'] | null>(null);
  let liveError = $state<string | null>(null);
  let liveLoadingMessage = $state('');
  // A short message that fades on its own, such as "no speech model installed".
  let lyricsNotice = $state<string | null>(null);
  let lyricsNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let liveKey = $state.raw<LiveCacheKey | null>(null);
  let liveModel = '';
  // Whether the latest worker was started to prepare the whole song.
  let liveWorkerWhole = false;
  let livePreferredModel = '';
  let liveSession = 0;
  let latestLiveRequest = 0;
  let liveWorkerPos = 0;
  let liveSessionStart = $state(0);
  let liveStartWhenReady = false;
  let livePlayheadSentAt = 0;
  let liveDirty = false;
  // While whole-song lyrics are made again with a better model: how much of the song the
  // saved ones covered. They stay saved until the new ones cover as much, so stopping
  // part way never leaves a shorter transcript in their place.
  let upgradeFloor = 0;
  let liveSaveTimer: ReturnType<typeof setTimeout> | null = null;
  // Whether this player ever started a session, so closing it releases the model.
  let liveUsed = false;
  // True while the cache loads or the start waits for the audio's position; a seek then
  // needs nothing, since the worker starts from wherever playback is.
  let liveLoading = false;
  // Bumped by every toggle and on teardown, so a toggle still waiting on the model check
  // cannot turn lyrics back on after a later toggle turned them off.
  let lyricsIntent = 0;

  function newLiveRequest(): number {
    latestLiveRequest = nextLiveRequest();
    return latestLiveRequest;
  }

  // Whether the lyrics for `time` are transcribed. A moment before the worker's start is
  // never transcribed, and the last second may have no audio, so both count as ready.
  function lyricsReadyAt(time: number): boolean {
    if (time < liveSessionStart) return true;
    return !!findRange(liveRanges, time) || (duration > 0 && duration - time < 1);
  }

  // Whether lyrics are ready from `time` for a few seconds on (or to the end), so a song
  // that paused for its lyrics does not stop again a moment after resuming.
  function lyricsReadyAhead(time: number): boolean {
    if (!lyricsReadyAt(time)) return false;
    if (time < liveSessionStart) return true;
    const range = findRange(liveRanges, time);
    return !range || range[1] >= Math.min(time + 6, duration - 1);
  }

  // Whether the whole song is transcribed. Ranges are merged, so that is one range from
  // the start to the end.
  function wholeSongReady(): boolean {
    if (liveState === 'done' && liveSessionStart <= 0.5) return true;
    const first = liveRanges[0];
    return !!first && duration > 0 && first[0] <= 0.5 && first[1] >= duration - 1;
  }

  // The song is waiting for whole-song lyrics (the countdown shows).
  let waitingWhole = $derived(lyricsOn && lyricsMode === 'whole' && lyricsHold && !liveError);

  // How long until whole-song lyrics can stay ahead of the song from where it is: the
  // worker's position and speed against the rest of the song (lyricsPlan.ts), counting
  // the time the chunk under way has had.
  function wholeSongWait(): number {
    if (!audioEl || !(duration > 0) || liveLoading) return Infinity;
    if (liveState === 'done') return lyricsReadyAt(audioEl.currentTime) ? 0 : Infinity;
    const speed = estimateSpeed(workerModel || plannedModel, lyricsSpeeds);
    const now = performance.now();
    let startSecs = 0;
    let inProgress = null;
    if (!sessionStarted) {
      const asked = sessionAskedAt ? (now - sessionAskedAt) / 1000 : 0;
      const loaded = loadedModel !== '' && loadedModel === (workerModel || plannedModel);
      startSecs = Math.max(0, (loaded ? Math.min(speed.startSecs, 1) : speed.startSecs) - asked);
    } else if (chunkStartedAt) {
      inProgress = { start: chunkStart, end: chunkEnd, elapsedSecs: (now - chunkStartedAt) / 1000 };
    }
    return projectedWait({
      duration,
      playhead: audioEl.currentTime,
      from: inProgress ? chunkEnd : liveWorkerPos,
      ranges: liveRanges,
      x: speed.x,
      startSecs,
      inProgress,
    });
  }

  // The plan for whole-song lyrics with the listener's patience: the model, and the wait.
  function planWholeSong(ranges: CoveredRange[], from: number) {
    return planModel({
      models: wholeSongModels,
      patience: lyricsPatience === undefined ? DEFAULT_PATIENCE : lyricsPatience,
      duration,
      playhead: audioEl?.currentTime ?? 0,
      from,
      ranges,
      table: lyricsSpeeds,
      loaded: loadedModel,
    });
  }

  // The plan for this song. Lyrics saved earlier by a less accurate model than the wait
  // allows are made again with it (`redo`); others are kept, and only the gaps are filled.
  function wholeSongPlan() {
    if (liveRanges.length > 0 && liveModel) {
      const fresh = planWholeSong([], 0);
      if (fresh && accuracyRank(fresh.model) < accuracyRank(liveModel)) return { plan: fresh, redo: true };
    }
    return { plan: planWholeSong(liveRanges, firstLyricsGap()), redo: false };
  }

  // What the menu says the chosen wait gets for this song: "Good quality · plays in ~6s".
  let patienceHint = $derived.by((): string | null => {
    if (!showLyricsMenu || !(lyricsOn && lyricsMode === 'whole') && !askLyricsPatience) return null;
    void lyricsSpeeds;
    const { plan } = wholeSongPlan();
    if (!plan) return null;
    return `${qualityLabel(plan.model)} · plays ${plan.wait < 1 ? 'now' : `in ${formatWait(plan.wait)}`}`;
  });

  let lyricsStatus = $derived.by((): string | null => {
    if (!lyricsOn) return null;
    if (liveError) return liveError;
    // Under the countdown ring.
    if (waitingWhole) return lyricsWaitLeft === null || lyricsWaitLeft > 0.5 ? 'Getting lyrics ready' : 'Starting';
    if (liveState === 'loading' && liveRanges.length === 0) return liveLoadingMessage || 'Loading speech model…';
    if (liveState === 'done' || lyricsReadyAt(currentTime)) return null;
    if (lyricsHold) return 'Waiting for lyrics…';
    return 'Listening for lyrics…';
  });

  // Pauses the song where the lyrics mode says to wait, and resumes it once they are
  // ready. Called whenever the playhead, the transcribed ranges or the worker change.
  function checkLyricsHold() {
    if (!audioEl) return;
    const time = audioEl.currentTime;
    let wait = false;
    if (lyricsOn && !liveError && liveState !== 'error') {
      // Whole-song lyrics: once waiting, the song starts again when the worker will stay
      // ahead of it to the end; while playing, it stops only where lyrics are missing.
      // The forecast alone never starts it: the lyrics where it is must be in.
      if (lyricsMode === 'whole') wait = lyricsHold ? wholeSongWait() > 0 || !lyricsReadyAt(time) : !lyricsReadyAt(time);
      else if (lyricsMode === 'wait' && liveState !== 'done') {
        // Once waiting, resume only with some lyrics in hand; while playing, stop only
        // where there are none.
        wait = lyricsHold ? !lyricsReadyAhead(time) : !lyricsReadyAt(time);
      }
    }
    if (!wait) {
      lyricsHoldOverride = false;
      endLyricsHold();
      return;
    }
    if (lyricsHoldOverride) return;
    if (isPlaying) {
      lyricsHold = true;
      fadedPlayback.pause().catch(() => {});
    }
  }

  function endLyricsHold() {
    if (!lyricsHold) return;
    lyricsHold = false;
    fadedPlayback.play().catch((err) => console.log('Resume after lyrics wait failed:', err));
  }

  // While the song waits for whole-song lyrics: count down, and start it once the worker
  // will stay ahead. Nothing else wakes the hold while the song is paused (no timeupdate).
  $effect(() => {
    if (!waitingWhole) {
      lyricsWaitLeft = null;
      lyricsWaitProgress = 0;
      return;
    }
    const startedAt = performance.now();
    let shown: number | null = null;
    let last = startedAt;
    const tick = () => {
      const now = performance.now();
      const wait = wholeSongWait();
      if (Number.isFinite(wait)) {
        // The count goes down with the clock, and up only when the estimate grows
        // clearly, so it does not twitch with every chunk.
        const ticking = shown === null ? wait : shown - (now - last) / 1000;
        shown = shown === null || wait > ticking + 3 ? wait : Math.max(0, Math.min(ticking, wait));
        const elapsed = (now - startedAt) / 1000;
        lyricsWaitLeft = shown;
        lyricsWaitProgress = elapsed + shown > 0 ? Math.min(1, elapsed / (elapsed + shown)) : 1;
      } else {
        lyricsWaitLeft = null;
      }
      last = now;
      checkLyricsHold();
    };
    untrack(tick);
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  });

  // Seconds of the song transcribed.
  function coveredSecs(ranges: CoveredRange[]): number {
    return ranges.reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0);
  }

  // The first moment from the start of the song that is not transcribed yet.
  function firstLyricsGap(): number {
    const first = liveRanges[0];
    return first && first[0] <= 0.5 ? first[1] : 0;
  }

  // Closes the lyrics menu. A focused menu item is about to go: focus goes back to the
  // lyrics button, so it does not fall to the page (where Escape would leave the player).
  function closeLyricsMenu() {
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest('.lyrics-menu')) {
      lyricsButton?.focus();
    }
    showLyricsMenu = false;
  }

  // A question the menu asked goes with it.
  $effect(() => {
    if (!showLyricsMenu) askLyricsPatience = false;
  });

  // Picks a mode from the lyrics menu, turning lyrics on if they were off.
  async function chooseLyricsMode(mode: LyricsMode | 'off') {
    if (mode === 'whole' && lyricsPatience === undefined) {
      // The first time: the menu stays open to ask how long the listener will wait.
      askLyricsPatience = true;
      return;
    }
    closeLyricsMenu();
    if (mode === 'off') {
      // Also cancels a turn-on still waiting on its model check.
      lyricsIntent++;
      pendingLyricsMode = null;
      lyricsRestorePending = false;
      writeStorage(LYRICS_KEY, 'false');
      if (lyricsOn) disableLyrics();
      // Also a song held while saved lyrics were being turned back on.
      endLyricsHold();
      return;
    }
    const changed = mode !== lyricsMode;
    // Picking the mode already in use changes nothing, and must not cancel work still
    // under way for it (such as a whole-song switch waiting on its model check). A
    // switch to another mode still waiting is cancelled: this pick is the later choice.
    let resume = false;
    if (!changed && lyricsOn) {
      if (pendingLyricsMode === null || pendingLyricsMode === mode) return;
      pendingLyricsMode = null;
      // That switch also cut short this mode's own setup if it was still under way
      // (Whole, then Live, then Whole again): finish it here, unless the worker
      // already prepares the whole song or a cache load will start it.
      resume = mode === 'whole' && !liveWorkerWhole && !liveLoading;
      if (!resume) {
        lyricsIntent++;
        return;
      }
    }
    // This choice owns the lyrics until a later one (another pick, Off, closing the
    // player) bumps the intent; a check still waiting then changes nothing.
    const intent = ++lyricsIntent;
    pendingLyricsMode = null;
    if (changed && lyricsOn && mode !== 'whole') {
      // The live modes need a fast model; with only the large one installed, stay in
      // whole-song mode and say so.
      pendingLyricsMode = mode;
      const live = await invoke<string | null>('live_subtitle_model').catch(() => null);
      if (intent !== lyricsIntent) return;
      pendingLyricsMode = null;
      if (live === null) {
        flashLyricsNotice('Live lyrics need a fast speech model (small). Download one in Settings.');
        return;
      }
    }
    lyricsMode = mode;
    writeStorage(LYRICS_MODE_KEY, mode);
    if (!lyricsOn) {
      await toggleLyrics();
      return;
    }
    if (!changed && !resume) return;
    lyricsHoldOverride = false;
    if (!liveKey || !audioEl) return;
    if (liveLoading) {
      // A cache still loading was checked against the old mode: load it again for this
      // one (a new key object, so the earlier load drops out).
      loadLiveSession({ ...liveKey }, audioEl.currentTime);
      return;
    }
    if (mode === 'whole') {
      // The models installed now, for the plan (see planWholeSongModel).
      wholeSongModels = await invoke<string[]>('whole_file_subtitle_models').catch(() => []);
      if (intent !== lyricsIntent || !lyricsOn || lyricsMode !== 'whole' || !liveKey || !audioEl) return;
    }
    // Whole-song mode works through to the end from the first gap; the live modes work
    // from the playhead. Restart the worker where the new mode wants it.
    startLiveWorker(audioEl.currentTime);
    checkLyricsHold();
  }

  // The listener's answer to how long they will wait for whole-song lyrics.
  function chooseLyricsPatience(secs: Patience) {
    const asked = askLyricsPatience;
    lyricsPatience = secs;
    writeStorage(LYRICS_PATIENCE_KEY, formatPatience(secs));
    askLyricsPatience = false;
    if (asked) {
      chooseLyricsMode('whole');
      return;
    }
    if (!lyricsOn || lyricsMode !== 'whole' || liveLoading || !audioEl) return;
    // Plan again; the worker restarts only for another model (or lyrics set aside).
    const ranges = liveRanges;
    const before = plannedModel;
    planWholeSongModel();
    if (liveRanges === ranges && (liveState === 'done' || (plannedModel === before && liveWorkerWhole))) return;
    lyricsHoldOverride = false;
    startLiveWorker(audioEl.currentTime);
    checkLyricsHold();
  }

  function flashLyricsNotice(message: string) {
    lyricsNotice = message;
    clearTimeout(lyricsNoticeTimer);
    lyricsNoticeTimer = setTimeout(() => { lyricsNotice = null; }, 4000);
  }

  // Whether a model the current lyrics mode can use is installed. Whole-song mode takes
  // any model, the most accurate first; the live modes need one of the fast ones.
  async function liveModelInstalled(): Promise<boolean> {
    try {
      const [live, whole] = await Promise.all([
        invoke<string | null>('live_subtitle_model'),
        invoke<string[]>('whole_file_subtitle_models'),
      ]);
      livePreferredModel = live ?? '';
      wholeSongModels = whole;
      return lyricsMode === 'whole' ? whole.length > 0 : live !== null;
    } catch (err) {
      console.log('Live model check failed:', err);
      return false;
    }
  }

  async function toggleLyrics() {
    const intent = ++lyricsIntent;
    if (lyricsOn) {
      disableLyrics();
      endLyricsHold();
      writeStorage(LYRICS_KEY, 'false');
      return;
    }
    const installed = await liveModelInstalled();
    if (intent !== lyricsIntent) return;
    if (!installed) {
      // A song held while saved lyrics were being turned back on plays after all.
      lyricsRestorePending = false;
      endLyricsHold();
      flashLyricsNotice(
        lyricsMode !== 'whole' && wholeSongModels.length > 0
          ? 'Live lyrics need a fast speech model (small). Try Whole song first, or download one in Settings.'
          : 'Lyrics need a speech model. Download one in Settings.',
      );
      return;
    }
    lyricsRestorePending = false;
    writeStorage(LYRICS_KEY, 'true');
    enableLyrics();
  }

  function enableLyrics() {
    lyricsNotice = null;
    lyricsOn = true;
    liveState = 'loading';
    liveLoadingMessage = '';
    liveError = null;
    loadLiveSession(
      {
        videoPath: audioPath,
        audioStreamIndex: null,
        language: $appSettings.subtitleLanguage,
        translateTo: getLiveTranslate(readStorage(LIVE_TRANSLATE_KEY)),
      },
      audioEl?.currentTime ?? 0,
    );
  }

  // `unload` is false when another song is opening, so the model stays loaded for it.
  function disableLyrics(unload = true) {
    if (!lyricsOn) return;
    flushLiveCache();
    lyricsOn = false;
    liveKey = null;
    liveSession = 0;
    liveCues = [];
    liveOriginalCues = [];
    liveWords = [];
    liveRanges = [];
    liveState = null;
    liveError = null;
    liveWorkerPos = 0;
    liveSessionStart = 0;
    liveStartWhenReady = false;
    liveLoading = false;
    lyricsHoldOverride = false;
    invoke('stop_live_subtitles', { unload, request: newLiveRequest() }).catch(() => {});
    if (unload) loadedModel = '';
  }

  // Switches the lyrics to `key`: restores its cache (if any), then transcribes whatever
  // is still missing from `time` onward.
  async function loadLiveSession(key: LiveCacheKey, time: number) {
    liveSession = 0;
    upgradeFloor = 0;
    liveLoading = true;
    // Nothing is known about this song's lyrics yet; the last song's "done" or error must
    // not let it start before its own are ready.
    liveState = 'loading';
    liveError = null;
    invoke('stop_live_subtitles', { unload: false, request: newLiveRequest() }).catch(() => {});
    liveKey = key;
    liveWorkerPos = 0;
    liveSessionStart = 0;
    liveCues = [];
    liveOriginalCues = [];
    liveWords = [];
    liveRanges = [];
    liveModel = '';
    liveDirty = false;
    try {
      const whole = lyricsMode === 'whole';
      if (whole) {
        wholeSongModels = await invoke<string[]>('whole_file_subtitle_models').catch(() => []);
      }
      // Whole-song mode takes lyrics from any model and judges them itself (see
      // startLiveWorker); the live modes leave out those of a weaker model than theirs.
      const cached = await invoke<LiveCacheData | null>('load_live_cache', { ...key, anyModel: whole });
      if (!lyricsOn || liveKey !== key) return;
      // A cache without word timings (written before they were kept, or by the video
      // player) is transcribed again, so the words light up when they are sung.
      if (cached && (cached.cues.length === 0 || (cached.words?.length ?? 0) > 0)) {
        liveCues = cached.cues;
        liveOriginalCues = cached.original_cues;
        liveWords = cached.words ?? [];
        liveRanges = cached.ranges;
        liveModel = cached.model;
      }
    } catch (err) {
      console.warn('Failed to load live lyrics cache:', err);
    }
    if (!lyricsOn || liveKey !== key) return;
    // Before the metadata is in, the position is 0 and about to jump to the saved one:
    // the worker starts once it is set (see onloadedmetadata).
    if (!audioEl || audioEl.readyState === 0) {
      liveStartWhenReady = true;
      return;
    }
    liveLoading = false;
    startLiveWorker(audioEl.currentTime ?? time);
  }

  // Starts the worker where lyrics are missing: after the playhead in the live modes, or
  // from the start of the song when preparing the whole song.
  function startLiveWorker(now: number) {
    if (lyricsMode === 'whole') planWholeSongModel();
    const target = lyricsMode === 'whole' ? firstLyricsGap() : (findRange(liveRanges, now)?.[1] ?? now);
    if (duration > 0 && target >= duration - 0.5) {
      // Everything from here to the end is already transcribed.
      liveWorkerPos = target;
      liveState = 'done';
      invoke('stop_live_subtitles', { unload: false, request: newLiveRequest() }).catch(() => {});
      checkLyricsHold();
      return;
    }
    startLiveAt(target);
    checkLyricsHold();
  }

  // Picks the model for whole-song lyrics: the most accurate one ready within the wait the
  // listener allows (see wholeSongPlan), setting aside lyrics it is to make again.
  function planWholeSongModel() {
    const { plan, redo } = wholeSongPlan();
    if (redo) {
      // Saved first, and kept until the better model's lyrics cover as much (see
      // flushLiveCache), so stopping before then still finds them next time.
      flushLiveCache();
      upgradeFloor = coveredSecs(liveRanges);
      liveCues = [];
      liveOriginalCues = [];
      liveWords = [];
      liveRanges = [];
      liveModel = '';
      liveDirty = false;
    }
    plannedModel = plan?.model ?? '';
  }

  async function startLiveAt(time: number, retried = false) {
    const key = liveKey;
    if (!key) return;
    sessionAskedAt = performance.now();
    sessionStarted = false;
    sessionStartupMs = 0;
    chunkStartedAt = 0;
    liveWorkerPos = time;
    liveSessionStart = time;
    liveError = null;
    if (liveState === 'done') liveState = 'running';
    const request = newLiveRequest();
    liveSession = request;
    liveUsed = true;
    liveWorkerWhole = lyricsMode === 'whole';
    try {
      const info = await invoke<LiveSessionInfo>('start_live_subtitles', {
        ...key,
        request,
        startSecs: time,
        // Preparing the whole song: no need to stay near the playhead.
        wholeFile: lyricsMode === 'whole',
        model: lyricsMode === 'whole' && plannedModel ? plannedModel : null,
      });
      if (!lyricsOn || liveKey !== key || liveSession !== info.session_id) return;
      // Lyrics kept from a less accurate model keep its name, so they are saved as what
      // they are and a later plan can still make them again with a better one.
      const keptWeaker = liveRanges.length > 0 && !!liveModel && accuracyRank(liveModel) > accuracyRank(info.model);
      if (!keptWeaker) liveModel = info.model;
      workerModel = info.model;
      invoke('update_live_subtitles_playhead', { time: audioEl?.currentTime ?? time }).catch(() => {});
    } catch (err) {
      if (request !== latestLiveRequest || !lyricsOn || liveKey !== key) return;
      const highest = supersededBy(err);
      if (highest !== null) {
        if (!retried) {
          skipLiveRequestsTo(highest);
          startLiveAt(time, true);
        }
        return;
      }
      // Without the translation model, lyrics fall back to the language that is sung.
      if (key.translateTo) {
        loadLiveSession({ ...key, translateTo: null }, time);
        return;
      }
      liveError = String(err);
      liveState = 'error';
      checkLyricsHold();
    }
  }

  function handleLiveChunkStart(chunk: LiveSubtitleChunkStart) {
    if (!lyricsOn || chunk.session_id !== liveSession) return;
    const now = performance.now();
    if (!sessionStarted) {
      sessionStarted = true;
      sessionStartupMs = sessionAskedAt ? now - sessionAskedAt : 0;
      loadedModel = workerModel;
    }
    chunkStartedAt = now;
    chunkStart = chunk.start;
    chunkEnd = chunk.end;
  }

  // Learns how fast the model ran on this chunk (and how long the session took to start),
  // for planning the next wait.
  function learnLyricsSpeed(chunk: LiveSubtitleChunk) {
    if (!chunkStartedAt || !workerModel || Math.abs(chunk.covered_start - chunkStart) > 0.5) return;
    let table = recordChunk(lyricsSpeeds, workerModel, chunk.covered_end - chunk.covered_start, performance.now() - chunkStartedAt);
    if (sessionStartupMs > 0) {
      table = recordStartup(table, workerModel, sessionStartupMs);
      sessionStartupMs = 0;
    }
    chunkStartedAt = 0;
    if (table === lyricsSpeeds) return;
    lyricsSpeeds = table;
    writeStorage(LYRICS_SPEED_KEY, JSON.stringify(table));
  }

  function handleLiveChunk(chunk: LiveSubtitleChunk) {
    if (!lyricsOn || chunk.session_id !== liveSession) return;
    learnLyricsSpeed(chunk);
    liveCues = mergeCues(liveCues, chunk.cues, chunk.covered_start, chunk.covered_end);
    liveOriginalCues = mergeCues(liveOriginalCues, chunk.original_cues, chunk.covered_start, chunk.covered_end);
    liveWords = mergeCues(liveWords, chunk.words ?? [], chunk.covered_start, chunk.covered_end);
    liveRanges = addRange(liveRanges, chunk.covered_start, chunk.covered_end);
    liveWorkerPos = chunk.covered_end;
    scheduleLiveSave();
    checkLyricsHold();

    // The worker ran into a range transcribed earlier: skip past it.
    const range = findRange(liveRanges, chunk.covered_start);
    if (range && range[1] > chunk.covered_end + 0.5) {
      if (duration > 0 && range[1] >= duration - 0.5) {
        invoke('stop_live_subtitles', { unload: false, request: newLiveRequest() }).catch(() => {});
        liveState = 'done';
      } else {
        startLiveAt(range[1]);
      }
    }
  }

  function handleLiveStatus(status: LiveSubtitleStatus) {
    if (!lyricsOn || status.session_id !== liveSession) return;
    liveState = status.state;
    if (status.state === 'loading') liveLoadingMessage = status.message;
    if (status.state === 'error') liveError = status.message;
    checkLyricsHold();
  }

  // After any seek: the worker moves to wherever lyrics are missing from the new spot.
  function handleLiveSeek() {
    if (!lyricsOn || !audioEl) return;
    const time = audioEl.currentTime;
    livePlayheadSentAt = Date.now();
    invoke('update_live_subtitles_playhead', { time }).catch(() => {});
    // While the cache loads no worker is needed yet. After a start that found the rest of
    // the song cached (no worker, liveSession 0), a seek into a gap still starts one.
    if (liveLoading) return;
    if (lyricsMode === 'wait') lyricsHoldOverride = false;
    checkLyricsHold();
    // Preparing the whole song goes on from where it is, wherever the listener seeks.
    if (lyricsMode === 'whole' && liveState !== 'done') return;
    const target = findRange(liveRanges, time)?.[1] ?? time;
    if (duration > 0 && target >= duration - 0.5) return;
    if (Math.abs(target - liveWorkerPos) > 0.5) startLiveAt(target);
  }

  function sendLivePlayhead() {
    if (lyricsOn) checkLyricsHold();
    if (!lyricsOn || Date.now() - livePlayheadSentAt < 1000) return;
    livePlayheadSentAt = Date.now();
    invoke('update_live_subtitles_playhead', { time: audioEl?.currentTime ?? currentTime }).catch(() => {});
  }

  // New lyrics are saved a minute later, or sooner when lyrics are turned off or the song
  // changes; a crash loses at most that minute.
  function scheduleLiveSave() {
    liveDirty = true;
    if (liveSaveTimer !== null) return;
    liveSaveTimer = setTimeout(() => {
      liveSaveTimer = null;
      flushLiveCache();
    }, 60_000);
  }

  function flushLiveCache() {
    if (liveSaveTimer !== null) {
      clearTimeout(liveSaveTimer);
      liveSaveTimer = null;
    }
    const model = liveModel || livePreferredModel;
    if (!liveKey || !liveDirty || !model) return;
    if (upgradeFloor > 0) {
      if (coveredSecs(liveRanges) < upgradeFloor - 0.5) return;
      upgradeFloor = 0;
    }
    const key = liveKey;
    liveDirty = false;
    invoke('save_live_cache', {
      ...key,
      model,
      ranges: $state.snapshot(liveRanges),
      cues: $state.snapshot(liveCues),
      originalCues: $state.snapshot(liveOriginalCues),
      words: $state.snapshot(liveWords),
    }).catch((err) => {
      console.warn('Failed to save live lyrics cache:', err);
      // Still the same song: try again with the next save, which sends everything so far.
      if (liveKey === key) scheduleLiveSave();
    });
  }

  // Word timing for the lyrics. The words are in the language that is sung, so where a
  // line shows a translation its words are left out and the line is timed by estimate;
  // untranslated parts keep their word timing. An original (translated) cue owns its
  // words from its start up to the next original cue or the next untranslated line,
  // whichever comes first: its shown end is pulled in to leave a gap a word can start in,
  // and the translation's own lines (rebuilt over whole sentences) are no boundary.
  let lyricsWords = $derived.by(() => {
    if (liveOriginalCues.length === 0) return liveWords;
    const originals = liveOriginalCues;
    // Lines left in the sung language: they overlap no original cue.
    const untranslatedStarts = liveCues
      .filter((c) => !originals.some((o) => c.start < o.end && c.end > o.start))
      .map((c) => c.start);
    const owned = originals.map((o, i) => {
      const nextOriginal = originals[i + 1]?.start ?? Infinity;
      const nextUntranslated = untranslatedStarts.find((t) => t > o.start + 1e-6) ?? Infinity;
      const end = Math.min(nextOriginal, nextUntranslated);
      return [o.start, end === Infinity ? o.end + 0.5 : end] as const;
    });
    let j = 0;
    return liveWords.filter((w) => {
      while (j < owned.length && owned[j][1] <= w.start) j++;
      const span = owned[j];
      return !(span && w.start >= span[0] && w.start < span[1]);
    });
  });

  // The untranslated lines go under the translated ones only with "Show original
  // subtitles too" on, as in the video player.
  let lyricsOriginals = $derived(
    liveKey?.translateTo && getLiveDualSubtitles(readStorage(LIVE_DUAL_SUBTITLES_KEY))
      ? liveOriginalCues
      : [],
  );

  function getAudioOutputVolume() {
    if (gainNode) return gainNode.gain.value;
    return audioEl?.volume ?? 0;
  }

  function setAudioOutputVolume(value: number) {
    const safeValue = Math.max(0, value);
    if (gainNode) {
      gainNode.gain.value = safeValue;
    } else if (audioEl) {
      audioEl.volume = Math.min(1, safeValue);
    }
  }

  const fadedPlayback = createFadedMediaPlayback({
    getMediaElement: () => audioEl,
    getTargetVolume: () => (isMuted ? 0 : volume),
    getOutputVolume: getAudioOutputVolume,
    setOutputVolume: setAudioOutputVolume,
    onPlayingChange: (playing) => {
      isPlaying = playing;
    },
    fadeInMs: () => getFadeDurationMs(readStorage('glucose_fade')),
    fadeOutMs: () => getFadeDurationMs(readStorage('glucose_fade')),
  });

  // ── Audio context setup ─────────────────────────────────────────────────────

  function setupAudio() {
    if (!audioEl || sourceConnected) return;
    try {
      audioCtx = new AudioContext();
      const src = audioCtx.createMediaElementSource(audioEl);
      analyser = audioCtx.createAnalyser();

      analyser.fftSize = 1024; // Balanced resolution for performance and visuals
      analyser.smoothingTimeConstant = 0.8;

      gainNode = audioCtx.createGain();
      gainNode.gain.value = isPlaying && !isMuted ? volume : 0;

      src.connect(analyser);
      analyser.connect(gainNode);
      gainNode.connect(audioCtx.destination);
      audioEl.volume = 1;
      audioEl.muted = isMuted;
      sourceConnected = true;

      smoothed = new Float32Array(analyser.frequencyBinCount);
      freqData = new Uint8Array(analyser.frequencyBinCount);
      waveData = new Uint8Array(analyser.fftSize);
      startVisualizer();
    } catch (e) {
      console.error('Audio context setup failed:', e);
      if (gainNode) gainNode.disconnect();
      if (analyser) analyser.disconnect();
      gainNode = null;
      analyser = null;
      smoothed = new Float32Array();
      freqData = new Uint8Array();
      waveData = new Uint8Array();
      if (audioCtx) audioCtx.close().catch(() => {});
      audioCtx = null;
    }
  }

  // ── Cinematic 2D Visualizer ──────────────────────────────────────────────────

  function startVisualizer() {
    if (animId) cancelAnimationFrame(animId);
    drawFrame();
  }

  function drawFrame() {
    animId = requestAnimationFrame(drawFrame);
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const W = canvas.width / dpr;
    const H = canvas.height / dpr;
    const cx = W / 2;
    const cy = H / 2;
    const innerR = Math.min(W, H) * 0.18;

    idleClock += 0.01;
    hueOffset += 0.15; // Slow ambient color drift

    // ── IDLE / NO AUDIO STATE ──
    if (!analyser) {
      ctx.clearRect(0, 0, W, H);
      const pulse = 0.5 + 0.5 * Math.sin(idleClock * 2);

      const bgGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, W);
      bgGrad.addColorStop(0, `hsla(${hueOffset}, 40%, 10%, ${0.3 + pulse * 0.2})`);
      bgGrad.addColorStop(1, '#05070a');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, W, H);

      ctx.save();
      ctx.translate(cx, cy);
      // Reduced idle glow blur to save frames
      ctx.shadowBlur = 15 + pulse * 10;
      ctx.shadowColor = `hsla(${hueOffset}, 80%, 60%, ${0.3 + pulse * 0.3})`;
      ctx.strokeStyle = `hsla(${hueOffset}, 80%, 60%, ${0.2 + pulse * 0.2})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, innerR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }

    // ── AUDIO ANALYSIS ──
    const bins = freqData.length;
    analyser.getByteFrequencyData(freqData);

    const lerpFactor = isPlaying ? 0.25 : 0.05;
    let bSum = 0, mSum = 0, tSum = 0;

    for (let i = 0; i < bins; i++) {
      smoothed[i] += (freqData[i] - smoothed[i]) * lerpFactor;
      if (i < 10) bSum += smoothed[i];
      else if (i < 60) mSum += smoothed[i];
      else if (i < 200) tSum += smoothed[i];
    }

    const currentBass = (bSum / 10) / 255;
    const currentMid = (mSum / 50) / 255;
    const currentTreble = (tSum / 140) / 255;

    bassEnergy += (currentBass - bassEnergy) * 0.2;
    midEnergy += (currentMid - midEnergy) * 0.2;
    trebleEnergy += (currentTreble - trebleEnergy) * 0.2;
    bassFloor += (currentBass - bassFloor) * 0.03;

    // The lyrics pulse on the kick and glow in the visualizer's colour. The hue is only
    // passed on every few degrees: a change restyles every word.
    lyricsBeat = Math.min(1, Math.max(0, (bassEnergy - bassFloor) * 4));
    const hue = Math.round((hueOffset % 360) / 6) * 6;
    if (lyricsLayer && hue !== lyricsHue) {
      lyricsHue = hue;
      lyricsLayer.style.setProperty('--hue', String(hue));
    }

    // ── CLEAR & AMBIENT GLOW ──
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, W, H);

    const bgRadius = Math.max(W, H) * (0.5 + bassEnergy * 0.4);
    const bgGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, bgRadius);
    bgGrad.addColorStop(0, `hsla(${hueOffset}, 70%, 15%, ${0.3 + bassEnergy * 0.5})`);
    bgGrad.addColorStop(1, 'hsla(220, 80%, 4%, 0)');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // ── CINEMATIC TRANSFORM (PUMP & ROTATION) ──
    globalRotation += 0.0005 + (bassEnergy * 0.005);
    const targetPump = 1 + (bassEnergy * 0.12) + (midEnergy * 0.03);
    pumpScale += (targetPump - pumpScale) * 0.2;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(pumpScale, pumpScale);
    ctx.rotate(globalRotation);

    // ── PARTICLE ENGINE (2D OUTWARD) ──
    if (isPlaying && (bassEnergy > 0.5 || trebleEnergy > 0.4) && Math.random() > 0.3) {
      let numToSpawn = Math.floor(bassEnergy * 4 + trebleEnergy * 2);
      for (let i = 0; i < numToSpawn; i++) {
        const maxLife = 30 + Math.random() * 50;
        particles.push({
          angle: Math.random() * Math.PI * 2,
          radius: innerR + Math.random() * 20,
          speed: 2 + Math.random() * 5 + (bassEnergy * 8),
          length: 5 + Math.random() * 25,
          life: maxLife,
          maxLife,
          hue: hueOffset + Math.random() * 60 - 30,
          alpha: 0.5 + Math.random() * 0.5,
          thickness: 1.5 + Math.random() * 2
        });
      }
    }
    if (particles.length > MAX_PARTICLES) particles.splice(0, particles.length - MAX_PARTICLES);

    ctx.globalCompositeOperation = 'screen';
    ctx.lineCap = 'round';
    for (let i = particles.length - 1; i >= 0; i--) {
      let p = particles[i];
      p.radius += p.speed;
      p.life--;

      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }

      const lifePct = p.life / p.maxLife;
      const x1 = Math.cos(p.angle) * p.radius;
      const y1 = Math.sin(p.angle) * p.radius;
      const x2 = Math.cos(p.angle) * (p.radius - p.length * lifePct);
      const y2 = Math.sin(p.angle) * (p.radius - p.length * lifePct);

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = `hsla(${p.hue}, 90%, 70%, ${p.alpha * lifePct})`;
      ctx.lineWidth = p.thickness;
      ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';

    // ── SYMMETRICAL FREQUENCY SPECTRUM ──
    const activeBins = 180;
    const barAngle = Math.PI / activeBins;
    const maxBarH = Math.min(W, H) * 0.35;

    // Optimized glowing effect: We use slightly lower shadowBlur to heavily reduce GPU cost
    for (let i = 0; i < activeBins; i++) {
      const norm = Math.min(smoothed[i] / 255, 1);
      const h = norm * norm * maxBarH * 1.2;
      if (h < 1) continue;

      const binHue = hueOffset + (i / activeBins) * 90;
      ctx.strokeStyle = `hsla(${binHue}, 85%, 60%, ${0.3 + norm * 0.7})`;
      // The glow is the costliest part of the frame; behind the lyrics, which dim the
      // visualizer anyway, it is left out so the words stay smooth.
      if (!lyricsOn) {
        ctx.shadowBlur = 4 + norm * 8; // Perf fix: Kept blur tight and constrained
        ctx.shadowColor = `hsla(${binHue}, 90%, 65%, ${norm})`;
      }
      ctx.lineWidth = Math.max(2, ((Math.PI * innerR) / activeBins) * 1.5);

      // Right side (forward)
      let angleR = i * barAngle - Math.PI / 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(angleR) * innerR, Math.sin(angleR) * innerR);
      ctx.lineTo(Math.cos(angleR) * (innerR + h), Math.sin(angleR) * (innerR + h));
      ctx.stroke();

      // Left side (mirrored) — skip i === 0 to avoid doubling the top-center bar
      if (i > 0) {
        let angleL = -i * barAngle - Math.PI / 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(angleL) * innerR, Math.sin(angleL) * innerR);
        ctx.lineTo(Math.cos(angleL) * (innerR + h), Math.sin(angleL) * (innerR + h));
        ctx.stroke();
      }
    }
    ctx.shadowBlur = 0; // Reset blur

    // ── CHROMATIC ABERRATION WAVEFORM (CORE) ──
    analyser.getByteTimeDomainData(waveData);

    const drawWave = (offset: number, color: string) => {
      ctx.beginPath();
      // Step by 2 to halve path calculation cost without noticeably affecting visuals
      for (let i = 0; i < waveData.length; i += 2) {
        const norm = waveData[i] / 128 - 1;
        const r = (innerR * 0.85) + (norm * innerR * 0.35) + offset;
        const angle = (i / waveData.length) * Math.PI * 2 - Math.PI / 2;

        const localAngle = angle - globalRotation * 2;
        const x = Math.cos(localAngle) * r;
        const y = Math.sin(localAngle) * r;

        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = color;
      ctx.stroke();
    };

    ctx.globalCompositeOperation = 'screen';
    ctx.lineWidth = 2.5;

    // Core splits apart into RGB channels on heavy bass
    const aberration = bassEnergy * 25;

    drawWave(aberration, `rgba(255, 40, 80, ${0.4 + bassEnergy * 0.5})`);
    drawWave(-aberration, `rgba(40, 200, 255, ${0.4 + bassEnergy * 0.5})`);

    ctx.lineWidth = 3;
    drawWave(0, `rgba(220, 240, 255, 0.9)`);

    ctx.globalCompositeOperation = 'source-over';

    // ── INNER DARK VOID (Contrast backing for title) ──
    const innerFill = ctx.createRadialGradient(0, 0, 0, 0, 0, innerR * 0.8);
    innerFill.addColorStop(0, `rgba(5, 7, 10, 0.95)`);
    innerFill.addColorStop(1, `rgba(5, 7, 10, 0.7)`);
    ctx.beginPath();
    ctx.arc(0, 0, innerR * 0.75, 0, Math.PI * 2);
    ctx.fillStyle = innerFill;
    ctx.fill();

    ctx.restore(); // Restore master transform
  }

  // ── Playback controls ───────────────────────────────────────────────────────

  async function togglePlay() {
    if (!audioEl) return;
    if (lyricsHold) {
      // Play pressed while the song waits for its lyrics: play now instead.
      lyricsHold = false;
      lyricsHoldOverride = true;
    } else if (!isPlaying && lyricsOn && lyricsMode !== 'live') {
      lyricsHoldOverride = true;
    }
    if (isPlaying) {
      await fadedPlayback.pause();
    } else {
      setupAudio(); // must run first — creates audioCtx
      if (audioCtx?.state === 'suspended') await audioCtx.resume();
      try {
        await fadedPlayback.play();
      } catch (err) {
        console.log('Play prevented:', err);
      }
    }
  }

  function applyGain() {
    if (audioEl) {
      audioEl.muted = isMuted;
    }
    fadedPlayback.syncOutputVolume();
    appSettings.updateVolume(volume);
    appSettings.updateMuted(isMuted);
  }

  function flashVolumeMenu() {
    showVolumeMenu = true;
    clearTimeout(volumeMenuAutoTimer);
    volumeMenuAutoTimer = setTimeout(() => { showVolumeMenu = false; }, 1500);
  }

  function setVolume(v: number) {
    volume = Math.min(2, Math.max(0, v));
    applyGain();
  }

  function toggleMute() {
    isMuted = !isMuted;
    applyGain();
  }

  function seek(t: number) {
    if (!audioEl) return;
    const clamped = Math.max(0, Math.min(duration, t));
    audioEl.currentTime = clamped;
    currentTime = clamped;
  }

  // ── Canvas sizing ───────────────────────────────────────────────────────────

  function resizeCanvas() {
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // ── Keyboard shortcuts ──────────────────────────────────────────────────────

  function handleKey(e: KeyboardEvent) {
    // Escape closes the lyrics menu even while one of its buttons has focus (opening it
    // focuses the lyrics button), before the guard below ignores keys on controls.
    if (e.key === 'Escape' && showLyricsMenu) {
      e.preventDefault();
      closeLyricsMenu();
      return;
    }

    const active = document.activeElement;
    if (
            active instanceof HTMLElement &&
            active !== document.body &&
            active.matches('input, textarea, select, button, [contenteditable="true"], [role="slider"]')
    ) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      goBack();
      return;
    }

    if (e.key === 'Backspace') {
      e.preventDefault();
      goBack();
      return;
    }

    if (e.key >= '0' && e.key <= '9') {
      e.preventDefault();
      seek(parseInt(e.key) * 0.1 * duration);
      return;
    }

    switch (e.key) {
      case ' ':
      case 'k':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        seek(currentTime - 5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        seek(currentTime + 5);
        break;
      case 'ArrowUp':
        e.preventDefault();
        setVolume(volume + 0.1);
        flashVolumeMenu();
        break;
      case 'ArrowDown':
        e.preventDefault();
        setVolume(volume - 0.1);
        flashVolumeMenu();
        break;
      case 'f':
        e.preventDefault();
        toggleViewMode();
        break;
      case 'p':
        e.preventDefault();
        togglePipMode();
        break;
      case 'm':
        toggleMute();
        flashVolumeMenu();
        break;
      case 'c':
        e.preventDefault();
        toggleLyrics();
        break;
    }
  }

  function handleProgressKeydown(e: KeyboardEvent) {
    if (!duration) return;
    let handled = false;
    let newTime = currentTime;
    const step = duration * 0.01;
    switch (e.key) {
      case 'ArrowLeft':  newTime = Math.max(0, currentTime - step);    handled = true; break;
      case 'ArrowRight': newTime = Math.min(duration, currentTime + step); handled = true; break;
      case 'Home':       newTime = 0;        handled = true; break;
      case 'End':        newTime = duration; handled = true; break;
    }
    if (handled) {
      e.preventDefault();
      seek(newTime);
    }
  }

  async function goBack() {
    // Persist the PiP layout before navigating away; the unmount teardown also exits
    // PiP, but saving here guarantees the size/position stick even if that races.
    if (viewMode === 'pip') {
      await savePipWindowLayout().catch(() => {});
    }
    if (isPlaying) await fadedPlayback.pause();
    goto('/');
  }

  type ViewMode = 'windowed' | 'fullscreen' | 'pip';
  let viewMode = $state<ViewMode>('windowed');
  let isMaximized = $state(false);

  async function minimizeApp() {
    await getCurrentWindow().minimize();
  }

  async function toggleMaximize() {
    // In fullscreen the maximize/restore button drops back to the windowed view
    // (mirrors the video player) instead of toggling OS maximize beneath fullscreen.
    if (viewMode === 'fullscreen') {
      await applyWindowChrome('windowed');
      viewMode = 'windowed';
      return;
    }
    await getCurrentWindow().toggleMaximize();
  }

  // Borderless-fullscreen primitives are shared with the video player via
  // $lib/utils/windowChrome. PiP is owned by the Rust enter_pip_mode/exit_pip_mode
  // commands; we always feed them a cleared (windowed) baseline so their save/restore
  // never fights applyWindowChrome on the way out.
  async function applyWindowChrome(mode: 'windowed' | 'fullscreen') {
    if (mode === 'fullscreen') {
      await enterBorderlessFullscreen();
    } else {
      await exitBorderlessFullscreen();
    }
  }

  // F: pure fullscreen toggle (windowed<->fullscreen); from PiP it exits to fullscreen
  // so F always means "go fullscreen" unless already there. P is the sole PiP control.
  async function toggleViewMode() {
    if (viewMode === 'pip') {
      await exitPipMode('fullscreen');
      return;
    }
    const nextMode = viewMode === 'fullscreen' ? 'windowed' : 'fullscreen';
    await applyWindowChrome(nextMode);
    viewMode = nextMode;
  }

  async function togglePipMode() {
    if (viewMode === 'pip') {
      await exitPipMode('windowed');
    } else {
      await enterPipMode();
    }
  }

  async function enterPipMode() {
    try {
      // Clear fullscreen/always-on-top first so the Rust enter_pip_mode snapshot
      // captures a clean windowed baseline.
      await applyWindowChrome('windowed');
      await enterNativePipWindow();
      viewMode = 'pip';
      // The visualizer canvas tracks the window via the resize listener; refit it now
      // so it matches the PiP size immediately instead of waiting for the resize event.
      resizeCanvas();
    } catch (err) {
      console.error('Failed to enter PiP mode:', err);
    }
  }

  async function exitPipMode(nextMode: 'windowed' | 'fullscreen') {
    try {
      await exitNativePipWindow();
      // exit_pip_mode (Rust) restores the pre-PiP geometry; explicitly enforce the
      // chrome for the mode we're returning to so OS window state and viewMode agree.
      await applyWindowChrome(nextMode);
      viewMode = nextMode;
      resizeCanvas();
    } catch (err) {
      console.error('Failed to exit PiP mode:', err);
    }
  }

  // ── Controls visibility ─────────────────────────────────────────────────────

  function showControls() {
    controlsVisible = true;
    clearTimeout(hideControlsTimer);
    if (!showVolumeMenu && !showLyricsMenu && !controlsEl?.matches(':focus-within') && !controlsEl?.matches(':hover')) {
      hideControlsTimer = setTimeout(() => {
        if (isPlaying) controlsVisible = false;
      }, 2500);
    }
  }

  $effect(() => {
    if (!showVolumeMenu) showControls();
  });

  function handleMouseMove() {
    showControls();
    showCloseBtn = true;
    clearTimeout(hideCloseBtnTimer);
    hideCloseBtnTimer = setTimeout(() => { showCloseBtn = false; }, 1200);
  }

  // ── Watch progress ──────────────────────────────────────────────────────────

  function saveProgress() {
    const pos = audioEl?.currentTime ?? currentTime;
    if (duration > 0 && pos > 2) {
      watchProgressStore.setProgress(audioPath, {
        path: audioPath,
        current_time: pos,
        duration,
        last_watched: Math.floor(Date.now() / 1000)
      });
      invoke('save_watch_progress', {
        videoPath: audioPath,
        currentTime: pos,
        duration
      }).catch(console.error);
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  $effect(() => {
    const path = audioPath;
    let cancelled = false;

    untrack(() => {
      const outgoingPath = previousAudioPath;
      const outgoingDuration = duration;
      const outgoingPos = audioEl?.currentTime ?? currentTime;
      if (outgoingPath && outgoingDuration > 0 && outgoingPos > 2) {
        watchProgressStore.setProgress(outgoingPath, {
          path: outgoingPath,
          current_time: outgoingPos,
          duration: outgoingDuration,
          last_watched: Math.floor(Date.now() / 1000)
        });
        invoke('save_watch_progress', {
          videoPath: outgoingPath,
          currentTime: outgoingPos,
          duration: outgoingDuration
        }).catch(console.error);
      }
      // Lyrics stay on for the next song; the model stays loaded for it.
      if (lyricsOn && outgoingPath && outgoingPath !== path) {
        lyricsHold = false;
        lyricsHoldOverride = false;
        flushLiveCache();
        loadLiveSession(
          {
            videoPath: path,
            audioStreamIndex: null,
            language: $appSettings.subtitleLanguage,
            translateTo: getLiveTranslate(readStorage(LIVE_TRANSLATE_KEY)),
          },
          0,
        );
      }
      previousAudioPath = path;
    });

    pendingRestoreTime = null;
    currentTime = 0;
    duration = 0;

    progressRestorePromise = new Promise<void>((resolve) => {
      invoke<{ current_time: number; duration: number } | null>('get_watch_progress', {
        videoPath: path,
      }).then((progress) => {
        if (!cancelled && progress && progress.duration > 0) {
          const pct = progress.current_time / progress.duration;
          if (pct > 0.05 && pct < 0.95) {
            pendingRestoreTime = progress.current_time;
            if (audioEl && audioEl.readyState >= 1) {
              audioEl.currentTime = pendingRestoreTime;
            }
          }
        }
        resolve();
      }).catch(() => {
        if (!cancelled) {
          const saved = $watchProgressStore.get(path);
          if (saved && saved.current_time > 5) {
            pendingRestoreTime = saved.current_time;
            if (audioEl && audioEl.readyState >= 1) {
              audioEl.currentTime = pendingRestoreTime;
            }
          }
        }
        resolve();
      });
    });

    return () => { cancelled = true; };
  });

  onMount(() => {
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('keydown', handleKey);

    volume = $appSettings.volume ?? 1;
    isMuted = $appSettings.isMuted ?? false;

    if (!analyser) {
      startVisualizer();
    }

    // Live lyrics events from the backend worker (src-tauri/src/live_subtitles.rs).
    let lyricsDisposed = false;
    const lyricsUnlisteners: UnlistenFn[] = [];
    for (const registration of [
      listen<LiveSubtitleChunk>('live-subtitle-chunk', (event) => handleLiveChunk(event.payload)),
      listen<LiveSubtitleChunkStart>('live-subtitle-chunk-start', (event) => handleLiveChunkStart(event.payload)),
      listen<LiveSubtitleStatus>('live-subtitle-status', (event) => handleLiveStatus(event.payload)),
    ]) {
      registration
        .then((fn) => { if (lyricsDisposed) fn(); else lyricsUnlisteners.push(fn); })
        .catch((err) => console.error('Failed to listen for live lyrics:', err));
    }

    // Lyrics come back on if they were on for the last song and a model is still there.
    if (readStorage(LYRICS_KEY) === 'true') {
      const intent = lyricsIntent;
      lyricsRestorePending = true;
      liveModelInstalled().then((installed) => {
        // A later choice (a mode picked, Off) owns the lyrics and the song from here.
        if (intent !== lyricsIntent) return;
        lyricsRestorePending = false;
        if (installed && !lyricsOn) enableLyrics();
        // Not turned back on after all: let a song held for its lyrics play.
        if (!lyricsOn) endLyricsHold();
      });
    }

    progressSaveInterval = setInterval(() => {
      if (isPlaying && duration > 0) saveProgress();
    }, 5000);

    // onMount can't be async (Svelte would then ignore the returned cleanup), so guard
    // the async listener registration with a flag instead of awaiting it: if the
    // component unmounts first, unlisten immediately so the listener can't leak.
    let listenersDisposed = false;
    let unlistenResized: (() => void) | undefined;
    let unlistenFocus: (() => void) | undefined;
    let unlistenPipSettle: (() => void) | undefined;
    let resizeTimer: ReturnType<typeof setTimeout>;
    getCurrentWindow().isMaximized().then(v => { isMaximized = v; });
    getCurrentWindow().onResized(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        getCurrentWindow().isMaximized().then(v => { isMaximized = v; }).catch(() => {});
      }, 150);
    }).then(fn => { if (listenersDisposed) { fn(); } else { unlistenResized = fn; } });

    // Focus-tied always-on-top: in fullscreen we pin the window above the (topmost)
    // taskbar but release the pin while unfocused so the user can Alt-Tab away. Only
    // fullscreen is affected — PiP stays pinned (its always-on-top is owned by Rust)
    // and the windowed view is never pinned.
    let focusTimer: ReturnType<typeof setTimeout>;
    getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (viewMode === 'fullscreen') {
        clearTimeout(focusTimer);
        const win = getCurrentWindow();
        if (focused) {
          focusTimer = setTimeout(() => {
            if (viewMode !== 'fullscreen') return;
            win.setAlwaysOnTop(true).catch(() => {});
          }, 200);
        } else {
          // Delay dropping always-on-top to check if the window was actually minimized (e.g. via Win+D)
          // If we drop alwaysOnTop while it's minimizing, it crashes the Windows DWM Z-order.
          focusTimer = setTimeout(async () => {
            if (viewMode !== 'fullscreen') return;
            try {
              if (!(await win.isMinimized())) {
                await win.setAlwaysOnTop(false);
              }
            } catch (e) {}
          }, 150);
        }
      }
    }).then(fn => { if (listenersDisposed) { fn(); } else { unlistenFocus = fn; } });

    // Keep the PiP window snapped/aspect-correct as it is dragged or resized.
    createPipWindowSettler(() => viewMode === 'pip')
      .then(fn => { if (listenersDisposed) { fn(); } else { unlistenPipSettle = fn; } })
      .catch((err) => console.error('Failed to register PiP settler:', err));

    return () => {
      listenersDisposed = true;
      lyricsDisposed = true;
      lyricsIntent++;
      for (const fn of lyricsUnlisteners) fn();
      clearTimeout(lyricsNoticeTimer);
      if (lyricsOn) {
        flushLiveCache();
        lyricsOn = false;
      }
      // The player is gone: a save that fails from here on is not tried again.
      liveKey = null;
      // Release the speech model this player loaded.
      if (liveUsed) {
        invoke('stop_live_subtitles', { unload: true, request: newLiveRequest() }).catch(() => {});
      }
      if (resizeTimer) clearTimeout(resizeTimer);
      if (focusTimer) clearTimeout(focusTimer);
      window.removeEventListener('resize', resizeCanvas);
      window.removeEventListener('keydown', handleKey);
      clearInterval(progressSaveInterval);
      fadedPlayback.destroy();
      unlistenResized?.();
      unlistenFocus?.();
      unlistenPipSettle?.();
      // Leave any transient window mode cleanly on unmount so navigating back to the
      // gallery never leaves the window full-monitor-sized, pinned, or frameless.
      if (viewMode === 'pip') {
        exitNativePipWindow().catch(() => resetPipBodyBackground());
      }
      if (viewMode === 'fullscreen') {
        exitBorderlessFullscreen().catch(() => {});
      }
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(animId);
    fadedPlayback.destroy();
    audioCtx?.close();
    clearTimeout(hideCloseBtnTimer);
    clearTimeout(hideControlsTimer);
    clearInterval(progressSaveInterval);
    saveProgress();
  });

  // Scrubber helpers
  function onScrubStart(e: MouseEvent) {
    isScrubbing = true;
    updateScrub(e);
  }
  function onScrubMove(e: MouseEvent) {
    if (isScrubbing) updateScrub(e);
  }
  function onScrubEnd() {
    if (isScrubbing) {
      seek(scrubValue);
      isScrubbing = false;
    }
  }
  function updateScrub(e: MouseEvent) {
    const bar = (e.currentTarget as HTMLElement);
    const rect = bar.getBoundingClientRect();
    scrubValue = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * duration;
  }

</script>

<svelte:window
        onclick={(e) => {
    if (showLyricsMenu && !(e.target as HTMLElement | null)?.closest('.lyrics-control')) showLyricsMenu = false;
  }}
/>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
        class="root"
        class:lyrics-mode={lyricsOn}
        onmousemove={handleMouseMove}
        onmouseleave={() => { showCloseBtn = false; }}
        oncontextmenu={(e) => e.preventDefault()}
        ondragover={(e) => e.preventDefault()}
        ondrop={(e) => e.preventDefault()}
>
  {#if viewMode !== 'pip'}
    {#if viewMode !== 'fullscreen'}
      <!-- Only the windowed view gets a drag region; in fullscreen it would let the top
           strip drag the full-screen window off the monitor. -->
      <div class="drag-bar" data-tauri-drag-region></div>
    {/if}
    <div class="window-controls" class:visible={showCloseBtn}>
      <button class="window-btn" onclick={minimizeApp} data-tooltip="Minimize" aria-label="Minimize">
        <Minus size={16} />
      </button>
      <button class="window-btn" onclick={toggleMaximize} data-tooltip={(isMaximized || viewMode === 'fullscreen') ? "Restore" : "Maximize"} aria-label={(isMaximized || viewMode === 'fullscreen') ? "Restore" : "Maximize"}>
        {#if isMaximized || viewMode === 'fullscreen'}
          <Minimize size={16} />
        {:else}
          <Maximize size={16} />
        {/if}
      </button>
      <button class="window-btn window-btn-close" onclick={goBack} data-tooltip="Back to Gallery" aria-label="Back to library">
        <X size={16} />
      </button>
    </div>
  {/if}

  {#if viewMode === 'pip'}
    <PipWindowFrame onClose={goBack} />
  {/if}

  <!-- Visualizer fills the entire screen -->
  <div class="viz-area">
    <canvas bind:this={canvas}></canvas>

    <!-- Song title overlay (centered perfectly in the inner circle) -->
    <div class="title-overlay">
      <p class="song-name">{displayName}</p>
    </div>

    <!-- Live lyrics: the visualizer becomes the backdrop and the words take the stage -->
    {#if lyricsOn}
      <div class="lyrics-layer" bind:this={lyricsLayer}>
        <div class="lyrics-scrim"></div>
        <p class="lyrics-title">{displayName}</p>
        <LyricsOverlay
                cues={liveCues}
                words={lyricsWords}
                originalCues={lyricsOriginals}
                getTime={() => audioEl?.currentTime ?? currentTime}
                getBeat={() => lyricsBeat}
                progress={waitingWhole ? lyricsWaitProgress : null}
                countdown={waitingWhole ? lyricsWaitLeft : null}
                status={lyricsStatus}
        />
      </div>
    {/if}

    {#if lyricsNotice}
      <p class="lyrics-toast" role="status">{lyricsNotice}</p>
    {/if}
  </div>

  <!-- Controls zone -->
  <div class="controls-zone">
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="controls" class:visible={controlsVisible} inert={!controlsVisible} bind:this={controlsEl} onmouseenter={showControls}>

      <!-- Progress bar -->
      <div
              class="progress-bar"
              class:scrubbing={isScrubbing}
              onmousedown={onScrubStart}
              onmousemove={onScrubMove}
              onmouseup={onScrubEnd}
              onmouseleave={onScrubEnd}
              onkeydown={handleProgressKeydown}
              role="slider"
              aria-label="Audio progress"
              aria-valuemin={0}
              aria-valuemax={duration}
              aria-valuenow={isScrubbing ? scrubValue : currentTime}
              tabindex="0"
      >
        <div
                class="progress-filled"
                style="width: {duration ? Math.min(100, Math.max(0, ((isScrubbing ? scrubValue : currentTime) / duration) * 100)) : 0}%"
        >
          <div class="progress-handle"></div>
        </div>
      </div>

      <!-- Controls row -->
      <div class="controls-row">
        <div class="controls-left">
          <button class="control-button" onclick={goBack} data-tooltip="Back to Gallery" aria-label="Back to Gallery">
            <Home size={20} />
          </button>
          <div class="time">
            {formatDuration(isScrubbing ? scrubValue : currentTime)} / {formatDuration(duration)}
          </div>
        </div>

        <div class="controls-center">
          <button class="control-button" onclick={togglePlay} data-tooltip={isPlaying ? 'Pause (Space)' : 'Play (Space)'} aria-label={isPlaying ? 'Pause (Space)' : 'Play (Space)'}>
            {#if isPlaying}
              <Pause size={24} fill="currentColor" />
            {:else}
              <Play size={24} fill="currentColor" />
            {/if}
          </button>
        </div>

        <div class="controls-right">
          <div class="volume-control">
            <button class="control-button" onclick={() => { clearTimeout(volumeMenuAutoTimer); showVolumeMenu = !showVolumeMenu; }} data-tooltip="Volume (M)" aria-label={isMuted || volume === 0 ? 'Unmute volume' : 'Volume'}>
              {#if isMuted || volume === 0}
                <VolumeX size={20} />
              {:else if volume < 1}
                <Volume1 size={20} />
              {:else}
                <Volume2 size={20} />
              {/if}
            </button>
            {#if showVolumeMenu}
              <div class="volume-menu">
                <input
                        type="range"
                        class="volume-slider-vertical"
                        min="0"
                        max="2"
                        step="0.01"
                        aria-label="Volume"
                        value={volume}
                        oninput={(e) => setVolume((e.target as HTMLInputElement).valueAsNumber)}
                />
                <span class="volume-percent">{Math.round((isMuted ? 0 : volume) * 100)}%</span>
                <button class="mute-toggle" onclick={toggleMute} class:muted={isMuted}>
                  {#if isMuted}
                    <VolumeX size={16} />
                  {:else}
                    <Volume2 size={16} />
                  {/if}
                </button>
              </div>
            {/if}
          </div>
          <div class="lyrics-control">
            <button
                    class="control-button"
                    bind:this={lyricsButton}
                    class:active={lyricsOn}
                    onclick={() => { showLyricsMenu = !showLyricsMenu; }}
                    data-tooltip={showLyricsMenu ? undefined : 'Lyrics (C)'}
                    aria-label="Lyrics (C)"
                    aria-haspopup="menu"
                    aria-expanded={showLyricsMenu}
            >
              <MicVocal size={20} />
            </button>
            {#if showLyricsMenu}
              <div class="lyrics-menu" role="menu" aria-label="Lyrics">
                <p class="lyrics-menu-title">Lyrics</p>
                {#each LYRICS_MODES as mode (mode.id)}
                  <button
                          class="lyrics-menu-item"
                          class:selected={lyricsOn && lyricsMode === mode.id}
                          role="menuitemradio"
                          aria-checked={lyricsOn && lyricsMode === mode.id}
                          onclick={() => chooseLyricsMode(mode.id)}
                  >
                    <span class="lyrics-menu-check"><Check size={14} /></span>
                    <span class="lyrics-menu-text">
                      <span class="lyrics-menu-label">{mode.label}</span>
                      <span class="lyrics-menu-detail">{mode.detail}</span>
                    </span>
                  </button>
                  {#if mode.id === 'whole' && (askLyricsPatience || (lyricsOn && lyricsMode === 'whole'))}
                    <div class="lyrics-patience" class:asking={askLyricsPatience} role="group" aria-label="Longest wait for lyrics">
                      <p class="lyrics-patience-title">
                        {askLyricsPatience ? 'How long can you wait for lyrics?' : 'Longest wait'}
                      </p>
                      <div class="lyrics-patience-options">
                        {#each PATIENCE_OPTIONS as option (option.label)}
                          <button
                                  class="lyrics-chip"
                                  class:selected={!askLyricsPatience && lyricsPatience === option.secs}
                                  role="menuitemradio"
                                  aria-checked={!askLyricsPatience && lyricsPatience === option.secs}
                                  onclick={() => chooseLyricsPatience(option.secs)}
                          >{option.label}</button>
                        {/each}
                      </div>
                      {#if patienceHint && !askLyricsPatience}
                        <p class="lyrics-patience-hint">{patienceHint}</p>
                      {/if}
                    </div>
                  {/if}
                {/each}
                <button
                        class="lyrics-menu-item"
                        class:selected={!lyricsOn}
                        role="menuitemradio"
                        aria-checked={!lyricsOn}
                        onclick={() => chooseLyricsMode('off')}
                >
                  <span class="lyrics-menu-check"><Check size={14} /></span>
                  <span class="lyrics-menu-text"><span class="lyrics-menu-label">Off</span></span>
                </button>
              </div>
            {/if}
          </div>
          <button class="control-button" onclick={togglePipMode} data-tooltip="PiP (P)" aria-label="Picture in Picture (P)">
            <Minimize2 size={20} />
          </button>
          <button class="control-button" onclick={toggleViewMode} data-tooltip="Fullscreen (F)" aria-label="Fullscreen (F)">
            <Maximize size={20} />
          </button>
        </div>
      </div>

    </div>
  </div>
</div>

<audio
        bind:this={audioEl}
        src={convertFileSrc(audioPath)}
        crossorigin="anonymous"
        onplay={() => { audioCtx?.resume(); showControls(); }}
        onpause={() => { isPlaying = false; saveProgress(); }}
        ontimeupdate={() => { if (!isScrubbing) currentTime = audioEl.currentTime; sendLivePlayhead(); }}
        onseeked={handleLiveSeek}
        onloadedmetadata={async () => {
    const myLoadId = ++currentLoadId;
    duration = audioEl.duration;
    setupAudio();
    await progressRestorePromise;
    if (myLoadId !== currentLoadId) return;
    if (pendingRestoreTime !== null) {
      audioEl.currentTime = pendingRestoreTime;
    }
    if (liveStartWhenReady) {
      liveStartWhenReady = false;
      if (lyricsOn && liveKey) {
        liveLoading = false;
        startLiveWorker(audioEl.currentTime);
      }
    }
    // A song whose lyrics are prepared first waits for them instead of starting, also
    // while lyrics are still being turned back on from the last song.
    if ((lyricsOn || lyricsRestorePending) && lyricsMode === 'whole' && !liveError && !wholeSongReady()) {
      lyricsHold = true;
      return;
    }
    fadedPlayback.play().catch((err) => console.log('Auto-play prevented:', err));
  }}
        onended={() => { fadedPlayback.pauseNow(); saveProgress(); }}
        preload="metadata"
></audio>

<style>
  :global(body) {
    margin: 0;
    background: #05070a;
    overflow: hidden;
    user-select: none;
  }

  .root {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: #05070a;
    font-family: 'Inter Variable', 'Inter', system-ui, sans-serif;
    color: rgba(255, 255, 255, 0.9);
    cursor: default;
  }

  .drag-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 40px;
    z-index: 2;
    cursor: grab;
  }

  .drag-bar:active {
    cursor: grabbing;
  }


  .viz-area {
    position: absolute;
    inset: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }

  .title-overlay {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    /* Bounded tightly to the inner core circle */
    width: calc(min(100vw, 100vh) * 0.28);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10;
    pointer-events: none;
  }

  /* ── Lyrics mode: the visualizer steps back into a soft, dimmed backdrop ── */
  canvas,
  .title-overlay {
    transition: opacity 0.9s ease, transform 0.9s cubic-bezier(0.22, 1, 0.36, 1);
  }

  /* Dimmed and pushed back; no blur filter, which would redo a full-screen blur on
     every frame the visualizer draws. */
  .root.lyrics-mode canvas {
    opacity: 0.45;
    transform: scale(1.12);
  }

  .root.lyrics-mode .title-overlay {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.9);
  }

  .lyrics-layer {
    position: absolute;
    inset: 0;
    z-index: 5;
    pointer-events: none;
    animation: lyrics-in 0.9s ease both;
  }

  @keyframes lyrics-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  /* Darkens the middle so the words read over any colour the visualizer throws. */
  .lyrics-scrim {
    position: absolute;
    inset: 0;
    background:
      radial-gradient(ellipse 70% 55% at 50% 50%, rgba(5, 7, 10, 0.55) 0%, rgba(5, 7, 10, 0) 75%),
      linear-gradient(to bottom, rgba(5, 7, 10, 0.5) 0%, transparent 18%, transparent 78%, rgba(5, 7, 10, 0.6) 100%);
  }

  .lyrics-title {
    position: absolute;
    top: 1.6rem;
    left: 2rem;
    right: 9rem;
    margin: 0;
    font-size: 0.8rem;
    font-weight: 600;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.55);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-shadow: 0 0 18px hsla(var(--hue, 210), 90%, 60%, 0.45);
  }

  .lyrics-toast {
    position: absolute;
    left: 50%;
    bottom: 7.5rem;
    transform: translateX(-50%);
    margin: 0;
    padding: 0.6rem 1rem;
    z-index: 11;
    border-radius: 999px;
    background: rgba(20, 24, 30, 0.85);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.1);
    font-size: 0.85rem;
    color: rgba(255, 255, 255, 0.85);
    white-space: nowrap;
    pointer-events: none;
    animation: lyrics-in 0.3s ease both;
  }

  .lyrics-control {
    position: relative;
  }

  .lyrics-menu {
    position: absolute;
    bottom: 100%;
    right: -0.5rem;
    margin-bottom: 0.5rem;
    min-width: 15rem;
    padding: 0.4rem;
    background: rgba(20, 24, 30, 0.92);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 10px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
    z-index: 100;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .lyrics-menu-title {
    margin: 0.3rem 0.6rem 0.4rem;
    font-size: 0.7rem;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.45);
  }

  .lyrics-menu-item {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    width: 100%;
    padding: 0.5rem 0.6rem;
    border: none;
    border-radius: 7px;
    background: none;
    color: rgba(255, 255, 255, 0.85);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .lyrics-menu-item:hover,
  .lyrics-menu-item:focus-visible {
    background: rgba(255, 255, 255, 0.08);
    outline: none;
  }

  .lyrics-menu-check {
    display: flex;
    width: 14px;
    color: hsl(205, 100%, 72%);
    visibility: hidden;
  }

  .lyrics-menu-item.selected .lyrics-menu-check {
    visibility: visible;
  }

  .lyrics-menu-text {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .lyrics-menu-label {
    font-size: 0.85rem;
    font-weight: 500;
  }

  .lyrics-menu-detail {
    font-size: 0.72rem;
    color: rgba(255, 255, 255, 0.5);
  }

  /* How long the listener will wait for whole-song lyrics, under that mode. */
  .lyrics-patience {
    margin: 0 0.3rem 0.3rem 1.9rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .lyrics-patience.asking {
    margin-left: 0.3rem;
    padding: 0.6rem;
    border-radius: 8px;
    background: hsla(205, 100%, 60%, 0.1);
    box-shadow: inset 0 0 0 1px hsla(205, 100%, 70%, 0.25);
  }

  .lyrics-patience-title {
    margin: 0;
    font-size: 0.72rem;
    color: rgba(255, 255, 255, 0.55);
  }

  .lyrics-patience.asking .lyrics-patience-title {
    font-size: 0.8rem;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.9);
  }

  .lyrics-patience-options {
    display: flex;
    gap: 0.3rem;
  }

  .lyrics-chip {
    flex: 1;
    padding: 0.3rem 0;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    background: none;
    color: rgba(255, 255, 255, 0.8);
    font: inherit;
    font-size: 0.74rem;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition:
      background 0.15s ease,
      border-color 0.15s ease;
  }

  .lyrics-chip:hover,
  .lyrics-chip:focus-visible {
    background: rgba(255, 255, 255, 0.08);
    outline: none;
  }

  .lyrics-chip.selected {
    border-color: hsla(205, 100%, 70%, 0.7);
    background: hsla(205, 100%, 60%, 0.18);
    color: #fff;
  }

  .lyrics-patience-hint {
    margin: 0;
    font-size: 0.7rem;
    color: hsla(205, 100%, 80%, 0.75);
  }

  .control-button.active {
    opacity: 1;
    color: hsl(205, 100%, 72%);
    filter: drop-shadow(0 0 6px hsla(205, 100%, 65%, 0.6));
  }

  @media (prefers-reduced-motion: reduce) {
    .root.lyrics-mode canvas {
      transform: none;
    }
  }

  .song-name {
    margin: 0;
    font-size: clamp(0.75rem, 1.8vw, 1.25rem);
    font-weight: 600;
    color: rgba(255, 255, 255, 0.95);
    letter-spacing: 0.03em;
    line-height: 1.35;
    text-align: center;

    /* Multiline clamp ensuring it stays neatly inside the sphere */
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;

    text-shadow:
            0 2px 10px rgba(0, 0, 0, 0.9),
            0 0 20px rgba(0, 0, 0, 0.8),
            0 0 35px rgba(120, 180, 255, 0.6);
  }

  .controls-zone {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 10;
    pointer-events: none;
  }

  .controls {
    padding: 2rem 1.5rem 1.5rem;
    background: linear-gradient(
            to top,
            rgba(0, 0, 0, 0.9) 0%,
            rgba(0, 0, 0, 0.6) 50%,
            transparent 100%
    );
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.3s ease;
  }

  .controls.visible {
    opacity: 1;
    pointer-events: all;
  }

  .progress-bar {
    width: 100%;
    height: 4px;
    background: transparent;
    cursor: pointer;
    margin-bottom: 1rem;
    position: relative;
    transition: height 0.15s ease, background 0.2s ease;
    border-radius: 2px;
    overflow: visible;
  }

  .progress-bar:hover,
  .progress-bar.scrubbing {
    height: 6px;
    background: rgba(255, 255, 255, 0.2);
  }

  .progress-filled {
    height: 100%;
    background: #fff;
    transition: width 0.1s linear;
    border-radius: 2px;
    position: relative;
  }

  .progress-handle {
    position: absolute;
    right: -6px;
    top: 50%;
    transform: translateY(-50%);
    width: 12px;
    height: 12px;
    background: #fff;
    border-radius: 50%;
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  .progress-bar:hover .progress-handle,
  .progress-bar.scrubbing .progress-handle {
    opacity: 1;
  }

  .controls-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .controls-left,
  .controls-center,
  .controls-right {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex: 1;
  }

  .controls-left { justify-content: flex-start; }
  .controls-center { justify-content: center; }
  .controls-right { justify-content: flex-end; }

  .control-button {
    background: none;
    border: none;
    color: #fff;
    cursor: pointer;
    padding: 0.5rem;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: opacity 0.15s ease, transform 0.15s ease;
    opacity: 0.8;
    position: relative;
  }

  .control-button[data-tooltip]::after {
    content: attr(data-tooltip);
    position: absolute;
    bottom: calc(100% + 8px);
    left: 50%;
    transform: translateX(-50%) translateY(4px);
    background: rgba(14, 14, 18, 0.96);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px;
    padding: 0.3rem 0.6rem;
    font-size: 0.7rem;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.6);
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.15s ease, transform 0.15s ease;
    z-index: 200;
    letter-spacing: 0.01em;
  }

  .control-button[data-tooltip]:hover::after {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }

  .control-button:hover {
    opacity: 1;
    transform: scale(1.05);
  }

  .time {
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    opacity: 0.8;
  }

  .volume-control {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .volume-menu {
    position: absolute;
    bottom: 100%;
    left: 50%;
    transform: translateX(-50%);
    margin-bottom: 0.5rem;
    background: rgba(20, 24, 30, 0.85);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 1rem 0.75rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
    z-index: 100;
  }

  .volume-slider-vertical {
    width: 4px;
    height: 100px;
    -webkit-appearance: none;
    appearance: none;
    /* Vertical range without the deprecated `slider-vertical`/`bt-lr` keywords:
       writing-mode makes the track run vertically and rtl puts max at the top. */
    writing-mode: vertical-lr;
    direction: rtl;
    background: rgba(255, 255, 255, 0.2);
    border-radius: 2px;
    outline: none;
    cursor: pointer;
  }

  .volume-slider-vertical::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #fff;
    cursor: pointer;
    transition: transform 0.15s ease;
  }

  .volume-slider-vertical::-moz-range-thumb {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: #fff;
    cursor: pointer;
    border: none;
    transition: transform 0.15s ease;
  }

  .volume-slider-vertical::-webkit-slider-thumb:hover { transform: scale(1.2); }
  .volume-slider-vertical::-moz-range-thumb:hover { transform: scale(1.2); }

  .volume-percent {
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
    color: rgba(255, 255, 255, 0.6);
    letter-spacing: 0.02em;
  }

  .mute-toggle {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px;
    padding: 0.5rem;
    color: rgba(255, 255, 255, 0.9);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.15s ease;
  }

  .mute-toggle:hover {
    background: rgba(255, 255, 255, 0.1);
    border-color: rgba(255, 255, 255, 0.2);
  }

  .mute-toggle.muted {
    background: rgba(255, 0, 0, 0.2);
    border-color: rgba(255, 0, 0, 0.3);
    color: #ff5555;
  }
</style>
