import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_PRESET,
  VOICE_PRESETS,
  guessLanguage,
  voiceFor,
} from "../../server/tts.js";

test("every voice preset has a complete, valid pair", () => {
  assert.ok(VOICE_PRESETS[DEFAULT_PRESET]);
  for (const [id, preset] of Object.entries(VOICE_PRESETS)) {
    assert.match(id, /^(female|male)-[a-z]+$/);
    assert.ok(["female", "male"].includes(preset.gender));
    assert.match(preset.en, /^en-[A-Z]{2}-[A-Za-z]+Neural$/);
    assert.match(preset.zh, /^zh-(CN|TW)-[A-Za-z]+Neural$/);
  }
});

test("voiceFor routes Chinese variants and falls back safely", () => {
  const preset = "male-yunxi";
  assert.equal(voiceFor("en", preset), VOICE_PRESETS[preset].en);
  assert.equal(voiceFor("zh", preset), VOICE_PRESETS[preset].zh);
  assert.equal(voiceFor("zh-tw", preset), VOICE_PRESETS[preset].zh);
  assert.equal(
    voiceFor("en", "missing-preset"),
    VOICE_PRESETS[DEFAULT_PRESET].en,
  );
});

test("guessLanguage distinguishes CJK from non-CJK text", () => {
  assert.equal(guessLanguage("你好，iris"), "zh");
  assert.equal(guessLanguage("hello, iris"), "en");
  assert.equal(guessLanguage(""), "en");
});
