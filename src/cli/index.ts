import { execFileSync } from "node:child_process";
import { extractFixTrailersFromLog } from "../core/trailers.js";
import { RELOOP_KINDS, RELOOP_SEVERITIES, RELOOP_SOURCES } from "../core/types.js";
import {
  RELOOP_ACTOR_HEADER,
  RELOOP_SIG_HEADER,
  RELOOP_TS_HEADER,
  signReloopRequest,
} from "../http/auth.js";
import {
  loadGlobalProjects,
  loadRepoManifest,
  resolveRepoName,
  resolveTargetProjects,
  type ReloopProjectConfig,
} from "./config.js";

type ParsedArgs = {
  command: string;
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
};

const BOOLEAN_FLAGS = new Set(["all", "schema", "claim", "push", "deploy", "dry-run", "force", "help", "h", "json"]);
const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
let stdoutErrorHandled = false;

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
      if (next === undefined || next.startsWith("--") || next === "-h") {
        throw new Error(`Flag --${key} requires a value.`);
      }
      const arr = flags.get(key) ?? [];
      arr.push(next);
      flags.set(key, arr);
      i += 1;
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

function parseKeyValuePairs(entries: string[] | undefined, flagName: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of entries ?? []) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Flag --${flagName} expects key=value (got "${pair}").`);
    }
    const key = pair.slice(0, eq).trim();
    if (!key) {
      throw new Error(`Flag --${flagName} expects non-empty key in key=value (got "${pair}").`);
    }
    out[key] = pair.slice(eq + 1).trim();
  }
  return out;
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
              [--ref key=val ...] [--revision <sha>] [--fix-repo <name>]
              [--since <7d|24h|ISO>] [--q <text>] [--sort <recent|count>]
              [--page N] [--limit N] [--all] [--project <name>]
  reloop show <id> [--project <name>]
  reloop set <id> [--status <open|triaged|resolved|ignored>]
             [--assign <id|none> [--label <name>] [--ref <uri>]]
             [--claim] [--commit <sha>] [--fix-repo <name>] [--rev <sha>]
             [--note <text>] [--project <name>]
  reloop report --kind <runtime_bug|agent_quality|capability_gap|user_feedback>
                --domain <d> --area <a> --code <code> --title "<title>"
                [--summary "<text>"] [--severity <low|medium|high>]
                [--source <agent|runtime|user>] [--fingerprint "<fp>"]
                [--event-key "<key>"] [--ref key=val ...] [--meta key=val ...]
                [--meta-json '<json>'] [--rev <sha>] [--project <name>]
  reloop meta --scope <host|sdk> --action <action> --title <t> [--summary <s>]
              [--target <code|issueId>] [--target-fingerprint <fp>] [--field <name>]
              [--suggestion <text>] [--domain <d>] [--area <a>]
              [--severity <low|medium|high>] [--project <name>]
  reloop sync --push [--range <base..head>] [--repo <name>] [--force] [--dry-run] [--project <name>]
  reloop sync --deploy [<rev>] [--depth <N>] [--repo <name>] [--dry-run] [--project <name>]
`);
}

export async function main(argv: string[]): Promise<number> {
  if (!stdoutErrorHandled) {
    stdoutErrorHandled = true;
    process.stdout.on("error", (err: NodeJS.ErrnoException) => {
      if (err?.code === "EPIPE") process.exit(0);
      throw err;
    });
  }

  const parsed = parseArgs(argv);
  const all = parsed.booleans.has("all");
  const projectName = getFlag(parsed, "project");

  if (
    parsed.command === "help" ||
    parsed.booleans.has("help") ||
    parsed.command === "--help" ||
    parsed.command === "-h"
  ) {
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
      ["fix-repo", "fixRepo"],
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

    const explicitPage = getFlag(parsed, "page");
    const results = await Promise.all(
      targets.map(async (proj) => {
        try {
          if (explicitPage) {
            const res = await callProject(proj, "GET", path);
            const payload = res.data as { items?: Array<Record<string, unknown>>; total?: number };
            const items = Array.isArray(payload?.items)
              ? payload.items.map((item) => ({ project: proj.name, ...item }))
              : [];
            return { project: proj.name, status: res.status, total: payload?.total ?? items.length, items };
          }
          const pageSizeLimit = getFlag(parsed, "limit") ?? "100";
          const allItems: Array<Record<string, unknown>> = [];
          let page = 1;
          let lastStatus = 200;
          let reportedTotal: number | undefined;
          for (;;) {
            const pageQs = new URLSearchParams(qs);
            pageQs.set("page", String(page));
            pageQs.set("limit", pageSizeLimit);
            const res = await callProject(proj, "GET", `/issues?${pageQs.toString()}`);
            lastStatus = res.status;
            if (res.status < 200 || res.status >= 300) {
              return { project: proj.name, status: res.status, total: allItems.length, items: allItems };
            }
            const payload = res.data as {
              items?: Array<Record<string, unknown>>;
              total?: number;
              totalPages?: number;
            };
            if (typeof payload?.total === "number") reportedTotal = payload.total;
            const pageItems = Array.isArray(payload?.items) ? payload.items : [];
            for (const item of pageItems) {
              allItems.push({ project: proj.name, ...item });
            }
            const totalPages =
              typeof payload?.totalPages === "number" && payload.totalPages > 0 ? payload.totalPages : 1;
            if (page >= totalPages || pageItems.length === 0) break;
            page += 1;
          }
          return {
            project: proj.name,
            status: lastStatus,
            total: reportedTotal ?? allItems.length,
            items: allItems,
          };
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
    if (!id) throw new Error("Usage: reloop set <id> [--status <s>] [--assign <id|none>] [--claim] [--commit <sha>] [--fix-repo <name>] [--rev <sha>] [--note <text>]");
    const body: Record<string, unknown> = {};
    const status = getFlag(parsed, "status");
    const assign = getFlag(parsed, "assign");
    const label = getFlag(parsed, "label");
    const ref = getFlag(parsed, "ref");
    const claim = parsed.booleans.has("claim");
    const note = getFlag(parsed, "note");
    const commit = getFlag(parsed, "commit");
    const fixRepo = getFlag(parsed, "fix-repo");
    const rev = getFlag(parsed, "rev");

    if (status) body.status = status;
    if (assign === "none") {
      body.assignee = null;
    } else if (assign) {
      body.assignee = { id: assign, label: label || assign, ...(ref ? { ref } : {}) };
    }
    if (claim) body.claim = true;
    if (note !== undefined) body.resolutionNote = note;
    if (commit !== undefined) body.fixCommit = commit.trim() || null;
    if (fixRepo !== undefined) body.fixRepo = fixRepo.trim() || null;
    if (rev !== undefined) body.resolvedRevision = rev.trim() || null;

    if (Object.keys(body).length === 0) {
      throw new Error("Specify at least one of --status, --assign, --claim, --commit, --fix-repo, --rev, or --note.");
    }
    const res = await callProject(targets[0]!, "PATCH", `/issues/${encodeURIComponent(id)}`, body);
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "report") {
    const kind = getFlag(parsed, "kind")?.trim();
    if (kind === "meta_feedback") {
      throw new Error(
        'Kind "meta_feedback" is not supported by "reloop report". Use "reloop meta --scope <host|sdk> --action <action> ..." instead.',
      );
    }
    const domain = getFlag(parsed, "domain")?.trim();
    const area = getFlag(parsed, "area")?.trim();
    const code = getFlag(parsed, "code")?.trim();
    const title = getFlag(parsed, "title")?.trim();
    if (!kind || !domain || !area || !code || !title) {
      throw new Error(
        'Usage: reloop report --kind <runtime_bug|agent_quality|capability_gap|user_feedback> --domain <d> --area <a> --code <code> --title "<title>" [--summary "<text>"] [--severity <low|medium|high>] [--source <agent|runtime|user>] [--fingerprint "<fp>"] [--event-key "<key>"] [--ref k=v] [--meta k=v] [--meta-json \'<json>\'] [--rev <sha>] [--project <name>]',
      );
    }
    const allowedReportKinds = RELOOP_KINDS.filter((k) => k !== "meta_feedback") as readonly string[];
    if (!allowedReportKinds.includes(kind)) {
      throw new Error(`Invalid --kind "${kind}". Expected one of: ${allowedReportKinds.join(", ")}.`);
    }
    const source = getFlag(parsed, "source")?.trim() || "agent";
    if (!(RELOOP_SOURCES as readonly string[]).includes(source)) {
      throw new Error(`Invalid --source "${source}". Expected one of: ${RELOOP_SOURCES.join(", ")}.`);
    }
    const severity = getFlag(parsed, "severity")?.trim();
    if (severity && !(RELOOP_SEVERITIES as readonly string[]).includes(severity)) {
      throw new Error(`Invalid --severity "${severity}". Expected one of: ${RELOOP_SEVERITIES.join(", ")}.`);
    }

    const refs = parseKeyValuePairs(parsed.flags.get("ref"), "ref");
    let metadata: Record<string, unknown> = {};
    const metaJsonRaw = getFlag(parsed, "meta-json");
    if (metaJsonRaw !== undefined) {
      let parsedMeta: unknown;
      try {
        parsedMeta = JSON.parse(metaJsonRaw);
      } catch {
        throw new Error("Flag --meta-json must be valid JSON object.");
      }
      if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
        throw new Error("Flag --meta-json must be a JSON object.");
      }
      metadata = { ...(parsedMeta as Record<string, unknown>) };
    }
    Object.assign(metadata, parseKeyValuePairs(parsed.flags.get("meta"), "meta"));

    const summary = getFlag(parsed, "summary");
    const fingerprint = getFlag(parsed, "fingerprint")?.trim();
    const eventKey = getFlag(parsed, "event-key")?.trim();
    const rev = getFlag(parsed, "rev")?.trim();

    const body: Record<string, unknown> = {
      kind,
      source,
      domain,
      area,
      code,
      title,
      ...(summary !== undefined ? { summary } : {}),
      ...(severity ? { severity } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(eventKey ? { eventKey } : {}),
      ...(rev ? { appRevision: rev } : {}),
      ...(Object.keys(refs).length > 0 ? { refs } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
    const res = await callProject(targets[0]!, "POST", "/issues", body);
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
    const suggestion = getFlag(parsed, "suggestion");
    if (suggestion) meta.suggestion = suggestion;
    const targetFingerprint = getFlag(parsed, "target-fingerprint");
    if (targetFingerprint) meta.targetFingerprint = targetFingerprint;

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
    const explicitRepo = getFlag(parsed, "repo");
    const manifest = explicitRepo?.trim() ? null : (loadRepoManifest()?.manifest ?? null);
    const repo = resolveRepoName(explicitRepo, manifest, process.cwd());

    if (isPush) {
      const explicitRange = getFlag(parsed, "range");
      const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch !== "main" && branch !== "master" && !force && !explicitRange) {
        writeOut({ ok: true, mode: "push", ...(repo ? { repo } : {}), skippedBranch: branch, synced: [], skipped: [] });
        return 0;
      }
      const range = explicitRange ?? resolveDefaultPushRange();
      if (!range) {
        writeOut({ ok: true, mode: "push", ...(repo ? { repo } : {}), synced: [], skipped: [], note: "no_base_ref" });
        return 0;
      }
      const rawLog = runGit(["log", "--format=%H%x1f%B%x1e", range]);
      const fixes = extractFixTrailersFromLog(rawLog);
      if (fixes.size === 0) {
        writeOut({ ok: true, mode: "push", ...(repo ? { repo } : {}), range, synced: [], skipped: [] });
        return 0;
      }
      const target = targets[0]!;
      const synced: Array<{ id: string; fixCommit: string; fixRepo?: string }> = [];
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
        const item = (
          getRes.data as {
            item?: { status?: string; fixCommit?: string | null; fixRepo?: string | null; resolutionNote?: string };
          }
        ).item;
        if (!item) {
          skipped.push({ id: issueId, reason: "missing_item" });
          continue;
        }
        if (item.status === "resolved" || item.status === "ignored") {
          skipped.push({ id: issueId, reason: `already_${item.status}` });
          continue;
        }
        const existingCommit = (item.fixCommit ?? "").trim().toLowerCase();
        const commitMatches =
          Boolean(existingCommit) &&
          existingCommit.length >= 7 &&
          (existingCommit === commitSha || existingCommit.startsWith(commitSha) || commitSha.startsWith(existingCommit));
        const needsFixRepoBackfill = Boolean(repo && !item.fixRepo?.trim());
        if (commitMatches && !needsFixRepoBackfill) {
          skipped.push({ id: issueId, reason: "commit_already_recorded" });
          continue;
        }
        const reportedCommit = commitMatches ? (item.fixCommit?.trim() || commitSha) : commitSha;
        if (dryRun) {
          synced.push({ id: issueId, fixCommit: reportedCommit, ...(repo ? { fixRepo: repo } : {}) });
          continue;
        }
        const patchBody: Record<string, unknown> = {
          status: "triaged",
          ...(commitMatches ? {} : { fixCommit: commitSha }),
          ...(repo ? { fixRepo: repo } : {}),
          ...(item.resolutionNote?.trim()
            ? {}
            : { resolutionNote: `Fix pushed in ${shortSha(reportedCommit)}; awaiting deploy` }),
        };
        const patchRes = await callProject(target, "PATCH", `/issues/${encodeURIComponent(issueId)}`, patchBody);
        if (patchRes.status >= 200 && patchRes.status < 300) {
          synced.push({ id: issueId, fixCommit: reportedCommit, ...(repo ? { fixRepo: repo } : {}) });
        } else {
          skipped.push({ id: issueId, reason: `patch_failed_${patchRes.status}` });
        }
      }
      writeOut({ ok: true, mode: "push", dryRun, ...(repo ? { repo } : {}), range, synced, skipped });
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
      writeOut({
        ok: true,
        mode: "deploy",
        dryRun: true,
        revision: sha,
        ...(repo ? { repo } : {}),
        commitCount: commits.length,
        fixes,
      });
      return 0;
    }
    const res = await callProject(targets[0]!, "POST", "/deploy", {
      revision: sha,
      ...(repo ? { repo } : {}),
      commits,
      fixes,
    });
    writeOut(res.data);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  throw new Error(`Unknown command: ${parsed.command}. Run "reloop --help" for usage.`);
}
