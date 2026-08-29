/**
 * Continuous voice-activity-detection recorder using Silero VAD.
 *
 * Wraps @ricky0123/vad-web (loaded from esm.sh — no npm needed) so iris
 * can feel like a real video call: you just talk, it notices you
 * started, waits for you to finish, and ships the captured audio.
 *
 * Callbacks:
 *   onSpeechStart()            user started talking
 *   onSpeechEnd(wavBlob)       user stopped talking; blob is 16 kHz mono WAV
 *   onMisfire()                VAD started but was too short — ignored
 *   onVolume(level 0..1)       for mouth-open amplitude animation later
 *
 * While iris is speaking (TTS playing), call pause() to stop the mic
 * and prevent iris hearing herself; resume() when the playback queue
 * drains. getUserMedia's built-in echoCancellation helps but isn't
 * enough on its own.
 */

const VAD_MODULE_URL = "https://esm.sh/@ricky0123/vad-web@0.0.24";
let micVadModulePromise = null;

async function loadMicVAD() {
  if (!micVadModulePromise) {
    micVadModulePromise = import(VAD_MODULE_URL).catch((err) => {
      // A transient CDN failure must not poison every later retry.
      micVadModulePromise = null;
      throw err;
    });
  }
  const mod = await micVadModulePromise;
  if (typeof mod.MicVAD?.new !== "function") {
    throw new Error("voice detector module is unavailable");
  }
  return mod.MicVAD;
}

const TARGET_SR = 16000;

export class VADRecorder {
  constructor({ onSpeechStart, onSpeechEnd, onMisfire, onVolume } = {}) {
    this.onSpeechStart = onSpeechStart ?? (() => {});
    this.onSpeechEnd = onSpeechEnd ?? (() => {});
    this.onMisfire = onMisfire ?? (() => {});
    this.onVolume = onVolume ?? (() => {});
    this.vad = null;
    this.paused = false;
    this.generation = 0;
  }

  async start() {
    const generation = ++this.generation;
    const MicVAD = await loadMicVAD();
    const vad = await MicVAD.new({
      // Silero params tuned for a live video-call feel that doesn't
      // get tripped by background noise or TTS echo. Bumping
      // positiveSpeechThreshold and minSpeechFrames makes false
      // interruptions much rarer; a small cough or the last syllable
      // of iris's own sentence leaking through echo cancellation no
      // longer counts as "the user just started talking".
      positiveSpeechThreshold: 0.78,
      negativeSpeechThreshold: 0.5,
      // Was 8 frames (~240 ms) — too strict. 3 frames (~90 ms) is
      // low enough to catch 2-character Chinese affirmations like
      // "你好" / "谢谢" spoken quickly, while positiveSpeechThreshold
      // 0.78 keeps false triggers down.
      minSpeechFrames: 3,
      // Bumped from 8 → 16 frames (~480 ms of lead-in). Short clips
      // benefit most from extra pre-roll because whisper / paraformer
      // need context to lock on; without enough lead-in a 2-character
      // utterance transcribes as empty.
      preSpeechPadFrames: 16,
      redemptionFrames: 8, // ~240 ms of silence ends the utterance

      onSpeechStart: () => {
        if (this.paused) return;
        this.onSpeechStart();
      },
      onSpeechEnd: (audio) => {
        if (this.paused) return;
        // audio is Float32Array, already 16 kHz mono
        const wav = encodeWav(audio, TARGET_SR);
        this.onSpeechEnd(wav);
      },
      onVADMisfire: () => {
        if (this.paused) return;
        this.onMisfire();
      },
      onFrameProcessed: (probs) => {
        if (this.paused) return;
        this.onVolume(probs.isSpeech ?? 0);
      },
    });
    if (generation !== this.generation) {
      destroyVad(vad);
      return;
    }
    this.vad = vad;
    await Promise.resolve(vad.start());
  }

  pause() {
    if (!this.vad || this.paused) return;
    this.paused = true;
    this.vad.pause();
  }

  resume() {
    if (!this.vad || !this.paused) return;
    this.paused = false;
    this.vad.start();
  }

  stop() {
    this.generation++;
    const vad = this.vad;
    this.vad = null;
    this.paused = false;
    destroyVad(vad);
  }
}

function destroyVad(vad) {
  if (!vad) return;
  try { vad.pause?.(); } catch {}
  try {
    const stream = vad.stream || vad._stream;
    for (const track of stream?.getTracks?.() || []) track.stop();
  } catch {}
  try { vad.destroy?.(); } catch {}
}

function encodeWav(samples, sampleRate) {
  const bytesPerSample = 2;
  const blockAlign = bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([view], { type: "audio/wav" });
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}
