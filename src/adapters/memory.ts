import { randomUUID } from "node:crypto";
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

function clone<T>(value: T): T {
  return structuredClone(value);
}

function emptyKindCounts(): Record<IssueKind, number> {
  return {
    capability_gap: 0,
    agent_quality: 0,
    runtime_bug: 0,
    user_feedback: 0,
    meta_feedback: 0,
  };
}

export function matchesMemoryFilter(doc: IssueRecord, filter: StoreQueryFilter): boolean {
  if (filter.kind && doc.kind !== filter.kind) return false;
  if (filter.domain && doc.domain !== filter.domain) return false;
  if (filter.area && doc.area !== filter.area) return false;
  if (filter.code && doc.code !== filter.code) return false;
  if (filter.codePrefix && !doc.code.startsWith(filter.codePrefix)) return false;
  if (filter.fingerprint && doc.fingerprint !== filter.fingerprint) return false;
  if (filter.fixRepo && doc.fixRepo !== filter.fixRepo) return false;
  if (filter.source && doc.source !== filter.source) return false;
  if (filter.metaScope && doc.meta?.scope !== filter.metaScope) return false;
  if (filter.assignee && doc.assignee?.id !== filter.assignee) return false;
  if (filter.assigneeRef && doc.assignee?.ref !== filter.assigneeRef) return false;
  if (filter.assignment === "unassigned" && doc.assignee) return false;
  if (filter.assignment === "assigned" && !doc.assignee) return false;
  if (filter.assignment === "claimed" && !doc.assignee?.claimedAt) return false;

  if (filter.status === "unresolved") {
    if (doc.status !== "open" && doc.status !== "triaged") return false;
  } else if (filter.status && filter.status !== "all") {
    if (doc.status !== filter.status) return false;
  }

  if (filter.since && new Date(doc.lastSeenAt).getTime() < filter.since.getTime()) {
    return false;
  }

  if (filter.revision) {
    const rev = filter.revision;
    const hit =
      doc.resolvedRevision === rev ||
      doc.samples.some((s) => s.appRevision === rev);
    if (!hit) return false;
  }

  if (filter.q) {
    const needle = filter.q.toLowerCase();
    const hay = `${doc.title}\n${doc.summary}\n${doc.code}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }

  if (filter.refs) {
    for (const [k, v] of Object.entries(filter.refs)) {
      const hit = doc.samples.some((s) => s.refs?.[k] === v);
      if (!hit) return false;
    }
  }

  return true;
}

export function applyRecordPatch(doc: IssueRecord, patch: StorePatchInput): void {
  if (patch.status !== undefined) doc.status = patch.status;
  if (patch.assignee !== undefined) doc.assignee = patch.assignee ? clone(patch.assignee) : null;
  if (patch.resolutionNote !== undefined) doc.resolutionNote = patch.resolutionNote;
  if (patch.fixCommit === null) delete doc.fixCommit;
  else if (patch.fixCommit !== undefined) doc.fixCommit = patch.fixCommit;
  if (patch.fixRepo === null) delete doc.fixRepo;
  else if (patch.fixRepo !== undefined) doc.fixRepo = patch.fixRepo;
  if (patch.resolvedRevision === null) delete doc.resolvedRevision;
  else if (patch.resolvedRevision !== undefined) doc.resolvedRevision = patch.resolvedRevision;
  if (patch.preFixRevisions !== undefined) doc.preFixRevisions = [...patch.preFixRevisions];
  if (patch.preFixCommits !== undefined) doc.preFixCommits = [...patch.preFixCommits];
  if (patch.resolvedAt !== undefined) doc.resolvedAt = patch.resolvedAt;
  if (patch.expiresAt !== undefined) doc.expiresAt = patch.expiresAt;
  if (patch.title !== undefined) doc.title = patch.title;
  if (patch.summary !== undefined) doc.summary = patch.summary;
  if (patch.lastSeenAt !== undefined) doc.lastSeenAt = patch.lastSeenAt;
  if (patch.incOccurrence) doc.occurrenceCount += patch.incOccurrence;
  if (patch.incTruncated) doc.truncatedSampleCount += patch.incTruncated;
  if (patch.meta !== undefined) doc.meta = clone(patch.meta);

  if (patch.addActorId && !doc.actorIds.includes(patch.addActorId)) {
    doc.actorIds.push(patch.addActorId);
    doc.affectedActorCount += 1;
  }
  if (patch.pushSample) {
    doc.samples.push(clone(patch.pushSample));
    const max = patch.maxSamples ?? 10;
    if (doc.samples.length > max) doc.samples = doc.samples.slice(-max);
  }
  if (patch.pushEventKey) {
    doc.recentEventKeys.push(patch.pushEventKey);
    const max = patch.maxEventKeys ?? 200;
    if (doc.recentEventKeys.length > max) doc.recentEventKeys = doc.recentEventKeys.slice(-max);
  }
  if (patch.pushTriageEntry) {
    doc.triageLog.push(clone(patch.pushTriageEntry));
    const max = patch.maxTriageLog ?? 20;
    if (doc.triageLog.length > max) doc.triageLog = doc.triageLog.slice(-max);
  }
}

export function createMemoryStore(): IssueStore {
  const docs = new Map<string, IssueRecord>();
  const byFingerprint = new Map<string, string>();

  return {
    async findById(id) {
      const doc = docs.get(id);
      return doc ? clone(doc) : null;
    },

    async findByFingerprint(fingerprint) {
      const id = byFingerprint.get(fingerprint);
      if (!id) return null;
      const doc = docs.get(id);
      return doc ? clone(doc) : null;
    },

    async create(input: StoreCreateInput) {
      if (byFingerprint.has(input.fingerprint)) {
        throw new Error(`duplicate_fingerprint:${input.fingerprint}`);
      }
      const id = randomUUID();
      const record: IssueRecord = { ...clone(input), id };
      docs.set(id, record);
      byFingerprint.set(record.fingerprint, id);
      return clone(record);
    },

    async updateById(id, patch: StorePatchInput, options) {
      const doc = docs.get(id);
      if (!doc) return { matched: false, record: null };
      if (options?.ifEventKeyAbsent && doc.recentEventKeys.includes(options.ifEventKeyAbsent)) {
        return { matched: false, record: clone(doc) };
      }

      applyRecordPatch(doc, patch);
      return { matched: true, record: clone(doc) };
    },

    async query(filter) {
      const matched = [...docs.values()].filter((d) => matchesMemoryFilter(d, filter));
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
      const items = matched.slice(start, start + filter.pageSize).map(clone);
      return { items, total: matched.length };
    },

    async countUnresolvedByKind() {
      const counts = emptyKindCounts();
      for (const doc of docs.values()) {
        if (doc.status === "open" || doc.status === "triaged") {
          if (RELOOP_KINDS.includes(doc.kind)) counts[doc.kind] += 1;
        }
      }
      return counts;
    },

    async countUnresolvedMetaByScope() {
      const counts: Record<MetaScope, number> = { host: 0, sdk: 0 };
      for (const doc of docs.values()) {
        if (
          doc.kind === "meta_feedback" &&
          (doc.status === "open" || doc.status === "triaged")
        ) {
          const scope = doc.meta?.scope ?? "host";
          counts[scope] = (counts[scope] ?? 0) + 1;
        }
      }
      return counts;
    },

    async countUnresolvedByDomain() {
      const counts: Record<string, number> = {};
      for (const doc of docs.values()) {
        if (
          doc.kind !== "meta_feedback" &&
          (doc.status === "open" || doc.status === "triaged")
        ) {
          counts[doc.domain] = (counts[doc.domain] ?? 0) + 1;
        }
      }
      return counts;
    },

    async listAll(limit = 500, options) {
      const statusSet = options?.statuses?.length ? new Set(options.statuses) : null;
      const sorted = [...docs.values()]
        .filter((d) => !statusSet || statusSet.has(d.status))
        .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
      return (limit > 0 ? sorted.slice(0, limit) : sorted).map(clone);
    },

    async pruneExpired(now) {
      const nowMs = now.getTime();
      let deleted = 0;
      for (const [id, doc] of docs.entries()) {
        if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= nowMs) {
          docs.delete(id);
          byFingerprint.delete(doc.fingerprint);
          deleted += 1;
        }
      }
      return deleted;
    },
  };
}
