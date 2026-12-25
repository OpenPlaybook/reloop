import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMemoryStore } from "./adapters/memory.js";
import { createSqliteStore } from "./adapters/sqlite.js";
import {
  RELOOP_ACTOR_HEADER,
  RELOOP_SIG_HEADER,
  RELOOP_TS_HEADER,
  createReloopHttpHandler,
  signReloopRequest,
} from "./http/index.js";
import { createReloop } from "./index.js";

function makeReloop(store: ReturnType<typeof createMemoryStore>, getRevision = () => "rev-1") {
  return createReloop({
    store,
    taxonomy: {
      domains: { billing: "Billing", platform: "Platform" },
      areas: { api: "API", telemetry: "Telemetry", unused: "Unused" },
    },
    refs: {
      tenantId: { label: "Tenant" },
      jobId: { label: "Job" },
    },
    getRevision,
    policy: { protectedKinds: ["user_feedback"] },
    limits: { maxSamples: 3, maxStringLength: 40 },
    retention: { resolvedDays: 30, metaClosedDays: 14, ignoredIdleDays: 30, staleOpenDays: 60 },
  });
}

test("reloop engine: dedup, truncation tracking, revision-aware reopen, rolling ignored TTL, meta feedback & summary", async () => {
  let rev = "rev-old";
  const reloop = makeReloop(createMemoryStore(), () => rev);

  // Report 4 occurrences (maxSamples = 3) with long string (truncation) & secret key
  for (let i = 1; i <= 4; i += 1) {
    await reloop.reportStrict({
      kind: "runtime_bug",
      domain: "billing",
      area: "api",
      code: "billing.api.timeout",
      title: "Billing timeout",
      summary: `hit_${i}`,
      actor: { id: i <= 2 ? `u${i}` : "u1" },
      refs: { tenantId: "t1", jobId: `j${i}` },
      metadata: {
        apiKey: "must-strip",
        longNote: "x".repeat(80),
      },
    });
  }

  const list1 = await reloop.list({ kind: "runtime_bug", refs: { tenantId: "t1" } });
  assert.equal(list1.total, 1);
  const issue = list1.items[0]!;
  assert.equal(issue.occurrenceCount, 4);
  assert.equal(issue.affectedActorCount, 2);
  assert.equal(issue.truncatedSampleCount, 4);
  assert.equal(issue.samples.length, 3);
  assert.equal(issue.samples[0]!.summary, "hit_4");
  assert.equal(issue.samples[0]!.appRevision, "rev-old");
  assert.equal("apiKey" in (issue.samples[0]!.metadata ?? {}), false);
  assert.equal(issue.samples[0]!.truncated, true);

  // Resolve on rev-new (rev-old becomes preFixRevisions)
  rev = "rev-new";
  const resolved = await reloop.update(
    issue.id,
    { status: "resolved", fixCommit: "abc1234", resolvedRevision: "rev-new", resolutionNote: "Fixed timeout" },
    { actor: "agent:test", actorType: "agent" },
  );
  assert.equal(resolved?.status, "resolved");
  assert.ok(resolved?.expiresAt);
  assert.equal(resolved?.triageLog.length, 1);

  // Pre-fix straggler on rev-old must NOT reopen
  const straggler = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.timeout",
    title: "Billing timeout",
    summary: "straggler",
    appRevision: "rev-old",
  });
  assert.equal(straggler.reopened, false);
  assert.equal((await reloop.getById(issue.id))?.status, "resolved");

  // True regression on rev-new MUST reopen and clear expiresAt
  const regression = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.timeout",
    title: "Billing timeout",
    summary: "regression",
    appRevision: "rev-new",
  });
  assert.equal(regression.reopened, true);
  const afterReopen = await reloop.getById(issue.id);
  assert.equal(afterReopen?.status, "open");
  assert.equal(afterReopen?.expiresAt, null);

  // Resolving without resolvedRevision must still reopen on recurrence on current revision
  const uiResolved = await reloop.update(issue.id, { status: "resolved" }, { actor: "admin", actorType: "admin" });
  assert.equal(uiResolved?.status, "resolved");
  const reopenNoRev = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.timeout",
    title: "Billing timeout",
    summary: "reoccur_without_rev",
    appRevision: "rev-new",
  });
  assert.equal(reopenNoRev.reopened, true);
  assert.equal((await reloop.getById(issue.id))?.resolvedRevision, undefined);

  // Ignored business issue keeps rolling expiresAt from lastSeenAt
  const ignored = await reloop.update(issue.id, { status: "ignored" }, { actor: "human", actorType: "human" });
  const firstExpiry = new Date(ignored!.expiresAt!).getTime();
  await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.timeout",
    title: "Billing timeout",
    summary: "still noisy",
    createdAt: new Date(Date.now() + 5_000),
  });
  const afterNoise = await reloop.getById(issue.id);
  assert.equal(afterNoise?.status, "ignored");
  assert.ok(new Date(afterNoise!.expiresAt!).getTime() > firstExpiry);

  // Assignment lifecycle: assign promotes open -> triaged, claim sets claimedAt, reopen clears claimedAt, unassign clears owner
  const assignIssue = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.assign_test",
    title: "Assign test",
  });
  const assigned = await reloop.update(
    assignIssue.id,
    { assignee: { id: "agent:billing", label: "Billing Agent", ref: "conversation://conv-1" } },
    { actor: "agent:triage", actorType: "agent" },
  );
  assert.equal(assigned?.status, "triaged");
  assert.equal(assigned?.assignee?.label, "Billing Agent");
  assert.equal(assigned?.assignee?.claimedAt, undefined);
  assert.equal((await reloop.list({ assignment: "assigned", assigneeRef: "conversation://conv-1" })).total, 1);
  assert.equal((await reloop.summary()).assignmentCounts.assignedPending, 1);

  const claimed = await reloop.update(assignIssue.id, { claim: true }, { actor: "agent:billing", actorType: "agent" });
  assert.ok(claimed?.assignee?.claimedAt);
  assert.equal((await reloop.list({ assignment: "claimed" })).total, 1);
  assert.equal((await reloop.summary()).assignmentCounts.claimedInProgress, 1);

  const unassigned = await reloop.update(assignIssue.id, { assignee: null }, { actor: "admin", actorType: "admin" });
  assert.equal(unassigned?.assignee, null);
  assert.equal((await reloop.list({ assignment: "unassigned", kind: "runtime_bug" })).total, 1);
  await reloop.update(assignIssue.id, { status: "resolved" }, { actor: "admin", actorType: "admin" });

  // Meta feedback (host & sdk) excluded from business unresolvedTotal
  await reloop.reportMeta({
    scope: "host",
    action: "add_fields",
    targetCode: "billing.api.timeout",
    fieldKey: "upstream",
    title: "Capture upstream",
    summary: "Needed for root cause",
  });
  await reloop.reportMeta({
    scope: "sdk",
    action: "sdk_simplify",
    title: "Trim redundant field",
    summary: "Observed during triage",
  });
  const sum = await reloop.summary();
  assert.equal(sum.unresolvedTotal, 0);
  assert.equal(sum.metaUnresolved.host, 1);
  assert.equal(sum.metaUnresolved.sdk, 1);
  assert.ok(sum.subtractionSignals.unusedAreas.includes("unused"));
});

test("reloop http handler: HMAC fail-closed, 503 when unconfigured, protectedKinds 403", async () => {
  const reloop = makeReloop(createMemoryStore());
  let secret = "";
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });

  // Unconfigured -> 503
  const r503 = await handler(new Request("https://example.com/api/internal/reloop/summary"), "/summary");
  assert.equal(r503.status, 503);

  secret = "top-secret-test-key";
  // Unsigned -> 401
  const r401 = await handler(new Request("https://example.com/api/internal/reloop/summary"), "/summary");
  assert.equal(r401.status, 401);

  // Signed GET /schema -> 200 (with signed actor header)
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signReloopRequest({ secret, ts, method: "GET", pathAndQuery: "/schema", actor: "agent:ci", body: "" });
  const rSchema = await handler(
    new Request("https://example.com/api/internal/reloop/schema", {
      headers: { [RELOOP_TS_HEADER]: ts, [RELOOP_SIG_HEADER]: sig, [RELOOP_ACTOR_HEADER]: "agent:ci" },
    }),
    "/schema",
  );
  assert.equal(rSchema.status, 200);
  // Tampering with x-reloop-actor invalidates HMAC -> 401
  const rSpoof = await handler(
    new Request("https://example.com/api/internal/reloop/schema", {
      headers: { [RELOOP_TS_HEADER]: ts, [RELOOP_SIG_HEADER]: sig, [RELOOP_ACTOR_HEADER]: "agent:spoofed" },
    }),
    "/schema",
  );
  assert.equal(rSpoof.status, 401);
  // Non-canonical trailing garbage on hex signature must fail -> 401
  const rGarbageSig = await handler(
    new Request("https://example.com/api/internal/reloop/schema", {
      headers: { [RELOOP_TS_HEADER]: ts, [RELOOP_SIG_HEADER]: `${sig}!xyz`, [RELOOP_ACTOR_HEADER]: "agent:ci" },
    }),
    "/schema",
  );
  assert.equal(rGarbageSig.status, 401);
  const schemaJson = (await rSchema.json()) as { policy: { protectedKinds: string[] }; currentRevision: string };
  assert.deepEqual(schemaJson.policy.protectedKinds, ["user_feedback"]);
  assert.equal(schemaJson.currentRevision, "rev-1");

  // Agent cannot ignore protected user_feedback -> 403
  const fb = await reloop.reportStrict({
    kind: "user_feedback",
    domain: "billing",
    area: "api",
    code: "user.fb",
    title: "Need CSV export",
  });
  const patchBody = JSON.stringify({ status: "ignored" });
  const patchPath = `/issues/${fb.id}`;
  const patchSig = signReloopRequest({ secret, ts, method: "PATCH", pathAndQuery: patchPath, body: patchBody });
  const r403 = await handler(
    new Request(`https://example.com/api/internal/reloop${patchPath}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        [RELOOP_TS_HEADER]: ts,
        [RELOOP_SIG_HEADER]: patchSig,
      },
      body: patchBody,
    }),
    patchPath,
  );
  assert.equal(r403.status, 403);
});

test("reloop sqlite store persists & prunes expired records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reloop-sqlite-"));
  const store = createSqliteStore({ filename: join(dir, "issues.db"), pruneIntervalMs: 0 });
  try {
    const reloop = makeReloop(store);
    const created = await reloop.reportMeta({
      scope: "sdk",
      action: "sdk_feature",
      title: "Add export command",
      summary: "Useful for reports",
    });
    const resolved = await reloop.update(created.id, { status: "resolved" }, { actor: "human", actorType: "human" });
    assert.ok(resolved?.expiresAt);
    assert.equal(await reloop.prune(new Date(Date.now() + 30 * 86_400_000)), 1);
    assert.equal(await reloop.getById(created.id), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
