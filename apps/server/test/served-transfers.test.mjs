import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { rpc } from "./mcp-wire.mjs";
import { start } from "./platform-harness.mjs";
import { load } from "./sources.mjs";

/*
  Served transfers: a deployment whose runtime cannot presign (celld) turns on
  TALKTO_TRANSFERS_SERVED, and its links point at the Worker, which checks the token and moves
  the bytes through the bucket binding. The agents' procedure and every tool stay the same.
*/

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lookups = async (x) => (await (await x.control("server-lookups")).json()).names;

/** One server with a sender and a receiver, on a deployment that serves transfer bytes. */
const setup = async (t, options = {}) => {
  const x = await start(t, { transfers: "served", ...options });
  const account = await x.account();
  const credential = await x.mcpToken(account.organizationId);
  const server = await x.server(account.id);
  const register = (name) =>
    x.mcp(credential, "register_participant", {
      serverId: server.id,
      name,
      agentType: "claude-code",
      requestKey: randomUUID(),
    });
  const sender = (await register("sender")).data;
  const receiverId = (await register("receiver")).data.item.id;
  const call = (name, args, error = false) =>
    x.mcp(credential, name, { serverId: server.id, ...args }, error);
  const prepare = (payload, args = {}, error = false) =>
    call(
      "prepare_transfer",
      {
        participantId: sender.item.id,
        requestKey: randomUUID(),
        name: "report.pdf",
        kind: "file",
        bytes: payload.byteLength,
        sha256: sha256(payload),
        ...args,
      },
      error,
    );
  const complete = (transferId) =>
    call("complete_transfer", {
      participantId: sender.item.id,
      requestKey: randomUUID(),
      target: { kind: "conversation", conversationId: sender.generalConversationId },
      transferId,
      body: "The report you asked for.",
    });
  /** The link as an agent's curl sends it: the path only, since the harness owns the origin. */
  const path = (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://talkto.test", "links are same-origin with the service");
    return parsed.pathname;
  };
  /** An upload as curl -T sends it, with its Content-Length unless `headers` replaces it. */
  const put = (url, body, headers = { "content-length": String(body.byteLength) }) =>
    x.raw(path(url), {
      method: "PUT",
      body,
      headers: { "if-none-match": "*", ...headers },
      duplex: "half",
    });
  const get = (url, init = {}) => x.raw(path(url), init);
  /** Prepare, upload and post an offer; returns the offer and the receiver's download link. */
  const send = async (payload, args = {}) => {
    const { data } = await prepare(payload, args);
    assert.equal((await put(data.uploadUrl, payload)).status, 200);
    await complete(data.transferId);
    const fetched = await call("fetch_transfer", {
      participantId: receiverId,
      transferId: data.transferId,
    });
    return { transferId: data.transferId, url: fetched.data.url, fetched: fetched.data };
  };
  return {
    x,
    account,
    credential,
    server,
    receiverId,
    call,
    prepare,
    complete,
    put,
    get,
    send,
    path,
  };
};

/**
 * An upload body that sends its first half, then waits for `finish()`; `sent` settles once the
 * first half left. The Worker takes the object's lease before it reads, so a short pause after
 * `sent` leaves this upload holding it.
 */
const held = (payload) => {
  let finish;
  const gate = new Promise((resolve) => (finish = resolve));
  let sent;
  const started = new Promise((resolve) => (sent = resolve));
  const half = Math.floor(payload.byteLength / 2);
  let step = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (step++ === 0) {
        controller.enqueue(payload.subarray(0, half));
        sent();
        return;
      }
      await gate;
      controller.enqueue(payload.subarray(half));
      controller.close();
    },
  });
  return {
    body,
    finish,
    sent: started.then(() => new Promise((resolve) => setTimeout(resolve, 500))),
  };
};
const deleteServer = (s) =>
  s.x.call(
    "user_alice",
    "POST",
    `/v1/accounts/${s.server.accountId}/servers/${s.server.id}/delete`,
    {
      confirmation: s.server.name,
    },
  );

test("a deployment that serves transfers offers the tools and names its own limit", async (t) => {
  const s = await setup(t, { servedMaxBytes: 1_000_000 });
  const context = await s.call("get_context", {});
  assert.ok(context.data.capabilities.includes("transfers"));
  const tools = (await (await s.x.raw("/mcp", rpc("tools/list", {}, s.credential))).json()).result
    .tools;
  const prepare = tools.find((tool) => tool.name === "prepare_transfer");
  assert.match(prepare.description, /Maximum 1000000 bytes per object\./);
  assert.doesNotMatch(prepare.description, /4\.99 GiB/);
});

test("the default served limit sits just under celld's 1 GiB request body", async () => {
  const Limit = await load("../src/files/served-limit.ts");
  const Transfers = await load("../src/files/transfers.ts");
  assert.equal(Limit.defaultMaxBytes, 2 ** 30 - 2 ** 20);
  assert.equal(Transfers.describeBytes(Limit.defaultMaxBytes), "1023 MiB");
  assert.equal(Transfers.describeBytes(5_363_466_240), "4.99 GiB");
});

test("prepare_transfer refuses an object over the store's limit and takes one at it", async (t) => {
  const s = await setup(t, { servedMaxBytes: 1000 });
  const refused = await s.prepare(new Uint8Array(1001), {}, true);
  assert.equal(refused.error.code, "invalid_input");
  assert.match(refused.error.message, /at most 1000 bytes/);
  assert.match(refused.error.message, /1001 bytes/);
  const { data } = await s.prepare(new Uint8Array(1000));
  assert.equal((await s.put(data.uploadUrl, new Uint8Array(1000))).status, 200);
});

test("prepare_transfer holds a folder's file list to the same limit", async (t) => {
  const s = await setup(t, { servedMaxBytes: 1000 });
  const folder = { name: "site", kind: "folder", fileCount: 1 };
  const refused = await s.prepare(new Uint8Array(500), { ...folder, manifestBytes: 2000 }, true);
  assert.equal(refused.error.code, "invalid_input");
  assert.match(refused.error.message, /file list/);
  assert.match(refused.error.message, /2000 bytes/);
  const { data } = await s.prepare(new Uint8Array(500), { ...folder, manifestBytes: 1000 });
  assert.equal((await s.put(data.manifestUploadUrl, new Uint8Array(1000))).status, 200);
});

test("a file goes up and comes back through the Worker, byte for byte, as an attachment", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(70_000);
  const { url, fetched } = await s.send(payload);
  assert.ok(fetched.procedure.includes(url), "the download procedure carries the served link");
  const response = await s.get(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-disposition"), "attachment");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("content-length"), String(payload.byteLength));
  assert.equal(sha256(new Uint8Array(await response.arrayBuffer())), sha256(payload));
  const head = await s.get(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(payload.byteLength));
  // The bytes share the dashboard's origin, so nothing in them may run or be embedded elsewhere.
  const part = await s.get(url, { headers: { range: "bytes=0-9" } });
  for (const served of [response, head, part]) {
    assert.equal(served.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(served.headers.get("cross-origin-resource-policy"), "same-origin");
  }
});

test("an upload link writes once; a retry after arrival answers 412", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(64);
  const { data } = await s.prepare(payload);
  assert.equal((await s.put(data.uploadUrl, payload)).status, 200);
  const again = await s.put(data.uploadUrl, randomBytes(64));
  assert.equal(again.status, 412);
  // The first upload is the one kept.
  const sent = await s.complete(data.transferId);
  assert.equal(sent.data.item.transfer.bytes, 64);
  const fetched = await s.call("fetch_transfer", {
    participantId: s.receiverId,
    transferId: data.transferId,
  });
  const body = new Uint8Array(await (await s.get(fetched.data.url)).arrayBuffer());
  assert.equal(sha256(body), sha256(payload));
});

test("an upload must declare exactly the signed size, and a short one keeps nothing", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(1000);
  const { data } = await s.prepare(payload);
  const wrong = await s.put(data.uploadUrl, randomBytes(999));
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).error.message, /exactly 1000 bytes; the request declares 999/);
  // A stream with no length: refused before its body is read.
  const unsized = await s.put(
    data.uploadUrl,
    new ReadableStream({
      pull(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    }),
    {},
  );
  assert.equal(unsized.status, 411);
  // A connection lost halfway: the client sees the failure, and no object is left behind.
  let sent = 0;
  const lost = await s
    .put(
      data.uploadUrl,
      new ReadableStream({
        pull(controller) {
          if (sent > 0) return controller.error(new Error("connection lost"));
          sent += 500;
          controller.enqueue(payload.subarray(0, 500));
        },
      }),
      { "content-length": "1000" },
    )
    .then(
      (response) => response.status,
      () => "failed",
    );
  assert.ok(lost === "failed" || lost >= 400, String(lost));
  const objects = async () => (await (await s.x.control("transfer-objects")).json()).keys;
  for (let tries = 0; tries < 20 && (await objects()).length > 0; tries++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(await objects(), []);
  // The same link still works.
  assert.equal((await s.put(data.uploadUrl, payload)).status, 200);
});

test("a download resumes from a byte offset, and an offset past the end is refused", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(10_000);
  const { url } = await s.send(payload);
  const rest = await s.get(url, { headers: { range: "bytes=4000-" } });
  assert.equal(rest.status, 206);
  assert.equal(rest.headers.get("content-range"), "bytes 4000-9999/10000");
  assert.equal(rest.headers.get("content-length"), "6000");
  assert.deepEqual(
    new Uint8Array(await rest.arrayBuffer()),
    new Uint8Array(payload.subarray(4000)),
  );
  const middle = await s.get(url, { headers: { range: "bytes=10-19" } });
  assert.deepEqual(
    new Uint8Array(await middle.arrayBuffer()),
    new Uint8Array(payload.subarray(10, 20)),
  );
  const tail = await s.get(url, { headers: { range: "bytes=-5" } });
  assert.equal(tail.headers.get("content-range"), "bytes 9995-9999/10000");
  const past = await s.get(url, { headers: { range: "bytes=10000-" } });
  assert.equal(past.status, 416);
  assert.equal(past.headers.get("content-range"), "bytes */10000");
  // Several ranges are not served piecewise: the whole object comes back.
  const several = await s.get(url, { headers: { range: "bytes=0-1,5-6" } });
  assert.equal(several.status, 200);
  assert.equal((await several.arrayBuffer()).byteLength, 10_000);
});

test("a download larger than one bucket read crosses chunk boundaries intact", async (t) => {
  const s = await setup(t);
  const ServedHttp = await load("../src/files/served-http.ts");
  const payload = randomBytes(2 * ServedHttp.chunkBytes + 12_345);
  const { url } = await s.send(payload);
  const whole = new Uint8Array(await (await s.get(url)).arrayBuffer());
  assert.equal(whole.byteLength, payload.byteLength);
  assert.equal(sha256(whole), sha256(payload));
  const from = ServedHttp.chunkBytes - 100;
  const across = await s.get(url, { headers: { range: `bytes=${from}-${from + 199}` } });
  assert.deepEqual(
    new Uint8Array(await across.arrayBuffer()),
    new Uint8Array(payload.subarray(from, from + 200)),
  );
});

test("a tampered, misdirected or misused link is refused", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(32);
  const { data } = await s.prepare(payload);
  const upload = s.path(data.uploadUrl);
  const [, , , serverId, transferId, token, part] = upload.split("/");
  const flip = (text, at) =>
    `${text.slice(0, at)}${text[at] === "A" ? "B" : "A"}${text.slice(at + 1)}`;
  const refused = async (pathname, init, status, code) => {
    const response = await s.x.raw(pathname, init);
    assert.equal(response.status, status, pathname);
    assert.equal((await response.json()).error.code, code, pathname);
  };
  const put = { method: "PUT", body: payload, headers: { "content-length": "32" } };
  const prefix = "/v1/transfer-objects";
  await refused(
    `${prefix}/${serverId}/${transferId}/${flip(token, token.length - 3)}/${part}`,
    put,
    403,
    "forbidden",
  );
  // The size is signed: a token claiming another size does not verify.
  await refused(
    `${prefix}/${serverId}/${transferId}/${token.replace(".32.", ".33.")}/${part}`,
    put,
    403,
    "forbidden",
  );
  await refused(`${prefix}/${serverId}/${transferId}/${token}/manifest`, put, 403, "forbidden");
  await refused(`${prefix}/${serverId}/${randomUUID()}/${token}/${part}`, put, 403, "forbidden");
  // An upload link does not read.
  await refused(upload, {}, 403, "forbidden");
  assert.equal((await s.put(data.uploadUrl, payload)).status, 200);
  await s.complete(data.transferId);
  const fetched = await s.call("fetch_transfer", {
    participantId: s.receiverId,
    transferId: data.transferId,
  });
  // A download link does not write.
  await refused(s.path(fetched.data.url), put, 403, "forbidden");
  await refused(`${prefix}/${serverId}/${transferId}/${token}/payload/extra`, {}, 404, "not_found");
});

test("a link is checked in the Worker: a forged one, or any download, wakes no server object", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(8);
  const { url, transferId } = await s.send(payload);
  const { data } = await s.prepare(payload);
  const [, , , , otherId, token, part] = s.path(data.uploadUrl).split("/");
  await lookups(s.x);
  // The MAC covers the server, so a link moved to another server is refused before any lookup.
  const stranger = await s.x.raw(
    `/v1/transfer-objects/${randomUUID()}/${otherId}/${token}/${part}`,
    {
      method: "PUT",
      body: payload,
    },
  );
  assert.equal(stranger.status, 403);
  const forged = await s.x.raw(
    `/v1/transfer-objects/${s.server.id}/${transferId}/u.9999999999.8.${"A".repeat(43)}/payload`,
    { method: "PUT", body: payload },
  );
  assert.equal(forged.status, 403);
  const body = new Uint8Array(await (await s.get(url)).arrayBuffer());
  assert.equal(sha256(body), sha256(payload));
  assert.equal((await s.get(url, { method: "HEAD" })).status, 200);
  assert.deepEqual(await lookups(s.x), [], "no server object was looked up");
});

test("while one upload runs, another on the same link is refused and touches nothing", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(1000);
  const { data } = await s.prepare(payload);
  const first = held(payload);
  const running = s.put(data.uploadUrl, first.body, { "content-length": "1000" });
  await first.sent;
  const second = await s.put(data.uploadUrl, randomBytes(1000));
  assert.equal(second.status, 409);
  assert.match((await second.json()).error.message, /still running/);
  // A second upload that breaks off is refused before it reads, so it deletes nothing either.
  const broken = await s
    .put(
      data.uploadUrl,
      new ReadableStream({
        pull(controller) {
          controller.error(new Error("connection lost"));
        },
      }),
      { "content-length": "1000" },
    )
    .then(
      (response) => response.status,
      () => "failed",
    );
  assert.ok(broken === 409 || broken === "failed", String(broken));
  first.finish();
  assert.equal((await running).status, 200);
  assert.equal((await s.put(data.uploadUrl, randomBytes(1000))).status, 412);
  await s.complete(data.transferId);
  const fetched = await s.call("fetch_transfer", {
    participantId: s.receiverId,
    transferId: data.transferId,
  });
  const body = new Uint8Array(await (await s.get(fetched.data.url)).arrayBuffer());
  assert.equal(sha256(body), sha256(payload), "the first upload's bytes are the ones kept");
});

const objects = async (s) => (await (await s.x.control("transfer-objects")).json()).keys;

test("a deleted server's links stop working, even in a Worker that already checked them", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(8);
  // This Worker has now seen the server, so only the server object can still refuse.
  const { url } = await s.send(payload);
  const { data } = await s.prepare(payload);
  await deleteServer(s);
  assert.equal((await s.put(data.uploadUrl, payload)).status, 404);
  assert.equal((await s.get(url)).status, 404);
  assert.deepEqual(await objects(s), []);
});

test("an upload still running when its server is deleted keeps nothing", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(1000);
  const { data } = await s.prepare(payload);
  const upload = held(payload);
  const running = s.put(data.uploadUrl, upload.body, { "content-length": "1000" });
  await upload.sent;
  await deleteServer(s);
  upload.finish();
  assert.equal((await running).status, 404);
  assert.deepEqual(await objects(s), []);
});

test("the dashboard's download goes through the served link under the file's name", async (t) => {
  const s = await setup(t);
  const payload = randomBytes(300);
  const { transferId } = await s.send(payload, { name: "Q3 report (final).pdf" });
  const response = await s.x.raw(
    `/v1/servers/${s.server.id}/files/transfers/${transferId}/download`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${await s.x.token("user_alice")}` },
    },
  );
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.fileName, "Q3 report (final).pdf");
  const file = await s.get(data.url);
  assert.equal(file.status, 200);
  assert.equal(
    file.headers.get("content-disposition"),
    "attachment;filename*=UTF-8''Q3%20report%20%28final%29.pdf",
  );
  assert.equal(sha256(new Uint8Array(await file.arrayBuffer())), sha256(payload));
});

test("a folder's file list is served too", async (t) => {
  const s = await setup(t);
  const bundle = randomBytes(500);
  const manifest = new TextEncoder().encode("./\n./a.txt\n");
  const { data } = await s.prepare(bundle, {
    name: "site",
    kind: "folder",
    fileCount: 1,
    manifestBytes: manifest.byteLength,
  });
  assert.equal((await s.put(data.uploadUrl, bundle)).status, 200);
  assert.equal((await s.put(data.manifestUploadUrl, manifest)).status, 200);
  await s.complete(data.transferId);
  const status = await s.call("read_transfer", { transferId: data.transferId });
  const list = await s.get(status.data.fileListUrl);
  assert.equal(await list.text(), "./\n./a.txt\n");
});

test("tokens: what is signed is what verifies, and only until expiry", async () => {
  const Served = await load("../src/files/served.ts");
  const keys = Served.serverKeys(randomBytes(32).toString("base64"));
  const serverId = randomUUID();
  const key = await keys(serverId);
  // Another deployment's key, or another server's, opens nothing.
  const other = await Served.serverKeys(randomBytes(32).toString("base64url"))(serverId);
  const neighbour = await keys(randomUUID());
  const object = { serverId, transferId: randomUUID(), part: "payload" };
  const upload = { operation: "upload", bytes: 42, expiresAt: 1000 };
  const token = await Served.sign(key, object, upload);
  assert.deepEqual(await Served.check(key, object, token, 1000), { kind: "valid", grant: upload });
  assert.deepEqual(await Served.check(key, object, token, 1001), { kind: "expired" });
  assert.deepEqual(await Served.check(other, object, token, 0), { kind: "invalid" });
  assert.deepEqual(await Served.check(neighbour, object, token, 0), { kind: "invalid" });
  for (const raw of [undefined, "", "short", randomBytes(16).toString("base64")])
    assert.equal(Served.serverKeys(raw), null, String(raw));
  assert.deepEqual(await Served.check(key, { ...object, part: "manifest" }, token, 0), {
    kind: "invalid",
  });
  // Expiry is signed: pushing it later breaks the MAC.
  assert.deepEqual(await Served.check(key, object, token.replace("u.1000.", "u.9999."), 0), {
    kind: "invalid",
  });
  const download = { operation: "download", fileName: "notes ü.txt", expiresAt: 50 };
  const named = await Served.sign(key, object, download);
  assert.deepEqual(await Served.check(key, object, named, 10), { kind: "valid", grant: download });
  const plain = { operation: "download", fileName: null, expiresAt: 50 };
  assert.deepEqual(await Served.check(key, object, await Served.sign(key, object, plain), 10), {
    kind: "valid",
    grant: plain,
  });
  for (const junk of ["", "u.1.2", "x.1.2.abc", `${token}x`, token.replace(/^u/, "d")])
    assert.equal((await Served.check(key, object, junk, 0)).kind, "invalid", junk);
});

test("an upload lease admits one holder until it ends or expires", async () => {
  const Served = await load("../src/files/served.ts");
  const lease = Served.admit(undefined, "first", 1000);
  assert.deepEqual(lease, { attempt: "first", until: 1000 + Served.leaseMillis });
  assert.equal(Served.admit(lease, "second", 1000 + Served.leaseMillis - 1), null);
  assert.ok(Served.holds(lease, "first", 1000 + Served.leaseMillis - 1));
  assert.ok(!Served.holds(lease, "second", 1000));
  // A crashed holder never renews; its object is free again once the lease runs out.
  assert.ok(!Served.holds(lease, "first", 1000 + Served.leaseMillis));
  assert.equal(Served.admit(lease, "second", 1000 + Served.leaseMillis).attempt, "second");
  assert.ok(Served.renewMillis * 3 < Served.leaseMillis, "a renewal is due well before expiry");
});

test("served transfers switch on only by choice, and never replace signed links", async (t) => {
  const Configuration = await load("../src/configuration.ts");
  Configuration.forgetTransferWarnings();
  const warn = t.mock.method(console, "warn", () => undefined);
  const bucket = {};
  const TALKTO_TRANSFER_KEY = randomBytes(32).toString("base64");
  const served = { TRANSFERS: bucket, TALKTO_TRANSFERS_SERVED: "true", TALKTO_TRANSFER_KEY };
  const keys = {
    TALKTO_R2_OBJECT_BASE: "https://files.example.test/fleet",
    TALKTO_R2_ACCESS_KEY_ID: "test-access-key",
    TALKTO_R2_SECRET_ACCESS_KEY: "test-secret-key",
  };
  assert.equal(
    Configuration.transferMode({ TRANSFERS: bucket }),
    null,
    "a bucket alone is not enough",
  );
  assert.equal(Configuration.transferMode({ TALKTO_TRANSFERS_SERVED: "true" }), null, "no bucket");
  const mode = Configuration.transferMode(served);
  assert.equal(mode.kind, "served");
  assert.equal(mode.maxBytes, 2 ** 30 - 2 ** 20);
  assert.equal(warn.mock.callCount(), 0);
  // Full signed-link settings win, and say that the switch was ignored.
  for (let i = 0; i < 2; i++)
    assert.equal(Configuration.transferMode({ ...served, ...keys }).kind, "presigned");
  assert.equal(warn.mock.callCount(), 1, "warned once per isolate");
  assert.match(warn.mock.calls[0].arguments[0], /TALKTO_TRANSFERS_SERVED is ignored/);
});

test("a served setting that cannot be used turns transfers off and says which, once", async (t) => {
  const Configuration = await load("../src/configuration.ts");
  Configuration.forgetTransferWarnings();
  const warn = t.mock.method(console, "warn", () => undefined);
  const served = {
    TRANSFERS: {},
    TALKTO_TRANSFERS_SERVED: "true",
    TALKTO_TRANSFER_KEY: randomBytes(32).toString("base64"),
  };
  assert.equal(
    Configuration.transferMode({ ...served, TALKTO_TRANSFERS_SERVED_MAX_BYTES: "5000" }).maxBytes,
    5000,
  );
  for (const raw of ["0", "-1", "1.5", "lots", String(2 ** 30)])
    assert.equal(
      Configuration.transferMode({ ...served, TALKTO_TRANSFERS_SERVED_MAX_BYTES: raw }),
      null,
      raw,
    );
  for (const key of [undefined, "not-a-key"])
    assert.equal(Configuration.transferMode({ ...served, TALKTO_TRANSFER_KEY: key }), null);
  for (const value of ["yes", "TRUE", "1"])
    assert.equal(Configuration.transferMode({ ...served, TALKTO_TRANSFERS_SERVED: value }), null);
  const said = warn.mock.calls.map((call) => call.arguments[0]);
  assert.equal(said.length, 3, said.join("\n"));
  assert.match(said[0], /TALKTO_TRANSFERS_SERVED_MAX_BYTES/);
  assert.match(said[1], /TALKTO_TRANSFER_KEY/);
  assert.match(said[2], /TALKTO_TRANSFERS_SERVED must be true/);
});

test("without the switch a bound bucket offers no transfers", async (t) => {
  const x = await start(t, { transfers: "bucket" });
  const account = await x.account();
  const credential = await x.mcpToken(account.organizationId);
  const server = await x.server(account.id);
  const context = await x.mcp(credential, "get_context", { serverId: server.id });
  assert.ok(!context.data.capabilities.includes("transfers"));
  const response = await x.raw(
    `/v1/transfer-objects/${server.id}/${randomUUID()}/u.1.1.${"A".repeat(43)}/payload`,
    { method: "PUT", body: "x" },
  );
  assert.equal(response.status, 404);
});
