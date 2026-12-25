import { execFileSync } from "node:child_process";
import {
  RELOOP_ACTOR_HEADER,
  RELOOP_SIG_HEADER,
  RELOOP_TS_HEADER,
  signReloopRequest,
} from "../http/auth.js";
import { loadGlobalProjects, resolveTargetProjects, type ReloopProjectConfig } from "./config.js";

type ParsedArgs = {
  command: string;
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
};

const BOOLEAN_FLAGS = new Set(["all", "schema", "claim", "push", "deploy", "dry-run", "force", "help", "h"]);
const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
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

function runGit(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function resolveDefaultPushRange(): string | null {
  for (const candidate of ["@{upstream}", "origin/main"]) {
    try {
      runGit(["rev-parse", "--verify", candidate]);
      return `${candidate}..HEAD`;
    } catch {
      // try next
    }
  }
  return null;
}

function shortSha(sha: string): string {
  return sha.length > 9 ? sha.slice(0, 9) : sha;
}

function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const arr = flags.get(key) ?? [];
        arr.push(token.slice(eq + 1));
        flags.set(key, arr);
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        booleans.add(key);
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        const arr = flags.get(key) ?? [];
        arr.push(next);
        flags.set(key, arr);
        i += 1;
      } else {
        booleans.add(key);
      }
      continue;
    }
    if (token === "-h") {
      booleans.add("help");
      continue;
    }
    positionals.push(token);
  }
  return { command, positionals, flags, booleans };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const arr = parsed.flags.get(name);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

function parseSince(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const rel = raw.match(/^(\d+)([dhm])$/);
  if (!rel) return raw;
  const mult = rel[2] === "d" ? 86_400_000 : rel[2] === "h" ? 3_600_000 : 60_000;
  return new Date(Date.now() - Number(rel[1]) * mult).toISOString();
}

function applyOwnerFilter(qs: URLSearchParams, raw: string | undefined): void {
  const owner = raw?.trim();
  if (!owner) return;
  if (owner === "none") {
    qs.set("assignment", "unassigned");
  } else if (owner === "any") {
    qs.set("assignment", "assigned");
  } else if (owner === "claimed") {
    qs.set("assignment", "claimed");
  } else if (owner === "me") {
    const convId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    if (!convId) {
      throw new Error("ANTIGRAVITY_CONVERSATION_ID is unset; pass --owner <id|uri> explicitly.");
    }
    qs.set("assigneeRef", `conversation://${convId}`);
  } else if (owner.includes("://")) {
    qs.set("assigneeRef", owner);
  } else {
    qs.set("assignee", owner);
  }
}

async function callProject(
  project: ReloopProjectConfig,
  method: string,
  subpathWithQuery: string,
  bodyObj?: unknown,
  actor = process.env.RELOOP_ACTOR?.trim() || "agent:reloop-cli",
): Promise<{ status: number; data: unknown }> {
  const baseUrl = project.url.replace(/\/+$/, "");
  const normalizedPath = subpathWithQuery.startsWith("/") ? subpathWithQuery : `/${subpathWithQuery}`;
  const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signReloopRequest({
    secret: project.secret,
    ts,
    method,
    pathAndQuery: normalizedPath,
    actor,
    body,
  });

  const maxAttempts = method.toUpperCase() === "GET" ? 2 : 1;
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(`${baseUrl}${normalizedPath}`, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          [RELOOP_TS_HEADER]: ts,
          [RELOOP_SIG_HEADER]: sig,
          [RELOOP_ACTOR_HEADER]: actor,
        },
        ...(body ? { body } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { ok: false, error: "non_json_response", status: response.status, preview: text.slice(0, 200) };
      }
      return { status: response.status, data };
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 400));
    } finally {
      clearTimeout(timer);
    }
  }
}

function writeOut(data: unknown): void {
  const space = process.stdout.isTTY ? 2 : 0;
  process.stdout.write(`${JSON.stringify(data, null, space)}\n`);
}

function printHelp(): void {
  process.stdout.write(`reloop — Self-evolving issue & telemetry loop CLI

Usage:
  reloop status [--schema] [--all] [--project <name>]
  reloop list [--kind <k>] [--domain <d>] [--area <a>] [--code <exact|prefix*>]
              [--status <unresolved|open|triaged|resolved|ignored|all>]
              [--owner <me|none|any|claimed|id|ref>] [--scope <host|sdk>]
              [--ref key=val ...] [--revision <sha>] [--since <7d|24h|ISO>]
              [--q <text>] [--sort <recent|count>] [--page N] [--limit N]
              [--all] [--project <name>]
  reloop show <id> [--project <name>]
  reloop set <id> [--status <open|triaged|resolved|ignored>]
             [--assign <id|none> [--label <name>] [--ref <uri>]]
             [--claim] [--commit <sha>] [--rev <sha>] [--note <text>]
             [--project <name>]
  reloop meta --scope <host|sdk> --action <action> --title <t> [--summary <s>]
              [--target <code|issueId>] [--field <name>] [--domain <d>] [--area <a>]
              [--severity <low|medium|high>] [--project <name>]
  reloop sync --push [--range <base..head>] [--force] [--dry-run] [--project <name>]
  reloop sync --deploy [<rev>] [--depth <N>] [--dry-run] [--project <name>]
`);
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const all = parsed.booleans.has("all");
  const projectName = getFlag(parsed, "project");

  if (parsed.command === "help" || parsed.booleans.has("help") || parsed.command === "--help") {
    printHelp();
    return 0;
  }

  const targets = resolveTargetProjects({ projectName, all });

  if (parsed.command === "status") {
    const includeSchema = parsed.booleans.has("schema");
    if (!all) {
      const target = targets[0]!;
      const [sumRes, schemaRes] = await Promise.all([
        callProject(target, "GET", "/summary"),
        includeSchema ? callProject(target, "GET", "/schema") : Promise.resolve(null),
      ]);
      const out = includeSchema
        ? { ...(sumRes.data as Record<string, unknown>), schema: schemaRes?.data ?? null }
        : sumRes.data;
      writeOut(out);
      const ok = sumRes.status >= 200 && sumRes.status < 300 && (!schemaRes || (schemaRes.status >= 200 && schemaRes.status < 300));
      return ok ? 0 : 1;
    }

    const configured = loadGlobalProjects().map((p) => ({
      name: p.name,
      url: p.url,
      repoPath: p.repoPath ?? null,
    }));
    const results = await Promise.all(
      targets.map(async (proj) => {
        try {
          const [sumRes, schemaRes] = await Promise.all([
            callProject(proj, "GET", "/summary"),
            includeSchema ? callProject(proj, "GET", "/schema") : Promise.resolve(null),
          ]);
          return {
            project: proj.name,
            status: sumRes.status,
            summary: sumRes.data,
            ...(includeSchema ? { schema: schemaRes?.data ?? null } : {}),
          };
        } catch (err) {
          return { project: proj.name, status: 0, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    writeOut({ ok: results.every((r) => r.status >= 200 && r.status < 300), projects: configured, results });
    return results.some((r) => r.status >= 200 && r.status < 300) ? 0 : 1;
  }

  if (parsed.command === "list") {
    const qs = new URLSearchParams();
    const kind = getFlag(parsed, "kind");
    const scope = getFlag(parsed, "scope");
    if (kind) qs.set("kind", kind);
    else if (scope) qs.set("kind", "meta_feedback");
    if (scope) qs.set("metaScope", scope);

    const code = getFlag(parsed, "code");
    if (code) {
      if (code.endsWith("*")) qs.set("codePrefix", code.slice(0, -1));
      else qs.set("code", code);
    }
    applyOwnerFilter(qs, getFlag(parsed, "owner"));

    for (const [flag, param] of [
      ["domain", "domain"],
      ["area", "area"],
      ["status", "status"],
      ["revision", "revision"],
      ["q", "q"],
      ["sort", "sort"],
      ["page", "page"],
      ["limit", "limit"],
    ] as const) {
      const val = getFlag(parsed, flag);
      if (val) qs.set(param, val);
    }
    const since = parseSince(getFlag(parsed, "since"));
    if (since) qs.set("since", since);
    for (const refPair of parsed.flags.get("ref") ?? []) {
      const eq = refPair.indexOf("=");
      if (eq > 0) qs.set(`ref.${refPair.slice(0, eq).trim()}`, refPair.slice(eq + 1).trim());
    }
    const queryStr = qs.toString();
    const path = queryStr ? `/issues?${queryStr}` : "/issues";

    if (!all) {
      const res = await callProject(targets[0]!, "GET", path);
      writeOut(res.data);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }

    const results = await Promise.all(
      targets.map(async (proj) => {
        try {
          const res = await callProject(proj, "GET", path);
          const payload = res.data as { items?: Array<Record<string, unknown>>; total?: number };
          const items = Array.isArray(payload?.items)
            ? payload.items.map((item) => ({ project: proj.name, ...item }))
            : [];
          return { project: proj.name, status: res.status, total: payload?.total ?? items.length, items };
        } catch (err) {
          return { project: proj.name, status: 0, error: err instanceof Error ? err.message : String(err), items: [] };
        }
      }),
    );
    const mergedItems = results.flatMap((r) => r.items);
    writeOut({
      ok: results.every((r) => r.status >= 200 && r.status < 300),
      projects: results.map(({ items: _items, ...meta }) => meta),
      total: mergedItems.length,
      items: mergedItems,
    });
    return results.some((r) => r.status >= 200 && r.status < 300) ? 0 : 1;
  }

  if (parsed.command === "show") {
    const id = parsed.positionals[0];
    if (!id) throw new Error("Usage: reloop show <id>");
    const res = await callProject(targets[0]!, "GET", `/issues/${encodeURIComponent(id)}`);
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "set") {
    const id = parsed.positionals[0];
    if (!id) throw new Error("Usage: reloop set <id> [--status <s>] [--assign <id|none>] [--claim] [--commit <sha>] [--rev <sha>] [--note <text>]");
    const body: Record<string, unknown> = {};
    const status = getFlag(parsed, "status");
    const assign = getFlag(parsed, "assign");
    const label = getFlag(parsed, "label");
    const ref = getFlag(parsed, "ref");
    const claim = parsed.booleans.has("claim");
    const note = getFlag(parsed, "note");
    const commit = getFlag(parsed, "commit");
    const rev = getFlag(parsed, "rev");

    if (status) body.status = status;
    if (assign === "none") {
      body.assignee = null;
    } else if (assign) {
      body.assignee = { id: assign, label: label || assign, ...(ref ? { ref } : {}) };
    }
    if (claim) body.claim = true;
    if (note !== undefined) body.resolutionNote = note;
    if (commit) body.fixCommit = commit;
    if (rev) body.resolvedRevision = rev;

    if (Object.keys(body).length === 0) {
      throw new Error("Specify at least one of --status, --assign, --claim, --commit, --rev, or --note.");
    }
    const res = await callProject(targets[0]!, "PATCH", `/issues/${encodeURIComponent(id)}`, body);
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "meta") {
    const scope = getFlag(parsed, "scope");
    const action = getFlag(parsed, "action");
    const title = getFlag(parsed, "title");
    if (!scope || !action || !title) {
      throw new Error("Usage: reloop meta --scope <host|sdk> --action <action> --title <t> [--summary <s>] [--target <code|issueId>] [--field <name>]");
    }
    const target = getFlag(parsed, "target")?.trim();
    const meta: Record<string, unknown> = { scope, action };
    if (target) {
      if (OBJECT_ID_RE.test(target)) meta.targetIssueId = target;
      else meta.targetCode = target;
    }
    const field = getFlag(parsed, "field");
    if (field) meta.fieldKey = field;

    const body: Record<string, unknown> = {
      kind: "meta_feedback",
      title,
      summary: getFlag(parsed, "summary") ?? title,
      ...(getFlag(parsed, "domain") ? { domain: getFlag(parsed, "domain") } : {}),
      ...(getFlag(parsed, "area") ? { area: getFlag(parsed, "area") } : {}),
      ...(getFlag(parsed, "severity") ? { severity: getFlag(parsed, "severity") } : {}),
      meta,
    };
    const res = await callProject(targets[0]!, "POST", "/issues", body);
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "sync") {
    const isPush = parsed.booleans.has("push");
    const isDeploy = parsed.booleans.has("deploy");
    const dryRun = parsed.booleans.has("dry-run");
    const force = parsed.booleans.has("force");
    if (isPush === isDeploy) {
      throw new Error("Usage: reloop sync --push [...] OR reloop sync --deploy [<rev>] [...]");
    }

    if (isPush) {
      const explicitRange = getFlag(parsed, "range");
      const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch !== "main" && branch !== "master" && !force && !explicitRange) {
        writeOut({ ok: true, mode: "push", skippedBranch: branch, synced: [], skipped: [] });
        return 0;
      }
      const range = explicitRange ?? resolveDefaultPushRange();
      if (!range) {
        writeOut({ ok: true, mode: "push", synced: [], skipped: [], note: "no_base_ref" });
        return 0;
      }
      const rawLog = runGit(["log", "--format=%H%x1f%B%x1e", range]);
      const fixes = extractFixTrailersFromLog(rawLog);
      if (fixes.size === 0) {
        writeOut({ ok: true, mode: "push", range, synced: [], skipped: [] });
        return 0;
      }
      const target = targets[0]!;
      const synced: Array<{ id: string; fixCommit: string }> = [];
      const skipped: Array<{ id: string; reason: string }> = [];

      for (const [issueId, commitSha] of fixes.entries()) {
        const getRes = await callProject(target, "GET", `/issues/${encodeURIComponent(issueId)}`);
        if (getRes.status === 404) {
          skipped.push({ id: issueId, reason: "not_found" });
          continue;
        }
        if (getRes.status < 200 || getRes.status >= 300) {
          skipped.push({ id: issueId, reason: `fetch_failed_${getRes.status}` });
          continue;
        }
        const item = (getRes.data as { item?: { status?: string; fixCommit?: string | null; resolutionNote?: string } }).item;
        if (!item) {
          skipped.push({ id: issueId, reason: "missing_item" });
          continue;
        }
        if (item.status === "resolved" || item.status === "ignored") {
          skipped.push({ id: issueId, reason: `already_${item.status}` });
          continue;
        }
        const existingCommit = (item.fixCommit ?? "").trim().toLowerCase();
        if (
          existingCommit &&
          existingCommit.length >= 7 &&
          (existingCommit === commitSha || existingCommit.startsWith(commitSha) || commitSha.startsWith(existingCommit))
        ) {
          skipped.push({ id: issueId, reason: "commit_already_recorded" });
          continue;
        }
        if (dryRun) {
          synced.push({ id: issueId, fixCommit: commitSha });
          continue;
        }
        const patchBody: Record<string, unknown> = {
          status: "triaged",
          fixCommit: commitSha,
          ...(item.resolutionNote?.trim()
            ? {}
            : { resolutionNote: `Fix pushed in ${shortSha(commitSha)}; awaiting deploy` }),
        };
        const patchRes = await callProject(target, "PATCH", `/issues/${encodeURIComponent(issueId)}`, patchBody);
        if (patchRes.status >= 200 && patchRes.status < 300) {
          synced.push({ id: issueId, fixCommit: commitSha });
        } else {
          skipped.push({ id: issueId, reason: `patch_failed_${patchRes.status}` });
        }
      }
      writeOut({ ok: true, mode: "push", dryRun, range, synced, skipped });
      return 0;
    }

    const revArg = parsed.positionals[0] || "HEAD";
    const depthRaw = Number.parseInt(getFlag(parsed, "depth") ?? "50", 10);
    const depth = Number.isSafeInteger(depthRaw) && depthRaw > 0 ? Math.min(depthRaw, 500) : 50;
    const sha = runGit(["rev-parse", revArg]);
    const commitsRaw = runGit(["rev-list", "-n", String(depth), sha]);
    const commits = commitsRaw ? commitsRaw.split(/\r?\n/).filter(Boolean) : [];
    const logRaw = runGit(["log", "-n", String(depth), "--format=%H%x1f%B%x1e", sha]);
    const fixes = Object.fromEntries(extractFixTrailersFromLog(logRaw).entries());
    if (dryRun) {
      writeOut({ ok: true, mode: "deploy", dryRun: true, revision: sha, commitCount: commits.length, fixes });
      return 0;
    }
    const res = await callProject(targets[0]!, "POST", "/deploy", { revision: sha, commits, fixes });
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  throw new Error(`Unknown command: ${parsed.command}. Run "reloop --help" for usage.`);
}
