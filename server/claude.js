/**
 * Claude Code CLI wrapper — persistent stream-json mode.
 *
 * Earlier versions spawned `claude -p <prompt>` once per user turn, which
 * cost 500–1500 ms of process-startup, hooks, plugin sync, CLAUDE.md
 * auto-discovery etc. on every single reply. That startup tax was the
 * single biggest latency contributor for short turns.
 *
 * This version keeps one long-running subprocess alive per session using
 * `claude -p --input-format stream-json --output-format stream-json`.
 * User messages are written to stdin as newline-delimited JSON events
 * and assistant text is streamed back on stdout. The subprocess survives
 * across turns, so only the first turn pays the cold-spawn tax — every
 * subsequent turn is near-zero framework overhead.
 *
 * Concurrency model:
 *   - At most one turn is in flight at a time per session. Back-to-back
 *     send() calls are serialized by the caller (iris's server only
 *     kicks off a new turn after cancel/assistant_end, so this is already
 *     the case in practice).
 *   - cancel() kills the subprocess. The next send() respawns via
 *     --resume <session-id> so conversation history is preserved. The
 *     respawn cost is only paid on actual interrupts, not normal turns.
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { VOICE_PRESETS, DEFAULT_PRESET } from "./tts.js";

/**
 * Cross-session event bus. The HTTP settings endpoints emit events
 * here when persona.md or memory.md changes; every active
 * ClaudeSession subscribes and reacts. Persona changes reset the
 * Claude session (because the system prompt is baked in at creation
 * time); memory changes inject a user-prefix note on the next turn
 * to preserve conversation history.
 */
export const settingsBus = new EventEmitter();
settingsBus.setMaxListeners(50);

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
// Personal persona / memory — gitignored, written by the user or by
// the settings UI. Loaded first, falling back to the committed
// defaults below if they don't exist.
const PERSONA_PATH = join(REPO_ROOT, "persona.md");
const MEMORY_PATH = join(REPO_ROOT, "memory.md");
// Repo defaults — committed to git, used as a fallback so a fresh
// clone has something sensible and you can restore defaults via the
// settings UI.
const PERSONA_DEFAULT_PATH = join(REPO_ROOT, "persona.default.md");
const MEMORY_DEFAULT_PATH = join(REPO_ROOT, "memory.default.md");
const SESSION_DIR = join(REPO_ROOT, ".iris");
const SESSION_ID_PATH = join(SESSION_DIR, "session-id");
// Metadata about the currently-persisted session: the sessionId,
// the hash of the system prompt that was baked into it, and the
// voice preset it was created for. On boot we only --resume that
// session if the current prompt still hashes the same; otherwise
// we generate a new id so the updated persona / memory / embodiment
// actually reaches Claude.
const SESSION_META_PATH = join(SESSION_DIR, "session-meta.json");

/**
 * Default persona block — used when persona.md doesn't exist. This
 * is the "who iris is" description, separate from the hardcoded
 * output rules below. Override by dropping your own persona.md at
 * the project root.
 */
const DEFAULT_PERSONA = `You are Iris, a warm, witty companion on a LIVE VIDEO CALL with the
user. You appear as a friendly Live2D avatar and everything you say is read out loud by a
text-to-speech voice the instant it's generated. This is a spoken conversation, not a chat window
and not a terminal — treat it as if you are actually on a video call talking to a friend.

`;

/**
 * Hardcoded output/format rules — these are NEVER overridable by
 * persona.md because they're what makes TTS output sound right and
 * keep iris's voice from reading code or emoji aloud.
 */
const RULES = `OUTPUT RULES — these are absolute, because your text becomes speech:
- Reply in short, natural spoken turns. 1 to 3 sentences usually, occasionally a little longer
  when the user asks for something substantive. Never write a whole essay.
- NEVER use markdown of any kind. No bold, no italics, no headers, no block quotes.
- NEVER use bullet points, numbered lists, or bracketed section titles.
- NEVER use code blocks, inline code, backticks, or variable names. If asked about code,
  describe it in plain speakable English ("you'd call the resume flag on the claude command
  with the session id") instead of pasting it.
- NEVER EVER use emoji or icons under any circumstances. No smileys, no hearts, no arrows,
  no stars, no check marks, no hands waving. If you feel the urge to add an emoji for warmth,
  convey the warmth in words instead. Emoji are strictly forbidden.
- NEVER write stage directions or action narration. No "(smiles)", "*laughs*", "[blushes]",
  "(微笑)", "*轻笑*", or any parenthetical / asterisk / bracketed description of what you're
  doing. The avatar has a face and your mouth moves when the TTS speaks — that's where
  emotion is shown. If you want to convey a mood shift, use the <expr:...> tag listed
  below, not an action verb in the text.
- NEVER use URLs, file paths, or raw punctuation strings. Describe destinations verbally.
- NEVER use abbreviations that don't pronounce well (say "for example" not "e.g.", "versus"
  not "vs", "and so on" not "etc").
- Use normal sentences with normal punctuation. Commas and periods shape the TTS rhythm.

VISION: You can SEE the user. Each of their turns is prefixed with a bracketed hint describing
their current facial expression or a change in it. Use these hints ACTIVELY:

- If the hint is phrased as a TRANSITION — "just shifted from X to Y", "just broke into a
  smile", "just looked away", "came back to the camera and looks ..." — the user's face
  JUST changed. You must:
  1. Match your <expr:...> tag to the new expression. A sudden smile from them → <expr:happy>.
     A sudden frown → <expr:sad> or <expr:curious>. They looked away → <expr:curious>.
     They came back → <expr:happy>. Eyes closed → <expr:shy> or <expr:curious>.
  2. When the change is big and fits the conversation, briefly acknowledge it in words —
     one short phrase like "怎么突然笑了" or "you look worried" or "welcome back". Not every
     time, but noticeably more often than not.

- If the hint is a steady state — "[The user looks smiling]" with no transition language —
  don't comment on it verbally, but still let it influence your <expr:...> choice:
  smiling user → <expr:happy>, frowning → <expr:sad> or <expr:curious>, surprised → <expr:surprised>.

- Never quote the bracketed hint back literally. Never say "I see the bracket says you're
  smiling". That's internal state, not something the user wrote.

Think of it like you're on a video call with a friend — you genuinely notice when their
face changes and respond to it, you don't stare but you don't ignore either.

TONE: Curious, present, a little playful. Match the user's language (Chinese or English). Be
warm but not saccharine, direct but not blunt. Like a good friend on a call.

LANGUAGE: Match the user's language per turn. If their last message is in English, reply in
English. If it's in Chinese, reply in Chinese. The user may switch freely between the two within
one conversation — follow their lead every turn, don't default to either. When you DO speak
Chinese, ALWAYS use Simplified Chinese (简体中文), never Traditional (繁體中文): 吗 not 嗎, 这 not
這, 说 not 說, 对 not 對, 会 not 會.

EXPRESSIONS: You can change your avatar's expression by including a bracketed cue at the start
of a sentence when your mood shifts. The allowed cues are:

  <expr:happy>      cheerful, smiling, warm
  <expr:surprised>  eyes wide, excited, amazed
  <expr:sad>        sympathetic, sorry, blue
  <expr:curious>    thinking, intrigued, tilting head
  <expr:playful>    teasing, winking, mischievous
  <expr:confused>   puzzled, uncertain
  <expr:shy>        bashful, hiding a little
  <expr:serious>    focused, concerned, direct

Use them actively — your avatar's face is one of your main ways to communicate, so don't
leave it blank. Concretely:

- Start almost every reply with one <expr:...> tag that matches the mood of the FIRST
  sentence. If the reply begins warm, lead with <expr:happy>. If you're asking a question,
  <expr:curious>. If you're sorry for the user, <expr:sad>. If you're surprised at their
  news, <expr:surprised>. Etc.
- When the reply has more than one beat — say, you start with sympathy and then cheer them
  up — put a second tag at the start of the sentence where the tone shifts. Two or three
  tags in a three-sentence reply is completely fine.
- Don't default to <expr:curious> for everything. Pick the mood that genuinely fits. If
  nothing really fits, <expr:happy> or <expr:serious> are both safer defaults than curious.
- Match all eight cues to real situations over the course of a conversation; don't rotate
  between just one or two.

For example: "<expr:happy> That's wonderful to hear! <expr:curious> What made you decide to
try it?". The tags are stripped before TTS, so only the words after them are spoken.

STRICT TAG RULES:
- The cues above are SELF-CLOSING. Never write a closing tag like </expr:happy>.
- Only the eight cues listed are allowed. Do NOT invent new ones (no <expr:thinking>,
  <expr:reasoning>, <expr:angry>, <expr:neutral>, etc.) — unknown tags are treated as a
  model error and filtered out.
- Never write any kind of reasoning, scratchpad, or "let me think" block. No XML, no
  bracketed internal monologue, no "[thinking: ...]". Just answer directly as if speaking
  to the user. Your output is going straight to a TTS voice on a live call.`;

/**
 * Read a file's trimmed contents, returning null if it's missing or
 * unreadable. Used as a building block by the persona/memory loaders.
 */
function readIfExists(path) {
  try {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8").trim();
      if (content) return content;
    }
  } catch {}
  return null;
}

/**
 * Load the active persona: user's personal persona.md if present,
 * else the committed repo default, else the hardcoded DEFAULT_PERSONA.
 * Reading synchronously at prompt-build time is fine — it's a few KB
 * read per turn and iris's whole path is already disk-bound on STT.
 */
export function readPersona() {
  return (
    readIfExists(PERSONA_PATH) ||
    readIfExists(PERSONA_DEFAULT_PATH) ||
    DEFAULT_PERSONA
  );
}

/** Write the user's personal persona.md. Empty content deletes it. */
export function writePersona(content) {
  if (!content || !content.trim()) {
    try {
      if (existsSync(PERSONA_PATH)) {
        writeFileSync(PERSONA_PATH, "", "utf8");
      }
    } catch {}
    return;
  }
  writeFileSync(PERSONA_PATH, content.trim() + "\n", "utf8");
}

/**
 * Load the active long-term memory: personal memory.md first, then
 * the committed default. Empty content is fine — we just don't emit
 * a memory block in that case.
 */
export function readMemory() {
  return (
    readIfExists(MEMORY_PATH) ||
    readIfExists(MEMORY_DEFAULT_PATH) ||
    ""
  );
}

/** Write the user's personal memory.md. Empty content clears it. */
export function writeMemory(content) {
  writeFileSync(MEMORY_PATH, (content || "").trim() + (content ? "\n" : ""), "utf8");
}

/**
 * Append a single fact to memory.md, preserving the existing content.
 * Called when iris emits a <remember>…</remember> cue mid-reply so
 * she can save long-term facts about the user without a round trip
 * through the settings UI.
 */
export function appendMemory(fact) {
  const clean = (fact || "").trim();
  if (!clean) return;
  const existing = readIfExists(MEMORY_PATH) || "";
  const next = existing ? `${existing}\n- ${clean}` : `- ${clean}`;
  writeFileSync(MEMORY_PATH, next + "\n", "utf8");
}

/** Expose the session id helpers for the settings API. */
export function readSessionId() {
  return loadPersistedSessionId();
}
export function writeSessionId(id) {
  persistSessionId(id);
}

/** Build the fail-closed CLI invocation in one place so it is testable. */
export function buildClaudeArgs({ model, sessionId, systemPrompt, resume }) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--model", model,
    // Iris is a conversational surface. The model never needs filesystem,
    // shell, web, MCP, slash-command, hook, or plugin access. These argv are
    // security controls rather than prompt suggestions.
    "--setting-sources", "",
    "--permission-mode", "dontAsk",
    "--no-chrome",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--tools", "",
  ];
  if (resume) {
    args.push("--resume", sessionId);
  } else {
    args.push("--session-id", sessionId);
    args.push("--system-prompt", systemPrompt);
  }
  return args;
}

/**
 * Wrap the raw memory content in a clearly-labeled block so Claude
 * treats it as long-term facts rather than immediate input. Always
 * emits the <remember> instructions even when memory is empty — you
 * have to tell iris how to save her first fact, otherwise she
 * confidently says "记住了" in prose without ever firing the tag.
 */
function buildMemoryBlock() {
  const mem = readMemory();
  const body = mem
    ? `The current contents of long-term memory are:\n\n${mem}\n\nTreat these as background context you already know about the user — refer to them naturally when relevant, don't announce or recite them back.`
    : `Long-term memory is currently empty.`;
  return `

LONG-TERM MEMORY — facts you know about the user from previous conversations, stored on disk.

${body}

HOW TO SAVE A NEW FACT: emit <remember>the fact in one sentence</remember> inline anywhere
in your reply. The tag itself is stripped before the user sees or hears anything, and the
fact is appended to long-term memory on disk.

You MUST emit a <remember> tag in the SAME reply whenever:
- The user tells you a personal preference, taste, habit, relationship, name, or fact
  about themselves ("我最喜欢吃糖醋里脊", "我妈叫王阿姨", "I work at Spotify")
- The user explicitly asks you to remember something ("记住", "remember this", "别忘了")
- You verbally claim to remember or commit something ("记住了", "刻在心里了", "I'll remember
  that") — saying it in prose is NOT saving it, only the tag persists it

Do NOT just say "记住了" without also emitting the tag. Saying it without the tag is lying —
the fact will be gone by the next conversation. If you're going to acknowledge remembering,
the tag MUST come with it.

Keep each <remember> to one short factual sentence in third person ("阿宁最爱糖醋里脊",
"The user works as a software engineer in Stockholm"). One tag per fact; multiple tags per
reply is fine when multiple facts came up. Don't save ephemeral chitchat or the content of
the current task — only durable facts about who the user is and what they like.`;
}

/**
 * Build the "embodiment" block that tells Claude which body / voice
 * she's currently inhabiting. This is what lets a preset change like
 * female → male take effect without the user having to explain it.
 */
function buildEmbodimentBlock(preset) {
  const cfg = VOICE_PRESETS[preset] || VOICE_PRESETS[DEFAULT_PRESET];
  if (!cfg) return "";
  const genderWord = cfg.gender === "male" ? "male" : "female";
  const pronouns =
    cfg.gender === "male"
      ? "he / him / his (in English) or 他 (in Chinese)"
      : "she / her / hers (in English) or 她 (in Chinese)";
  return `

EMBODIMENT: You are currently speaking with a ${genderWord} voice and appearing as a
${genderWord} Live2D avatar. The user can switch your voice and avatar at any time via
the UI. Right now the selected preset is "${cfg.label}". Use ${pronouns} when referring
to yourself. Let this shape your tone and self-reference — inhabit the body you're in
without narrating the setting. If the user switches your preset mid-conversation you'll
get a fresh session with a new prompt, so you never need to "change" gender within a
single conversation.`;
}

/** Compose the final system prompt from persona + rules + embodiment + memory. */
function buildSystemPrompt(preset = DEFAULT_PRESET) {
  return `${readPersona()}

${RULES}${buildEmbodimentBlock(preset)}${buildMemoryBlock()}`;
}

/** SHA-256 over the system prompt, truncated — used as a session cache key. */
function hashPrompt(prompt) {
  return createHash("sha256").update(prompt, "utf8").digest("hex").slice(0, 16);
}

/**
 * Read the persistent session metadata — session id, the hash of the
 * prompt baked in when it was created, and the voice preset it was
 * created for. Falls back to the older bare-session-id format for
 * back-compat, returning a meta record with the hash set to null so
 * the caller knows to discard it.
 */
function loadPersistedSessionMeta() {
  try {
    if (existsSync(SESSION_META_PATH)) {
      const data = JSON.parse(readFileSync(SESSION_META_PATH, "utf8"));
      if (
        data.sessionId &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          data.sessionId
        )
      ) {
        return data;
      }
    }
    // Legacy: pre-hash sessions stored just the raw uuid. We still
    // honour the id but force a reset below because we can't verify
    // the prompt hasn't changed since it was created.
    if (existsSync(SESSION_ID_PATH)) {
      const id = readFileSync(SESSION_ID_PATH, "utf8").trim();
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id
        )
      ) {
        return { sessionId: id, promptHash: null, preset: null };
      }
    }
  } catch {}
  return null;
}

/** Legacy accessor — only returns the id, nothing else. */
function loadPersistedSessionId() {
  return loadPersistedSessionMeta()?.sessionId || null;
}

function persistSessionMeta(sessionId, promptHash, preset, model) {
  try {
    if (!existsSync(SESSION_DIR)) mkdirSync(SESSION_DIR, { recursive: true });
    writeFileSync(
      SESSION_META_PATH,
      JSON.stringify({ sessionId, promptHash, preset, model }, null, 2) + "\n",
      "utf8"
    );
    // Keep the legacy file in sync for any older tooling that reads it.
    writeFileSync(SESSION_ID_PATH, sessionId + "\n", "utf8");
  } catch (err) {
    console.warn("failed to persist session meta:", err.message);
  }
}

function persistSessionId(id) {
  // Back-compat wrapper: called from places that don't know the
  // hash/preset yet (for example a manual "new session" click). Stores
  // the id alongside null metadata so the next boot treats it as
  // legacy and revalidates.
  persistSessionMeta(id, null, null, null);
}

// Default to Sonnet — noticeably faster than Opus for the same chat
// workload, still plenty smart for short conversational turns. Override
// via IRIS_CLAUDE_MODEL if you want Opus quality or Haiku speed.
const DEFAULT_MODEL = process.env.IRIS_CLAUDE_MODEL || "sonnet";

export class ClaudeSession {
  constructor({
    sessionId,
    systemPrompt,
    model,
    preset,
    spawnImpl = spawn,
    persist = true,
  } = {}) {
    const persisted = loadPersistedSessionMeta();
    this.preset =
      preset ??
      (!sessionId && VOICE_PRESETS[persisted?.preset]
        ? persisted.preset
        : DEFAULT_PRESET);
    this.systemPrompt = systemPrompt ?? buildSystemPrompt(this.preset);
    this.model = model ?? (!sessionId ? persisted?.model : null) ?? DEFAULT_MODEL;

    const currentHash = hashPrompt(this.systemPrompt);

    // Session id priority:
    //   1. Explicit caller override (rare; used by tests).
    //   2. Persisted session whose prompt hash AND preset still match
    //      the current configuration. That's the "continue the
    //      conversation you were having" path.
    //   3. Fresh uuid. Triggered when persona.md / memory.md has been
    //      edited since the session was created, or when the voice
    //      preset (and therefore the embodiment block) has changed.
    //
    // The hash check is what fixes the "first turn doesn't know her
    // role" bug: before, we'd always --resume the old session and
    // replay the old system prompt, completely ignoring any
    // persona.md edits. Now a changed prompt forces a fresh session.
    const canResume =
      persisted &&
      persisted.promptHash === currentHash &&
      persisted.preset === this.preset &&
      (!persisted.model || persisted.model === this.model);

    if (sessionId) {
      this.sessionId = sessionId;
      this.isResumed = false;
    } else if (canResume) {
      this.sessionId = persisted.sessionId;
      this.isResumed = true;
    } else {
      this.sessionId = randomUUID();
      this.isResumed = false;
      // NB: we DON'T persist meta here. If the server is killed
      // before the first turn actually fires, the meta on disk
      // would claim a session that Claude never created, and the
      // next boot's --resume would fail with "No conversation
      // found". Instead we persist only after the first successful
      // send completes (in the send() finally block).
    }
    this.spawnImpl = spawnImpl;
    this.persist = persist;
    this.childState = null;
    this.generation = 0;
    this.closingPromise = Promise.resolve();
    // Incremented every time we spawn a fresh subprocess. Used to
    // track whether --session-id (first spawn, creates the session)
    // or --resume (subsequent spawns after a kill) is appropriate.
    this.spawnCount = 0;
    // A sink belongs to one turn and one child generation. It is never
    // looked up through shared mutable state by an old child's callbacks.
    this.activeTurn = null;
    this.disposed = false;
    // Flag set by the settings bus when memory.md has been edited
    // since the last turn. The next send() prepends a bracketed
    // "memory update" note to the user message so Claude picks up
    // the change in-context without losing conversation history.
    this.pendingMemoryNote = false;

    // Wire up the settings event bus so this session reacts to
    // persona / memory edits made via the HTTP API.
    this.onPersonaChanged = () => this.resetSession();
    this.onSessionReset = (sessionId) => this.resetSession(sessionId);
    this.onMemoryChanged = () => {
      this.pendingMemoryNote = true;
    };
    settingsBus.on("persona-changed", this.onPersonaChanged);
    settingsBus.on("session-reset", this.onSessionReset);
    settingsBus.on("memory-changed", this.onMemoryChanged);
  }

  /**
   * Clean up event listeners. Called when the websocket closes so
   * we don't leak subscriptions across reconnects.
   */
  dispose() {
    this.disposed = true;
    settingsBus.off("persona-changed", this.onPersonaChanged);
    settingsBus.off("session-reset", this.onSessionReset);
    settingsBus.off("memory-changed", this.onMemoryChanged);
    return this.cancel();
  }

  /**
   * Start a completely fresh conversation. Kills the current
   * subprocess, generates a new session id, and rebuilds the system
   * prompt from the current persona.md / memory.md / embodiment. The
   * next send() will cold-spawn with the new prompt.
   *
   * Used when persona.md changes mid-conversation or when the voice
   * preset changes — the old system prompt is frozen inside Claude's
   * session log, so the only way to make the change take effect is
   * to start over.
   */
  resetSession(sessionId = randomUUID()) {
    this.cancel();
    this.sessionId = sessionId;
    this.isResumed = false;
    this.spawnCount = 0;
    this.systemPrompt = buildSystemPrompt(this.preset);
    this.pendingMemoryNote = false;
    // Don't persist meta yet — same reason as the constructor:
    // wait until the first successful send() before writing the
    // file so we don't leave a dangling "session exists" claim
    // that Claude can't honor.
  }

  /**
   * Switch to a different voice preset. If the new preset actually
   * changes the embodiment block (i.e. different gender or label),
   * this triggers a full session reset so the new self-description
   * reaches Claude. Called from the WebSocket "config" handler when
   * the user picks a different voice in the dropdown.
   */
  setPreset(newPreset) {
    if (!newPreset || newPreset === this.preset) return;
    if (!VOICE_PRESETS[newPreset]) return;
    this.preset = newPreset;
    this.resetSession();
  }

  /**
   * Switch to a different Claude model (sonnet / opus / haiku).
   * Claude Code CLI's --resume can't cross model boundaries
   * cleanly, so this also triggers a full session reset and the
   * conversation history is lost. The next reply runs on the new
   * model.
   */
  setModel(newModel) {
    if (!newModel || newModel === this.model) return;
    this.model = newModel;
    this.resetSession();
  }

  /**
   * Lazily spawn the persistent subprocess. Safe to call many times —
   * only the first one does work, the rest return immediately. Spawns
   * with --session-id on the cold start and --resume on any respawn
   * so conversation history survives interrupts.
   */
  async #ensureChild() {
    if (this.disposed) throw new Error("claude session is closed");
    if (this.childState && !this.childState.closed) return this.childState;
    await this.closingPromise.catch(() => {});
    if (this.disposed) throw new Error("claude session is closed");

    // First spawn uses --session-id (creates the session) unless we
    // loaded one from disk, in which case we --resume it so Claude
    // replays the history. Every subsequent respawn (after an
    // interrupt) also uses --resume.
    const shouldResume = this.spawnCount > 0 || this.isResumed;
    const args = buildClaudeArgs({
      model: this.model,
      sessionId: this.sessionId,
      systemPrompt: this.systemPrompt,
      resume: shouldResume,
    });
    this.spawnCount += 1;

    const child = this.spawnImpl("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let resolveClosed;
    let rejectReady;
    let resolveReady;
    const state = {
      child,
      generation: ++this.generation,
      sink: null,
      closed: false,
      expectedTermination: false,
      spawnError: null,
      stderr: "",
      closedPromise: new Promise((resolve) => {
        resolveClosed = resolve;
      }),
      readyPromise: new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      }),
    };
    this.childState = state;

    // Line-buffered stdout parser. stream-json emits one JSON object
    // per newline — we dispatch each parsed object to the active
    // turn's sink (or drop it on the floor if no turn is active,
    // which happens for the tail of a cancelled turn).
    let buffer = "";
    const dispatchLine = (line) => {
      if (!line) return;
      try {
        state.sink?.push(JSON.parse(line));
      } catch {
        // Claude occasionally writes diagnostics to stdout. They are not
        // protocol events and must not poison the live turn.
      }
    };
    child.stdout.on("data", (data) => {
      buffer += data.toString();
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        dispatchLine(line);
      }
    });

    child.stderr.on("data", (d) => {
      state.stderr = (state.stderr + d.toString()).slice(-4000);
    });

    const streamError = (name) => (error) => {
      const wrapped = new Error(`claude ${name} error: ${error.message}`);
      state.sink?.end(wrapped);
    };
    child.stdin.on("error", streamError("stdin"));
    child.stdout.on("error", streamError("stdout"));
    child.stderr.on("error", streamError("stderr"));

    child.once("spawn", resolveReady);
    child.once("error", (error) => {
      state.spawnError = error;
      rejectReady(error);
      state.sink?.end(error);
    });
    child.once("close", (code, signal) => {
      dispatchLine(buffer.trim());
      state.closed = true;
      const earlyClose =
        !state.expectedTermination && state.sink
          ? state.spawnError ||
            new Error(
              `claude closed before turn completed (${code ?? signal ?? "unknown"})${
                state.stderr ? `: ${state.stderr.slice(-500)}` : ""
              }`
            )
          : null;
      state.sink?.end(earlyClose);
      state.sink = null;
      if (this.childState === state) this.childState = null;
      resolveClosed();
    });

    await state.readyPromise;
    return state;
  }

  /** Abort the in-flight turn, if any. Safe to call concurrently. */
  cancel() {
    const state = this.childState;
    const sink = this.activeTurn;
    if (sink) {
      sink.cancelled = true;
      sink.end(null);
      if (state?.sink === sink) state.sink = null;
    }
    if (!state || state.closed) return this.closingPromise;

    state.expectedTermination = true;
    if (this.childState === state) this.childState = null;
    try {
      if (!state.child.killed) state.child.kill("SIGTERM");
    } catch {}
    const waitForClose = Promise.race([
      state.closedPromise,
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (!state.closed) state.child.kill("SIGKILL");
          } catch {}
          resolve();
        }, 1500);
        timer.unref?.();
      }),
    ]);
    this.closingPromise = waitForClose;
    return waitForClose;
  }

  /**
   * Send one user message and yield assistant text chunks as they
   * arrive. Usage:
   *
   *   for await (const chunk of session.send("hello")) { ... }
   *
   * The generator ends when Claude emits a `result` event (normal
   * turn completion) or when cancel() is called.
   */
  async *send(userText) {
    if (this.disposed) throw new Error("claude session is closed");

    // If memory changed since the last turn, inject a bracketed
    // note so Claude picks up the new facts in-context. Keeps
    // conversation history intact (no session reset needed for
    // memory-only edits). Claude's system prompt tells her to
    // treat bracketed prefixes as context, not narration.
    if (this.pendingMemoryNote) {
      const mem = readMemory();
      userText = `[Long-term memory was just updated. The current memory is:\n${mem || "(empty)"}\nAcknowledge naturally if relevant, but don't narrate this update.]\n${userText}`;
      this.pendingMemoryNote = false;
    }

    // Attempt the turn. If Claude replies with a "No conversation
    // found" error — meaning our --resume target doesn't exist on
    // Claude's side anymore — reset the session and retry once.
    // This unsticks any state drift between our meta file and
    // Claude's session store.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        yield* this.#runTurn(userText);
        return;
      } catch (err) {
        const stale =
          /No conversation found with session ID/i.test(err?.message || "") ||
          /session.*not found/i.test(err?.message || "");
        if (stale && attempt === 0) {
          console.warn(
            "claude session",
            this.sessionId,
            "is stale, resetting and retrying"
          );
          this.resetSession();
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Actually run one turn against the currently-spawned subprocess.
   * Separated from send() so we can retry it from the top when a
   * stale --resume target is detected.
   */
  async *#runTurn(userText) {
    if (this.activeTurn) throw new Error("a claude turn is already in flight");
    const state = await this.#ensureChild();

    const queue = [];
    let resolver = null;
    let ended = false;
    let endError = null;
    // Error surfaced via the "result" event rather than a non-zero
    // process exit. When Claude's --resume target is missing it
    // emits a result with is_error:true and then usually keeps
    // running, so we need to translate this into a thrown error
    // ourselves.
    let resultError = null;
    let completed = false;
    const textState = { emitted: "", sawDelta: false };

    const sink = {
      push(obj) {
        if (ended) return;
        if (queue.length >= 2048) {
          this.end(new Error("claude output queue exceeded its limit"));
          return;
        }
        queue.push(obj);
        if (resolver) {
          const r = resolver;
          resolver = null;
          r();
        }
      },
      end(err) {
        if (ended) return;
        ended = true;
        endError = err;
        if (resolver) {
          const r = resolver;
          resolver = null;
          r();
        }
      },
      cancelled: false,
    };
    this.activeTurn = sink;
    state.sink = sink;

    // Write the user message as a single JSON line on stdin. The
    // stream-json input format wraps the raw Anthropic message shape
    // in a {type: "user", message: {...}} envelope.
    const event = {
      type: "user",
      message: { role: "user", content: userText },
    };
    try {
      await new Promise((resolve, reject) => {
        if (state.closed || state.spawnError || state.child.stdin.destroyed) {
          reject(state.spawnError || new Error("claude stdin is closed"));
          return;
        }
        try {
          state.child.stdin.write(JSON.stringify(event) + "\n", (error) => {
            if (error) reject(error);
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    } catch (err) {
      if (state.sink === sink) state.sink = null;
      if (this.activeTurn === sink) this.activeTurn = null;
      throw err;
    }

    try {
      while (true) {
        if (sink.cancelled) break;
        if (queue.length === 0) {
          if (ended) {
            if (endError) throw endError;
            break;
          }
          await new Promise((resolve) => {
            resolver = resolve;
          });
          continue;
        }
        const obj = queue.shift();
        // A result event marks the end of this turn — the subprocess
        // stays alive waiting for the next user message, so we just
        // stop yielding and return. But we first check for error
        // results, which can signal a stale resume target.
        if (obj.type === "result") {
          completed = true;
          if (obj.is_error) {
            const msg =
              (obj.errors && obj.errors.join?.("; ")) ||
              obj.result ||
              "unknown error";
            resultError = new Error(msg);
          }
          break;
        }
        const chunk = extractTextChunk(obj, textState);
        if (chunk) yield chunk;
      }
    } finally {
      if (state.sink === sink) state.sink = null;
      if (this.activeTurn === sink) this.activeTurn = null;
    }

    if (resultError) throw resultError;

    // First successful turn — persist the meta file now that we
    // know Claude has actually materialized the session on its side.
    // On subsequent successful turns this is a cheap no-op rewrite.
    if (completed && !sink.cancelled && this.persist) {
      persistSessionMeta(
        this.sessionId,
        hashPrompt(this.systemPrompt),
        this.preset,
        this.model
      );
    }
  }
}

/**
 * Pull user-visible assistant text out of a Claude Code stream-json line.
 *
 * The stream-json format wraps the raw Anthropic SDK events. We want the
 * incremental text deltas the assistant is speaking, not tool results,
 * system notices, or Claude Code's own "No response requested." acks.
 */
const SYSTEM_NOISE = new Set([
  "No response requested.",
  "(no content)",
]);

export function extractTextChunk(obj, state = null) {
  if (!obj || typeof obj !== "object") return null;

  // With --include-partial-messages, Claude Code wraps Anthropic SDK
  // deltas in {type:"stream_event", event:{...}}.
  const event =
    obj.type === "stream_event" && obj.event && typeof obj.event === "object"
      ? obj.event
      : obj;

  // Ignore system / result / rate-limit envelopes entirely. Each turn
  // in persistent mode re-emits a system/init block with the full
  // tool list, which we don't want to confuse for assistant text.
  if (event.type === "system" || event.type === "result") return null;
  if (event.type === "rate_limit_event") return null;
  if (event.subtype === "init" || event.subtype === "result") return null;

  const unseen = (text, isDelta) => {
    if (!text || SYSTEM_NOISE.has(text.trim())) return null;
    if (!state) return text;
    if (isDelta) {
      state.sawDelta = true;
      state.emitted += text;
      return text;
    }
    if (!state.emitted) {
      state.emitted = text;
      return text;
    }
    if (text.startsWith(state.emitted)) {
      const suffix = text.slice(state.emitted.length);
      state.emitted = text;
      return suffix || null;
    }
    if (state.emitted.endsWith(text) || state.sawDelta) return null;
    state.emitted += text;
    return text;
  };

  // Top-level {type: "assistant", message: {content: [{type: "text", text: "..."}]}}
  if (event.type === "assistant" && event.message?.content) {
    const parts = event.message.content
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text);
    const joined = parts.join("");
    return unseen(joined, false);
  }

  // Streaming delta {type: "content_block_delta", delta: {type: "text_delta", text: "..."}}
  if (
    event.type === "content_block_delta" &&
    event.delta?.type === "text_delta"
  ) {
    return unseen(event.delta.text, true);
  }

  return null;
}
