// Live subtitles: transcribes audio ahead of the playhead in chunks and streams the
// resulting cues to the frontend, so subtitles appear while the video plays instead of
// after a full batch run. See docs/spikes/live-subtitles.md.

use crate::live_log;
use crate::subtitle_format;
use crate::translate::{self, CueTranslator};
use serde::Serialize;
use std::ffi::c_void;
use std::io::Read;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;
use tauri::Emitter;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState};

const SAMPLE_RATE: usize = 16_000;
// Whisper pads every input to 30 s, so shorter windows cost about the same and only add
// boundaries. 20 s leaves room to move the cut back to a pause.
const WINDOW_SECS: usize = 20;
// The cut is moved to the quietest point in the last part of the window, so chunk
// boundaries fall between words rather than through them.
const CUT_SEARCH_SECS: usize = 3;
const ENERGY_FRAME: usize = SAMPLE_RATE / 20; // 50 ms
// Stop working this far ahead of the playhead and resume when it catches up.
const MAX_LEAD_SECS: f64 = 180.0;
// Thread count beyond this did not speed up transcription in the spike benchmark.
pub(crate) const MAX_THREADS: usize = 8;

// Preferred models for live mode, fastest acceptable first. small-q5_1 matches small's
// speed with a third of the size; the rest are fallbacks for whatever is installed.
const LIVE_MODELS: &[(&str, &str)] = &[
    ("ggml-small-q5_1.bin", "small-q5_1"),
    ("ggml-small.bin", "small"),
    ("ggml-base.bin", "base"),
    ("ggml-tiny.bin", "tiny"),
];

// Models for lyrics prepared before a song plays (whole_file), most accurate first. Not
// racing the playhead, these can afford the slow large model, which hears singing over
// loud music far better than the small ones.
const WHOLE_FILE_MODELS: &[(&str, &str)] = &[
    ("ggml-large-v3-turbo-q5_0.bin", "large-v3-turbo"),
    ("ggml-small.bin", "small"),
    ("ggml-small-q5_1.bin", "small-q5_1"),
    ("ggml-base.bin", "base"),
    ("ggml-tiny.bin", "tiny"),
];

// Label and path of the most accurate installed model, for whole-file sessions.
pub(crate) fn find_whole_file_model() -> Option<(&'static str, String)> {
    WHOLE_FILE_MODELS.iter().find_map(|(file, label)| {
        super::find_model_path(file).map(|path| (*label, path.to_string_lossy().into_owned()))
    })
}

/// The model lyrics prepared for a whole song would use (the most accurate installed),
/// or None when no Whisper model is installed.
#[tauri::command]
pub async fn whole_file_subtitle_model() -> Option<String> {
    find_whole_file_model().map(|(label, _)| label.to_string())
}

// Label and path of the installed whole-file model called `label`, if it is installed.
fn find_whole_file_model_named(label: &str) -> Option<(&'static str, String)> {
    WHOLE_FILE_MODELS.iter().filter(|(_, l)| *l == label).find_map(|(file, label)| {
        super::find_model_path(file).map(|path| (*label, path.to_string_lossy().into_owned()))
    })
}

/// Every installed model lyrics for a whole song can use, most accurate first. The audio
/// player picks the best one that will be ready in the time the listener is willing to wait.
#[tauri::command]
pub async fn whole_file_subtitle_models() -> Vec<String> {
    WHOLE_FILE_MODELS
        .iter()
        .filter(|(file, _)| super::find_model_path(file).is_some())
        .map(|(_, label)| label.to_string())
        .collect()
}

// Label and path of the model live mode would use right now, if any is installed.
pub(crate) fn find_live_model() -> Option<(&'static str, String)> {
    LIVE_MODELS.iter().find_map(|(file, label)| {
        super::find_model_path(file).map(|path| (*label, path.to_string_lossy().into_owned()))
    })
}

// Label of the model live mode would use right now, if any is installed.
pub(crate) fn preferred_model() -> Option<&'static str> {
    find_live_model().map(|(label, _)| label)
}

// Whether a live session is running; the hardware check does not measure speed then,
// since the two would compete for the processor.
pub(crate) fn session_running() -> bool {
    state().lock().unwrap_or_else(|e| e.into_inner()).session.is_some()
}

// The Whisper model at `path` for the hardware check: reuses the one live mode holds
// rather than loading a second copy, and otherwise loads it while no live session is
// loading one. Not kept once the check drops it, since live mode may be off, but a live
// session starting while the check still holds it reuses it (`LiveState::borrowed`).
pub(crate) fn load_shared_model(path: &str) -> Result<Arc<WhisperContext>, String> {
    let _loading = MODEL_LOAD.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ctx) = state().lock().unwrap_or_else(|e| e.into_inner()).loaded_model(path) {
        return Ok(ctx);
    }
    let ctx = WhisperContext::new_with_params(path, WhisperContextParameters::default())
        .map(Arc::new)
        .map_err(|e| e.to_string())?;
    state().lock().unwrap_or_else(|e| e.into_inner()).borrowed = Some((path.to_string(), Arc::downgrade(&ctx)));
    Ok(ctx)
}

/// The model live mode would use, or None when no live-capable model is installed. Live
/// mode has its own model list, so the batch models' "installed" list cannot answer this.
/// Async so the file checks do not run on the window thread.
#[tauri::command]
pub async fn live_subtitle_model() -> Option<String> {
    preferred_model().map(str::to_string)
}

// Position in the preference order; lower is better. None for unknown labels.
pub(crate) fn model_rank(label: &str) -> Option<usize> {
    LIVE_MODELS.iter().position(|(_, l)| *l == label)
}

struct Session {
    id: u64,
    cancel: Arc<AtomicBool>,
    ffmpeg: Arc<Mutex<Option<Child>>>,
}

#[derive(Default)]
struct LiveState {
    session: Option<Session>,
    // Kept across sessions so seeking does not reload the model; dropped on unload.
    model: Option<(String, Arc<WhisperContext>)>,
    // Same for translation models, one per source/target pair used so far.
    translators: Vec<Arc<CueTranslator>>,
    // Counts unloads (live mode turned off), so a model that finishes loading after an
    // unload is not cached again.
    unloads: u64,
    // A model the hardware check loaded, without keeping it alive: reused by a session
    // that starts while the check still holds it, instead of loading another copy.
    borrowed: Option<(String, Weak<WhisperContext>)>,
    // Highest request number seen from start_live_subtitles and stop_live_subtitles. The
    // frontend numbers its requests from the time in milliseconds, so they keep rising
    // when the player is reopened.
    last_request: u64,
}

impl LiveState {
    // The model at `path` if live mode or the hardware check has it in memory.
    fn loaded_model(&self, path: &str) -> Option<Arc<WhisperContext>> {
        if let Some((loaded, ctx)) = &self.model {
            if loaded == path {
                return Some(ctx.clone());
            }
        }
        self.borrowed
            .as_ref()
            .filter(|(loaded, _)| loaded == path)
            .and_then(|(_, ctx)| ctx.upgrade())
    }
}

// The error a start gets when a later start or stop overtook it: "superseded:<highest
// request number seen>". The frontend ignores it, unless it made no later request itself;
// then the number came from before a window reload, and it retries above it.
fn superseded(last_request: u64) -> String {
    format!("superseded:{last_request}")
}

// Only one Whisper model load runs at a time. A session that starts while another is
// still loading (auto-start followed by the jump to the saved position, a seek, an
// audio-track switch) waits and then reuses that model instead of loading a second copy.
static MODEL_LOAD: Mutex<()> = Mutex::new(());

fn state() -> &'static Mutex<LiveState> {
    static STATE: OnceLock<Mutex<LiveState>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

// Playhead position in seconds (f64 bits), reported by the frontend for backpressure.
static PLAYHEAD: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Serialize)]
struct LiveCue {
    start: f64,
    end: f64,
    text: String,
}

#[derive(Clone, Serialize)]
struct LiveChunk {
    session_id: u64,
    covered_start: f64,
    covered_end: f64,
    cues: Vec<LiveCue>,
    // The untranslated cues when `cues` are a translation, else empty. Shown under the
    // translation when dual subtitles are on.
    original_cues: Vec<LiveCue>,
    // Every word of the chunk with Whisper's own timing, in the spoken language. The audio
    // player's lyrics light up word by word with these.
    words: Vec<LiveCue>,
}

// Sent when the worker starts making subtitles for a chunk, so the player can say how far
// along the chunk it is waiting on is. Whisper's own progress callback only reports
// between its 30 s windows, so for a chunk of at most WINDOW_SECS it goes from 0 straight
// to 100; the player estimates the progress from the time taken instead.
#[derive(Clone, Serialize)]
struct LiveChunkStart {
    session_id: u64,
    // The audio being transcribed, in seconds. A cue cut off at the end is moved to the
    // next chunk, so the chunk can end up covering a little less.
    start: f64,
    end: f64,
    // How long the chunk is expected to take, transcription and translation together:
    // the median of the last chunks with the same model and translation target. None
    // until one has been timed.
    expected_ms: Option<u64>,
}

// How long the last chunks took with a model and translation target, for LiveChunkStart.
// Per chunk rather than per second of audio, since Whisper pads every chunk to 30 s. Kept
// across sessions, since a seek starts a new session and that is when the viewer waits.
struct ChunkPace {
    model_path: String,
    translate_to: Option<String>,
    // Oldest first, at most PACE_SAMPLES.
    recent_ms: Vec<u64>,
}

static CHUNK_PACE: Mutex<Option<ChunkPace>> = Mutex::new(None);

// How many chunk times the estimate is taken from. Chunk times vary a lot (from half to
// twice the usual), so the median of several is used: one unusually fast or slow chunk
// does not move it.
const PACE_SAMPLES: usize = 7;

// The middle value, or the mean of the two middle ones; None when empty.
fn median_ms(times: &[u64]) -> Option<u64> {
    let mut sorted = times.to_vec();
    sorted.sort_unstable();
    let mid = sorted.len() / 2;
    match sorted.len() {
        0 => None,
        n if n % 2 == 1 => Some(sorted[mid]),
        _ => Some((sorted[mid - 1] + sorted[mid]) / 2),
    }
}

// Adds a chunk time, dropping the oldest beyond PACE_SAMPLES.
fn push_recent(times: &mut Vec<u64>, ms: u64) {
    times.push(ms);
    if times.len() > PACE_SAMPLES {
        times.remove(0);
    }
}

#[derive(Clone, Serialize)]
struct LiveStatus {
    session_id: u64,
    // "loading" | "running" | "paused" | "done" | "error"
    state: String,
    // What is loading, the error, or with "running" a notice for the viewer (for example
    // that no translation is available); empty otherwise.
    message: String,
}

#[derive(Serialize)]
pub struct LiveSessionInfo {
    session_id: u64,
    model: String,
}

fn emit_status(app: &tauri::AppHandle, session_id: u64, state: &str, message: impl Into<String>) {
    let _ = app.emit(
        "live-subtitle-status",
        LiveStatus {
            session_id,
            state: state.to_string(),
            message: message.into(),
        },
    );
}

// Called from commands, which run on the window thread: FFmpeg is killed and reaped on
// a separate thread so a slow exit under heavy load cannot freeze the window.
fn stop_session(session: Session) {
    session.cancel.store(true, Ordering::Relaxed);
    if let Some(mut child) = session.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()).take() {
        std::thread::spawn(move || {
            let _ = child.kill();
            let _ = child.wait();
        });
    }
}

// Async so the file checks below do not run on the window thread; this runs on every
// seek. Async commands can finish out of order, so each start and stop carries a request
// number from the frontend, and a start overtaken by a later request is refused instead
// of replacing the newer session or running after live mode was turned off.
#[tauri::command]
pub async fn start_live_subtitles(
    app_handle: tauri::AppHandle,
    request: u64,
    video_path: String,
    start_secs: f64,
    audio_stream_index: Option<i64>,
    language: String,
    // Language code to translate speech into, if any: "de", "fr", "es", "ru", "tr", "it",
    // "nl" for English speech, or "en" for speech in the languages translate.rs covers.
    translate_to: Option<String>,
    // Transcribe to the end without waiting for the playhead, for lyrics prepared before a
    // song plays. Left out by the video player.
    whole_file: Option<bool>,
    // With whole_file: the model to use (a label from whole_file_subtitle_models), when
    // installed; otherwise the most accurate installed one.
    model: Option<String>,
) -> Result<LiveSessionInfo, String> {
    // Checked before the file checks, to skip them, and after, so a start overtaken
    // meanwhile reports that rather than an error about a setting the viewer may have
    // changed since.
    let last_request = state().lock().unwrap_or_else(|e| e.into_inner()).last_request;
    if request < last_request {
        return Err(superseded(last_request));
    }
    let found = (|| {
        if let Some(target) = &translate_to {
            // The speech language is the one set in Settings, or unknown when that is
            // "auto". A pair no model covers starts untranslated and says so (see
            // translator_for); a covered pair whose model is missing fails here, so the
            // viewer can download it.
            let source = (language != "auto").then_some(language.as_str());
            if source.is_none_or(|s| translate::is_supported(s, target)) {
                translate::check_installed(source, target)?;
            }
        }
        let model = if whole_file == Some(true) {
            model.as_deref().and_then(find_whole_file_model_named).or_else(find_whole_file_model)
        } else {
            find_live_model()
        };
        model.ok_or_else(|| "No Whisper model installed. Download one from the Settings page.".to_string())
    })();

    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    if request < st.last_request {
        return Err(superseded(st.last_request));
    }
    let (model_label, model_path) = found?;
    st.last_request = request;
    if let Some(prev) = st.session.take() {
        stop_session(prev);
    }
    // The request number doubles as the session id, so the frontend can keep only the
    // events of the start it made last.
    let session_id = request;
    let cancel = Arc::new(AtomicBool::new(false));
    let ffmpeg = Arc::new(Mutex::new(None));
    st.session = Some(Session {
        id: session_id,
        cancel: cancel.clone(),
        ffmpeg: ffmpeg.clone(),
    });
    let unload_gen = st.unloads;
    let cached = st
        .model
        .as_ref()
        .filter(|(path, _)| *path == model_path)
        .map(|(_, ctx)| ctx.clone());
    let cached_translators: Vec<_> = st
        .translators
        .iter()
        .filter(|t| Some(&t.target) == translate_to.as_ref())
        .cloned()
        .collect();
    drop(st);

    PLAYHEAD.store(start_secs.max(0.0).to_bits(), Ordering::Relaxed);

    let job = Job {
        app: app_handle,
        session_id,
        video_path,
        start_secs: start_secs.max(0.0),
        audio_stream_index,
        language,
        translate_to,
        model_path,
        model_label: model_label.to_string(),
        cached,
        translators: Mutex::new(cached_translators),
        failed_translations: Mutex::new(Vec::new()),
        cancel,
        ffmpeg,
        unload_gen,
        whole_file: whole_file.unwrap_or(false),
    };
    std::thread::spawn(move || {
        let app = job.app.clone();
        let cancel = job.cancel.clone();
        // A panic (in whisper-rs, say) would otherwise end the thread without a status,
        // leaving the player on "Generating subtitles..." or paused waiting for them.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job.run()))
            .unwrap_or_else(|_| Err("Live subtitles stopped unexpectedly".to_string()));
        let reason = match &result {
            Err(_) => "error",
            Ok(()) if cancel.load(Ordering::Relaxed) => "cancelled",
            Ok(()) => "done",
        };
        live_log::log(
            "session_end",
            serde_json::json!({ "session": session_id, "reason": reason, "error": result.as_ref().err() }),
        );
        if let Err(e) = result {
            emit_status(&app, session_id, "error", e);
        }
    });

    Ok(LiveSessionInfo {
        session_id,
        model: model_label.to_string(),
    })
}

// Stops the running session. `unload` also releases the Whisper model; pass false when
// restarting at a new position so the model stays in memory. `request` is the frontend's
// request number (see start_live_subtitles); starts sent before this stop are refused.
#[tauri::command]
pub fn stop_live_subtitles(unload: bool, request: u64) {
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.last_request = st.last_request.max(request);
    if let Some(session) = st.session.take() {
        stop_session(session);
    }
    if unload {
        st.unloads += 1;
        st.model = None;
        st.translators.clear();
    }
}

#[tauri::command]
pub fn update_live_subtitles_playhead(time: f64) {
    PLAYHEAD.store(time.max(0.0).to_bits(), Ordering::Relaxed);
}

struct Job {
    app: tauri::AppHandle,
    session_id: u64,
    video_path: String,
    start_secs: f64,
    audio_stream_index: Option<i64>,
    language: String,
    translate_to: Option<String>,
    model_path: String,
    // Short model name ("small-q5_1"), for the performance log.
    model_label: String,
    cached: Option<Arc<WhisperContext>>,
    // Translators this session has loaded or reused, at most one per source language.
    translators: Mutex<Vec<Arc<CueTranslator>>>,
    // Source languages whose translator failed to load, so it is not retried every chunk.
    failed_translations: Mutex<Vec<String>>,
    cancel: Arc<AtomicBool>,
    ffmpeg: Arc<Mutex<Option<Child>>>,
    // `LiveState::unloads` when the session started.
    unload_gen: u64,
    // Work through to the end rather than staying MAX_LEAD_SECS ahead of the playhead.
    whole_file: bool,
}

// Reaps FFmpeg however the job ends (finished, cancelled or failed).
impl Drop for Job {
    fn drop(&mut self) {
        if let Some(mut child) = self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Job {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    // Whether the CHUNK_PACE entry is for this session's model and translation target.
    fn same_pace(&self, pace: &ChunkPace) -> bool {
        pace.model_path == self.model_path && pace.translate_to == self.translate_to
    }

    fn expected_chunk_ms(&self) -> Option<u64> {
        let pace = CHUNK_PACE.lock().unwrap_or_else(|e| e.into_inner());
        pace.as_ref().filter(|p| self.same_pace(p)).and_then(|p| median_ms(&p.recent_ms))
    }

    // Another model or translation target starts the times afresh.
    fn record_chunk_ms(&self, ms: u64) {
        let mut pace = CHUNK_PACE.lock().unwrap_or_else(|e| e.into_inner());
        match pace.as_mut().filter(|p| self.same_pace(p)) {
            Some(p) => push_recent(&mut p.recent_ms, ms),
            None => {
                *pace = Some(ChunkPace {
                    model_path: self.model_path.clone(),
                    translate_to: self.translate_to.clone(),
                    recent_ms: vec![ms],
                })
            }
        }
    }

    // None when the session was cancelled while it waited for another load to finish.
    fn load_model(&self) -> Result<Option<Arc<WhisperContext>>, String> {
        if let Some(ctx) = &self.cached {
            return Ok(Some(ctx.clone()));
        }
        emit_status(&self.app, self.session_id, "loading", "Loading speech model...");
        let _loading = MODEL_LOAD.lock().unwrap_or_else(|e| e.into_inner());
        // A load that finished while this session waited, or the copy the hardware check
        // is using, is reused; the check's copy is then kept for later sessions too.
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ctx) = st.loaded_model(&self.model_path) {
            if st.unloads == self.unload_gen {
                st.model = Some((self.model_path.clone(), ctx.clone()));
            }
            return Ok(Some(ctx));
        }
        drop(st);
        // Otherwise a replaced session gives up here rather than loading a model nobody
        // will use while its replacement waits behind it.
        if self.cancelled() {
            return Ok(None);
        }
        let ctx = Arc::new(
            WhisperContext::new_with_params(&self.model_path, WhisperContextParameters::default())
                .map_err(|e| format!("Failed to load Whisper model: {}", e))?,
        );
        // Cached even when this session has been replaced meanwhile, so its replacement
        // reuses it; but not after an unload, which must release the model.
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        if st.unloads == self.unload_gen {
            st.model = Some((self.model_path.clone(), ctx.clone()));
        }
        Ok(Some(ctx))
    }

    // Returns the translator from `source` speech into the session's target language,
    // loading it on first use. None when not translating, when the speech is already in
    // the target language, or when no model covers this language pair; the original text
    // is shown then. `during_run` restores the "running" status after a mid-session load.
    fn translator_for(
        &self,
        source: &str,
        threads: usize,
        during_run: bool,
    ) -> Result<Option<Arc<CueTranslator>>, String> {
        let Some(target) = &self.translate_to else {
            return Ok(None);
        };
        if source == target {
            return Ok(None);
        }
        // Runs for every chunk, so the loaded translator is looked up before anything that
        // checks the disk.
        if let Some(t) = self.translators.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|t| t.source == source) {
            return Ok(Some(t.clone()));
        }
        if source.is_empty()
            || self.failed_translations.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|s| s == source)
        {
            return Ok(None);
        }
        if let Err(reason) = translate::check_installed(Some(source), target) {
            // Said once per session, rather than showing the original text without a word;
            // remembered so the disk is not checked again for every chunk.
            self.failed_translations.lock().unwrap_or_else(|e| e.into_inner()).push(source.to_string());
            emit_status(
                &self.app,
                self.session_id,
                "running",
                format!("{reason}, so the original text is shown"),
            );
            return Ok(None);
        }
        emit_status(
            &self.app,
            self.session_id,
            "loading",
            format!("Loading {} translation model...", translate::language_name(target)),
        );
        let load_started = std::time::Instant::now();
        let loaded = CueTranslator::load(source, target, threads);
        live_log::log(
            "translator_load",
            serde_json::json!({
                "session": self.session_id,
                "source": source,
                "target": target,
                "ms": live_log::ms(load_started),
                "during_run": during_run,
                "error": loaded.as_ref().err(),
            }),
        );
        let translator = match loaded {
            Ok(t) => Arc::new(t),
            Err(e) => {
                // Remember the failure and clear the loading status; the caller shows the
                // original text instead.
                self.failed_translations.lock().unwrap_or_else(|e| e.into_inner()).push(source.to_string());
                if during_run {
                    emit_status(&self.app, self.session_id, "running", "");
                }
                return Err(e);
            }
        };
        self.translators.lock().unwrap_or_else(|e| e.into_inner()).push(translator.clone());
        let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
        if st.session.as_ref().map(|s| s.id) == Some(self.session_id) {
            // Kept for later sessions: only the current target, and one per pair, since
            // two overlapping sessions can each load the same one.
            st.translators.retain(|t| t.target == *target && t.source != source);
            st.translators.push(translator.clone());
        }
        drop(st);
        if during_run {
            emit_status(&self.app, self.session_id, "running", "");
        }
        Ok(Some(translator))
    }

    fn spawn_ffmpeg(&self) -> Result<std::process::ChildStdout, String> {
        let mut cmd = super::get_ffmpeg_command();
        cmd.args(["-v", "error", "-ss", &format!("{:.3}", self.start_secs)]);
        cmd.args(["-i", &self.video_path]);
        if let Some(index) = self.audio_stream_index {
            cmd.args(["-map", &format!("0:{}", index)]);
        }
        cmd.args(["-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"]);
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start FFmpeg: {}", e))?;
        // Stored before anything can fail, so Job::drop or a stop always kills and reaps it.
        let stdout = child.stdout.take();
        *self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
        stdout.ok_or_else(|| "Failed to read FFmpeg output".to_string())
    }

    fn run(self) -> Result<(), String> {
        let session_started = std::time::Instant::now();
        // Whisper gets every core but one or two, so playback, the window and the visualizer
        // keep a core to run on and do not stutter while it works.
        let threads = std::thread::available_parallelism()
            .map(|n| {
                let n = n.get();
                let reserve = if n >= 8 { 2 } else { 1 };
                n.saturating_sub(reserve).clamp(1, MAX_THREADS)
            })
            .unwrap_or(3) as i32;
        let model_started = std::time::Instant::now();
        let whisper_cached = self.cached.is_some();
        let Some(ctx) = self.load_model()? else {
            return Ok(());
        };
        let model_load_ms = live_log::ms(model_started);
        // A session replaced while Whisper loaded does not go on to load a translator.
        if self.cancelled() {
            return Ok(());
        }
        // Translation runs on this thread right after Whisper, so it can use the same
        // thread budget without competing with it. Load the model up front for the
        // language chosen in settings, or, when that is "auto", for English speech if the
        // target is another language (every model into it translates from English).
        // Otherwise it loads when Whisper first detects a language it covers.
        if let Some(target) = &self.translate_to {
            let source = match self.language.as_str() {
                "auto" if target != "en" => Some("en"),
                "auto" => None,
                language => Some(language),
            };
            if let Some(source) = source {
                // A model that fails to load must not stop the session: chunks then show
                // the original text.
                if let Err(e) = self.translator_for(source, threads as usize, false) {
                    eprintln!("[live subtitles] {}", e);
                }
            }
        }
        live_log::log(
            "session_start",
            serde_json::json!({
                "session": self.session_id,
                "video": live_log::file_name(&self.video_path),
                "start_secs": self.start_secs,
                "audio_stream": self.audio_stream_index,
                "model": self.model_label,
                "whisper_cached": whisper_cached,
                "model_load_ms": model_load_ms,
                "language": self.language,
                "translate_to": self.translate_to,
                "threads": threads,
            }),
        );
        if self.cancelled() {
            return Ok(());
        }
        // One state for the whole session: its buffers are allocated once rather than for
        // every chunk, and `no_context` keeps the chunks independent anyway.
        let mut whisper = ctx
            .create_state()
            .map_err(|e| format!("Failed to create Whisper state: {}", e))?;
        let mut stdout = self.spawn_ffmpeg()?;
        // A stop that came while FFmpeg was starting found no process to kill; returning
        // lets Job::drop kill it now instead of after its first output.
        if self.cancelled() {
            return Ok(());
        }
        emit_status(&self.app, self.session_id, "running", "");

        let window = WINDOW_SECS * SAMPLE_RATE;
        let mut buffer: Vec<f32> = Vec::with_capacity(window);
        // Absolute time of buffer[0].
        let mut buffer_start = self.start_secs;
        let mut first_chunk = true;
        let mut eof = false;
        // Set when FFmpeg stopped with an error rather than at the end of the audio; the
        // audio read so far is still transcribed, then the session ends with this error.
        let mut ffmpeg_error: Option<String> = None;
        let mut bytes = vec![0u8; 64 * 1024];
        let mut pending = Vec::<u8>::new();

        while !self.cancelled() {
            // Fill the window from the FFmpeg pipe.
            while !eof && buffer.len() < window {
                match stdout.read(&mut bytes) {
                    Ok(0) => {
                        eof = true;
                        ffmpeg_error = self.ffmpeg_exit_error();
                    }
                    Ok(n) => {
                        pending.extend_from_slice(&bytes[..n]);
                        let whole = pending.len() / 4 * 4;
                        buffer.extend(
                            pending[..whole]
                                .chunks_exact(4)
                                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])),
                        );
                        pending.drain(..whole);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => {
                        eof = true;
                        ffmpeg_error = Some(format!("Could not read audio from FFmpeg: {e}"));
                    }
                }
                if self.cancelled() {
                    return Ok(());
                }
            }
            if buffer.is_empty() {
                break;
            }

            let cut = if eof && buffer.len() <= window {
                buffer.len()
            } else {
                quietest_cut(&buffer[..window.min(buffer.len())])
            };
            let is_last = eof && cut == buffer.len();

            let wait_started = std::time::Instant::now();
            self.wait_for_playhead(buffer_start);
            let wait_ms = live_log::ms(wait_started);
            if self.cancelled() {
                return Ok(());
            }

            let _ = self.app.emit(
                "live-subtitle-chunk-start",
                LiveChunkStart {
                    session_id: self.session_id,
                    start: buffer_start,
                    end: buffer_start + cut as f64 / SAMPLE_RATE as f64,
                    expected_ms: self.expected_chunk_ms(),
                },
            );
            let (cues, original_cues, words, resume, stats) =
                self.transcribe(&mut whisper, &buffer[..cut], buffer_start, threads, is_last)?;
            if self.cancelled() {
                return Ok(());
            }
            // A cue cut off by the chunk end is transcribed again, whole, in the next chunk.
            let cut = match resume {
                // Rounded up so the next chunk never starts before `time`.
                Some(time) => ((time - buffer_start) * SAMPLE_RATE as f64).ceil() as usize,
                None => cut,
            }
            .min(cut);
            let chunk_end = buffer_start + cut as f64 / SAMPLE_RATE as f64;
            let audio_secs = chunk_end - buffer_start;
            let playhead = f64::from_bits(PLAYHEAD.load(Ordering::Relaxed));
            let work_ms = stats.whisper_ms + stats.translate_ms.unwrap_or(0);
            self.record_chunk_ms(work_ms);
            live_log::log(
                "chunk",
                serde_json::json!({
                    "session": self.session_id,
                    "start": buffer_start,
                    "end": chunk_end,
                    "audio_secs": audio_secs,
                    "wait_ms": wait_ms,
                    "whisper_ms": stats.whisper_ms,
                    "translate_ms": stats.translate_ms,
                    "speed_x": if work_ms > 0 { audio_secs * 1000.0 / work_ms as f64 } else { 0.0 },
                    "speech_lang": stats.speech_lang,
                    "translated": stats.translated,
                    "translate_error": stats.translate_error,
                    "cues": cues.len(),
                    "rewound": resume.is_some(),
                    "playhead": playhead,
                    // How far the subtitles now reach past the playhead; negative means
                    // the viewer is already past the end of this chunk.
                    "lead_secs": chunk_end - playhead,
                    // The playhead had passed the chunk start before its subtitles were
                    // ready, so the viewer saw a gap (or waited, with "pause until ready").
                    "late": playhead > buffer_start,
                    // Time from the session starting to this chunk's subtitles; for the
                    // first chunk, how long the viewer waited for any subtitles.
                    "since_start_ms": live_log::ms(session_started),
                    "first": first_chunk,
                    // Reading speed and line length of the subtitles shown, and of the
                    // untranslated ones when translating (null otherwise).
                    "reading": reading_stats(&cues),
                    "original_reading": reading_stats(&original_cues),
                }),
            );
            first_chunk = false;
            let _ = self.app.emit(
                "live-subtitle-chunk",
                LiveChunk {
                    session_id: self.session_id,
                    covered_start: buffer_start,
                    covered_end: chunk_end,
                    cues,
                    original_cues,
                    words,
                },
            );

            buffer.drain(..cut);
            buffer_start = chunk_end;
            if eof && buffer.is_empty() {
                break;
            }
        }

        if self.cancelled() {
            return Ok(());
        }
        if let Some(e) = ffmpeg_error {
            return Err(e);
        }
        emit_status(&self.app, self.session_id, "done", "");
        Ok(())
    }

    // Waits for FFmpeg after its output ended and describes how it failed, or None when it
    // finished normally (or was stopped on purpose). Polls with the child left in the
    // shared slot, so a stop or seek can still kill it if it hangs instead of exiting.
    fn ffmpeg_exit_error(&self) -> Option<String> {
        loop {
            let mut slot = self.ffmpeg.lock().unwrap_or_else(|e| e.into_inner());
            // Taken by stop_session: the session was stopped.
            let child = slot.as_mut()?;
            match child.try_wait() {
                Ok(Some(status)) => {
                    slot.take();
                    if status.success() || self.cancelled() {
                        return None;
                    }
                    return Some(match status.code() {
                        Some(code) => format!("FFmpeg stopped with an error (exit code {code})"),
                        None => "FFmpeg stopped unexpectedly".to_string(),
                    });
                }
                Ok(None) => {}
                // Left in the slot for Job::drop to kill and reap.
                Err(e) => return Some(format!("Could not check how FFmpeg finished: {e}")),
            }
            drop(slot);
            if self.cancelled() {
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    // Blocks while the transcription is far enough ahead of the playhead.
    fn wait_for_playhead(&self, next_start: f64) {
        if self.whole_file {
            return;
        }
        let mut paused = false;
        while !self.cancelled() {
            let playhead = f64::from_bits(PLAYHEAD.load(Ordering::Relaxed));
            if next_start - playhead < MAX_LEAD_SECS {
                break;
            }
            if !paused {
                emit_status(&self.app, self.session_id, "paused", "");
                paused = true;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        if paused && !self.cancelled() {
            emit_status(&self.app, self.session_id, "running", "");
        }
    }

    fn transcribe(
        &self,
        state: &mut WhisperState,
        samples: &[f32],
        offset: f64,
        threads: i32,
        is_last: bool,
    ) -> Result<(Vec<LiveCue>, Vec<LiveCue>, Vec<LiveCue>, Option<f64>, ChunkStats), String> {
        let mut stats = ChunkStats::default();
        let whisper_started = std::time::Instant::now();
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_translate(false);
        params.set_language(Some(&self.language));
        params.set_n_threads(threads);
        // Each chunk stands alone: carrying context over can trigger repetition loops.
        params.set_no_context(true);
        subtitle_format::request_word_timestamps(&mut params);
        params.set_suppress_blank(true);
        // SAFETY: the flag is owned by `self`, which outlives `state.full` below.
        unsafe {
            params.set_abort_callback(Some(abort_when_cancelled));
            params.set_abort_callback_user_data(Arc::as_ptr(&self.cancel) as *mut c_void);
        }

        // Depending on the version, whisper.cpp skips, warns about or fails on input shorter
        // than a second, which the last chunk can be after a rewind; it is padded with
        // silence. Times past the real audio are clamped away below.
        let padded;
        let input = if samples.len() < SAMPLE_RATE {
            padded = [samples, &vec![0.0; SAMPLE_RATE - samples.len()]].concat();
            &padded[..]
        } else {
            samples
        };
        if let Err(e) = state.full(params, input) {
            if self.cancelled() {
                return Ok((Vec::new(), Vec::new(), Vec::new(), None, stats));
            }
            return Err(format!("Transcription failed: {}", e));
        }
        stats.whisper_ms = live_log::ms(whisper_started);

        let chunk_secs = samples.len() as f64 / SAMPLE_RATE as f64;
        let mut words = subtitle_format::words_from_state(&state, offset, chunk_secs);
        // Whisper can make up words in the silence a short chunk was padded with; their
        // times were clamped to the chunk's end, so anything starting there is dropped.
        words.retain(|w| w.start < offset + chunk_secs);
        // Cues may not run past this chunk, and leave the usual gap before it ends: the
        // next chunk's speech is not known yet.
        let limit = offset + chunk_secs - subtitle_format::MIN_GAP;
        let source = subtitle_format::spoken_language(&state, &self.language);
        let mut cues = subtitle_format::cues_for_language(&words, limit, &source);
        let resume = if is_last {
            None
        } else {
            subtitle_format::resume_point(&words, &cues, offset, offset + chunk_secs)
        };
        if let Some(time) = resume {
            cues.retain(|c| c.start < time);
            // The words from there on are transcribed again with the next chunk, and none
            // kept runs into it, so a word at the boundary is not shown twice.
            words.retain(|w| w.start < time);
            for w in &mut words {
                w.end = w.end.min(time);
            }
        }
        // A session cancelled during transcription (for example by a seek) should not
        // spend CPU on translation while its replacement starts.
        if self.cancelled() {
            return Ok((Vec::new(), Vec::new(), Vec::new(), None, stats));
        }
        // Translate when a model covers this chunk's speech language; otherwise, and if
        // translation fails, the original text is shown, which beats showing nothing.
        stats.speech_lang = source.clone();
        let mut originals = Vec::new();
        match self.translator_for(&source, threads as usize, true) {
            Ok(Some(translator)) => {
                let limit = resume.map(|t| t - subtitle_format::MIN_GAP).unwrap_or(limit);
                let translate_started = std::time::Instant::now();
                match translator.translate_cues(&cues, limit) {
                    Ok(translated) => {
                        originals = std::mem::replace(&mut cues, translated);
                        stats.translated = true;
                    }
                    Err(e) => {
                        eprintln!("[live subtitles] {}", e);
                        stats.translate_error = Some(e);
                    }
                }
                stats.translate_ms = Some(live_log::ms(translate_started));
            }
            Ok(None) => {}
            Err(e) => {
                eprintln!("[live subtitles] {}", e);
                stats.translate_error = Some(e);
            }
        }
        let to_live = |cues: Vec<subtitle_format::Cue>| -> Vec<LiveCue> {
            cues.into_iter()
                .map(|c| LiveCue {
                    start: c.start,
                    end: c.end,
                    text: c.text,
                })
                .collect()
        };
        let words = words
            .into_iter()
            .map(|w| LiveCue {
                start: w.start,
                end: w.end,
                text: w.text,
            })
            .collect();
        Ok((to_live(cues), to_live(originals), words, resume, stats))
    }
}

// Reading speed (CPS) and line length (CPL) of a chunk's cues, for the performance log.
// CPS counts every character except line breaks; 21 CPS is the limit Papi et al. (2023)
// use, a little above the formatter's own 20 CPS target.
fn reading_stats(cues: &[LiveCue]) -> serde_json::Value {
    const CPS_LIMIT: f64 = 21.0;
    if cues.is_empty() {
        return serde_json::Value::Null;
    }
    let (mut cps_sum, mut cps_max, mut over_cps) = (0.0, 0.0_f64, 0);
    let (mut cpl_max, mut long_lines) = (0, 0);
    for cue in cues {
        let chars = cue.text.chars().filter(|c| *c != '\n').count();
        let cps = chars as f64 / (cue.end - cue.start).max(1e-3);
        cps_sum += cps;
        cps_max = cps_max.max(cps);
        over_cps += usize::from(cps > CPS_LIMIT);
        for line in cue.text.split('\n') {
            let len = line.chars().count();
            cpl_max = cpl_max.max(len);
            long_lines += usize::from(len > subtitle_format::MAX_LINE_CHARS);
        }
    }
    serde_json::json!({
        "cps_avg": cps_sum / cues.len() as f64,
        "cps_max": cps_max,
        "over_21_cps": over_cps,
        "cpl_max": cpl_max,
        "lines_over_42": long_lines,
    })
}

// What happened to one chunk, for the performance log.
#[derive(Default)]
struct ChunkStats {
    whisper_ms: u64,
    // None when the chunk was not sent for translation.
    translate_ms: Option<u64>,
    // The language used for the chunk: the one set in Settings, or Whisper's detection.
    speech_lang: String,
    translated: bool,
    translate_error: Option<String>,
}

// whisper-rs 0.16's `set_abort_callback_safe` casts its boxed closure back to the closure's
// own type, so any closure that captures state reads unrelated memory as its result and
// aborts at random (the encoder then fails with -6). The raw callback with a pointer to
// the session's cancel flag avoids that.
unsafe extern "C" fn abort_when_cancelled(data: *mut c_void) -> bool {
    unsafe { (*(data as *const AtomicBool)).load(Ordering::Relaxed) }
}

// Returns a cut position near the end of `window` that falls on the quietest 50 ms frame
// in the last few seconds, so the next chunk starts in a pause rather than mid-word.
fn quietest_cut(window: &[f32]) -> usize {
    let search = CUT_SEARCH_SECS * SAMPLE_RATE;
    if window.len() <= search + ENERGY_FRAME {
        return window.len();
    }
    let from = window.len() - search;
    let mut best = window.len();
    let mut best_energy = f32::MAX;
    let mut pos = from;
    while pos + ENERGY_FRAME <= window.len() {
        let energy: f32 = window[pos..pos + ENERGY_FRAME].iter().map(|s| s * s).sum();
        if energy < best_energy {
            best_energy = energy;
            best = pos + ENERGY_FRAME / 2;
        }
        pos += ENERGY_FRAME;
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_of_chunk_times() {
        assert_eq!(median_ms(&[]), None);
        assert_eq!(median_ms(&[1200]), Some(1200));
        assert_eq!(median_ms(&[3000, 1000]), Some(2000));
        // One unusually fast or slow chunk does not move it.
        assert_eq!(median_ms(&[16_000, 7_500, 21_000, 16_500, 36_000]), Some(16_500));
    }

    #[test]
    fn keeps_only_the_last_chunk_times() {
        let mut times = Vec::new();
        for ms in 1..=PACE_SAMPLES as u64 + 3 {
            push_recent(&mut times, ms);
        }
        assert_eq!(times.len(), PACE_SAMPLES);
        assert_eq!(times.first(), Some(&4));
        assert_eq!(times.last(), Some(&(PACE_SAMPLES as u64 + 3)));
    }
}
