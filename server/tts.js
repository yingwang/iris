/**
 * Text-to-speech via Microsoft Edge's neural voices (edge-tts).
 *
 * edge-tts is a Python CLI (`pip install edge-tts`) that talks to the
 * same Azure TTS backend Microsoft Edge uses for Read Aloud. It's free
 * (no API key), needs a network connection, and the voices are an
 * order of magnitude more natural than macOS `say` — especially for
 * Chinese, where it replaces Tingting with XiaoxiaoNeural.
 *
 * Install:
 *   pip install edge-tts
 *
 * Override defaults via env vars:
 *   IRIS_VOICE_EN  (default en-US-AvaNeural)
 *   IRIS_VOICE_ZH  (default zh-CN-XiaoxiaoNeural)
 *   IRIS_TTS_BIN   (default resolved from ~/Library/Python or PATH)
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

/**
 * Voice presets — the public vocabulary of picks the UI exposes.
 * Each preset pairs an English voice with a Chinese voice and carries
 * a gender tag so the browser can decide which Live2D avatar to load.
 *
 * The Chinese voices are the interesting axis — English stays on a
 * single "natural conversational" neural voice per gender because
 * varying it adds noise without meaningfully changing the character.
 *
 * IDs are stable, so they're safe to persist in localStorage.
 */
//
// Only voices verified to exist in `edge-tts --list-voices`. Earlier
// iterations had guessed names (Xiaohan, Xiaomo, Yunze, Zhiwei) that
// silently fail — the browser hears nothing when those presets are
// picked. The set below is the full mainland + regional Mandarin
// catalogue as of edge-tts 6.x; if Microsoft adds more later we can
// drop them in.
export const VOICE_PRESETS = {
  // Female presets. Only two mainland neural voices ship (Xiaoxiao
  // and Xiaoyi); we add a Taiwan voice for regional flavor.
  "female-xiaoxiao": {
    gender: "female",
    label: "她 · 温柔",
    en: "en-US-AvaNeural",
    zh: "zh-CN-XiaoxiaoNeural",
  },
  "female-xiaoyi": {
    gender: "female",
    label: "她 · 活泼",
    en: "en-US-AvaNeural",
    zh: "zh-CN-XiaoyiNeural",
  },
  "female-hsiaoyu": {
    gender: "female",
    label: "她 · 温润 (台)",
    en: "en-US-AvaNeural",
    zh: "zh-TW-HsiaoYuNeural",
  },

  // Male presets. Four mainland neural voices plus a Taiwan
  // "少年" option which has a softer / more literary feel — the
  // closest thing edge-tts has to a 古风 young-scholar voice.
  "male-yunxi": {
    gender: "male",
    label: "他 · 温柔",
    en: "en-US-AndrewNeural",
    zh: "zh-CN-YunxiNeural",
  },
  "male-yunyang": {
    gender: "male",
    label: "他 · 沉稳",
    en: "en-US-AndrewNeural",
    zh: "zh-CN-YunyangNeural",
  },
  "male-yunjian": {
    gender: "male",
    label: "他 · 豪迈",
    en: "en-US-AndrewNeural",
    zh: "zh-CN-YunjianNeural",
  },
  "male-yunjhe": {
    gender: "male",
    label: "他 · 少年 (台)",
    en: "en-US-AndrewNeural",
    zh: "zh-TW-YunJheNeural",
  },
};

export const DEFAULT_PRESET = process.env.IRIS_VOICE_PRESET || "female-xiaoxiao";

// Speaking speed in percent relative to the voice's natural pace.
// edge-tts accepts -50..+50. 0 is the voice's natural "1x" pace;
// +50 is the max before tones start to distort on Chinese voices.
const DEFAULT_RATE = Number(process.env.IRIS_TTS_RATE ?? 0);

/**
 * Resolve a preset id to the edge-tts voice name for the given
 * language. Falls back to the default preset if the id is unknown.
 */
export function voiceFor(language, preset = DEFAULT_PRESET) {
  const cfg = VOICE_PRESETS[preset] || VOICE_PRESETS[DEFAULT_PRESET];
  const lang = (language || "en").toLowerCase();
  const isZh = lang === "zh" || lang === "zh-cn" || lang === "zh-tw";
  return isZh ? cfg.zh : cfg.en;
}

let cachedBin = null;

/** Find the edge-tts binary. pip installs it outside PATH on macOS. */
async function findEdgeTtsBin() {
  if (cachedBin) return cachedBin;
  if (process.env.IRIS_TTS_BIN) {
    cachedBin = process.env.IRIS_TTS_BIN;
    return cachedBin;
  }
  const candidates = [
    join(homedir(), "Library", "Python", "3.9", "bin", "edge-tts"),
    join(homedir(), "Library", "Python", "3.10", "bin", "edge-tts"),
    join(homedir(), "Library", "Python", "3.11", "bin", "edge-tts"),
    join(homedir(), "Library", "Python", "3.12", "bin", "edge-tts"),
    "/opt/homebrew/bin/edge-tts",
    "/usr/local/bin/edge-tts",
    "edge-tts",
  ];
  for (const p of candidates) {
    try {
      await stat(p);
      cachedBin = p;
      return p;
    } catch {}
  }
  cachedBin = "edge-tts"; // last resort: hope it's on PATH
  return cachedBin;
}

/**
 * Synthesize `text` and return an MP3 Buffer. The browser's
 * decodeAudioData handles MP3 natively, so no extra conversion.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {string} [opts.language]  "zh" / "en" / etc.
 * @param {string} [opts.voice]     explicit edge-tts voice name
 * @param {number} [opts.rate]      -50 .. +50 percent
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<Buffer>}
 */
export async function synthesize(
  text,
  {
    language,
    voice,
    preset = DEFAULT_PRESET,
    rate = DEFAULT_RATE,
    signal,
    timeoutMs = 20_000,
  } = {}
) {
  if (!text || !text.trim()) return Buffer.alloc(0);
  if (signal?.aborted) throw abortError();

  const bin = await findEdgeTtsBin();
  const dir = await mkdtemp(join(tmpdir(), "iris-tts-"));
  const mp3Path = join(dir, "out.mp3");
  const v = voice || voiceFor(language, preset);

  const args = [
    "--voice",
    v,
    "--text",
    text,
    "--write-media",
    mp3Path,
  ];
  if (rate) {
    const pct = Math.max(-50, Math.min(50, Math.round(rate)));
    args.push("--rate", `${pct >= 0 ? "+" : ""}${pct}%`);
  }

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        error ? reject(error) : resolve();
      };
      const stop = () => {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {}
      };
      const onAbort = () => {
        stop();
        finish(abortError());
      };
      const timer = setTimeout(() => {
        stop();
        finish(new Error("edge-tts timed out"));
      }, Math.max(1_000, timeoutMs));
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", finish);
      child.on("close", (code) => {
        if (code === 0) finish();
        else finish(new Error(`edge-tts exited ${code}: ${stderr.slice(-500)}`));
      });
    });
    return await readFile(mp3Path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function abortError() {
  const error = new Error("text-to-speech aborted");
  error.name = "AbortError";
  return error;
}

/** Rough language hint — any CJK ideograph → zh. */
export function guessLanguage(text) {
  return /[\u4e00-\u9fff]/.test(text) ? "zh" : "en";
}
