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

const BOOLEAN_FLAGS = new Set(["all", "pretty", "help", "h", "unassigned", "assigned", "claimed", "clear"]);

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
        const val = token.slice(eq + 1);
        const arr = flags.get(key) ?? [];
        arr.push(val);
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

function getAllFlags(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function parseSince(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const rel = raw.match(/^(\d+)([dhm])$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2];
    const mult = unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000;
    return new Date(Date.now() - n * mult).toISOString();
  }
  return raw;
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
  } finally {
    clearTimeout(timer);
  }
}

function writeOut(data: unknown, pretty: boolean): void {
  process.stdout.write(`${JSON.stringify(data, null, pretty ? 2 : 0)}\n`);
}

function printHelp(): void {
  const text = `reloop — Self-evolving issue & telemetry loop CLI

Usage:
  reloop projects
  reloop schema [--project <name>] [--pretty]
  reloop summary [--project <name> | --all] [--pretty]
  reloop list [--project <name> | --all] [--kind <k>] [--domain <d>] [--area <a>]
              [--code <c>] [--code-prefix <p>] [--status <unresolved|open|triaged|resolved|ignored|all>]
              [--assignee <id>] [--assignee-ref <ref>] [--unassigned | --assigned | --claimed]
              [--scope <host|sdk>] [--ref key=val ...] [--revision <sha>] [--since <7d|24h|ISO>]
              [--q <text>] [--sort <recent|count>] [--page N] [--limit N] [--pretty]
  reloop show <id> [--project <name>] [--pretty]
  reloop assign <id> (--to <id> --label <name> [--ref <uri>] | --clear) [--status <s>]
                [--note <text>] [--project <name>] [--pretty]
  reloop claim <id> [--to <id>] [--label <name>] [--ref <uri>] [--note <text>]
               [--project <name>] [--pretty]
  reloop update <id> --status <open|triaged|resolved|ignored> [--note <text>]
                [--commit <sha>] [--revision <sha>] [--project <name>] [--pretty]
  reloop meta --scope <host|sdk> --action <action> --title <t> --summary <s>
              [--target-code <c>] [--target-issue <id>] [--target-fingerprint <fp>]
              [--field <name>] [--domain <d>] [--area <a>] [--suggestion <text>]
              [--severity <low|medium|high>] [--event-key <k>] [--project <name>] [--pretty]
`;
  process.stdout.write(text);
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  const pretty = parsed.booleans.has("pretty");
  const all = parsed.booleans.has("all");
  const projectName = getFlag(parsed, "project");

  if (parsed.command === "help" || parsed.booleans.has("help") || parsed.command === "--help") {
    printHelp();
    return 0;
  }

  if (parsed.command === "projects") {
    const projects = loadGlobalProjects().map((p) => ({
      name: p.name,
      url: p.url,
      repoPath: p.repoPath ?? null,
      hasSecret: Boolean(p.secret),
    }));
    writeOut({ ok: true, projects }, pretty);
    return 0;
  }

  const targets = resolveTargetProjects({ projectName, all });

  if (parsed.command === "schema") {
    const res = await callProject(targets[0]!, "GET", "/schema");
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "summary") {
    if (!all) {
      const res = await callProject(targets[0]!, "GET", "/summary");
      writeOut(res.data, pretty);
      return res.status >= 200 && res.status < 300 ? 0 : 1;
    }
    const results = await Promise.all(
      targets.map(async (proj) => {
        try {
          const res = await callProject(proj, "GET", "/summary");
          return { project: proj.name, status: res.status, summary: res.data };
        } catch (err) {
          return { project: proj.name, status: 0, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    writeOut({ ok: results.every((r) => r.status >= 200 && r.status < 300), results }, pretty);
    return results.some((r) => r.status >= 200 && r.status < 300) ? 0 : 1;
  }

  if (parsed.command === "list") {
    const qs = new URLSearchParams();
    const kind = getFlag(parsed, "kind");
    const scope = getFlag(parsed, "scope");
    if (kind) qs.set("kind", kind);
    else if (scope) qs.set("kind", "meta_feedback");
    if (scope) qs.set("metaScope", scope);
    for (const [flag, param] of [
      ["domain", "domain"],
      ["area", "area"],
      ["code", "code"],
      ["code-prefix", "codePrefix"],
      ["fingerprint", "fingerprint"],
      ["status", "status"],
      ["assignee", "assignee"],
      ["assignee-ref", "assigneeRef"],
      ["source", "source"],
      ["revision", "revision"],
      ["q", "q"],
      ["sort", "sort"],
      ["page", "page"],
      ["limit", "limit"],
    ] as const) {
      const val = getFlag(parsed, flag);
      if (val) qs.set(param, val);
    }
    if (parsed.booleans.has("unassigned")) qs.set("assignment", "unassigned");
    else if (parsed.booleans.has("claimed")) qs.set("assignment", "claimed");
    else if (parsed.booleans.has("assigned")) qs.set("assignment", "assigned");
    const since = parseSince(getFlag(parsed, "since"));
    if (since) qs.set("since", since);
    for (const refPair of getAllFlags(parsed, "ref")) {
      const eq = refPair.indexOf("=");
      if (eq > 0) qs.set(`ref.${refPair.slice(0, eq).trim()}`, refPair.slice(eq + 1).trim());
    }
    const queryStr = qs.toString();
    const path = queryStr ? `/issues?${queryStr}` : "/issues";

    if (!all) {
      const res = await callProject(targets[0]!, "GET", path);
      writeOut(res.data, pretty);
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
    writeOut(
      {
        ok: results.every((r) => r.status >= 200 && r.status < 300),
        projects: results.map(({ items: _items, ...meta }) => meta),
        total: mergedItems.length,
        items: mergedItems,
      },
      pretty,
    );
    return results.some((r) => r.status >= 200 && r.status < 300) ? 0 : 1;
  }

  if (parsed.command === "show") {
    const id = parsed.positionals[0];
    if (!id) {
      throw new Error("Usage: reloop show <id>");
    }
    const res = await callProject(targets[0]!, "GET", `/issues/${encodeURIComponent(id)}`);
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "assign") {
    const id = parsed.positionals[0];
    const clear = parsed.booleans.has("clear");
    const to = getFlag(parsed, "to");
    const label = getFlag(parsed, "label");
    const ref = getFlag(parsed, "ref");
    if (!id || (!clear && !to)) {
      throw new Error("Usage: reloop assign <id> (--to <id> --label <name> [--ref <uri>] | --clear) [--note <text>]");
    }
    const body: Record<string, unknown> = clear
      ? { assignee: null }
      : { assignee: { id: to, label: label || to, ...(ref ? { ref } : {}) } };
    const status = getFlag(parsed, "status");
    const note = getFlag(parsed, "note");
    if (status) body.status = status;
    if (note !== undefined) body.resolutionNote = note;
    const res = await callProject(targets[0]!, "PATCH", `/issues/${encodeURIComponent(id)}`, body);
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "claim") {
    const id = parsed.positionals[0];
    if (!id) {
      throw new Error("Usage: reloop claim <id> [--to <id>] [--label <name>] [--ref <uri>] [--note <text>]");
    }
    const to = getFlag(parsed, "to");
    const label = getFlag(parsed, "label");
    const ref = getFlag(parsed, "ref");
    const note = getFlag(parsed, "note");
    const body: Record<string, unknown> = { claim: true };
    if (to) body.assignee = { id: to, label: label || to, ...(ref ? { ref } : {}) };
    if (note !== undefined) body.resolutionNote = note;
    const res = await callProject(targets[0]!, "PATCH", `/issues/${encodeURIComponent(id)}`, body);
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "update") {
    const id = parsed.positionals[0];
    const status = getFlag(parsed, "status");
    if (!id || !status) {
      throw new Error("Usage: reloop update <id> --status <open|triaged|resolved|ignored> [--note ...] [--commit ...] [--revision ...]");
    }
    const body: Record<string, unknown> = { status };
    const note = getFlag(parsed, "note");
    const commit = getFlag(parsed, "commit");
    const revision = getFlag(parsed, "revision");
    if (note !== undefined) body.resolutionNote = note;
    if (commit) body.fixCommit = commit;
    if (revision) body.resolvedRevision = revision;
    const res = await callProject(targets[0]!, "PATCH", `/issues/${encodeURIComponent(id)}`, body);
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  if (parsed.command === "meta") {
    const scope = getFlag(parsed, "scope");
    const action = getFlag(parsed, "action");
    const title = getFlag(parsed, "title");
    const summary = getFlag(parsed, "summary") ?? title;
    if (!scope || !action || !title) {
      throw new Error("Usage: reloop meta --scope <host|sdk> --action <action> --title <t> --summary <s>");
    }
    const body: Record<string, unknown> = {
      kind: "meta_feedback",
      title,
      summary,
      ...(getFlag(parsed, "domain") ? { domain: getFlag(parsed, "domain") } : {}),
      ...(getFlag(parsed, "area") ? { area: getFlag(parsed, "area") } : {}),
      ...(getFlag(parsed, "severity") ? { severity: getFlag(parsed, "severity") } : {}),
      ...(getFlag(parsed, "event-key") ? { eventKey: getFlag(parsed, "event-key") } : {}),
      meta: {
        scope,
        action,
        ...(getFlag(parsed, "target-code") ? { targetCode: getFlag(parsed, "target-code") } : {}),
        ...(getFlag(parsed, "target-issue") ? { targetIssueId: getFlag(parsed, "target-issue") } : {}),
        ...(getFlag(parsed, "target-fingerprint") ? { targetFingerprint: getFlag(parsed, "target-fingerprint") } : {}),
        ...(getFlag(parsed, "field") ? { fieldKey: getFlag(parsed, "field") } : {}),
        ...(getFlag(parsed, "suggestion") ? { suggestion: getFlag(parsed, "suggestion") } : {}),
      },
    };
    const res = await callProject(targets[0]!, "POST", "/issues", body);
    writeOut(res.data, pretty);
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }

  throw new Error(`Unknown command: ${parsed.command}. Run "reloop --help" for usage.`);
}
