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
import { createSqliteStore } from "./adapters/sqlite.js";
import { extractFixTrailersFromLog } from "./cli/index.js";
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
