import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  RELOOP_KINDS,
  type IssueKind,
  type IssueRecord,
  type IssueStore,
  type MetaScope,
  type StoreCreateInput,
  type StorePatchInput,
  type StoreQueryFilter,
} from "../core/types.js";
import { applyRecordPatch, matchesMemoryFilter } from "./memory.js";

const PRUNE_INTERVAL_MS = 3_600_000;

export type SqliteStoreOptions = {
  filename: string;
  tableName?: string;
  pruneIntervalMs?: number;
};

export function createSqliteStore(options: SqliteStoreOptions): IssueStore & { close(): void } {
  const table = (options.tableName ?? "reloop_issues").replace(/[^a-zA-Z0-9_]/g, "_");
  const pruneIntervalMs = options.pruneIntervalMs ?? PRUNE_INTERVAL_MS;
  const db = new DatabaseSync(options.filename);
  let lastPruneMs = 0;

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      domain TEXT NOT NULL,
      area TEXT NOT NULL,
      code TEXT NOT NULL,
      status TEXT NOT NULL,
      meta_scope TEXT,
      occurrence_count INTEGER NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_${table}_kind_status ON ${table} (kind, status, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_${table}_expires ON ${table} (expires_at);
  `);

  const stmtById = db.prepare(`SELECT payload FROM ${table} WHERE id = ?`);
  const stmtByFp = db.prepare(`SELECT payload FROM ${table} WHERE fingerprint = ?`);
  const stmtAll = db.prepare(`SELECT payload FROM ${table} ORDER BY last_seen_at DESC LIMIT ?`);
  const stmtInsert = db.prepare(`
    INSERT INTO ${table} (
      id, fingerprint, kind, domain, area, code, status, meta_scope,
      occurrence_count, last_seen_at, expires_at, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdate = db.prepare(`
    UPDATE ${table} SET
      kind = ?, domain = ?, area = ?, code = ?, status = ?, meta_scope = ?,
      occurrence_count = ?, last_seen_at = ?, expires_at = ?, payload = ?
    WHERE id = ?
  `);
  const stmtPrune = db.prepare(
    `DELETE FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
  );

  function parseRow(row: unknown): IssueRecord | null {
    const r = row as { payload?: string } | undefined;
    if (!r?.payload) return null;
    const parsed = JSON.parse(r.payload) as IssueRecord;
    return {
      ...parsed,
      preFixCommits: Array.isArray(parsed.preFixCommits)
        ? parsed.preFixCommits.map(String)
        : [],
    };
  }

  function maybePrune(now: Date): void {
    const ms = now.getTime();
    if (ms - lastPruneMs < pruneIntervalMs) return;
    lastPruneMs = ms;
    stmtPrune.run(now.toISOString());
  }

  function loadAll(limit = 2000, statuses?: string[]): IssueRecord[] {
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(", ");
      const sql =
        limit > 0
          ? `SELECT payload FROM ${table} WHERE status IN (${placeholders}) ORDER BY last_seen_at DESC LIMIT ?`
          : `SELECT payload FROM ${table} WHERE status IN (${placeholders}) ORDER BY last_seen_at DESC`;
      const args = limit > 0 ? [...statuses, limit] : statuses;
      return db
        .prepare(sql)
        .all(...args)
        .map((row) => parseRow(row))
        .filter((d): d is IssueRecord => d !== null);
    }
    const rows =
      limit > 0
        ? stmtAll.all(limit)
        : db.prepare(`SELECT payload FROM ${table} ORDER BY last_seen_at DESC`).all();
    return rows
      .map((row) => parseRow(row))
      .filter((d): d is IssueRecord => d !== null);
  }

  return {
    close() {
      db.close();
    },

    async findById(id) {
      return parseRow(stmtById.get(id));
    },

    async findByFingerprint(fingerprint) {
      return parseRow(stmtByFp.get(fingerprint));
    },

    async create(input: StoreCreateInput) {
      maybePrune(new Date());
      const id = randomUUID();
      const record: IssueRecord = { ...structuredClone(input), id };
      stmtInsert.run(
        id,
        record.fingerprint,
        record.kind,
        record.domain,
        record.area,
        record.code,
        record.status,
        record.meta?.scope ?? null,
        record.occurrenceCount,
        record.lastSeenAt,
        record.expiresAt,
        JSON.stringify(record),
      );
      return record;
    },

    async updateById(id, patch: StorePatchInput, opts) {
      maybePrune(new Date());
      const doc = parseRow(stmtById.get(id));
      if (!doc) return { matched: false, record: null };
      if (opts?.ifEventKeyAbsent && doc.recentEventKeys.includes(opts.ifEventKeyAbsent)) {
        return { matched: false, record: doc };
      }

      applyRecordPatch(doc, patch);

      stmtUpdate.run(
        doc.kind,
        doc.domain,
        doc.area,
        doc.code,
        doc.status,
        doc.meta?.scope ?? null,
        doc.occurrenceCount,
        doc.lastSeenAt,
        doc.expiresAt,
        JSON.stringify(doc),
        doc.id,
      );
      return { matched: true, record: doc };
    },

    async query(filter: StoreQueryFilter) {
      const clauses: string[] = [];
      const args: Array<string | number> = [];
      if (filter.kind) {
        clauses.push("kind = ?");
        args.push(filter.kind);
      }
      if (filter.domain) {
        clauses.push("domain = ?");
        args.push(filter.domain);
      }
      if (filter.area) {
        clauses.push("area = ?");
        args.push(filter.area);
      }
      if (filter.code) {
        clauses.push("code = ?");
        args.push(filter.code);
      }
      if (filter.fingerprint) {
        clauses.push("fingerprint = ?");
        args.push(filter.fingerprint);
      }
      if (filter.metaScope) {
        clauses.push("meta_scope = ?");
        args.push(filter.metaScope);
      }
      if (filter.status === "unresolved") {
        clauses.push("status IN ('open', 'triaged')");
      } else if (filter.status && filter.status !== "all") {
        clauses.push("status = ?");
        args.push(filter.status);
      }
      if (filter.since) {
        clauses.push("last_seen_at >= ?");
        args.push(filter.since.toISOString());
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db
        .prepare(`SELECT payload FROM ${table} ${where} ORDER BY last_seen_at DESC`)
        .all(...args);
      const matched = rows
        .map((row) => parseRow(row))
        .filter((d): d is IssueRecord => d !== null && matchesMemoryFilter(d, filter));
      matched.sort((a, b) => {
        if (filter.sort === "count") {
          const diff = b.occurrenceCount - a.occurrenceCount;
          if (diff !== 0) return diff;
        }
        const timeDiff = b.lastSeenAt.localeCompare(a.lastSeenAt);
        if (timeDiff !== 0) return timeDiff;
        return b.id.localeCompare(a.id);
      });
      const start = (filter.page - 1) * filter.pageSize;
      return { items: matched.slice(start, start + filter.pageSize), total: matched.length };
    },

    async countUnresolvedByKind() {
      const counts: Record<IssueKind, number> = {
        capability_gap: 0,
        agent_quality: 0,
        runtime_bug: 0,
        user_feedback: 0,
        meta_feedback: 0,
      };
      const rows = db
        .prepare(`SELECT kind, COUNT(*) AS cnt FROM ${table} WHERE status IN ('open', 'triaged') GROUP BY kind`)
        .all() as Array<{ kind?: string; cnt?: number }>;
      for (const row of rows) {
        if (row.kind && RELOOP_KINDS.includes(row.kind as IssueKind)) {
          counts[row.kind as IssueKind] = Number(row.cnt ?? 0);
        }
      }
      return counts;
    },

    async countUnresolvedMetaByScope() {
      const counts: Record<MetaScope, number> = { host: 0, sdk: 0 };
      const rows = db
        .prepare(
          `SELECT COALESCE(meta_scope, 'host') AS scope, COUNT(*) AS cnt FROM ${table} WHERE kind = 'meta_feedback' AND status IN ('open', 'triaged') GROUP BY COALESCE(meta_scope, 'host')`,
        )
        .all() as Array<{ scope?: string; cnt?: number }>;
      for (const row of rows) {
        if (row.scope === "sdk") counts.sdk = Number(row.cnt ?? 0);
        else counts.host += Number(row.cnt ?? 0);
      }
      return counts;
    },

    async countUnresolvedByDomain() {
      const counts: Record<string, number> = {};
      const rows = db
        .prepare(
          `SELECT domain, COUNT(*) AS cnt FROM ${table} WHERE kind != 'meta_feedback' AND status IN ('open', 'triaged') GROUP BY domain`,
        )
        .all() as Array<{ domain?: string; cnt?: number }>;
      for (const row of rows) {
        if (row.domain) counts[row.domain] = Number(row.cnt ?? 0);
      }
      return counts;
    },

    async listAll(limit = 500, options) {
      return loadAll(limit, options?.statuses);
    },

    async pruneExpired(now) {
      lastPruneMs = now.getTime();
      const result = stmtPrune.run(now.toISOString());
      return Number(result.changes ?? 0);
    },
  };
}
