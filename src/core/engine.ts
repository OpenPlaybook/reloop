import { computeExpiresAt, resolveRetentionPolicy } from "./retention.js";
import { clipString, sanitizeMetadata, type RedactSecretsOptions } from "./sanitize.js";
import {
  META_ACTIONS,
  META_SCOPES,
  RELOOP_KINDS,
  RELOOP_SEVERITIES,
  RELOOP_SOURCES,
  RELOOP_STATUSES,
  ReloopError,
  type IssueActor,
  type IssueAssignee,
  type IssueKind,
  type IssueRecord,
  type IssueSample,
  type IssueSource,
  type IssueStatus,
  type MetaFeedbackDetails,
  type PublicIssueItem,
  type ReloopConfig,
  type ReloopLimits,
  type ReloopListPayload,
  type ReloopListQuery,
  type ReloopMarkDeployedInput,
  type ReloopMarkDeployedResult,
  type ReloopMetaInput,
  type ReloopPolicy,
  type ReloopRefSchema,
  type ReloopReportInput,
  type ReloopSchemaPayload,
  type ReloopSummaryEntry,
  type ReloopSummaryPayload,
  type ReloopUpdateContext,
  type ReloopUpdateInput,
  type TriageLogEntry,
} from "./types.js";

export const RELOOP_SDK_VERSION = "0.1.0";

const DEFAULT_LIMITS: ReloopLimits = {
  maxSamples: 10,
  maxActors: 50,
  maxEventKeys: 200,
  maxTriageLog: 20,
  maxMetadataDepth: 3,
  maxMetadataKeys: 24,
  maxArrayItems: 20,
  maxStringLength: 400,
};

const DEFAULT_PAGE_SIZE = 30;
const MS_PER_DAY = 86_400_000;

export function toPublicIssueItem<
  TDomain extends string,
  TArea extends string,
  TRefKey extends string,
>(record: IssueRecord<TDomain, TArea, TRefKey>): PublicIssueItem<TDomain, TArea, TRefKey> {
  const {
    actorIds: _actorIds,
    recentEventKeys: _eventKeys,
    preFixRevisions: _preFix,
    preFixCommits: _preFixCommits,
    ...rest
  } = record;
  return {
    ...rest,
    samples: rest.samples.slice().reverse(),
  };
}

function isSameCommitSha(a: string, b: string): boolean {
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  if (la.length < 7 || lb.length < 7) return false;
  return la === lb || la.startsWith(lb) || lb.startsWith(la);
}

function appendPreFixCommit(
  existing: readonly string[] | undefined,
  commit: string | null | undefined,
): string[] | undefined {
  const clean = typeof commit === "string" ? commit.trim().toLowerCase() : "";
  if (clean.length < 7) return undefined;
  const next = (existing ?? []).map((c) => c.trim().toLowerCase()).filter((c) => c.length >= 7);
  const matchIdx = next.findIndex((prev) => isSameCommitSha(prev, clean));
  if (matchIdx >= 0) {
    // Upgrade a shorter prefix to a longer SHA without duplicating the entry.
    if (clean.length <= next[matchIdx]!.length) return undefined;
    next[matchIdx] = clean;
    return next.slice(-20);
  }
  next.push(clean);
  return next.slice(-20);
}

function toSummaryEntry(record: IssueRecord): ReloopSummaryEntry {
  return {
    id: record.id,
    kind: record.kind,
    domain: record.domain,
    area: record.area,
    code: record.code,
    title: record.title,
    status: record.status,
    severity: record.severity,
    occurrenceCount: record.occurrenceCount,
    affectedActorCount: record.affectedActorCount,
    lastSeenAt: record.lastSeenAt,
    ...(record.truncatedSampleCount > 0 ? { truncatedSampleCount: record.truncatedSampleCount } : {}),
  };
}

const UNSAFE_MAP_KEY_RE = /^(__proto__|constructor|prototype|\$)|\./;
const DUPLICATE_KEY_MSG_RE = /E11000|SQLITE_CONSTRAINT|UNIQUE constraint failed|duplicate[_ ]fingerprint|duplicate key/i;

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as {
    code?: unknown;
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (
    err.code === 11000 ||
    err.code === "11000" ||
    err.code === "SQLITE_CONSTRAINT" ||
    err.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    err.errcode === 1555 ||
    err.errcode === 2067
  ) {
    return true;
  }
  if (typeof err.errstr === "string" && err.errstr.toUpperCase().includes("SQLITE_CONSTRAINT")) {
    return true;
  }
  if (typeof err.message === "string" && DUPLICATE_KEY_MSG_RE.test(err.message)) {
    return true;
  }
  return err.cause ? isDuplicateKeyError(err.cause) : false;
}

function normalizeRecordMap(
  input: Record<string, string | undefined> | undefined,
  maxValLen = 120,
  redactOptions?: RedactSecretsOptions,
): Record<string, string> | undefined {
  if (!input || typeof input !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    const key = k.trim();
    if (!key || !v || UNSAFE_MAP_KEY_RE.test(key)) continue;
    const val = clipString(v, maxValLen, redactOptions).value;
    if (val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeActor(
  actor: IssueActor | undefined,
  redactOptions?: RedactSecretsOptions,
): IssueActor | undefined {
  if (!actor) return undefined;
  const id = clipString(actor.id, 120, redactOptions).value;
  const label = clipString(actor.label, 120, redactOptions).value;
  if (!id && !label) return undefined;
  return {
    ...(id ? { id } : {}),
    ...(label ? { label } : {}),
  };
}

function buildDefaultFingerprint(parts: {
  domain: string;
  area: string;
  kind: IssueKind;
  code: string;
}): string {
  return clipString(
    `${parts.domain}:${parts.area.trim()}:${parts.kind}:${parts.code.trim()}`,
    240,
    { redact: false },
  ).value;
}

function buildMetaFingerprint(input: {
  scope: string;
  targetCode?: string;
  action: string;
  fieldKey?: string;
}): string {
  const target = (input.targetCode?.trim() || "general").replace(/[^a-zA-Z0-9._:-]/g, "_");
  const field = (input.fieldKey?.trim() || "default").replace(/[^a-zA-Z0-9._:-]/g, "_");
  return clipString(`meta:${input.scope}:${target}:${input.action}:${field}`, 240, { redact: false }).value;
}

export function createReloop<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
>(config: ReloopConfig<TDomain, TArea, TRefKey>) {
  const store = config.store;
  const retention = resolveRetentionPolicy(config.retention);
  const limits: ReloopLimits = { ...DEFAULT_LIMITS, ...(config.limits ?? {}) };
  const policy: ReloopPolicy = {
    protectedKinds: [...(config.policy?.protectedKinds ?? [])],
  };
  const refsSchema = (config.refs ?? {}) as ReloopRefSchema<TRefKey>;
  const domainKeys = Object.keys(config.taxonomy.domains) as TDomain[];
  const areaKeys = Object.keys(config.taxonomy.areas) as TArea[];
  const defaultDomain = config.defaultDomain ?? domainKeys[0];
  const defaultMetaArea = config.defaultMetaArea ?? areaKeys[0];
  const drilldownHints = { ...(config.drilldownHints ?? {}) };
  const redactOptions: RedactSecretsOptions | undefined = config.extraSecretParams?.length
    ? { extraSecretParams: config.extraSecretParams }
    : undefined;

  async function resolveCurrentRevision(): Promise<string | null> {
    if (!config.getRevision) return null;
    try {
      const value = await config.getRevision();
      const trimmed = typeof value === "string" ? value.trim() : "";
      return trimmed || null;
    } catch {
      return null;
    }
  }

  function normalizeMeta(meta: MetaFeedbackDetails | undefined): MetaFeedbackDetails | undefined {
    if (!meta) return undefined;
    return {
      scope: meta.scope,
      action: meta.action,
      ...(meta.targetCode?.trim() ? { targetCode: clipString(meta.targetCode, 160, { redact: false }).value } : {}),
      ...(meta.targetFingerprint?.trim()
        ? { targetFingerprint: clipString(meta.targetFingerprint, 240, { redact: false }).value }
        : {}),
      ...(meta.targetIssueId?.trim()
        ? { targetIssueId: clipString(meta.targetIssueId, 120, { redact: false }).value }
        : {}),
      ...(meta.fieldKey?.trim() ? { fieldKey: clipString(meta.fieldKey, 120, { redact: false }).value } : {}),
      ...(meta.suggestion?.trim() ? { suggestion: clipString(meta.suggestion, 1000, redactOptions).value } : {}),
    };
  }

  async function reportStrict(
    input: ReloopReportInput<TDomain, TArea, TRefKey>,
  ): Promise<{ id: string; fingerprint: string; created: boolean; reopened: boolean }> {
    if (!(RELOOP_KINDS as readonly string[]).includes(input.kind)) {
      throw new ReloopError("invalid_kind", 400);
    }
    if (input.severity !== undefined && !(RELOOP_SEVERITIES as readonly string[]).includes(input.severity)) {
      throw new ReloopError("invalid_severity", 400);
    }
    if (input.source !== undefined && !(RELOOP_SOURCES as readonly string[]).includes(input.source)) {
      throw new ReloopError("invalid_source", 400);
    }
    if (input.meta !== undefined) {
      if (
        !input.meta ||
        typeof input.meta !== "object" ||
        !(META_SCOPES as readonly string[]).includes(input.meta.scope) ||
        !(META_ACTIONS as readonly string[]).includes(input.meta.action)
      ) {
        throw new ReloopError("invalid_meta_scope_or_action", 400);
      }
    }

    const now = input.createdAt ?? new Date();
    const nowIso = now.toISOString();
    const area = (clipString(input.area || "general", 80, { redact: false }).value || "general") as TArea;
    const code = clipString(input.code || "unknown", 160, { redact: false }).value;
    const title = clipString(input.title, 160, redactOptions).value;
    if (!title) {
      throw new ReloopError("issue_title_required", 400);
    }
    const summary = clipString(input.summary || title, 1000, redactOptions).value;
    const severity = input.severity ?? "medium";
    const source: IssueSource =
      input.source ?? (input.kind === "user_feedback" ? "user" : input.kind === "meta_feedback" ? "agent" : "runtime");
    const fingerprint = clipString(
      input.fingerprint?.trim() ||
        buildDefaultFingerprint({ domain: input.domain, area, kind: input.kind, code }),
      240,
      { redact: false },
    ).value;
    const eventKey = input.eventKey?.trim() ? clipString(input.eventKey, 200, { redact: false }).value : "";
    const actor = normalizeActor(input.actor, redactOptions);
    const actorId = actor?.id ?? "";
    const refs = normalizeRecordMap(input.refs, 120, redactOptions);
    const refLabels = normalizeRecordMap(input.refLabels, 120, redactOptions);
    const cleanedMeta = sanitizeMetadata(input.metadata, limits, config.redact, redactOptions);
    const incomingRevision =
      clipString(input.appRevision ?? (await resolveCurrentRevision()) ?? "", 80, { redact: false }).value || undefined;
    const meta = normalizeMeta(input.meta);

    const sample: IssueSample = {
      at: nowIso,
      summary,
      ...(actor ? { actor } : {}),
      ...(refs ? { refs } : {}),
      ...(refLabels ? { refLabels } : {}),
      ...(incomingRevision ? { appRevision: incomingRevision } : {}),
      ...(cleanedMeta.value ? { metadata: cleanedMeta.value } : {}),
      ...(cleanedMeta.truncated ? { truncated: true } : {}),
    };

    let existing = await store.findByFingerprint(fingerprint);
    if (!existing) {
      const actorIds = actorId ? [actorId] : [];
      try {
        const created = await store.create({
          fingerprint,
          kind: input.kind,
          source,
          domain: input.domain,
          area,
          code,
          title,
          summary,
          severity,
          status: "open",
          assignee: null,
          resolutionNote: "",
          preFixRevisions: [],
          preFixCommits: [],
          resolvedAt: null,
          expiresAt: null,
          occurrenceCount: 1,
          actorIds,
          affectedActorCount: actorIds.length,
          truncatedSampleCount: cleanedMeta.truncated ? 1 : 0,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          samples: [sample],
          recentEventKeys: eventKey ? [eventKey] : [],
          triageLog: [],
          ...(meta ? { meta } : {}),
        });
        return { id: created.id, fingerprint, created: true, reopened: false };
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        existing = await store.findByFingerprint(fingerprint);
        if (!existing) throw err;
      }
    }

    if (eventKey && existing.recentEventKeys.includes(eventKey)) {
      return { id: existing.id, fingerprint, created: false, reopened: false };
    }

    const shouldAddActor =
      Boolean(actorId) &&
      !existing.actorIds.includes(actorId) &&
      existing.actorIds.length < limits.maxActors;

    let nextStatus: IssueStatus | undefined;
    let nextAssignee: IssueAssignee | null | undefined;
    let nextResolvedAt: string | null | undefined;
    let nextExpiresAt: string | null | undefined;
    let nextPreFixCommits: string[] | undefined;
    let clearResolutionFields = false;
    let reopened = false;
    let pushTriageEntry: TriageLogEntry | undefined;

    const effectiveLastSeenIso =
      new Date(existing.lastSeenAt).getTime() > now.getTime() ? existing.lastSeenAt : nowIso;

    if (existing.status === "resolved") {
      // Revision-aware auto-reopen: pre-fix stragglers do NOT reopen a resolved issue.
      const isPreFixStraggler =
        Boolean(incomingRevision) &&
        incomingRevision !== existing.resolvedRevision &&
        existing.preFixRevisions.includes(incomingRevision!);

      if (!isPreFixStraggler) {
        reopened = true;
        clearResolutionFields = true;
        nextPreFixCommits = appendPreFixCommit(existing.preFixCommits, existing.fixCommit);
        nextStatus = "open";
        nextResolvedAt = null;
        nextExpiresAt = null;
        // Keep owner intact on reopen, but clear claimedAt so it signals re-triage is needed.
        if (existing.assignee?.claimedAt) {
          const { claimedAt: _cleared, ...restAssignee } = existing.assignee;
          nextAssignee = restAssignee;
        }
        pushTriageEntry = {
          at: nowIso,
          actor: "system:reloop",
          action: "reopen",
          status: "open",
          ...(incomingRevision ? { revision: incomingRevision } : {}),
        };
      }
    } else if (existing.status === "ignored") {
      // Rolling expiration window from lastSeenAt keeps actively firing muted issues muted.
      nextExpiresAt = computeExpiresAt(
        {
          kind: existing.kind,
          status: "ignored",
          resolvedAt: existing.resolvedAt,
          lastSeenAt: effectiveLastSeenIso,
        },
        retention,
        now,
      );
    }

    await store.updateById(
      existing.id,
      {
        title,
        summary,
        lastSeenAt: effectiveLastSeenIso,
        incOccurrence: 1,
        ...(cleanedMeta.truncated ? { incTruncated: 1 } : {}),
        ...(shouldAddActor ? { addActorId: actorId } : {}),
        ...(nextStatus ? { status: nextStatus } : {}),
        ...(nextAssignee !== undefined ? { assignee: nextAssignee } : {}),
        ...(nextResolvedAt !== undefined ? { resolvedAt: nextResolvedAt } : {}),
        ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
        ...(clearResolutionFields
          ? { fixCommit: null, fixRepo: null, resolvedRevision: null, resolutionNote: "" }
          : {}),
        ...(nextPreFixCommits ? { preFixCommits: nextPreFixCommits } : {}),
        pushSample: sample,
        maxSamples: limits.maxSamples,
        ...(eventKey ? { pushEventKey: eventKey, maxEventKeys: limits.maxEventKeys } : {}),
        ...(pushTriageEntry ? { pushTriageEntry, maxTriageLog: limits.maxTriageLog } : {}),
        ...(meta ? { meta } : {}),
      },
      eventKey ? { ifEventKeyAbsent: eventKey } : undefined,
    );

    return { id: existing.id, fingerprint, created: false, reopened };
  }

  async function report(input: ReloopReportInput<TDomain, TArea, TRefKey>): Promise<void> {
    try {
      await reportStrict(input);
    } catch (error) {
      if (config.onError) {
        config.onError(error, { code: input.code, domain: input.domain, kind: input.kind });
      }
    }
  }

  async function reportMeta(
    input: ReloopMetaInput<TDomain, TArea, TRefKey>,
  ): Promise<{ id: string; fingerprint: string; created: boolean; reopened: boolean }> {
    if (
      !(META_SCOPES as readonly string[]).includes(input.scope) ||
      !(META_ACTIONS as readonly string[]).includes(input.action)
    ) {
      throw new ReloopError("invalid_meta_scope_or_action", 400);
    }
    if (input.severity !== undefined && !(RELOOP_SEVERITIES as readonly string[]).includes(input.severity)) {
      throw new ReloopError("invalid_severity", 400);
    }
    if (input.source !== undefined && !(RELOOP_SOURCES as readonly string[]).includes(input.source)) {
      throw new ReloopError("invalid_source", 400);
    }
    const scope = input.scope;
    const action = input.action;
    const fingerprint =
      input.fingerprint?.trim() ||
      buildMetaFingerprint({
        scope,
        targetCode: input.targetCode,
        action,
        fieldKey: input.fieldKey,
      });
    const domain = (input.domain ?? (scope === "sdk" ? (domainKeys.includes("platform" as TDomain) ? ("platform" as TDomain) : defaultDomain) : defaultDomain)) as TDomain;
    const area = (input.area ?? defaultMetaArea) as TArea;
    return reportStrict({
      fingerprint,
      eventKey: input.eventKey,
      kind: "meta_feedback",
      source: input.source ?? "agent",
      domain,
      area,
      code: `meta.${scope}.${action}`,
      title: input.title,
      summary: input.summary,
      severity: input.severity ?? "low",
      actor: input.actor,
      refs: input.refs,
      metadata: input.metadata,
      meta: {
        scope,
        action,
        targetCode: input.targetCode,
        targetFingerprint: input.targetFingerprint,
        targetIssueId: input.targetIssueId,
        fieldKey: input.fieldKey,
        suggestion: input.suggestion,
      },
    });
  }

  async function list(
    query?: ReloopListQuery<TDomain, TArea, TRefKey>,
  ): Promise<ReloopListPayload<TDomain, TArea, TRefKey>> {
    const pageSize = Math.max(1, Math.min(100, query?.pageSize ?? DEFAULT_PAGE_SIZE));
    const requestedPage =
      typeof query?.page === "number" && Number.isSafeInteger(query.page) && query.page > 0
        ? query.page
        : 1;
    const sinceDate =
      query?.since instanceof Date
        ? query.since
        : typeof query?.since === "string" && query.since.trim()
          ? new Date(query.since)
          : undefined;
    const validSince =
      sinceDate && !Number.isNaN(sinceDate.getTime()) ? sinceDate : undefined;

    const baseFilter = {
      ...(query?.kind ? { kind: query.kind } : {}),
      ...(query?.domain && query.domain !== "all" ? { domain: query.domain } : {}),
      ...(query?.area && query.area !== "all" ? { area: String(query.area).trim() } : {}),
      ...(query?.code?.trim() ? { code: query.code.trim() } : {}),
      ...(query?.codePrefix?.trim() ? { codePrefix: query.codePrefix.trim() } : {}),
      ...(query?.fingerprint?.trim() ? { fingerprint: query.fingerprint.trim() } : {}),
      status: query?.status ?? "unresolved",
      ...(query?.assignee?.trim() ? { assignee: query.assignee.trim() } : {}),
      ...(query?.assigneeRef?.trim() ? { assigneeRef: query.assigneeRef.trim() } : {}),
      ...(query?.assignment && query.assignment !== "all" ? { assignment: query.assignment } : {}),
      ...(query?.source ? { source: query.source } : {}),
      ...(query?.metaScope ? { metaScope: query.metaScope } : {}),
      ...(query?.revision?.trim() ? { revision: query.revision.trim() } : {}),
      ...(query?.fixRepo?.trim() ? { fixRepo: query.fixRepo.trim() } : {}),
      ...(validSince ? { since: validSince } : {}),
      ...(query?.q?.trim() ? { q: query.q.trim() } : {}),
      ...(query?.refs ? { refs: normalizeRecordMap(query.refs) } : {}),
      sort: query?.sort ?? "recent",
    };

    const [{ total }, tabCounts] = await Promise.all([
      store.query({ ...baseFilter, page: 1, pageSize: 1 }),
      store.countUnresolvedByKind(),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const { items } = await store.query({ ...baseFilter, page, pageSize });

    let unresolvedTotal = 0;
    for (const k of RELOOP_KINDS) {
      if (k !== "meta_feedback") unresolvedTotal += tabCounts[k] ?? 0;
    }

    return {
      ok: true,
      items: items.map((doc) => toPublicIssueItem(doc as IssueRecord<TDomain, TArea, TRefKey>)),
      page,
      pageSize,
      total,
      totalPages,
      tabCounts,
      unresolvedTotal,
      metaUnresolvedTotal: tabCounts.meta_feedback ?? 0,
    };
  }

  async function getById(id: string): Promise<PublicIssueItem<TDomain, TArea, TRefKey> | null> {
    const doc = await store.findById(id);
    return doc ? toPublicIssueItem(doc as IssueRecord<TDomain, TArea, TRefKey>) : null;
  }

  async function countUnresolved(): Promise<number> {
    const counts = await store.countUnresolvedByKind();
    let total = 0;
    for (const k of RELOOP_KINDS) {
      if (k !== "meta_feedback") total += counts[k] ?? 0;
    }
    return total;
  }

  async function update(
    id: string,
    patch: ReloopUpdateInput,
    ctx: ReloopUpdateContext,
  ): Promise<PublicIssueItem<TDomain, TArea, TRefKey> | null> {
    const existing = await store.findById(id);
    if (!existing) return null;

    const hasAssigneeChange = patch.assignee !== undefined;
    const hasClaim = patch.claim === true;
    const nextStatus: IssueStatus =
      patch.status ??
      ((patch.assignee || hasClaim) && existing.status === "open" ? "triaged" : existing.status);

    if (
      ctx.actorType === "agent" &&
      nextStatus === "ignored" &&
      policy.protectedKinds.includes(existing.kind)
    ) {
      throw new ReloopError(
        "protected_kind_cannot_be_ignored",
        403,
        `Kind "${existing.kind}" cannot be ignored by an agent.`,
      );
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const isClosed = nextStatus === "resolved" || nextStatus === "ignored";
    const resolvedAt = isClosed
      ? existing.status === nextStatus && existing.resolvedAt
        ? existing.resolvedAt
        : nowIso
      : null;
    const resolvedRevision =
      patch.resolvedRevision === null
        ? null
        : patch.resolvedRevision !== undefined
          ? patch.resolvedRevision.trim() || null
          : undefined;
    const fixCommit =
      patch.fixCommit === null
        ? null
        : patch.fixCommit !== undefined
          ? patch.fixCommit.trim() || null
          : undefined;
    const fixRepo =
      patch.fixRepo === null
        ? null
        : patch.fixRepo !== undefined
          ? clipString(patch.fixRepo, 120, { redact: false }).value || null
          : undefined;
    const resolutionNote =
      patch.resolutionNote !== undefined ? clipString(patch.resolutionNote, 500, redactOptions).value : undefined;

    let nextAssignee: IssueAssignee | null | undefined;
    let actionName = nextStatus === existing.status ? "note" : "status_change";

    if (patch.assignee === null) {
      nextAssignee = null;
      actionName = "unassign";
    } else if (patch.assignee && typeof patch.assignee === "object") {
      const aId = clipString(patch.assignee.id, 120).value;
      const aLabel = clipString(patch.assignee.label, 120).value || aId;
      const aRef = clipString(patch.assignee.ref ?? "", 240).value;
      if (!aId) {
        throw new ReloopError("invalid_assignee_id", 400);
      }
      const keepClaimed =
        !hasClaim && existing.assignee?.id === aId ? existing.assignee.claimedAt : undefined;
      nextAssignee = {
        id: aId,
        label: aLabel,
        ...(aRef ? { ref: aRef } : {}),
        assignedAt: nowIso,
        assignedBy: clipString(ctx.actor, 120).value || ctx.actorType,
        ...(hasClaim ? { claimedAt: nowIso } : keepClaimed ? { claimedAt: keepClaimed } : {}),
      };
      actionName = hasClaim ? "claim" : "assign";
    } else if (hasClaim) {
      if (existing.assignee) {
        nextAssignee = { ...existing.assignee, claimedAt: nowIso };
      } else {
        const actorId = clipString(ctx.actor, 120).value || ctx.actorType;
        nextAssignee = {
          id: actorId,
          label: actorId,
          assignedAt: nowIso,
          assignedBy: actorId,
          claimedAt: nowIso,
        };
      }
      actionName = "claim";
    }

    let preFixRevisions: string[] | undefined;
    if (nextStatus === "resolved" && resolvedRevision) {
      // Only suppress pre-fix stragglers when a concrete resolvedRevision is declared;
      // resolving from the UI without a target revision must still reopen on recurrence.
      const seen = new Set<string>(existing.preFixRevisions);
      for (const s of existing.samples) {
        if (s.appRevision) seen.add(s.appRevision);
      }
      seen.delete(resolvedRevision);
      preFixRevisions = [...seen].slice(-20);
    } else if (nextStatus === "resolved") {
      preFixRevisions = [];
    }
    const nextPreFixCommits =
      existing.status === "resolved" && nextStatus !== "resolved"
        ? appendPreFixCommit(existing.preFixCommits, existing.fixCommit)
        : undefined;

    const expiresAt = computeExpiresAt(
      {
        kind: existing.kind,
        status: nextStatus,
        resolvedAt,
        lastSeenAt: existing.lastSeenAt,
      },
      retention,
      now,
    );

    const logNote =
      resolutionNote ||
      (actionName === "assign" && nextAssignee
        ? `Assigned to ${nextAssignee.label}`
        : actionName === "claim" && nextAssignee
          ? `Claimed by ${nextAssignee.label}`
          : actionName === "unassign"
            ? "Unassigned"
            : nextStatus === "resolved" && resolvedRevision
              ? `Deployed in ${resolvedRevision.slice(0, 7)}`
              : undefined);

    const logEntry: TriageLogEntry = {
      at: nowIso,
      actor: clipString(ctx.actor, 120).value || ctx.actorType,
      action: actionName,
      status: nextStatus,
      ...(logNote ? { note: logNote } : {}),
      ...(fixCommit ? { commit: fixCommit } : {}),
      ...(fixRepo ? { repo: fixRepo } : {}),
      ...(resolvedRevision ? { revision: resolvedRevision } : {}),
    };

    const res = await store.updateById(id, {
      status: nextStatus,
      ...(hasAssigneeChange || hasClaim ? { assignee: nextAssignee ?? null } : {}),
      resolvedAt,
      expiresAt,
      ...(resolutionNote !== undefined ? { resolutionNote } : {}),
      ...(fixCommit !== undefined ? { fixCommit } : {}),
      ...(fixRepo !== undefined ? { fixRepo } : {}),
      ...(resolvedRevision !== undefined ? { resolvedRevision } : {}),
      ...(preFixRevisions ? { preFixRevisions } : {}),
      ...(nextPreFixCommits ? { preFixCommits: nextPreFixCommits } : {}),
      pushTriageEntry: logEntry,
      maxTriageLog: limits.maxTriageLog,
    });
    return res.record ? toPublicIssueItem(res.record as IssueRecord<TDomain, TArea, TRefKey>) : null;
  }

  async function summary(): Promise<ReloopSummaryPayload> {
    const [currentRevision, byKind, metaUnresolved, byDomain, unresolvedDocs, recentDocs] = await Promise.all([
      resolveCurrentRevision(),
      store.countUnresolvedByKind(),
      store.countUnresolvedMetaByScope(),
      store.countUnresolvedByDomain(),
      store.listAll(0, { statuses: ["open", "triaged"] }),
      store.listAll(0),
    ]);

    let unresolvedTotal = 0;
    for (const k of RELOOP_KINDS) {
      if (k !== "meta_feedback") unresolvedTotal += byKind[k] ?? 0;
    }

    const businessUnresolved = unresolvedDocs.filter((d) => d.kind !== "meta_feedback");
    const assignmentCounts = {
      unassignedOpen: 0,
      unassignedTriaged: 0,
      assignedPending: 0,
      claimedInProgress: 0,
      fixedPendingDeploy: 0,
    };
    for (const d of businessUnresolved) {
      if (d.fixCommit && !d.resolvedRevision) assignmentCounts.fixedPendingDeploy += 1;
      if (d.assignee?.claimedAt) assignmentCounts.claimedInProgress += 1;
      else if (d.assignee) assignmentCounts.assignedPending += 1;
      else if (d.status === "triaged") assignmentCounts.unassignedTriaged += 1;
      else assignmentCounts.unassignedOpen += 1;
    }

    const topRecent = businessUnresolved
      .slice()
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, 5)
      .map(toSummaryEntry);

    const topFrequent = businessUnresolved
      .slice()
      .sort((a, b) => b.occurrenceCount - a.occurrenceCount || b.lastSeenAt.localeCompare(a.lastSeenAt))
      .slice(0, 5)
      .map(toSummaryEntry);

    const nowMs = Date.now();
    const staleCutoffMs = nowMs - retention.staleOpenDays * MS_PER_DAY;
    const recentNoiseCutoffMs = nowMs - 7 * MS_PER_DAY;

    const noisyIgnored = recentDocs
      .filter(
        (d) =>
          d.kind !== "meta_feedback" &&
          d.status === "ignored" &&
          new Date(d.lastSeenAt).getTime() >= recentNoiseCutoffMs &&
          d.occurrenceCount >= 2,
      )
      .sort((a, b) => b.occurrenceCount - a.occurrenceCount)
      .slice(0, 5)
      .map(toSummaryEntry);

    const frequentlyTruncated = unresolvedDocs
      .filter((d) => d.truncatedSampleCount >= 2)
      .sort((a, b) => b.truncatedSampleCount - a.truncatedSampleCount)
      .slice(0, 5)
      .map(toSummaryEntry);

    const staleOpen = businessUnresolved
      .filter((d) => new Date(d.lastSeenAt).getTime() <= staleCutoffMs)
      .sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt))
      .slice(0, 5)
      .map(toSummaryEntry);

    const seenDomains = new Set<string>();
    const seenAreas = new Set<string>();
    for (const d of unresolvedDocs) {
      seenDomains.add(d.domain);
      seenAreas.add(d.area);
    }
    for (const d of recentDocs) {
      seenDomains.add(d.domain);
      seenAreas.add(d.area);
    }
    const unusedDomains = domainKeys.filter((d) => !seenDomains.has(d));
    const unusedAreas = areaKeys.filter((a) => !seenAreas.has(a));

    return {
      ok: true,
      currentRevision,
      unresolvedTotal,
      metaUnresolved,
      byKind,
      byDomain,
      assignmentCounts,
      topRecent,
      topFrequent,
      subtractionSignals: {
        noisyIgnored,
        frequentlyTruncated,
        staleOpen,
        unusedDomains,
        unusedAreas,
      },
    };
  }

  async function getSchema(): Promise<ReloopSchemaPayload<TDomain, TArea, TRefKey>> {
    return {
      ok: true,
      sdkVersion: RELOOP_SDK_VERSION,
      currentRevision: await resolveCurrentRevision(),
      kinds: RELOOP_KINDS,
      statuses: RELOOP_STATUSES,
      metaScopes: META_SCOPES,
      metaActions: META_ACTIONS,
      taxonomy: config.taxonomy,
      refs: refsSchema,
      policy,
      retention,
      drilldownHints,
    };
  }

  async function markDeployed(
    input: ReloopMarkDeployedInput,
    ctx: ReloopUpdateContext,
  ): Promise<ReloopMarkDeployedResult> {
    const revision = clipString(input.revision, 80, { redact: false }).value;
    if (!revision) {
      throw new ReloopError("invalid_revision", 400);
    }
    const repo = clipString(input.repo, 120, { redact: false }).value || undefined;
    const commits = Array.isArray(input.commits)
      ? input.commits
          .map((c) => (typeof c === "string" ? c.trim().toLowerCase() : ""))
          .filter((c) => /^[0-9a-f]{7,64}$/.test(c))
      : [];
    const fixes = new Map<string, string>();
    if (input.fixes && typeof input.fixes === "object") {
      for (const [id, sha] of Object.entries(input.fixes)) {
        const cleanId = id.trim();
        const cleanSha = typeof sha === "string" ? sha.trim().toLowerCase() : "";
        if (
          cleanId &&
          /^[0-9a-f]{7,64}$/.test(cleanSha) &&
          commits.some((c) => isSameCommitSha(c, cleanSha))
        ) {
          fixes.set(cleanId, cleanSha);
        }
      }
    }

    const unresolved = await store.listAll(0, { statuses: ["open", "triaged"] });
    const resolved: Array<{ id: string; fixCommit?: string }> = [];
    let skipped = 0;

    for (const doc of unresolved) {
      const isPreFixCommit = (sha: string) =>
        (doc.preFixCommits ?? []).some((prev) => isSameCommitSha(prev, sha));
      let matchedCommit: string | undefined;
      const explicitFix = fixes.get(doc.id);
      if (explicitFix && !isPreFixCommit(explicitFix)) {
        matchedCommit = explicitFix;
      } else if (doc.fixCommit && (!repo || !doc.fixRepo || doc.fixRepo === repo)) {
        const fc = doc.fixCommit.trim().toLowerCase();
        if (fc.length >= 7 && !isPreFixCommit(fc) && commits.some((c) => isSameCommitSha(c, fc))) {
          matchedCommit = doc.fixCommit.trim();
        }
      }
      if (!matchedCommit) {
        skipped += 1;
        continue;
      }
      const updated = await update(
        doc.id,
        {
          status: "resolved",
          fixCommit: matchedCommit,
          ...(repo ? { fixRepo: repo } : {}),
          resolvedRevision: revision,
        },
        ctx,
      );
      if (updated) {
        resolved.push({ id: updated.id, fixCommit: updated.fixCommit ?? matchedCommit });
      }
    }

    return { ok: true, revision, ...(repo ? { repo } : {}), resolved, skipped };
  }

  async function prune(now?: Date): Promise<number> {
    return store.pruneExpired(now ?? new Date());
  }

  return {
    report,
    reportStrict,
    reportMeta,
    list,
    getById,
    countUnresolved,
    update,
    markDeployed,
    summary,
    getSchema,
    prune,
  };
}

export type ReloopInstance<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = ReturnType<typeof createReloop<TDomain, TArea, TRefKey>>;
