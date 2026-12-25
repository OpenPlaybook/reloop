import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ReloopProjectConfig = {
  name: string;
  url: string;
  secret: string;
  repoPath?: string;
};

export type ReloopRepoManifest = {
  project?: string;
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

export function loadGlobalProjects(): ReloopProjectConfig[] {
  const configPath = process.env.RELOOP_CONFIG?.trim() || GLOBAL_CONFIG_PATH;
  if (!existsSync(configPath)) return [];
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  if (Array.isArray(raw)) {
    return raw.filter(
      (p): p is ReloopProjectConfig =>
        Boolean(p && typeof p === "object" && (p as ReloopProjectConfig).name && (p as ReloopProjectConfig).url),
    );
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { projects?: ReloopProjectConfig[] } & Record<string, unknown>;
    if (Array.isArray(obj.projects)) {
      return obj.projects;
    }
    const list: ReloopProjectConfig[] = [];
    for (const [name, entry] of Object.entries(obj)) {
      if (entry && typeof entry === "object" && "url" in entry) {
        const e = entry as { url?: string; secret?: string; repoPath?: string };
        if (typeof e.url === "string" && typeof e.secret === "string") {
          list.push({ name, url: e.url, secret: e.secret, repoPath: e.repoPath });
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

  const envUrl = process.env.RELOOP_URL?.trim();
  const envSecret = process.env.RELOOP_SECRET?.trim();
  if (envUrl && envSecret) {
    return [{ name: process.env.RELOOP_PROJECT?.trim() || "env", url: envUrl, secret: envSecret }];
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
