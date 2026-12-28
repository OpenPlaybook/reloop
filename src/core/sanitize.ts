import type { ReloopLimits } from "./types.js";

export type RedactSecretsOptions = {
  extraSecretParams?: readonly string[];
  /** When true, strip ALL query strings on URLs/paths rather than only secret/extra params (default false). */
  stripAllUrlQueries?: boolean;
};

export type ClipStringOptions = RedactSecretsOptions & {
  redact?: boolean;
};

const SECRET_KEY_RE =
  /(^auth$|secret|token|password|passwd|authorization|cookie|credential|api[_-]?key|access[_-]?key|mongodb[_-]?uri|connection[_-]?string|private[_-]?key|session[_-]?id|\bjwt\b|\bdsn\b)/i;

const UNSAFE_KEY_RE = /^(__proto__|constructor|prototype|\$)|\./;

const CONNECTION_URI_RE = /\b(?:mongodb(?:\+srv)?|rediss?|postgres(?:ql)?|mysql):\/\/[^\s"'`]+/gi;
const URL_WITH_QUERY_RE =
  /(https?:\/\/[^\s"'?#]+|(?:^|(?<=[\s"'`(=:,]))\/[A-Za-z0-9._~:/@!$&'()*+,;=%-]+)\?([^\s"'#]+)/g;
const URL_SECRET_PARAM_RE =
  /(?:^|&)(?:_state|signature|ossaccesskeyid|accesskeyid|securitytoken|token|access_token|api_key|apikey|key|secret|password|passwd|sig)=/i;
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|LTAI[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g;
const SIGNATURE_KV_RE = /\b(hmac-sha256|ed25519)=[A-Za-z0-9._~+/=-]+/gi;
const KV_SECRET_RE =
  /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|access[_-]?token|ossaccesskeyid|accesskeyid|securitytoken|signature|_state|authorization)(["']?\s*[:=]\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\[(?:redacted|REDACTED)\]|[^\s"'&,;)}\]]+))/gi;
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}\b/g;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeExtraParams(extra?: readonly string[]): string[] {
  if (!extra || extra.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of extra) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.sort((a, b) => b.length - a.length);
}

function replaceKvMatch(
  match: string,
  key: string,
  sep: string,
  dq?: string,
  sq?: string,
  bare?: string,
): string {
  const val = dq ?? sq ?? bare ?? "";
  if (!val || val === "[redacted]" || val === "[REDACTED]") {
    return match;
  }
  if (
    key.toLowerCase() === "authorization" &&
    /^(?:bearer|basic)(?:\s+\[(?:redacted|REDACTED)\])?$/i.test(val)
  ) {
    return match;
  }
  if (dq !== undefined) return `${key}${sep}"[redacted]"`;
  if (sq !== undefined) return `${key}${sep}'[redacted]'`;
  return `${key}${sep}[redacted]`;
}

/**
 * Redacts generic credentials, connection URIs, auth headers, JWTs, cloud/API keys,
 * URL query secret parameters, KV secrets, and emails while preserving normal IDs and paths.
 */
export function redactSecrets(raw: string, options?: RedactSecretsOptions): string {
  const extraParams = normalizeExtraParams(options?.extraSecretParams);
  const escapedExtra = extraParams.map(escapeRegExp);
  const extraUrlParamRe =
    escapedExtra.length > 0
      ? new RegExp(`(?:^|&)(?:${escapedExtra.join("|")})=`, "i")
      : null;
  const extraKvRe =
    escapedExtra.length > 0
      ? new RegExp(
          `(?<![A-Za-z0-9_])(${escapedExtra.join("|")})(["']?\\s*[:=]\\s*)(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|(\\[(?:redacted|REDACTED)\\]|[^\\s"'&,;#)}\\]]+))`,
          "gi",
        )
      : null;

  let out = raw;
  out = out.replace(CONNECTION_URI_RE, "[redacted]");
  out = out.replace(URL_WITH_QUERY_RE, (match, base: string, query: string) =>
    options?.stripAllUrlQueries === true ||
    URL_SECRET_PARAM_RE.test(query) ||
    (extraUrlParamRe ? extraUrlParamRe.test(query) : false)
      ? `${base}?[redacted]`
      : match,
  );
  out = out.replace(AUTH_HEADER_RE, "$1 [redacted]");
  out = out.replace(JWT_RE, "[redacted]");
  out = out.replace(API_KEY_RE, "[redacted]");
  out = out.replace(SIGNATURE_KV_RE, "$1=[redacted]");
  out = out.replace(KV_SECRET_RE, replaceKvMatch);
  if (extraKvRe) {
    out = out.replace(extraKvRe, replaceKvMatch);
  }
  out = out.replace(EMAIL_RE, "[redacted]");
  return out;
}

export function clipString(
  value: string | null | undefined,
  maxLen: number,
  options?: ClipStringOptions,
): { value: string; truncated: boolean } {
  if (!value) return { value: "", truncated: false };
  const raw = String(value).trim();
  const trimmed = options?.redact === false ? raw : redactSecrets(raw, options);
  if (trimmed.length > maxLen) {
    return { value: `${trimmed.slice(0, maxLen - 1)}…`, truncated: true };
  }
  return { value: trimmed, truncated: false };
}

export function sanitizeValue(
  value: unknown,
  limits: ReloopLimits,
  depth = 0,
  options?: RedactSecretsOptions,
): { value: unknown; truncated: boolean } {
  if (depth > limits.maxMetadataDepth) {
    return { value: "[truncated]", truncated: true };
  }
  if (value === null || value === undefined) {
    return { value, truncated: false };
  }
  if (typeof value === "string") {
    return clipString(value, limits.maxStringLength, options);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { value, truncated: false };
  }
  if (Array.isArray(value)) {
    let truncated = value.length > limits.maxArrayItems;
    const out: unknown[] = [];
    for (const item of value.slice(0, limits.maxArrayItems)) {
      const cleaned = sanitizeValue(item, limits, depth + 1, options);
      if (cleaned.truncated) truncated = true;
      out.push(cleaned.value);
    }
    return { value: out, truncated };
  }
  if (typeof value === "object") {
    const extraKeySet =
      options?.extraSecretParams && options.extraSecretParams.length > 0
        ? new Set(normalizeExtraParams(options.extraSecretParams).map((k) => k.toLowerCase()))
        : null;
    const entries = Object.entries(value as Record<string, unknown>);
    let truncated = entries.length > limits.maxMetadataKeys;
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries.slice(0, limits.maxMetadataKeys)) {
      if (
        SECRET_KEY_RE.test(key) ||
        UNSAFE_KEY_RE.test(key) ||
        (extraKeySet && extraKeySet.has(key.toLowerCase()))
      ) {
        continue;
      }
      const cleaned = sanitizeValue(item, limits, depth + 1, options);
      if (cleaned.truncated) truncated = true;
      out[key] = cleaned.value;
    }
    return { value: out, truncated };
  }
  return clipString(String(value), limits.maxStringLength, options);
}

export function sanitizeMetadata(
  metadata: Record<string, unknown> | undefined,
  limits: ReloopLimits,
  redact?: (input: Record<string, unknown>) => Record<string, unknown>,
  options?: RedactSecretsOptions,
): { value: Record<string, unknown> | undefined; truncated: boolean } {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return { value: undefined, truncated: false };
  }
  const source = redact ? redact(metadata) : metadata;
  const cleaned = sanitizeValue(source, limits, 0, options);
  const record =
    cleaned.value && typeof cleaned.value === "object" && !Array.isArray(cleaned.value)
      ? (cleaned.value as Record<string, unknown>)
      : {};
  return {
    value: Object.keys(record).length > 0 ? record : undefined,
    truncated: cleaned.truncated,
  };
}
