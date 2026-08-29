import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import {
  ClaudeSession,
  buildClaudeArgs,
  extractTextChunk,
  settingsBus,
} from "../../server/claude.js";

class FakeChild extends EventEmitter {
  constructor(onInput = () => {}) {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
    this.stdin = new Writable({
      write: (chunk, _encoding, done) => {
        onInput(chunk.toString(), this);
        done();
      },
    });
    queueMicrotask(() => this.emit("spawn"));
  }

  json(value) {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  kill(signal = "SIGTERM") {
    this.killed = true;
    queueMicrotask(() => this.emit("close", null, signal));
    return true;
  }
}

test("Claude arguments disable ambient capabilities and enable real deltas", () => {
  const args = buildClaudeArgs({
    model: "sonnet",
    sessionId: "11111111-1111-4111-8111-111111111111",
    systemPrompt: "Iris prompt",
    resume: false,
  });
  assert.ok(args.includes("--include-partial-messages"));
  assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2), ["--tools", ""]);
  assert.deepEqual(
    args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2),
    ["--setting-sources", ""],
  );
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(args.includes("--no-chrome"));
  assert.ok(args.includes("--system-prompt"));
  assert.equal(args.includes("--append-system-prompt"), false);
  assert.equal(args.includes("--safe-mode"), false);
  assert.equal(args.includes("--restricted"), false);
});

test("stream parser emits nested text deltas and suppresses duplicate final text", () => {
  const state = { emitted: "", sawDelta: false };
  const delta = (text) => ({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  });
  assert.equal(extractTextChunk(delta("Hel"), state), "Hel");
  assert.equal(extractTextChunk(delta("lo"), state), "lo");
  assert.equal(
    extractTextChunk({
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello" }] },
    }, state),
    null,
  );
  assert.equal(extractTextChunk({ type: "system", subtype: "init" }, state), null);
});

test("missing Claude executable rejects the turn instead of crashing", async () => {
  const spawnImpl = () => {
    const child = new FakeChild();
    queueMicrotask(() => {
      const error = new Error("spawn claude ENOENT");
      error.code = "ENOENT";
      child.emit("error", error);
      child.emit("close", -2, null);
    });
    return child;
  };
  const session = new ClaudeSession({
    sessionId: "11111111-1111-4111-8111-111111111111",
    systemPrompt: "test",
    spawnImpl,
    persist: false,
  });
  await assert.rejects(async () => {
    for await (const _chunk of session.send("hello")) {}
  }, /ENOENT/);
  await session.dispose();
});

test("late output from a cancelled child cannot enter the next turn", async () => {
  const children = [];
  const spawnImpl = () => {
    const index = children.length;
    const child = new FakeChild((_line, current) => {
      queueMicrotask(() => {
        current.json({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: index ? "new" : "old" } },
        });
        if (index) current.json({ type: "result", is_error: false });
      });
    });
    children.push(child);
    return child;
  };
  const session = new ClaudeSession({
    sessionId: "22222222-2222-4222-8222-222222222222",
    systemPrompt: "test",
    spawnImpl,
    persist: false,
  });

  const first = session.send("first");
  assert.deepEqual(await first.next(), { value: "old", done: false });
  await session.cancel();
  assert.equal((await first.next()).done, true);

  const secondChunks = [];
  const second = session.send("second");
  const pendingSecond = (async () => {
    for await (const chunk of second) secondChunks.push(chunk);
  })();
  while (children.length < 2) await new Promise((resolve) => setImmediate(resolve));
  children[0].json({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "-late-old" } },
  });
  await pendingSecond;
  assert.deepEqual(secondChunks, ["new"]);
  await session.dispose();
});

test("manual reset applies the exact session id returned by the API", async () => {
  const session = new ClaudeSession({
    sessionId: "33333333-3333-4333-8333-333333333333",
    systemPrompt: "test",
    persist: false,
  });
  const nextId = "44444444-4444-4444-8444-444444444444";
  settingsBus.emit("session-reset", nextId);
  assert.equal(session.sessionId, nextId);
  await session.dispose();
});
