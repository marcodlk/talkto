import { run } from "@talkto/telemetry/effect";
import type * as M from "@talkto/api/models";
import * as SignalGuard from "./signal-guard.js";

/**
 * Whether a server ID names one of this deployment's live servers, answered without waking any
 * server object. The public routes ahead of sign-in (review files, served transfer links) ask it
 * before any server object, so a guessed ID instantiates nothing: a 404 for review files, and a
 * 403 for a transfer link, whose MAC is checked even earlier. It rejects while the directory is
 * unavailable, and each route answers 503.
 */
export type Known = (serverId: M.ServerId) => Promise<boolean>;

/** The hosted Worker's servers: the directory's cached check (signal-guard.ts `exists`). */
export const hosted =
  (env: Env): Known =>
  (serverId) =>
    run(SignalGuard.exists(env.PLATFORM, serverId));

/** A local deployment's one configured server. */
export const only =
  (configured: M.ServerId): Known =>
  async (serverId) =>
    serverId === configured;
