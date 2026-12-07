<script lang="ts">
  import { readStorage, removeStorage, writeStorage } from "$lib/utils/storage";
  import "$lib/styles/global.css";
  import theme from "$lib/theme.json";
  import { invoke } from "@tauri-apps/api/core";

  // Inject design tokens as CSS custom properties (no SSR, document is available)
  {
    const tokens: Record<string, string> = {
      "--blur-sm":                 theme.blur.sm,
      "--blur-md":                 theme.blur.md,
      "--blur-lg":                 theme.blur.lg,
      "--surface-gallery":         theme.surface.gallery,
      "--surface-overlay":         theme.surface.overlay,
      "--surface-panel":           theme.surface.panel,
      "--surface-badge":           theme.surface.badge,
      "--color-accent":            theme.color.accent,
      "--color-accent-hover":      theme.color.accentHover,
      "--color-accent-subtle":     theme.color.accentSubtle,
      "--color-accent-border":     theme.color.accentBorder,
      "--color-accent-border-hover": theme.color.accentBorderHover,
      "--color-accent-gradient-end": theme.color.accentGradientEnd,
      "--color-border":            theme.color.border,
      "--color-border-strong":     theme.color.borderStrong,
      "--color-interactive":       theme.color.interactive,
      "--color-interactive-hover": theme.color.interactiveHover,
      "--color-text":              theme.color.text,
      "--color-text-muted":        theme.color.textMuted,
      "--color-text-subtle":       theme.color.textSubtle,
    };
    const root = document.documentElement;
    for (const [k, v] of Object.entries(tokens)) root.style.setProperty(k, v);
  }
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import { listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { onMount, setContext, tick } from "svelte";
  import { fade } from "svelte/transition";
  import { afterNavigate, goto } from "$app/navigation";
  import { page } from "$app/stores";
  import ErrorScreen from "$lib/components/ErrorScreen.svelte";
  import {
    X,
    Settings,
    Check,
    Loader2,
    Cpu,
    Download,
    Info,
    ChevronDown,
    ExternalLink,
    Code,
    Mail,
    Heart,
    Bug,
    Globe,
    Shield,
    ShieldAlert,
    ScrollText,
    Users,
    Star,
    Keyboard,
    FolderOpen,
    Play,
    Maximize2,
    PictureInPicture2,
    Ban,
    Repeat,
    SkipForward,
    ZapOff,
    Gauge,
    Waves,
    Wind,
    RotateCcw,
    Plus,
    Pin,
    Sparkles,
    Activity,
    Layers,
    MemoryStick,
    Gpu,
  } from "lucide-svelte";
  import Button from "$lib/components/Button.svelte";
  import LibrarySettings from "$lib/components/LibrarySettings.svelte";
  import FFmpegSettings from "$lib/components/FFmpegSettings.svelte";
  import WhatsNew from "$lib/components/WhatsNew.svelte";
  import { trapFocus } from "$lib/utils/trapFocus";
  import { getAppVersion } from "$lib/utils/version";
  import {
    LAST_SEEN_VERSION_KEY,
    whatsNewReleases,
    type WhatsNewAction,
  } from "$lib/utils/whatsNew";
  import PlayerPreferencesPicker, {
    type PlayerPreferenceOption,
  } from "$lib/components/PlayerPreferencesPicker.svelte";
  import UpdateManager, {
    type UpdateManagerAPI,
  } from "$lib/components/UpdateManager.svelte";
  import UpdateNotification from "$lib/components/UpdateNotification.svelte";
  import { getFormattedVersion } from "$lib/utils/version";
  import { isAudio } from "$lib/utils/mediaType";
  import {
    getDefaultPlayMode,
    getEndBehavior,
    getFadeMode,
    AUTO_LIVE_SUBTITLES_KEY,
    getAutoLiveSubtitles,
    LIVE_SUBTITLE_WAIT_KEY,
    getLiveSubtitleWait,
    LIVE_TRANSLATE_KEY,
    getLiveTranslate,
    LIVE_DUAL_SUBTITLES_KEY,
    LIVE_DUAL_SUBTITLES_EVENT,
    LIVE_SUBTITLE_WAIT_EVENT,
    getLiveDualSubtitles,
    SUBTITLE_POSITION_KEY,
    SUBTITLE_POSITION_EVENT,
    getSubtitlePosition,
    type SubtitlePosition,
    type LiveSubtitleWait,
    type DefaultPlayMode,
    type EndBehavior,
    type FadeMode,
  } from "$lib/utils/playerPreferences";
  import {
    adviseFeatures,
    displayHardwareName,
    featureVerdicts,
    featureWarning,
    HARDWARE_CHECK_KEY,
    HARDWARE_CHECK_VERSION,
    loadHardwareCheck,
    VERDICT_LABELS,
    type FeatureId,
    type HardwareReport,
    type StoredHardwareCheck,
  } from "$lib/utils/featureAdvice";
  import {
    appSettings,
    setupStore,
    type SetupStatus,
  } from "$lib/stores/appStore";
  import { watchProgressStore } from "$lib/stores/watchProgressStore";

  let { children } = $props();

  let appReady = $state(false);

  // Shared state accessible via context
  let showSettings = $state(false);
  let showSetupDialog = $state(false);
  let selectedModelForSetup = $state<string>("tiny");
  let isDownloading = $state(false);
  let downloadProgress = $state(0);
  let downloadMessage = $state("");
  let isCheckingForUpdates = $state(false);
  let selectedTab = $state("ai"); // 'ai' | 'library' | 'player' | 'shortcuts' | 'updates' | 'community' | 'about'
  let modelsExpanded = $state(false);
  let skipPlayerPreferencePersist = false;

  const defaultPlayModeOptions: PlayerPreferenceOption<DefaultPlayMode>[] = [
    {
      value: "cinematic",
      icon: Play,
      label: "Cinematic",
      description: "Focused view with blurred background",
    },
    {
      value: "fullscreen",
      icon: Maximize2,
      label: "Fullscreen",
      description: "Video fills the entire window",
    },
    {
      value: "pip",
      icon: PictureInPicture2,
      label: "Picture-in-Picture",
      description: "Floating compact window",
    },
  ];

  const endBehaviorOptions: PlayerPreferenceOption<EndBehavior>[] = [
    {
      value: "nothing",
      icon: Ban,
      label: "Do Nothing",
      description: "Stop at the end of the video",
    },
    {
      value: "loop",
      icon: Repeat,
      label: "Loop",
      description: "Replay the same video",
    },
    {
      value: "next",
      icon: SkipForward,
      label: "Play Next",
      description: "Automatically play the next video from your gallery",
    },
  ];

  const fadeModeOptions: PlayerPreferenceOption<FadeMode>[] = [
    {
      value: "off",
      icon: ZapOff,
      label: "Off",
      description: "Instant volume change, no fade",
    },
    {
      value: "short",
      icon: Gauge,
      label: "Short",
      description: "Quick 300ms fade",
    },
    {
      value: "default",
      icon: Waves,
      label: "Default",
      description: "Smooth 800ms fade",
    },
    {
      value: "long",
      icon: Wind,
      label: "Long",
      description: "Slow 1.5s cinematic fade",
    },
  ];

  const subtitlePositionOptions: PlayerPreferenceOption<SubtitlePosition>[] = [
    {
      value: "fixed",
      icon: Pin,
      label: "Fixed",
      description: "Always where the Position slider in the subtitle style puts them",
    },
    {
      value: "smart",
      icon: Sparkles,
      label: "Smart",
      description: "At the bottom, moving to the top to keep off on-screen text, faces and bright areas",
    },
  ];

  const _savedDefaultMode = readStorage("glucose_default_mode");
  let defaultPlayMode = $state<DefaultPlayMode>(
    getDefaultPlayMode(_savedDefaultMode)
  );

  $effect(() => {
    if (!showOnboarding && !skipPlayerPreferencePersist) writeStorage("glucose_default_mode", defaultPlayMode);
  });

  const _savedEndBehavior = readStorage("glucose_end_behavior");
  let endBehavior = $state<EndBehavior>(
    getEndBehavior(_savedEndBehavior)
  );

  $effect(() => {
    if (!showOnboarding && !skipPlayerPreferencePersist) writeStorage("glucose_end_behavior", endBehavior);
  });

  const _savedFadeMode = readStorage("glucose_fade");
  let fadeMode = $state<FadeMode>(getFadeMode(_savedFadeMode));

  $effect(() => {
    if (!showOnboarding && !skipPlayerPreferencePersist) writeStorage("glucose_fade", fadeMode);
  });

  const _savedSubtitlePosition =
    readStorage(SUBTITLE_POSITION_KEY);
  let subtitlePosition = $state<SubtitlePosition>(getSubtitlePosition(_savedSubtitlePosition));

  $effect(() => {
    if (!showOnboarding && !skipPlayerPreferencePersist) {
      writeStorage(SUBTITLE_POSITION_KEY, subtitlePosition);
      window.dispatchEvent(new Event(SUBTITLE_POSITION_EVENT));
    }
  });

  // The player's subtitle style panel changes the same setting.
  $effect(() => {
    const read = () => {
      subtitlePosition = getSubtitlePosition(readStorage(SUBTITLE_POSITION_KEY));
    };
    window.addEventListener(SUBTITLE_POSITION_EVENT, read);
    return () => window.removeEventListener(SUBTITLE_POSITION_EVENT, read);
  });

  let autoLiveSubtitles = $state(
    getAutoLiveSubtitles(
      readStorage(AUTO_LIVE_SUBTITLES_KEY),
    ),
  );

  function toggleAutoLiveSubtitles() {
    autoLiveSubtitles = !autoLiveSubtitles;
    writeStorage(AUTO_LIVE_SUBTITLES_KEY, String(autoLiveSubtitles));
  }

  let liveSubtitleWait = $state<LiveSubtitleWait>(
    getLiveSubtitleWait(
      readStorage(LIVE_SUBTITLE_WAIT_KEY),
    ),
  );

  function setLiveSubtitleWait(value: string) {
    liveSubtitleWait = getLiveSubtitleWait(value);
    writeStorage(LIVE_SUBTITLE_WAIT_KEY, liveSubtitleWait);
    window.dispatchEvent(new Event(LIVE_SUBTITLE_WAIT_EVENT));
  }

  let liveTranslate = $state<string>(
    getLiveTranslate(
      readStorage(LIVE_TRANSLATE_KEY),
    ) ?? "off",
  );

  function setLiveTranslate(value: string) {
    const lang = getLiveTranslate(value);
    liveTranslate = lang ?? "off";
    if (lang) writeStorage(LIVE_TRANSLATE_KEY, lang);
    else removeStorage(LIVE_TRANSLATE_KEY);
  }

  // Translation models (Settings > AI > Live Subtitles): one download per language pair,
  // from translation_models.rs.
  interface TranslationModel {
    source: string;
    target: string;
    installed: boolean;
    size_mb: number;
  }
  const LANGUAGE_LABELS: Record<string, string> = {
    en: "English",
    de: "German",
    fr: "French",
    es: "Spanish",
    ru: "Russian",
    tr: "Turkish",
    it: "Italian",
    nl: "Dutch",
  };
  let translationModels = $state<TranslationModel[]>([]);
  // "source-target" of the pair being downloaded, and its progress (0-100).
  let translationDownload = $state<{ pair: string; percent: number } | null>(null);
  let translationModelError = $state<string | null>(null);
  const pairKey = (m: { source: string; target: string }) => `${m.source}-${m.target}`;
  const pairLabel = (m: { source: string; target: string }) =>
    `${LANGUAGE_LABELS[m.source] ?? m.source} → ${LANGUAGE_LABELS[m.target] ?? m.target}`;

  // Pairs the chosen translation language needs that are not installed yet: English
  // speech into it, or, for English, any of the languages translated into English.
  let missingTranslationModels = $derived(
    liveTranslate === "off"
      ? []
      : liveTranslate === "en"
        ? translationModels.filter((m) => m.target === "en").every((m) => !m.installed)
          ? translationModels.filter((m) => m.target === "en")
          : []
        : translationModels.filter((m) => m.source === "en" && m.target === liveTranslate && !m.installed),
  );

  async function loadTranslationModels() {
    try {
      translationModels = await invoke<TranslationModel[]>("translation_models");
    } catch (err) {
      console.error("Failed to list translation models:", err);
    }
  }

  async function downloadTranslationModel(model: TranslationModel) {
    if (translationDownload) return;
    translationModelError = null;
    translationDownload = { pair: pairKey(model), percent: 0 };
    try {
      await invoke("download_translation_model", { source: model.source, target: model.target });
    } catch (err) {
      translationModelError = `${pairLabel(model)}: ${err}`;
    } finally {
      translationDownload = null;
      await loadTranslationModels();
    }
  }

  async function deleteTranslationModel(model: TranslationModel) {
    translationModelError = null;
    try {
      await invoke("delete_translation_model", { source: model.source, target: model.target });
    } catch (err) {
      translationModelError = `${pairLabel(model)}: ${err}`;
    }
    await loadTranslationModels();
  }

  $effect(() => {
    if (showSettings && selectedTab === "ai") loadTranslationModels();
  });

  // Hardware check (Features tab): measures what this PC can run and advises per feature.
  // It runs once by itself after onboarding, then again only from "Check again".
  let hardwareCheck = $state<StoredHardwareCheck | null>(
    loadHardwareCheck(readStorage(HARDWARE_CHECK_KEY)),
  );
  let hardwareChecking = $state(false);
  let hardwareCheckError = $state<string | null>(null);
  let featureAdvice = $derived(hardwareCheck ? adviseFeatures(hardwareCheck.report) : []);
  // Warnings shown next to the features' own settings.
  let featureWarnings = $derived.by(() => {
    const verdicts = featureVerdicts(hardwareCheck);
    return {
      live: featureWarning(verdicts.live),
      translation: featureWarning(verdicts.translation),
      smart: featureWarning(verdicts.smart),
    };
  });
  const FEATURE_TURNED_OFF_NAMES: Record<FeatureId, string> = {
    live: "auto-start for live subtitles",
    translation: "live translation",
    smart: "smart subtitle position",
    generation: "AI subtitles",
  };

  // `turnOff` lists the features this check switches off when it rates them "Not
  // recommended" (the user can switch them back on): all of them for the automatic first
  // check, and the speech features for the check after the first speech model download,
  // since the first check had no model to test them with. "Check again" changes nothing.
  // `cancellable` checks are stopped when a video opens, and run again later.
  let hardwareCheckCancellable = false;
  async function runHardwareCheck(turnOff: FeatureId[] = [], cancellable = false) {
    if (hardwareChecking) return;
    hardwareChecking = true;
    hardwareCheckCancellable = cancellable;
    hardwareCheckError = null;
    try {
      const report = await invoke<HardwareReport>("run_hardware_check");
      const turnedOff: FeatureId[] = [];
      for (const advice of adviseFeatures(report)) {
        if (advice.verdict !== "poor" || !turnOff.includes(advice.id)) continue;
        if (advice.id === "live" && autoLiveSubtitles) {
          toggleAutoLiveSubtitles();
          turnedOff.push("live");
        } else if (advice.id === "translation" && liveTranslate !== "off") {
          setLiveTranslate("off");
          turnedOff.push("translation");
        } else if (advice.id === "smart" && subtitlePosition === "smart") {
          subtitlePosition = "fixed";
          turnedOff.push("smart");
        }
      }
      hardwareCheck = {
        version: HARDWARE_CHECK_VERSION,
        checkedAt: new Date().toISOString(),
        report,
        turnedOff: [...new Set([...(hardwareCheck?.turnedOff ?? []), ...turnedOff])],
      };
      writeStorage(HARDWARE_CHECK_KEY, JSON.stringify(hardwareCheck));
      window.dispatchEvent(new Event(HARDWARE_CHECK_KEY));
    } catch (err) {
      // A cancelled first check runs again once the library is showing.
      if (String(err) !== "cancelled") hardwareCheckError = String(err);
    } finally {
      hardwareChecking = false;
      hardwareCheckCancellable = false;
    }
  }

  // The automatic check stops when a video opens, so it cannot make playback stutter.
  $effect(() => {
    if (!isOnGallery && hardwareChecking && hardwareCheckCancellable) {
      invoke("cancel_hardware_check").catch(() => {});
    }
  });

  // The first check waits until onboarding is done and the library is showing, since the
  // speech test keeps the processor busy for a few seconds and would make a playing video
  // stutter (Glucose can open straight into the player from a file).
  let firstHardwareCheckTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    const ready = !showOnboarding && !hardwareCheck && isOnGallery;
    if (ready && !firstHardwareCheckTimer) {
      firstHardwareCheckTimer = setTimeout(() => {
        firstHardwareCheckTimer = null;
        if (isOnGallery && !hardwareCheck) runHardwareCheck(["live", "translation", "smart"], true);
      }, 5000);
    } else if (!ready && firstHardwareCheckTimer) {
      clearTimeout(firstHardwareCheckTimer);
      firstHardwareCheckTimer = null;
    }
  });

  let liveDualSubtitles = $state(
    getLiveDualSubtitles(
      readStorage(LIVE_DUAL_SUBTITLES_KEY),
    ),
  );

  function toggleLiveDualSubtitles() {
    liveDualSubtitles = !liveDualSubtitles;
    writeStorage(LIVE_DUAL_SUBTITLES_KEY, String(liveDualSubtitles));
    window.dispatchEvent(new Event(LIVE_DUAL_SUBTITLES_EVENT));
  }

  // Set while a screen has crashed and its error boundary shows the error screen;
  // navigating away resets the boundary so the next screen renders normally.
  let resetCrashedScreen: (() => void) | null = null;
  // Where the crash happened. A screen that crashed while the navigation to it rendered
  // is not reset again right away, which would only crash it again and flash.
  let crashedPath: string | null = null;

  afterNavigate((navigation) => {
    if (navigation.to?.url.pathname === crashedPath) return;
    const reset = resetCrashedScreen;
    resetCrashedScreen = null;
    crashedPath = null;
    reset?.();
  });

  function decodeURIComponentSafe(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function screenErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  const _isFirstRun = _savedDefaultMode === null && _savedEndBehavior === null && _savedFadeMode === null;
  let showOnboarding = $state(_isFirstRun);

  // "What's new" after an update to a new feature version (see whatsNew.ts): shown once,
  // only in the library and never over onboarding or Settings, with every feature version
  // since the one last seen. Fresh installs and patch updates just record the version.
  const appVersion = getAppVersion();
  const whatsNewItems = whatsNewReleases(
    appVersion,
    readStorage(LAST_SEEN_VERSION_KEY),
    !_isFirstRun,
  );
  const whatsNewPending = whatsNewItems.length > 0;
  if (!whatsNewPending) {
    writeStorage(LAST_SEEN_VERSION_KEY, appVersion);
  }
  let showWhatsNew = $state(false);
  let whatsNewSeen = $state(false);
  let whatsNewTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    const ready = whatsNewPending && !whatsNewSeen && !showWhatsNew && isOnGallery && !showOnboarding && !showSettings;
    if (ready && !whatsNewTimer) {
      whatsNewTimer = setTimeout(() => {
        whatsNewTimer = null;
        if (isOnGallery && !showOnboarding && !showSettings) showWhatsNew = true;
      }, 1200);
    } else if (!ready && whatsNewTimer) {
      clearTimeout(whatsNewTimer);
      whatsNewTimer = null;
    }
  });

  function closeWhatsNew() {
    showWhatsNew = false;
    whatsNewSeen = true;
    writeStorage(LAST_SEEN_VERSION_KEY, appVersion);
  }

  // Returns true when the action happened in place; the others close the screen and open
  // the right Settings tab.
  function whatsNewAction(action: WhatsNewAction): boolean {
    if (action === "smart") {
      subtitlePosition = "smart";
      return true;
    }
    closeWhatsNew();
    selectedTab = action === "features" ? "features" : "ai";
    showSettings = true;
    return false;
  }
  let onboardingModalEl = $state<HTMLDivElement | undefined>(undefined);
  let onboardingError = $state<string | null>(null);
  let onboardingPathsRequestId = 0;
  $effect(() => {
    if (showOnboarding) {
      const requestId = ++onboardingPathsRequestId;
      // Seed library folder list from backend defaults / saved config
      invoke<string[]>("get_gallery_paths").then((p) => {
        if (showOnboarding && requestId === onboardingPathsRequestId && onboardingPaths.length === 0) {
          onboardingPaths = p;
          if (p.length > 0) onboardingError = null;
        }
      }).catch((err) => {
        console.error("get_gallery_paths failed", { err, requestId, onboardingPathsRequestId });
      });
      return () => {
        onboardingPathsRequestId++;
      };
    }
  });

  let onboardingPaths = $state<string[]>([]);

  function _obNormPath(p: string): string {
    return p.toLowerCase().replace(/\\/g, '/').replace(/\/$/, '');
  }

  async function obAddFolder() {
    let folder: string | null = null;
    try {
      folder = await invoke<string | null>("open_folder_dialog");
    } catch (err) {
      console.error("Failed to open folder dialog:", err);
      onboardingError = "Failed to add folder. Try again.";
      return;
    }
    if (!folder) return;
    const folderPath = folder;
    if (onboardingPaths.some(p => _obNormPath(p) === _obNormPath(folderPath))) return;
    onboardingPaths = [...onboardingPaths, folderPath];
    onboardingError = null;
  }

  function obRemoveFolder(path: string) {
    if (onboardingPaths.length <= 1) return;
    onboardingPaths = onboardingPaths.filter(p => p !== path);
  }

  function _maybeShowSetupDialog() {
    if (setupStatus && !setupStatus.setup_completed && setupStatus.models_installed.length === 0) {
      showSetupDialog = true;
    }
  }

  async function completeOnboarding(): Promise<boolean> {
    if (onboardingPaths.length === 0) {
      onboardingError = "Add at least one folder to continue";
      onboardingModalEl?.focus();
      return false;
    }
    try {
      await invoke("save_gallery_paths", { paths: onboardingPaths });
      onboardingError = null;
      showOnboarding = false;
      _maybeShowSetupDialog();
      return true;
    } catch (err) {
      console.error("Failed to save gallery paths:", err);
      onboardingError = "Failed to save folders. Try again.";
      return false;
    }
  }

  function skipOnboarding() {
    resetPlayerPreferences();
    showOnboarding = false;
    _maybeShowSetupDialog();
  }

  function resetPlayerPreferences() {
    defaultPlayMode = getDefaultPlayMode(null);
    endBehavior = getEndBehavior(null);
    fadeMode = getFadeMode(null);
    subtitlePosition = getSubtitlePosition(null);
  }

  async function clearPlayerPreferences() {
    skipPlayerPreferencePersist = true;
    resetPlayerPreferences();
    removeStorage("glucose_default_mode");
    removeStorage("glucose_end_behavior");
    removeStorage("glucose_fade");
    removeStorage(SUBTITLE_POSITION_KEY);
    window.dispatchEvent(new Event(SUBTITLE_POSITION_EVENT));
    await tick();
    skipPlayerPreferencePersist = false;
  }

  // Update manager
  let updateManager: UpdateManagerAPI;
  let isOnGallery = $state(true);

  // Initialize from localStorage if available
  let lastAutoCheckTime = $state<number>(0);
  const storedAutoCheckTime = readStorage("lastAutoCheckTime");
  lastAutoCheckTime = storedAutoCheckTime ? parseInt(storedAutoCheckTime, 10) || 0 : 0;

  // Subscribe to stores
  let settings = $state($appSettings);
  let setupStatus = $state<SetupStatus | null>(null);

  // Subscribe to setupStore changes
  setupStore.subscribe((status) => {
    setupStatus = status;
  });

  // Track current route
  $effect(() => {
    isOnGallery = $page.route.id === "/" || $page.route.id === null;
  });

  // Provide context for child routes
  setContext("showSettings", () => (showSettings = true));
  setContext("showSetupDialog", () => (showSetupDialog = true));
  setContext("setupStatus", () => setupStatus);

  onMount(() => {
    let disposed = false;
    const unsubs: UnlistenFn[] = [];

    // Register Tauri event listeners
    (async () => {
      const results = await Promise.allSettled([
        listen<string>("open-file", async (event) => {
          const encodedPath = encodeURIComponent(event.payload);
          const params = new URLSearchParams({ mode: defaultPlayMode });
          await goto(
            isAudio(event.payload)
              ? `/audio/${encodedPath}`
              : `/player/${encodedPath}?${params.toString()}`,
          );
          invoke("mark_file_processed").catch(console.error);
        }),
        listen<{ paths: string[] }>("tauri://drag-drop", async (event) => {
          const path = event.payload?.paths?.[0];
          // A drop behind an open dialog or onboarding would navigate away underneath it.
          if (path && !showOnboarding && !showSettings && !showSetupDialog && !showWhatsNew) {
            // Checked by the backend: a regular file of a type the player opens, so a folder
            // named "x.mp4" or a TypeScript ".ts" file is turned away here.
            if (!(await invoke<boolean>("check_playable_file", { path }).catch(() => false))) {
              const name = path.split(/[\\/]/).pop();
              alert(`Glucose can't open "${name}". Drop a video or audio file instead.`);
              return;
            }
            const encodedPath = encodeURIComponent(path);
            const params = new URLSearchParams({ mode: defaultPlayMode });
            await goto(
              isAudio(path)
                ? `/audio/${encodedPath}`
                : `/player/${encodedPath}?${params.toString()}`,
            );
          }
        }),
        // Listen for download progress
        listen<{
          downloaded: number;
          total: number;
          percentage: number;
          message: string;
        }>("download-progress", (event) => {
          downloadProgress = event.payload.percentage;
          downloadMessage = event.payload.message;
        }),
        listen<{ source: string; target: string; downloaded: number; total: number }>(
          "translation-model-progress",
          (event) => {
            const p = event.payload;
            if (translationDownload?.pair === pairKey(p) && p.total > 0) {
              translationDownload = { pair: pairKey(p), percent: Math.min(100, (p.downloaded / p.total) * 100) };
            }
          },
        ),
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

    // Check setup status on first launch, then reveal the app. A fail-safe timeout
    // independently reveals the window if the setup check ever hangs, so a stuck invoke
    // can't leave the app permanently hidden behind the splash. The finally clears it
    // when the check completes normally; show()/appReady are idempotent.
    const revealFailSafe = setTimeout(() => {
      appReady = true;
      getCurrentWindow().show().catch(console.error);
    }, 3000);
    checkSetupStatus().finally(() => {
      clearTimeout(revealFailSafe);
      appReady = true;
      getCurrentWindow().show().catch(console.error);
    });

    // Notify backend that frontend is ready
    invoke("frontend_ready").catch(console.error);

    return () => {
      disposed = true;
      for (const un of unsubs) {
        try {
          un();
        } catch (e) {
          console.error("Unlisten failed", e);
        }
      }
    };
  });

  async function checkSetupStatus() {
    try {
      const status = await invoke<SetupStatus>("get_setup_status");
      setupStore.setStatus(status);

      // Show setup dialog on first launch if not completed (deferred until after onboarding)
      if (!status.setup_completed && status.models_installed.length === 0) {
        setTimeout(() => {
          if (!showOnboarding) showSetupDialog = true;
        }, 1500);
      }
    } catch (err) {
      console.error("Failed to check setup status:", err);
    }
  }

  async function runSetup(modelSize?: string) {
    if (!setupStatus) return;

    const targetModel = modelSize || selectedModelForSetup;
    const isModelInstalled = setupStatus.models_installed.includes(targetModel);

    if (isModelInstalled) {
      try {
        await invoke("mark_setup_completed");
        await checkSetupStatus();
        showSetupDialog = false;
      } catch (err) {
        console.error("Failed to mark setup complete:", err);
      }
      return;
    }

    isDownloading = true;
    downloadProgress = 0;
    downloadMessage = "Starting download...";

    try {
      if (modelSize) {
        selectedModelForSetup = modelSize;
      }

      await invoke("download_whisper_model", {
        modelSize: targetModel,
      });

      await invoke("mark_setup_completed");
      await checkSetupStatus();
      // The last hardware check had no speech model to test; now it can.
      if (hardwareCheck && hardwareCheck.report.live_model === null) runHardwareCheck(["live", "translation"]);

      isDownloading = false;
      downloadProgress = 100;
      downloadMessage = "Download complete!";

      setTimeout(() => {
        showSetupDialog = false;
        downloadProgress = 0;
        downloadMessage = "";
      }, 2000);
    } catch (err) {
      console.error("Setup failed:", err);
      alert(`Setup failed: ${err}`);
      isDownloading = false;
      downloadProgress = 0;
      downloadMessage = "";
    }
  }

  function skipSetup() {
    showSetupDialog = false;
    invoke("mark_setup_completed").catch(console.error);
  }

  function handleAutoCheckStart() {
    lastAutoCheckTime = Date.now();
  }

  function handleAutoCheckTimeUpdate(time: number) {
    lastAutoCheckTime = time;
    writeStorage("lastAutoCheckTime", time.toString());
  }

  function ffmpegLocationLabel(status: SetupStatus) {
    if (!status.ffmpeg_path) return "Not found";
    return status.ffmpeg_is_custom ? "Custom path" : "Detected at";
  }
</script>

<!-- Update System -->
<UpdateManager
  bind:this={updateManager}
  disableAutoCheck={!isOnGallery}
  onAutoCheckStart={handleAutoCheckStart}
  onAutoCheckTimeUpdate={handleAutoCheckTimeUpdate}
  {lastAutoCheckTime}
/>
<UpdateNotification />

{#if !appReady}
  <div class="splash-screen" out:fade={{ duration: 250 }}>
    <img src="/logo-dark.svg" alt="glucose" class="splash-logo" />
  </div>
{/if}

<div style="display: contents" inert={showOnboarding}>
  <svelte:boundary
    onerror={(error, reset) => {
      console.error("[glucose] Screen crashed:", error);
      resetCrashedScreen = reset;
      crashedPath = $page.url.pathname;
    }}
  >
    {@render children()}

    {#snippet failed(error, reset)}
      <ErrorScreen
        status={500}
        message={screenErrorMessage(error)}
        screen={decodeURIComponentSafe($page.url.pathname)}
        onHome={() => {
          // Reset here too: on the library itself, going to "/" may not count as a
          // navigation, and the error screen would stay.
          resetCrashedScreen = null;
          crashedPath = null;
          reset();
          goto("/", { replaceState: true });
        }}
        onRetry={() => {
          resetCrashedScreen = null;
          crashedPath = null;
          reset();
        }}
      />
    {/snippet}
  </svelte:boundary>
</div>

<svelte:window onkeydown={(e) => {
  if (e.key === 'Escape') {
    if (showOnboarding) { e.stopPropagation(); void completeOnboarding(); }
    else if (showSettings) { e.stopPropagation(); showSettings = false; }
  }
}} />

<!-- Settings Overlay -->
{#if showSettings}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="settings-overlay"
    onclick={(e) => {
      if (e.target === e.currentTarget) showSettings = false;
    }}
  >
    <div class="settings-modal">
      <div class="settings-header">
        <div class="settings-header-content">
          <h2>Settings</h2>
        </div>
        <Button
          variant="secondary"
          size="sm"
          class="settings-close"
          onclick={() => (showSettings = false)}
          title="Close"
        >
          <X size={20} />
        </Button>
      </div>

      <div class="settings-layout">
        <div class="settings-sidebar">
          <button
            class="sidebar-tab"
            class:active={selectedTab === "ai"}
            onclick={() => (selectedTab = "ai")}
          >
            <Cpu size={18} />
            <span>AI Settings</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "library"}
            onclick={() => (selectedTab = "library")}
          >
            <FolderOpen size={18} />
            <span>Library</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "player"}
            onclick={() => (selectedTab = "player")}
          >
            <Play size={18} />
            <span>Player</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "features"}
            onclick={() => (selectedTab = "features")}
          >
            <Activity size={18} />
            <span>Features</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "shortcuts"}
            onclick={() => (selectedTab = "shortcuts")}
          >
            <Keyboard size={18} />
            <span>Shortcuts</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "updates"}
            onclick={() => (selectedTab = "updates")}
          >
            <Download size={18} />
            <span>Updates</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "community"}
            onclick={() => (selectedTab = "community")}
          >
            <Heart size={18} />
            <span>Community</span>
          </button>
          <button
            class="sidebar-tab"
            class:active={selectedTab === "about"}
            onclick={() => (selectedTab = "about")}
          >
            <Info size={18} />
            <span>About</span>
          </button>
        </div>

        <div class="settings-content" class:about-tab={selectedTab === "about"}>
          {#if selectedTab === "ai"}
            <div class="settings-section">
              <h3>AI Capability</h3>
              {#if setupStatus}
                <div class="requirements-grid">
                  <div
                    class="requirement-card"
                    class:ready={setupStatus.ffmpeg_installed}
                    title={setupStatus.ffmpeg_path ?? undefined}
                  >
                    <div class="requirement-info">
                      <span class="requirement-label">FFmpeg</span>
                      <span class="requirement-status">
                        {#if setupStatus.ffmpeg_installed}✓ Installed{:else}✗
                          Required{/if}
                      </span>
                    </div>
                  </div>
                  <div
                    class="requirement-card"
                    class:ready={setupStatus.models_installed.length > 0}
                  >
                    <div class="requirement-info">
                      <span class="requirement-label">AI Engine</span>
                      <span class="requirement-status">
                        {#if setupStatus.models_installed.length > 0}✓ Ready{:else}✗
                          Models Missing{/if}
                      </span>
                    </div>
                  </div>
                </div>
              {/if}
            </div>

            <div class="settings-section">
              {#if setupStatus}
                {@const models = [
                  {
                    id: "tiny",
                    name: "Lite Model",
                    desc: "75 MB • Fastest • Good accuracy",
                  },
                  {
                    id: "small",
                    name: "Optimal Model",
                    desc: "466 MB • Balanced • Very good accuracy",
                  },
                  {
                    id: "large-v3-turbo",
                    name: "Most Optimal Model",
                    desc: "574 MB • Multilingual • Best accuracy",
                  },
                ]}
                {@const activeModel = models.find(
                  (m) => m.id === selectedModelForSetup,
                )}

                <div
                  class="models-collapsible-card"
                  class:expanded={modelsExpanded}
                  onclick={() => (modelsExpanded = !modelsExpanded)}
                  onkeydown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                      e.preventDefault();
                      modelsExpanded = !modelsExpanded;
                    }
                  }}
                  role="button"
                  tabindex="0"
                >
                  <div class="collapsible-header">
                    <div class="collapsible-title-area">
                      <div class="collapsible-title-row">
                        <h3>AI Models</h3>
                        {#if activeModel}
                          <span class="active-model-pill">
                            {activeModel.name.split(" ")[0]}
                          </span>
                        {/if}
                      </div>
                      <p class="collapsible-desc">
                        Select the AI engine size used for subtitle generation.
                      </p>
                    </div>

                    <div class="collapsible-action-area">
                      {#if isDownloading}
                        <span class="downloading-badge-mini">
                          <Loader2 size={12} class="spinner" />
                          {Math.round(downloadProgress)}%
                        </span>
                      {/if}
                      <ChevronDown size={18} class="chevron-icon" />
                    </div>
                  </div>

                  {#if modelsExpanded}
                    <div
                      class="models-expanded-content"
                      onclick={(e) => e.stopPropagation()}
                      onkeydown={(e) => e.stopPropagation()}
                    >
                      <div class="models-mgmt-list">
                        {#each models as model}
                          {@const isInstalled =
                            setupStatus.models_installed.includes(model.id)}
                          {@const isActive = selectedModelForSetup === model.id}
                          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
                          <div
                            class="model-mgmt-card"
                            class:active={isActive}
                            class:installed={isInstalled}
                            class:selectable={isInstalled && !isActive}
                            role={isInstalled && !isActive ? "button" : undefined}
                            tabindex={isInstalled && !isActive ? 0 : undefined}
                            onclick={() => {
                              if (isInstalled && !isActive)
                                selectedModelForSetup = model.id;
                            }}
                            onkeydown={(e) => {
                              if (isInstalled && !isActive && (e.key === "Enter" || e.key === " ")) {
                                e.preventDefault();
                                selectedModelForSetup = model.id;
                              }
                            }}
                          >
                            <div class="model-mgmt-info">
                              <div
                                class="model-mgmt-title"
                                class:active={isActive}
                              >
                                {model.name}
                                {#if isInstalled}
                                  <span class="installed-tag">Installed</span>
                                {/if}
                              </div>
                              <div class="model-mgmt-desc">{model.desc}</div>
                            </div>

                            <div class="model-mgmt-actions">
                              {#if isActive}
                                <div class="selection-check">
                                  <Check size={20} strokeWidth={2.5} />
                                </div>
                              {/if}
                              {#if !isInstalled}
                                <Button
                                  variant="primary"
                                  size="sm"
                                  loading={isDownloading &&
                                    selectedModelForSetup === model.id}
                                  disabled={isDownloading}
                                  onclick={(e) => {
                                    e.stopPropagation();
                                    runSetup(model.id);
                                  }}
                                >
                                  Download
                                </Button>
                              {/if}
                            </div>
                          </div>
                        {/each}
                      </div>

                      {#if isDownloading}
                        <div class="inline-progress-container">
                          <div class="inline-progress-message">
                            {downloadMessage}
                          </div>
                          <div class="inline-progress-track">
                            <div
                              class="inline-progress-fill"
                              style="width: {downloadProgress}%"
                            ></div>
                          </div>
                        </div>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>

            <FFmpegSettings onPathChange={checkSetupStatus} />

            <div class="settings-section">
              <h3>Language Preferences</h3>
              <div class="settings-group">
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Subtitle Language</div>
                    <div class="settings-item-desc">
                      Select the language for AI-generated subtitles
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <select
                      class="language-select"
                      aria-label="Subtitle language"
                      bind:value={settings.subtitleLanguage}
                      onchange={(e) =>
                        appSettings.updateSubtitleLanguage(
                          (e.target as HTMLSelectElement).value,
                        )}
                    >
                      <option value="auto">Auto Detect</option>
                      <option value="en">English</option>
                      <option value="es">Spanish</option>
                      <option value="fr">French</option>
                      <option value="de">German</option>
                      <option value="it">Italian</option>
                      <option value="pt">Portuguese</option>
                      <option value="ru">Russian</option>
                      <option value="ja">Japanese</option>
                      <option value="ko">Korean</option>
                      <option value="zh">Chinese</option>
                      <option value="ar">Arabic</option>
                      <option value="hi">Hindi</option>
                      <option value="nl">Dutch</option>
                      <option value="pl">Polish</option>
                      <option value="tr">Turkish</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            <div class="settings-section">
              <h3>Live Subtitles</h3>
              <div class="settings-group">
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Auto-start when no subtitles are found</div>
                    <div class="settings-item-desc">
                      If a video has no subtitle file or embedded track, generate subtitles live as it plays.
                    </div>
                    {#if featureWarnings.live}
                      <div class="hw-warning">{featureWarnings.live}</div>
                    {/if}
                  </div>
                  <div class="settings-item-action">
                    <button
                      class="toggle-switch"
                      class:on={autoLiveSubtitles}
                      role="switch"
                      aria-checked={autoLiveSubtitles}
                      aria-label="Auto-start live subtitles when no subtitles are found"
                      onclick={toggleAutoLiveSubtitles}
                    >
                      <span class="toggle-knob"></span>
                    </button>
                  </div>
                </div>
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">When subtitles aren't ready yet</div>
                    <div class="settings-item-desc">
                      Keep the video playing, or pause it until subtitles for that moment are generated.
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <select
                      class="language-select"
                      aria-label="When subtitles aren't ready yet"
                      value={liveSubtitleWait}
                      onchange={(e) => setLiveSubtitleWait((e.target as HTMLSelectElement).value)}
                    >
                      <option value="play">Keep playing</option>
                      <option value="pause">Pause until ready</option>
                    </select>
                  </div>
                </div>
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Translate live subtitles</div>
                    <div class="settings-item-desc">
                      English speech into the language you pick, or German, French, Spanish, Italian, Dutch, Russian and Turkish speech into English. Runs on your device and applies the next time live subtitles start.
                    </div>
                    {#if featureWarnings.translation}
                      <div class="hw-warning">{featureWarnings.translation}</div>
                    {/if}
                    {#if missingTranslationModels.length > 0}
                      <div class="hw-warning">
                        {missingTranslationModels.length === 1
                          ? `Needs the ${pairLabel(missingTranslationModels[0])} model. Download it under Translation models below.`
                          : "Needs at least one model translating into English. Download one under Translation models below."}
                      </div>
                    {/if}
                  </div>
                  <div class="settings-item-action">
                    <select
                      class="language-select"
                      aria-label="Translate live subtitles"
                      value={liveTranslate}
                      onchange={(e) => setLiveTranslate((e.target as HTMLSelectElement).value)}
                    >
                      <option value="off">Off</option>
                      <option value="de">German</option>
                      <option value="fr">French</option>
                      <option value="es">Spanish</option>
                      <option value="ru">Russian</option>
                      <option value="tr">Turkish</option>
                      <option value="it">Italian</option>
                      <option value="nl">Dutch</option>
                      <option value="en">English</option>
                    </select>
                  </div>
                </div>
                {#if liveTranslate !== "off"}
                  <div class="settings-item">
                    <div class="settings-item-label">
                      <div class="settings-item-title">Show original subtitles too</div>
                      <div class="settings-item-desc">
                        When live translation starts, show the original as the small line under
                        it. You can change either line from the subtitles menu.
                      </div>
                    </div>
                    <div class="settings-item-action">
                      <button
                        class="toggle-switch"
                        class:on={liveDualSubtitles}
                        role="switch"
                        aria-checked={liveDualSubtitles}
                        aria-label="Show original subtitles under the translation"
                        onclick={toggleLiveDualSubtitles}
                      >
                        <span class="toggle-knob"></span>
                      </button>
                    </div>
                  </div>
                {/if}
                <div class="settings-item translation-models">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Translation models</div>
                    <div class="settings-item-desc">
                      One model per language pair, about 20 MB each, stored on this PC. Download the
                      ones you want to translate with.
                    </div>
                    {#if translationModelError}
                      <div class="hw-error">{translationModelError}</div>
                    {/if}
                    <div class="tm-list">
                      {#each translationModels as model (pairKey(model))}
                        {@const busy = translationDownload?.pair === pairKey(model)}
                        <div class="tm-row" class:tm-needed={missingTranslationModels.some((m) => pairKey(m) === pairKey(model))}>
                          <span class="tm-name">{pairLabel(model)}</span>
                          {#if busy}
                            <span class="tm-progress">
                              <span
                                class="tm-bar"
                                role="progressbar"
                                aria-label="Downloading the {pairLabel(model)} model"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={Math.round(translationDownload?.percent ?? 0)}
                              ><span style="width: {translationDownload?.percent ?? 0}%"></span></span>
                              {Math.round(translationDownload?.percent ?? 0)}%
                            </span>
                          {:else if model.installed}
                            <span class="tm-installed">Installed</span>
                            <button class="tm-btn tm-remove" onclick={() => deleteTranslationModel(model)}>Remove</button>
                          {:else}
                            <button
                              class="tm-btn"
                              disabled={translationDownload !== null}
                              title={translationDownload !== null ? "One model downloads at a time" : undefined}
                              onclick={() => downloadTranslationModel(model)}
                            >Download · {model.size_mb} MB</button>
                          {/if}
                        </div>
                      {/each}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          {:else if selectedTab === "updates"}
            <!-- App Updates Section -->
            <div class="settings-section">
              <h3>App Updates</h3>

              <div class="settings-group">
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Current Version</div>
                    <div class="settings-item-desc">
                      Check if you are running the latest version
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <span class="about-version-pill"
                      >{getFormattedVersion()}</span
                    >
                  </div>
                </div>

                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Check for Updates</div>
                    <div class="settings-item-desc">
                      Keep Glucose up to date with the latest features and
                      improvements
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <Button
                      variant="primary"
                      loading={isCheckingForUpdates}
                      onclick={async () => {
                        if (updateManager && !isCheckingForUpdates) {
                          try {
                            isCheckingForUpdates = true;
                            const checkPromise =
                              updateManager.manualCheckForUpdates();
                            if (checkPromise) {
                              await checkPromise;
                            } else {
                              console.log("Update check already in progress");
                            }
                          } finally {
                            isCheckingForUpdates = false;
                          }
                        }
                      }}
                    >
                      Check Now
                    </Button>
                  </div>
                </div>

                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">What's new?</div>
                    <div class="settings-item-desc">
                      See the latest changes and improvements
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <Button
                      variant="secondary"
                      size="sm"
                      onclick={() => openUrl("https://glucose.media/changelog")}
                    >
                      View Changelog <ExternalLink size={14} />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          {:else if selectedTab === "community"}
            <!-- Community Section -->
            <div class="settings-section community-section">
              <h3>Community</h3>

              <div class="settings-group">
                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Share Feedback</div>
                    <div class="settings-item-desc">
                      Tell us what you think or report issues you've encountered
                    </div>
                  </div>
                  <div
                    class="settings-item-action"
                    style="gap: 0.5rem; display: flex; flex-wrap: wrap; justify-content: flex-end;"
                  >
                    <Button
                      variant="secondary"
                      size="sm"
                      onclick={() => openUrl("mailto:support@glucose.media")}
                    >
                      <Mail size={14} /> Feedback
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onclick={() =>
                        openUrl(
                          "https://github.com/rudi-q/glucose_media_player/issues",
                        )}
                    >
                      <Bug size={14} /> Report Bug
                    </Button>
                  </div>
                </div>

                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Report Subtitles</div>
                    <div class="settings-item-desc">
                      Report inappropriate AI-generated subtitles
                    </div>
                  </div>
                  <div class="settings-item-action">
                    <Button
                      variant="secondary"
                      size="sm"
                      onclick={() => openUrl("mailto:support@glucose.media?subject=Report%20Inappropriate%20AI%20Subtitles")}
                    >
                      <ShieldAlert size={14} /> Report
                    </Button>
                  </div>
                </div>

                <div class="settings-item">
                  <div class="settings-item-label">
                    <div class="settings-item-title">Support Glucose</div>
                    <div class="settings-item-desc">
                      Help keep the project free and open-source
                    </div>
                  </div>
                  <div
                    class="settings-item-action"
                    style="gap: 0.5rem; display: flex; flex-wrap: wrap; justify-content: flex-end;"
                  >
                    <Button
                      variant="primary"
                      size="sm"
                      onclick={() =>
                        openUrl("https://github.com/sponsors/rudi-q")}
                    >
                      <Heart size={14} fill="white" /> Sponsor
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onclick={() =>
                        openUrl(
                          "https://github.com/rudi-q/glucose_media_player",
                        )}
                    >
                      <Star size={14} /> Star
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          {:else if selectedTab === "library"}
            <LibrarySettings />
          {:else if selectedTab === "player"}
            <PlayerPreferencesPicker
              id="default-view-mode"
              label="Default View Mode"
              description="Choose how videos open when you play them from the gallery."
              bind:value={defaultPlayMode}
              options={defaultPlayModeOptions}
            />
            <PlayerPreferencesPicker
              id="when-video-ends"
              label="When Video Ends"
              description="Choose what happens after a video finishes playing."
              bind:value={endBehavior}
              options={endBehaviorOptions}
            />
            <PlayerPreferencesPicker
              id="playback-fade"
              label="Play/Pause Fade"
              description="Controls how smoothly volume transitions when you play or pause."
              bind:value={fadeMode}
              options={fadeModeOptions}
            />
            <PlayerPreferencesPicker
              id="subtitle-position"
              label="Subtitle Position"
              description="Choose where subtitles appear. Smart keeps them off on-screen text, faces and bright parts of the picture."
              bind:value={subtitlePosition}
              options={subtitlePositionOptions}
            />
            {#if featureWarnings.smart}
              <p class="hw-warning subtitle-position-warning">Smart: {featureWarnings.smart}</p>
            {/if}
            <div class="reset-prefs-row">
              <button class="reset-prefs-btn" onclick={resetPlayerPreferences}>
                <RotateCcw size={13} />
                Reset to defaults
              </button>
              <button class="reset-prefs-btn reset-prefs-btn--clear" onclick={clearPlayerPreferences}>
                Clear preferences
              </button>
            </div>
          {:else if selectedTab === "features"}
            <div class="settings-section">
              <h3>Features on this PC</h3>
              <p class="settings-description">
                Glucose tested how well the heavier features run on this computer.
                {#if hardwareCheck?.turnedOff.length}
                  Features it found "Not recommended" were turned off; you can still turn them on
                  in their settings.
                {/if}
              </p>

              {#if hardwareCheck}
                {@const r = hardwareCheck.report}
                <div class="hw-tiles">
                  <div class="hw-tile">
                    <Cpu size={18} />
                    <div>
                      <div class="hw-tile-label">Processor</div>
                      <div class="hw-tile-value">{r.cpu_name ? displayHardwareName(r.cpu_name) : "Unknown"}</div>
                    </div>
                  </div>
                  <div class="hw-tile">
                    <Layers size={18} />
                    <div>
                      <div class="hw-tile-label">Threads</div>
                      <div class="hw-tile-value">{r.threads}</div>
                    </div>
                  </div>
                  <div class="hw-tile">
                    <MemoryStick size={18} />
                    <div>
                      <div class="hw-tile-label">Memory</div>
                      <div class="hw-tile-value">{r.ram_gb !== null ? `${Math.round(r.ram_gb)} GB` : "Unknown"}</div>
                    </div>
                  </div>
                  <div class="hw-tile">
                    <Gpu size={18} />
                    <div>
                      <div class="hw-tile-label">Graphics</div>
                      <div class="hw-tile-value">{r.gpu_name ? displayHardwareName(r.gpu_name) : "Unknown"}</div>
                    </div>
                  </div>
                </div>

                <div class="settings-group">
                  {#each featureAdvice as advice (advice.id)}
                    <div class="settings-item">
                      <div class="settings-item-label">
                        <div class="settings-item-title">{advice.name}</div>
                        <div class="settings-item-desc">{advice.reason}</div>
                      </div>
                      <div class="settings-item-action">
                        <span class="verdict-chip verdict-{advice.verdict}">{VERDICT_LABELS[advice.verdict]}</span>
                      </div>
                    </div>
                  {/each}
                </div>

                {#if hardwareCheck.turnedOff.length > 0}
                  <p class="hw-note">
                    Turned off after checking: {hardwareCheck.turnedOff
                      .map((id) => FEATURE_TURNED_OFF_NAMES[id])
                      .join(", ")}.
                  </p>
                {/if}
                <p class="hw-note">
                  Results are lower while other programs keep the PC busy. Close heavy apps and
                  check again for the best result.
                </p>
              {:else if !hardwareChecking}
                <p class="hw-note">This PC has not been checked yet.</p>
              {/if}

              {#if hardwareCheckError}
                <p class="hw-error">The check failed: {hardwareCheckError}</p>
              {/if}

              <div class="hw-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={hardwareChecking}
                  disabled={hardwareChecking}
                  onclick={() => runHardwareCheck()}
                >
                  {hardwareChecking ? "Checking..." : hardwareCheck ? "Check again" : "Check now"}
                </Button>
                {#if hardwareChecking}
                  <span class="hw-note">This takes a few seconds, up to a minute on slower PCs.</span>
                {:else if hardwareCheck}
                  <span class="hw-note">Last checked {new Date(hardwareCheck.checkedAt).toLocaleString()}</span>
                {/if}
              </div>
            </div>
          {:else if selectedTab === "shortcuts"}
            <div class="settings-section">
              <div class="shortcuts-layout">
                <div class="shortcut-group">
                  <div class="shortcut-category-title">Playback</div>
                  <div class="shortcut-list">
                    <div class="shortcut-item">
                      <span class="shortcut-label">Play / Pause</span>
                      <div class="shortcut-keys">
                        <kbd class="key">Space</kbd>
                        <span class="key-sep">or</span>
                        <kbd class="key">K</kbd>
                      </div>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label"
                        >Toggle View Mode (cinematic/fullscreen/pip)</span
                      >
                      <kbd class="key">F</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Enter/Exit PiP</span>
                      <kbd class="key">P</kbd>
                    </div>
                  </div>
                </div>

                <div class="shortcut-group">
                  <div class="shortcut-category-title">Seeking</div>
                  <div class="shortcut-list">
                    <div class="shortcut-item">
                      <span class="shortcut-label">Skip Backward 5s</span>
                      <kbd class="key">←</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Skip Forward 5s</span>
                      <kbd class="key">→</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Jump to percentage</span>
                      <kbd class="key">0-9</kbd>
                    </div>
                  </div>
                </div>

                <div class="shortcut-group">
                  <div class="shortcut-category-title">Audio & Subtitles</div>
                  <div class="shortcut-list">
                    <div class="shortcut-item">
                      <span class="shortcut-label">Increase Volume</span>
                      <kbd class="key">↑</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Decrease Volume</span>
                      <kbd class="key">↓</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Toggle Mute</span>
                      <kbd class="key">M</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Toggle Subtitles</span>
                      <div class="shortcut-keys">
                        <kbd class="key">C</kbd>
                        <span class="key-sep">or</span>
                        <kbd class="key">S</kbd>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="shortcut-group">
                  <div class="shortcut-category-title">General</div>
                  <div class="shortcut-list">
                    <div class="shortcut-item">
                      <span class="shortcut-label">Go Back to Home</span>
                      <kbd class="key">Backspace</kbd>
                    </div>
                    <div class="shortcut-item">
                      <span class="shortcut-label">Exit Current Mode / Back to Gallery</span>
                      <kbd class="key">Esc</kbd>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          {:else if selectedTab === "about"}
            <!-- About Section -->
            <div class="settings-section about-section">
              <div class="about-hero">
                <div class="about-brand">
                  <img
                    src="/logo-dark.svg"
                    alt="Glucose Logo"
                    class="about-logo"
                  />
                  <p class="about-description">
                    A lightweight, AI-powered minimalist video player designed
                    for seamless playback and accessibility.
                  </p>
                </div>
                <span class="about-version-pill">{getFormattedVersion()}</span>
              </div>

              <div class="about-credits-area">
                <button
                  type="button"
                  class="credit-card"
                  onclick={() => openUrl("https://doubl.one")}
                >
                  <span class="credit-label">Brought to you by</span>
                  <span class="credit-value">
                    <img
                      src="/doublone-studios-logo.png"
                      alt="DoublOne Studios"
                      class="credit-logo"
                    />
                  </span>
                  <span class="credit-sub">Created by <span class="serif-name">Rudi K</span></span>
                  <span class="credit-location">Maintained in Finland 🤍</span>
                </button>
              </div>

              <div class="about-links-grid">
                <button
                  class="about-link-item"
                  onclick={() => openUrl("https://glucose.media")}
                >
                  <Globe size={14} /> Website
                </button>
                <button
                  class="about-link-item"
                  onclick={() => openUrl("https://glucose.media/privacy")}
                >
                  <Shield size={14} /> Privacy Policy
                </button>
                <button
                  class="about-link-item"
                  onclick={() =>
                    openUrl(
                      "https://github.com/rudi-q/glucose_media_player/blob/main/LICENSE",
                    )}
                >
                  <Info size={14} /> License
                </button>
                <button
                  class="about-link-item"
                  onclick={() => openUrl("https://glucose.media/terms")}
                >
                  <ScrollText size={14} /> Terms of Use
                </button>
              </div>
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<!-- First-Run Setup Dialog -->
{#if showSetupDialog}
  <div class="setup-overlay">
    <div class="setup-modal" role="dialog" aria-modal="true" aria-labelledby="setup-dialog-title" tabindex="-1" use:trapFocus>
      <h2 id="setup-dialog-title">Enable AI Subtitle Generation?</h2>
      <p class="setup-description">
        Automatically generate subtitles from video audio using AI. This feature
        requires downloading additional components.
      </p>

      {#if setupStatus}
        <div class="setup-checklist">
          <h3>Requirements</h3>

          <!-- FFmpeg -->
          <div class="setup-item">
            <div class="setup-item-header">
              <div
                class="checkbox"
                class:checked={setupStatus.ffmpeg_installed}
              >
                {#if setupStatus.ffmpeg_installed}
                  <Check size={16} strokeWidth={3} />
                {/if}
              </div>
              <div class="setup-item-info">
                <div class="setup-item-title">FFmpeg (Required)</div>
                <div class="setup-item-desc">
                  {#if setupStatus.ffmpeg_installed}
                    ✓ {ffmpegLocationLabel(setupStatus)}:
                    <span title={setupStatus.ffmpeg_path ?? undefined}
                      >{setupStatus.ffmpeg_path}</span
                    >
                  {:else}
                    ❌ Not installed - Please install FFmpeg manually
                  {/if}
                </div>
              </div>
            </div>
          </div>

          <!-- AI Model Selection -->
          <div class="setup-item">
            <div class="setup-item-header">
              <div class="setup-item-info full-width">
                <div class="setup-item-title">AI Model (Choose one)</div>
                <div class="model-choices">
                  <label
                    class="model-radio"
                    class:installed={setupStatus.models_installed.includes(
                      "tiny",
                    )}
                  >
                    <input
                      type="radio"
                      name="model"
                      value="tiny"
                      bind:group={selectedModelForSetup}
                      disabled={isDownloading}
                    />
                    <div class="radio-content">
                      <div class="radio-header">
                        <span class="radio-title">Lite Model</span>
                        {#if setupStatus.models_installed.includes("tiny")}
                          <span class="installed-badge">✓ Installed</span>
                        {/if}
                      </div>
                      <span class="radio-desc"
                        >75 MB • Fastest • Good accuracy</span
                      >
                    </div>
                  </label>

                  <label
                    class="model-radio"
                    class:installed={setupStatus.models_installed.includes(
                      "small",
                    )}
                  >
                    <input
                      type="radio"
                      name="model"
                      value="small"
                      bind:group={selectedModelForSetup}
                      disabled={isDownloading}
                    />
                    <div class="radio-content">
                      <div class="radio-header">
                        <span class="radio-title">Optimal Model</span>
                        {#if setupStatus.models_installed.includes("small")}
                          <span class="installed-badge">✓ Installed</span>
                        {/if}
                      </div>
                      <span class="radio-desc"
                        >466 MB • Balanced • Very good accuracy</span
                      >
                    </div>
                  </label>

                  <label
                    class="model-radio"
                    class:installed={setupStatus.models_installed.includes(
                      "large-v3-turbo",
                    )}
                  >
                    <input
                      type="radio"
                      name="model"
                      value="large-v3-turbo"
                      bind:group={selectedModelForSetup}
                      disabled={isDownloading}
                    />
                    <div class="radio-content">
                      <div class="radio-header">
                        <span class="radio-title">Most Optimal Model</span>
                        {#if setupStatus.models_installed.includes("large-v3-turbo")}
                          <span class="installed-badge">✓ Installed</span>
                        {/if}
                      </div>
                      <span class="radio-desc"
                        >574 MB • Multilingual • Best accuracy</span
                      >
                    </div>
                  </label>
                </div>
              </div>
            </div>
          </div>
        </div>

        {#if isDownloading}
          <div class="download-progress">
            <div class="progress-track">
              <div
                class="progress-fill"
                style="width: {downloadProgress}%"
              ></div>
            </div>
            <div class="download-status">
              <span>{downloadMessage}</span>
              <span>{Math.round(downloadProgress)}%</span>
            </div>
          </div>
        {/if}

        <div class="setup-actions">
          <Button
            variant="secondary"
            onclick={skipSetup}
            disabled={isDownloading}
          >
            Maybe Later
          </Button>
          <Button
            variant="primary"
            loading={isDownloading}
            disabled={isDownloading || !setupStatus.ffmpeg_installed}
            onclick={() => runSetup()}
          >
            {#if isDownloading}
              Downloading...
            {:else if setupStatus.models_installed.includes(selectedModelForSetup)}
              Enable
            {:else}
              Download & Enable
            {/if}
          </Button>
        </div>

        {#if !setupStatus.ffmpeg_installed}
          <div class="setup-warning">
            ⚠️ FFmpeg must be installed first.
            <a
              href="https://ffmpeg.org/download.html"
              target="_blank"
              rel="noopener">Download FFmpeg</a
            >
          </div>
        {/if}
      {/if}
    </div>
  </div>
{/if}

{#if appReady && showWhatsNew}
  <WhatsNew version={appVersion} releases={whatsNewItems} onAction={whatsNewAction} onClose={closeWhatsNew} />
{/if}

<!-- First-Run Onboarding -->
{#if appReady && showOnboarding}
  <div class="onboarding-overlay" transition:fade={{ duration: 300 }}>
    <div
      class="onboarding-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ob-dialog-title"
      aria-describedby="ob-dialog-desc"
      tabindex="-1"
      bind:this={onboardingModalEl}
      use:trapFocus
    >
      <div class="onboarding-header">
        <h2 id="ob-dialog-title">How do you like to watch?</h2>
        <p id="ob-dialog-desc" class="onboarding-subtitle">Set up your preferences to get started.</p>
      </div>

      <div class="onboarding-body">
        <PlayerPreferencesPicker
          id="ob-view-mode"
          label="Default View Mode"
          description="Choose how videos open when you play them from the gallery."
          bind:value={defaultPlayMode}
          options={defaultPlayModeOptions}
        />

        <PlayerPreferencesPicker
          id="ob-end-behavior"
          label="When Video Ends"
          description="Choose what happens after a video finishes playing."
          bind:value={endBehavior}
          options={endBehaviorOptions}
        />

        <PlayerPreferencesPicker
          id="ob-fade"
          label="Play/Pause Fade"
          description="Controls how smoothly volume transitions when you play or pause."
          bind:value={fadeMode}
          options={fadeModeOptions}
        />

        <div class="settings-section">
          <h3 id="ob-library-label">Media Library</h3>
          <p class="settings-description">These folders are scanned for your videos and audio files, including subfolders.</p>
          <div class="ob-path-list" role="list" aria-labelledby="ob-library-label">
            {#each onboardingPaths as path (path)}
              <div class="ob-path-row" role="listitem">
                <FolderOpen size={15} />
                <span class="ob-path-text" title={path}>{path}</span>
                <button
                  class="ob-path-remove"
                  onclick={() => obRemoveFolder(path)}
                  disabled={onboardingPaths.length <= 1}
                  title={onboardingPaths.length <= 1 ? "At least one folder is required" : "Remove folder"}
                  aria-label={`Remove ${path}`}
                >✕</button>
              </div>
            {/each}
          </div>
          <button class="ob-add-folder" onclick={obAddFolder}>
            <Plus size={14} /> Add Folder
          </button>
          {#if onboardingError}
            <p class="onboarding-error" role="alert">{onboardingError}</p>
          {/if}
        </div>
      </div>

      <div class="onboarding-actions">
        <button
          class="onboarding-cta"
          onclick={() => void completeOnboarding()}
          disabled={onboardingPaths.length === 0}
          aria-disabled={onboardingPaths.length === 0}
          title={onboardingPaths.length === 0 ? "Add at least one folder to continue" : "Finish setup"}
        >
          Get Started
        </button>
        <button class="onboarding-skip" onclick={skipOnboarding}>
          Skip / Use Defaults
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .splash-screen {
    position: fixed;
    inset: 0;
    z-index: 9999;
    background: #080a10;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .splash-logo {
    width: 120px;
    height: auto;
    opacity: 0.9;
  }

  /* Settings and Setup dialog styles - imported from original */
  .settings-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.9);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1500;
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

  .settings-modal {
    background: rgba(20, 20, 20, 0.98);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 16px;
    width: 90%;
    max-width: 800px;
    height: 600px;
    max-height: 85vh;
    overflow: hidden;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.8);
    animation: slideUp 0.3s ease;
    display: flex;
    flex-direction: column;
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

  .settings-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1.5rem 2rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.02);
  }

  .settings-header-content {
    display: flex;
    align-items: baseline;
    gap: 1rem;
  }

  .settings-header h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin: 0;
    color: #fff;
    opacity: 0.9;
  }

  :global(.settings-close) {
    width: 32px !important;
    height: 32px !important;
    min-width: 32px !important;
    padding: 0 !important;
    background: transparent !important;
    border: 1px solid rgba(255, 255, 255, 0.1) !important;
    border-radius: 8px !important;
    color: rgba(255, 255, 255, 0.5) !important;
  }

  .settings-layout {
    display: flex;
    flex: 1;
    overflow: hidden;
  }

  .settings-sidebar {
    width: 220px;
    background: rgba(0, 0, 0, 0.2);
    border-right: 1px solid rgba(255, 255, 255, 0.05);
    padding: 1.5rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .sidebar-tab {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border: 1px solid transparent;
    border-radius: 10px;
    background: transparent;
    color: rgba(255, 255, 255, 0.6);
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
    text-align: left;
  }

  .sidebar-tab:hover {
    background: rgba(255, 255, 255, 0.05);
    color: #fff;
  }

  .sidebar-tab.active {
    background: var(--color-accent-subtle);
    color: var(--color-accent);
    border-color: var(--color-accent-border);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
  }

  .settings-content {
    flex: 1;
    overflow-y: auto;
    padding: 1.5rem 2.5rem 2.5rem;
    background: radial-gradient(
      circle at top right,
      var(--color-accent-subtle),
      transparent 40%
    );
  }

  .settings-content.about-tab {
    padding-bottom: 1rem;
    display: flex;
    flex-direction: column;
  }

  .settings-section {
    margin-bottom: 2rem;
    animation: fadeInContent 0.4s ease;
  }

  @keyframes fadeInContent {
    from {
      opacity: 0;
      transform: translateX(10px);
    }
    to {
      opacity: 1;
      transform: translateX(0);
    }
  }

  .settings-section:last-child {
    margin-bottom: 0;
  }

  .settings-section h3 {
    font-size: 1.125rem;
    font-weight: 600;
    color: #fff;
    margin: 0 0 1.5rem 0;
    padding-bottom: 0.75rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
    letter-spacing: -0.01em;
  }

  .settings-group {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .settings-item {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    padding: 1.25rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    gap: 1rem;
    transition: all 0.2s ease;
  }

  .settings-item:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.1);
  }

  .settings-item-label {
    flex: 1;
  }

  .settings-item-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #fff;
    margin-bottom: 0.25rem;
  }

  .settings-item-desc {
    font-size: 0.8125rem;
    color: rgba(255, 255, 255, 0.5);
    line-height: 1.5;
  }

  .settings-item-action {
    display: flex;
    align-items: center;
  }

  .language-select {
    background: rgba(255, 255, 255, 0.05);
    color: #fff;
    border: 1px solid rgba(255, 255, 255, 0.1);
    padding: 0.625rem 2.5rem 0.625rem 1rem;
    font-size: 0.8125rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
    border-radius: 8px;
    outline: none;
    min-width: 180px;
    appearance: none;
    background-image: url('data:image/svg+xml;charset=UTF-8,%3Csvg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12"%3E%3Cpath fill="%23ffffff" d="M6 9L1 4h10z"/%3E%3C/svg%3E');
    background-repeat: no-repeat;
    background-position: right 1rem center;
    background-size: 10px;
  }

  .language-select:hover {
    background-color: rgba(255, 255, 255, 0.1);
    border-color: rgba(255, 255, 255, 0.3);
  }

  .toggle-switch {
    position: relative;
    width: 40px;
    height: 22px;
    flex-shrink: 0;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    background: rgba(255, 255, 255, 0.08);
    cursor: pointer;
    transition: background 0.2s ease, border-color 0.2s ease;
  }

  .toggle-switch:hover {
    border-color: rgba(255, 255, 255, 0.3);
  }

  .toggle-switch:focus-visible {
    outline: 2px solid rgba(255, 255, 255, 0.6);
    outline-offset: 2px;
  }

  .toggle-switch.on {
    background: #fff;
    border-color: #fff;
  }

  .toggle-knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.7);
    transition: transform 0.2s ease, background 0.2s ease;
  }

  .toggle-switch.on .toggle-knob {
    transform: translateX(18px);
    background: #000;
  }

  .language-select option {
    background: #1a1a1a;
    color: #fff;
    padding: 0.5rem;
  }

  /* About Section Styles */
  .about-section {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    padding-top: 0;
    flex: 1;
  }

  .about-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 1rem;
    margin-bottom: 2rem;
  }

  .about-brand {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
  }

  .about-logo {
    width: 112px;
    height: auto;
    filter: drop-shadow(0 0 20px var(--color-accent-border));
    margin-top: 1rem;
  }

  .about-version-pill {
    font-size: 0.75rem;
    font-weight: 700;
    color: var(--color-accent);
    background: var(--color-accent-subtle);
    border: 1px solid var(--color-accent-border);
    padding: 0.25rem 0.75rem;
    border-radius: 20px;
    letter-spacing: 0.02em;
  }

  .about-description {
    font-size: 0.9375rem;
    color: rgba(255, 255, 255, 0.6);
    line-height: 1.6;
    max-width: 440px;
    margin: 0;
  }

  .about-credits-area {
    display: flex;
    justify-content: center;
  }

  .credit-card {
    appearance: none;
    font: inherit;
    color: inherit;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    padding: 1.25rem 2rem;
    text-align: center;
    cursor: pointer;
    transition: all 0.2s ease;
    min-width: 280px;
  }

  .credit-card:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.15);
  }

  .credit-label {
    display: block;
    font-size: 0.6875rem;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.3);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 0.5rem;
  }

  .credit-value {
    margin: 0.5rem 0;
    display: flex;
    justify-content: center;
    align-items: center;
  }

  .credit-logo {
    height: 18px;
    width: auto;
    filter: brightness(0) invert(1);
    opacity: 0.9;
  }

  .credit-sub {
    display: block;
    font-size: 0.8125rem;
    color: var(--color-accent);
    font-weight: 500;
  }

  .credit-location {
    display: block;
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.35);
    font-weight: 400;
    margin-top: 0.5rem;
  }

  .serif-name {
    font-family: "Instrument Serif", serif;
    font-style: italic;
    font-size: 1rem;
    opacity: 0.95;
    letter-spacing: 0.01em;
  }

  .about-links-grid {
    display: flex;
    justify-content: center;
    gap: 2rem;
    border-top: 1px solid rgba(255, 255, 255, 0.05);
    padding-top: 1.5rem;
    flex-wrap: wrap;
    margin-top: auto;
  }

  .about-link-item {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.8125rem;
    color: rgba(255, 255, 255, 0.4);
    background: none;
    border: none;
    padding: 0.5rem 0;
    cursor: pointer;
    transition: color 0.2s ease;
    text-align: left;
  }

  .about-link-item:hover {
    color: var(--color-accent);
  }

  /* Inline AI Settings Styles */
  .requirements-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .requirement-card {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 12px;
    padding: 1rem;
    display: flex;
    align-items: center;
    min-width: 0;
    transition: all 0.2s ease;
  }

  .requirement-card.ready {
    border-color: var(--color-accent-border);
    background: var(--color-accent-subtle);
  }

  .requirement-info {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }

  .requirement-label {
    font-size: 0.75rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.4);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  /* Player Tab Styles */
  .settings-description {
    font-size: 0.8rem;
    color: var(--color-text-muted);
    margin-bottom: 1rem;
  }

  /* Shortcuts Tab Styles */
  .shortcuts-layout {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  .shortcut-group {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 12px;
    padding: 1.25rem;
  }

  .shortcut-category-title {
    font-size: 0.7rem;
    font-weight: 500;
    color: var(--color-accent);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 1rem;
    opacity: 0.9;
  }

  .shortcut-list {
    display: flex;
    flex-direction: column;
    gap: 0.875rem;
  }

  .shortcut-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .shortcut-label {
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.7);
  }

  .shortcut-keys {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .key {
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.15);
    padding: 0.25rem 0.5rem;
    border-radius: 6px;
    font-family: inherit;
    font-size: 0.75rem;
    font-weight: 400;
    color: #fff;
    min-width: 1.8rem;
    text-align: center;
    box-shadow: 0 2px 0 rgba(0, 0, 0, 0.25);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .key-sep {
    font-size: 0.7rem;
    color: rgba(255, 255, 255, 0.3);
  }

  .requirement-status {
    font-size: 0.9375rem;
    font-weight: 600;
    color: #fff;
  }

  .requirement-card.ready .requirement-status {
    color: var(--color-accent);
  }

  .models-collapsible-card {
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid rgba(255, 255, 255, 0.05);
    border-radius: 12px;
    overflow: hidden;
    transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    cursor: pointer;
  }

  .models-collapsible-card:hover {
    background: rgba(255, 255, 255, 0.04);
    border-color: rgba(255, 255, 255, 0.1);
  }

  .models-collapsible-card.expanded {
    background: rgba(255, 255, 255, 0.03);
    border-color: var(--color-accent-border);
  }

  .collapsible-header {
    padding: 1.25rem;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .collapsible-title-area {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.25rem;
  }

  .collapsible-title-row {
    display: flex;
    align-items: center;
    gap: 1rem;
  }

  .collapsible-title-row h3 {
    margin: 0;
    border: none;
    padding: 0;
    font-size: 1rem;
  }

  .collapsible-desc {
    font-size: 0.8125rem;
    color: rgba(255, 255, 255, 0.4);
    margin: 0;
  }

  .active-model-pill {
    font-size: 0.6875rem;
    font-weight: 700;
    color: var(--color-accent);
    background: var(--color-accent-subtle);
    padding: 0.25rem 0.625rem;
    border-radius: 6px;
    border: 1px solid var(--color-accent-border);
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .collapsible-action-area {
    display: flex;
    align-items: center;
    gap: 1rem;
  }

  .downloading-badge-mini {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--color-accent);
    display: flex;
    align-items: center;
    gap: 0.4rem;
    background: var(--color-accent-subtle);
    padding: 0.25rem 0.625rem;
    border-radius: 20px;
  }

  .models-expanded-content {
    padding: 0 1.25rem 1.25rem 1.25rem;
    animation: fadeIn 0.2s ease-out;
  }

  .models-mgmt-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .model-mgmt-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 10px;
    gap: 1rem;
    transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .model-mgmt-card.selectable {
    cursor: pointer;
  }

  .model-mgmt-card.selectable:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .model-mgmt-card.active {
    background: var(--color-accent-subtle);
    border-color: var(--color-accent-border);
    box-shadow: inset 0 0 20px var(--color-accent-subtle);
  }

  .model-mgmt-info {
    flex: 1;
  }

  .model-mgmt-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.7);
    margin-bottom: 0.125rem;
    display: flex;
    align-items: center;
    gap: 0.625rem;
    transition: color 0.2s ease;
  }

  .model-mgmt-title.active {
    color: #fff;
  }

  .selection-check {
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--color-accent);
    flex-shrink: 0;
  }

  .selection-check :global(svg) {
    stroke-width: 3px;
  }

  .installed-tag {
    font-size: 0.625rem;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.3);
    background: rgba(255, 255, 255, 0.05);
    padding: 0.1rem 0.4rem;
    border-radius: 4px;
    text-transform: uppercase;
    display: flex;
    align-items: center;
    gap: 0.2rem;
    border: 1px solid rgba(255, 255, 255, 0.05);
  }

  .model-mgmt-desc {
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.4);
  }

  .inline-progress-container {
    margin-top: 1.25rem;
    padding: 1rem;
    background: rgba(0, 0, 0, 0.2);
    border-radius: 10px;
    border: 1px solid rgba(255, 255, 255, 0.05);
  }

  .inline-progress-message {
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.5);
    margin-bottom: 0.75rem;
    display: flex;
    justify-content: space-between;
  }

  .inline-progress-track {
    height: 4px;
    background: rgba(255, 255, 255, 0.05);
    border-radius: 10px;
    overflow: hidden;
  }

  .inline-progress-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--color-accent), var(--color-accent-gradient-end));
    border-radius: 10px;
    transition: width 0.3s ease;
  }

  /* Setup Dialog Styles */
  .setup-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.9);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2000;
    animation: fadeIn 0.3s ease;
  }

  .setup-modal {
    background: rgba(20, 20, 20, 0.98);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 16px;
    padding: 2.5rem;
    min-width: 500px;
    max-width: 600px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.8);
    animation: slideUp 0.3s ease;
  }

  .setup-modal h2 {
    font-size: 1.75rem;
    font-weight: 600;
    margin: 0 0 1rem 0;
    color: #fff;
  }

  .setup-description {
    font-size: 0.9375rem;
    color: rgba(255, 255, 255, 0.7);
    line-height: 1.6;
    margin: 0 0 2rem 0;
  }

  .setup-checklist {
    margin-bottom: 2rem;
  }

  .setup-checklist h3 {
    font-size: 0.875rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: rgba(255, 255, 255, 0.6);
    margin: 0 0 1rem 0;
  }

  .setup-item {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    padding: 1rem;
    margin-bottom: 1rem;
  }

  .setup-item-header {
    display: flex;
    gap: 1rem;
    align-items: flex-start;
  }

  .checkbox {
    width: 24px;
    height: 24px;
    border: 2px solid rgba(255, 255, 255, 0.3);
    border-radius: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 2px;
  }

  .checkbox.checked {
    background: var(--color-accent);
    border-color: var(--color-accent);
  }

  .setup-item-info {
    flex: 1;
  }

  .setup-item-info.full-width {
    width: 100%;
  }

  .setup-item-title {
    font-size: 1rem;
    font-weight: 600;
    color: #fff;
    margin-bottom: 0.25rem;
  }

  .setup-item-desc {
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.6);
    line-height: 1.4;
  }

  .setup-item-desc span {
    font-family: monospace;
    overflow-wrap: anywhere;
  }

  .model-choices {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    margin-top: 1rem;
  }

  .model-radio {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.75rem;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 6px;
    cursor: pointer;
    transition: all 0.15s ease;
    background: rgba(255, 255, 255, 0.02);
  }

  .model-radio:hover {
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.2);
  }

  .model-radio:has(input[type="radio"]:checked) {
    background: var(--color-accent-subtle);
    border-color: var(--color-accent-border);
  }

  .model-radio input[type="radio"] {
    margin-top: 2px;
    cursor: pointer;
  }

  .model-radio input[type="radio"]:checked + .radio-content {
    color: #fff;
  }

  .model-radio input[type="radio"]:checked + .radio-content .radio-title {
    color: var(--color-accent);
  }

  .radio-content {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .radio-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
  }

  .radio-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.9);
  }

  .installed-badge {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--color-accent);
    background: var(--color-accent-subtle);
    padding: 0.125rem 0.5rem;
    border-radius: 4px;
    border: 1px solid var(--color-accent-border);
  }

  .radio-desc {
    font-size: 0.8125rem;
    color: rgba(255, 255, 255, 0.6);
  }

  .download-progress {
    margin-bottom: 2rem;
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
    background: linear-gradient(90deg, var(--color-accent), var(--color-accent-gradient-end));
    border-radius: 4px;
    transition: width 0.3s ease;
    box-shadow: 0 0 10px var(--color-accent-border-hover);
  }

  .download-status {
    display: flex;
    justify-content: space-between;
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.7);
  }

  .setup-actions {
    display: flex;
    gap: 1rem;
    justify-content: flex-end;
  }

  .setup-warning {
    margin-top: 1rem;
    padding: 1rem;
    background: rgba(255, 200, 0, 0.1);
    border: 1px solid rgba(255, 200, 0, 0.3);
    border-radius: 8px;
    font-size: 0.875rem;
    color: rgba(255, 255, 255, 0.9);
    line-height: 1.5;
  }

  .setup-warning a {
    color: var(--color-accent);
    text-decoration: underline;
  }

  /* Translation models */
  .tm-list {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin-top: 0.875rem;
  }

  .tm-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid transparent;
  }

  .tm-row.tm-needed {
    border-color: rgba(242, 196, 109, 0.35);
  }

  .tm-name {
    flex: 1;
    font-size: 0.8125rem;
    color: #fff;
  }

  .tm-installed {
    font-size: 0.75rem;
    color: #7ee2a8;
  }

  .tm-btn {
    font: inherit;
    font-size: 0.75rem;
    padding: 0.3rem 0.65rem;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    background: rgba(255, 255, 255, 0.06);
    color: #fff;
    cursor: pointer;
  }

  .tm-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.12);
  }

  .tm-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .tm-btn.tm-remove {
    background: none;
    border-color: transparent;
    color: rgba(255, 255, 255, 0.45);
  }

  .tm-btn.tm-remove:hover {
    color: #f08a8a;
    background: none;
  }

  .tm-progress {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.7);
  }

  .tm-bar {
    width: 90px;
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.12);
    overflow: hidden;
  }

  .tm-bar span {
    display: block;
    height: 100%;
    background: var(--color-accent, #a78bfa);
  }

  /* Features tab */
  .hw-tiles {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 0.75rem;
    margin-bottom: 1.5rem;
  }

  .hw-tile {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.875rem 1rem;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    color: rgba(255, 255, 255, 0.55);
    min-width: 0;
  }

  .hw-tile > div {
    min-width: 0;
  }

  .hw-tile :global(svg) {
    flex-shrink: 0;
    margin-top: 0.125rem;
  }

  .hw-tile-label {
    font-size: 0.6875rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: rgba(255, 255, 255, 0.45);
    margin-bottom: 0.2rem;
  }

  .hw-tile-value {
    font-size: 0.875rem;
    font-weight: 600;
    color: #fff;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .verdict-chip {
    white-space: nowrap;
    font-size: 0.75rem;
    font-weight: 600;
    padding: 0.25rem 0.625rem;
    border-radius: 999px;
    border: 1px solid transparent;
  }

  .verdict-good {
    color: #7ee2a8;
    background: rgba(126, 226, 168, 0.1);
    border-color: rgba(126, 226, 168, 0.3);
  }

  .verdict-slow {
    color: #f2c46d;
    background: rgba(242, 196, 109, 0.1);
    border-color: rgba(242, 196, 109, 0.3);
  }

  .verdict-poor {
    color: #f08a8a;
    background: rgba(240, 138, 138, 0.1);
    border-color: rgba(240, 138, 138, 0.3);
  }

  .verdict-unknown {
    color: rgba(255, 255, 255, 0.6);
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.12);
  }

  .hw-note {
    font-size: 0.75rem;
    color: rgba(255, 255, 255, 0.45);
    margin: 0 0 0.75rem 0;
  }

  .hw-warning {
    font-size: 0.75rem;
    color: #f2c46d;
    margin-top: 0.375rem;
  }

  .subtitle-position-warning {
    margin: -0.5rem 0 1rem 0;
  }

  .hw-error {
    font-size: 0.8125rem;
    color: rgba(239, 68, 68, 0.9);
    margin: 0 0 0.75rem 0;
  }

  .hw-actions {
    display: flex;
    align-items: center;
    gap: 1rem;
  }

  .hw-actions .hw-note {
    margin: 0;
  }

  /* Reset preferences */
  .reset-prefs-row {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 1.25rem;
    margin-top: 0.5rem;
  }

  .reset-prefs-btn {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    background: none;
    border: none;
    color: var(--color-text-subtle);
    font-size: 0.75rem;
    cursor: pointer;
    padding: 0.25rem 0;
    transition: color 0.15s ease;
  }

  .reset-prefs-btn:hover {
    color: #e05a5a;
  }

  .reset-prefs-btn--clear {
    color: rgba(255, 255, 255, 0.2);
  }

  .reset-prefs-btn--clear:hover {
    color: rgba(255, 255, 255, 0.45);
  }

  /* First-Run Onboarding */
  .onboarding-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.95);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2100;
  }

  .onboarding-modal {
    background: rgba(20, 20, 20, 0.98);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 16px;
    width: 90%;
    max-width: 640px;
    max-height: 85vh;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.8);
    animation: slideUp 0.3s ease;
  }

  .onboarding-header {
    text-align: center;
    padding: 2.5rem 2.5rem 1.5rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    flex-shrink: 0;
  }

  .onboarding-header h2 {
    font-size: 1.5rem;
    font-weight: 600;
    color: #fff;
    margin: 0 0 0.5rem;
  }

  .onboarding-subtitle {
    font-size: 0.875rem;
    color: var(--color-text-muted);
    margin: 0;
  }

  .onboarding-body {
    padding: 2rem 2.5rem;
    overflow-y: auto;
    flex: 1;
  }

  .onboarding-actions {
    padding: 1.5rem 2.5rem;
    border-top: 1px solid rgba(255, 255, 255, 0.07);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    flex-shrink: 0;
  }

  .onboarding-cta {
    width: 100%;
    padding: 0.875rem 2rem;
    background: var(--color-accent);
    color: #fff;
    border: none;
    border-radius: 10px;
    font-size: 0.9375rem;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s ease;
  }

  .onboarding-cta:hover {
    opacity: 0.85;
  }

  .onboarding-cta:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .onboarding-skip {
    background: none;
    border: none;
    color: var(--color-text-subtle);
    font-size: 0.8125rem;
    cursor: pointer;
    padding: 0;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .onboarding-skip:hover {
    color: var(--color-text-muted);
  }

  .ob-path-list {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin-bottom: 0.875rem;
  }

  .ob-path-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.5rem 0.75rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-radius: 8px;
  }

  :global(.ob-path-row svg) {
    color: rgba(255, 255, 255, 0.35);
    flex-shrink: 0;
  }

  .ob-path-text {
    flex: 1;
    font-size: 0.75rem;
    font-family: monospace;
    color: rgba(255, 255, 255, 0.65);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .ob-path-remove {
    background: none;
    border: none;
    color: rgba(255, 255, 255, 0.3);
    font-size: 0.75rem;
    cursor: pointer;
    padding: 0.125rem 0.25rem;
    border-radius: 4px;
    line-height: 1;
    flex-shrink: 0;
    transition: color 0.15s ease;
  }

  .ob-path-remove:hover:not(:disabled) {
    color: rgba(255, 100, 100, 0.8);
  }

  .ob-path-remove:disabled {
    opacity: 0.25;
    cursor: default;
  }

  .ob-add-folder {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    color: rgba(255, 255, 255, 0.6);
    font-size: 0.8125rem;
    padding: 0.4rem 0.875rem;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .ob-add-folder:hover {
    background: rgba(255, 255, 255, 0.09);
    border-color: rgba(255, 255, 255, 0.2);
    color: rgba(255, 255, 255, 0.85);
  }

  .onboarding-error {
    margin: 0.75rem 0 0;
    color: #ff8f8f;
    font-size: 0.8125rem;
  }
</style>
