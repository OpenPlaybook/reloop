const FIX_TRAILER_LINE_RE = /^\s*Reloop-Fixes\s*:\s*(.+)$/gim;
const FIX_ID_TOKEN_RE = /\b(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

/** Parse `git log --format=%H%x1f%B%x1e` output (newest-first); latest commit wins per ID. */
export function extractFixTrailersFromLog(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const record of raw.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\x1f");
    if (sep === -1) continue;
    const sha = trimmed.slice(0, sep).trim().toLowerCase();
    const body = trimmed.slice(sep + 1);
    if (!/^[0-9a-f]{7,64}$/.test(sha)) continue;
    FIX_TRAILER_LINE_RE.lastIndex = 0;
    let lineMatch: RegExpExecArray | null;
    while ((lineMatch = FIX_TRAILER_LINE_RE.exec(body)) !== null) {
      FIX_ID_TOKEN_RE.lastIndex = 0;
      let idMatch: RegExpExecArray | null;
      while ((idMatch = FIX_ID_TOKEN_RE.exec(lineMatch[1]!)) !== null) {
        const id = idMatch[0].toLowerCase();
        if (!map.has(id)) map.set(id, sha);
      }
    }
  }
  return map;
}
