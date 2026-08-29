/**
 * Iris server — Fastify + WebSocket.
 *
 * One WebSocket per connected browser. Messages:
 *
 *   client → server
 *     { type: "user_text", text: "hello" }
 *     { type: "user_audio", audio: "<base64 wav>" }   // future: Whisper STT
 *
 *   server → client
 *     { type: "assistant_chunk", text: "..." }        // streaming text
 *     { type: "assistant_end" }
 *     { type: "tts_audio", audio: "<base64 wav>" }    // future: Piper TTS
 *     { type: "error", message: "..." }
 */

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";

import {
  ClaudeSession,
  settingsBus,
  readPersona,
  writePersona,
  readMemory,
  writeMemory,
  appendMemory,
  readSessionId,
  writeSessionId,
} from "./claude.js";
import { transcribe, whisperAvailable, paraformerAvailable } from "./stt.js";
import {
  synthesize,
  guessLanguage,
  VOICE_PRESETS,
  DEFAULT_PRESET,
} from "./tts.js";
import {
  isAllowedWebSocketOrigin,
  hasValidWebSocketToken,
  mayIssueWebSocketCookie,
  websocketCookie,
} from "./security.js";
import {
  ConcurrencyLimiter,
  OrderedTaskQueue,
  QueueClosedError,
  QueueLimitError,
  SlidingWindowRateLimiter,
  MAX_INBOUND_TASKS,
  MAX_STT_CONCURRENCY,
  MAX_TURN_TASKS,
  MAX_USER_REQUESTS_PER_MINUTE,
  MAX_WS_PAYLOAD_BYTES,
  MAX_SETTINGS_BYTES,
  decodeAudioBase64,
  validateSettingsContent,
  validateUserText,
} from "./limits.js";
import { createRememberStream } from "./streams.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);

/**
 * Remove emoji and text-based stage directions that the user asked
 * NOT to see in the chat bubble. Emotions are supposed to be shown
 * via the avatar's <expr:...> cues, not via inline annotations.
 *
 * Covers:
 *   - Unicode emoji (Extended_Pictographic + ZWJ / variation selectors)
 *   - *asterisk stage directions*
 *   - (parenthetical emotion verbs) — "(smiles)", "(laughs softly)"
 *   - [bracketed emotion verbs] — "[blushes]"
 *
 * Only matches complete patterns within the given text, so chunks
 * that split a stage direction across boundaries (rare — Claude
 * usually chunks by word or phrase) can still leak briefly.
 */
const EMOTION_VERBS =
  "smile|smiles|smiling|grin|grins|grinning|laugh|laughs|laughing|" +
  "blush|blushes|blushing|wink|winks|winking|nod|nods|nodding|" +
  "chuckle|chuckles|chuckling|giggle|giggles|giggling|sigh|sighs|sighing|" +
  "frown|frowns|frowning|pout|pouts|tilts? head|thinks?|smirk|smirks|" +
  "shrug|shrugs|shrugging|beam|beams|beaming|" +
  "笑|微笑|大笑|轻笑|窃笑|皱眉|叹气|点头|摇头|眨眼|脸红|耸肩|沉思";

function stripDisplayClutter(text) {
  return text
    // Emoji + variation selectors / ZWJ
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\u200d\ufe0f]/g, "")
    // *asterisk stage directions*
    .replace(/\*[^*\n]{1,40}\*/g, "")
    // (parenthetical emotion verbs)
    .replace(
      new RegExp(`\\(\\s*(?:${EMOTION_VERBS})[^)\\n]{0,40}\\)`, "gi"),
      ""
    )
    // [bracketed emotion verbs]
    .replace(
      new RegExp(`\\[\\s*(?:${EMOTION_VERBS})[^\\]\\n]{0,40}\\]`, "gi"),
      ""
    );
}

/**
 * Strip characters that sound broken when piped through TTS. Runs
 * on top of stripDisplayClutter to additionally remove markdown
 * markers and collapse stray whitespace — things that are fine in
 * the chat bubble but would be read aloud awkwardly.
 */
function stripForSpeech(text) {
  return stripDisplayClutter(text)
    // Inline code and bold/italic markdown markers.
    .replace(/[`*_~]/g, "")
    // Headers and bullet prefixes at line starts.
    .replace(/^\s*[#>\-*+]+\s*/gm, "")
    // Collapse whitespace runs introduced by stripping.
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Streaming expression-tag processor. Claude's output arrives in
 * arbitrary chunks and can contain:
 *   - Self-closing mood cues: <expr:happy>, <expr:curious>, …
 *     → forwarded to the avatar, stripped from chat/TTS text
 *   - Close tags the model invents: </expr:happy>
 *     → silently dropped
 *   - Unknown mood names: <expr:thinking>, <expr:angry>, etc.
 *     → aliased to the closest real mood, or silently stripped
 *
 * Tags can straddle chunk boundaries, so we keep a `pending` buffer
 * holding any incomplete "<…" tail. Returns `{ text, cues }` — text
 * is safe to display/speak, cues are expression names to forward to
 * the browser.
 *
 * Historical note: there used to be a `hiding` mode that treated
 * <expr:thinking> ... </expr:thinking> as a reasoning scratchpad to
 * hide. That was wrong — Claude uses <expr:thinking> as a self-
 * closing mood tag like all the others, so hiding meant the entire
 * reply disappeared whenever she opened with it. Now we just alias.
 */
const EXPR_ALIASES = {
  thinking: "curious",
  angry: "serious",
  neutral: "happy",
  excited: "happy",
  worried: "sad",
};
const VALID_EXPR = new Set([
  "happy", "surprised", "sad", "curious",
  "playful", "confused", "shy", "serious",
]);

function createExpressionStream() {
  let pending = "";
  return {
    push(chunk) {
      pending += chunk;
      let out = "";
      const cues = [];
      let i = 0;
      while (i < pending.length) {
        const lt = pending.indexOf("<", i);
        if (lt === -1) {
          out += pending.slice(i);
          i = pending.length;
          break;
        }
        out += pending.slice(i, lt);
        const gt = pending.indexOf(">", lt);
        if (gt === -1) {
          // Incomplete tag — stash the tail and wait for more.
          pending = pending.slice(lt);
          return { text: out, cues };
        }
        const tag = pending.slice(lt, gt + 1);
        const openMatch = /^<expr:([a-z]+)>$/i.exec(tag);
        if (openMatch) {
          const raw = openMatch[1].toLowerCase();
          const name = VALID_EXPR.has(raw)
            ? raw
            : EXPR_ALIASES[raw] || null;
          if (name) cues.push(name);
          // Either way, the tag itself is stripped from output.
        } else if (!/^<\/expr:[a-z]+>$/i.test(tag)) {
          // Not one of our tags — pass it through untouched so we
          // don't eat angle brackets that belong to real content.
          out += tag;
        }
        i = gt + 1;
      }
      pending = "";
      return { text: out, cues };
    },
    flush() {
      // On stream end, anything still in `pending` is a broken tag
      // or truncated text. Emit it verbatim — losing the tail is
      // worse than leaking a half-tag.
      const rest = pending;
      pending = "";
      return rest;
    },
  };
}

/**
 * Prepend a vision-style note describing the user's current facial
 * expression so Claude can react to it. Always emit *something* when
 * we get any snapshot. The third argument is the previously-seen
 * label for this connection — when it differs from the current one
 * we phrase the hint as a transition ("just shifted from X to Y")
 * so Claude notices the change and reacts in words + expressions.
 */
function withExpression(userText, expression, prevLabel) {
  if (!expression) return userText;
  const parts = [];
  if (expression.looking === false) {
    if (prevLabel && prevLabel !== "looking away") {
      parts.push("The user just looked away from the camera");
    } else {
      parts.push("The user isn't visible on camera right now");
    }
  } else {
    const label = expression.label || "neutral";
    if (prevLabel && prevLabel !== label && prevLabel !== "looking away") {
      // Phrase it as an observed transition — the stronger cue
      // should push Claude to react in her reply rather than
      // glossing over the change as background.
      parts.push(`The user just shifted from ${prevLabel} to ${label}`);
    } else if (prevLabel === "looking away") {
      parts.push(`The user came back to the camera and looks ${label}`);
    } else {
      parts.push(`The user looks ${label}`);
    }
    if (expression.smile > 0.6) parts.push("grinning broadly");
    if (expression.browUp > 0.6) parts.push("eyebrows raised");
    if (expression.browDown > 0.5) parts.push("brow furrowed");
    if (expression.eyesClosed > 0.7) parts.push("eyes closed");
    if (expression.mouthOpen > 0.5 && expression.smile < 0.4) parts.push("mouth open");
  }
  return `[${parts.join(", ")}.] ${userText}`;
}

const websocketToken = randomBytes(32).toString("base64url");
const sttLimiter = new ConcurrencyLimiter(MAX_STT_CONCURRENCY, 16);
let activeConnection = null;

export const app = Fastify({
  logger: true,
  bodyLimit: MAX_SETTINGS_BYTES + 1024,
});

await app.register(fastifyWebsocket, {
  options: { maxPayload: MAX_WS_PAYLOAD_BYTES },
});
await app.register(fastifyStatic, {
  root: join(__dirname, "..", "web", "public"),
  prefix: "/",
});

function trustedMutation(req, reply) {
  if (
    !isAllowedWebSocketOrigin(req.headers) ||
    !hasValidWebSocketToken(req.headers, websocketToken)
  ) {
    reply.code(403).send({ error: "forbidden" });
    return false;
  }
  return true;
}

function settingsError(reply, error) {
  const clientError = error instanceof TypeError || error instanceof RangeError;
  reply.code(clientError ? 400 : 500);
  return { error: error.message || String(error) };
}

app.get("/api/config", async (req, reply) => {
  if (!mayIssueWebSocketCookie(req.headers)) {
    reply.code(403);
    return { error: "forbidden" };
  }
  reply.header("cache-control", "no-store");
  reply.header("set-cookie", websocketCookie(websocketToken));
  const presets = Object.entries(VOICE_PRESETS).map(([id, cfg]) => ({
    id,
    label: cfg.label,
    gender: cfg.gender,
    avatarUrl: cfg.avatarUrl || null,
  }));
  return {
    persona: readPersona(),
    memory: readMemory(),
    sessionId: readSessionId(),
    presets,
    defaultPreset: DEFAULT_PRESET,
    avatarFemaleUrl: process.env.IRIS_AVATAR_FEMALE_URL || "",
    avatarMaleUrl: process.env.IRIS_AVATAR_MALE_URL || "",
  };
});

app.post("/api/persona", async (req, reply) => {
  if (!trustedMutation(req, reply)) return reply;
  try {
    const content = validateSettingsContent(req.body?.content);
    writePersona(content);
    settingsBus.emit("persona-changed");
    return { ok: true, persona: readPersona(), reset: true };
  } catch (error) {
    return settingsError(reply, error);
  }
});

app.post("/api/memory", async (req, reply) => {
  if (!trustedMutation(req, reply)) return reply;
  try {
    const content = validateSettingsContent(req.body?.content);
    writeMemory(content);
    settingsBus.emit("memory-changed");
    return { ok: true, memory: readMemory() };
  } catch (error) {
    return settingsError(reply, error);
  }
});

app.post("/api/session/reset", async (req, reply) => {
  if (!trustedMutation(req, reply)) return reply;
  const sessionId = randomUUID();
  writeSessionId(sessionId);
  settingsBus.emit("session-reset", sessionId);
  return { ok: true, sessionId };
});

const normalizeExpression = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const labels = new Set([
    "neutral",
    "smiling",
    "laughing",
    "frowning",
    "surprised",
    "eyes closed",
    "mouth open",
    "looking away",
  ]);
  const number = (input) =>
    Number.isFinite(input) ? Math.max(0, Math.min(1, input)) : 0;
  return {
    looking: value.looking !== false,
    label: labels.has(value.label) ? value.label : "neutral",
    smile: number(value.smile),
    browUp: number(value.browUp),
    browDown: number(value.browDown),
    eyesClosed: number(value.eyesClosed),
    mouthOpen: number(value.mouthOpen),
  };
};

app.get(
  "/ws",
  {
    websocket: true,
    preValidation: async (req, reply) => {
      if (
        !isAllowedWebSocketOrigin(req.headers) ||
        !hasValidWebSocketToken(req.headers, websocketToken)
      ) {
        return reply.code(403).send({ error: "forbidden" });
      }
    },
  },
  (socket) => {
    const connection = { socket };
    if (activeConnection?.socket?.readyState === 1) {
      activeConnection.socket.close(4001, "opened in another tab");
    }
    activeConnection = connection;

    const session = new ClaudeSession();
    const inboundQueue = new OrderedTaskQueue(MAX_INBOUND_TASKS);
    const turnQueue = new OrderedTaskQueue(MAX_TURN_TASKS);
    const requestLimiter = new SlidingWindowRateLimiter(
      MAX_USER_REQUESTS_PER_MINUTE,
      60_000
    );
    const voicePrefs = { preset: DEFAULT_PRESET, rate: null };
    let active = true;
    let lastFaceLabel = null;
    let lastUserActivityAt = Date.now();
    let turnGeneration = 0;
    let ttsController = null;
    let greetTimer = null;

    app.log.info({ sessionId: session.sessionId }, "client connected");

    const isActive = () => active && socket.readyState === 1;
    const send = (message) => {
      if (!isActive()) return false;
      try {
        socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    };

    const saveFacts = (facts) => {
      for (const fact of facts) {
        try {
          appendMemory(fact);
          send({ type: "memory_saved", text: fact });
          app.log.info({ fact }, "memory saved");
        } catch (error) {
          app.log.warn({ err: error.message }, "failed to save memory");
        }
      }
    };

    const streamAssistantTurn = async (userText) => {
      if (!isActive()) throw new QueueClosedError();
      const generation = turnGeneration;
      const controller = new AbortController();
      ttsController = controller;
      const interrupted = () =>
        !isActive() || generation !== turnGeneration || controller.signal.aborted;
      const exprStream = createExpressionStream();
      const rememberStream = createRememberStream();
      let buffer = "";
      let full = "";

      app.log.info({ prompt: userText.slice(0, 200) }, "→ claude");

      const consume = (rawText, cues = []) => {
        for (const name of cues) send({ type: "avatar_expression", name });
        const remembered = rememberStream.push(rawText);
        saveFacts(remembered.facts);
        const cleaned = stripDisplayClutter(remembered.text);
        if (cleaned && !interrupted()) {
          send({ type: "assistant_chunk", text: cleaned });
          full += cleaned;
          buffer += cleaned;
        }
      };

      const flushSpeech = async (force = false) => {
        if (!buffer.trim() || interrupted()) return;
        let cut = buffer.length;
        if (!force) {
          const strong = buffer.match(/[。！？!?]\s*/g);
          const weak = buffer.match(/[，,;:]\s*/g);
          const boundary = strong?.at(-1) || (buffer.length >= 6 ? weak?.at(-1) : null);
          if (!boundary) return;
          cut = buffer.lastIndexOf(boundary) + boundary.length;
        }
        const piece = stripForSpeech(buffer.slice(0, cut));
        buffer = buffer.slice(cut);
        if (!piece || interrupted()) return;
        try {
          const audio = await synthesize(piece, {
            language: guessLanguage(piece),
            preset: voicePrefs.preset,
            ...(voicePrefs.rate == null ? {} : { rate: voicePrefs.rate }),
            signal: controller.signal,
          });
          if (!interrupted() && audio.length) {
            send({ type: "tts_audio", data: audio.toString("base64") });
          }
        } catch (error) {
          if (error.name !== "AbortError") {
            app.log.warn({ err: error.message }, "tts failed");
          }
        }
      };

      try {
        for await (const chunk of session.send(userText)) {
          if (interrupted()) break;
          const parsed = exprStream.push(chunk);
          consume(parsed.text, parsed.cues);
          await flushSpeech(false);
        }
        if (!interrupted()) {
          consume(exprStream.flush());
          rememberStream.flush();
          await flushSpeech(true);
        }
        if (!interrupted()) {
          if (!full.trim()) {
            send({ type: "assistant_chunk", text: "（我走神了，再说一遍？）" });
          }
          send({ type: "assistant_end" });
        }
        return full;
      } finally {
        if (ttsController === controller) ttsController = null;
      }
    };

    const queueTurn = (prompt) =>
      turnQueue.enqueue(() => {
        if (!isActive()) throw new QueueClosedError();
        return streamAssistantTurn(prompt);
      });

    const interruptCurrent = () => {
      turnGeneration += 1;
      ttsController?.abort();
      session.cancel();
      send({ type: "interrupted" });
    };

    const updateFaceState = (expression) => {
      if (expression?.looking === false) lastFaceLabel = "looking away";
      else if (expression?.label) lastFaceLabel = expression.label;
    };

    const handleInbound = async (message) => {
      if (!isActive()) throw new QueueClosedError();

      if (message.type === "config") {
        await turnQueue.enqueue(async () => {
          if (!isActive()) throw new QueueClosedError();
          if (typeof message.preset === "string" && VOICE_PRESETS[message.preset]) {
            voicePrefs.preset = message.preset;
            session.setPreset(message.preset);
          }
          if (Number.isFinite(message.rate)) {
            voicePrefs.rate = Math.max(-50, Math.min(50, Math.round(message.rate)));
          }
          if (["sonnet", "opus", "haiku"].includes(message.model)) {
            session.setModel(message.model);
          }
          app.log.info({ voicePrefs, model: session.model }, "config updated");
        });
        return;
      }

      if (message.type === "face_transition") {
        if (!["left", "returned"].includes(message.event)) {
          throw new TypeError("invalid face transition");
        }
        if (turnQueue.pending > 0) return;
        const prompt = message.event === "left"
          ? "[System: The user just stepped out of camera view. Notice it casually in one short line.]"
          : "[System: The user just returned to camera view. Welcome them back warmly in one short line.]";
        await queueTurn(prompt);
        return;
      }

      const expression = normalizeExpression(message.expression);
      if (message.type === "user_text") {
        lastUserActivityAt = Date.now();
        const text = validateUserText(message.text);
        const prompt = withExpression(text, expression, lastFaceLabel);
        updateFaceState(expression);
        await queueTurn(prompt);
        return;
      }

      if (message.type === "user_audio") {
        lastUserActivityAt = Date.now();
        const language = message.language ?? "auto";
        if (!["auto", "en", "zh"].includes(language)) {
          throw new TypeError("invalid speech language");
        }
        const audio = decodeAudioBase64(message.data);
        send({ type: "stt_started" });
        const result = await sttLimiter.run(
          () => transcribe(audio, { language }),
          isActive
        );
        if (!isActive()) throw new QueueClosedError();
        if (!result.text) {
          app.log.info({ engine: result.engine, wavBytes: audio.length }, "stt empty");
          send({ type: "stt_empty" });
          return;
        }
        const text = validateUserText(result.text);
        send({ type: "stt_result", text });
        const prompt = withExpression(text, expression, lastFaceLabel);
        updateFaceState(expression);
        await queueTurn(prompt);
        return;
      }

      throw new TypeError(`unknown message type: ${String(message.type)}`);
    };

    const reportClientError = (error) => {
      if (error instanceof QueueClosedError) return;
      if (error instanceof QueueLimitError) {
        send({ type: "error", message: "too many pending requests" });
        return;
      }
      const expected = error instanceof TypeError || error instanceof RangeError;
      if (expected) app.log.warn(error);
      else app.log.error(error);
      send({ type: "error", message: error.message || String(error) });
    };

    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
        if (!message || typeof message !== "object" || Array.isArray(message)) {
          throw new TypeError("message must be an object");
        }
      } catch (error) {
        send({ type: "error", message: "invalid json" });
        return;
      }
      if (message.type === "interrupt") {
        interruptCurrent();
        return;
      }
      if (
        ["user_text", "user_audio", "face_transition"].includes(message.type) &&
        !requestLimiter.take()
      ) {
        send({ type: "error", message: "request rate limit exceeded" });
        return;
      }
      inboundQueue.enqueue(() => handleInbound(message)).catch(reportClientError);
    });

    const closeConnection = () => {
      if (!active) return;
      active = false;
      if (activeConnection === connection) activeConnection = null;
      if (greetTimer) clearTimeout(greetTimer);
      clearInterval(ambientTimer);
      inboundQueue.close();
      turnQueue.close();
      turnGeneration += 1;
      ttsController?.abort();
      session.dispose();
      app.log.info({ sessionId: session.sessionId }, "client disconnected");
    };
    socket.once("close", closeConnection);
    socket.once("error", closeConnection);

    if (!session.isResumed) {
      greetTimer = setTimeout(() => {
        if (!isActive() || turnQueue.pending || inboundQueue.pending) return;
        queueTurn(
          "[System: This is the first turn. Greet the user warmly in one short natural sentence under twelve words.]"
        ).catch(reportClientError);
      }, 600);
      greetTimer.unref?.();
    }

    const AMBIENT_SILENCE_MS = 90_000;
    const ambientTimer = setInterval(() => {
      if (!isActive() || turnQueue.pending || inboundQueue.pending) return;
      const idle = Date.now() - lastUserActivityAt;
      if (idle < AMBIENT_SILENCE_MS) return;
      lastUserActivityAt = Date.now() - AMBIENT_SILENCE_MS / 2;
      queueTurn(
        `[System: The user has been quiet for ${Math.round(idle / 1000)} seconds. Check in gently in one short line.]`
      ).catch(reportClientError);
    }, 15_000);
    ambientTimer.unref?.();
  }
);

const hasWhisper = await whisperAvailable();
const hasParaformer = await paraformerAvailable();
if (!hasWhisper) app.log.warn("whisper binary or model missing — voice input will fail");
if (!hasParaformer) {
  app.log.info("paraformer model not installed — Chinese turns will use whisper");
}

export async function startServer() {
  await app.listen({ port: PORT, host: "127.0.0.1" });
  console.log(`\n  iris server running at http://localhost:${PORT}`);
  console.log(`  whisper:    ${hasWhisper ? "ready" : "missing"}`);
  console.log(`  paraformer: ${hasParaformer ? "ready (zh)" : "not installed"}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    app.log.error(error);
    process.exitCode = 1;
  });
}
