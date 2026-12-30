export const RELOOP_KINDS = [
  "capability_gap",
  "agent_quality",
  "runtime_bug",
  "user_feedback",
  "meta_feedback",
] as const;
export type IssueKind = (typeof RELOOP_KINDS)[number];

export const RELOOP_STATUSES = [
  "open",
  "triaged",
  "resolved",
  "ignored",
] as const;
export type IssueStatus = (typeof RELOOP_STATUSES)[number];

export const RELOOP_STATUS_FILTERS = [
  "unresolved",
  "all",
  ...RELOOP_STATUSES,
] as const;
export type IssueStatusFilter = (typeof RELOOP_STATUS_FILTERS)[number];

export const RELOOP_ASSIGNMENT_FILTERS = [
  "all",
  "unassigned",
  "assigned",
  "claimed",
] as const;
export type IssueAssignmentFilter = (typeof RELOOP_ASSIGNMENT_FILTERS)[number];

export type IssueAssignee = {
  id: string;
  label: string;
  ref?: string;
  assignedAt: string;
  assignedBy?: string;
  claimedAt?: string;
};

export const RELOOP_SEVERITIES = ["low", "medium", "high"] as const;
export type IssueSeverity = (typeof RELOOP_SEVERITIES)[number];

export const RELOOP_SOURCES = ["runtime", "user", "agent"] as const;
export type IssueSource = (typeof RELOOP_SOURCES)[number];

export const RELOOP_SORTS = ["recent", "count"] as const;
export type IssueSort = (typeof RELOOP_SORTS)[number];

export const META_SCOPES = ["host", "sdk"] as const;
export type MetaScope = (typeof META_SCOPES)[number];

export const META_ACTIONS = [
  "add_fields",
  "drop_fields",
  "tune_threshold",
  "adjust_taxonomy",
  "split_fingerprint",
  "merge_fingerprint",
  "mute_noise",
  "sdk_feature",
  "sdk_simplify",
] as const;
export type MetaAction = (typeof META_ACTIONS)[number];

export type IssueActor = {
  id?: string;
  label?: string;
};

export type IssueSample<TRefKey extends string = string> = {
  at: string;
  summary: string;
  actor?: IssueActor;
  refs?: Partial<Record<TRefKey, string>>;
  refLabels?: Partial<Record<TRefKey, string>>;
  appRevision?: string;
  metadata?: Record<string, unknown>;
  truncated?: boolean;
};

export type TriageLogEntry = {
  at: string;
  actor: string;
  action: string;
  status?: IssueStatus;
  note?: string;
  commit?: string;
  revision?: string;
  repo?: string;
};

export type MetaFeedbackDetails = {
  scope: MetaScope;
  action: MetaAction;
  targetCode?: string;
  targetFingerprint?: string;
  targetIssueId?: string;
  fieldKey?: string;
  suggestion?: string;
};

export type IssueRecord<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  id: string;
  fingerprint: string;
  kind: IssueKind;
  source: IssueSource;
  domain: TDomain;
  area: TArea;
  code: string;
  title: string;
  summary: string;
  severity: IssueSeverity;
  status: IssueStatus;
  assignee: IssueAssignee | null;
  resolutionNote: string;
  fixCommit?: string | null;
  fixRepo?: string | null;
  resolvedRevision?: string | null;
  preFixRevisions: string[];
  resolvedAt: string | null;
  expiresAt: string | null;
  occurrenceCount: number;
  actorIds: string[];
  affectedActorCount: number;
  truncatedSampleCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  samples: IssueSample<TRefKey>[];
  recentEventKeys: string[];
  triageLog: TriageLogEntry[];
  meta?: MetaFeedbackDetails;
};

/** Stored view returned to callers (omits internal dedup arrays). */
export type PublicIssueItem<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = Omit<IssueRecord<TDomain, TArea, TRefKey>, "actorIds" | "recentEventKeys" | "preFixRevisions">;

export type ReloopTaxonomy<
  TDomain extends string = string,
  TArea extends string = string,
> = {
  domains: Record<TDomain, string>;
  areas: Record<TArea, string>;
};

export type ReloopRefSchema<TRefKey extends string = string> = Record<
  TRefKey,
  { label: string }
>;

export type ReloopRetentionPolicy = {
  resolvedDays: number;
  metaClosedDays: number;
  ignoredIdleDays: number;
  staleOpenDays: number;
};

export type ReloopLimits = {
  maxSamples: number;
  maxActors: number;
  maxEventKeys: number;
  maxTriageLog: number;
  maxMetadataDepth: number;
  maxMetadataKeys: number;
  maxArrayItems: number;
  maxStringLength: number;
};

export type ReloopPolicy = {
  protectedKinds: IssueKind[];
};

export type ReloopReportInput<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  fingerprint?: string;
  eventKey?: string;
  kind: IssueKind;
  source?: IssueSource;
  domain: TDomain;
  area: TArea;
  code: string;
  title: string;
  summary?: string;
  severity?: IssueSeverity;
  actor?: IssueActor;
  refs?: Partial<Record<TRefKey, string>>;
  refLabels?: Partial<Record<TRefKey, string>>;
  appRevision?: string;
  metadata?: Record<string, unknown>;
  meta?: MetaFeedbackDetails;
  createdAt?: Date;
};

export type ReloopMetaInput<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  scope: MetaScope;
  action: MetaAction;
  title: string;
  summary: string;
  domain?: TDomain;
  area?: TArea;
  severity?: IssueSeverity;
  source?: IssueSource;
  targetCode?: string;
  targetFingerprint?: string;
  targetIssueId?: string;
  fieldKey?: string;
  suggestion?: string;
  fingerprint?: string;
  eventKey?: string;
  actor?: IssueActor;
  refs?: Partial<Record<TRefKey, string>>;
  metadata?: Record<string, unknown>;
};

export type ReloopUpdateInput = {
  status?: IssueStatus;
  assignee?: { id: string; label: string; ref?: string } | null;
  claim?: boolean;
  resolutionNote?: string;
  fixCommit?: string | null;
  fixRepo?: string | null;
  resolvedRevision?: string | null;
};

export type ReloopUpdateContext = {
  actor: string;
  actorType: "human" | "admin" | "agent" | "system";
};

export type ReloopMarkDeployedInput = {
  revision: string;
  repo?: string;
  commits?: string[];
  fixes?: Record<string, string>;
};

export type ReloopMarkDeployedResult = {
  ok: true;
  revision: string;
  repo?: string;
  resolved: Array<{ id: string; fixCommit?: string }>;
  skipped: number;
};

export type ReloopListQuery<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  kind?: IssueKind;
  domain?: TDomain | "all";
  area?: TArea | string;
  code?: string;
  codePrefix?: string;
  fingerprint?: string;
  status?: IssueStatusFilter;
  assignee?: string;
  assigneeRef?: string;
  assignment?: IssueAssignmentFilter;
  source?: IssueSource;
  metaScope?: MetaScope;
  revision?: string;
  fixRepo?: string;
  since?: Date | string;
  q?: string;
  refs?: Partial<Record<TRefKey, string>>;
  sort?: IssueSort;
  page?: number;
  pageSize?: number;
};

export type ReloopListPayload<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  ok: true;
  items: PublicIssueItem<TDomain, TArea, TRefKey>[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  tabCounts: Record<IssueKind, number>;
  /** Unresolved count for business kinds (excludes meta_feedback). */
  unresolvedTotal: number;
  metaUnresolvedTotal: number;
};

export type ReloopSummaryEntry = {
  id: string;
  kind: IssueKind;
  domain: string;
  area: string;
  code: string;
  title: string;
  status: IssueStatus;
  severity: IssueSeverity;
  occurrenceCount: number;
  affectedActorCount: number;
  lastSeenAt: string;
  truncatedSampleCount?: number;
};

export type ReloopSummaryPayload = {
  ok: true;
  currentRevision: string | null;
  unresolvedTotal: number;
  metaUnresolved: Record<MetaScope, number>;
  byKind: Record<IssueKind, number>;
  byDomain: Record<string, number>;
  assignmentCounts: {
    unassignedOpen: number;
    unassignedTriaged: number;
    assignedPending: number;
    claimedInProgress: number;
    fixedPendingDeploy: number;
  };
  topRecent: ReloopSummaryEntry[];
  topFrequent: ReloopSummaryEntry[];
  subtractionSignals: {
    noisyIgnored: ReloopSummaryEntry[];
    frequentlyTruncated: ReloopSummaryEntry[];
    staleOpen: ReloopSummaryEntry[];
    unusedDomains: string[];
    unusedAreas: string[];
  };
};

export type ReloopSchemaPayload<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  ok: true;
  sdkVersion: string;
  currentRevision: string | null;
  kinds: readonly IssueKind[];
  statuses: readonly IssueStatus[];
  metaScopes: readonly MetaScope[];
  metaActions: readonly MetaAction[];
  taxonomy: ReloopTaxonomy<TDomain, TArea>;
  refs: ReloopRefSchema<TRefKey>;
  policy: ReloopPolicy;
  retention: ReloopRetentionPolicy;
  drilldownHints: Record<string, string>;
};

export type StoreQueryFilter = {
  kind?: IssueKind;
  domain?: string;
  area?: string;
  code?: string;
  codePrefix?: string;
  fingerprint?: string;
  status?: IssueStatusFilter;
  assignee?: string;
  assigneeRef?: string;
  assignment?: IssueAssignmentFilter;
  source?: IssueSource;
  metaScope?: MetaScope;
  revision?: string;
  fixRepo?: string;
  since?: Date;
  q?: string;
  refs?: Record<string, string>;
  sort?: IssueSort;
  page: number;
  pageSize: number;
};

export type StoreCreateInput = Omit<IssueRecord, "id">;

export type StorePatchInput = {
  status?: IssueStatus;
  assignee?: IssueAssignee | null;
  resolutionNote?: string;
  fixCommit?: string | null;
  fixRepo?: string | null;
  resolvedRevision?: string | null;
  preFixRevisions?: string[];
  resolvedAt?: string | null;
  expiresAt?: string | null;
  title?: string;
  summary?: string;
  lastSeenAt?: string;
  incOccurrence?: number;
  incTruncated?: number;
  addActorId?: string;
  pushSample?: IssueSample;
  maxSamples?: number;
  pushEventKey?: string;
  maxEventKeys?: number;
  pushTriageEntry?: TriageLogEntry;
  maxTriageLog?: number;
  meta?: MetaFeedbackDetails;
};

export interface IssueStore {
  findById(id: string): Promise<IssueRecord | null>;
  findByFingerprint(fingerprint: string): Promise<IssueRecord | null>;
  create(input: StoreCreateInput): Promise<IssueRecord>;
  updateById(
    id: string,
    patch: StorePatchInput,
    options?: { ifEventKeyAbsent?: string },
  ): Promise<{ matched: boolean; record: IssueRecord | null }>;
  query(filter: StoreQueryFilter): Promise<{ items: IssueRecord[]; total: number }>;
  countUnresolvedByKind(): Promise<Record<IssueKind, number>>;
  countUnresolvedMetaByScope(): Promise<Record<MetaScope, number>>;
  countUnresolvedByDomain(): Promise<Record<string, number>>;
  listAll(limit?: number, options?: { statuses?: IssueStatus[] }): Promise<IssueRecord[]>;
  pruneExpired(now: Date): Promise<number>;
}

export class ReloopError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 400, message?: string) {
    super(message ?? code);
    this.name = "ReloopError";
    this.code = code;
    this.status = status;
  }
}

export type ReloopConfig<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  store: IssueStore;
  taxonomy: ReloopTaxonomy<TDomain, TArea>;
  refs?: ReloopRefSchema<TRefKey>;
  defaultDomain?: TDomain;
  defaultMetaArea?: TArea;
  getRevision?: () => string | undefined | null | Promise<string | undefined | null>;
  retention?: Partial<ReloopRetentionPolicy>;
  policy?: Partial<ReloopPolicy>;
  limits?: Partial<ReloopLimits>;
  extraSecretParams?: readonly string[];
  redact?: (metadata: Record<string, unknown>) => Record<string, unknown>;
  drilldownHints?: Record<string, string>;
  onError?: (error: unknown, context: { code: string; domain: string; kind: IssueKind }) => void;
};
