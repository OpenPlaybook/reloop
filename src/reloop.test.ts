import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createMemoryStore } from "./adapters/memory.js";
import { createMongoStore, type MongoCollectionLike } from "./adapters/mongo.js";
import { createSqliteStore } from "./adapters/sqlite.js";
import { loadGlobalProjects, resolveRepoName, resolveTargetProjects } from "./cli/config.js";
import {
  RELOOP_ACTOR_HEADER,
  RELOOP_SIG_HEADER,
  RELOOP_TS_HEADER,
  createReloopHttpHandler,
  signReloopRequest,
} from "./http/index.js";
import {
  ReloopError,
  computeExpiresAt,
  createReloop,
  extractFixTrailersFromLog,
  resolveRetentionPolicy,
} from "./index.js";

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
  const firstResolvedAt = uiResolved!.resolvedAt;
  const firstResolvedExpiry = uiResolved!.expiresAt;
  await new Promise((resolve) => setTimeout(resolve, 10));
  const noteOnlyResolved = await reloop.update(issue.id, { resolutionNote: "Post-deploy verification note" }, { actor: "agent:test", actorType: "agent" });
  assert.equal(noteOnlyResolved?.status, "resolved");
  assert.equal(noteOnlyResolved?.resolvedAt, firstResolvedAt);
  assert.equal(noteOnlyResolved?.expiresAt, firstResolvedExpiry);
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

test("reloop deploy sync, commit-only PATCH, trailer parser & CLI sync e2e", async (t) => {
  // 1. Trailer parser (newest-first, multi-ID, multi-line, mixed case)
  const sampleLog = [
    "aaaa1111bbbb2222cccc3333dddd4444eeee5555\x1ffix: second\n\nreloop-fixes: 6b2e2178f0c10eb0cba56be1, 6b2e2178f0c10eb0cba56be2\x1e",
    "1111222233334444555566667777888899990000\x1ffix: first\n\nReloop-Fixes: 6B2E2178F0C10EB0CBA56BE1\nReloop-Fixes: 6b2e2178f0c10eb0cba56be3\x1e",
  ].join("\n");
  const parsed = extractFixTrailersFromLog(sampleLog);
  assert.equal(parsed.get("6b2e2178f0c10eb0cba56be1"), "aaaa1111bbbb2222cccc3333dddd4444eeee5555");
  assert.equal(parsed.get("6b2e2178f0c10eb0cba56be2"), "aaaa1111bbbb2222cccc3333dddd4444eeee5555");
  assert.equal(parsed.get("6b2e2178f0c10eb0cba56be3"), "1111222233334444555566667777888899990000");

  // 2. Local HTTP server + memory store
  const secret = "sync-test-secret-value";
  const reloop = makeReloop(createMemoryStore(), () => "rev-before");
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const subpath = url.pathname.replace(/^\/api\/internal\/reloop/, "") || "/";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handler(
      new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      }),
      subpath,
    );
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/internal/reloop`;

  const issueMain = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.main_fix",
    title: "Main fix issue",
    appRevision: "rev-before",
  });
  const issueBranch = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.branch_fix",
    title: "Branch fix issue",
    appRevision: "rev-before",
  });
  const issueUnlinked = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.unlinked_fix",
    title: "Unlinked trailer fix",
    appRevision: "rev-before",
  });

  // 3. Commit-only PATCH (without status) must succeed
  const ts = String(Math.floor(Date.now() / 1000));
  const commitBody = JSON.stringify({ fixCommit: "deadbeef12345" });
  const commitPath = `/issues/${issueBranch.id}`;
  const commitSig = signReloopRequest({ secret, ts, method: "PATCH", pathAndQuery: commitPath, body: commitBody });
  const commitRes = await handler(
    new Request(`${baseUrl}${commitPath}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", [RELOOP_TS_HEADER]: ts, [RELOOP_SIG_HEADER]: commitSig },
      body: commitBody,
    }),
    commitPath,
  );
  assert.equal(commitRes.status, 200);
  assert.equal((await reloop.getById(issueBranch.id))?.fixCommit, "deadbeef12345");
  assert.equal((await reloop.summary()).assignmentCounts.fixedPendingDeploy, 1);

  // 4. Temp git repo + CLI sync --push & sync --deploy (spawn real bin/reloop.mjs)
  const repoDir = mkdtempSync(join(tmpdir(), "reloop-git-sync-"));
  const binPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "reloop.mjs");
  t.after(() => {
    server.close();
    rmSync(repoDir, { recursive: true, force: true });
  });

  const gitExec = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  gitExec(["init", "-b", "main"]);
  gitExec(["config", "user.email", "test@example.com"]);
  gitExec(["config", "user.name", "Reloop Test"]);
  writeFileSync(join(repoDir, "a.txt"), "base\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", "chore: base"]);
  const baseSha = gitExec(["rev-parse", "HEAD"]);

  // Feature branch commit must be skipped on push sync
  gitExec(["checkout", "-b", "feat/wip"]);
  writeFileSync(join(repoDir, "b.txt"), "wip\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", `fix: branch\n\nReloop-Fixes: ${issueBranch.id}`]);

  const captureCli = async (cliArgs: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [binPath, ...cliArgs], {
      cwd: repoDir,
      encoding: "utf8",
      env: { ...process.env, RELOOP_URL: baseUrl, RELOOP_SECRET: secret },
    });
    return JSON.parse(stdout) as Record<string, unknown>;
  };

  const branchJson = await captureCli(["sync", "--push"]);
  assert.equal(branchJson.skippedBranch, "feat/wip");

  // Main commits with Reloop-Fixes trailers
  gitExec(["checkout", "main"]);
  writeFileSync(join(repoDir, "a.txt"), "fixed\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", `fix: main\n\nReloop-Fixes: ${issueMain.id}`]);
  const mainFixSha = gitExec(["rev-parse", "HEAD"]);

  const pushJson = (await captureCli(["sync", "--push", "--range", `${baseSha}..HEAD`])) as {
    synced: Array<{ id: string; fixCommit: string }>;
  };
  assert.equal(pushJson.synced.length, 1);
  assert.equal(pushJson.synced[0]!.id, issueMain.id);

  const afterPush = await reloop.getById(issueMain.id);
  assert.equal(afterPush?.status, "triaged");
  assert.equal(afterPush?.fixCommit, mainFixSha);
  assert.equal((await reloop.summary()).assignmentCounts.fixedPendingDeploy, 2);

  // Add second commit referencing issueUnlinked directly on deploy sync
  writeFileSync(join(repoDir, "c.txt"), "second\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", `fix: unlinked\n\nReloop-Fixes: ${issueUnlinked.id}`]);
  const deploySha = gitExec(["rev-parse", "HEAD"]);

  const deployJson = (await captureCli(["sync", "--deploy", deploySha, "--depth", "10"])) as {
    ok: boolean;
    resolved: Array<{ id: string }>;
  };
  assert.equal(deployJson.ok, true);
  assert.deepEqual(
    deployJson.resolved.map((r) => r.id).sort(),
    [issueMain.id, issueUnlinked.id].sort(),
  );

  // Branch-only issue MUST remain unresolved (non-ancestor guard)
  assert.equal((await reloop.getById(issueBranch.id))?.status, "open");
  assert.equal((await reloop.getById(issueMain.id))?.status, "resolved");
  assert.equal((await reloop.getById(issueMain.id))?.resolvedRevision, deploySha);
  assert.equal((await reloop.getById(issueUnlinked.id))?.status, "resolved");
  assert.equal((await reloop.getById(issueMain.id))?.triageLog.at(-1)?.note, `Deployed in ${deploySha.slice(0, 7)}`);
  assert.equal((await reloop.summary()).assignmentCounts.fixedPendingDeploy, 1);

  // Pre-fix straggler stays resolved; new revision reopens
  const straggler = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.main_fix",
    title: "Main fix issue",
    appRevision: "rev-before",
  });
  assert.equal(straggler.reopened, false);
  const regression = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.main_fix",
    title: "Main fix issue",
    appRevision: deploySha,
  });
  assert.equal(regression.reopened, true);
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

test("reloop summary and markDeployed do not truncate unresolved issues past 500 newer closed docs", async () => {
  for (const kind of ["memory", "sqlite"] as const) {
    const dir = kind === "sqlite" ? mkdtempSync(join(tmpdir(), "reloop-cap-")) : null;
    const store =
      kind === "memory"
        ? createMemoryStore()
        : createSqliteStore({ filename: join(dir!, "issues.db"), pruneIntervalMs: 0 });
    try {
      const reloop = makeReloop(store, () => "rev-2");
      const oldDate = new Date(Date.now() - 90 * 86_400_000);
      const oldIssue = await reloop.reportStrict({
        kind: "runtime_bug",
        domain: "billing",
        area: "api",
        code: "billing.api.old_unresolved",
        title: "Old unresolved issue",
        createdAt: oldDate,
      });
      assert.ok(oldIssue.id);
      await reloop.update(
        oldIssue.id,
        { status: "triaged", fixCommit: "deadbeef1234" },
        { actor: "agent:test", actorType: "agent" },
      );

      for (let i = 0; i < 505; i += 1) {
        const res = await reloop.reportStrict({
          kind: "runtime_bug",
          domain: "platform",
          area: "telemetry",
          code: `platform.telemetry.closed_${i}`,
          title: `Closed ${i}`,
          createdAt: new Date(Date.now() - 1000 + i),
        });
        await reloop.update(
          res.id,
          { status: i % 2 === 0 ? "resolved" : "ignored" },
          { actor: "agent:test", actorType: "agent" },
        );
      }

      const sum = await reloop.summary();
      assert.equal(sum.assignmentCounts.fixedPendingDeploy, 1);
      assert.equal(sum.topRecent.some((x) => x.id === oldIssue.id), true);
      assert.equal(sum.subtractionSignals.staleOpen.some((x) => x.id === oldIssue.id), true);
      assert.equal(sum.subtractionSignals.unusedDomains.includes("billing"), false);

      const deployRes = await reloop.markDeployed(
        { revision: "rev-2", commits: ["deadbeef1234"] },
        { actor: "ci:deploy", actorType: "system" },
      );
      assert.deepEqual(deployRes.resolved.map((r) => r.id), [oldIssue.id]);
      assert.equal((await reloop.getById(oldIssue.id))?.status, "resolved");
    } finally {
      if ("close" in store && typeof store.close === "function") store.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("reloop engine: extraSecretParams threading, identifier preservation, duplicate-key race retry, reopen note reset & markDeployed fixes validation", async () => {
  const baseStore = createMemoryStore();
  let simulateFirstLookupMiss = true;
  const raceStore = {
    ...baseStore,
    async findByFingerprint(fp: string) {
      if (simulateFirstLookupMiss) {
        simulateFirstLookupMiss = false;
        const found = await baseStore.findByFingerprint(fp);
        if (found) return null;
      }
      return baseStore.findByFingerprint(fp);
    },
  };

  const reloop = createReloop({
    store: raceStore,
    taxonomy: {
      domains: { billing: "Billing", platform: "Platform" },
      areas: { "pkg@scope": "Scoped Package" },
    },
    extraSecretParams: ["_custom_tok"],
    getRevision: () => "rev-10",
  });

  // 1. Machine identifiers preserve @ while summary & metadata redact extraSecretParams + emails
  const first = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "pkg@scope",
    code: "err@example.com",
    fingerprint: "fp@example.com",
    title: "Custom token leak",
    summary: "hit /cb?_custom_tok=secret123 by user@example.com",
    metadata: { _custom_tok: "dropme", traceUrl: "https://a.test/x?_custom_tok=abc" },
  });
  assert.equal(first.created, true);
  const firstDoc = await reloop.getById(first.id);
  assert.equal(firstDoc?.area, "pkg@scope");
  assert.equal(firstDoc?.code, "err@example.com");
  assert.equal(firstDoc?.fingerprint, "fp@example.com");
  assert.equal(firstDoc?.summary, "hit /cb?[redacted] by [redacted]");
  assert.deepEqual(firstDoc?.samples[0]?.metadata, { traceUrl: "https://a.test/x?[redacted]" });

  // 2. Concurrent first-report race: findByFingerprint returns null -> create throws duplicate -> retries update
  simulateFirstLookupMiss = true;
  const raced = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "pkg@scope",
    code: "err@example.com",
    fingerprint: "fp@example.com",
    title: "Custom token leak",
    summary: "raced occurrence",
  });
  assert.equal(raced.created, false);
  assert.equal(raced.id, first.id);
  assert.equal((await reloop.getById(first.id))?.occurrenceCount, 2);

  // 3. Reopen clears resolutionNote, fixCommit, resolvedRevision
  await reloop.update(
    first.id,
    { status: "resolved", fixCommit: "1111111", resolvedRevision: "rev-10", resolutionNote: "Fixed in 1111111" },
    { actor: "agent:test", actorType: "agent" },
  );
  const reopened = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "pkg@scope",
    code: "err@example.com",
    fingerprint: "fp@example.com",
    title: "Custom token leak",
    appRevision: "rev-10",
  });
  assert.equal(reopened.reopened, true);
  const afterReopen = await reloop.getById(first.id);
  assert.equal(afterReopen?.resolutionNote, "");
  assert.equal(afterReopen?.fixCommit, undefined);
  assert.equal(afterReopen?.resolvedRevision, undefined);

  // 4. markDeployed rejects invalid SHAs and commits outside validated commits list
  const invalidFix = await reloop.markDeployed(
    {
      revision: "rev-11",
      commits: ["aaaa1111bbbb"],
      fixes: {
        [first.id]: "not-a-sha",
      },
    },
    { actor: "ci", actorType: "system" },
  );
  assert.equal(invalidFix.resolved.length, 0);

  const nonMemberFix = await reloop.markDeployed(
    {
      revision: "rev-11",
      commits: ["aaaa1111bbbb"],
      fixes: {
        [first.id]: "deadbeef9999",
      },
    },
    { actor: "ci", actorType: "system" },
  );
  assert.equal(nonMemberFix.resolved.length, 0);

  const validFix = await reloop.markDeployed(
    {
      revision: "rev-11",
      commits: ["AAAA1111BBBB2222"],
      fixes: {
        [first.id]: "aaaa1111bbbb2222",
      },
    },
    { actor: "ci", actorType: "system" },
  );
  assert.equal(validFix.resolved.length, 1);

  // 5. Runtime enum validation in reportStrict / reportMeta
  await assert.rejects(
    () =>
      reloop.reportStrict({
        kind: "bogus_kind" as never,
        domain: "billing",
        area: "pkg@scope",
        code: "c1",
        title: "t1",
      }),
    (err: unknown) => err instanceof ReloopError && err.code === "invalid_kind",
  );
  await assert.rejects(
    () =>
      reloop.reportMeta({
        scope: "invalid" as never,
        action: "add_fields",
        title: "t",
        summary: "s",
      }),
    (err: unknown) => err instanceof ReloopError && err.code === "invalid_meta_scope_or_action",
  );

  // 6. Retention 0-day means immediate expiry
  const zeroNow = new Date("2026-01-01T00:00:00.000Z");
  const zeroPolicy = resolveRetentionPolicy({ resolvedDays: 0, metaClosedDays: 0, ignoredIdleDays: 0 });
  assert.equal(
    computeExpiresAt(
      { kind: "runtime_bug", status: "resolved", resolvedAt: zeroNow.toISOString(), lastSeenAt: zeroNow.toISOString() },
      zeroPolicy,
      zeroNow,
    ),
    zeroNow.toISOString(),
  );
});

test("reloop http handler: PATCH null clear & error codes, POST meta_feedback source, mongo refs filter", async () => {
  const reloop = makeReloop(createMemoryStore());
  const secret = "handler-test-secret";
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });
  const ts = String(Math.floor(Date.now() / 1000));

  const call = async (method: string, path: string, bodyObj?: unknown) => {
    const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
    const sig = signReloopRequest({ secret, ts, method, pathAndQuery: path, actor: "agent:test", body });
    return handler(
      new Request(`https://example.com/api/internal/reloop${path}`, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          [RELOOP_TS_HEADER]: ts,
          [RELOOP_SIG_HEADER]: sig,
          [RELOOP_ACTOR_HEADER]: "agent:test",
        },
        ...(body ? { body } : {}),
      }),
      path,
    );
  };

  // POST meta_feedback respects valid source
  const metaRes = await call("POST", "/issues", {
    kind: "meta_feedback",
    source: "user",
    title: "Add field",
    meta: { scope: "host", action: "add_fields", suggestion: "Add requestId" },
  });
  assert.equal(metaRes.status, 201);
  const metaJson = (await metaRes.json()) as { item: { source: string } };
  assert.equal(metaJson.item.source, "user");

  const created = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.patch_test",
    title: "Patch test",
  });
  await reloop.update(
    created.id,
    { status: "resolved", fixCommit: "abc1234", resolvedRevision: "rev-1" },
    { actor: "agent:test", actorType: "agent" },
  );

  // Empty PATCH and whitespace-only fixCommit return clear error codes (not invalid_status)
  const emptyRes = await call("PATCH", `/issues/${created.id}`, {});
  assert.equal(emptyRes.status, 400);
  assert.equal(((await emptyRes.json()) as { error: string }).error, "empty_patch");

  const wsRes = await call("PATCH", `/issues/${created.id}`, { fixCommit: "   " });
  assert.equal(wsRes.status, 400);
  assert.equal(((await wsRes.json()) as { error: string }).error, "invalid_patch");

  // PATCH null clears fixCommit and resolvedRevision
  const clearRes = await call("PATCH", `/issues/${created.id}`, { fixCommit: null, resolvedRevision: null });
  assert.equal(clearRes.status, 200);
  const cleared = (await clearRes.json()) as { item: { fixCommit?: string; resolvedRevision?: string } };
  assert.equal(cleared.item.fixCommit, undefined);
  assert.equal(cleared.item.resolvedRevision, undefined);

  // Mongo store buildMongoQuery allows colon-containing ref keys while rejecting $ and .
  let capturedFilter: Record<string, unknown> = {};
  const fakeCol: MongoCollectionLike = {
    async findOne() { return null; },
    find(f) {
      capturedFilter = f;
      return { sort() { return this; }, skip() { return this; }, limit() { return this; }, async toArray() { return []; } };
    },
    async insertOne() { return { insertedId: "1" }; },
    async updateOne() { return { matchedCount: 0, modifiedCount: 0 }; },
    async countDocuments() { return 0; },
    aggregate() { return { async toArray() { return []; } }; },
    async deleteMany() { return { deletedCount: 0 }; },
    async createIndex() { return "ok"; },
  };
  const mongoStore = createMongoStore({ getCollection: () => fakeCol, ensureIndexes: false });
  await mongoStore.query({
    page: 1,
    pageSize: 10,
    refs: { "ns:tenantId": "t1", "$bad": "x", "a.b": "y" },
  });
  assert.equal(capturedFilter["samples.refs.ns:tenantId"], "t1");
  assert.equal("samples.refs.$bad" in capturedFilter, false);
  assert.equal("samples.refs.a.b" in capturedFilter, false);
});

test("reloop cli: -h, value-flag guard, list --all pagination, meta flags, set clear, and config env fallback", async (t) => {
  const secret = "cli-test-secret";
  const reloop = makeReloop(createMemoryStore());
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const subpath = url.pathname.replace(/^\/api\/internal\/reloop/, "") || "/";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handler(
      new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      }),
      subpath,
    );
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/internal/reloop`;

  const tmpDir = mkdtempSync(join(tmpdir(), "reloop-cli-test-"));
  const binPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "reloop.mjs");
  t.after(() => {
    server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // Seed 3 issues to test list --all pagination across pages with --limit 2
  const createdIds: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const r = await reloop.reportStrict({
      kind: "runtime_bug",
      domain: "billing",
      area: "api",
      code: `billing.api.cli_${i}`,
      title: `CLI issue ${i}`,
    });
    createdIds.push(r.id);
  }

  // Malformed projects.json must not crash when RELOOP_URL/RELOOP_SECRET are set
  const badConfigPath = join(tmpDir, "bad-projects.json");
  writeFileSync(badConfigPath, "{not valid json");
  const prevCfg = process.env.RELOOP_CONFIG;
  const prevUrl = process.env.RELOOP_URL;
  const prevSec = process.env.RELOOP_SECRET;
  try {
    process.env.RELOOP_CONFIG = badConfigPath;
    process.env.RELOOP_URL = baseUrl;
    process.env.RELOOP_SECRET = secret;
    const resolved = resolveTargetProjects({});
    assert.equal(resolved[0]?.url, baseUrl);

    // Valid { projects: [...] } filters invalid items
    const validConfigPath = join(tmpDir, "projects.json");
    writeFileSync(
      validConfigPath,
      JSON.stringify({
        projects: [
          { name: "good", url: baseUrl, secret },
          { name: "missing-secret", url: baseUrl },
          { name: "", url: baseUrl, secret },
        ],
      }),
    );
    process.env.RELOOP_CONFIG = validConfigPath;
    const loaded = loadGlobalProjects();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.name, "good");
  } finally {
    if (prevCfg === undefined) delete process.env.RELOOP_CONFIG;
    else process.env.RELOOP_CONFIG = prevCfg;
    if (prevUrl === undefined) delete process.env.RELOOP_URL;
    else process.env.RELOOP_URL = prevUrl;
    if (prevSec === undefined) delete process.env.RELOOP_SECRET;
    else process.env.RELOOP_SECRET = prevSec;
  }

  const projectsFile = join(tmpDir, "cli-projects.json");
  writeFileSync(projectsFile, JSON.stringify([{ name: "p1", url: baseUrl, secret }]));

  const runCli = async (args: string[], extraEnv?: Record<string, string>) =>
    execFileAsync(process.execPath, [binPath, ...args], {
      cwd: tmpDir,
      encoding: "utf8",
      env: { ...process.env, RELOOP_CONFIG: projectsFile, ...extraEnv },
    });

  // -h exits 0 and prints usage
  const helpOut = await runCli(["-h"]);
  assert.match(helpOut.stdout, /Usage:/);

  // Value flag followed by --... fails cleanly
  await assert.rejects(() => runCli(["list", "--domain", "--all"]));

  // list --all --limit 2 returns all 3 items across 2 pages
  const listAllRes = await runCli(["list", "--all", "--limit", "2"]);
  const listAllJson = JSON.parse(listAllRes.stdout) as { total: number; items: Array<{ id: string }> };
  assert.equal(listAllJson.total, 3);
  assert.equal(listAllJson.items.length, 3);

  // meta --suggestion and --target-fingerprint
  const metaOut = await runCli(
    [
      "meta",
      "--scope",
      "host",
      "--action",
      "tune_threshold",
      "--title",
      "Raise limit",
      "--target-fingerprint",
      "fp-123",
      "--suggestion",
      "Increase timeout to 5s",
    ],
    { RELOOP_URL: baseUrl, RELOOP_SECRET: secret },
  );
  const metaJson = JSON.parse(metaOut.stdout) as {
    item: { meta?: { targetFingerprint?: string; suggestion?: string } };
  };
  assert.equal(metaJson.item.meta?.targetFingerprint, "fp-123");
  assert.equal(metaJson.item.meta?.suggestion, "Increase timeout to 5s");

  // set --commit "" and --rev "" clears existing values
  const targetId = createdIds[0]!;
  await reloop.update(
    targetId,
    { status: "resolved", fixCommit: "deadbeef", resolvedRevision: "rev-x" },
    { actor: "agent:test", actorType: "agent" },
  );
  const setOut = await runCli(
    ["set", targetId, "--commit", "", "--rev", ""],
    { RELOOP_URL: baseUrl, RELOOP_SECRET: secret },
  );
  const setJson = JSON.parse(setOut.stdout) as {
    item: { fixCommit?: string; resolvedRevision?: string };
  };
  assert.equal(setJson.item.fixCommit, undefined);
  assert.equal(setJson.item.resolvedRevision, undefined);
});

test("reloop report CLI e2e: default source, dedup, redaction, refs/meta merge, and meta_feedback rejection", async (t) => {
  const secret = "report-cli-secret";
  const reloop = makeReloop(createMemoryStore());
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const subpath = url.pathname.replace(/^\/api\/internal\/reloop/, "") || "/";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handler(
      new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      }),
      subpath,
    );
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/internal/reloop`;
  const tmpDir = mkdtempSync(join(tmpdir(), "reloop-report-cli-"));
  const binPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "reloop.mjs");
  t.after(() => {
    server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const runCli = async (args: string[]) =>
    execFileAsync(process.execPath, [binPath, ...args], {
      cwd: tmpDir,
      encoding: "utf8",
      env: { ...process.env, RELOOP_URL: baseUrl, RELOOP_SECRET: secret },
    });

  // Rejects meta_feedback cleanly and points to reloop meta
  await assert.rejects(
    () =>
      runCli([
        "report",
        "--kind",
        "meta_feedback",
        "--domain",
        "platform",
        "--area",
        "telemetry",
        "--code",
        "x",
        "--title",
        "Wrong verb",
      ]),
    /reloop meta/i,
  );

  // Rejects invalid source and invalid meta-json
  await assert.rejects(
    () =>
      runCli([
        "report",
        "--kind",
        "runtime_bug",
        "--domain",
        "billing",
        "--area",
        "api",
        "--code",
        "billing.api.bad_src",
        "--title",
        "Bad src",
        "--source",
        "cron",
      ]),
    /Invalid --source/,
  );
  await assert.rejects(
    () =>
      runCli([
        "report",
        "--kind",
        "runtime_bug",
        "--domain",
        "billing",
        "--area",
        "api",
        "--code",
        "billing.api.bad_meta",
        "--title",
        "Bad meta",
        "--meta-json",
        "[1,2]",
      ]),
    /JSON object/,
  );

  // HTTP POST /issues rejects invalid non-empty source
  const ts = String(Math.floor(Date.now() / 1000));
  const badSrcBody = JSON.stringify({
    kind: "runtime_bug",
    source: "cron",
    domain: "billing",
    area: "api",
    code: "billing.api.bad",
    title: "Bad",
  });
  const badSrcSig = signReloopRequest({ secret, ts, method: "POST", pathAndQuery: "/issues", actor: "agent:test", body: badSrcBody });
  const badSrcRes = await handler(
    new Request(`${baseUrl}/issues`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [RELOOP_TS_HEADER]: ts,
        [RELOOP_SIG_HEADER]: badSrcSig,
        [RELOOP_ACTOR_HEADER]: "agent:test",
      },
      body: badSrcBody,
    }),
    "/issues",
  );
  assert.equal(badSrcRes.status, 400);
  assert.equal(((await badSrcRes.json()) as { error: string }).error, "invalid_source");

  // Full report with secrets in summary/refs/metadata + --meta-json merged with --meta
  const firstOut = await runCli([
    "report",
    "--kind",
    "agent_quality",
    "--domain",
    "billing",
    "--area",
    "api",
    "--code",
    "billing.api.leak_check",
    "--title",
    "Leak check Bearer eyJ123456",
    "--summary",
    "operator@example.org hit /cb?token=secret123",
    "--severity",
    "high",
    "--rev",
    "rev-report-1",
    "--event-key",
    "evt-1",
    "--ref",
    "tenantId=t-9",
    "--ref",
    "url=https://a.test/x?sig=abc",
    "--meta-json",
    '{"step":"parse","retries":2}',
    "--meta",
    "retries=3",
    "--meta",
    "detail=password=hunter2",
    "--meta",
    "apiKey=drop-me",
  ]);
  const first = JSON.parse(firstOut.stdout) as {
    ok: boolean;
    id: string;
    fingerprint: string;
    created: boolean;
    reopened: boolean;
    item: {
      source: string;
      severity: string;
      title: string;
      summary: string;
      occurrenceCount: number;
      samples: Array<{
        appRevision?: string;
        refs?: Record<string, string>;
        metadata?: Record<string, unknown>;
      }>;
    };
  };
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.reopened, false);
  assert.equal(first.fingerprint, "billing:api:agent_quality:billing.api.leak_check");
  assert.equal(first.item.source, "agent");
  assert.equal(first.item.severity, "high");
  assert.equal(first.item.title, "Leak check Bearer [redacted]");
  assert.equal(first.item.summary, "[redacted] hit /cb?[redacted]");
  assert.equal(first.item.samples[0]?.appRevision, "rev-report-1");
  assert.equal(first.item.samples[0]?.refs?.tenantId, "t-9");
  assert.equal(first.item.samples[0]?.refs?.url, "https://a.test/x?[redacted]");
  assert.equal(first.item.samples[0]?.metadata?.step, "parse");
  assert.equal(first.item.samples[0]?.metadata?.retries, "3");
  assert.equal(first.item.samples[0]?.metadata?.detail, "password=[redacted]");
  assert.equal("apiKey" in (first.item.samples[0]?.metadata ?? {}), false);

  // Event-key dedup returns created: false without incrementing occurrenceCount
  const dedupOut = await runCli([
    "report",
    "--kind",
    "agent_quality",
    "--domain",
    "billing",
    "--area",
    "api",
    "--code",
    "billing.api.leak_check",
    "--title",
    "Leak check",
    "--event-key",
    "evt-1",
  ]);
  const dedup = JSON.parse(dedupOut.stdout) as { id: string; created: boolean; item: { occurrenceCount: number } };
  assert.equal(dedup.id, first.id);
  assert.equal(dedup.created, false);
  assert.equal(dedup.item.occurrenceCount, 1);

  // New event key merges into same fingerprint
  const secondOut = await runCli([
    "report",
    "--kind",
    "agent_quality",
    "--domain",
    "billing",
    "--area",
    "api",
    "--code",
    "billing.api.leak_check",
    "--title",
    "Leak check",
    "--event-key",
    "evt-2",
  ]);
  const second = JSON.parse(secondOut.stdout) as { id: string; created: boolean; item: { occurrenceCount: number } };
  assert.equal(second.id, first.id);
  assert.equal(second.created, false);
  assert.equal(second.item.occurrenceCount, 2);
});

test("reloop multi-repo fixRepo: Memory, SQLite, Mongo adapter, HTTP PATCH/deploy guards, reopen clear & CLI sync", async (t) => {
  // 1. Memory + SQLite lifecycle (cross-repo deploy guard, reopen clears fixRepo, filter by fixRepo)
  for (const kind of ["memory", "sqlite"] as const) {
    const dir = kind === "sqlite" ? mkdtempSync(join(tmpdir(), "reloop-fixrepo-sqlite-")) : null;
    const store =
      kind === "memory"
        ? createMemoryStore()
        : createSqliteStore({ filename: join(dir!, "issues.db"), pruneIntervalMs: 0 });
    try {
      const reloop = makeReloop(store, () => "rev-1");
      const aIssue = await reloop.reportStrict({
        kind: "runtime_bug",
        domain: "billing",
        area: "api",
        code: "billing.api.repo_a",
        title: "Repo A issue",
        appRevision: "rev-1",
      });
      const bIssue = await reloop.reportStrict({
        kind: "runtime_bug",
        domain: "billing",
        area: "api",
        code: "billing.api.repo_b",
        title: "Repo B issue",
        appRevision: "rev-1",
      });
      const legacyIssue = await reloop.reportStrict({
        kind: "runtime_bug",
        domain: "billing",
        area: "api",
        code: "billing.api.legacy",
        title: "Legacy no-repo issue",
        appRevision: "rev-1",
      });

      // Intentionally reuse overlapping SHA prefix across repo-a and repo-b
      await reloop.update(
        aIssue.id,
        { status: "triaged", fixCommit: "abcd1234", fixRepo: "repo-a" },
        { actor: "agent:a", actorType: "agent" },
      );
      await reloop.update(
        bIssue.id,
        { status: "triaged", fixCommit: "abcd1234", fixRepo: "repo-b" },
        { actor: "agent:b", actorType: "agent" },
      );
      await reloop.update(
        legacyIssue.id,
        { status: "triaged", fixCommit: "abcd12345678" },
        { actor: "agent:l", actorType: "agent" },
      );

      // List filter by fixRepo
      const filteredA = await reloop.list({ fixRepo: "repo-a" });
      assert.deepEqual(filteredA.items.map((x) => x.id), [aIssue.id]);

      // Deploying repo-a resolves repo-a + legacy, does NOT close repo-b
      const depA = await reloop.markDeployed(
        { revision: "rev-a-deploy", repo: "repo-a", commits: ["abcd1234567890"] },
        { actor: "ci:a", actorType: "system" },
      );
      assert.equal(depA.repo, "repo-a");
      assert.deepEqual(
        depA.resolved.map((r) => r.id).sort(),
        [aIssue.id, legacyIssue.id].sort(),
      );
      assert.equal((await reloop.getById(aIssue.id))?.status, "resolved");
      assert.equal((await reloop.getById(aIssue.id))?.triageLog.at(-1)?.repo, "repo-a");
      assert.equal((await reloop.getById(legacyIssue.id))?.status, "resolved");
      assert.equal((await reloop.getById(legacyIssue.id))?.fixRepo, "repo-a");
      assert.equal((await reloop.getById(bIssue.id))?.status, "triaged");
      assert.equal((await reloop.getById(bIssue.id))?.fixRepo, "repo-b");

      // Deploying repo-b resolves repo-b
      const depB = await reloop.markDeployed(
        { revision: "rev-b-deploy", repo: "repo-b", commits: ["abcd1234999999"] },
        { actor: "ci:b", actorType: "system" },
      );
      assert.equal(depB.repo, "repo-b");
      assert.deepEqual(depB.resolved.map((r) => r.id), [bIssue.id]);
      assert.equal((await reloop.getById(bIssue.id))?.status, "resolved");
      assert.equal((await reloop.getById(bIssue.id))?.triageLog.at(-1)?.repo, "repo-b");

      // Reopen clears fixRepo alongside fixCommit/resolvedRevision/resolutionNote
      const reopenRes = await reloop.reportStrict({
        kind: "runtime_bug",
        domain: "billing",
        area: "api",
        code: "billing.api.repo_a",
        title: "Repo A issue",
        appRevision: "rev-a-deploy",
      });
      assert.equal(reopenRes.reopened, true);
      const afterReopen = await reloop.getById(aIssue.id);
      assert.equal(afterReopen?.fixRepo, undefined);
      assert.equal(afterReopen?.fixCommit, undefined);
      assert.equal(afterReopen?.resolvedRevision, undefined);
      assert.equal(afterReopen?.resolutionNote, "");
    } finally {
      if ("close" in store && typeof store.close === "function") store.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Mongo adapter: create/read/set/unset fixRepo, TriageLogEntry.repo, and fixRepo filter
  const docs = new Map<string, Record<string, unknown>>();
  let seq = 1;
  let lastQuery: Record<string, unknown> = {};
  const fakeCol: MongoCollectionLike = {
    async findOne(filter) {
      if ("_id" in filter) return docs.get(String(filter._id)) ?? null;
      if ("fingerprint" in filter) {
        return [...docs.values()].find((d) => d.fingerprint === filter.fingerprint) ?? null;
      }
      return null;
    },
    find(f) {
      lastQuery = f;
      return {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async toArray() { return []; },
      };
    },
    async insertOne(doc) {
      const id = String(seq++);
      docs.set(id, structuredClone({ ...doc, _id: id }));
      return { insertedId: id };
    },
    async updateOne(filter, update) {
      const doc = docs.get(String(filter._id));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set && typeof update.$set === "object") {
        Object.assign(doc, structuredClone(update.$set));
      }
      if (update.$unset && typeof update.$unset === "object") {
        for (const k of Object.keys(update.$unset as Record<string, unknown>)) delete doc[k];
      }
      if (update.$push && typeof update.$push === "object") {
        const push = update.$push as Record<string, { $each?: unknown[]; $slice?: number }>;
        for (const [k, spec] of Object.entries(push)) {
          const arr = Array.isArray(doc[k]) ? (doc[k] as unknown[]) : [];
          const next = [...arr, ...structuredClone(spec.$each ?? [])];
          doc[k] = typeof spec.$slice === "number" ? next.slice(spec.$slice) : next;
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async countDocuments() { return 0; },
    aggregate() { return { async toArray() { return []; } }; },
    async deleteMany() { return { deletedCount: 0 }; },
    async createIndex() { return "ok"; },
  };
  const mongoStore = createMongoStore({ getCollection: () => fakeCol, ensureIndexes: false });
  const mCreated = await mongoStore.create({
    fingerprint: "fp-mongo-repo",
    kind: "runtime_bug",
    source: "agent",
    domain: "billing",
    area: "api",
    code: "billing.api.mongo_repo",
    title: "Mongo repo test",
    summary: "Mongo repo test",
    severity: "medium",
    status: "triaged",
    assignee: null,
    resolutionNote: "",
    fixCommit: "1234567",
    fixRepo: "repo-mongo",
    preFixRevisions: [],
    preFixCommits: [],
    resolvedAt: null,
    expiresAt: null,
    occurrenceCount: 1,
    actorIds: [],
    affectedActorCount: 0,
    truncatedSampleCount: 0,
    firstSeenAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    samples: [],
    recentEventKeys: [],
    triageLog: [{ at: new Date().toISOString(), actor: "agent:m", action: "note", repo: "repo-mongo" }],
  });
  assert.equal(mCreated.fixRepo, "repo-mongo");
  assert.equal(mCreated.triageLog[0]?.repo, "repo-mongo");
  await mongoStore.query({ page: 1, pageSize: 10, fixRepo: "repo-mongo" });
  assert.equal(lastQuery.fixRepo, "repo-mongo");
  const mCleared = await mongoStore.updateById(mCreated.id, { fixRepo: null });
  assert.equal(mCleared.record?.fixRepo, undefined);

  // 3. HTTP PATCH/POST /deploy validation + CLI sync --push / --deploy --repo / set --fix-repo e2e
  const secret = "multirepo-cli-secret";
  const reloop = makeReloop(createMemoryStore(), () => "rev-0");
  const handler = createReloopHttpHandler({ reloop, getSecret: () => secret });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const subpath = url.pathname.replace(/^\/api\/internal\/reloop/, "") || "/";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handler(
      new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      }),
      subpath,
    );
    res.statusCode = response.status;
    response.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/api/internal/reloop`;
  const repoDir = mkdtempSync(join(tmpdir(), "reloop-multirepo-"));
  const binPath = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "reloop.mjs");
  t.after(() => {
    server.close();
    rmSync(repoDir, { recursive: true, force: true });
  });

  const ts = String(Math.floor(Date.now() / 1000));
  const callHttp = async (method: string, path: string, bodyObj: unknown) => {
    const body = JSON.stringify(bodyObj);
    const sig = signReloopRequest({ secret, ts, method, pathAndQuery: path, actor: "agent:test", body });
    return handler(
      new Request(`${baseUrl}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          [RELOOP_TS_HEADER]: ts,
          [RELOOP_SIG_HEADER]: sig,
          [RELOOP_ACTOR_HEADER]: "agent:test",
        },
        body,
      }),
      path,
    );
  };

  const issue = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.http_fixrepo",
    title: "HTTP fixRepo test",
  });

  const wsPatch = await callHttp("PATCH", `/issues/${issue.id}`, { fixRepo: "   " });
  assert.equal(wsPatch.status, 400);
  assert.equal(((await wsPatch.json()) as { error: string }).error, "invalid_patch");

  const badDeployRepo = await callHttp("POST", "/deploy", { revision: "rev-1", repo: "   " });
  assert.equal(badDeployRepo.status, 400);
  assert.equal(((await badDeployRepo.json()) as { error: string }).error, "invalid_payload");

  // resolveRepoName precedence: explicit > manifest > git basename > undefined
  assert.equal(resolveRepoName("explicit-repo", { repo: "manifest-repo" }, repoDir), "explicit-repo");
  assert.equal(resolveRepoName(undefined, { repo: "manifest-repo" }, repoDir), "manifest-repo");

  const gitExec = (args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  gitExec(["init", "-b", "main"]);
  gitExec(["config", "user.email", "test@example.com"]);
  gitExec(["config", "user.name", "Reloop Test"]);
  writeFileSync(join(repoDir, ".reloop.json"), JSON.stringify({ repo: "sat-repo" }));
  writeFileSync(join(repoDir, "a.txt"), "base\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", "chore: base"]);
  const baseSha = gitExec(["rev-parse", "HEAD"]);
  writeFileSync(join(repoDir, "a.txt"), "fix\n");
  gitExec(["add", "."]);
  gitExec(["commit", "-m", `fix: patch\n\nReloop-Fixes: ${issue.id}`]);
  const fixSha = gitExec(["rev-parse", "HEAD"]);

  // Backfill test: pre-record fixCommit without fixRepo
  await reloop.update(
    issue.id,
    { status: "triaged", fixCommit: fixSha },
    { actor: "agent:test", actorType: "agent" },
  );

  const runCli = async (args: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [binPath, ...args], {
      cwd: repoDir,
      encoding: "utf8",
      env: { ...process.env, RELOOP_URL: baseUrl, RELOOP_SECRET: secret },
    });
    return JSON.parse(stdout) as Record<string, unknown>;
  };

  // sync --push backfills fixRepo from .reloop.json manifest when fixCommit already matches
  const pushRes = (await runCli(["sync", "--push", "--range", `${baseSha}..HEAD`])) as {
    repo: string;
    synced: Array<{ id: string; fixRepo?: string }>;
  };
  assert.equal(pushRes.repo, "sat-repo");
  assert.deepEqual(pushRes.synced, [{ id: issue.id, fixCommit: fixSha, fixRepo: "sat-repo" }]);
  assert.equal((await reloop.getById(issue.id))?.fixRepo, "sat-repo");

  // list --fix-repo filters cleanly
  const listRes = (await runCli(["list", "--fix-repo", "sat-repo"])) as { items: Array<{ id: string }> };
  assert.deepEqual(listRes.items.map((x) => x.id), [issue.id]);

  // Explicit --repo overrides manifest during deploy (does not close sat-repo via commit match when trailer omitted)
  const otherIssue = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.other_repo",
    title: "Other repo issue",
  });
  await reloop.update(
    otherIssue.id,
    { status: "triaged", fixCommit: fixSha, fixRepo: "other-repo" },
    { actor: "agent:test", actorType: "agent" },
  );
  const deployRes = (await runCli(["sync", "--deploy", fixSha, "--repo", "sat-repo"])) as {
    repo: string;
    resolved: Array<{ id: string }>;
  };
  assert.equal(deployRes.repo, "sat-repo");
  assert.deepEqual(deployRes.resolved.map((x) => x.id), [issue.id]);
  assert.equal((await reloop.getById(otherIssue.id))?.status, "triaged");

  // set --fix-repo sets and --fix-repo "" clears
  const setRes = (await runCli(["set", otherIssue.id, "--fix-repo", "manual-repo"])) as {
    item: { fixRepo?: string };
  };
  assert.equal(setRes.item.fixRepo, "manual-repo");
  const clearRes = (await runCli(["set", otherIssue.id, "--fix-repo", ""])) as {
    item: { fixRepo?: string };
  };
  assert.equal(clearRes.item.fixRepo, undefined);
});

test("reloop preFixCommits: suppresses pre-reopen trailers & fixCommit across auto/manual reopen, multi-cycle & adapters", async () => {
  const c1Full = "11111111aaaaaaaa22222222bbbbbbbb33333333";
  const c1Short = c1Full.slice(0, 8);
  const c2Full = "22222222cccccccc33333333dddddddd44444444";
  const c2Short = c2Full.slice(0, 8);
  const c3Full = "33333333eeeeeeee44444444ffffffff55555555";

  // 1. Memory store: auto-reopen (full/short SHA cross-matching), fallthrough to new fixCommit,
  // multi-cycle suppression, 20-entry cap, manual reopen, and PublicIssueItem omission.
  const memStore = createMemoryStore();
  const reloop = makeReloop(memStore, () => "rev-1");
  const created = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.prefix_commit",
    title: "Prefix commit regression",
    appRevision: "rev-1",
  });
  assert.equal("preFixCommits" in (await reloop.getById(created.id))!, false);

  await reloop.update(
    created.id,
    { status: "resolved", fixCommit: c1Full, resolvedRevision: "rev-2" },
    { actor: "ci:deploy", actorType: "system" },
  );
  const autoReopened = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.prefix_commit",
    title: "Prefix commit regression",
    appRevision: "rev-2",
  });
  assert.equal(autoReopened.reopened, true);
  assert.deepEqual((await memStore.findById(created.id))?.preFixCommits, [c1Full]);
  const pubAfterReopen = await reloop.getById(created.id);
  assert.equal("preFixCommits" in pubAfterReopen!, false);
  const listAfterReopen = await reloop.list({ kind: "runtime_bug" });
  assert.equal("preFixCommits" in listAfterReopen.items[0]!, false);

  // Subsequent deploys carrying C1 (both full 40-char and short 8-char SHAs) must skip the reopened issue
  for (const staleSha of [c1Full, c1Short]) {
    const dep = await reloop.markDeployed(
      { revision: "rev-3", commits: [c1Full], fixes: { [created.id]: staleSha } },
      { actor: "ci:deploy", actorType: "system" },
    );
    assert.deepEqual(dep.resolved, []);
    assert.equal(dep.skipped, 1);
    assert.equal((await reloop.getById(created.id))?.status, "open");
  }

  // Brand-new post-reopen commit C2 resolves cleanly even if a stale C1 trailer is also passed
  await reloop.update(
    created.id,
    { status: "triaged", fixCommit: c2Short },
    { actor: "agent:fix", actorType: "agent" },
  );
  const depFallthrough = await reloop.markDeployed(
    { revision: "rev-3", commits: [c1Full, c2Full], fixes: { [created.id]: c1Full } },
    { actor: "ci:deploy", actorType: "system" },
  );
  assert.deepEqual(depFallthrough.resolved, [{ id: created.id, fixCommit: c2Short }]);
  assert.equal((await reloop.getById(created.id))?.status, "resolved");
  // Resolving again keeps prior failed fix commits suppressed
  assert.deepEqual((await memStore.findById(created.id))?.preFixCommits, [c1Full]);

  // Cycle 2: reopen after C2 -> both C1 & C2 ignored (incl. short C2 upgraded to full C2 or matched by prefix) -> C3 resolves
  const reopened2 = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.prefix_commit",
    title: "Prefix commit regression",
    appRevision: "rev-3",
  });
  assert.equal(reopened2.reopened, true);
  assert.deepEqual((await memStore.findById(created.id))?.preFixCommits, [c1Full, c2Short]);

  const depStaleBoth = await reloop.markDeployed(
    { revision: "rev-4", commits: [c1Full, c2Full], fixes: { [created.id]: c2Full } },
    { actor: "ci:deploy", actorType: "system" },
  );
  assert.deepEqual(depStaleBoth.resolved, []);
  assert.equal((await reloop.getById(created.id))?.status, "open");

  const depC3 = await reloop.markDeployed(
    { revision: "rev-4", commits: [c1Full, c2Full, c3Full], fixes: { [created.id]: c3Full } },
    { actor: "ci:deploy", actorType: "system" },
  );
  assert.deepEqual(depC3.resolved, [{ id: created.id, fixCommit: c3Full }]);
  assert.equal((await reloop.getById(created.id))?.status, "resolved");

  // Manual reopen via update(id, { status: "open" }) also suppresses prior fixCommit (via both fixes[id] and retained doc.fixCommit)
  const manualReopened = await reloop.update(
    created.id,
    { status: "open" },
    { actor: "human:qa", actorType: "human" },
  );
  assert.equal(manualReopened?.status, "open");
  assert.equal("preFixCommits" in manualReopened!, false);
  assert.deepEqual((await memStore.findById(created.id))?.preFixCommits, [c1Full, c2Short, c3Full]);

  const depAfterManual = await reloop.markDeployed(
    { revision: "rev-5", commits: [c3Full] },
    { actor: "ci:deploy", actorType: "system" },
  );
  assert.deepEqual(depAfterManual.resolved, []);
  assert.equal((await reloop.getById(created.id))?.status, "open");

  const depAfterManualTrailer = await reloop.markDeployed(
    { revision: "rev-5", commits: [c3Full], fixes: { [created.id]: c3Full.slice(0, 8) } },
    { actor: "ci:deploy", actorType: "system" },
  );
  assert.deepEqual(depAfterManualTrailer.resolved, []);
  assert.equal((await reloop.getById(created.id))?.status, "open");

  // Cap at 20 entries and upgrade shorter prefix to full SHA in place
  const capIssue = await reloop.reportStrict({
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "billing.api.prefix_cap",
    title: "Prefix cap check",
    appRevision: "rev-1",
  });
  let shortShaFull = "";
  for (let i = 0; i < 22; i += 1) {
    const sha = (i + 1).toString(16).padStart(8, "a") + "0".repeat(32);
    if (i === 2) shortShaFull = sha;
    await reloop.update(
      capIssue.id,
      { status: "resolved", fixCommit: i === 2 ? sha.slice(0, 8) : sha, resolvedRevision: `r-${i}` },
      { actor: "ci:deploy", actorType: "system" },
    );
    await reloop.update(capIssue.id, { status: "open" }, { actor: "human:qa", actorType: "human" });
  }
  const capped = (await memStore.findById(capIssue.id))?.preFixCommits ?? [];
  assert.equal(capped.length, 20);
  assert.equal(capped[0], shortShaFull.slice(0, 8));
  // Upgrade matching shorter prefix to full SHA in place without growing past 20
  await reloop.update(
    capIssue.id,
    { status: "resolved", fixCommit: shortShaFull, resolvedRevision: "r-up-1" },
    { actor: "ci:deploy", actorType: "system" },
  );
  await reloop.update(capIssue.id, { status: "open" }, { actor: "human:qa", actorType: "human" });
  const afterUpgrade = (await memStore.findById(capIssue.id))?.preFixCommits ?? [];
  assert.equal(afterUpgrade.length, 20);
  assert.equal(afterUpgrade[0], shortShaFull);

  // 2. SQLite store: legacy row JSON without preFixCommits normalizes to [] and persists updates cleanly
  const dir = mkdtempSync(join(tmpdir(), "reloop-prefix-sqlite-"));
  const dbPath = join(dir, "issues.db");
  const sqliteStore = createSqliteStore({ filename: dbPath, pruneIntervalMs: 0 });
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const rawDb = new DatabaseSync(dbPath);
    const legacyId = "legacy-sqlite-id";
    const legacyPayload = {
      id: legacyId,
      fingerprint: "billing:api:runtime_bug:legacy_prefix",
      kind: "runtime_bug",
      source: "runtime",
      domain: "billing",
      area: "api",
      code: "legacy_prefix",
      title: "Legacy row",
      summary: "Legacy row without preFixCommits",
      severity: "medium",
      status: "resolved",
      assignee: null,
      resolutionNote: "",
      fixCommit: c1Full,
      resolvedRevision: "rev-1",
      preFixRevisions: [],
      resolvedAt: new Date().toISOString(),
      expiresAt: null,
      occurrenceCount: 1,
      actorIds: [],
      affectedActorCount: 0,
      truncatedSampleCount: 0,
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      samples: [],
      recentEventKeys: [],
      triageLog: [],
    };
    rawDb
      .prepare(
        `INSERT INTO reloop_issues (id, fingerprint, kind, domain, area, code, status, meta_scope, occurrence_count, last_seen_at, expires_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyId,
        legacyPayload.fingerprint,
        legacyPayload.kind,
        legacyPayload.domain,
        legacyPayload.area,
        legacyPayload.code,
        legacyPayload.status,
        null,
        1,
        legacyPayload.lastSeenAt,
        null,
        JSON.stringify(legacyPayload),
      );
    rawDb.close();

    const loadedLegacy = await sqliteStore.findById(legacyId);
    assert.deepEqual(loadedLegacy?.preFixCommits, []);

    const sqliteReloop = makeReloop(sqliteStore, () => "rev-1");
    await sqliteReloop.update(legacyId, { status: "open" }, { actor: "human", actorType: "human" });
    assert.deepEqual((await sqliteStore.findById(legacyId))?.preFixCommits, [c1Full]);
    const depLegacy = await sqliteReloop.markDeployed(
      { revision: "rev-2", commits: [c1Full], fixes: { [legacyId]: c1Short } },
      { actor: "ci:deploy", actorType: "system" },
    );
    assert.deepEqual(depLegacy.resolved, []);
  } finally {
    sqliteStore.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. Mongo store: create persists preFixCommits, updateById sets $set.preFixCommits, legacy docs default to []
  const mongoDocs = new Map<string, Record<string, unknown>>();
  let lastSetPatch: Record<string, unknown> | undefined;
  let seq = 1;
  const fakeCol: MongoCollectionLike = {
    async findOne(filter) {
      if ("_id" in filter) return mongoDocs.get(String(filter._id)) ?? null;
      return null;
    },
    find() {
      return {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        async toArray() { return []; },
      };
    },
    async insertOne(doc) {
      const id = String(seq++);
      mongoDocs.set(id, structuredClone({ ...doc, _id: id }));
      return { insertedId: id };
    },
    async updateOne(filter, update) {
      const doc = mongoDocs.get(String(filter._id));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set && typeof update.$set === "object") {
        lastSetPatch = structuredClone(update.$set as Record<string, unknown>);
        Object.assign(doc, lastSetPatch);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async countDocuments() { return 0; },
    aggregate() { return { async toArray() { return []; } }; },
    async deleteMany() { return { deletedCount: 0 }; },
    async createIndex() { return "ok"; },
  };
  const mongoStore = createMongoStore({ getCollection: () => fakeCol, ensureIndexes: false });
  mongoDocs.set("legacy-mongo", {
    _id: "legacy-mongo",
    fingerprint: "fp-legacy-mongo",
    kind: "runtime_bug",
    domain: "billing",
    area: "api",
    code: "legacy",
    title: "Legacy Mongo",
    summary: "Legacy Mongo",
    status: "open",
  });
  assert.deepEqual((await mongoStore.findById("legacy-mongo"))?.preFixCommits, []);

  const mCreated = await mongoStore.create({
    fingerprint: "fp-mongo-prefix",
    kind: "runtime_bug",
    source: "runtime",
    domain: "billing",
    area: "api",
    code: "billing.api.mongo_prefix",
    title: "Mongo prefix test",
    summary: "Mongo prefix test",
    severity: "medium",
    status: "open",
    assignee: null,
    resolutionNote: "",
    preFixRevisions: [],
    preFixCommits: [c1Full],
    resolvedAt: null,
    expiresAt: null,
    occurrenceCount: 1,
    actorIds: [],
    affectedActorCount: 0,
    truncatedSampleCount: 0,
    firstSeenAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    samples: [],
    recentEventKeys: [],
    triageLog: [],
  });
  assert.deepEqual(mCreated.preFixCommits, [c1Full]);
  const mUpdated = await mongoStore.updateById(mCreated.id, { preFixCommits: [c1Full, c2Full] });
  assert.deepEqual(lastSetPatch?.preFixCommits, [c1Full, c2Full]);
  assert.deepEqual(mUpdated.record?.preFixCommits, [c1Full, c2Full]);
});
