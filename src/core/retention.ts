import type { IssueKind, IssueStatus, ReloopRetentionPolicy } from "./types.js";

export const DEFAULT_RETENTION_POLICY: ReloopRetentionPolicy = {
  resolvedDays: 30,
  metaClosedDays: 14,
  ignoredIdleDays: 30,
  staleOpenDays: 60,
};

const MS_PER_DAY = 86_400_000;

export function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + Math.max(0, days) * MS_PER_DAY);
}

export function resolveRetentionPolicy(
  partial?: Partial<ReloopRetentionPolicy>,
): ReloopRetentionPolicy {
  return {
    resolvedDays: partial?.resolvedDays ?? DEFAULT_RETENTION_POLICY.resolvedDays,
    metaClosedDays: partial?.metaClosedDays ?? DEFAULT_RETENTION_POLICY.metaClosedDays,
    ignoredIdleDays: partial?.ignoredIdleDays ?? DEFAULT_RETENTION_POLICY.ignoredIdleDays,
    staleOpenDays: partial?.staleOpenDays ?? DEFAULT_RETENTION_POLICY.staleOpenDays,
  };
}

/**
 * Single expiration contract:
 * - open / triaged: never expire (null)
 * - resolved: expire `resolvedDays` after resolvedAt (or `metaClosedDays` for meta_feedback)
 * - ignored:
 *   - meta_feedback: expire `metaClosedDays` after resolvedAt
 *   - business issues: expire `ignoredIdleDays` after `lastSeenAt` so actively firing muted issues
 *     never vanish and rebirth as `open`.
 */
export function computeExpiresAt(
  input: {
    kind: IssueKind;
    status: IssueStatus;
    resolvedAt: string | Date | null;
    lastSeenAt: string | Date;
  },
  policy: ReloopRetentionPolicy,
  now: Date = new Date(),
): string | null {
  if (input.status === "open" || input.status === "triaged") {
    return null;
  }
  if (input.status === "resolved") {
    const base = input.resolvedAt ? new Date(input.resolvedAt) : now;
    const days = input.kind === "meta_feedback" ? policy.metaClosedDays : policy.resolvedDays;
    return addDays(base, days).toISOString();
  }
  // status === "ignored"
  if (input.kind === "meta_feedback") {
    const base = input.resolvedAt ? new Date(input.resolvedAt) : now;
    return addDays(base, policy.metaClosedDays).toISOString();
  }
  return addDays(new Date(input.lastSeenAt), policy.ignoredIdleDays).toISOString();
}
