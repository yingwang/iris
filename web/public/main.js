/**
 * iris — browser entry.
 *
 * Milestones wired so far:
 *   M1 text chat streaming over WebSocket
 *   M3 voice input: MediaRecorder → 16 kHz WAV → server whisper.cpp
 *
 * Not yet: Live2D avatar, Piper TTS playback, MediaPipe tracking.
 */

import { blobToBase64 } from "/audio.js";
import { AvatarStage } from "/stage.js";

const statusEl = document.getElementById("status");
const transcriptEl = document.getElementById("transcript");
const form = document.getElementById("compose");
const input = document.getElementById("input");
const micBtn = document.getElementById("mic");
const cameraBtn = document.getElementById("camera");
const langSel = document.getElementById("lang");
const personaSel = document.getElementById("persona");
const rateSel = document.getElementById("rate");
const modelSel = document.getElementById("model");
const selfView = document.getElementById("self-view");
const avatarCanvas = document.getElementById("avatar");
const faceDebugEl = document.getElementById("face-debug");

// --- persisted dropdown preferences ----------------------------------
//
// STT language, companion persona (her / him), and speaking speed all
// live in localStorage so the choice survives reloads. The values get
// pushed to the server on connect and any time they change.

const LANG_STORAGE_KEY = "iris.sttLanguage";
const PRESET_STORAGE_KEY = "iris.voicePreset";
const RATE_STORAGE_KEY = "iris.ttsRate";
const MODEL_STORAGE_KEY = "iris.claudeModel";

// Preset metadata lookup table, populated from /api/config on boot.
// Shape: { "female-xiaoxiao": { gender, label, avatarUrl }, ... }
const presetInfo = {};
// Fallback avatar URLs per gender, overridden by server-side
// IRIS_AVATAR_*_URL env vars. Populated in populatePresetDropdown.
const defaultAvatarUrls = { female: null, male: null };
let committedPresetId = null;

const savedLang = localStorage.getItem(LANG_STORAGE_KEY);
if (savedLang && ["auto", "en", "zh"].includes(savedLang)) {
  langSel.value = savedLang;
}
langSel.addEventListener("change", () => {
  localStorage.setItem(LANG_STORAGE_KEY, langSel.value);
});

/**
 * Fetch the list of voice presets from the server and build the
 * persona dropdown. Presets are grouped into optgroups by gender.
 * Restores the previously-saved selection if it's still in the list,
 * otherwise uses the server default.
 */
async function populatePresetDropdown() {
  let data;
  try {
    const r = await fetch("/api/config", {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!r.ok) throw new Error(String(r.status));
    data = await r.json();
  } catch (err) {
    console.warn("failed to load presets:", err);
    return false;
  }
  const presets = data.presets || [];
  const groups = { female: [], male: [] };
  for (const p of presets) {
    presetInfo[p.id] = {
      gender: p.gender,
      label: p.label,
      avatarUrl: p.avatarUrl || null,
    };
    (groups[p.gender] || (groups.other = [])).push(p);
  }
  // Cache the server's avatar URL overrides so initAvatar and any
  // preset swap can fall back to them when the preset itself
  // doesn't specify one.
  defaultAvatarUrls.female = data.avatarFemaleUrl || null;
  defaultAvatarUrls.male = data.avatarMaleUrl || null;
  personaSel.innerHTML = "";
  for (const [gender, label] of [["female", "女声"], ["male", "男声"]]) {
    if (!groups[gender]?.length) continue;
    const group = document.createElement("optgroup");
    group.label = label;
    for (const p of groups[gender]) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label;
      group.appendChild(opt);
    }
    personaSel.appendChild(group);
  }

  // Restore saved preset if it's still valid; otherwise migrate
  // legacy "female"/"male" values or fall back to server default.
  const saved = localStorage.getItem(PRESET_STORAGE_KEY);
  if (saved && presetInfo[saved]) {
    personaSel.value = saved;
  } else {
    const fallback =
      saved === "male" ? "male-yunxi" :
      saved === "female" ? "female-xiaoxiao" :
      data.defaultPreset;
    if (fallback && presetInfo[fallback]) {
      personaSel.value = fallback;
      localStorage.setItem(PRESET_STORAGE_KEY, fallback);
    }
  }
  return true;
}

personaSel.addEventListener("change", async () => {
  const requestedPreset = personaSel.value;
  const previousPreset = committedPresetId;
  personaSel.disabled = true;
  const changed = await rebuildStageForPreset(requestedPreset);
  personaSel.disabled = false;
  if (!changed && previousPreset && presetInfo[previousPreset]) {
    // Keep voice and avatar selection in lockstep if the new model
    // cannot load. AvatarStage retains the previous visible model.
    personaSel.value = previousPreset;
    localStorage.setItem(PRESET_STORAGE_KEY, previousPreset);
    pushConfig();
    return;
  }
  committedPresetId = requestedPreset;
  localStorage.setItem(PRESET_STORAGE_KEY, requestedPreset);
  pushConfig();
});

// Accept any previously stored rate only if it still matches one of
// the dropdown options — otherwise fall back to the default (Normal
// = 1.0x). This migrates users who had the old "+20" Normal saved.
const savedRate = localStorage.getItem(RATE_STORAGE_KEY);
if (savedRate != null) {
  const options = Array.from(rateSel.options).map((o) => o.value);
  if (options.includes(savedRate)) {
    rateSel.value = savedRate;
  } else {
    localStorage.removeItem(RATE_STORAGE_KEY);
  }
}
rateSel.addEventListener("change", () => {
  localStorage.setItem(RATE_STORAGE_KEY, rateSel.value);
  pushConfig();
});

// Model selector (Sonnet / Opus / Haiku). Changing the model
// resets the Claude session server-side because the system prompt
// has to be re-baked for the new model — conversation history is
// lost, and there's no way around that without API key auth.
const savedModel = localStorage.getItem(MODEL_STORAGE_KEY);
if (savedModel && ["sonnet", "opus", "haiku"].includes(savedModel)) {
  modelSel.value = savedModel;
}
modelSel.addEventListener("change", () => {
  localStorage.setItem(MODEL_STORAGE_KEY, modelSel.value);
  pushConfig();
});

function pushConfig() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: "config",
      preset: personaSel.value,
      rate: Number(rateSel.value),
      model: modelSel.value,
    })
  );
}

// --- WebSocket ----------------------------------------------------------

let ws;
let currentAssistantBubble = null;
let reconnectTimer = null;
let socketGeneration = 0;
let shuttingDown = false;

async function connect() {
  if (shuttingDown) return;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const generation = ++socketGeneration;
  statusEl.textContent = "connecting…";
  try {
    // The server rotates its HttpOnly websocket token on restart.
    // Refresh it before every handshake so reconnects recover without
    // exposing the token to JavaScript.
    if (Object.keys(presetInfo).length === 0) {
      if (!(await populatePresetDropdown())) throw new Error("config unavailable");
    } else {
      const response = await fetch("/api/config", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error(`config ${response.status}`);
    }
  } catch (err) {
    if (generation !== socketGeneration || shuttingDown) return;
    statusEl.textContent = "server unavailable — reconnecting…";
    reconnectTimer = setTimeout(connect, 1500);
    return;
  }
  if (generation !== socketGeneration || shuttingDown) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${proto}://${location.host}/ws`);
  ws = socket;

  socket.addEventListener("open", () => {
    if (generation !== socketGeneration || socket !== ws) return;
    statusEl.textContent = "connected · ready";
    // Push current voice prefs so the server uses them from the
    // very first turn instead of the defaults.
    pushConfig();
  });

  socket.addEventListener("close", (event) => {
    if (generation !== socketGeneration || socket !== ws) return;
    ws = null;
    cancelTtsPlayback({ notifyServer: false, markBubble: true });
    if (event.code === 4001) {
      statusEl.textContent = "opened in another tab — reload to reconnect";
      return;
    }
    statusEl.textContent = "disconnected — reconnecting…";
    if (!shuttingDown) reconnectTimer = setTimeout(connect, 1500);
  });

  socket.addEventListener("error", () => {
    if (generation !== socketGeneration || socket !== ws) return;
    statusEl.textContent = "socket error";
  });

  socket.addEventListener("message", (ev) => {
    if (generation !== socketGeneration || socket !== ws) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case "stt_started":
      statusEl.textContent = "transcribing…";
      break;
    case "stt_result":
      appendBubble("user", msg.text);
      statusEl.textContent = "thinking…";
      break;
    case "stt_empty":
      // Leave a faint trace in the transcript so the user knows
      // their utterance was captured but couldn't be transcribed,
      // rather than wondering whether the mic is broken. Short
      // utterances and noisy clips are the usual culprits.
      statusEl.textContent = "couldn't hear you — try again";
      appendEmptyBubble();
      break;
    case "assistant_chunk":
      ttsSuppressed = false;
      if (!currentAssistantBubble) currentAssistantBubble = appendBubble("assistant", "");
      currentAssistantBubble.textContent += msg.text;
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
      break;
    case "assistant_end":
      currentAssistantBubble = null;
      statusEl.textContent = "ready";
      break;
    case "tts_audio":
      if (!ttsSuppressed) enqueueTtsAudio(msg.data);
      break;
    case "avatar_expression":
      avatarStage?.setMood(msg.name);
      break;
    case "interrupted":
      // Server confirmed it aborted the turn. Our local interrupt
      // handler already cleared the queue; here we also leave a
      // subtle trace in the transcript so the user can see that
      // the reply was cut off rather than iris just forgetting.
      statusEl.textContent = "interrupted";
      if (currentAssistantBubble) {
        currentAssistantBubble.classList.add("interrupted");
        currentAssistantBubble = null;
      }
      ttsSuppressed = true;
      break;
    case "error":
      appendBubble("assistant", `⚠️ ${msg.message}`);
      currentAssistantBubble = null;
      ttsSuppressed = true;
      statusEl.textContent = `error: ${msg.message}`;
      break;
  }
}

// --- TTS playback queue ------------------------------------------------
//
// Server sends one base64 WAV per spoken sentence. We play them in order
// using a single AudioContext so there's no gap between sentences. The
// first play after a user gesture unlocks audio in most browsers — we
// prime the context on the first pointerdown anywhere.

let audioCtx = null;
const playQueue = [];
let playing = false;
let playbackGeneration = 0;
let pumpPromise = null;
let currentAudioSource = null;
let settleCurrentAudio = null;
let ttsSuppressed = false;

function ensureAudioCtx() {
  if (audioCtx) return audioCtx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  audioCtx = new Ctx();
  return audioCtx;
}

window.addEventListener("pointerdown", () => {
  const ctx = ensureAudioCtx();
  if (ctx.state === "suspended") ctx.resume();
}, { once: false });

async function enqueueTtsAudio(base64) {
  try {
    const bin = atob(base64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    playQueue.push({ generation: playbackGeneration, data: bytes.buffer });
    startPlayPump();
  } catch (err) {
    console.warn("invalid tts payload:", err);
  }
}


// WebAudio playback: reliable. We route through an AnalyserNode so we
// can read RMS for lip-sync. The analyser is shared across sentences
// so the rAF loop keeps running smoothly between queue items.
let ttsAnalyser = null;
let ttsLipSyncRAF = null;

function startLipSyncLoop(generation) {
  if (ttsLipSyncRAF || !ttsAnalyser || !avatarStage) return;
  const data = new Uint8Array(ttsAnalyser.fftSize);
  const loop = () => {
    if (!playing || generation !== playbackGeneration) {
      avatarStage?.setMouthOpen(0);
      ttsLipSyncRAF = null;
      return;
    }
    if (ttsAnalyser) {
      ttsAnalyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      avatarStage.setMouthOpen(Math.min(1, rms * 4.5));
    }
    ttsLipSyncRAF = requestAnimationFrame(loop);
  };
  ttsLipSyncRAF = requestAnimationFrame(loop);
}

async function pumpPlayQueue() {
  const generation = playbackGeneration;
  playing = true;
  ttsSpeaking = true;
  ttsStartedAt = Date.now();
  // Trigger a "speaking" body motion so iris's torso moves while
  // she talks — not just her mouth. Tries a handful of common
  // non-idle groups and falls back to re-triggering Idle.
  try {
    await Promise.resolve(avatarStage?.playSpeakingMotion?.());
  } catch (err) {
    console.warn("speaking motion failed:", err);
  }
  // Pause face tracking while iris is speaking — MediaPipe's
  // inference is ~280 ms on this CPU and fights Live2D / audio
  // decoding for main-thread time. The user isn't looking at their
  // own face during playback anyway, so a gap in the hint is fine.
  if (faceTracker) faceTracker.paused = true;
  // We used to mute the mic here, but the user asked for voice
  // interrupt, so we now leave the VAD running. getUserMedia's
  // built-in echoCancellation handles most of the feedback; the
  // VAD's onSpeechStart handler calls interruptIris() if it fires
  // while playing is true, which stops playback and kicks off a new
  // user turn.

  try {
    const ctx = ensureAudioCtx();
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch {}
    }
    if (!ttsAnalyser) {
      ttsAnalyser = ctx.createAnalyser();
      ttsAnalyser.fftSize = 1024;
      ttsAnalyser.connect(ctx.destination);
    }
    startLipSyncLoop(generation);

    while (generation === playbackGeneration && playQueue.length > 0) {
      const item = playQueue.shift();
      if (!item || item.generation !== generation) continue;
      try {
        const buffer = await ctx.decodeAudioData(item.data.slice(0));
        if (generation !== playbackGeneration) break;
        await playDecodedBuffer(ctx, buffer, generation);
      } catch (err) {
        console.warn("tts decode/play failed:", err);
      }
    }
  } finally {
    if (generation === playbackGeneration) {
      playing = false;
      ttsSpeaking = false;
      avatarStage?.setMouthOpen(0);
      if (faceTracker) faceTracker.paused = false;
    }
  }
}

function startPlayPump() {
  if (pumpPromise || playQueue.length === 0) return;
  pumpPromise = pumpPlayQueue().finally(() => {
    pumpPromise = null;
    if (playQueue.some((item) => item.generation === playbackGeneration)) {
      startPlayPump();
    }
  });
}

function playDecodedBuffer(ctx, buffer, generation) {
  return new Promise((resolve) => {
    const src = ctx.createBufferSource();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (currentAudioSource === src) currentAudioSource = null;
      if (settleCurrentAudio === finish) settleCurrentAudio = null;
      try { src.disconnect(); } catch {}
      resolve();
    };
    src.buffer = buffer;
    src.connect(ttsAnalyser);
    src.onended = finish;
    currentAudioSource = src;
    settleCurrentAudio = finish;
    if (generation !== playbackGeneration) {
      finish();
      return;
    }
    try {
      src.start();
    } catch (err) {
      finish();
      throw err;
    }
  });
}

function appendBubble(role, text) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  el.textContent = text;
  transcriptEl.appendChild(el);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return el;
}

/**
 * A lightweight inline marker for user turns that VAD captured but
 * the STT engine couldn't transcribe. Keeps the user oriented
 * ("mic is working but that clip was too short") without cluttering
 * the transcript with full bubbles.
 */
function appendEmptyBubble() {
  const el = document.createElement("div");
  el.className = "msg stt-empty";
  el.textContent = "(没听清)";
  transcriptEl.appendChild(el);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return el;
}

function sendText(text) {
  const socket = ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  // Typed turns deserve the same facial context as spoken turns —
  // the vision hint is useful whether the user's hands are on the
  // keyboard or not.
  const expression = faceTracker ? faceTracker.snapshot() : null;
  try {
    socket.send(JSON.stringify({ type: "user_text", text, expression }));
  } catch (err) {
    console.warn("text send failed:", err);
    return false;
  }
  appendBubble("user", text);
  statusEl.textContent = "iris is thinking…";
  return true;
}

// --- settings modal ----------------------------------------------------

const settingsModal = document.getElementById("settings-modal");
const settingsStatus = document.getElementById("settings-status");
const personaText = document.getElementById("persona-text");
const memoryText = document.getElementById("memory-text");
const sessionIdView = document.getElementById("session-id-view");

function setSettingsStatus(text, kind = "") {
  settingsStatus.textContent = text;
  settingsStatus.className = kind;
  if (text) setTimeout(() => {
    if (settingsStatus.textContent === text) {
      settingsStatus.textContent = "";
      settingsStatus.className = "";
    }
  }, 3000);
}

async function openSettings() {
  settingsModal.hidden = false;
  settingsStatus.textContent = "loading…";
  try {
    const r = await fetch("/api/config");
    if (!r.ok) throw new Error(`config ${r.status}`);
    const data = await r.json();
    personaText.value = data.persona || "";
    memoryText.value = data.memory || "";
    sessionIdView.textContent = data.sessionId || "—";
    setSettingsStatus("");
  } catch (err) {
    setSettingsStatus(`failed to load: ${err.message}`, "err");
  }
}

function closeSettings() {
  settingsModal.hidden = true;
}

document.getElementById("settings-btn").addEventListener("click", openSettings);
document.getElementById("settings-close").addEventListener("click", closeSettings);
document.querySelector(".settings-backdrop").addEventListener("click", closeSettings);

async function saveField(kind, value) {
  setSettingsStatus("saving…");
  try {
    const r = await fetch(`/api/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: value }),
    });
    if (!r.ok) throw new Error(`${kind} ${r.status}`);
    setSettingsStatus(`${kind} saved`, "ok");
    return true;
  } catch (err) {
    setSettingsStatus(`save failed: ${err.message}`, "err");
    return false;
  }
}

document.getElementById("persona-save").addEventListener("click", () => {
  saveField("persona", personaText.value);
});
document.getElementById("memory-save").addEventListener("click", () => {
  saveField("memory", memoryText.value);
});

document.getElementById("persona-reset").addEventListener("click", async () => {
  if (!confirm("Restore the default persona? Your current persona will be lost.")) return;
  const saved = await saveField("persona", ""); // empty -> server falls back to default
  if (saved) await openSettings(); // reload only after a confirmed save
});
document.getElementById("memory-clear").addEventListener("click", async () => {
  if (!confirm("Clear all memory? I will forget everything stored in memory.md.")) return;
  const saved = await saveField("memory", "");
  if (saved) memoryText.value = "";
});
document.getElementById("session-reset").addEventListener("click", async () => {
  if (!confirm("Start a fresh conversation? The old session is kept on disk but I won't see it.")) return;
  setSettingsStatus("resetting…");
  try {
    const r = await fetch("/api/session/reset", { method: "POST" });
    if (!r.ok) throw new Error(`session ${r.status}`);
    const data = await r.json();
    sessionIdView.textContent = data.sessionId;
    setSettingsStatus("new session started", "ok");
  } catch (err) {
    setSettingsStatus(`reset failed: ${err.message}`, "err");
  }
});

async function sendAudio(wavBlob) {
  const socket = ws;
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    statusEl.textContent = "audio not sent · reconnecting";
    return false;
  }
  if (!wavBlob || wavBlob.size < 200) {
    statusEl.textContent = "recording too short";
    return;
  }
  const data = await blobToBase64(wavBlob);
  // Respect the language selector: "auto" lets whisper decide (with
  // our en/zh post-validation), "en" / "zh" force the language on
  // the server so we can route to a language-specific model and
  // skip the retry dance.
  const language = langSel.value || "auto";
  const expression = faceTracker ? faceTracker.snapshot() : null;
  statusEl.textContent = "uploading audio…";
  // Base64 conversion is asynchronous. The socket may have closed or
  // been replaced by a reconnect while it was running.
  if (socket !== ws || socket.readyState !== WebSocket.OPEN) {
    statusEl.textContent = "audio not sent · connection changed";
    return false;
  }
  try {
    socket.send(
      JSON.stringify({ type: "user_audio", data, language, expression })
    );
    return true;
  } catch (err) {
    console.warn("audio send failed:", err);
    statusEl.textContent = "audio not sent · reconnecting";
    return false;
  }
}

// --- form submit --------------------------------------------------------

form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  if (sendText(text)) {
    input.value = "";
  } else {
    // Keep the typed message in the composer so a disconnect never
    // silently discards it. The user can submit again after reconnect.
    statusEl.textContent = "not sent · waiting for connection";
    input.focus();
  }
});

// --- continuous voice chat (Silero VAD) ---------------------------------

let vadRecorder = null;
let faceTracker = null;
let avatarStage = null;
let ttsSpeaking = false;

// When did the current TTS playback start? Used to gate the interrupt
// grace period so tiny echoes in the first second of iris talking
// don't barge-in and kill the turn.
let ttsStartedAt = 0;
const INTERRUPT_GRACE_MS = 1000;
// Set to true when onSpeechStart decides this segment is echo and
// should be ignored. onSpeechEnd then drops the clip instead of
// shipping it to whisper as a bogus user turn.
let dropCurrentSegment = false;
let voiceGeneration = 0;
let voiceInitPromise = null;
let pendingVadRecorder = null;

function setMicUi(state, detail = "") {
  const enabled = state === "on" || state === "recording";
  micBtn.disabled = state === "starting";
  micBtn.classList.toggle("recording", state === "recording");
  micBtn.classList.toggle("muted", state === "off" || state === "error");
  micBtn.setAttribute("aria-pressed", String(enabled));
  if (state === "starting") {
    micBtn.textContent = "starting…";
    micBtn.title = "Requesting microphone access";
    micBtn.setAttribute("aria-label", micBtn.title);
  } else if (enabled) {
    micBtn.textContent = state === "recording" ? "listening…" : "mic on";
    micBtn.title = "Disable microphone and voice activity detection";
    micBtn.setAttribute("aria-label", micBtn.title);
  } else {
    micBtn.textContent = state === "error" ? "retry mic" : "mic off";
    micBtn.title = state === "error"
      ? `Retry microphone${detail ? `: ${detail}` : ""}`
      : "Enable microphone and voice activity detection";
    micBtn.setAttribute("aria-label", micBtn.title);
  }
}

async function initVoice() {
  if (vadRecorder) return true;
  if (voiceInitPromise) return voiceInitPromise;
  const generation = ++voiceGeneration;
  setMicUi("starting");
  const task = (async () => {
    let recorder = null;
    try {
      const { VADRecorder } = await import("/vad.js");
      if (generation !== voiceGeneration) return false;
      recorder = new VADRecorder({
      onSpeechStart: () => {
        // If iris is in the middle of speaking, treat as a possible
        // interrupt — but only after a grace window. The first ~1 s
        // of her speech has the highest echo leak through the
        // built-in cancellation, and a stray fragment would otherwise
        // instantly kill the turn. When we decide it's echo we set
        // dropCurrentSegment so the matching onSpeechEnd throws the
        // captured audio away instead of uploading it.
        if (playing) {
          const sinceStart = Date.now() - ttsStartedAt;
          if (sinceStart < INTERRUPT_GRACE_MS) {
            dropCurrentSegment = true;
            return;
          }
          interruptIris();
        }
        dropCurrentSegment = false;
        statusEl.textContent = "listening…";
        setMicUi("recording");
      },
      onSpeechEnd: async (wavBlob) => {
        if (dropCurrentSegment) {
          dropCurrentSegment = false;
          return;
        }
        setMicUi("on");
        statusEl.textContent = "transcribing…";
        await sendAudio(wavBlob);
      },
      onMisfire: () => {
        dropCurrentSegment = false;
        setMicUi("on");
        statusEl.textContent = "ready";
      },
      });
      pendingVadRecorder = recorder;
      await recorder.start();
      if (generation !== voiceGeneration) {
        recorder.stop();
        return false;
      }
      pendingVadRecorder = null;
      vadRecorder = recorder;
      setMicUi("on");
      statusEl.textContent = "listening for you · just talk";
      return true;
    } catch (err) {
      recorder?.stop();
      if (pendingVadRecorder === recorder) pendingVadRecorder = null;
      if (generation === voiceGeneration) {
        console.error(err);
        const detail = err.message || err.name || "unavailable";
        setMicUi("error", detail);
        statusEl.textContent = `mic error: ${detail} · click retry`;
      }
      return false;
    }
  })();
  voiceInitPromise = task;
  try {
    return await task;
  } finally {
    if (voiceInitPromise === task) voiceInitPromise = null;
  }
}

function stopVoice({ updateUi = true } = {}) {
  voiceGeneration++;
  dropCurrentSegment = false;
  const recorders = new Set([vadRecorder, pendingVadRecorder]);
  vadRecorder = null;
  pendingVadRecorder = null;
  for (const recorder of recorders) {
    try { recorder?.stop(); } catch {}
  }
  if (updateUi) {
    setMicUi("off");
    statusEl.textContent = "microphone off";
  }
}

/**
 * Hard-stop iris mid-sentence. Called when the user starts talking over
 * her. Kills the live audio source, clears any queued chunks, tells the
 * server to abort the Claude subprocess and skip further TTS, and fires
 * the mouth back to resting.
 */
function interruptIris() {
  cancelTtsPlayback({ notifyServer: true, markBubble: true });
}

function cancelTtsPlayback({ notifyServer = false, markBubble = false } = {}) {
  playbackGeneration++;
  ttsSuppressed = true;
  playQueue.length = 0;
  playing = false;
  ttsSpeaking = false;
  if (ttsLipSyncRAF) cancelAnimationFrame(ttsLipSyncRAF);
  ttsLipSyncRAF = null;
  const source = currentAudioSource;
  const settle = settleCurrentAudio;
  currentAudioSource = null;
  settleCurrentAudio = null;
  try {
    if (source) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
  } catch {}
  // Always settle the playback Promise even after onended is removed.
  // This lets the old pump exit and a newer generation begin.
  settle?.();
  // The server will suppress assistant_end for the interrupted turn,
  // so if we don't reset the bubble pointer here the next reply's
  // chunks would keep appending to the stopped bubble.
  if (markBubble && currentAssistantBubble) {
    currentAssistantBubble.classList.add("interrupted");
  }
  currentAssistantBubble = null;
  avatarStage?.setMouthOpen(0);
  if (faceTracker) faceTracker.paused = false;
  if (notifyServer && ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: "interrupt" })); } catch {}
  }
}

// Microphone access is opt-in and independently reversible.
micBtn.addEventListener("click", async (ev) => {
  ev.preventDefault();
  if (vadRecorder || pendingVadRecorder) {
    stopVoice();
  } else {
    await initVoice();
  }
});

// --- webcam + face tracking ---------------------------------------------

let faceStream = null;
let pendingFaceTracker = null;
let faceGeneration = 0;
let faceInitPromise = null;
const faceIntervals = new Set();

function setCameraUi(state, detail = "") {
  const enabled = state === "on";
  cameraBtn.disabled = state === "starting";
  cameraBtn.setAttribute("aria-pressed", String(enabled));
  if (state === "starting") {
    cameraBtn.textContent = "starting…";
    cameraBtn.title = "Requesting camera and loading face tracking";
  } else if (enabled) {
    cameraBtn.textContent = "camera on";
    cameraBtn.title = "Disable camera and face tracking";
  } else {
    cameraBtn.textContent = state === "error" ? "retry camera" : "camera off";
    cameraBtn.title = state === "error"
      ? `Retry camera${detail ? `: ${detail}` : ""}`
      : "Enable camera and face tracking";
  }
  cameraBtn.setAttribute("aria-label", cameraBtn.title);
}

async function initFace() {
  if (faceTracker) return true;
  if (faceInitPromise) return faceInitPromise;
  const generation = ++faceGeneration;
  setCameraUi("starting");
  const task = (async () => {
    let localStream = null;
    let localTracker = null;
    try {
      const { FaceTracker } = await import("/face.js");
      if (generation !== faceGeneration) return false;
      localStream = await navigator.mediaDevices.getUserMedia({
        video: { width: 480, height: 360 },
        audio: false,
      });
      if (generation !== faceGeneration) {
        stopTracks(localStream);
        return false;
      }
      faceStream = localStream;
      selfView.srcObject = localStream;
      selfView.hidden = false;
      await waitForVideo(selfView);
      if (generation !== faceGeneration) return false;
      localTracker = new FaceTracker(selfView);
      pendingFaceTracker = localTracker;
      faceDebugEl.textContent = "face: loading mediapipe…";
      await localTracker.start();
      if (generation !== faceGeneration) return false;
      pendingFaceTracker = null;
      faceTracker = localTracker;
      faceDebugEl.textContent = "face: running";
      setCameraUi("on");
    // The tracker is used PURELY as input to Claude — we no longer
    // mirror the user's expression onto the avatar, because then
    // Iris would just be a copy of your face. She keeps her own
    // idle expression + lip sync when she speaks. The debug overlay
    // still shows the live snapshot so you can tell tracking works.
    faceIntervals.add(setInterval(() => {
      if (!faceTracker) return;
      const snap = faceTracker.snapshot();
      faceDebugEl.textContent =
        `face: ${snap.label} · smile ${snap.smile.toFixed(2)}` +
        ` browUp ${snap.browUp.toFixed(2)} eyes ${snap.eyesClosed.toFixed(2)}` +
        (snap.looking ? "" : " · NO FACE");
    }, 250));

    // Eye-contact loop — poll the face snapshot's head position
    // (normalized 0..1 from MediaPipe landmark 1, the nose tip)
    // and drive Live2D's focus() so iris's eyes + head tilt
    // follow the user's face around the self-view. We mirror x
    // because the video is mirrored with CSS scaleX(-1). Runs at
    // 8 Hz — more than enough for natural "tracking" feel and
    // cheap since the snapshot is a plain object read.
    faceIntervals.add(setInterval(() => {
      if (!faceTracker || !avatarStage?.app) return;
      const snap = faceTracker.snapshot();
      if (!snap.looking) return;
      const screen = avatarStage.app.renderer.screen;
      // The preview is mirrored with CSS, so mirror MediaPipe's raw
      // camera x coordinate before mapping it to the avatar canvas.
      const fx = (1 - snap.headX) * screen.width;
      const fy = snap.headY * screen.height;
      avatarStage.setFocus(fx, fy);
    }, 125));

    // Leave-and-return detection. Uses hysteresis on *fresh*
    // inferences only: we track snap.seq so one MediaPipe result
    // can't get counted multiple times just because the poll loop
    // runs faster than the inference loop. The face tracker only
    // produces a new reading every ~2 s, so we need 2 consecutive
    // fresh "away" readings (4 s of real evidence) before we tell
    // iris the user has left.
    let awayScore = 0;
    let presentScore = 0;
    let committedState = null; // "present" | "away" | null
    let lastSeenSeq = -1;
    const THRESHOLD = 2; // 2 fresh inferences of agreement to commit
    faceIntervals.add(setInterval(() => {
      if (!faceTracker || !ws || ws.readyState !== WebSocket.OPEN) return;
      const snap = faceTracker.snapshot();
      // Only act on fresh inferences — otherwise we'd count the
      // same result (~every 2 s) as N identical poll ticks and
      // commit instantly on one false negative.
      if (snap.seq === lastSeenSeq) return;
      lastSeenSeq = snap.seq;
      const looking = snap.looking === true;
      if (looking) {
        presentScore = Math.min(THRESHOLD, presentScore + 1);
        awayScore = Math.max(0, awayScore - 1);
      } else {
        awayScore = Math.min(THRESHOLD, awayScore + 1);
        presentScore = Math.max(0, presentScore - 1);
      }
      let newState = committedState;
      if (presentScore >= THRESHOLD) newState = "present";
      else if (awayScore >= THRESHOLD) newState = "away";
      if (newState === committedState) return;
      const prev = committedState;
      committedState = newState;
      // First commit is just the baseline — don't ping iris on the
      // initial "oh you have a face" detection.
      if (prev === null) return;
      const event = newState === "away" ? "left" : "returned";
      console.log(`[face-transition] ${prev} → ${newState} (${event})`);
      try { ws.send(JSON.stringify({ type: "face_transition", event })); } catch {}
    }, 600));
      return true;
    } catch (err) {
      const isCurrent = generation === faceGeneration;
      console.error("face tracking unavailable:", err);
      localTracker?.stop();
      stopTracks(localStream);
      if (isCurrent) {
        clearFaceResources();
        const detail = err.message || err.name || "unavailable";
        faceDebugEl.textContent = `face: failed · ${detail}`;
        setCameraUi("error", detail);
      }
      return false;
    }
  })();
  faceInitPromise = task;
  try {
    return await task;
  } finally {
    if (faceInitPromise === task) faceInitPromise = null;
  }
}

function clearFaceResources() {
  for (const id of faceIntervals) clearInterval(id);
  faceIntervals.clear();
  const trackers = new Set([faceTracker, pendingFaceTracker]);
  faceTracker = null;
  pendingFaceTracker = null;
  for (const tracker of trackers) {
    try { tracker?.stop(); } catch {}
  }
  stopTracks(faceStream);
  faceStream = null;
  try { selfView.pause(); } catch {}
  selfView.srcObject = null;
  selfView.hidden = true;
}

function stopFace({ updateUi = true } = {}) {
  faceGeneration++;
  clearFaceResources();
  if (updateUi) {
    faceDebugEl.textContent = "camera off";
    setCameraUi("off");
  }
}

function stopTracks(stream) {
  try {
    for (const track of stream?.getTracks?.() || []) track.stop();
  } catch {}
}

function waitForVideo(video) {
  if (video.readyState >= 2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("camera preview timed out")), 8000);
    const onLoaded = () => finish();
    const onError = () => finish(new Error("camera preview failed"));
    const finish = (err) => {
      clearTimeout(timeout);
      video.removeEventListener("loadeddata", onLoaded);
      video.removeEventListener("error", onError);
      err ? reject(err) : resolve();
    };
    video.addEventListener("loadeddata", onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
  });
}

cameraBtn.addEventListener("click", async () => {
  if (faceTracker || faceStream || pendingFaceTracker) {
    stopFace();
  } else {
    await initFace();
  }
});

/**
 * Build (or rebuild) the AvatarStage for the given preset. On the
 * very first call this constructs the stage from scratch; on
 * subsequent calls it swaps the Live2D model in place via setPersona
 * so we keep the existing PIXI context and avoid a flash of black.
 */
async function rebuildStageForPreset(presetId) {
  const info = presetInfo[presetId] || {};
  const gender = info.gender || "female";
  const modelUrl = info.avatarUrl || defaultAvatarUrls[gender] || null;
  if (avatarStage) {
    try {
      const changed = await avatarStage.setPersona(gender, modelUrl, presetId);
      if (changed) {
        committedPresetId = presetId;
        statusEl.textContent = "avatar ready";
      }
      return changed;
    } catch (err) {
      console.warn("setPersona failed:", err);
      statusEl.textContent = "avatar change failed — keeping previous avatar";
      return false;
    }
  }
  let nextStage = null;
  try {
    nextStage = new AvatarStage(avatarCanvas, {
      persona: gender,
      modelUrl,
      modelKey: presetId,
      modelOverrides: {
        female: defaultAvatarUrls.female || undefined,
        male: defaultAvatarUrls.male || undefined,
      },
    });
    await nextStage.init();
    avatarStage = nextStage;
    committedPresetId = presetId;
    statusEl.textContent = "avatar ready · mic and camera are opt-in";
    return true;
  } catch (err) {
    nextStage?.destroy();
    console.error("avatar init failed:", err);
    statusEl.textContent = "avatar failed to load — text still works";
    return false;
  }
}

async function initAvatar() {
  await rebuildStageForPreset(personaSel.value);
}

// --- boot ---------------------------------------------------------------

// Populate the voice preset dropdown first — initAvatar() and the
// WebSocket config push both depend on having the preset metadata
// loaded. Once that's done, kick off the rest of the boot in
// parallel.
await populatePresetDropdown();

connect();
initAvatar();

window.addEventListener("pagehide", (event) => {
  shuttingDown = true;
  socketGeneration++;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  try { ws?.close(1000, "page hidden"); } catch {}
  ws = null;
  cancelTtsPlayback({ notifyServer: false, markBubble: true });
  stopVoice({ updateUi: false });
  stopFace({ updateUi: false });
  if (!event.persisted) {
    avatarStage?.destroy();
    avatarStage = null;
    audioCtx?.close?.().catch?.(() => {});
    audioCtx = null;
  }
});

window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  shuttingDown = false;
  setMicUi("off");
  setCameraUi("off");
  connect();
});
