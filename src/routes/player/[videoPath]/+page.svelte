<script lang="ts">
  import { readStorage, writeStorage } from "$lib/utils/storage";
  import { invoke } from "@tauri-apps/api/core";
  import { listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { onMount, getContext, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { convertFileSrc } from "@tauri-apps/api/core";
  import {
    X,
    Minus,
    Settings,
    Play,
    Pause,
    Home,
    VolumeX,
    Volume1,
    Volume2,
    Captions,
    CaptionsOff,
    Maximize,
    Minimize,
    Minimize2,
    Loader2,
    AlertTriangle,
    ArrowUpDown,
    ChevronRight,
  } from "lucide-svelte";
  import {
    appSettings,
    setupStore,
    type SetupStatus,
  } from "$lib/stores/appStore";
  import PipWindowFrame from "$lib/components/PipWindowFrame.svelte";
  import {
    watchProgressStore,
    type WatchProgress,
  } from "$lib/stores/watchProgressStore";
  import type { VideoInfo, VideoFile } from "$lib/types/video";
  import { createFadedMediaPlayback } from "$lib/utils/fadedMediaPlayback";
  import { createControlsVisibility } from "$lib/utils/controlsVisibility";
  import { isAudio } from "$lib/utils/mediaType";
  import {
    applyPipVideoMode,
    createPipWindowSettler,
    enterNativePipWindow,
    exitNativePipWindow,
    resetPipBodyBackground,
    savePipWindowLayout,
  } from "$lib/utils/pipWindow";
  import {
    enterBorderlessFullscreen,
    exitBorderlessFullscreen,
  } from "$lib/utils/windowChrome";
  import { loadSubtitleFile, convertSrtToVtt } from "$lib/utils/subtitles";
  import SubtitleOverlay, { type SubtitleLineInfo } from "$lib/subtitle/SubtitleOverlay.svelte";
  import { parseVtt, type VttCue } from "$lib/subtitle/vttParser";
  import {
    languageFromFileName,
    languageName,
    readableFileName,
  } from "$lib/subtitle/subtitleLanguage";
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
  } from "$lib/subtitle/liveSubtitles";
  import {
    chunkCovers,
    chunkPercent,
    withPercent,
    type LiveChunkWork,
    type LiveSubtitleChunkStart,
  } from "$lib/subtitle/liveProgress";
  import SubtitleStylePanel from "$lib/subtitle/SubtitleStylePanel.svelte";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import {
    formatTime,
    formatEstimatedTime,
    formatTimeForScreenReader,
  } from "$lib/utils/time";
  import {
    AUTO_LIVE_SUBTITLES_KEY,
    getAutoLiveSubtitles,
    getEndBehavior,
    getLiveSubtitleWait,
    getLiveTranslate,
    type LiveTranslate,
    LIVE_SUBTITLE_WAIT_KEY,
    LIVE_TRANSLATE_KEY,
    LIVE_TRANSLATE_NAMES,
    LIVE_DUAL_SUBTITLES_KEY,
    LIVE_DUAL_SUBTITLES_EVENT,
    LIVE_SUBTITLE_WAIT_EVENT,
    getLiveDualSubtitles,
    SUBTITLE_POSITION_KEY,
    SUBTITLE_POSITION_EVENT,
    getSubtitlePosition,
    getFadeDurationMs,
  } from "$lib/utils/playerPreferences";
  import {
    featureVerdicts as verdictsFromCheck,
    HARDWARE_CHECK_KEY,
    loadHardwareCheck,
    type FeatureId,
    type Verdict,
  } from "$lib/utils/featureAdvice";
  import { generateThumbnail } from "$lib/utils/thumbnail";
  import { setWindowTitle } from "$lib/utils/windowTitle";

  let { data } = $props();

  // Video elements
  let videoElement = $state<HTMLVideoElement>();
  let backgroundVideo = $state<HTMLVideoElement>();
  let previewVideo = $state<HTMLVideoElement>();
  let previewCanvas = $state<HTMLCanvasElement>();

  // Playback state
  let videoSrc = $state<string | null>(null);
  let isPlaying = $state(false);
  let currentTime = $state(0);
  let duration = $state(0);
  let volume = $state($appSettings.volume);
  let isMuted = $state($appSettings.isMuted);

  // UI state
  // Set only by the controls controller below: everything that should show or keep the
  // controls goes through it as activity or a hold.
  let showControls = $state(false);
  let controlsZone = $state<HTMLElement | null>(null);
  const controls = createControlsVisibility({
    isPointerOverControls: () => controlsZone?.matches(":hover") ?? false,
    onEvent: (event) => {
      if (event.kind !== "kept") showControls = event.kind === "show";
      // Development builds write each change to the dev log, to look into controls
      // that do not show or hide when they should.
      // Holds are set from effects: untrack so those effects do not depend on the
      // fields read here.
      if (import.meta.env.DEV) {
        const fields = untrack(() => ({
          reason: event.reason,
          holds: event.holds,
          view: viewMode,
          playing: isPlaying,
        }));
        invoke("log_ui_event", { event: `controls_${event.kind}`, fields }).catch(() => {});
      }
    },
  });
  let showCloseButton = $state(false);
  let hideCloseButtonTimeout: ReturnType<typeof setTimeout>;
  type ViewMode = "cinematic" | "fullscreen" | "pip";
  type NonPipViewMode = Exclude<ViewMode, "pip">;
  let viewMode = $state<ViewMode>("cinematic");

  // Scrubbing/seeking state
  let isScrubbing = $state(false);
  let wasPlayingBeforeScrub = $state(false);
  let showPreview = $state(false);
  let previewTime = $state(0);
  let previewPosition = $state(0);
  let previewRaf: number | null = null;

  // Subtitle state. Two lines can show at once: the big line, and a smaller one under it.
  // Each holds the id of a subtitle track (see subtitleSources), or null.
  const LIVE_ID = "live";
  // The untranslated lines of live subtitles while they are being translated.
  const LIVE_ORIGINAL_ID = "live-original";
  const isLiveId = (id: string | null) => id === LIVE_ID || id === LIVE_ORIGINAL_ID;
  const fileTrackId = (path: string) => `file:${path}`;
  const embeddedTrackId = (index: number) => `emb:${index}`;
  let bigLine = $state<string | null>(null);
  let smallLine = $state<string | null>(null);
  // Shift+C hides the small line without turning it off.
  let smallLineHidden = $state(false);
  // Cues of the file and embedded tracks loaded so far, by track id.
  let loadedCues = $state.raw<Record<string, VttCue[]>>({});
  // Timing shift per track, in seconds, set from the menu or the subtitle chip.
  let subtitleOffsets = $state<Record<string, number>>({});
  // Subtitle files opened or generated for this video, so they stay listed.
  interface AddedSubtitleFile {
    path: string;
    // The Whisper model, for generated files.
    generatedWith?: string;
  }
  let addedSubtitleFiles = $state<AddedSubtitleFile[]>([]);
  // The track being loaded from the menu, for a hint while an embedded track extracts.
  let loadingSubtitleId = $state<string | null>(null);
  let subtitlesEnabled = $state(true);
  let showSubtitleMenu = $state(false);
  let showSubtitleStylePanel = $state(false);
  // The menu's Generate / Import section: closed, its three choices, or the model list.
  let subtitleAddPanel = $state<"closed" | "choices" | "models">("closed");

  // Embedded subtitle tracks (populated for MKV and other containers)
  interface EmbeddedSubtitleTrack {
    index: number;
    codec_name: string;
    language: string | null;
    title: string | null;
  }
  let embeddedSubtitleTracks = $state<EmbeddedSubtitleTrack[]>([]);

  // Subtitle files next to the video (or in a Subs folder), including ones whose names
  // differ from the video's but share its title. From subtitle_match.rs.
  interface NearbySubtitle {
    path: string;
    name: string;
    kind: "exact" | "title" | "other";
  }
  let nearbySubtitles = $state<NearbySubtitle[]>([]);
  const NEARBY_SUBTITLE_DESC: Record<NearbySubtitle["kind"], string> = {
    exact: "Same name as the video",
    title: "Same title, different release",
    other: "In this folder",
  };

  // Embedded audio tracks
  interface EmbeddedAudioTrack {
    index: number;
    codec_name: string;
    language: string | null;
    title: string | null;
    channels: number | null;
    is_default: boolean;
  }
  let embeddedAudioTracks = $state<EmbeddedAudioTrack[]>([]);
  // Whether a Whisper model live mode can use is installed. Live mode has its own model
  // list, so the batch models in setupStatus cannot tell.
  let liveModelAvailable = $state(false);
  let selectedAudioTrackIndex = $state<number | null>(null);
  let audioRemuxPath = $state<string | null>(null);
  let pendingRemuxCleanupPaths = $state<string[]>([]);
  let isRemuxingAudio = $state(false);
  let pendingSeekTime = $state<number | null>(null);
  let pendingPaused = $state<boolean | null>(null);
  let isGeneratingSubtitles = $state(false);
  let generationProgress = $state(0);
  let generationMessage = $state("");
  let generationStartTime = 0;        // wall-clock ms when generation began
  let transcriptionStartTime = 0;     // wall-clock ms when whisper progress first moved
  let generationVideoDuration = 0;    // video duration captured at generation start
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let isCancelling = $state(false);   // true after cancel button clicked, suppresses error alert

  // Live subtitles: generated ahead of the playhead while the video plays. They run only
  // while one of the subtitle lines shows them.
  let liveActive = $state(false);
  let liveModel = $state("");
  let liveCues = $state<VttCue[]>([]);
  // Untranslated cues while translating, offered as their own track (LIVE_ORIGINAL_ID).
  let liveOriginalCues = $state<VttCue[]>([]);
  let liveDualSubtitles = $state(false);
  let liveRanges = $state<CoveredRange[]>([]);

  // "Pause until ready", kept here rather than read from storage on every timeupdate;
  // refreshed when Settings changes it.
  let liveWaitPreference = $state(getLiveSubtitleWait(readStorage(LIVE_SUBTITLE_WAIT_KEY)));
  $effect(() => {
    const read = () => {
      liveWaitPreference = getLiveSubtitleWait(readStorage(LIVE_SUBTITLE_WAIT_KEY));
      checkLiveWait();
    };
    window.addEventListener(LIVE_SUBTITLE_WAIT_EVENT, read);
    return () => window.removeEventListener(LIVE_SUBTITLE_WAIT_EVENT, read);
  });

  // "Show original subtitles too" (Settings): when live translation starts, the original
  // goes on the small line. Turning it on or off in Settings while live translation runs
  // adds or removes that line at once.
  $effect(() => {
    liveDualSubtitles = getLiveDualSubtitles(readStorage(LIVE_DUAL_SUBTITLES_KEY));
    const changed = () => {
      liveDualSubtitles = getLiveDualSubtitles(readStorage(LIVE_DUAL_SUBTITLES_KEY));
      if (!liveActive || !liveKey?.translateTo) return;
      if (liveDualSubtitles && !smallLine && bigLine === LIVE_ID) {
        setSubtitleLines(bigLine, LIVE_ORIGINAL_ID);
      } else if (
        !liveDualSubtitles &&
        (bigLine === LIVE_ORIGINAL_ID || smallLine === LIVE_ORIGINAL_ID)
      ) {
        const big = bigLine === LIVE_ORIGINAL_ID ? null : bigLine;
        const small = smallLine === LIVE_ORIGINAL_ID ? null : smallLine;
        setSubtitleLines(big || small ? big : LIVE_ID, small);
      }
    };
    window.addEventListener(LIVE_DUAL_SUBTITLES_EVENT, changed);
    return () => window.removeEventListener(LIVE_DUAL_SUBTITLES_EVENT, changed);
  });

  let smartSubtitlePosition = $state(false);

  // Verdicts from the hardware check (Features tab), for warnings in the AI model menu.
  let featureVerdicts = $state<Partial<Record<FeatureId, Verdict>>>({});

  $effect(() => {
    const read = () => {
      featureVerdicts = verdictsFromCheck(loadHardwareCheck(readStorage(HARDWARE_CHECK_KEY)));
    };
    read();
    window.addEventListener(HARDWARE_CHECK_KEY, read);
    return () => window.removeEventListener(HARDWARE_CHECK_KEY, read);
  });

  function hardwareWarning(id: FeatureId): string {
    const verdict = featureVerdicts[id];
    if (verdict === "poor") return " • Not recommended on this PC";
    if (verdict === "slow") return " • May be slow on this PC";
    return "";
  }

  $effect(() => {
    const read = () => {
      smartSubtitlePosition = getSubtitlePosition(readStorage(SUBTITLE_POSITION_KEY)) === "smart";
    };
    read();
    window.addEventListener(SUBTITLE_POSITION_EVENT, read);
    return () => window.removeEventListener(SUBTITLE_POSITION_EVENT, read);
  });
  let liveState = $state<LiveSubtitleStatus["state"] | null>(null);
  let liveError = $state<string | null>(null);
  // The number of the last start or stop sent to the backend (see nextLiveRequest), which
  // refuses a start that a later request overtook: starts are async and can finish out
  // of order.
  let latestLiveRequest = 0;
  function newLiveRequest(): number {
    latestLiveRequest = nextLiveRequest();
    return latestLiveRequest;
  }
  // The start whose events are shown; a start's request number is its session id. 0 while
  // none is (between switching keys and the next start).
  let liveSession = 0;
  // Set when live mode turned on before the video's position was known; the worker then
  // starts from handleLoadedMetadata.
  let liveStartWhenReady = false;
  // Where the current worker session is transcribing from next.
  let liveWorkerPos = 0;
  // Where the current worker session started. Moments before it are not transcribed by
  // this session (the worker only moves forward).
  let liveSessionStart = $state(0);
  let livePlayheadSentAt = 0;
  // The video, track and language the current live cues belong to; used as the cache key.
  // Raw (not proxied) so the identity checks against a captured key keep working.
  let liveKey = $state.raw<LiveCacheKey | null>(null);
  let liveDirty = false;
  // Whether the current live session was started by auto-start (see enableLiveSubtitles).
  let liveAutoStarted = false;
  let liveSaveTimer: ReturnType<typeof setTimeout> | null = null;
  // "Pause until ready": true while the player has paused itself to wait for subtitles.
  let liveWaiting = $state(false);
  // Set when the user presses play during a wait; playback then continues through
  // the current gap without pausing again.
  let liveWaitOverride = false;
  // What the worker is loading, as reported by the backend (speech or translation model).
  let liveLoadingMessage = $state("");
  // Something the viewer should know about the live subtitles, such as no translation
  // being available for the speech language; shown in a banner until dismissed.
  let liveNotice = $state("");
  // The notice the viewer dismissed, for the current live subtitles key.
  let liveNoticeDismissed = "";
  // The chunk the worker is making subtitles for, from its last chunk-start event; null
  // between chunks, and for the rest of a chunk that had to wait for a model to load,
  // since its time estimate no longer holds.
  let liveChunkWork = $state.raw<LiveChunkWork | null>(null);
  // performance.now(), ticked while the placeholder shows a percent.
  let liveClock = $state(0);
  // The chunk the placeholder waits on, while the worker is making it; the percent is
  // only shown then. Not while the worker is on an earlier chunk, since its progress says
  // little about when the waited-for moment will be ready.
  let liveWaitChunk = $derived.by(() => {
    if (!liveActive || liveError || liveState !== "running" || !liveChunkWork) return null;
    if (liveReadyAt(currentTime)) return null;
    return chunkCovers(liveChunkWork, liveWaitingSource()) ? liveChunkWork : null;
  });
  $effect(() => {
    if (!liveWaitChunk || liveWaitChunk.expectedMs === null) return;
    liveClock = performance.now();
    const timer = setInterval(() => (liveClock = performance.now()), 250);
    return () => clearInterval(timer);
  });
  let livePlaceholder = $derived.by(() => {
    if (!liveActive) return null;
    if (liveError) return `Live subtitles: ${liveError}`;
    if (liveReadyAt(currentTime) || liveState === "done") return null;
    // Named after the track on the line it waits on: while translating, that line may
    // show the original rather than the translation.
    const name = waitingLiveId() === LIVE_ORIGINAL_ID
      ? languageName(liveKey?.language)
      : liveKey?.translateTo
        ? LIVE_TRANSLATE_NAMES[liveKey.translateTo as LiveTranslate]
        : null;
    const what = name ? `${name} subtitles` : "subtitles";
    // Translation is part of the chunk's time, so the percent runs until the subtitles
    // the line shows are ready, whichever track it is.
    const percent = liveWaitChunk ? chunkPercent(liveWaitChunk, liveClock) : null;
    if (liveWaiting) return withPercent(`Waiting for ${what}`, percent);
    if (liveState === "loading") return liveLoadingMessage || "Loading speech model...";
    return withPercent(`Generating ${what}`, percent);
  });

  // The line the live placeholder goes on: the first visible live line that is not
  // ready, so a waiting small line says so even while the big line shows a cue.
  let livePlaceholderLine = $derived.by((): 0 | 1 => {
    const waiting = waitingLiveId();
    return waiting && waiting !== bigLine ? 1 : 0;
  });

  // The live track the placeholder is for: the first visible one not ready at the
  // playhead, else the first visible one.
  function waitingLiveId(): string | undefined {
    const ids = shownLiveIds();
    return ids.find((id) => !liveLineReadyAt(id, currentTime)) ?? ids[0];
  }

  // The moment of speech the placeholder waits on: the playhead, moved by the waiting
  // line's timing (see liveLineReadyAt).
  function liveWaitingSource(): number {
    const id = waitingLiveId();
    return currentTime - (id ? (subtitleOffsets[id] ?? 0) : 0);
  }

  // ---- Subtitle tracks and the two lines ----

  interface SubtitleSource {
    id: string;
    // What the viewer recognizes: the language, or the file name when it has none.
    label: string;
    // Where it comes from: "Live", "Embedded · SRT", the file name...
    detail: string;
    // English language name, when known; used to point out two lines in one language.
    language: string | null;
  }

  function fileName(path: string): string {
    return path.split(/[/\\]/).pop() || path;
  }

  function fileSource(path: string, generatedWith?: string): SubtitleSource {
    const name = fileName(path);
    const { language, variant } = languageFromFileName(name);
    const label = language ? (variant ? `${language} (${variant})` : language) : readableFileName(name);
    const detail = generatedWith ? `Generated · ${generatedWith}` : language ? name : "Subtitle file";
    return { id: fileTrackId(path), label, detail, language };
  }

  // Every track either line can show, in menu order: live, embedded, then files.
  let subtitleSources = $derived.by(() => {
    const sources: SubtitleSource[] = [];
    if (liveActive && liveKey) {
      const spoken = languageName(liveKey.language);
      const translated = liveKey.translateTo
        ? LIVE_TRANSLATE_NAMES[liveKey.translateTo as LiveTranslate]
        : null;
      sources.push({
        id: LIVE_ID,
        label: translated ?? spoken ?? "Live subtitles",
        detail: translated ? "Live translation" : "Live",
        language: translated ?? spoken,
      });
      if (translated) {
        sources.push({
          id: LIVE_ORIGINAL_ID,
          label: spoken ?? "Original",
          detail: "Live original",
          language: spoken,
        });
      }
    }
    for (const track of embeddedSubtitleTracks) {
      const language = languageName(track.language);
      const label = language ?? track.title ?? `Track ${track.index}`;
      const extra = language && track.title ? ` · ${track.title}` : "";
      sources.push({
        id: embeddedTrackId(track.index),
        label,
        detail: `Embedded · ${formatCodecLabel(track.codec_name)}${extra}`,
        language,
      });
    }
    const seen = new Set<string>();
    for (const file of addedSubtitleFiles) {
      seen.add(file.path);
      sources.push(fileSource(file.path, file.generatedWith));
    }
    for (const sub of nearbySubtitles) {
      if (seen.has(sub.path)) continue;
      seen.add(sub.path);
      sources.push(fileSource(sub.path));
    }
    return sources;
  });

  function sourceById(id: string | null): SubtitleSource | null {
    return id ? (subtitleSources.find((s) => s.id === id) ?? null) : null;
  }

  function cuesForTrack(id: string): VttCue[] | null {
    if (id === LIVE_ID) return liveActive ? liveCues : null;
    if (id === LIVE_ORIGINAL_ID) return liveActive ? liveOriginalCues : null;
    return loadedCues[id] ?? null;
  }

  function shiftCues(cues: VttCue[] | null, offset: number): VttCue[] | null {
    if (!cues || offset === 0) return cues;
    return cues.map((c) => ({ ...c, start: c.start + offset, end: c.end + offset }));
  }

  let bigLineCues = $derived(
    bigLine ? shiftCues(cuesForTrack(bigLine), subtitleOffsets[bigLine] ?? 0) : null,
  );
  let smallLineCues = $derived(
    smallLine && !smallLineHidden
      ? shiftCues(cuesForTrack(smallLine), subtitleOffsets[smallLine] ?? 0)
      : null,
  );

  function lineInfo(id: string | null): SubtitleLineInfo | null {
    const source = sourceById(id);
    if (!id || !source) return null;
    return { label: source.label, detail: source.detail, offset: subtitleOffsets[id] ?? 0 };
  }
  let bigLineInfo = $derived(lineInfo(bigLine));
  let smallLineInfo = $derived(smallLineHidden ? null : lineInfo(smallLine));
  let liveLineShown = $derived(isLiveId(bigLine) || (isLiveId(smallLine) && !smallLineHidden));

  // Sets both lines. A small line without a big one moves up, and live subtitles stop once
  // neither line shows them, so they do not keep working in the background.
  function setSubtitleLines(big: string | null, small: string | null) {
    if (!big && small) {
      big = small;
      small = null;
    }
    if (big === small) small = null;
    bigLine = big;
    smallLine = small;
    if (!small) smallLineHidden = false;
    // Subtitles hidden with C stay hidden here: only choosing a track (chooseSubtitle,
    // enableLiveSubtitles) shows them, not a swap or a setting that drops a line.
    if (liveActive && !isLiveId(big) && !isLiveId(small)) disableLiveSubtitles();
    checkLiveWait();
  }

  // Loads a file or embedded track's cues, once. False when it could not be loaded.
  async function loadSubtitleTrack(id: string): Promise<boolean> {
    if (isLiveId(id) || loadedCues[id]) return true;
    const setupId = videoSetupId;
    loadingSubtitleId = id;
    try {
      let vtt: string | null = null;
      if (id.startsWith("file:")) {
        vtt = (await loadSubtitleFile(id.slice("file:".length)))?.vttContent ?? null;
      } else if (id.startsWith("emb:")) {
        const videoPath = currentVideoPath ?? data.videoPath;
        if (!videoPath) return false;
        try {
          const srt = await invoke<string>("extract_embedded_subtitle", {
            videoPath,
            streamIndex: Number(id.slice("emb:".length)),
          });
          vtt = convertSrtToVtt(srt);
        } catch (err) {
          console.error("Failed to extract embedded subtitle:", err);
          alert("Failed to load embedded subtitle: " + err);
        }
      }
      // A newer video replaced this one while it loaded.
      if (isVideoSetupStale(setupId) || vtt === null) return false;
      loadedCues = { ...loadedCues, [id]: parseVtt(vtt) };
      return true;
    } finally {
      if (loadingSubtitleId === id) loadingSubtitleId = null;
    }
  }

  // Puts a track on a line (0 big, 1 small), or turns the line off with null.
  // The latest choice per line: a slow load (an embedded track extracting) must not
  // replace a choice made on that line meanwhile, None included.
  const lineChoice = [0, 0];

  async function chooseSubtitle(line: 0 | 1, id: string | null): Promise<boolean> {
    const setupId = videoSetupId;
    const choice = ++lineChoice[line];
    if (id && !(await loadSubtitleTrack(id))) return false;
    if (isVideoSetupStale(setupId) || choice !== lineChoice[line]) return false;
    // Choosing a track shows subtitles, even if they were hidden with C.
    if (id) subtitlesEnabled = true;
    if (line === 0) setSubtitleLines(id, smallLine === id ? null : smallLine);
    else setSubtitleLines(bigLine, id);
    return true;
  }

  // Opens a subtitle file (imported, generated or found next to the video) on the big
  // line; the small line stays as it is.
  async function loadSubtitle(path: string, generatedWith?: string) {
    if (!addedSubtitleFiles.some((f) => f.path === path)) {
      addedSubtitleFiles = [...addedSubtitleFiles, { path, generatedWith }];
    } else if (generatedWith) {
      // Generated again, maybe with another model: show the new one. A plain import
      // keeps the label.
      addedSubtitleFiles = addedSubtitleFiles.map((f) => (f.path === path ? { ...f, generatedWith } : f));
    }
    await chooseSubtitle(0, fileTrackId(path));
  }

  function swapSubtitleLines() {
    if (bigLine && smallLine) setSubtitleLines(smallLine, bigLine);
  }

  function toggleSmallLine() {
    if (!smallLine) return;
    smallLineHidden = !smallLineHidden;
    // Hiding a live small line ends any wait for it.
    checkLiveWait();
  }

  function nudgeSubtitleLine(line: 0 | 1, seconds: number) {
    const id = line === 0 ? bigLine : smallLine;
    if (!id) return;
    const next = Math.round(((subtitleOffsets[id] ?? 0) + seconds) * 100) / 100;
    subtitleOffsets[id] = Math.max(-30, Math.min(30, next));
    // A live line's timing changes which moment it needs ready.
    checkLiveWait();
  }

  function resetSubtitleSync(line: 0 | 1) {
    const id = line === 0 ? bigLine : smallLine;
    if (!id) return;
    subtitleOffsets[id] = 0;
    checkLiveWait();
  }

  function formatSubtitleOffset(seconds: number): string {
    if (seconds === 0) return "0.00s";
    return `${seconds > 0 ? "+" : "−"}${Math.abs(seconds).toFixed(2)}s`;
  }

  // HEVC codec warning
  let showHevcWarning = $state(false);
  let isWindows = $state(false);

  // Context menu state
  let showContextMenu = $state(false);
  let contextMenuPosition = $state({ x: 0, y: 0 });
  let showConvertSubmenu = $state(false);

  // "Play next" countdown overlay state
  let showNextVideoOverlay = $state(false);
  let nextVideoPath = $state<string | null>(null);
  let nextVideoName = $state<string>('');
  let nextVideoThumbnail = $state<string>('');
  let nextVideoCountdown = $state(10);
  let nextVideoCountdownTotal = $state(10);
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  // Prevents re-triggering the overlay if the user explicitly cancelled it
  let nextVideoSkipped = false;
  // Set when lookup determined there is no next video; prevents repeated scans
  let nextVideoNotFound = false;
  // Guards against duplicate in-flight startNextVideoCountdown calls
  let nextVideoSearchInFlight = false;
  let nextVideoSearchPromise: Promise<void> | null = null;

  // Audio/Volume state
  let showVolumeMenu = $state(false);
  let volumeMenuAutoTimer: ReturnType<typeof setTimeout>;
  let showAudioMenu = $state(false);
  let audioDevices = $state<MediaDeviceInfo[]>([]);
  let selectedAudioDevice = $state($appSettings.selectedAudioDevice);

  // Web Audio API for volume boost beyond 100%
  let audioCtx: AudioContext | null = null;
  let gainNode: GainNode | null = null;
  let audioSourceConnected = false;

  // Conversion state
  let isConverting = $state(false);
  let conversionProgress = $state(0);
  let conversionMessage = $state("");
  let currentVideoInfo = $state<VideoInfo | null>(null);
  let normalizedFormat = $derived(
    currentVideoInfo?.format?.toUpperCase() ?? "",
  );

  // Hide the OS cursor once the controls have faded during playback, mirroring
  // the controls-visibility signal. Any pointer movement shows the controls,
  // which re-reveals the cursor. Kept visible whenever an interactive overlay
  // is open (context menu, next-video card, conversion) and in PiP (separate
  // window) so the user can always click.
  let cursorHidden = $derived(
    !showControls &&
      isPlaying &&
      viewMode !== "pip" &&
      !showContextMenu &&
      !showNextVideoOverlay &&
      !isConverting,
  );

  // Progress tracking
  let currentVideoPath = $state<string | null>(null);
  let progressSaveInterval: ReturnType<typeof setInterval>;

  // Get context from layout
  const showSettings = getContext<() => void>("showSettings");
  const showSetupDialog = getContext<() => void>("showSetupDialog");
  const getSetupStatus = getContext<() => SetupStatus | null>("setupStatus");

  const setupStatus = $derived(getSetupStatus());
  let disposed = false;
  let videoSetupId = 0;
  let lastSetupRoute = "";

  function getVideoOutputVolume() {
    if (gainNode) return gainNode.gain.value;
    return videoElement?.volume ?? 0;
  }

  function setVideoOutputVolume(value: number) {
    const safeValue = Math.max(0, value);
    if (gainNode) {
      gainNode.gain.value = safeValue;
    } else if (videoElement) {
      videoElement.volume = Math.min(1, safeValue);
    }
  }

  const fadedPlayback = createFadedMediaPlayback({
    getMediaElement: () => videoElement,
    getSyncedMediaElements: () => [backgroundVideo],
    getTargetVolume: () => (isMuted ? 0 : volume),
    getOutputVolume: getVideoOutputVolume,
    setOutputVolume: setVideoOutputVolume,
    onPlayingChange: (playing) => {
      isPlaying = playing;
    },
    fadeInMs: () => getFadeDurationMs(readStorage('glucose_fade')),
    fadeOutMs: () => getFadeDurationMs(readStorage('glucose_fade')),
  });

  $effect(() => {
    setWindowTitle(currentVideoPath ? videoBaseName(currentVideoPath) : null);
  });

  $effect(() => {
    const videoPath = data.videoPath;
    const initialMode = data.initialMode;
    const routeKey = `${videoPath}\0${initialMode}\0${data.restart}`;
    if (!videoPath || routeKey === lastSetupRoute) return;

    lastSetupRoute = routeKey;
    const setupId = ++videoSetupId;
    void Promise.resolve().then(() => setupVideo(videoPath, initialMode, setupId));
  });

  function isVideoSetupStale(setupId: number) {
    return disposed || setupId !== videoSetupId;
  }

  // Single source of truth for native window chrome for the two non-PiP view modes.
  // PiP is intentionally excluded — its window state is owned by the Rust
  // enter_pip_mode/exit_pip_mode commands, which we always feed a cleared baseline
  // (see enterPipMode). The borderless-fullscreen primitives are shared with the audio
  // player via $lib/utils/windowChrome.
  async function applyWindowChrome(mode: NonPipViewMode) {
    if (mode === "fullscreen") {
      await enterBorderlessFullscreen();
    } else {
      await exitBorderlessFullscreen();
    }
  }

  async function applyInitialViewMode(mode: string) {
    const nextMode: NonPipViewMode =
      mode === "fullscreen" ? "fullscreen" : "cinematic";

    if (mode === "pip") {
      if (viewMode !== "pip") {
        await enterPipMode();
      }
      return;
    }

    if (viewMode === "pip") {
      await exitPipMode(nextMode);
    } else {
      await applyWindowChrome(nextMode);
      viewMode = nextMode;
    }
  }

  async function cleanupAudioRemuxFiles() {
    if (audioRemuxPath) {
      invoke("delete_temp_file", { path: audioRemuxPath }).catch(() => {});
      audioRemuxPath = null;
    }
    for (const path of pendingRemuxCleanupPaths) {
      invoke("delete_temp_file", { path }).catch(() => {});
    }
    pendingRemuxCleanupPaths = [];
  }

  async function setupVideo(
    videoPath: string,
    initialMode: string,
    setupId: number,
  ) {
    if (isVideoSetupStale(setupId)) return;

    if (currentVideoPath && currentVideoPath !== videoPath && videoElement && duration > 0) {
      await saveWatchProgress();
      if (isVideoSetupStale(setupId)) return;
    }

    if (progressSaveInterval) {
      clearInterval(progressSaveInterval);
    }

    clearCountdown();
    showNextVideoOverlay = false;
    nextVideoPath = null;
    nextVideoName = "";
    nextVideoSkipped = false;
    nextVideoNotFound = false;
    revokeNextVideoThumbnail();

    disableLiveSubtitles(false, false);
    bigLine = null;
    smallLine = null;
    smallLineHidden = false;
    loadedCues = {};
    subtitleOffsets = {};
    addedSubtitleFiles = [];
    loadingSubtitleId = null;
    embeddedSubtitleTracks = [];
    nearbySubtitles = [];
    subtitlesEnabled = true;

    await cleanupAudioRemuxFiles();
    if (isVideoSetupStale(setupId)) return;

    embeddedAudioTracks = [];
    selectedAudioTrackIndex = null;
    isRemuxingAudio = false;
    pendingSeekTime = null;
    pendingPaused = null;
    currentVideoInfo = null;
    showHevcWarning = false;
    currentTime = 0;
    duration = 0;
    videoSrc = convertFileSrc(videoPath);
    currentVideoPath = videoPath;

    await applyInitialViewMode(initialMode);
    if (isVideoSetupStale(setupId)) return;

    // Auto-detect subtitles: external file first, then embedded tracks.
    // These are split into separate try/catch blocks so a failure in the
    // external lookup doesn't prevent embedded tracks from being discovered.
    let externalSubtitleLoaded = false;
    try {
      const subtitlePath = await invoke<string | null>(
        "find_subtitle_for_video",
        { videoPath },
      );
      if (isVideoSetupStale(setupId)) return;
      if (subtitlePath) {
        console.log("Auto-loading subtitle:", subtitlePath);
        await loadSubtitle(subtitlePath);
        if (isVideoSetupStale(setupId)) return;
        externalSubtitleLoaded = true;
      }
    } catch (err) {
      console.log("External subtitle lookup failed:", err);
    }

    if (isVideoSetupStale(setupId)) return;

    // List subtitle files nearby for the subtitle menu; the exact match (if any) was
    // already loaded above.
    invoke<NearbySubtitle[]>("find_nearby_subtitles", { videoPath })
      .then((found) => {
        if (!isVideoSetupStale(setupId)) nearbySubtitles = found;
      })
      .catch((err) => console.log("Nearby subtitle lookup failed:", err));

    try {
      // Always detect embedded tracks so the subtitle menu can list them
      const tracks = await invoke<EmbeddedSubtitleTrack[]>(
        "get_embedded_subtitle_tracks",
        { videoPath },
      );
      if (isVideoSetupStale(setupId)) return;
      embeddedSubtitleTracks = tracks;

      // Auto-load the first embedded track when no external file was found
      if (!externalSubtitleLoaded && tracks.length > 0) {
        await chooseSubtitle(0, embeddedTrackId(tracks[0].index));
        if (isVideoSetupStale(setupId)) return;
      }
    } catch (err) {
      console.log("Embedded subtitle detection failed:", err);
    }

    try {
      const audioTracks = await invoke<EmbeddedAudioTrack[]>(
        "get_embedded_audio_tracks",
        { videoPath },
      );
      if (isVideoSetupStale(setupId)) return;
      embeddedAudioTracks = audioTracks;
      if (audioTracks.length > 0) {
        const defaultTrack = audioTracks.find((t) => t.is_default);
        selectedAudioTrackIndex = defaultTrack ? defaultTrack.index : audioTracks[0].index;
      }
    } catch (err) {
      console.log("Embedded audio track detection failed:", err);
    }

    // Uses this check's own answer: a newer check (the model menu opening meanwhile) may
    // still be running and has not set the shared value yet.
    const liveModelInstalled = await refreshLiveModelAvailable();
    if (isVideoSetupStale(setupId)) return;

    // Optional: start live subtitles when the video came with none. Only when a
    // live-capable model is installed and there is audio, so it never surfaces an error
    // by itself.
    if (
      !bigLine &&
      embeddedSubtitleTracks.length === 0 &&
      embeddedAudioTracks.length > 0 &&
      getAutoLiveSubtitles(readStorage(AUTO_LIVE_SUBTITLES_KEY)) &&
      liveModelInstalled
    ) {
      enableLiveSubtitles(true);
    }

    try {
      const info = await invoke<VideoInfo>("get_video_info", { videoPath });
      if (isVideoSetupStale(setupId)) return;
      currentVideoInfo = info;
      if (info.videoCodec === "hevc") {
        // readyState >= 2 (HAVE_CURRENT_DATA) means the browser has already
        // decoded at least one frame — codec is working, no warning needed.
        showHevcWarning = !videoElement || videoElement.readyState < 2;
      } else {
        showHevcWarning = false;
      }
    } catch (err) {
      console.log("Video codec detection failed:", err);
    }
  }

  onMount(() => {
    disposed = false;
    const unsubs: UnlistenFn[] = [];
    const platform = navigator.platform.toLowerCase();
    const userAgent = navigator.userAgent.toLowerCase();
    isWindows = platform.includes("win") || userAgent.includes("windows");

    // Register Tauri event listeners
    (async () => {
      const results = await Promise.allSettled([
        // Listen for subtitle generation progress
        listen<{ stage: string; progress: number; message: string }>(
          "subtitle-generation-progress",
          (event) => {
            const { stage, progress, message } = event.payload;
            generationProgress = progress;
            generationMessage = message;

            if (stage === "transcribing") {
              // Start timing from the initial 50% event so elapsed and whisperFraction
              // share the same baseline — both measured from progress=50, not the first callback.
              if (transcriptionStartTime === 0) {
                transcriptionStartTime = Date.now();
              }
              // Overlay a live "~X remaining" estimate once we have enough data
              if (transcriptionStartTime > 0) {
                const whisperFraction = (progress - 50) / 40; // 0–1 within transcription
                const elapsed = (Date.now() - transcriptionStartTime) / 1000;
                if (whisperFraction > 0.05 && elapsed > 1) {
                  const remaining = (elapsed / whisperFraction) * (1 - whisperFraction);
                  generationMessage = `Transcribing... ${formatEstimatedTime(remaining)} remaining`;
                }
              }
              // Reset the watchdog — if 60 s pass with no transcription event,
              // whisper has likely hung and we surface a warning.
              if (watchdogTimer !== null) clearTimeout(watchdogTimer);
              watchdogTimer = setTimeout(() => {
                if (isGeneratingSubtitles) {
                  generationMessage =
                    "Still running — Whisper may be processing slowly on this machine. Please wait.";
                }
              }, 60_000);
            } else if (stage === "complete") {
              if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; }
              isCancelling = false;
              setTimeout(() => {
                isGeneratingSubtitles = false;
                generationProgress = 0;
                generationMessage = "";
              }, 500);
            } else if (stage === "cancelled") {
              if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; }
              isCancelling = false;
              isGeneratingSubtitles = false;
              generationProgress = 0;
              generationMessage = "";
            } else if (stage === "error") {
              if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; }
              isCancelling = false;
              isGeneratingSubtitles = false;
              generationProgress = 0;
              generationMessage = "";
            }
          },
        ),
        // Listen for conversion progress
        listen<{ stage: string; progress: number; message: string }>(
          "conversion-progress",
          (event) => {
            conversionProgress = event.payload.progress;
            conversionMessage = event.payload.message;

            if (event.payload.stage === "complete") {
              setTimeout(() => {
                isConverting = false;
                conversionProgress = 0;
                conversionMessage = "";
              }, 2000);
            } else if (event.payload.stage === "error") {
              isConverting = false;
            }
          },
        ),
        listen<LiveSubtitleChunk>("live-subtitle-chunk", (event) =>
          handleLiveChunk(event.payload),
        ),
        listen<LiveSubtitleChunkStart>("live-subtitle-chunk-start", (event) => {
          const chunk = event.payload;
          if (!liveActive || chunk.session_id !== liveSession) return;
          liveChunkWork = {
            start: chunk.start,
            end: chunk.end,
            expectedMs: chunk.expected_ms,
            startedAt: performance.now(),
          };
        }),
        listen<LiveSubtitleStatus>("live-subtitle-status", (event) => {
          const status = event.payload;
          if (!liveActive || status.session_id !== liveSession) return;
          liveState = status.state;
          if (status.state === "loading") liveLoadingMessage = status.message;
          // A model loading mid-chunk (or the worker stopping) leaves the chunk's time
          // estimate meaningless.
          if (status.state !== "running") liveChunkWork = null;
          // Each restart (a seek) reports it again; once dismissed it stays away.
          if (status.state === "running" && status.message && status.message !== liveNoticeDismissed) {
            liveNotice = status.message;
          }
          if (status.state === "error") liveError = status.message;
          checkLiveWait();
        }),
        createPipWindowSettler(() => viewMode === "pip"),
      ]);

      for (const r of results) {
        if (r.status === "fulfilled") {
          const un = r.value;
          if (disposed) {
            try {
              un();
            } catch (e) {
              console.error("Unlisten failed", e);
            }
          } else {
            unsubs.push(un);
          }
        } else {
          console.error("Failed to register Tauri listener:", r.reason);
        }
      }
    })();

    // Load audio devices
    loadAudioDevices();

    // Keyboard shortcuts
    document.addEventListener("keydown", handleKeyPress);
    document.addEventListener("click", handleClickOutside);

    let unlistenResized: (() => void) | undefined;
    let resizeTimer: ReturnType<typeof setTimeout>;
    getCurrentWindow().isMaximized().then(v => { isMaximized = v; });
    getCurrentWindow().onResized(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        getCurrentWindow().isMaximized().then(v => { isMaximized = v; }).catch(() => {});
      }, 150);
    }).then(fn => { if (disposed) { fn(); } else { unlistenResized = fn; } });

    // Focus-tied always-on-top: in fullscreen we pin the window above the (topmost)
    // taskbar, but release the pin while glucose is unfocused so the user can Alt-Tab
    // to other windows. Only fullscreen is affected — PiP must stay pinned even when
    // blurred (its always-on-top is owned by Rust), and cinematic is never pinned.
    let unlistenFocus: (() => void) | undefined;
    let focusTimer: ReturnType<typeof setTimeout>;
    getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (viewMode === "fullscreen") {
        clearTimeout(focusTimer);
        const win = getCurrentWindow();
        if (focused) {
          focusTimer = setTimeout(() => {
            if (viewMode !== "fullscreen") return;
            win.setAlwaysOnTop(true).catch(() => {});
          }, 200);
        } else {
          // Delay dropping always-on-top to check if the window was actually minimized (e.g. via Win+D)
          // If we drop alwaysOnTop while it's minimizing, it crashes the Windows DWM Z-order.
          focusTimer = setTimeout(async () => {
            if (viewMode !== "fullscreen") return;
            try {
              if (!(await win.isMinimized())) {
                await win.setAlwaysOnTop(false);
              }
            } catch (e) {}
          }, 150);
        }
      }
    }).then(fn => { if (disposed) { fn(); } else { unlistenFocus = fn; } });

    return () => {
      disposed = true;
      videoSetupId++;
      if (resizeTimer) clearTimeout(resizeTimer);
      if (focusTimer) clearTimeout(focusTimer);
      // Clear progress save interval
      if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
      }
      // Save progress one last time before unmount
      if (videoElement && currentVideoPath && duration > 0) {
        saveWatchProgress();
      }
      if (liveActive) {
        disableLiveSubtitles(false);
      } else {
        // Live mode may have been on for an earlier video in this player; a video change
        // keeps its models loaded (see disableLiveSubtitles), so release them now.
        invoke("stop_live_subtitles", { unload: true, request: newLiveRequest() }).catch(() => {});
      }
      // Clean up audio remux temp files
      if (audioRemuxPath) {
        invoke("delete_temp_file", { path: audioRemuxPath }).catch(() => {});
        audioRemuxPath = null;
      }
      for (const path of pendingRemuxCleanupPaths) {
        invoke("delete_temp_file", { path }).catch(() => {});
      }
      pendingRemuxCleanupPaths = [];
      // Unregister event listeners
      for (const un of unsubs) {
        try {
          un();
        } catch (e) {
          console.error("Unlisten failed", e);
        }
      }
      document.removeEventListener("keydown", handleKeyPress);
      document.removeEventListener("click", handleClickOutside);
      unlistenResized?.();
      unlistenFocus?.();
      if (viewMode === "pip") {
        exitNativePipWindow().catch(() => resetPipBodyBackground());
      }
      if (viewMode === "fullscreen") {
        // Fully exit fullscreen on unmount: restore the pre-fullscreen geometry,
        // resizability and drop the always-on-top pin, so navigating back to the
        // gallery doesn't leave the window full-monitor-sized or stuck non-resizable.
        exitBorderlessFullscreen().catch(() => {});
      }
      // Clear subtitle generation watchdog
      if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; }
      // Clear volume menu auto-hide timer
      clearTimeout(volumeMenuAutoTimer);
      controls.destroy();
      clearCountdown();
      revokeNextVideoThumbnail();
      fadedPlayback.destroy();
      // Close Web Audio context to free resources
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
        gainNode = null;
        audioSourceConnected = false;
      }
    };
  });

  async function handleKeyPress(e: KeyboardEvent) {
    const target = e.target as Element | null;
    if (target) {
      const tag = (target as HTMLElement).tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        (target as HTMLElement).isContentEditable ||
        target.closest(".style-panel")
      ) {
        return;
      }
    }

    if (e.key === "Escape") {
      e.preventDefault();
      if (viewMode === "pip") {
        await exitPipMode("cinematic");
      } else if (viewMode === "fullscreen") {
        await applyWindowChrome("cinematic");
        viewMode = "cinematic";
      } else {
        await goHome();
      }
      return;
    }

    // Home/Back
    if (e.key === "Backspace") {
      e.preventDefault();
      goHome();
      return;
    }

    // Alt+C swaps the two subtitle lines; Shift+C hides or shows the small one.
    if (e.code === "KeyC" && e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      swapSubtitleLines();
      return;
    }
    if (e.code === "KeyC" && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggleSmallLine();
      return;
    }

    // Number keys 0-9 for scrubbing
    if (e.key >= "0" && e.key <= "9") {
      e.preventDefault();
      const percentage = parseInt(e.key) * 0.1;
      scrubToPercentage(percentage);
      return;
    }

    switch (e.key) {
      case " ":
      case "k":
        e.preventDefault();
        togglePlay();
        break;
      case "f":
        toggleViewMode();
        break;
      case "p":
        e.preventDefault();
        togglePipMode();
        break;
      case "m":
        toggleMute();
        flashVolumeMenu();
        break;
      case "c":
      case "s":
        e.preventDefault();
        toggleSubtitles();
        break;
      case "ArrowLeft":
        e.preventDefault();
        skip(-5);
        break;
      case "ArrowRight":
        e.preventDefault();
        skip(5);
        break;
      case "ArrowUp":
        e.preventDefault();
        adjustVolume(0.1);
        break;
      case "ArrowDown":
        e.preventDefault();
        adjustVolume(-0.1);
        break;
    }
  }

  async function saveWatchProgress() {
    if (!currentVideoPath || !videoElement || duration <= 0) return;

    const currentTime = videoElement.currentTime;
    const videoDuration = duration;

    try {
      await invoke("save_watch_progress", {
        videoPath: currentVideoPath,
        currentTime: currentTime,
        duration: videoDuration,
      });

      // Update local state
      const timestamp = Date.now() / 1000;
      watchProgressStore.setProgress(currentVideoPath, {
        path: currentVideoPath,
        current_time: currentTime,
        duration: videoDuration,
        last_watched: timestamp,
      });
    } catch (err) {
      console.error("Failed to save watch progress:", err);
    }
  }

  function formatCodecLabel(codec: string): string {
    switch (codec) {
      case "subrip":
      case "srt":
      case "mov_text":
        return "SRT";
      case "ass":
      case "ssa":
        return "ASS";
      case "webvtt":
        return "VTT";
      default:
        return codec.toUpperCase();
    }
  }

  async function openSubtitleDialog() {
    const result = await invoke<string | null>("open_subtitle_dialog");
    if (result) {
      await loadSubtitle(result);
    }
  }

  function toggleSubtitles() {
    if (!bigLine) return;
    subtitlesEnabled = !subtitlesEnabled;
    checkLiveWait();
  }

  async function goHome() {
    if (videoElement && isPlaying) {
      await fadedPlayback.pause();
    }

    // Save progress before going home
    if (currentVideoPath && videoElement && duration > 0) {
      await saveWatchProgress();
    }

    // Clear progress save interval
    if (progressSaveInterval) {
      clearInterval(progressSaveInterval);
    }

    if (viewMode === "pip") {
      await exitPipMode("cinematic");
    }

    await goto("/");
  }

  let isMaximized = $state(false);

  async function minimizeApp() {
    await getCurrentWindow().minimize();
  }

  async function toggleMaximize() {
    // While in fullscreen the button acts as "restore" — exit fullscreen back to the
    // windowed cinematic view (an OS-maximize is meaningless when we already fill the
    // whole screen). Otherwise it's the normal maximize/restore toggle.
    if (viewMode === "fullscreen") {
      await applyWindowChrome("cinematic");
      viewMode = "cinematic";
      return;
    }
    await getCurrentWindow().toggleMaximize();
  }

  async function closeApp() {
    if (videoElement && isPlaying) {
      await fadedPlayback.pause();
    }

    if (viewMode === "pip") {
      await savePipWindowLayout().catch(() => {});
    }

    try {
      const { exit } = await import("@tauri-apps/plugin-process");
      await exit(0);
    } catch (err) {
      console.error("Failed to exit app:", err);
      try {
        const window = getCurrentWindow();
        await window.close();
      } catch (fallbackErr) {
        console.error("Fallback close also failed:", fallbackErr);
      }
    }
  }

  async function togglePlay() {
    if (!videoElement) return;
    if (liveWaiting) {
      // Playing by hand during a wait means "don't wait for this gap".
      liveWaiting = false;
      liveWaitOverride = true;
    }
    if (!isPlaying) {
      setupAudioContext();
      if (audioCtx?.state === "suspended") await audioCtx.resume();
      try {
        await fadedPlayback.play();
      } catch (err) {
        console.log("Play prevented:", err);
      }
    } else {
      await fadedPlayback.pause();
    }
  }

  function skip(seconds: number) {
    if (!videoElement) return;
    videoElement.currentTime += seconds;
  }

  function scrubToPercentage(percentage: number) {
    if (!videoElement || !duration) return;
    const targetTime = duration * percentage;

    if (
      "fastSeek" in videoElement &&
      typeof (videoElement as any).fastSeek === "function"
    ) {
      (videoElement as any).fastSeek(targetTime);
    } else {
      videoElement.currentTime = targetTime;
    }
  }

  function flashVolumeMenu() {
    // The key press shows the controls for a moment. Outside PiP the open menu also holds
    // them up until it closes; in PiP, which hides the menu, the activity alone does.
    controls.activity("volume key");
    showVolumeMenu = true;
    clearTimeout(volumeMenuAutoTimer);
    volumeMenuAutoTimer = setTimeout(() => {
      showVolumeMenu = false;
    }, 1500);
  }

  function toggleMute() {
    if (!videoElement) return;
    isMuted = !isMuted;
    videoElement.muted = isMuted;
    fadedPlayback.syncOutputVolume();
    appSettings.updateMuted(isMuted);
  }

  function adjustVolume(delta: number) {
    if (!videoElement) return;
    setPlaybackVolume(volume + delta);
    flashVolumeMenu();
  }

  function setPlaybackVolume(newVolume: number) {
    if (!videoElement) return;
    volume = Math.max(0, Math.min(2, newVolume));
    if (isMuted && newVolume > 0) {
      isMuted = false;
    }
    videoElement.muted = isMuted;
    fadedPlayback.syncOutputVolume();
    appSettings.updateVolume(volume);
    appSettings.updateMuted(isMuted);
  }

  function startScrubbing(e: MouseEvent) {
    if (!videoElement) return;
    isScrubbing = true;
    wasPlayingBeforeScrub = isPlaying;
    if (wasPlayingBeforeScrub) {
      fadedPlayback.pauseNow();
    }

    const progressBar = e.currentTarget as HTMLElement;

    const updateProgress = (clientX: number) => {
      const rect = progressBar.getBoundingClientRect();
      const percent = Math.max(
        0,
        Math.min(1, (clientX - rect.left) / rect.width),
      );
      const newTime = percent * duration;

      if ("fastSeek" in videoElement!) {
        (videoElement as any).fastSeek(newTime);
      } else {
        videoElement!.currentTime = newTime;
      }
    };

    updateProgress(e.clientX);

    const handleMouseMove = (e: MouseEvent) => {
      if (isScrubbing) {
        updateProgress(e.clientX);
      }
    };

    const handleMouseUp = () => {
      isScrubbing = false;
      handleLiveSeek();
      if (wasPlayingBeforeScrub) {
        fadedPlayback.play().catch((err) => {
          console.log("Play prevented:", err);
        });
      }
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  }

  async function togglePipMode() {
    if (viewMode === "pip") {
      await exitPipMode("cinematic");
    } else {
      await enterPipMode();
    }
  }

  async function toggleViewMode() {
    // F is a pure fullscreen toggle; P owns PiP. From PiP, F exits to fullscreen
    // so the key always means "go fullscreen" unless we're already there.
    if (viewMode === "pip") {
      await exitPipMode("fullscreen");
      return;
    }

    const nextMode: NonPipViewMode =
      viewMode === "fullscreen" ? "cinematic" : "fullscreen";
    await applyWindowChrome(nextMode);
    viewMode = nextMode;
  }

  async function enterPipMode() {
    try {
      const wasPlaying = isPlaying;
      // Clear native fullscreen/always-on-top before entering PiP so the Rust
      // enter_pip_mode snapshot captures a clean windowed baseline. PiP sets its own
      // always-on-top, and exit_pip_mode restores exactly what we leave here — keeping
      // that baseline cleared guarantees the Rust save/restore never re-applies a stale
      // fullscreen/always-on-top that would fight applyWindowChrome on the way out.
      await applyWindowChrome("cinematic");
      await enterNativePipWindow();
      viewMode = "pip";
      await applyPipVideoMode(videoElement, true, wasPlaying, () =>
        fadedPlayback.play({ fade: false }),
      );
    } catch (err) {
      console.error("Failed to enter PiP mode:", err);
    }
  }

  async function exitPipMode(nextMode: NonPipViewMode) {
    try {
      const wasPlaying = isPlaying;
      await exitNativePipWindow();
      // exit_pip_mode (Rust) restores the pre-PiP geometry; explicitly enforce the
      // fullscreen/always-on-top chrome for the mode we're actually returning to so
      // the OS window state and viewMode can never disagree.
      await applyWindowChrome(nextMode);
      viewMode = nextMode;
      await applyPipVideoMode(videoElement, false, wasPlaying, () =>
        fadedPlayback.play({ fade: false }),
      );
    } catch (err) {
      console.error("Failed to exit PiP mode:", err);
    }
  }

  // Pointer movement or a press anywhere over the player counts as activity. Moving
  // onto the controls also shows them through the hover hold, so a pointermove dropped
  // by a busy WebView is not the only way back. (Not pointerover: it fires when the
  // element under a resting pointer changes, e.g. the close button fading, which would
  // keep bringing the controls back.)
  function handlePlayerPointerActivity(e: PointerEvent) {
    showCloseButton = true;
    clearTimeout(hideCloseButtonTimeout);
    hideCloseButtonTimeout = setTimeout(() => {
      showCloseButton = false;
    }, 1000);

    controls.activity(`pointer ${e.type}`);
  }

  function closeSubtitleStylePanel() {
    showSubtitleStylePanel = false;
  }

  // Open menus, the style panel and scrubbing keep the controls up while they last.
  // Not menus in PiP: its controls hide them, so an open one there would keep the
  // controls up for good.
  $effect(() => {
    controls.hold(
      "menu",
      viewMode !== "pip" && (showVolumeMenu || showSubtitleMenu || showAudioMenu),
    );
  });
  $effect(() => {
    controls.hold("panel", showSubtitleStylePanel);
  });
  $effect(() => {
    controls.hold("scrub", isScrubbing);
  });

  function handleClickOutside(e: MouseEvent) {
    const target = e.target as HTMLElement;
    if (showVolumeMenu && !target.closest(".volume-control")) {
      showVolumeMenu = false;
    }
    if (showSubtitleMenu && !target.closest(".subtitle-control")) {
      showSubtitleMenu = false;
      subtitleAddPanel = "closed";
    }
    if (showContextMenu && !target.closest(".context-menu")) {
      showContextMenu = false;
    }
    if (showSubtitleStylePanel && !target.closest(".style-panel") && !target.closest(".subtitle-control")) {
      closeSubtitleStylePanel();
    }
  }

  async function handleContextMenu(e: MouseEvent) {
    e.preventDefault();
    contextMenuPosition = { x: e.clientX, y: e.clientY };
    showContextMenu = true;
    showConvertSubmenu = false;

    // Load video info for conversion estimates
    if (currentVideoPath) {
      try {
        currentVideoInfo = await invoke<VideoInfo>("get_video_info", {
          videoPath: currentVideoPath,
        });
      } catch (err) {
        console.error("Failed to get video info:", err);
      }
    }
  }

  function estimateConvertedSize(format: string): string {
    if (!currentVideoInfo) return "~? MB";

    let ratio = 1.0;
    switch (format) {
      case "mp4":
        ratio = 0.85;
        break;
      case "webm":
        ratio = 0.7;
        break;
      case "mkv":
        ratio = 0.9;
        break;
    }

    const estimatedSize = currentVideoInfo.sizeMb * ratio;
    return `~${estimatedSize.toFixed(0)} MB`;
  }

  async function startConversion(format: string) {
    if (!currentVideoPath) return;

    showContextMenu = false;
    isConverting = true;
    conversionProgress = 0;
    conversionMessage = `Starting conversion to ${format.toUpperCase()}...`;

    try {
      const outputPath = await invoke<string>("convert_video", {
        videoPath: currentVideoPath,
        targetFormat: format,
      });

      console.log("Video converted successfully:", outputPath);
    } catch (err) {
      console.error("Failed to convert video:", err);
      alert(`Conversion failed: ${err}`);
      isConverting = false;
      conversionProgress = 0;
      conversionMessage = "";
    }
  }

  function handleTimeUpdate() {
    if (!videoElement) return;
    currentTime = videoElement.currentTime;
    if (liveActive && Date.now() - livePlayheadSentAt > 1000) {
      livePlayheadSentAt = Date.now();
      invoke("update_live_subtitles_playhead", { time: currentTime }).catch(() => {});
    }
    checkLiveWait();
    // Sync background video
    if (
      backgroundVideo &&
      Math.abs(backgroundVideo.currentTime - videoElement.currentTime) > 0.1
    ) {
      backgroundVideo.currentTime = videoElement.currentTime;
    }

    // Trigger "play next" overlay 10 seconds before the end
    if (
      duration > 12 &&
      currentTime >= duration - 10 &&
      !showNextVideoOverlay &&
      countdownInterval === null &&
      !nextVideoSearchInFlight &&
      !nextVideoSkipped &&
      !nextVideoNotFound
    ) {
      const behavior = getEndBehavior(readStorage('glucose_end_behavior'));
      if (behavior === 'next') {
        startNextVideoCountdown();
      }
    }

    // Reset skip flag if user scrubs back far enough from the end
    if ((nextVideoSkipped || nextVideoNotFound) && currentTime < duration - 15) {
      nextVideoSkipped = false;
      nextVideoNotFound = false;
    }
  }

  function videoBaseName(path: string): string {
    const fileName = path.split(/[\\/]/).pop() ?? path;
    const lastDot = fileName.lastIndexOf('.');
    return lastDot > 0 ? fileName.substring(0, lastDot) : fileName;
  }

  function clearCountdown() {
    if (countdownInterval !== null) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  async function startNextVideoCountdown() {
    if (nextVideoSearchInFlight) return;
    nextVideoSearchInFlight = true;
    nextVideoSearchPromise = (async () => {
    const requestedForPath = currentVideoPath;
    try {
      const [videos, progressData] = await Promise.all([
        invoke<VideoFile[]>('get_recent_videos'),
        invoke<Record<string, WatchProgress>>('get_all_watch_progress'),
      ]);

      if (disposed || currentVideoPath !== requestedForPath) return;
      if (getEndBehavior(readStorage('glucose_end_behavior')) !== 'next') return;

      const filterPref = readStorage('glucose_filter') ?? 'all';
      if (filterPref === 'audio') { nextVideoNotFound = true; return; }

      // Filter out unavailable/cloud-only and audio-only files
      const available = videos.filter(v => !v.is_cloud_only && !isAudio(v.path));
      if (available.length === 0) { nextVideoNotFound = true; return; }

      // Normalize path separators for robust comparison on Windows
      const normalize = (p: string) => p.replace(/\\/g, '/');
      const normalizedCurrent = normalize(requestedForPath ?? '');

      // Match gallery sort order
      const sortPref = readStorage('glucose_sort') ?? 'watched';
      let sorted: VideoFile[];
      if (sortPref === 'watched') {
        sorted = [...available].sort((a, b) => {
          const aTime = progressData[a.path]?.last_watched ?? 0;
          const bTime = progressData[b.path]?.last_watched ?? 0;
          return (bTime - aTime) || (b.modified - a.modified);
        });
      } else {
        sorted = available;
      }

      const currentIdx = sorted.findIndex(v => normalize(v.path) === normalizedCurrent);
      if (currentIdx === -1 || currentIdx >= sorted.length - 1) { nextVideoNotFound = true; return; }
      if (disposed || !videoElement || duration - videoElement.currentTime > 10) return;

      const next = sorted[currentIdx + 1];
      nextVideoPath = next.path;
      nextVideoName = videoBaseName(next.path);
      nextVideoThumbnail = '';
      const remaining = videoElement
        ? Math.max(1, Math.ceil(duration - videoElement.currentTime))
        : 10;
      nextVideoCountdown = remaining;
      nextVideoCountdownTotal = remaining;
      showNextVideoOverlay = true;

      // Generate thumbnail async — overlay shows immediately, thumbnail fills in
      generateThumbnail(next.path, undefined, () => disposed).then(url => {
        if (disposed || nextVideoPath !== next.path) {
          return;
        }
        nextVideoThumbnail = url;
      });

      countdownInterval = setInterval(() => {
        if (disposed) {
          clearCountdown();
          return;
        }
        if (getEndBehavior(readStorage('glucose_end_behavior')) !== 'next') {
          clearCountdown();
          showNextVideoOverlay = false;
          nextVideoPath = null;
          return;
        }
        if (videoElement?.paused || videoElement?.seeking) return;
        const remaining = videoElement
          ? Math.max(0, Math.ceil(videoElement.duration - videoElement.currentTime))
          : 0;
        nextVideoCountdown = remaining;
        if (remaining <= 0) {
          clearCountdown();
          playNextVideo();
        }
      }, 1000);
    } catch (err) {
      console.error('Failed to find next video:', err);
    } finally {
      if (!disposed) {
        nextVideoSearchInFlight = false;
        nextVideoSearchPromise = null;
      }
    }
    })();
    await nextVideoSearchPromise;
  }

  function revokeNextVideoThumbnail() {
    if (nextVideoThumbnail) {
      nextVideoThumbnail = '';
    }
  }

  async function playNextVideo() {
    if (!nextVideoPath) return;
    const path = nextVideoPath;
    nextVideoPath = null;
    clearCountdown();
    revokeNextVideoThumbnail();
    showNextVideoOverlay = false;
    await saveWatchProgress();
    const encodedPath = encodeURIComponent(path);
    try {
      await goto(`/player/${encodedPath}?mode=${viewMode}`);
    } catch (err) {
      console.error('Failed to navigate to next video:', err);
    }
  }

  function cancelNextVideo() {
    clearCountdown();
    showNextVideoOverlay = false;
    nextVideoPath = null;
    revokeNextVideoThumbnail();
    nextVideoSkipped = true;
  }

  async function handleEnded() {
    fadedPlayback.pauseNow();
    await saveWatchProgress();

    const behavior = getEndBehavior(readStorage('glucose_end_behavior'));
    if (behavior === 'loop') {
      if (videoElement) {
        videoElement.currentTime = 0;
        await fadedPlayback.play();
      }
    } else if (behavior === 'next') {
      if (showNextVideoOverlay) {
        // Card was already showing — video reached the end naturally, play next immediately
        playNextVideo();
      } else if (!nextVideoSkipped) {
        // Overlay never started — either a short video or the scan was still in flight.
        // Await the in-flight search if one exists, otherwise start a fresh one.
        await (nextVideoSearchPromise ?? startNextVideoCountdown());
        if (nextVideoPath) {
          clearCountdown();
          playNextVideo();
        }
      }
    }
  }

  async function handleLoadedMetadata() {
    if (!videoElement) return;
    const wasPaused = pendingPaused ?? false;
    pendingPaused = null;
    duration = videoElement.duration;

    // When switching audio tracks, jump straight to the saved position.
    // Otherwise restore watch progress from the database.
    const videoPathBeforeAwait = currentVideoPath;
    if (pendingSeekTime !== null) {
      videoElement.currentTime = pendingSeekTime;
      pendingSeekTime = null;
    } else if (currentVideoPath && !data.restart) {
      await invoke<WatchProgress | null>("get_watch_progress", {
        videoPath: currentVideoPath,
      })
        .then((progress) => {
          if (progress && videoElement && progress.duration > 0) {
            const progressPercent = progress.current_time / progress.duration;
            if (progressPercent > 0.05 && progressPercent < 0.95) {
              videoElement.currentTime = progress.current_time;
            }
          }
        })
        .catch((err) => console.error("Failed to load watch progress:", err));
    }

    // Bail if component unmounted or video changed during await
    if (!videoElement || currentVideoPath !== videoPathBeforeAwait) return;

    if (liveStartWhenReady) {
      liveStartWhenReady = false;
      if (liveActive && liveKey) {
        const target = findRange(liveRanges, videoElement.currentTime)?.[1] ?? videoElement.currentTime;
        if (duration > 0 && target >= duration - 0.5) {
          liveWorkerPos = target;
          liveState = "done";
        } else {
          startLiveSubtitlesAt(target);
        }
      }
    }

    // Set up interval to save progress every 5 seconds
    if (progressSaveInterval) {
      clearInterval(progressSaveInterval);
    }
    progressSaveInterval = setInterval(() => {
      if (videoElement && currentVideoPath && duration > 0) {
        saveWatchProgress();
      }
    }, 5000);

    // Set up Web Audio API for volume boost, then auto-play
    setupAudioContext();
    if (audioCtx?.state === "suspended") await audioCtx.resume();
    
    if (!wasPaused) {
      fadedPlayback.play().catch((err) => {
        console.log("Auto-play prevented:", err);
      });
    } else {
      fadedPlayback.pauseNow();
    }

    // Show controls briefly when video loads
    controls.activity("video loaded", 3000);
  }

  function handleProgressHover(e: MouseEvent) {
    if (!videoElement || !previewVideo || isScrubbing) return;

    const progressBar = e.currentTarget as HTMLElement;
    const rect = progressBar.getBoundingClientRect();
    const percent = Math.max(
      0,
      Math.min(1, (e.clientX - rect.left) / rect.width),
    );

    previewTime = percent * duration;
    previewPosition = e.clientX - rect.left;
    showPreview = true;

    // Throttle preview seeks with requestAnimationFrame
    if (previewRaf !== null) cancelAnimationFrame(previewRaf);
    previewRaf = requestAnimationFrame(() => {
      if (previewVideo) previewVideo.currentTime = previewTime;
      previewRaf = null;
    });
  }

  function handleProgressLeave() {
    showPreview = false;
    // Cancel any pending preview seek
    if (previewRaf !== null) {
      cancelAnimationFrame(previewRaf);
      previewRaf = null;
    }
  }

  function handleProgressKeydown(e: KeyboardEvent) {
    if (!videoElement || !duration) return;

    let handled = false;
    let newTime = currentTime;
    const step = duration * 0.01; // 1% of duration

    switch (e.key) {
      case "ArrowLeft":
        newTime = Math.max(0, currentTime - step);
        handled = true;
        break;
      case "ArrowRight":
        newTime = Math.min(duration, currentTime + step);
        handled = true;
        break;
      case "Home":
        newTime = 0;
        handled = true;
        break;
      case "End":
        newTime = duration;
        handled = true;
        break;
    }

    if (handled) {
      e.preventDefault();
      videoElement.currentTime = newTime;
      currentTime = newTime;
    }
  }

  function drawPreview() {
    if (!previewVideo || !previewCanvas) return;

    const ctx = previewCanvas.getContext("2d");
    if (!ctx) return;

    ctx.drawImage(
      previewVideo,
      0,
      0,
      previewCanvas.width,
      previewCanvas.height,
    );
  }

  async function loadAudioDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputDevices = devices.filter(
        (device) => device.kind === "audiooutput",
      );
      audioDevices = outputDevices;
    } catch (err) {
      console.error("Failed to load audio devices:", err);
    }
  }

  function formatAudioTrackLabel(track: EmbeddedAudioTrack): string {
    if (track.title) return track.title;
    if (track.language) return track.language.toUpperCase();
    return `Track ${track.index}`;
  }

  function formatChannelLabel(channels: number | null): string {
    if (channels === null) return "";
    if (channels === 1) return "Mono";
    if (channels === 2) return "Stereo";
    if (channels === 6) return "5.1";
    if (channels === 8) return "7.1";
    return `${channels}ch`;
  }

  async function switchEmbeddedAudioTrack(track: EmbeddedAudioTrack) {
    if (!videoElement || !data.videoPath) return;
    if (selectedAudioTrackIndex === track.index) return;

    isRemuxingAudio = true;
    const currentVideoPathAtCall = data.videoPath;

    try {
      const tempPath = await invoke<string>("remux_with_audio_track", {
        videoPath: data.videoPath,
        audioStreamIndex: track.index,
      });

      if (!videoElement || data.videoPath !== currentVideoPathAtCall) {
        invoke("delete_temp_file", { path: tempPath }).catch(() => {});
        return;
      }

      const preSwitchTime = videoElement.currentTime;
      const preSwitchPaused = videoElement.paused;

      if (audioRemuxPath) {
        pendingRemuxCleanupPaths.push(audioRemuxPath);
      }

      audioRemuxPath = tempPath;
      selectedAudioTrackIndex = track.index;
      if (liveActive && liveKey) {
        // Each track has its own cues and cache; keep the old track's for switching back.
        flushLiveCache();
        loadLiveSession({ ...liveKey, audioStreamIndex: track.index }, preSwitchTime);
      }
      pendingSeekTime = preSwitchTime;
      pendingPaused = preSwitchPaused;
      videoSrc = convertFileSrc(tempPath);

      // Attempt cleanup of pending files in the background without awaiting sequentially
      const pathsToClean = [...pendingRemuxCleanupPaths];
      pendingRemuxCleanupPaths = [];
      
      Promise.allSettled(
        pathsToClean.map(path => 
          invoke("delete_temp_file", { path }).catch((e) => {
            console.warn("Failed to delete remux temp file, will retry later:", path, e);
            pendingRemuxCleanupPaths.push(path);
          })
        )
      );

    } catch (err) {
      console.error("Failed to remux audio track:", err);
      alert("Failed to switch audio track: " + err);
    } finally {
      isRemuxingAudio = false;
    }
  }

  async function changeAudioOutput(deviceId: string) {
    if (!videoElement) return;

    try {
      let routed = false;
      if (audioCtx) {
        // When the Web Audio graph is active, route through AudioContext
        // @ts-ignore - setSinkId is not yet in all TS typings
        if (typeof (audioCtx as any).setSinkId !== "undefined") {
          await (audioCtx as any).setSinkId(deviceId);
          console.debug("Audio output routed via AudioContext.setSinkId");
          routed = true;
        } else if (typeof videoElement.setSinkId !== "undefined") {
          // Fallback: route on the video element (best-effort when AudioContext
          // setSinkId is unavailable, e.g. older WebKit builds)
          // @ts-ignore
          await videoElement.setSinkId(deviceId);
          console.debug("Audio output routed via videoElement.setSinkId (AudioContext.setSinkId unavailable)");
          routed = true;
        } else {
          console.warn("Audio routing unavailable: neither AudioContext nor videoElement supports setSinkId");
        }
      } else {
        // No AudioContext yet — route directly on the video element
        // @ts-ignore - setSinkId is not in TS types but supported in browsers
        if (typeof videoElement.setSinkId !== "undefined") {
          await videoElement.setSinkId(deviceId);
          console.debug("Audio output routed via videoElement.setSinkId (no AudioContext)");
          routed = true;
        } else {
          console.warn("Audio routing unavailable: videoElement does not support setSinkId");
        }
      }
      if (routed) {
        selectedAudioDevice = deviceId;
        appSettings.updateAudioDevice(deviceId);
        showAudioMenu = false;
      }
    } catch (err) {
      console.error("Failed to change audio output:", err);
    }
  }

  function setupAudioContext() {
    if (!videoElement) return;
    // If we have a live context with a source already attached, nothing to do.
    // If the context was closed externally, reset and recreate.
    if (audioSourceConnected && audioCtx?.state !== "closed") return;
    if (audioCtx?.state === "closed") {
      audioCtx = null;
      gainNode = null;
      audioSourceConnected = false;
    }
    try {
      audioCtx = new AudioContext();
      const source = audioCtx.createMediaElementSource(videoElement);
      gainNode = audioCtx.createGain();
      gainNode.gain.value = isPlaying && !isMuted ? volume : 0;
      source.connect(gainNode);
      gainNode.connect(audioCtx.destination);
      // Native volume stays at 1 so the gain node has headroom for boost;
      // mute is applied via videoElement.muted to match toggleMute's mechanism.
      videoElement.volume = 1;
      videoElement.muted = isMuted;
      audioSourceConnected = true;
      // Reapply persisted output device — the new AudioContext always starts
      // routing to the default sink, so we need to re-route if the user had
      // previously selected a non-default device.
      if (selectedAudioDevice && selectedAudioDevice !== "default") {
        // @ts-ignore - setSinkId is not yet in all TS typings
        if (typeof (audioCtx as any).setSinkId !== "undefined") {
          (audioCtx as any).setSinkId(selectedAudioDevice).catch((err: unknown) => {
            console.warn("Failed to reapply audio device via AudioContext.setSinkId:", err);
          });
        // @ts-ignore
        } else if (typeof videoElement.setSinkId !== "undefined") {
          // @ts-ignore
          videoElement.setSinkId(selectedAudioDevice).catch((err: unknown) => {
            console.warn("Failed to reapply audio device via videoElement.setSinkId:", err);
          });
        }
      }
    } catch (err) {
      console.error("Failed to setup audio context:", err);
      // Clean up any partially-created context so the next call can retry
      // cleanly and doesn't leak a dangling AudioContext.
      if (audioCtx) {
        audioCtx.close().catch(() => {});
        audioCtx = null;
      }
      gainNode = null;
      audioSourceConnected = false;
      // Sync persisted volume/mute to the native element as a fallback.
      videoElement.volume = isPlaying && !isMuted ? Math.min(1, volume) : 0;
      videoElement.muted = isMuted;
    }
  }

  function toggleVolumeMenu() {
    clearTimeout(volumeMenuAutoTimer);
    showVolumeMenu = !showVolumeMenu;
  }

  function toggleSubtitleMenu() {
    showSubtitleMenu = !showSubtitleMenu;
    subtitleAddPanel = "closed";
  }

  // Checks run when a video opens and whenever the model menu opens; only the latest one
  // may set the result, so a slower, older check cannot overwrite a newer answer.
  let liveModelCheckId = 0;
  // Returns this check's own answer, for callers that act on it right away.
  async function refreshLiveModelAvailable(): Promise<boolean> {
    const checkId = ++liveModelCheckId;
    let model: string | null = null;
    try {
      model = await invoke<string | null>("live_subtitle_model");
    } catch (err) {
      console.log("Live model check failed:", err);
    }
    if (checkId === liveModelCheckId) {
      liveModelAvailable = model !== null;
      livePreferredModel = model ?? "";
    }
    return model !== null;
  }
  // The model live mode would use, from the last check; names saved cues until a
  // session reports its own.
  let livePreferredModel = "";

  function toggleSubtitleAddPanel() {
    subtitleAddPanel = subtitleAddPanel === "closed" ? "choices" : "closed";
    // A live model may have been downloaded since the video opened.
    if (subtitleAddPanel !== "closed") refreshLiveModelAvailable();
  }

  async function startSubtitleGeneration(modelSize: string) {
    if (!currentVideoPath) {
      alert("No video loaded");
      return;
    }

    // Check if setup is complete
    const status = setupStatus || getSetupStatus();
    if (
      !status ||
      !status.setup_completed ||
      status.models_installed.length === 0
    ) {
      showSetupDialog();
      return;
    }

    subtitleAddPanel = "closed";
    isGeneratingSubtitles = true;
    generationProgress = 0;
    generationMessage = "Starting subtitle generation...";
    generationStartTime = Date.now();
    transcriptionStartTime = 0;
    generationVideoDuration = duration ?? 0;
    if (watchdogTimer !== null) { clearTimeout(watchdogTimer); watchdogTimer = null; }

    try {
      const setupId = videoSetupId;
      // Get current subtitle language from store at call time
      const currentSettings = $appSettings;
      const subtitlePath = await invoke<string>("generate_subtitles", {
        videoPath: currentVideoPath,
        modelSize: modelSize,
        language: currentSettings.subtitleLanguage,
      });

      // Another video opened while this one was being transcribed: its subtitles do
      // not belong on the new video.
      if (isVideoSetupStale(setupId)) {
        isGeneratingSubtitles = false;
        generationProgress = 0;
        generationMessage = "";
        return;
      }

      // Store the actual elapsed/duration ratio so future estimates are calibrated
      // to this machine's performance for this model.
      if (generationVideoDuration > 0) {
        const elapsed = (Date.now() - generationStartTime) / 1000;
        const coefficient = elapsed / generationVideoDuration;
        writeStorage(`glucose_whisper_coef_${modelSize}`, String(coefficient));
      }

      // Show the generated subtitles on the big line, named by the model that made them.
      const modelName: Record<string, string> = {
        tiny: "Tiny",
        small: "Small",
        "large-v3-turbo": "Large V3 Turbo",
      };
      // Each run for a video writes the same file, so cues read from an earlier run are
      // dropped and the new file is read.
      const generatedId = fileTrackId(subtitlePath);
      if (loadedCues[generatedId]) {
        const { [generatedId]: _old, ...rest } = loadedCues;
        loadedCues = rest;
      }
      await loadSubtitle(subtitlePath, modelName[modelSize] ?? modelSize);
    } catch (err) {
      if (!isCancelling && String(err) !== "cancelled") {
        console.error("Failed to generate subtitles:", err);
        alert(`Subtitle generation failed: ${err}`);
      }
      isCancelling = false;
      isGeneratingSubtitles = false;
      generationProgress = 0;
      generationMessage = "";
    }
  }

  async function startLiveSubtitlesAt(time: number, retried = false) {
    const key = liveKey;
    if (!key) return;
    liveWorkerPos = time;
    liveSessionStart = time;
    liveChunkWork = null;
    liveError = null;
    // A worker that reached the end reported "done"; until the new session reports its own
    // state, that would hide the "Generating" hint and stop "pause until ready" waiting.
    if (liveState === "done") liveState = "running";
    const request = newLiveRequest();
    // From now on only this session's events count, including any that arrive before
    // the call below returns; the session being replaced is dropped at once.
    liveSession = request;
    try {
      const info = await invoke<LiveSessionInfo>("start_live_subtitles", {
        ...key,
        request,
        startSecs: time,
      });
      // Replaced while starting (a seek, or an audio-track switch); its events are
      // already ignored.
      if (!liveActive || liveKey !== key || liveSession !== info.session_id) return;
      liveModel = info.model;
      invoke("update_live_subtitles_playhead", {
        time: videoElement?.currentTime ?? time,
      }).catch(() => {});
    } catch (err) {
      // A later start or stop replaced this one; its outcome is the one that counts.
      if (request !== latestLiveRequest || !liveActive || liveKey !== key) return;
      // Refused as overtaken although this player sent nothing later: the backend's
      // number is from before a window reload (with the clock since stepped back). The
      // numbers continue above it and the start is tried once more.
      const highest = supersededBy(err);
      if (highest !== null) {
        if (!retried) {
          skipLiveRequestsTo(highest);
          startLiveSubtitlesAt(time, true);
        }
        return;
      }
      if (liveAutoStarted) {
        // Auto-start never shows an error: without the translation model it falls back
        // to the original language, and if it still cannot start it stays off.
        if (key.translateTo) {
          loadLiveSession({ ...key, translateTo: null }, time);
        } else {
          disableLiveSubtitles();
        }
        return;
      }
      liveError = String(err);
      liveState = "error";
    }
  }

  // `auto` is true when the player starts live subtitles by itself (the "Auto-start when
  // no subtitles are found" setting) rather than from the menu.
  function enableLiveSubtitles(auto = false) {
    if (!currentVideoPath) return;
    liveAutoStarted = auto;
    showSubtitleMenu = false;
    subtitleAddPanel = "closed";
    liveActive = true;
    liveState = "loading";
    liveLoadingMessage = "";
    liveError = null;
    const translateTo = getLiveTranslate(readStorage(LIVE_TRANSLATE_KEY));
    loadLiveSession(
      {
        videoPath: currentVideoPath,
        audioStreamIndex: selectedAudioTrackIndex,
        language: $appSettings.subtitleLanguage,
        translateTo,
      },
      videoElement?.currentTime ?? 0,
    );
    // Live subtitles go on the big line, as any new track does. With translation and
    // "Show original subtitles too" on, the original takes the small line.
    subtitlesEnabled = true;
    setSubtitleLines(
      LIVE_ID,
      translateTo && liveDualSubtitles ? LIVE_ORIGINAL_ID : smallLine,
    );
  }

  // Switches the live cues to `key`: restores its cache (if any), then transcribes
  // whatever is still missing from `time` onward.
  async function loadLiveSession(key: LiveCacheKey, time: number) {
    // Stop the previous key's worker and drop its in-flight chunks, so they cannot
    // land in this key's cues while the cache loads.
    liveSession = 0;
    invoke("stop_live_subtitles", { unload: false, request: newLiveRequest() }).catch(() => {});
    liveKey = key;
    // Without translation there are no separate original lines (auto-start falls back to
    // that when the translation model is missing).
    if (!key.translateTo && (bigLine === LIVE_ORIGINAL_ID || smallLine === LIVE_ORIGINAL_ID)) {
      setSubtitleLines(
        bigLine === LIVE_ORIGINAL_ID ? LIVE_ID : bigLine,
        smallLine === LIVE_ORIGINAL_ID ? LIVE_ID : smallLine,
      );
    }
    // A press of play during an earlier wait does not carry over to this session.
    liveWaitOverride = false;
    liveWorkerPos = 0;
    liveSessionStart = 0;
    liveChunkWork = null;
    liveCues = [];
    liveOriginalCues = [];
    liveRanges = [];
    liveModel = "";
    liveNotice = "";
    liveNoticeDismissed = "";
    liveDirty = false;
    try {
      const cached = await invoke<LiveCacheData | null>("load_live_cache", { ...key });
      if (!liveActive || liveKey !== key) return;
      if (cached) {
        liveCues = cached.cues;
        liveOriginalCues = cached.original_cues;
        liveRanges = cached.ranges;
        liveModel = cached.model;
      }
    } catch (err) {
      // A missing or unreadable cache only means starting from scratch.
      console.warn("Failed to load live subtitle cache:", err);
    }
    if (!liveActive || liveKey !== key) return;
    // Before the video's metadata is in (auto-start, an audio-track switch reloading the
    // video), its time is 0 and about to jump: the worker starts once the position is set
    // (handleLoadedMetadata), rather than at 0 and again after the jump.
    if (!videoElement || videoElement.readyState === 0) {
      liveStartWhenReady = true;
      return;
    }
    const now = pendingSeekTime ?? videoElement.currentTime;
    const target = findRange(liveRanges, now)?.[1] ?? now;
    if (duration > 0 && target >= duration - 0.5) {
      // Everything from here to the end is already transcribed.
      liveWorkerPos = target;
      liveState = "done";
      return;
    }
    startLiveSubtitlesAt(target);
  }

  // Each save sends every cue so far, which for a long film is a lot to send every few
  // seconds, so new cues are saved a minute later, or sooner when the viewer pauses, live
  // mode is turned off or the video changes. A crash loses at most that minute.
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
    // Saved under the session's model, or the one live mode would use; with neither known
    // the cues wait for the next save, since a cache without a real model name would never
    // be replaced by a better model's output.
    const model = liveModel || livePreferredModel;
    if (!liveKey || !liveDirty || !model) return;
    liveDirty = false;
    invoke("save_live_cache", {
      ...liveKey,
      model,
      ranges: $state.snapshot(liveRanges),
      cues: $state.snapshot(liveCues),
      originalCues: $state.snapshot(liveOriginalCues),
    }).catch((err) => console.warn("Failed to save live subtitle cache:", err));
  }

  // Turning live mode off takes it off both subtitle lines; another track on the small
  // line moves up. A wait for subtitles ends with it; `resume` is false when the video
  // itself is going away. `unload` is false when another video is opening, so the models
  // stay in memory in case live mode starts again for it; they are released when the
  // player closes.
  function disableLiveSubtitles(resume = true, unload = true) {
    if (!liveActive) return;
    flushLiveCache();
    liveKey = null;
    liveActive = false;
    // Set directly rather than through setSubtitleLines, which calls this function.
    const keep = [bigLine, smallLine].filter((id) => id && !isLiveId(id));
    bigLine = keep[0] ?? null;
    smallLine = keep[1] ?? null;
    if (!smallLine) smallLineHidden = false;
    if (resume) endLiveWait();
    else liveWaiting = false;
    liveCues = [];
    liveOriginalCues = [];
    liveRanges = [];
    liveState = null;
    liveError = null;
    liveNotice = "";
    liveNoticeDismissed = "";
    liveWaitOverride = false;
    liveWorkerPos = 0;
    liveSessionStart = 0;
    liveChunkWork = null;
    liveStartWhenReady = false;
    invoke("stop_live_subtitles", { unload, request: newLiveRequest() }).catch(() => {});
  }

  function handleLiveChunk(chunk: LiveSubtitleChunk) {
    if (!liveActive || chunk.session_id !== liveSession) return;
    liveChunkWork = null;
    liveCues = mergeCues(liveCues, chunk.cues, chunk.covered_start, chunk.covered_end);
    liveOriginalCues = mergeCues(
      liveOriginalCues,
      chunk.original_cues,
      chunk.covered_start,
      chunk.covered_end,
    );
    liveRanges = addRange(liveRanges, chunk.covered_start, chunk.covered_end);
    liveWorkerPos = chunk.covered_end;
    scheduleLiveSave();
    checkLiveWait();

    // The worker ran into a range transcribed earlier: skip past it.
    const range = findRange(liveRanges, chunk.covered_start);
    if (range && range[1] > chunk.covered_end + 0.5) {
      if (duration > 0 && range[1] >= duration - 0.5) {
        invoke("stop_live_subtitles", { unload: false, request: newLiveRequest() }).catch(() => {});
        liveState = "done";
      } else {
        startLiveSubtitlesAt(range[1]);
      }
    }
  }

  function handleLiveSeek() {
    if (!liveActive || !videoElement) return;
    liveWaitOverride = false;
    checkLiveWait();
    const time = videoElement.currentTime;
    livePlayheadSentAt = Date.now();
    invoke("update_live_subtitles_playhead", { time }).catch(() => {});
    // A drag on the progress bar seeks on every mouse move; the worker restarts once,
    // where the drag ends (see startScrubbing).
    if (isScrubbing) return;
    // While the cache loads (or the start waits for the video's position) no session is
    // current; the worker then starts from wherever playback is, so nothing to do here.
    if (liveSession === 0) return;
    // Inside a covered range, the work that matters is at that range's end.
    const target = findRange(liveRanges, time)?.[1] ?? time;
    if (duration > 0 && target >= duration - 0.5) return;
    if (Math.abs(target - liveWorkerPos) > 0.5) {
      startLiveSubtitlesAt(target);
    }
  }

  // The live tracks on a visible line, big line first.
  function shownLiveIds(): string[] {
    return [bigLine, smallLineHidden ? null : smallLine].filter((id): id is string => isLiveId(id));
  }

  // Whether the live track `id` has its subtitles ready at playback time `time`.
  // A live line shifted by its timing shows, at `time`, what was said at
  // `time - offset`, so it needs that moment transcribed. A moment before the worker's
  // start (or before 0, with a positive offset) is never transcribed, so it counts as
  // ready rather than waiting forever. The last second is treated as ready too, in case
  // the audio ends before the video.
  function liveLineReadyAt(id: string, time: number): boolean {
    const source = time - (subtitleOffsets[id] ?? 0);
    if (source < 0 || source < liveSessionStart) return true;
    return !!findRange(liveRanges, source) || (duration > 0 && duration - source < 1);
  }

  // Whether every visible live line has its subtitles ready at playback time `time`.
  function liveReadyAt(time: number): boolean {
    return shownLiveIds().every((id) => liveLineReadyAt(id, time));
  }

  // "Pause until ready": pauses when playback reaches a point live subtitles are not
  // ready for, and resumes once they are. Called whenever the playhead, the covered
  // ranges or the worker state change.
  function checkLiveWait() {
    if (!videoElement) return;
    // Not while subtitles, or the line showing the live ones, are hidden: nothing would
    // explain the pause. Live subtitles keep being made in the background meanwhile.
    const waitEnabled =
      liveActive &&
      subtitlesEnabled &&
      liveLineShown &&
      !liveError &&
      liveState !== "done" &&
      liveWaitPreference === "pause";
    const ready = liveReadyAt(videoElement.currentTime);

    if (!waitEnabled || ready) {
      if (ready) liveWaitOverride = false;
      endLiveWait();
      return;
    }
    if (liveWaitOverride) return;
    if (isPlaying) {
      liveWaiting = true;
      fadedPlayback.pause().catch(() => {});
    }
  }

  // Ends a wait, resuming playback the player paused itself. A pause the user made is
  // never resumed, since `liveWaiting` is only set by `checkLiveWait`.
  function endLiveWait() {
    if (!liveWaiting) return;
    liveWaiting = false;
    fadedPlayback.play().catch((err) => console.log("Resume after subtitle wait failed:", err));
  }

  async function cancelSubtitleGeneration() {
    isCancelling = true;
    try {
      await invoke("cancel_subtitle_generation");
    } catch (e) {
      console.error("cancel_subtitle_generation invoke failed:", e);
      isCancelling = false;
    }
  }

  function getEstimatedTranscriptionTime(modelKey: string): string {
    if (!duration) return "Unknown";

    // Prefer a coefficient measured on this machine from a previous run.
    const stored = readStorage(`glucose_whisper_coef_${modelKey}`);
    const calibrated = stored ? parseFloat(stored) : NaN;
    if (!isNaN(calibrated) && calibrated > 0) {
      return formatEstimatedTime(duration * calibrated);
    }

    // Fall back to conservative hardware-agnostic defaults.
    const fallback: Record<string, { min: number; max: number }> = {
      tiny: { min: 0.15, max: 0.25 },
      small: { min: 0.6, max: 0.8 },
      "large-v3-turbo": { min: 0.9, max: 1.2 },
    };
    const coef = fallback[modelKey];
    if (!coef) return "Unknown";

    return formatEstimatedTime(duration * ((coef.min + coef.max) / 2));
  }
</script>

<main
  class="player-container video-player"
  class:hide-cursor={cursorHidden}
  onpointermove={handlePlayerPointerActivity}
  onpointerdown={handlePlayerPointerActivity}
  oncontextmenu={handleContextMenu}
  ondragover={(e) => e.preventDefault()}
  ondrop={(e) => e.preventDefault()}
>
  {#if viewMode !== "pip"}
    {#if viewMode !== "fullscreen"}
      <!-- Only the windowed/cinematic view gets a drag region; in fullscreen it would
           let the top strip drag the full-screen window off the monitor. -->
      <div class="player-drag-bar" data-tauri-drag-region></div>
    {/if}
    <div class="window-controls" class:visible={showCloseButton}>
      <button class="window-btn" onclick={minimizeApp} data-tooltip="Minimize" aria-label="Minimize">
        <Minus size={16} />
      </button>
      <button class="window-btn" onclick={toggleMaximize} data-tooltip={(isMaximized || viewMode === "fullscreen") ? "Restore" : "Maximize"} aria-label={(isMaximized || viewMode === "fullscreen") ? "Restore" : "Maximize"}>
        {#if isMaximized || viewMode === "fullscreen"}
          <Minimize size={16} />
        {:else}
          <Maximize size={16} />
        {/if}
      </button>
      <button class="window-btn window-btn-close" onclick={closeApp} data-tooltip="Close" aria-label="Close">
        <X size={16} />
      </button>
    </div>
  {/if}

  {#if viewMode === "pip"}
    <PipWindowFrame onClose={closeApp} />
  {/if}

  <div
    class="video-container"
    class:cinematic={viewMode === "cinematic"}
    class:fullscreen={viewMode === "fullscreen"}
    class:pip={viewMode === "pip"}
  >
    {#if viewMode === "cinematic"}
      <!-- Blurred background video for cinematic mode -->
      <div class="background-video-wrap">
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          bind:this={backgroundVideo}
          class="background-video"
          src={videoSrc}
          muted
          aria-hidden="true"
        ></video>
      </div>
    {/if}

    <!-- Main video -->
    <!-- svelte-ignore a11y_media_has_caption -->
    <video
      bind:this={videoElement}
      class="main-video"
      class:cinematic-video={viewMode === "cinematic"}
      class:fullscreen-video={viewMode === "fullscreen"}
      class:pip-video={viewMode === "pip"}
      src={videoSrc}
      ontimeupdate={handleTimeUpdate}
      onseeked={handleLiveSeek}
      onerror={() => {
        // A video the webview cannot load never reports its metadata, so a live start
        // waiting for it begins now instead (FFmpeg may still read the audio).
        if (liveStartWhenReady) {
          liveStartWhenReady = false;
          if (liveActive && liveKey) startLiveSubtitlesAt(pendingSeekTime ?? 0);
        }
      }}
      onpause={() => {
        // A pause by the viewer is a good moment to save; not one made to wait for
        // subtitles, or the one a drag on the progress bar starts with.
        if (!liveWaiting && !isScrubbing) flushLiveCache();
      }}
      onloadedmetadata={handleLoadedMetadata}
      onended={handleEnded}
      onclick={togglePlay}
      oncontextmenu={handleContextMenu}
      crossorigin="anonymous"
    ></video>

    <SubtitleOverlay
      primaryCues={bigLineCues}
      secondaryCues={smallLineCues}
      {currentTime}
      enabled={subtitlesEnabled}
      {videoElement}
      smartPosition={smartSubtitlePosition}
      placeholder={liveLineShown ? livePlaceholder : null}
      placeholderLine={livePlaceholderLine}
      primaryInfo={bigLineInfo}
      secondaryInfo={smallLineInfo}
      interactive={showControls && viewMode !== "pip"}
      onSwap={swapSubtitleLines}
      onNudge={nudgeSubtitleLine}
      onResetSync={resetSubtitleSync}
      onRemove={(line) => chooseSubtitle(line, null)}
      onLineClick={togglePlay}
      onHoverChange={(hovering) => controls.hold("subtitle", hovering)}
    />
  </div>

  <!-- HEVC codec warning banner -->
  {#if showHevcWarning}
    <div class="hevc-warning-banner">
      <AlertTriangle size={15} class="hevc-warning-icon" />
      <span class="hevc-warning-text">
        H.265 video may not play without the HEVC codec.
        {#if isWindows}
          <button
            class="hevc-warning-link"
            onclick={() => openUrl("ms-windows-store://pdp/?ProductId=9n4wgh0z6vhq")}
          >
            Get HEVC Video Extensions (free)
          </button>
        {/if}
      </span>
      <button
        class="hevc-warning-dismiss"
        onclick={() => (showHevcWarning = false)}
        title="Dismiss"
        aria-label="Dismiss HEVC warning"
      >
        <X size={14} />
      </button>
    </div>
  {:else if liveActive && liveNotice}
    <!-- Live subtitles notice, e.g. no translation for the speech language -->
    <div class="hevc-warning-banner">
      <AlertTriangle size={15} class="hevc-warning-icon" />
      <span class="hevc-warning-text">{liveNotice}.</span>
      <button
        class="hevc-warning-dismiss"
        onclick={() => {
          liveNoticeDismissed = liveNotice;
          liveNotice = "";
        }}
        title="Dismiss"
        aria-label="Dismiss live subtitles notice"
      >
        <X size={14} />
      </button>
    </div>
  {/if}

  <!-- Hidden preview video for generating thumbnails -->
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={previewVideo}
    src={videoSrc}
    class="preview-video"
    muted
    onseeked={drawPreview}
  ></video>

  <div
    class="controls-zone"
    role="region"
    aria-label="Video controls"
    bind:this={controlsZone}
    onpointerenter={() => controls.hold("hover", true)}
    onpointerleave={() => controls.hold("hover", false)}
  >
    <div
      class="controls"
      class:visible={showControls}
      class:cinematic-controls={viewMode === "cinematic"}
      class:overlay-controls={viewMode === "fullscreen"}
      class:pip-controls={viewMode === "pip"}
    >
      <div
        class="progress-bar"
        class:scrubbing={isScrubbing}
        onmousedown={startScrubbing}
        onmousemove={handleProgressHover}
        onmouseleave={handleProgressLeave}
        onkeydown={handleProgressKeydown}
        role="slider"
        aria-label="Video progress"
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={currentTime}
        aria-valuetext={formatTimeForScreenReader(currentTime)}
        tabindex="0"
      >
        <div class="preview-tooltip" class:preview-visible={showPreview} style="left: {previewPosition}px">
          <canvas
            bind:this={previewCanvas}
            width="160"
            height="90"
            class="preview-canvas"
          ></canvas>
          <div class="preview-time">{formatTime(previewTime)}</div>
        </div>
        {#if liveActive && duration > 0}
          <!-- Parts of the timeline live subtitles are ready for. -->
          {#each liveRanges as [start, end] (start)}
            <div
              class="live-covered"
              style="left: {Math.max(0, (start / duration) * 100)}%; width: {Math.max(
                0,
                (Math.min(end, duration) - Math.max(0, start)) / duration,
              ) * 100}%"
            ></div>
          {/each}
        {/if}
        <div
          class="progress-filled"
          style="width: {duration
            ? Math.min(100, Math.max(0, (currentTime / duration) * 100))
            : 0}%"
        >
          <div class="progress-handle"></div>
        </div>
      </div>

      <div class="controls-row">
        <div class="controls-left">
          <button class="control-button" onclick={goHome} data-tooltip="Back to Gallery" aria-label="Back to Gallery">
            <Home size={20} />
          </button>
          <div class="time">
            {formatTime(currentTime)} / {formatTime(duration)}
          </div>
        </div>

        <div class="controls-center">
          <button class="control-button" onclick={togglePlay} data-tooltip={isPlaying ? "Pause (Space)" : "Play (Space)"} aria-label={isPlaying ? "Pause (Space)" : "Play (Space)"}>
            {#if isPlaying}
              <Pause size={24} fill="currentColor" />
            {:else}
              <Play size={24} fill="currentColor" />
            {/if}
          </button>
        </div>

        <div class="controls-right">
          <div class="volume-control">
            <button
              class="control-button"
              onclick={toggleVolumeMenu}
              data-tooltip="Volume (M)"
              aria-label="Volume (M)"
            >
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
                  aria-orientation="vertical"
                  bind:value={volume}
                  oninput={(e) => {
                    setPlaybackVolume(
                      (e.target as HTMLInputElement).valueAsNumber,
                    );
                  }}
                />
                <span class="volume-percent">
                  {Math.round(volume * 100)}%
                </span>
                <button
                  class="mute-toggle"
                  onclick={toggleMute}
                  class:muted={isMuted}
                  aria-label={isMuted ? "Unmute" : "Mute"}
                >
                  {#if isMuted}
                    <VolumeX size={16} />
                  {:else}
                    <Volume2 size={16} />
                  {/if}
                </button>
                {#if embeddedAudioTracks.length > 1}
                  <div class="audio-tracks-divider"></div>
                  <div class="audio-tracks-label">
                    {isRemuxingAudio ? "Switching…" : "Audio Track"}
                  </div>
                  {#each embeddedAudioTracks as track}
                    <button
                      class="audio-track-option"
                      class:selected={selectedAudioTrackIndex === track.index}
                      disabled={isRemuxingAudio}
                      onclick={() => switchEmbeddedAudioTrack(track)}
                    >
                      <span class="audio-track-name">{formatAudioTrackLabel(track)}</span>
                      {#if track.channels}
                        <span class="audio-track-desc">{formatChannelLabel(track.channels)} · {track.codec_name.toUpperCase()}</span>
                      {:else}
                        <span class="audio-track-desc">{track.codec_name.toUpperCase()}</span>
                      {/if}
                    </button>
                  {/each}
                {/if}
              </div>
            {/if}
          </div>

          <!-- Subtitles menu: a dropdown for each line, then Generate / Import and style. -->
          {#snippet linePicker(line: 0 | 1)}
            {@const id = line === 0 ? bigLine : smallLine}
            {@const other = line === 0 ? smallLine : bigLine}
            {@const otherLanguage = sourceById(other)?.language ?? null}
            <div class="line-picker">
              <label class="line-picker-label" for="subtitle-line-{line}">
                <span class="line-size-icon" class:small={line === 1}>{line === 0 ? "Aa" : "aa"}</span>
                {line === 0 ? "Big line" : "Small line"}
                {#if line === 1 && smallLineHidden}
                  <span class="line-hidden-tag">hidden (Shift+C)</span>
                {/if}
              </label>
              <select
                id="subtitle-line-{line}"
                class="line-select"
                value={id ?? ""}
                disabled={line === 1 && !bigLine}
                onchange={(e) => {
                  const select = e.currentTarget;
                  chooseSubtitle(line, select.value || null).then((ok) => {
                    // Not loaded: show the line's actual track again.
                    if (!ok) select.value = (line === 0 ? bigLine : smallLine) ?? "";
                  });
                }}
              >
                <option value="">None</option>
                {#each subtitleSources as source (source.id)}
                  <option value={source.id} disabled={source.id === other}>
                    {source.label} · {source.detail}{source.id === other
                      ? ` (on the ${line === 0 ? "small" : "big"} line)`
                      : source.id !== id && otherLanguage && source.language === otherLanguage
                        ? " (same language as the other line)"
                        : ""}
                  </option>
                {/each}
              </select>
              {#if loadingSubtitleId && loadingSubtitleId !== id && loadingSubtitleId !== other}
                <div class="line-timing"><span>Loading…</span></div>
              {:else if id}
                {@const offset = subtitleOffsets[id] ?? 0}
                <div class="line-timing">
                  <span class="line-timing-label">Timing</span>
                  <button
                    class="line-timing-btn"
                    title="Show 0.25s earlier"
                    aria-label="Show {line === 0 ? 'big' : 'small'} line 0.25 seconds earlier"
                    onclick={() => nudgeSubtitleLine(line, -0.25)}
                  >−</button>
                  <button
                    class="line-timing-btn line-timing-value"
                    class:shifted={offset !== 0}
                    title={offset !== 0 ? "Reset timing" : "Timing of this line"}
                    onclick={() => resetSubtitleSync(line)}
                  >{formatSubtitleOffset(offset)}</button>
                  <button
                    class="line-timing-btn"
                    title="Show 0.25s later"
                    aria-label="Show {line === 0 ? 'big' : 'small'} line 0.25 seconds later"
                    onclick={() => nudgeSubtitleLine(line, 0.25)}
                  >+</button>
                </div>
              {/if}
            </div>
          {/snippet}

          <div class="subtitle-control">
            <button
              class="control-button"
              class:subtitle-active={bigLine && subtitlesEnabled}
              class:generating={isGeneratingSubtitles}
              data-tooltip={isGeneratingSubtitles
                ? `Generating subtitles ${Math.round(generationProgress)}%`
                : "Subtitles (C)"}
              aria-label="Subtitles (C)"
              onclick={toggleSubtitleMenu}
            >
              {#if bigLine && subtitlesEnabled}
                <Captions size={20} />
              {:else}
                <CaptionsOff size={20} />
              {/if}
              {#if bigLine && smallLine && subtitlesEnabled && !smallLineHidden}
                <span class="subtitle-count-badge" aria-hidden="true">2</span>
              {/if}
            </button>

            {#if showSubtitleMenu}
              <!-- Clicks stop here: a click that redraws the menu detaches its target, which
                   the outside-click check would otherwise take for a click outside. -->
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
              <div class="subtitle-menu" onclick={(e) => e.stopPropagation()}>
                <div class="subtitle-menu-head">
                  <span class="subtitle-menu-title">Subtitles</span>
                  <button
                    class="menu-switch"
                    role="switch"
                    aria-checked={!!bigLine && subtitlesEnabled}
                    aria-label="Show subtitles (C)"
                    disabled={!bigLine}
                    onclick={toggleSubtitles}
                  >
                    {bigLine && subtitlesEnabled ? "On" : "Off"}
                    <span class="menu-switch-track"></span>
                  </button>
                </div>

                {#if isGeneratingSubtitles}
                  <div class="generation-row">
                    <div class="generation-row-top">
                      <span class="generation-row-message">{generationMessage || "Generating subtitles..."}</span>
                      <span class="generation-row-percent">{Math.round(generationProgress)}%</span>
                      <button
                        class="generation-row-cancel"
                        onclick={cancelSubtitleGeneration}
                        disabled={isCancelling}
                      >{isCancelling ? "Cancelling..." : "Cancel"}</button>
                    </div>
                    <div class="generation-row-track">
                      <div class="generation-row-fill" style="width: {generationProgress}%"></div>
                    </div>
                    <span class="generation-row-hint">Keep Glucose open until it finishes. You can keep watching.</span>
                  </div>
                {/if}

                <div class="line-pickers">
                  {@render linePicker(0)}
                  {#if bigLine && smallLine}
                    <button class="swap-lines" onclick={swapSubtitleLines}>
                      <ArrowUpDown size={13} /> Swap big and small <kbd>Alt+C</kbd>
                    </button>
                  {/if}
                  {@render linePicker(1)}
                </div>

                <div class="subtitle-menu-divider"></div>
                <button
                  class="model-option add-toggle"
                  aria-expanded={subtitleAddPanel !== "closed"}
                  onclick={toggleSubtitleAddPanel}
                >
                  <span class="model-name">Generate / Import</span>
                  <ChevronRight size={14} class={subtitleAddPanel !== "closed" ? "add-chevron open" : "add-chevron"} />
                </button>

                {#if subtitleAddPanel === "choices"}
                  {#if liveActive}
                    <button class="model-option" onclick={() => disableLiveSubtitles()}>
                      <span class="model-name">Live subtitles</span>
                      <span class="model-desc"
                        >On{liveModel ? ` · ${liveModel}` : ""}{liveKey?.translateTo
                          ? ` · ${LIVE_TRANSLATE_NAMES[liveKey.translateTo as LiveTranslate]}`
                          : ""} · Click to turn off</span
                      >
                    </button>
                  {:else if liveModelAvailable}
                    <button class="model-option" onclick={() => enableLiveSubtitles()}>
                      <span class="model-name">Live subtitles</span>
                      <span class="model-desc">Appear as you watch{hardwareWarning("live")}</span>
                    </button>
                  {:else}
                    <button class="model-option" disabled>
                      <span class="model-name">Live subtitles</span>
                      <span class="model-desc">Download a live model in Settings first</span>
                    </button>
                  {/if}
                  <button
                    class="model-option"
                    disabled={isGeneratingSubtitles}
                    onclick={() => (subtitleAddPanel = "models")}
                  >
                    <span class="model-name">Generate for the whole video</span>
                    <span class="model-desc"
                      >{isGeneratingSubtitles
                        ? "Already generating, see the top of this menu"
                        : "Takes a few minutes, most accurate"}</span
                    >
                  </button>
                  <button
                    class="model-option"
                    onclick={() => {
                      showSubtitleMenu = false;
                      subtitleAddPanel = "closed";
                      openSubtitleDialog();
                    }}
                  >
                    <span class="model-name">Import subtitle file</span>
                    <span class="model-desc">.srt, .vtt or similar</span>
                  </button>
                {:else if subtitleAddPanel === "models"}
                  <div class="model-header">Generate for the whole video</div>
                  {#if (setupStatus?.models_installed.length ?? 0) > 0}
                    {#each setupStatus?.models_installed ?? [] as model}
                      {#if model === "tiny"}
                        <button class="model-option" onclick={() => startSubtitleGeneration("tiny")}>
                          <span class="model-name">Tiny</span>
                          <span class="model-desc">{getEstimatedTranscriptionTime("tiny")} • Fastest</span>
                        </button>
                      {:else if model === "small"}
                        <button class="model-option" onclick={() => startSubtitleGeneration("small")}>
                          <span class="model-name">Small</span>
                          <span class="model-desc">{getEstimatedTranscriptionTime("small")} • Balanced</span>
                        </button>
                      {:else if model === "large-v3-turbo"}
                        <button class="model-option" onclick={() => startSubtitleGeneration("large-v3-turbo")}>
                          <span class="model-name">Large V3 Turbo</span>
                          <span class="model-desc"
                            >{getEstimatedTranscriptionTime("large-v3-turbo")} • Most
                            Accurate{hardwareWarning("generation")}</span
                          >
                        </button>
                      {/if}
                    {/each}
                  {:else}
                    <div class="no-models-message">
                      No AI models installed. Open Settings to download models.
                    </div>
                  {/if}
                  <button class="model-option add-back" onclick={() => (subtitleAddPanel = "choices")}>
                    <span class="model-desc">‹ Back</span>
                  </button>
                {/if}

                <div class="subtitle-menu-divider"></div>
                <button
                  class="model-option"
                  onclick={(e) => {
                    e.stopPropagation();
                    showSubtitleMenu = false;
                    subtitleAddPanel = "closed";
                    if (showSubtitleStylePanel) closeSubtitleStylePanel();
                    else showSubtitleStylePanel = true;
                  }}
                >
                  <span class="model-name">Customize style</span>
                  <span class="model-desc">Font, size, color, and more</span>
                </button>
              </div>
            {/if}
          </div>

          {#if showSubtitleStylePanel}
            <SubtitleStylePanel onClose={closeSubtitleStylePanel} />
          {/if}

          <button
            class="control-button"
            onclick={toggleViewMode}
            data-tooltip="Fullscreen (F)"
            aria-label="Fullscreen (F)"
          >
            <Maximize size={20} />
          </button>
        </div>
      </div>
    </div>
  </div>

  <!-- Custom Context Menu -->
  {#if showContextMenu}
    <div
      class="context-menu"
      style="left: {contextMenuPosition.x}px; top: {contextMenuPosition.y}px;"
    >
      <button
        class="context-menu-item"
        onclick={() => {
          togglePlay();
          showContextMenu = false;
        }}
      >
        {#if isPlaying}
          <Pause size={16} />
          <span>Pause</span>
        {:else}
          <Play size={16} />
          <span>Play</span>
        {/if}
        <span class="shortcut">Space</span>
      </button>
      <button
        class="context-menu-item"
        onclick={() => {
          toggleMute();
          showContextMenu = false;
        }}
      >
        {#if isMuted}
          <Volume2 size={16} />
          <span>Unmute</span>
        {:else}
          <VolumeX size={16} />
          <span>Mute</span>
        {/if}
        <span class="shortcut">M</span>
      </button>
      <div class="context-menu-divider"></div>
      <button
        class="context-menu-item"
        onclick={() => {
          toggleViewMode();
          showContextMenu = false;
        }}
      >
        <Maximize size={16} />
        <span>
          {#if viewMode === "fullscreen"}
            Cinematic Mode
          {:else}
            Fullscreen Mode
          {/if}
        </span>
        <span class="shortcut">F</span>
      </button>
      {#if viewMode !== "pip"}
        <button
          class="context-menu-item"
          onclick={() => {
            togglePipMode();
            showContextMenu = false;
          }}
        >
          <Minimize2 size={16} />
          <span>PiP Mode</span>
          <span class="shortcut">P</span>
        </button>
      {/if}
      {#if bigLine}
        <button
          class="context-menu-item"
          onclick={() => {
            toggleSubtitles();
            showContextMenu = false;
          }}
        >
          {#if subtitlesEnabled}
            <CaptionsOff size={16} />
            <span>Hide Subtitles</span>
          {:else}
            <Captions size={16} />
            <span>Show Subtitles</span>
          {/if}
          <span class="shortcut">C</span>
        </button>
      {/if}
      <div class="context-menu-divider"></div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <!-- svelte-ignore a11y_interactive_supports_focus -->
      <div
        class="context-menu-item-wrapper"
        onmouseenter={() => (showConvertSubmenu = true)}
        onmouseleave={() => (showConvertSubmenu = false)}
        role="menuitem"
        tabindex="0"
      >
        <div class="context-menu-item">
          <Settings size={16} />
          <span>Convert Video To</span>
          <span style="margin-left: auto; font-size: 0.75rem;">›</span>
        </div>

        {#if showConvertSubmenu}
          <div class="context-submenu">
            {#if currentVideoInfo && normalizedFormat !== "MP4"}
              <button
                class="context-menu-item"
                onclick={() => startConversion("mp4")}
              >
                <span>MP4 {estimateConvertedSize("mp4")}</span>
              </button>
            {/if}
            {#if currentVideoInfo && normalizedFormat !== "WEBM"}
              <button
                class="context-menu-item"
                onclick={() => startConversion("webm")}
              >
                <span>WebM {estimateConvertedSize("webm")}</span>
              </button>
            {/if}
            {#if currentVideoInfo && normalizedFormat !== "MKV"}
              <button
                class="context-menu-item"
                onclick={() => startConversion("mkv")}
              >
                <span>MKV {estimateConvertedSize("mkv")}</span>
              </button>
            {/if}
          </div>
        {/if}
      </div>
      <div class="context-menu-divider"></div>
      <button
        class="context-menu-item"
        onclick={() => {
          goHome();
          showContextMenu = false;
        }}
      >
        <Home size={16} />
        <span>Back to Home</span>
        <span class="shortcut">Backspace</span>
      </button>
    </div>
  {/if}

  <!-- Video Conversion Progress Overlay -->
  {#if isConverting}
    <div class="generation-overlay">
      <div class="generation-modal">
        <div class="generation-icon">
          <Loader2 size={48} strokeWidth={2} class="spinner" />
        </div>
        <h3>Converting Video</h3>
        <div class="progress-container">
          <div class="progress-track">
            <div
              class="progress-fill"
              style="width: {conversionProgress}%"
            ></div>
          </div>
          <div class="progress-percentage">
            {Math.round(conversionProgress)}%
          </div>
        </div>
        <p class="generation-message">{conversionMessage}</p>
      </div>
    </div>
  {/if}

  <div aria-live="polite" class="sr-only">{showNextVideoOverlay && nextVideoPath ? 'Up Next: ' + nextVideoName : ''}</div>

  {#if showNextVideoOverlay && nextVideoPath}
    <div
      class="next-video-overlay"
      role="button"
      tabindex="0"
      onclick={playNextVideo}
      onkeydown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          playNextVideo();
        }
      }}
    >
      <div class="next-video-thumbnail-container">
        {#if nextVideoThumbnail}
          <img src={nextVideoThumbnail} alt="" class="next-video-thumbnail" />
        {:else}
          <div class="next-video-thumbnail-placeholder">
            <Play size={32} opacity={0.2} />
          </div>
        {/if}
        <div class="next-video-thumbnail-overlay">
          <div class="next-video-play-icon">
            <Play size={32} fill="currentColor" />
          </div>
        </div>
      </div>
      <div class="next-video-info">
        <div class="next-video-header">
          <div class="next-video-label">Up Next</div>
          <div class="next-video-countdown-text" aria-hidden="true">in {nextVideoCountdown}s</div>
        </div>
        <div class="next-video-name" title={nextVideoName}>{nextVideoName}</div>
        <div class="next-video-progress-track" aria-hidden="true">
          <div
            class="next-video-progress-fill"
            style="width: {(nextVideoCountdown / nextVideoCountdownTotal) * 100}%; transition: width 1s linear;"
          ></div>
        </div>
        <div class="next-video-actions">
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <button class="next-video-btn next-video-cancel" onclick={(e) => { e.stopPropagation(); cancelNextVideo(); }}>Cancel</button>
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <button class="next-video-btn next-video-play" onclick={(e) => { e.stopPropagation(); playNextVideo(); }}>Play Now</button>
        </div>
      </div>
    </div>
  {/if}
</main>

<style>
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  .player-drag-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 40px;
    z-index: 2;
    cursor: grab;
  }

  .player-drag-bar:active {
    cursor: grabbing;
  }

  .player-container.video-player {
    user-select: none;
    background: var(--surface-overlay);
    backdrop-filter: blur(var(--blur-lg));
    -webkit-backdrop-filter: blur(var(--blur-lg));
  }

  .player-container:has(.video-container.fullscreen) {
    background: rgba(0, 0, 0, 1);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  .player-container:has(.video-container.pip) {
    background: #000 !important;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border-radius: 8px;
    overflow: hidden;
  }

  .video-container {
    position: relative;
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  .video-container.cinematic {
    flex: 1;
  }

  .video-container.fullscreen {
    position: absolute;
    inset: 0;
  }

  .video-container.pip {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }

  .background-video-wrap {
    position: fixed;
    inset: -60px;
    z-index: 0;
    pointer-events: none;
    filter: blur(60px) brightness(0.12);
    opacity: 0.92;
    transform: scale(1.04);
  }

  .background-video {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .main-video {
    cursor: pointer;
    z-index: 1;
  }

  /* Hide the cursor (including over the video) once controls have faded during
     playback. The descendant rule is global so it also overrides .main-video's
     cursor: pointer. */
  .video-player.hide-cursor,
  .video-player.hide-cursor :global(*) {
    cursor: none;
  }

  .cinematic-video {
    max-width: 85%;
    max-height: 70vh;
    width: auto;
    height: auto;
    object-fit: contain;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
    border-radius: 6px;
  }

  .fullscreen-video {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .pip-video {
    width: auto;
    height: auto;
    object-fit: contain;
  }

  :global(.video-container.pip .main-video.pip-video-active) {
    width: 100%;
    height: 100%;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    position: absolute;
    top: 0;
    left: 0;
    display: block;
    visibility: visible;
    opacity: 1;
  }

  .preview-video {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
    z-index: -1;
  }

  .controls-zone {
    position: relative;
  }

  .video-container.fullscreen ~ .controls-zone {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 10;
    min-height: 120px;
    pointer-events: all;
  }

  .video-container.pip ~ .controls-zone {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 10;
    min-height: 60px;
    pointer-events: all;
  }

  .controls {
    transition: opacity 0.25s ease;
  }

  .cinematic-controls {
    position: relative;
    padding: 1.5rem 2rem 2rem;
    background: transparent;
    opacity: 0;
    pointer-events: none;
    z-index: 2;
    transition: opacity 0.25s ease;
  }

  .cinematic-controls.visible {
    opacity: 1;
    pointer-events: all;
  }

  .overlay-controls {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    background: linear-gradient(
      to top,
      rgba(0, 0, 0, 0.85) 0%,
      rgba(0, 0, 0, 0.6) 60%,
      transparent 100%
    );
    padding: 2rem 1.5rem 1.5rem;
    opacity: 0;
    pointer-events: none;
  }

  .overlay-controls.visible {
    opacity: 1;
    pointer-events: all;
  }

  .pip-controls {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    background: linear-gradient(
      to top,
      rgba(0, 0, 0, 0.9) 0%,
      rgba(0, 0, 0, 0.7) 70%,
      transparent 100%
    );
    padding: 0.5rem;
    opacity: 0;
    pointer-events: none;
  }

  .pip-controls.visible {
    opacity: 1;
    pointer-events: all;
  }

  /* Hide some controls in PiP mode */
  .pip-controls .controls-left .control-button:not(:first-child),
  .pip-controls .controls-right > *:not(.control-button:last-child) {
    display: none;
  }

  /* Hide close button in PiP mode (handled via conditional rendering) */
  /* Hide subtitle menus and volume menus in PiP mode */
  .pip-controls .subtitle-menu,
  .pip-controls .volume-menu {
    display: none !important;
  }

  .pip-controls .time {
    font-size: 0.65rem;
  }

  .pip-controls .control-button {
    padding: 0.25rem;
  }

  .pip-controls .progress-bar {
    height: 2px;
    margin-bottom: 0.5rem;
  }

  .pip-controls .progress-bar:hover {
    height: 3px;
  }

  .progress-bar {
    width: 100%;
    height: 4px;
    background: transparent;
    cursor: pointer;
    margin-bottom: 1rem;
    position: relative;
    transition:
      height 0.15s ease,
      background 0.2s ease;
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
    z-index: 1;
  }

  .live-covered {
    position: absolute;
    top: 0;
    height: 100%;
    background: rgba(255, 255, 255, 0.3);
    border-radius: 2px;
    pointer-events: none;
    transition: width 0.3s ease;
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

  .preview-tooltip {
    position: absolute;
    bottom: 100%;
    transform: translateX(-50%);
    margin-bottom: 12px;
    pointer-events: none;
    z-index: 10;
    opacity: 0;
    visibility: hidden;
  }

  .preview-tooltip.preview-visible {
    opacity: 1;
    visibility: visible;
  }

  .preview-canvas {
    display: block;
    border: 2px solid #fff;
    border-radius: 4px;
    background: #000;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.8);
  }

  .preview-time {
    text-align: center;
    margin-top: 6px;
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
    background: rgba(0, 0, 0, 0.9);
    padding: 4px 8px;
    border-radius: 4px;
    color: #fff;
    font-weight: 500;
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

  .controls-left {
    justify-content: flex-start;
  }

  .controls-center {
    justify-content: center;
  }

  .controls-right {
    justify-content: flex-end;
  }

  .control-button {
    background: none;
    border: none;
    color: #fff;
    cursor: pointer;
    padding: 0.5rem;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: opacity 0.15s ease;
    opacity: 0.9;
    position: relative;
  }

  .control-button[data-tooltip]::after {
    content: attr(data-tooltip);
    position: absolute;
    bottom: calc(100% + 8px);
    left: 50%;
    transform: translateX(-50%) translateY(4px);
    background: rgba(14, 14, 18, 0.96);
    border: 1px solid var(--color-border);
    border-radius: 6px;
    padding: 0.3rem 0.6rem;
    font-size: 0.7rem;
    font-weight: 500;
    color: var(--color-text-muted);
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
  }

  .control-button.subtitle-active {
    opacity: 1;
  }

  .control-button.generating {
    color: var(--color-accent);
    opacity: 1;
    animation: pulse 1.5s ease-in-out infinite;
  }

  @keyframes pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.5;
    }
  }

  .time {
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    opacity: 0.9;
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
    background: var(--surface-panel);
    backdrop-filter: blur(var(--blur-md));
    -webkit-backdrop-filter: blur(var(--blur-md));
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 1rem 0.75rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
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

  .volume-slider-vertical::-webkit-slider-thumb:hover {
    transform: scale(1.2);
  }

  .volume-slider-vertical::-moz-range-thumb:hover {
    transform: scale(1.2);
  }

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

  .audio-tracks-divider {
    width: 100%;
    height: 1px;
    background: rgba(255, 255, 255, 0.1);
    margin: 0.25rem 0;
  }

  .audio-tracks-label {
    font-size: 0.65rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: rgba(255, 255, 255, 0.4);
    padding: 0 0.25rem;
    align-self: flex-start;
  }

  .audio-track-option {
    width: 100%;
    padding: 0.4rem 0.5rem;
    background: none;
    border: 1px solid transparent;
    border-radius: 5px;
    color: rgba(255, 255, 255, 0.85);
    text-align: left;
    cursor: pointer;
    font-size: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    transition: all 0.15s ease;
  }

  .audio-track-option:hover {
    background: rgba(255, 255, 255, 0.08);
  }

  .audio-track-option.selected {
    border-color: rgba(255, 255, 255, 0.2);
    background: rgba(255, 255, 255, 0.06);
  }

  .audio-track-name {
    font-weight: 600;
    color: #fff;
  }

  .audio-track-desc {
    font-size: 0.65rem;
    color: rgba(255, 255, 255, 0.5);
  }

  .subtitle-control {
    position: relative;
  }

  .subtitle-menu {
    position: absolute;
    bottom: 100%;
    right: 0;
    margin-bottom: 0.5rem;
    background: var(--surface-panel);
    backdrop-filter: blur(var(--blur-md));
    -webkit-backdrop-filter: blur(var(--blur-md));
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 0.5rem 0;
    width: 320px;
    max-height: min(70vh, 640px);
    overflow-y: auto;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    z-index: 100;
  }

  .subtitle-menu-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.35rem 1rem 0.6rem;
  }

  .subtitle-menu-title {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: rgba(255, 255, 255, 0.6);
  }

  .menu-switch {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 2px;
    border: none;
    background: none;
    color: rgba(255, 255, 255, 0.6);
    font: inherit;
    font-size: 0.75rem;
    cursor: pointer;
  }

  .menu-switch:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .menu-switch-track {
    position: relative;
    width: 30px;
    height: 18px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.18);
    transition: background 0.15s ease;
  }

  .menu-switch-track::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s ease;
  }

  .menu-switch[aria-checked="true"] .menu-switch-track {
    background: var(--color-accent);
  }

  .menu-switch[aria-checked="true"] .menu-switch-track::after {
    transform: translateX(12px);
  }

  .menu-switch:focus-visible,
  .line-select:focus-visible,
  .line-timing-btn:focus-visible,
  .swap-lines:focus-visible,
  .generation-row-cancel:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }

  .generation-row {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin: 0 0.75rem 0.6rem;
    padding: 0.6rem 0.7rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.06);
  }

  .generation-row-top {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.75rem;
  }

  .generation-row-message {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #fff;
  }

  .generation-row-percent {
    font-variant-numeric: tabular-nums;
    color: rgba(255, 255, 255, 0.6);
  }

  .generation-row-cancel {
    padding: 0.2rem 0.55rem;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 6px;
    background: none;
    color: #fff;
    font: inherit;
    font-size: 0.72rem;
    cursor: pointer;
  }

  .generation-row-cancel:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.1);
  }

  .generation-row-cancel:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .generation-row-track {
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
  }

  .generation-row-fill {
    height: 100%;
    background: var(--color-accent);
    transition: width 0.3s ease;
  }

  .generation-row-hint {
    font-size: 0.68rem;
    color: rgba(255, 255, 255, 0.45);
  }

  .line-pickers {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0 1rem 0.25rem;
  }

  .line-picker {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .line-picker-label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.65);
  }

  .line-size-icon {
    display: inline-grid;
    place-items: center;
    width: 24px;
    height: 18px;
    border-radius: 4px;
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    font-size: 0.7rem;
    font-weight: 700;
    line-height: 1;
  }

  .line-size-icon.small {
    font-size: 0.55rem;
    color: rgba(255, 255, 255, 0.7);
  }

  .line-hidden-tag {
    font-weight: 500;
    color: #f2b45c;
  }

  .line-select {
    width: 100%;
    padding: 0.45rem 0.6rem;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.06);
    color: #fff;
    font: inherit;
    font-size: 0.82rem;
    color-scheme: dark;
    cursor: pointer;
  }

  .line-select:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .line-select option {
    background: #1b1a22;
    color: #fff;
  }

  .line-timing {
    display: flex;
    align-items: center;
    gap: 2px;
    font-size: 0.72rem;
    color: rgba(255, 255, 255, 0.45);
  }

  .line-timing-label {
    margin-right: 0.35rem;
  }

  .line-timing-btn {
    min-width: 26px;
    height: 24px;
    padding: 0 0.4rem;
    border: none;
    border-radius: 6px;
    background: none;
    color: rgba(255, 255, 255, 0.7);
    font: inherit;
    cursor: pointer;
  }

  .line-timing-btn:hover {
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
  }

  .line-timing-value {
    min-width: 58px;
    font-variant-numeric: tabular-nums;
    color: #fff;
  }

  .line-timing-value.shifted {
    color: #f2b45c;
  }

  .swap-lines {
    align-self: center;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.25rem 0.55rem;
    border: none;
    border-radius: 6px;
    background: none;
    color: rgba(255, 255, 255, 0.65);
    font: inherit;
    font-size: 0.74rem;
    cursor: pointer;
  }

  .swap-lines:hover {
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
  }

  .swap-lines kbd {
    font: inherit;
    font-size: 0.65rem;
    color: rgba(255, 255, 255, 0.4);
  }

  .model-option.add-toggle {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }

  :global(.add-chevron) {
    color: rgba(255, 255, 255, 0.6);
    transition: transform 0.15s ease;
  }

  :global(.add-chevron.open) {
    transform: rotate(90deg);
  }

  .model-option:disabled {
    cursor: default;
    opacity: 0.5;
  }

  .model-option:disabled:hover {
    background: none;
  }

  .model-option.add-back {
    padding-top: 0.5rem;
    padding-bottom: 0.5rem;
  }

  .subtitle-count-badge {
    position: absolute;
    top: 2px;
    right: 0;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 999px;
    background: var(--color-accent);
    color: #140f24;
    font-size: 0.6rem;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
    pointer-events: none;
  }

  .subtitle-menu-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.05);
    margin: 0.5rem 0;
  }

  .model-header {
    padding: 0.5rem 1rem;
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: rgba(255, 255, 255, 0.6);
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    margin-bottom: 0.5rem;
  }

  .model-option {
    width: 100%;
    padding: 0.75rem 1rem;
    background: none;
    border: none;
    color: rgba(255, 255, 255, 0.9);
    text-align: left;
    cursor: pointer;
    font-size: 0.875rem;
    transition: all 0.15s ease;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .model-option:hover {
    background: rgba(255, 255, 255, 0.1);
  }

  .model-name {
    font-weight: 600;
    color: #fff;
  }

  .model-desc {
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.6);
  }

  .no-models-message {
    padding: 1rem;
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.7);
    text-align: center;
    line-height: 1.5;
  }

  .generation-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: var(--surface-overlay);
    backdrop-filter: blur(var(--blur-md));
    -webkit-backdrop-filter: blur(var(--blur-md));
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    animation: fadeIn 0.3s ease;
  }

  @keyframes fadeIn {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  .generation-modal {
    background: rgba(20, 20, 20, 0.95);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 16px;
    padding: 2.5rem;
    min-width: 400px;
    max-width: 500px;
    text-align: center;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.8);
    animation: slideUp 0.3s ease;
  }

  @keyframes slideUp {
    from {
      transform: translateY(20px);
      opacity: 0;
    }
    to {
      transform: translateY(0);
      opacity: 1;
    }
  }

  .generation-icon {
    margin-bottom: 1.5rem;
    display: flex;
    justify-content: center;
  }

  :global(.spinner) {
    animation: spin 2s linear infinite;
  }

  @keyframes spin {
    from {
      transform: rotate(0deg);
    }
    to {
      transform: rotate(360deg);
    }
  }

  .generation-modal h3 {
    font-size: 1.5rem;
    font-weight: 600;
    margin-bottom: 1.5rem;
    color: #fff;
  }

  .progress-container {
    margin-bottom: 1.5rem;
  }

  .progress-track {
    width: 100%;
    height: 8px;
    background: rgba(255, 255, 255, 0.1);
    border-radius: 4px;
    overflow: hidden;
    margin-bottom: 0.75rem;
  }

  .progress-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--color-accent), #8c77ff);
    border-radius: 4px;
    transition: width 0.3s ease;
    box-shadow: 0 0 10px rgba(166, 107, 255, 0.5);
  }

  .progress-percentage {
    font-size: 1.25rem;
    font-weight: 600;
    color: var(--color-accent);
    font-variant-numeric: tabular-nums;
  }

  .generation-message {
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.7);
    line-height: 1.5;
    margin: 0;
  }

  /* Context Menu */
  .context-menu {
    position: fixed;
    background: var(--surface-panel);
    backdrop-filter: blur(var(--blur-md));
    -webkit-backdrop-filter: blur(var(--blur-md));
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 0.5rem 0;
    min-width: 200px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    z-index: 1000;
  }

  .context-menu-item {
    width: 100%;
    padding: 0.75rem 1rem;
    background: none;
    border: none;
    color: rgba(255, 255, 255, 0.9);
    text-align: left;
    cursor: pointer;
    font-size: 0.875rem;
    transition: all 0.15s ease;
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .context-menu-item:hover {
    background: rgba(255, 255, 255, 0.1);
  }

  .shortcut {
    margin-left: auto;
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.5);
    font-family: monospace;
    padding: 0.125rem 0.375rem;
    background: rgba(255, 255, 255, 0.05);
    border-radius: 3px;
    border: 1px solid rgba(255, 255, 255, 0.1);
  }

  .context-menu-divider {
    height: 1px;
    background: rgba(255, 255, 255, 0.1);
    margin: 0.5rem 0;
  }

  .context-menu-item-wrapper {
    position: relative;
  }

  .context-submenu {
    position: absolute;
    left: 100%;
    top: 0;
    margin-left: 0.5rem;
    background: var(--surface-panel);
    backdrop-filter: blur(var(--blur-md));
    -webkit-backdrop-filter: blur(var(--blur-md));
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 0.5rem 0;
    min-width: 180px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    z-index: 1001;
  }

  .hevc-warning-banner {
    position: fixed;
    top: 1rem;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 0.6rem;
    background: rgba(18, 18, 22, 0.95);
    border: 1px solid var(--color-border);
    border-left: 2px solid var(--color-accent);
    border-radius: 10px;
    padding: 0.6rem 1rem;
    z-index: 900;
    max-width: 520px;
    width: max-content;
    box-shadow: 0 4px 24px rgba(0, 0, 0, 0.7);
    animation: slideDown 0.25s ease;
  }

  @keyframes slideDown {
    from { transform: translateX(-50%) translateY(-8px); opacity: 0; }
    to   { transform: translateX(-50%) translateY(0);   opacity: 1; }
  }

  :global(.hevc-warning-icon) {
    color: var(--color-accent);
    opacity: 0.8;
    flex-shrink: 0;
  }

  .hevc-warning-text {
    font-size: 0.8rem;
    color: var(--color-text-muted);
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .hevc-warning-link {
    background: none;
    border: none;
    color: var(--color-accent);
    font-size: 0.8rem;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
    text-underline-offset: 2px;
    opacity: 0.85;
  }

  .hevc-warning-link:hover {
    opacity: 1;
  }

  .hevc-warning-dismiss {
    background: none;
    border: none;
    color: var(--color-text-subtle);
    cursor: pointer;
    padding: 0;
    display: flex;
    align-items: center;
    flex-shrink: 0;
    margin-left: 0.2rem;
    transition: color 0.15s ease;
  }

  .hevc-warning-dismiss:hover {
    color: var(--color-text-muted);
  }

  /* Next video countdown overlay - Netflix Style Card */
  .next-video-overlay {
    position: fixed;
    bottom: 5rem;
    right: 2.5rem;
    width: 340px;
    background: rgba(18, 18, 22, 0.85);
    backdrop-filter: blur(30px);
    -webkit-backdrop-filter: blur(30px);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 16px;
    overflow: hidden;
    z-index: 90;
    display: flex;
    flex-direction: column;
    box-shadow: 0 24px 48px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.1);
    transform-origin: bottom right;
    animation: scaleIn 0.4s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
    transition: transform 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .next-video-overlay:hover {
    transform: scale(1.02);
  }

  @keyframes scaleIn {
    from { opacity: 0; transform: scale(0.95) translateY(12px); }
    to   { opacity: 1; transform: scale(1) translateY(0); }
  }

  .next-video-thumbnail-container {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    overflow: hidden;
  }

  .next-video-thumbnail {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.4s ease;
  }

  .next-video-overlay:hover .next-video-thumbnail {
    transform: scale(1.05);
  }

  .next-video-thumbnail-placeholder {
    width: 100%;
    height: 100%;
    background: rgba(255, 255, 255, 0.04);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .next-video-thumbnail-overlay {
    position: absolute;
    inset: 0;
    background: linear-gradient(to bottom, transparent 40%, rgba(18, 18, 22, 0.9) 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background 0.3s ease;
  }

  .next-video-overlay:hover .next-video-thumbnail-overlay {
    background: linear-gradient(to bottom, rgba(0, 0, 0, 0.2) 0%, rgba(18, 18, 22, 0.9) 100%);
  }

  .next-video-play-icon {
    width: 64px;
    height: 64px;
    border-radius: 50%;
    background: rgba(0, 0, 0, 0.4);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    border: 1px solid rgba(255, 255, 255, 0.2);
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    opacity: 0;
    transform: scale(0.8);
    transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .next-video-overlay:hover .next-video-play-icon {
    opacity: 1;
    transform: scale(1);
  }

  .next-video-info {
    padding: 0 1.25rem 1.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    position: relative;
    margin-top: -1.5rem; /* Pull up to overlap the gradient */
    z-index: 2;
  }

  .next-video-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .next-video-label {
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--color-accent); /* Accented label */
  }

  .next-video-countdown-text {
    font-size: 0.75rem;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.6);
  }

  .next-video-name {
    font-size: 1rem;
    font-weight: 600;
    color: #fff;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    text-shadow: 0 2px 4px rgba(0,0,0,0.5);
  }

  .next-video-progress-track {
    width: 100%;
    height: 3px;
    background: rgba(255, 255, 255, 0.1);
    border-radius: 2px;
    overflow: hidden;
    margin: 0.5rem 0;
  }

  .next-video-progress-fill {
    height: 100%;
    background: var(--color-accent);
    border-radius: 2px;
    box-shadow: 0 0 8px rgba(166, 107, 255, 0.6);
  }

  .next-video-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.25rem;
  }

  .next-video-btn {
    flex: 1;
    padding: 0.5rem 0.75rem;
    border-radius: 8px;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .next-video-cancel {
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    color: rgba(255, 255, 255, 0.7);
  }

  .next-video-cancel:hover {
    background: rgba(255, 255, 255, 0.1);
    border-color: rgba(255, 255, 255, 0.2);
    color: #fff;
  }

  .next-video-play {
    background: #fff;
    border: 1px solid transparent;
    color: #000;
  }

  .next-video-play:hover {
    background: rgba(255, 255, 255, 0.9);
    transform: scale(1.02);
  }
</style>
