import type { ReloopLimits } from "./types.js";

const SECRET_KEY_RE =
  /(secret|token|password|passwd|authorization|cookie|credential|api[_-]?key|mongodb[_-]?uri|private[_-]?key)/i;

export function clipString(
  value: string | null | undefined,
  maxLen: number,
): { value: string; truncated: boolean } {
  if (!value) return { value: "", truncated: false };
  const trimmed = String(value).trim();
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
      if (SECRET_KEY_RE.test(key)) continue;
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
