import assert from "node:assert/strict";
import test from "node:test";

import { createRememberStream } from "../../server/streams.js";

test("remember stream hides split bodies and emits completed facts once", () => {
  const stream = createRememberStream();
  assert.deepEqual(stream.push("Hello <remember>The user "), {
    text: "Hello ",
    facts: [],
  });
  assert.deepEqual(stream.push("likes tea</remember> world"), {
    text: " world",
    facts: ["The user likes tea"],
  });
  assert.deepEqual(
    stream.push("<remember>One</remember><remember>Two</remember>."),
    { text: ".", facts: ["One", "Two"] },
  );
});

test("unfinished remember data is never exposed on flush", () => {
  const stream = createRememberStream();
  assert.deepEqual(stream.push("visible<remember>private"), {
    text: "visible",
    facts: [],
  });
  assert.equal(stream.flush(), undefined);
});
