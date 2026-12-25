import { createHmac, timingSafeEqual } from "node:crypto";

export const RELOOP_TS_HEADER = "x-reloop-ts";
export const RELOOP_SIG_HEADER = "x-reloop-sig";
export const RELOOP_ACTOR_HEADER = "x-reloop-actor";

const DEFAULT_MAX_DRIFT_SECONDS = 300;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;

export function buildSignaturePayload(params: {
  ts: string;
  method: string;
  pathAndQuery: string;
  actor?: string;
  body: string;
}): string {
  const actor = (params.actor ?? "").trim();
  return `${params.ts}\n${params.method.toUpperCase()}\n${params.pathAndQuery}\n${actor}\n${params.body}`;
}

export function signReloopRequest(params: {
  secret: string;
  ts: string;
  method: string;
  pathAndQuery: string;
  actor?: string;
  body: string;
}): string {
  const payload = buildSignaturePayload(params);
  return createHmac("sha256", params.secret).update(payload, "utf8").digest("hex");
}

export function verifyReloopRequest(params: {
  secret: string;
  ts: string | null;
  sig: string | null;
  method: string;
  pathAndQuery: string;
  actor?: string | null;
  body: string;
  nowMs?: number;
  maxDriftSeconds?: number;
}): boolean {
  if (!params.secret || !params.ts || !params.sig) return false;
  const trimmedTs = params.ts.trim();
  const trimmedSig = params.sig.trim();
  if (!DIGITS_RE.test(trimmedTs) || !HEX_SHA256_RE.test(trimmedSig)) return false;

  const parsedTs = Number.parseInt(trimmedTs, 10);
  const maxDrift = params.maxDriftSeconds ?? DEFAULT_MAX_DRIFT_SECONDS;
  const nowSec = (params.nowMs ?? Date.now()) / 1000;
  if (Math.abs(nowSec - parsedTs) > maxDrift) return false;

  const expected = signReloopRequest({
    secret: params.secret,
    ts: trimmedTs,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    actor: params.actor ?? "",
    body: params.body,
  });
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(trimmedSig, "hex");
  if (a.length !== 32 || b.length !== 32) return false;
  return timingSafeEqual(a, b);
}
