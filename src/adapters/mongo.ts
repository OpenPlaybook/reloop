import {
  RELOOP_KINDS,
  type IssueAssignee,
  type IssueKind,
  type IssueRecord,
  type IssueSample,
  type IssueSource,
  type IssueStatus,
  type IssueStore,
  type MetaFeedbackDetails,
  type MetaScope,
  type StoreCreateInput,
  type StorePatchInput,
  type StoreQueryFilter,
  type TriageLogEntry,
} from "../core/types.js";

/**
 * Structural subset of MongoDB's Collection interface so @openplaybook/reloop
 * requires zero dependency on `mongodb` or `mongoose` versions.
 */
export interface MongoCursorLike {
  sort(spec: Record<string, 1 | -1>): MongoCursorLike;
  skip(n: number): MongoCursorLike;
  limit(n: number): MongoCursorLike;
  toArray(): Promise<Record<string, unknown>[]>;
}

export interface MongoAggCursorLike {
  toArray(): Promise<Record<string, unknown>[]>;
}

export interface MongoCollectionLike {
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  find(filter: Record<string, unknown>): MongoCursorLike;
  insertOne(doc: Record<string, unknown>): Promise<{ insertedId: unknown }>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  aggregate(pipeline: Record<string, unknown>[]): MongoAggCursorLike;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  createIndex(
    keys: Record<string, 1 | -1>,
    options?: Record<string, unknown>,
  ): Promise<string>;
}

export type MongoStoreOptions = {
  getCollection: () => Promise<MongoCollectionLike> | MongoCollectionLike;
  ensureIndexes?: boolean;
  /** Optional helper to parse 24-char hex IDs into native ObjectId instances. */
  parseId?: (id: string) => unknown;
  /** Optional predicate to validate ID format before querying Mongo. */
  isValidId?: (id: string) => boolean;
};

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toIso(value: unknown, fallback: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function fromSampleDoc(raw: Record<string, unknown>): IssueSample {
  const actor =
    raw.actor && typeof raw.actor === "object" && !Array.isArray(raw.actor)
      ? (raw.actor as { id?: string; label?: string })
      : undefined;
  const refs =
    raw.refs && typeof raw.refs === "object" && !Array.isArray(raw.refs)
      ? (raw.refs as Record<string, string>)
      : undefined;
  const refLabels =
    raw.refLabels && typeof raw.refLabels === "object" && !Array.isArray(raw.refLabels)
      ? (raw.refLabels as Record<string, string>)
      : undefined;

  return {
    at: toIso(raw.at, new Date(0).toISOString()),
    summary: String(raw.summary ?? ""),
    ...(actor && (actor.id || actor.label) ? { actor } : {}),
    ...(refs && Object.keys(refs).length > 0 ? { refs } : {}),
    ...(refLabels && Object.keys(refLabels).length > 0 ? { refLabels } : {}),
    ...(typeof raw.appRevision === "string" && raw.appRevision
      ? { appRevision: raw.appRevision }
      : {}),
    ...(raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? { metadata: raw.metadata as Record<string, unknown> }
      : {}),
    ...(raw.truncated === true ? { truncated: true } : {}),
  };
}

function fromTriageDoc(raw: Record<string, unknown>): TriageLogEntry {
  return {
    at: toIso(raw.at, new Date(0).toISOString()),
    actor: String(raw.actor ?? "unknown"),
    action: String(raw.action ?? "status_change"),
    ...(typeof raw.status === "string" ? { status: raw.status as IssueStatus } : {}),
    ...(typeof raw.note === "string" ? { note: raw.note } : {}),
    ...(typeof raw.commit === "string" ? { commit: raw.commit } : {}),
    ...(typeof raw.revision === "string" ? { revision: raw.revision } : {}),
    ...(typeof raw.repo === "string" && raw.repo ? { repo: raw.repo } : {}),
  };
}

function fromAssigneeDoc(raw: unknown): IssueAssignee | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : id;
  return {
    id,
    label,
    ...(typeof obj.ref === "string" && obj.ref.trim() ? { ref: obj.ref.trim() } : {}),
    assignedAt: toIso(obj.assignedAt, new Date(0).toISOString()),
    ...(typeof obj.assignedBy === "string" && obj.assignedBy.trim()
      ? { assignedBy: obj.assignedBy.trim() }
      : {}),
    ...(obj.claimedAt ? { claimedAt: toIso(obj.claimedAt, new Date(0).toISOString()) } : {}),
  };
}

function fromMongoDoc(doc: Record<string, unknown>): IssueRecord {
  const nowIso = new Date(0).toISOString();
  const kind = (doc.kind as IssueKind) ?? "runtime_bug";
  const samples = Array.isArray(doc.samples)
    ? doc.samples.map((s) => fromSampleDoc((s ?? {}) as Record<string, unknown>))
    : [];
  const triageLog = Array.isArray(doc.triageLog)
    ? doc.triageLog.map((t) => fromTriageDoc((t ?? {}) as Record<string, unknown>))
    : [];
  const actorIds = Array.isArray(doc.actorIds) ? doc.actorIds.map(String) : [];
  const affectedActorCount =
    typeof doc.affectedActorCount === "number" ? doc.affectedActorCount : actorIds.length;
  const source: IssueSource =
    (doc.source as IssueSource) ??
    (kind === "user_feedback" ? "user" : kind === "meta_feedback" ? "agent" : "runtime");

  return {
    id: String(doc._id),
    fingerprint: String(doc.fingerprint ?? ""),
    kind,
    source,
    domain: String(doc.domain ?? "platform"),
    area: String(doc.area ?? "general"),
    code: String(doc.code ?? "unknown"),
    title: String(doc.title ?? ""),
    summary: String(doc.summary ?? ""),
    severity: (doc.severity as IssueRecord["severity"]) ?? "medium",
    status: (doc.status as IssueStatus) ?? "open",
    assignee: fromAssigneeDoc(doc.assignee),
    resolutionNote: String(doc.resolutionNote ?? ""),
    ...(typeof doc.fixCommit === "string" && doc.fixCommit ? { fixCommit: doc.fixCommit } : {}),
    ...(typeof doc.fixRepo === "string" && doc.fixRepo ? { fixRepo: doc.fixRepo } : {}),
    ...(typeof doc.resolvedRevision === "string" && doc.resolvedRevision
      ? { resolvedRevision: doc.resolvedRevision }
      : {}),
    preFixRevisions: Array.isArray(doc.preFixRevisions)
      ? doc.preFixRevisions.map(String)
      : [],
    preFixCommits: Array.isArray(doc.preFixCommits)
      ? doc.preFixCommits.map(String)
      : [],
    resolvedAt: toIsoOrNull(doc.resolvedAt),
    expiresAt: toIsoOrNull(doc.expiresAt),
    occurrenceCount: typeof doc.occurrenceCount === "number" ? doc.occurrenceCount : 1,
    actorIds,
    affectedActorCount,
    truncatedSampleCount:
      typeof doc.truncatedSampleCount === "number" ? doc.truncatedSampleCount : 0,
    firstSeenAt: toIso(doc.firstSeenAt, nowIso),
    lastSeenAt: toIso(doc.lastSeenAt, nowIso),
    samples,
    recentEventKeys: Array.isArray(doc.recentEventKeys)
      ? doc.recentEventKeys.map(String)
      : [],
    triageLog,
    ...(doc.meta && typeof doc.meta === "object" && !Array.isArray(doc.meta)
      ? { meta: doc.meta as MetaFeedbackDetails }
      : {}),
  };
}

function toSampleDoc(sample: IssueSample): Record<string, unknown> {
  return {
    at: new Date(sample.at),
    summary: sample.summary,
    ...(sample.actor ? { actor: sample.actor } : {}),
    ...(sample.refs ? { refs: sample.refs } : {}),
    ...(sample.refLabels ? { refLabels: sample.refLabels } : {}),
    ...(sample.appRevision ? { appRevision: sample.appRevision } : {}),
    ...(sample.metadata ? { metadata: sample.metadata } : {}),
    ...(sample.truncated ? { truncated: true } : {}),
  };
}

function toTriageDoc(entry: TriageLogEntry): Record<string, unknown> {
  return {
    at: new Date(entry.at),
    actor: entry.actor,
    action: entry.action,
    ...(entry.status ? { status: entry.status } : {}),
    ...(entry.note ? { note: entry.note } : {}),
    ...(entry.commit ? { commit: entry.commit } : {}),
    ...(entry.revision ? { revision: entry.revision } : {}),
    ...(entry.repo ? { repo: entry.repo } : {}),
  };
}

function buildMongoQuery(filter: StoreQueryFilter): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  if (filter.kind) query.kind = filter.kind;
  if (filter.domain) query.domain = filter.domain;
  if (filter.area) query.area = filter.area;
  if (filter.code) query.code = filter.code;
  else if (filter.codePrefix) {
    query.code = { $regex: `^${escapeRegExp(filter.codePrefix)}` };
  }
  if (filter.fingerprint) query.fingerprint = filter.fingerprint;
  if (filter.fixRepo) query.fixRepo = filter.fixRepo;
  if (filter.source) query.source = filter.source;
  if (filter.metaScope) query["meta.scope"] = filter.metaScope;
  if (filter.assignee) query["assignee.id"] = filter.assignee;
  if (filter.assigneeRef) query["assignee.ref"] = filter.assigneeRef;
  if (filter.assignment === "assigned") {
    query["assignee.id"] = filter.assignee ?? { $exists: true, $ne: null };
  } else if (filter.assignment === "claimed") {
    query["assignee.claimedAt"] = { $exists: true, $ne: null };
  } else if (filter.assignment === "unassigned") {
    const clause = { $or: [{ assignee: null }, { assignee: { $exists: false } }] };
    if (query.$and) (query.$and as unknown[]).push(clause);
    else query.$and = [clause];
  }

  if (filter.status === "unresolved") {
    query.status = { $in: ["open", "triaged"] };
  } else if (filter.status && filter.status !== "all") {
    query.status = filter.status;
  }

  if (filter.since) {
    query.lastSeenAt = { $gte: filter.since };
  }

  if (filter.revision) {
    query.$or = [
      { resolvedRevision: filter.revision },
      { "samples.appRevision": filter.revision },
    ];
  }

  if (filter.q) {
    const regex = { $regex: escapeRegExp(filter.q), $options: "i" };
    const qClause = [{ title: regex }, { summary: regex }, { code: regex }];
    if (query.$or) {
      query.$and = [{ $or: query.$or }, { $or: qClause }];
      delete query.$or;
    } else {
      query.$or = qClause;
    }
  }

  if (filter.refs) {
    for (const [k, v] of Object.entries(filter.refs)) {
      const key = k.trim();
      if (!key || /^(__proto__|constructor|prototype|\$)|\./.test(key) || key.includes("\0")) continue;
      query[`samples.refs.${key}`] = v;
    }
  }

  return query;
}

export function createMongoStore(options: MongoStoreOptions): IssueStore {
  const shouldEnsureIndexes = options.ensureIndexes !== false;
  let indexPromise: Promise<void> | null = null;

  async function col(): Promise<MongoCollectionLike> {
    const collection = await options.getCollection();
    if (shouldEnsureIndexes && !indexPromise) {
      indexPromise = (async () => {
        await Promise.all([
          collection.createIndex({ fingerprint: 1 }, { unique: true, name: "fingerprint_1" }),
          collection.createIndex(
            { kind: 1, status: 1, lastSeenAt: -1 },
            { name: "kind_1_status_1_lastSeenAt_-1" },
          ),
          collection.createIndex(
            { kind: 1, domain: 1, status: 1, occurrenceCount: -1 },
            { name: "kind_1_domain_1_status_1_occurrenceCount_-1" },
          ),
          collection.createIndex(
            { kind: 1, domain: 1, area: 1, status: 1, lastSeenAt: -1 },
            { name: "kind_1_domain_1_area_1_status_1_lastSeenAt_-1" },
          ),
          collection.createIndex(
            { "meta.scope": 1, status: 1, lastSeenAt: -1 },
            { name: "meta_scope_1_status_1_lastSeenAt_-1" },
          ),
          collection.createIndex(
            { "assignee.id": 1, status: 1, lastSeenAt: -1 },
            { name: "assignee_id_1_status_1_lastSeenAt_-1" },
          ),
          collection.createIndex(
            { expiresAt: 1 },
            { expireAfterSeconds: 0, name: "expiresAt_ttl" },
          ),
        ]);
      })().catch((err) => {
        indexPromise = null;
        throw err;
      });
    }
    if (indexPromise) {
      await indexPromise;
    }
    return collection;
  }

  function resolveId(id: string): { ok: true; value: unknown } | { ok: false } {
    if (options.isValidId && !options.isValidId(id)) return { ok: false };
    return { ok: true, value: options.parseId ? options.parseId(id) : id };
  }

  return {
    async findById(id) {
      const parsed = resolveId(id);
      if (!parsed.ok) return null;
      const doc = await (await col()).findOne({ _id: parsed.value });
      return doc ? fromMongoDoc(doc) : null;
    },

    async findByFingerprint(fingerprint) {
      const doc = await (await col()).findOne({ fingerprint });
      return doc ? fromMongoDoc(doc) : null;
    },

    async create(input: StoreCreateInput) {
      const payload: Record<string, unknown> = {
        fingerprint: input.fingerprint,
        kind: input.kind,
        source: input.source,
        domain: input.domain,
        area: input.area,
        code: input.code,
        title: input.title,
        summary: input.summary,
        severity: input.severity,
        status: input.status,
        assignee: input.assignee ?? null,
        resolutionNote: input.resolutionNote,
        ...(input.fixCommit ? { fixCommit: input.fixCommit } : {}),
        ...(input.fixRepo ? { fixRepo: input.fixRepo } : {}),
        ...(input.resolvedRevision ? { resolvedRevision: input.resolvedRevision } : {}),
        preFixRevisions: input.preFixRevisions,
        preFixCommits: input.preFixCommits,
        resolvedAt: input.resolvedAt ? new Date(input.resolvedAt) : null,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        occurrenceCount: input.occurrenceCount,
        actorIds: input.actorIds,
        affectedActorCount: input.affectedActorCount,
        truncatedSampleCount: input.truncatedSampleCount,
        firstSeenAt: new Date(input.firstSeenAt),
        lastSeenAt: new Date(input.lastSeenAt),
        samples: input.samples.map(toSampleDoc),
        recentEventKeys: input.recentEventKeys,
        triageLog: input.triageLog.map(toTriageDoc),
        ...(input.meta ? { meta: input.meta } : {}),
      };
      const res = await (await col()).insertOne(payload);
      return fromMongoDoc({ ...payload, _id: res.insertedId });
    },

    async updateById(id, patch: StorePatchInput, opts) {
      const parsed = resolveId(id);
      if (!parsed.ok) return { matched: false, record: null };

      const setPatch: Record<string, unknown> = {};
      const unsetPatch: Record<string, 1> = {};
      const incPatch: Record<string, number> = {};
      const pushPatch: Record<string, unknown> = {};

      if (patch.status !== undefined) setPatch.status = patch.status;
      if (patch.assignee !== undefined) setPatch.assignee = patch.assignee ?? null;
      if (patch.resolutionNote !== undefined) setPatch.resolutionNote = patch.resolutionNote;
      if (patch.fixCommit === null) unsetPatch.fixCommit = 1;
      else if (patch.fixCommit !== undefined) setPatch.fixCommit = patch.fixCommit;
      if (patch.fixRepo === null) unsetPatch.fixRepo = 1;
      else if (patch.fixRepo !== undefined) setPatch.fixRepo = patch.fixRepo;
      if (patch.resolvedRevision === null) unsetPatch.resolvedRevision = 1;
      else if (patch.resolvedRevision !== undefined) setPatch.resolvedRevision = patch.resolvedRevision;
      if (patch.preFixRevisions !== undefined) setPatch.preFixRevisions = patch.preFixRevisions;
      if (patch.preFixCommits !== undefined) setPatch.preFixCommits = patch.preFixCommits;
      if (patch.resolvedAt !== undefined) {
        setPatch.resolvedAt = patch.resolvedAt ? new Date(patch.resolvedAt) : null;
      }
      if (patch.expiresAt !== undefined) {
        setPatch.expiresAt = patch.expiresAt ? new Date(patch.expiresAt) : null;
      }
      if (patch.title !== undefined) setPatch.title = patch.title;
      if (patch.summary !== undefined) setPatch.summary = patch.summary;
      if (patch.lastSeenAt !== undefined) setPatch.lastSeenAt = new Date(patch.lastSeenAt);
      if (patch.meta !== undefined) setPatch.meta = patch.meta;

      if (patch.incOccurrence) incPatch.occurrenceCount = patch.incOccurrence;
      if (patch.incTruncated) incPatch.truncatedSampleCount = patch.incTruncated;

      if (patch.pushSample) {
        pushPatch.samples = {
          $each: [toSampleDoc(patch.pushSample)],
          $slice: -(patch.maxSamples ?? 10),
        };
      }
      if (patch.pushEventKey) {
        pushPatch.recentEventKeys = {
          $each: [patch.pushEventKey],
          $slice: -(patch.maxEventKeys ?? 200),
        };
      }
      if (patch.pushTriageEntry) {
        pushPatch.triageLog = {
          $each: [toTriageDoc(patch.pushTriageEntry)],
          $slice: -(patch.maxTriageLog ?? 20),
        };
      }

      const update: Record<string, unknown> = {};
      if (Object.keys(setPatch).length > 0) update.$set = setPatch;
      if (Object.keys(unsetPatch).length > 0) update.$unset = unsetPatch;
      if (Object.keys(incPatch).length > 0) update.$inc = incPatch;
      if (Object.keys(pushPatch).length > 0) update.$push = pushPatch;

      const filter: Record<string, unknown> = { _id: parsed.value };
      if (opts?.ifEventKeyAbsent) {
        filter.recentEventKeys = { $ne: opts.ifEventKeyAbsent };
      }

      const collection = await col();
      const result = await collection.updateOne(filter, update);
      if (result.matchedCount === 0) {
        const current = await collection.findOne({ _id: parsed.value });
        return { matched: false, record: current ? fromMongoDoc(current) : null };
      }
      if (patch.addActorId) {
        // Atomic guarded increment guarantees affectedActorCount never over-counts under concurrency.
        await collection.updateOne(
          { _id: parsed.value, actorIds: { $ne: patch.addActorId } },
          { $addToSet: { actorIds: patch.addActorId }, $inc: { affectedActorCount: 1 } },
        );
      }
      const updated = await collection.findOne({ _id: parsed.value });
      return { matched: true, record: updated ? fromMongoDoc(updated) : null };
    },

    async query(filter) {
      const collection = await col();
      const mongoQuery = buildMongoQuery(filter);
      const sortSpec: Record<string, 1 | -1> =
        filter.sort === "count"
          ? { occurrenceCount: -1, lastSeenAt: -1, _id: -1 }
          : { lastSeenAt: -1, _id: -1 };
      const [total, rawItems] = await Promise.all([
        collection.countDocuments(mongoQuery),
        collection
          .find(mongoQuery)
          .sort(sortSpec)
          .skip((filter.page - 1) * filter.pageSize)
          .limit(filter.pageSize)
          .toArray(),
      ]);
      return { items: rawItems.map(fromMongoDoc), total };
    },

    async countUnresolvedByKind() {
      const rows = await (await col())
        .aggregate([
          { $match: { status: { $in: ["open", "triaged"] } } },
          { $group: { _id: "$kind", count: { $sum: 1 } } },
        ])
        .toArray();
      const counts: Record<IssueKind, number> = {
        capability_gap: 0,
        agent_quality: 0,
        runtime_bug: 0,
        user_feedback: 0,
        meta_feedback: 0,
      };
      for (const row of rows) {
        const k = String(row._id) as IssueKind;
        if (RELOOP_KINDS.includes(k)) counts[k] = Number(row.count ?? 0);
      }
      return counts;
    },

    async countUnresolvedMetaByScope() {
      const rows = await (await col())
        .aggregate([
          { $match: { kind: "meta_feedback", status: { $in: ["open", "triaged"] } } },
          { $group: { _id: "$meta.scope", count: { $sum: 1 } } },
        ])
        .toArray();
      const counts: Record<MetaScope, number> = { host: 0, sdk: 0 };
      for (const row of rows) {
        if (row._id === "sdk") counts.sdk = Number(row.count ?? 0);
        else counts.host += Number(row.count ?? 0);
      }
      return counts;
    },

    async countUnresolvedByDomain() {
      const rows = await (await col())
        .aggregate([
          {
            $match: {
              kind: { $ne: "meta_feedback" },
              status: { $in: ["open", "triaged"] },
            },
          },
          { $group: { _id: "$domain", count: { $sum: 1 } } },
        ])
        .toArray();
      const counts: Record<string, number> = {};
      for (const row of rows) {
        counts[String(row._id)] = Number(row.count ?? 0);
      }
      return counts;
    },

    async listAll(limit = 500, options) {
      const filter: Record<string, unknown> = {};
      if (options?.statuses && options.statuses.length > 0) {
        filter.status = { $in: options.statuses };
      }
      const cursor = (await col()).find(filter).sort({ lastSeenAt: -1 });
      const raw = limit > 0 ? await cursor.limit(limit).toArray() : await cursor.toArray();
      return raw.map(fromMongoDoc);
    },

    async pruneExpired(now) {
      const res = await (await col()).deleteMany({
        expiresAt: { $ne: null, $lte: now },
      });
      return res.deletedCount ?? 0;
    },
  };
}
