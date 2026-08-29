import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_SETTINGS_BYTES,
  MAX_TEXT_BYTES,
  OrderedTaskQueue,
  QueueClosedError,
  QueueLimitError,
  SlidingWindowRateLimiter,
  decodeAudioBase64,
  validateSettingsContent,
  validateUserText,
} from "../../server/limits.js";

function pcmWav(samples = [0, 1, -1, 100]) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, 44 + index * 2));
  return buffer;
}

test("ordered queue is FIFO, bounded, and discards queued work on close", async () => {
  const queue = new OrderedTaskQueue(2);
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = queue.enqueue(async () => {
    order.push("first-start");
    await gate;
    order.push("first-end");
  });
  const second = queue.enqueue(async () => order.push("second"));
  await assert.rejects(queue.enqueue(async () => {}), QueueLimitError);
  queue.close();
  release();
  await first;
  await assert.rejects(second, QueueClosedError);
  assert.deepEqual(order, ["first-start", "first-end"]);
  await assert.rejects(queue.enqueue(async () => {}), QueueClosedError);
});

test("sliding window limiter releases capacity after the window", () => {
  const limiter = new SlidingWindowRateLimiter(2, 1000);
  assert.equal(limiter.take(0), true);
  assert.equal(limiter.take(1), true);
  assert.equal(limiter.take(999), false);
  assert.equal(limiter.take(1000), true);
});

test("text and settings input enforce byte limits", () => {
  assert.equal(validateUserText(" hello "), " hello ");
  assert.throws(() => validateUserText("   "), TypeError);
  assert.throws(() => validateUserText("x".repeat(MAX_TEXT_BYTES + 1)), RangeError);
  assert.equal(validateSettingsContent(""), "");
  assert.throws(() => validateSettingsContent(undefined), TypeError);
  assert.throws(
    () => validateSettingsContent("x".repeat(MAX_SETTINGS_BYTES + 1)),
    RangeError,
  );
});

test("audio decoder accepts only exact 16 kHz mono PCM16 WAV", () => {
  const wav = pcmWav();
  assert.deepEqual(decodeAudioBase64(wav.toString("base64")), wav);
  assert.throws(() => decodeAudioBase64("not base64"), TypeError);
  const stereo = pcmWav();
  stereo.writeUInt16LE(2, 22);
  assert.throws(() => decodeAudioBase64(stereo.toString("base64")), TypeError);
  assert.throws(() => decodeAudioBase64(pcmWav([]).toString("base64")), TypeError);
});
