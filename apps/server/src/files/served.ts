import { Clock, Effect, Encoding, Result, Schema } from "effect";
import * as M from "@talkto/api/models";
import * as Model from "./model.js";
import * as Telemetry from "../telemetry.js";
import * as R2 from "./r2.js";
import * as Transfers from "./transfers.js";
import * as WakeCrypto from "../wakes/crypto.js";

/**
 * The served store's default limit: celld takes a request body of at most 1 GiB, and one link
 * uploads one object in one request. 1 MiB below it leaves room for nothing to round up past it.
 */
export const defaultMaxBytes = 2 ** 30 - 2 ** 20;
/** Where served links live; the route answers only under this prefix. */
export const pathPrefix = "/v1/transfer-objects/";

/**
 * What one served link allows, signed into its token together with the object it opens. An
 * upload writes exactly `bytes`; a download reads the object as an attachment saved under
 * `fileName`, or under the bare `attachment` disposition when it is null. Both stop working at
 * `expiresAt`, in Unix seconds.
 */
export type Grant =
  | { readonly operation: "upload"; readonly bytes: number; readonly expiresAt: number }
  | {
      readonly operation: "download";
      readonly fileName: string | null;
      readonly expiresAt: number;
    };
/** A token checked against its object: what it grants, or why it grants nothing. */
export type Checked =
  | { readonly kind: "valid"; readonly grant: Grant }
  | { readonly kind: "expired" }
  | { readonly kind: "invalid" };

const text = new TextEncoder();
const macPattern = "[A-Za-z0-9_-]{43}";
const UploadToken = new RegExp(`^u\\.(\\d{1,12})\\.(\\d{1,16})\\.(${macPattern})$`);
const DownloadToken = new RegExp(`^d\\.(\\d{1,12})\\.([A-Za-z0-9_-]*)\\.(${macPattern})$`);

/** The HMAC key one server's links are signed with, derived where it is needed. */
export type ServerKeys = (serverId: M.ServerId) => Promise<CryptoKey>;
let loaded: { readonly raw: string; readonly keys: ServerKeys } | null = null;
/**
 * The deployment's transfer key, `TALKTO_TRANSFER_KEY`: 32 random bytes in base64 or base64url,
 * or null when it is unset or malformed. Each server's link key is HKDF-SHA-256 of it with the
 * server ID as the info, so any Worker checks a link without asking the server object, and one
 * server's key opens no other server's links.
 */
export const serverKeys = (raw: string | undefined): ServerKeys | null => {
  if (raw === undefined) return null;
  if (loaded?.raw === raw) return loaded.keys;
  const secret = WakeCrypto.parseKey(raw);
  if (secret === null) return null;
  let base: Promise<CryptoKey> | null = null;
  const keys: ServerKeys = async (serverId) =>
    crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: text.encode("talkto-transfer-v1"),
        info: text.encode(serverId),
      },
      await (base ??= crypto.subtle.importKey("raw", new Uint8Array(secret), "HKDF", false, [
        "deriveKey",
      ])),
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign", "verify"],
    );
  loaded = { raw, keys };
  return keys;
};

/** The token's readable part: operation, expiry, then the size or the encoded file name. */
const body = (grant: Grant) =>
  grant.operation === "upload"
    ? `u.${grant.expiresAt}.${grant.bytes}`
    : `d.${grant.expiresAt}.${grant.fileName === null ? "" : Encoding.encodeBase64Url(text.encode(grant.fileName))}`;
/** What the MAC covers: a version, the object the link opens, and the token's readable part. */
const signed = (object: Transfers.TransferObject, readable: string) =>
  text.encode(
    `talkto-transfer-v1\n${object.serverId}\n${object.transferId}\n${object.part}\n${readable}`,
  );

/** A link token for `object`: the grant in plain text, then its HMAC-SHA-256 in base64url. */
export const sign = async (key: CryptoKey, object: Transfers.TransferObject, grant: Grant) => {
  const readable = body(grant);
  const mac = await crypto.subtle.sign("HMAC", key, signed(object, readable));
  return `${readable}.${Encoding.encodeBase64Url(new Uint8Array(mac))}`;
};

/** The signed file name; the MAC already vouched for the bytes, so only the base64 can fail. */
const decodeName = (encoded: string): string | null | undefined => {
  if (encoded === "") return null;
  const decoded = Encoding.decodeBase64Url(encoded);
  return Result.isFailure(decoded) ? undefined : new TextDecoder().decode(decoded.success);
};
/**
 * Check a token against the object its path names. The MAC is compared by Web Crypto's verify,
 * in constant time, before anything in the token is believed; only then does expiry count.
 */
export const check = async (
  key: CryptoKey,
  object: Transfers.TransferObject,
  token: string,
  nowSeconds: number,
): Promise<Checked> => {
  const upload = UploadToken.exec(token);
  const download = upload === null ? DownloadToken.exec(token) : null;
  const parts = upload ?? download;
  if (parts === null) return { kind: "invalid" };
  const [, expires = "", field = "", mac = ""] = parts;
  const tag = Encoding.decodeBase64Url(mac);
  if (Result.isFailure(tag)) return { kind: "invalid" };
  const readable = token.slice(0, token.length - mac.length - 1);
  const authentic = await crypto.subtle.verify(
    "HMAC",
    key,
    new Uint8Array(tag.success),
    signed(object, readable),
  );
  if (!authentic) return { kind: "invalid" };
  const expiresAt = Number(expires);
  if (nowSeconds > expiresAt) return { kind: "expired" };
  if (upload !== null)
    return { kind: "valid", grant: { operation: "upload", bytes: Number(field), expiresAt } };
  const fileName = decodeName(field);
  return fileName === undefined
    ? { kind: "invalid" }
    : { kind: "valid", grant: { operation: "download", fileName, expiresAt } };
};

/** How long an upload's lease lasts without a renewal; a crashed upload frees its object then. */
export const leaseMillis = 2 * 60_000;
/** How often a running upload renews its lease, well inside `leaseMillis`. */
export const renewMillis = 30_000;
/**
 * One upload's claim on the object it writes, kept by the server object under `leaseName`. An
 * object is free (no lease, or one past `until`) or held by one `attempt`. Only the holder
 * writes, and a holder whose write fails deletes only its own bytes, so two requests on one link
 * never overwrite or delete each other. Deleting the server closes every lease.
 */
export interface UploadLease {
  readonly attempt: string;
  /** Unix milliseconds. */
  readonly until: number;
}
/** The server object's answer to an upload asking to begin. */
export type Admission =
  | { readonly kind: "admitted"; readonly attempt: string }
  | { readonly kind: "busy" }
  | { readonly kind: "closed" };
/** Whether an upload still holds its lease: `lost` once it expired, `closed` once the server is deleted. */
export type Claim = "held" | "lost" | "closed";
/** Where the server object keeps one object's lease. */
export const leaseName = (transferId: M.TransferId, part: Transfers.ObjectPart) =>
  `upload:${transferId}/${part}`;
/** A new lease for `attempt` when the object is free at `now`, or null while another holds it. */
export const admit = (
  current: UploadLease | undefined,
  attempt: string,
  now: number,
): UploadLease | null =>
  current !== undefined && current.until > now ? null : { attempt, until: now + leaseMillis };
/** Whether `attempt` holds `current` at `now`. */
export const holds = (current: UploadLease | undefined, attempt: string, now: number) =>
  current !== undefined && current.attempt === attempt && current.until > now;

/** The path of a served link: the object's owners, then the token, then which object. */
export const linkPath = (object: Transfers.TransferObject, token: string) =>
  `${pathPrefix}${object.serverId}/${object.transferId}/${token}/${object.part}`;
const LinkPath = Schema.Tuple([M.ServerId, M.TransferId, Schema.String, Transfers.ObjectPart]);
/** The object and token a request path names, or null for any other path. */
export const parsePath = (
  pathname: string,
): { readonly object: Transfers.TransferObject; readonly token: string } | null => {
  if (!pathname.startsWith(pathPrefix)) return null;
  const parsed = Schema.decodeUnknownOption(LinkPath)(pathname.slice(pathPrefix.length).split("/"));
  if (parsed._tag === "None") return null;
  const [serverId, transferId, token, part] = parsed.value;
  return { object: { serverId, transferId, part }, token };
};

/** The served store's settings: the bucket, the link keys, the address links start with, and the limit. */
export interface ServedSettings {
  readonly bucket: R2Bucket;
  readonly keys: ServerKeys;
  /** The deployment's own origin; links are same-origin with the dashboard and the API. */
  readonly origin: string;
  readonly maxBytes: number;
}
/**
 * A store for runtimes that cannot presign, such as celld: links point at this Worker, which
 * checks the token and moves the bytes between the agent and the bucket binding itself.
 */
export const make = (settings: ServedSettings) => {
  const { origin, maxBytes, keys } = settings;
  const link = Effect.fn("Served.link")(function* (
    operation: string,
    object: Transfers.TransferObject,
    grant: (expiresAt: number) => Grant,
    seconds: number,
  ) {
    const expiresAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) + seconds;
    const token = yield* Effect.tryPromise({
      try: async () => sign(await keys(object.serverId), object, grant(expiresAt)),
      catch: (cause) =>
        Telemetry.withCause(
          new Model.FileStoreFailure({
            message: "The transfer store could not complete the operation.",
            operation,
            provider: "served",
            code: null,
            failureKind: Telemetry.rejectionKind(cause) ?? "unclassified",
          }),
          cause,
        ),
    });
    return `${origin}${linkPath(object, token)}`;
  });
  return Transfers.TransferStore.of({
    uploadUrl: (object, bytes) =>
      link(
        "uploadUrl",
        object,
        (expiresAt) => ({ operation: "upload", bytes, expiresAt }),
        Transfers.linkSeconds,
      ),
    downloadUrl: (object, options = {}) =>
      link(
        "downloadUrl",
        object,
        (expiresAt) => ({ operation: "download", fileName: options.fileName ?? null, expiresAt }),
        options.seconds ?? Transfers.linkSeconds,
      ),
    ...R2.objects(settings.bucket),
    maxBytes: Effect.succeed(maxBytes),
  });
};
