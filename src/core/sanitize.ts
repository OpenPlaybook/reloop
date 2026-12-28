import type { ReloopLimits } from "./types.js";

const SECRET_KEY_RE =
  /(^auth$|secret|token|password|passwd|authorization|cookie|credential|api[_-]?key|access[_-]?key|mongodb[_-]?uri|connection[_-]?string|private[_-]?key|session[_-]?id|\bjwt\b|\bdsn\b)/i;

const UNSAFE_KEY_RE = /^(__proto__|constructor|prototype|\$)|\./;

const CONNECTION_URI_RE = /\b(?:mongodb(?:\+srv)?|rediss?|postgres(?:ql)?|mysql):\/\/[^\s"'`]+/gi;
const URL_WITH_QUERY_RE =
  /(https?:\/\/[^\s"'?#]+|(?:^|(?<=[\s"'`(=:,]))\/[A-Za-z0-9._~:/@!$&'()*+,;=%-]+)\?([^\s"'#]+)/g;
const URL_SECRET_PARAM_RE =
  /(?:^|&)(?:_state|_rdfz_t|signature|ossaccesskeyid|accesskeyid|securitytoken|token|access_token|api_key|apikey|key|secret|password|passwd|sig)=/i;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|LTAI[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g;
const SIGNATURE_KV_RE = /\b(hmac-sha256|ed25519)=[A-Za-z0-9._~+/=-]+/gi;
const KV_SECRET_RE =
  /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|ossaccesskeyid|accesskeyid|securitytoken|signature|_state|_rdfz_t|authorization)(["']?\s*[:=]\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\[(?:redacted|REDACTED)\]|[^\s"'&,;)}\]]+))/gi;
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}\b/g;

/**
 * Redacts generic credentials, connection URIs, auth headers, JWTs, cloud/API keys,
 * URL query secret parameters, KV secrets, and emails while preserving normal IDs and paths.
 */
export function redactSecrets(raw: string): string {
  let out = raw;
  out = out.replace(CONNECTION_URI_RE, "[redacted]");
  out = out.replace(URL_WITH_QUERY_RE, (match, base: string, query: string) =>
    URL_SECRET_PARAM_RE.test(query) ? `${base}?[redacted]` : match,
  );
  out = out.replace(AUTH_HEADER_RE, "$1 [redacted]");
  out = out.replace(JWT_RE, "[redacted]");
  out = out.replace(API_KEY_RE, "[redacted]");
  out = out.replace(SIGNATURE_KV_RE, "$1=[redacted]");
  out = out.replace(
    KV_SECRET_RE,
    (match, key: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? "";
      if (!val || val === "[redacted]" || val === "[REDACTED]") {
        return match;
      }
      if (key.toLowerCase() === "authorization" && /^(?:bearer|basic)(?:\s+\[(?:redacted|REDACTED)\])?$/i.test(val)) {
        return match;
      }
      if (dq !== undefined) return `${key}${sep}"[redacted]"`;
      if (sq !== undefined) return `${key}${sep}'[redacted]'`;
      return `${key}${sep}[redacted]`;
    },
  );
  out = out.replace(EMAIL_RE, "[redacted]");
  return out;
}

export function clipString(
  value: string | null | undefined,
  maxLen: number,
): { value: string; truncated: boolean } {
  if (!value) return { value: "", truncated: false };
  const trimmed = redactSecrets(String(value).trim());
  if (trimmed.length > maxLen) {
    return { value: `${trimmed.slice(0, maxLen - 1)}…`, truncated: true };
  }
  return { value: trimmed, truncated: false };
}

export function sanitizeValue(
  value: unknown,
  limits: ReloopLimits,
  depth = 0,
): { value: unknown; truncated: boolean } {
  if (depth > limits.maxMetadataDepth) {
    return { value: "[truncated]", truncated: true };
  }
  if (value === null || value === undefined) {
    return { value, truncated: false };
  }
  if (typeof value === "string") {
    return clipString(value, limits.maxStringLength);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { value, truncated: false };
  }
  if (Array.isArray(value)) {
    let truncated = value.length > limits.maxArrayItems;
    const out: unknown[] = [];
    for (const item of value.slice(0, limits.maxArrayItems)) {
      const cleaned = sanitizeValue(item, limits, depth + 1);
      if (cleaned.truncated) truncated = true;
      out.push(cleaned.value);
    }
    return { value: out, truncated };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    let truncated = entries.length > limits.maxMetadataKeys;
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries.slice(0, limits.maxMetadataKeys)) {
      if (SECRET_KEY_RE.test(key) || UNSAFE_KEY_RE.test(key)) continue;
      const cleaned = sanitizeValue(item, limits, depth + 1);
      if (cleaned.truncated) truncated = true;
      out[key] = cleaned.value;
    }
    return { value: out, truncated };
  }
  return clipString(String(value), limits.maxStringLength);
}

export function sanitizeMetadata(
  metadata: Record<string, unknown> | undefined,
  limits: ReloopLimits,
  redact?: (input: Record<string, unknown>) => Record<string, unknown>,
): { value: Record<string, unknown> | undefined; truncated: boolean } {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { value: undefined, truncated: false };
  }
  const source = redact ? redact(metadata) : metadata;
  const cleaned = sanitizeValue(source, limits, 0);
  const record =
    cleaned.value && typeof cleaned.value === "object" && !Array.isArray(cleaned.value)
      ? (cleaned.value as Record<string, unknown>)
      : {};
  return {
    value: Object.keys(record).length > 0 ? record : undefined,
    truncated: cleaned.truncated,
  };
}
