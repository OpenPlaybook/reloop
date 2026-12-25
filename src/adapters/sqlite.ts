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
import { matchesMemoryFilter } from "./memory.js";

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
    return JSON.parse(r.payload) as IssueRecord;
  }

  function maybePrune(now: Date): void {
    const ms = now.getTime();
    if (ms - lastPruneMs < pruneIntervalMs) return;
    lastPruneMs = ms;
    stmtPrune.run(now.toISOString());
  }

  function loadAll(limit = 2000): IssueRecord[] {
    return stmtAll
      .all(limit)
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

      if (patch.status !== undefined) doc.status = patch.status;
      if (patch.resolutionNote !== undefined) doc.resolutionNote = patch.resolutionNote;
      if (patch.fixCommit === null) delete doc.fixCommit;
      else if (patch.fixCommit !== undefined) doc.fixCommit = patch.fixCommit;
      if (patch.resolvedRevision === null) delete doc.resolvedRevision;
      else if (patch.resolvedRevision !== undefined) doc.resolvedRevision = patch.resolvedRevision;
      if (patch.preFixRevisions !== undefined) doc.preFixRevisions = [...patch.preFixRevisions];
      if (patch.resolvedAt !== undefined) doc.resolvedAt = patch.resolvedAt;
      if (patch.expiresAt !== undefined) doc.expiresAt = patch.expiresAt;
      if (patch.title !== undefined) doc.title = patch.title;
      if (patch.summary !== undefined) doc.summary = patch.summary;
      if (patch.lastSeenAt !== undefined) doc.lastSeenAt = patch.lastSeenAt;
      if (patch.incOccurrence) doc.occurrenceCount += patch.incOccurrence;
      if (patch.incTruncated) doc.truncatedSampleCount += patch.incTruncated;
      if (patch.meta !== undefined) doc.meta = structuredClone(patch.meta);

      if (patch.addActorId && !doc.actorIds.includes(patch.addActorId)) {
        doc.actorIds.push(patch.addActorId);
        doc.affectedActorCount += 1;
      }
      if (patch.pushSample) {
        doc.samples.push(structuredClone(patch.pushSample));
        const max = patch.maxSamples ?? 10;
        if (doc.samples.length > max) doc.samples = doc.samples.slice(-max);
      }
      if (patch.pushEventKey) {
        doc.recentEventKeys.push(patch.pushEventKey);
        const max = patch.maxEventKeys ?? 200;
        if (doc.recentEventKeys.length > max) doc.recentEventKeys = doc.recentEventKeys.slice(-max);
      }
      if (patch.pushTriageEntry) {
        doc.triageLog.push(structuredClone(patch.pushTriageEntry));
        const max = patch.maxTriageLog ?? 20;
        if (doc.triageLog.length > max) doc.triageLog = doc.triageLog.slice(-max);
      }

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
      const matched = loadAll(5000).filter((d) => matchesMemoryFilter(d, filter));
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
      for (const doc of loadAll(5000)) {
        if (doc.status === "open" || doc.status === "triaged") {
          if (RELOOP_KINDS.includes(doc.kind)) counts[doc.kind] += 1;
        }
      }
      return counts;
    },

    async countUnresolvedMetaByScope() {
      const counts: Record<MetaScope, number> = { host: 0, sdk: 0 };
      for (const doc of loadAll(5000)) {
        if (doc.kind === "meta_feedback" && (doc.status === "open" || doc.status === "triaged")) {
          const scope = doc.meta?.scope ?? "host";
          counts[scope] = (counts[scope] ?? 0) + 1;
        }
      }
      return counts;
    },

    async countUnresolvedByDomain() {
      const counts: Record<string, number> = {};
      for (const doc of loadAll(5000)) {
        if (doc.kind !== "meta_feedback" && (doc.status === "open" || doc.status === "triaged")) {
          counts[doc.domain] = (counts[doc.domain] ?? 0) + 1;
        }
      }
      return counts;
    },

    async listAll(limit = 500) {
      return loadAll(limit);
    },

    async pruneExpired(now) {
      lastPruneMs = now.getTime();
      const result = stmtPrune.run(now.toISOString());
      return Number(result.changes ?? 0);
    },
  };
}
