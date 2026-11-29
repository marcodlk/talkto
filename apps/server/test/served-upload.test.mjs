import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { load } from "./sources.mjs";

/*
  The served upload route against a bucket that misbehaves on purpose. The bucket and the
  server object's lease are fakes, so each failure lands on one side at a known moment.
*/

// workerd's FixedLengthStream: a pass-through that fails on one byte more or fewer.
globalThis.FixedLengthStream ??= class extends TransformStream {
  constructor(length) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > length) throw new Error("too long");
        controller.enqueue(chunk);
      },
      flush() {
        if (seen !== length) throw new Error("too short");
      },
    });
  }
};

const meta = (await load("../src/responses.ts")).metadata("https://talkto.test");
const lease = () => {
  const calls = [];
  return {
    calls,
    begin: async () => (calls.push("begin"), { kind: "admitted", attempt: "a" }),
    renew: async () => (calls.push("renew"), "held"),
    end: async () => (calls.push("end"), "held"),
  };
};
/** A bucket whose `put` reads `take` bytes of the stream and then does `then`. */
const bucket = (take, then) => {
  const deleted = [];
  return {
    deleted,
    head: async () => null,
    delete: async (key) => void deleted.push(key),
    put: async (key, stream) => {
      const reader = stream.getReader();
      let read = 0;
      while (read < take) {
        const next = await reader.read();
        if (next.done) break;
        read += next.value.byteLength;
      }
      return then(reader);
    },
  };
};
const request = (payload) =>
  new Request("https://talkto.test/upload", {
    method: "PUT",
    body: new ReadableStream({
      start(controller) {
        for (let at = 0; at < payload.byteLength; at += 1000)
          controller.enqueue(payload.subarray(at, at + 1000));
        controller.close();
      },
    }),
    headers: { "content-length": String(payload.byteLength) },
    duplex: "half",
  });

test("a store that fails mid-upload answers 503, which curl retries, and keeps nothing", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(10_000);
  const store = bucket(3000, () => Promise.reject(new Error("S3 part upload timed out")));
  const held = lease();
  const response = await ServedHttp.upload(request(payload), store, "k", 10_000, held, meta);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "storage_unavailable");
  assert.deepEqual(store.deleted, ["k"]);
  assert.deepEqual(held.calls, ["begin", "end"], "the lease is released after the delete");
});

test("a store that stops reading cannot hold the upload open", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(10_000);
  const store = bucket(1000, () => new Promise(() => undefined));
  const started = Date.now();
  const response = await ServedHttp.upload(
    request(payload),
    store,
    "k",
    10_000,
    lease(),
    meta,
    200,
  );
  assert.equal(response.status, 503);
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
  assert.deepEqual(store.deleted, ["k"]);
});

test("a body that ends short is the client's fault: 400", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(4000);
  const store = bucket(Infinity, () => undefined);
  const short = new Request("https://talkto.test/upload", {
    method: "PUT",
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    }),
    headers: { "content-length": "10000" },
    duplex: "half",
  });
  const response = await ServedHttp.upload(short, store, "k", 10_000, lease(), meta);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /4000 bytes, not the 10000/);
});

test("a whole upload is stored once and its lease released", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(10_000);
  const store = bucket(Infinity, () => undefined);
  const held = lease();
  const response = await ServedHttp.upload(request(payload), store, "k", 10_000, held, meta);
  assert.equal(response.status, 200);
  assert.deepEqual(store.deleted, []);
  assert.deepEqual(held.calls, ["begin", "end"]);
});

/** A bucket holding `payload` whose ranged reads fail `failures` times before they work. */
const flaky = (payload, failures) => {
  let left = failures;
  return {
    head: async () => ({ size: payload.byteLength, httpEtag: '"e"' }),
    get: async (key, { range }) => {
      if (left-- > 0) throw new Error("read timed out");
      const bytes = payload.subarray(range.offset, range.offset + range.length);
      return { arrayBuffer: async () => bytes.slice().buffer };
    },
  };
};
const get = new Request("https://talkto.test/download");

test("a download rides out a failed bucket read", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(5000);
  const response = await ServedHttp.download(get, flaky(payload, 2), "k", null, meta);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array(payload));
});

test("a bucket that keeps failing ends the download instead of serving a short body", async () => {
  const ServedHttp = await load("../src/files/served-http.ts");
  const response = await ServedHttp.download(get, flaky(randomBytes(5000), 10), "k", null, meta);
  await assert.rejects(response.arrayBuffer());
});
