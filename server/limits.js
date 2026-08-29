export const MAX_TEXT_BYTES = 16 * 1024;
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
export const MAX_WS_PAYLOAD_BYTES = 6 * 1024 * 1024;
export const MAX_SETTINGS_BYTES = 256 * 1024;
export const MAX_INBOUND_TASKS = 4;
export const MAX_TURN_TASKS = 4;
export const MAX_STT_CONCURRENCY = 2;
export const MAX_USER_REQUESTS_PER_MINUTE = 24;

export class QueueLimitError extends Error {
  constructor(message = "too many pending requests") {
    super(message);
    this.name = "QueueLimitError";
    this.code = "QUEUE_FULL";
  }
}

export class QueueClosedError extends Error {
  constructor(message = "connection closed") {
    super(message);
    this.name = "QueueClosedError";
    this.code = "QUEUE_CLOSED";
  }
}

/** Small explicit FIFO whose queued work can be discarded on socket close. */
export class OrderedTaskQueue {
  #items = [];
  #running = false;
  #closed = false;

  constructor(maxPending) {
    this.maxPending = maxPending;
  }

  get pending() {
    return this.#items.length + (this.#running ? 1 : 0);
  }

  enqueue(task) {
    if (this.#closed) return Promise.reject(new QueueClosedError());
    if (this.pending >= this.maxPending) {
      return Promise.reject(new QueueLimitError());
    }
    return new Promise((resolve, reject) => {
      this.#items.push({ task, resolve, reject });
      this.#drain();
    });
  }

  close(error = new QueueClosedError()) {
    if (this.#closed) return;
    this.#closed = true;
    for (const item of this.#items.splice(0)) item.reject(error);
  }

  async #drain() {
    if (this.#running || this.#closed) return;
    const item = this.#items.shift();
    if (!item) return;
    this.#running = true;
    try {
      item.resolve(await item.task());
    } catch (error) {
      item.reject(error);
    } finally {
      this.#running = false;
      if (!this.#closed) this.#drain();
    }
  }
}

/** Global bounded-concurrency FIFO, used to keep STT subprocesses under control. */
export class ConcurrencyLimiter {
  #active = 0;
  #items = [];

  constructor(maxConcurrent, maxQueued = 32) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueued = maxQueued;
  }

  run(task, isActive = () => true) {
    if (!isActive()) return Promise.reject(new QueueClosedError());
    if (this.#items.length >= this.maxQueued) {
      return Promise.reject(new QueueLimitError("speech recognition is busy"));
    }
    return new Promise((resolve, reject) => {
      this.#items.push({ task, isActive, resolve, reject });
      this.#drain();
    });
  }

  #drain() {
    while (this.#active < this.maxConcurrent && this.#items.length > 0) {
      const item = this.#items.shift();
      if (!item.isActive()) {
        item.reject(new QueueClosedError());
        continue;
      }
      this.#active++;
      Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.#active--;
          this.#drain();
        });
    }
  }
}

/** Per-connection sliding-window limiter for model/STT-triggering messages. */
export class SlidingWindowRateLimiter {
  #timestamps = [];

  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  take(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this.#timestamps.length && this.#timestamps[0] <= cutoff) {
      this.#timestamps.shift();
    }
    if (this.#timestamps.length >= this.limit) return false;
    this.#timestamps.push(now);
    return true;
  }
}

export function decodeAudioBase64(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("audio data is required");
  }
  // Bound before decoding. Base64 has at most four encoded chars per
  // three bytes; two extra quanta cover padding safely.
  if (value.length > Math.ceil(MAX_AUDIO_BYTES / 3) * 4 + 8) {
    throw new RangeError("audio is too large");
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new TypeError("audio data is not valid base64");
  }
  const audio = Buffer.from(value, "base64");
  if (audio.length === 0 || audio.length > MAX_AUDIO_BYTES) {
    throw new RangeError("audio is too large");
  }
  return validatePcmWav(audio);
}

/** Accept only the exact PCM format emitted by web/public/vad.js. */
export function validatePcmWav(audio) {
  if (!Buffer.isBuffer(audio) || audio.length < 44) {
    throw new TypeError("audio is not a valid WAV file");
  }
  if (
    audio.toString("ascii", 0, 4) !== "RIFF" ||
    audio.toString("ascii", 8, 12) !== "WAVE" ||
    audio.toString("ascii", 12, 16) !== "fmt " ||
    audio.toString("ascii", 36, 40) !== "data"
  ) {
    throw new TypeError("audio is not a supported WAV file");
  }
  const declaredRiffSize = audio.readUInt32LE(4) + 8;
  const formatSize = audio.readUInt32LE(16);
  const audioFormat = audio.readUInt16LE(20);
  const channels = audio.readUInt16LE(22);
  const sampleRate = audio.readUInt32LE(24);
  const byteRate = audio.readUInt32LE(28);
  const blockAlign = audio.readUInt16LE(32);
  const bitsPerSample = audio.readUInt16LE(34);
  const dataSize = audio.readUInt32LE(40);
  if (
    declaredRiffSize !== audio.length ||
    formatSize !== 16 ||
    audioFormat !== 1 ||
    channels !== 1 ||
    sampleRate !== 16000 ||
    byteRate !== 32000 ||
    blockAlign !== 2 ||
    bitsPerSample !== 16 ||
    dataSize === 0 ||
    dataSize !== audio.length - 44
  ) {
    throw new TypeError("audio must be 16 kHz mono PCM16 WAV");
  }
  return audio;
}

export function validateUserText(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError("message is empty");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) {
    throw new RangeError("message is too large");
  }
  return value;
}

export function validateSettingsContent(value) {
  if (typeof value !== "string") throw new TypeError("content must be text");
  if (Buffer.byteLength(value, "utf8") > MAX_SETTINGS_BYTES) {
    throw new RangeError("settings content is too large");
  }
  return value;
}
