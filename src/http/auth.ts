import { createHmac, timingSafeEqual } from "node:crypto";

export const RELOOP_TS_HEADER = "x-reloop-ts";
export const RELOOP_SIG_HEADER = "x-reloop-sig";
export const RELOOP_ACTOR_HEADER = "x-reloop-actor";

const DEFAULT_MAX_DRIFT_SECONDS = 300;

export function buildSignaturePayload(params: {
  ts: string;
  method: string;
  pathAndQuery: string;
  body: string;
}): string {
  return `${params.ts}\n${params.method.toUpperCase()}\n${params.pathAndQuery}\n${params.body}`;
}

export function signReloopRequest(params: {
  secret: string;
  ts: string;
  method: string;
  pathAndQuery: string;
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
  body: string;
  nowMs?: number;
  maxDriftSeconds?: number;
}): boolean {
  if (!params.secret || !params.ts || !params.sig) return false;
  const parsedTs = Number(params.ts);
  if (!Number.isFinite(parsedTs)) return false;
  const maxDrift = params.maxDriftSeconds ?? DEFAULT_MAX_DRIFT_SECONDS;
  const nowSec = (params.nowMs ?? Date.now()) / 1000;
  if (Math.abs(nowSec - parsedTs) > maxDrift) return false;

  const expected = signReloopRequest({
    secret: params.secret,
    ts: params.ts,
    method: params.method,
    pathAndQuery: params.pathAndQuery,
    body: params.body,
  });
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(params.sig.trim(), "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
