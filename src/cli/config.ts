import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type ReloopProjectConfig = {
  name: string;
  url: string;
  secret: string;
  repoPath?: string;
};

export type ReloopRepoManifest = {
  project?: string;
  repo?: string;
  url?: string;
  secretEnv?: string;
  telemetryPaths?: string[];
  drilldownRunbook?: string;
};

const GLOBAL_CONFIG_PATH = join(homedir(), ".config", "reloop", "projects.json");

export function loadRepoManifest(startDir = process.cwd()): {
  path: string;
  manifest: ReloopRepoManifest;
} | null {
  let current = resolve(startDir);
  for (;;) {
    const candidate = join(current, ".reloop.json");
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, "utf8")) as ReloopRepoManifest;
      return { path: candidate, manifest };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isValidProjectConfig(entry: unknown): entry is ReloopProjectConfig {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  return (
    typeof e.name === "string" &&
    e.name.trim().length > 0 &&
    typeof e.url === "string" &&
    e.url.trim().length > 0 &&
    typeof e.secret === "string" &&
    e.secret.trim().length > 0
  );
}

export function loadGlobalProjects(): ReloopProjectConfig[] {
  const configPath = process.env.RELOOP_CONFIG?.trim() || GLOBAL_CONFIG_PATH;
  if (!existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  if (Array.isArray(raw)) {
    return raw.filter(isValidProjectConfig);
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { projects?: unknown[] } & Record<string, unknown>;
    if (Array.isArray(obj.projects)) {
      return obj.projects.filter(isValidProjectConfig);
    }
    const list: ReloopProjectConfig[] = [];
    for (const [name, entry] of Object.entries(obj)) {
      if (entry && typeof entry === "object" && "url" in entry) {
        const e = entry as { url?: unknown; secret?: unknown; repoPath?: unknown };
        if (
          typeof e.url === "string" &&
          e.url.trim() &&
          typeof e.secret === "string" &&
          e.secret.trim()
        ) {
          list.push({
            name,
            url: e.url,
            secret: e.secret,
            ...(typeof e.repoPath === "string" ? { repoPath: e.repoPath } : {}),
          });
        }
      }
    }
    return list;
  }
  return [];
}

export function resolveTargetProjects(options: {
  projectName?: string;
  all?: boolean;
  cwd?: string;
}): ReloopProjectConfig[] {
  if (!options.all && !options.projectName) {
    const envUrl = process.env.RELOOP_URL?.trim();
    const envSecret = process.env.RELOOP_SECRET?.trim();
    if (envUrl && envSecret) {
      return [{ name: process.env.RELOOP_PROJECT?.trim() || "env", url: envUrl, secret: envSecret }];
    }
  }

  const projects = loadGlobalProjects();
  if (options.all) {
    if (projects.length === 0) {
      throw new Error("No projects configured in ~/.config/reloop/projects.json");
    }
    return projects;
  }

  if (options.projectName) {
    const match = projects.find((p) => p.name === options.projectName);
    if (!match) {
      throw new Error(`Project "${options.projectName}" not found in ~/.config/reloop/projects.json`);
    }
    return [match];
  }

  const repo = loadRepoManifest(options.cwd);
  if (repo?.manifest.project) {
    const match = projects.find((p) => p.name === repo.manifest.project);
    if (match) return [match];
    const secretEnvName = repo.manifest.secretEnv || "RELOOP_AGENT_SECRET";
    const secret = process.env[secretEnvName]?.trim();
    if (repo.manifest.url && secret) {
      return [{ name: repo.manifest.project, url: repo.manifest.url, secret }];
    }
    throw new Error(
      `Project "${repo.manifest.project}" declared in ${repo.path} not found in ~/.config/reloop/projects.json (and ${secretEnvName} is unset).`,
    );
  }

  if (projects.length === 1) return projects;
  throw new Error(
    "Cannot determine target project. Run inside a repo with .reloop.json, pass --project <name>, or set RELOOP_URL/RELOOP_SECRET.",
  );
}

export function resolveRepoName(
  explicitRepo?: string,
  manifest?: ReloopRepoManifest | null,
  cwd = process.cwd(),
): string | undefined {
  const explicit = explicitRepo?.trim();
  if (explicit) return explicit;
  const fromManifest = manifest?.repo?.trim();
  if (fromManifest) return fromManifest;
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (topLevel) {
      const name = basename(topLevel).trim();
      if (name) return name;
    }
  } catch {
    // Best-effort fallback when running outside a git repository.
  }
  return undefined;
}
