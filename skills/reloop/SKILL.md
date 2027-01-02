---
name: reloop
description: Query and report live production issues, triage/assign/claim across agent conversations, sync multi-repo git/deploy lifecycle via `Reloop-Fixes:` trailers, and run the 3-loop self-evolving meta-feedback workflow (product issues, host telemetry optimization, and SDK evolution) using the 7-command `reloop` CLI. Activate whenever investigating live/production bugs, filing structured agent findings, checking assigned issues, closing fixed issues after deployment, auditing noisy/missing telemetry, or sweeping cross-project `sdk` meta-feedback.
---

# Reloop — Three-Loop Production Issue & Telemetry Workflow

7 orthogonal commands connect local AI engineering directly to live host issue stores:

1. **Loop 1 (Product issues)**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`
2. **Loop 2 (Host telemetry meta-feedback)**: `meta_feedback` with `--scope host`
3. **Loop 3 (SDK evolution meta-feedback)**: `meta_feedback` with `--scope sdk` (stored in each host's online DB; swept with `--all`)

## 1. Standard 5-Step Agent SOP

1. **Check before acting**: In Agent conversations, live Reloop queries serve **real-time operational diagnostics and recent feedback** (not 30d archival analytics). Inspect `reloop show <id>` + recent commits/issues (default last few hours–24h, or since `T₀_effective` = deploy cutover timestamp + new `appRevision`) to rule out noise (user preconditions / 4xx) or already-fixed issues.
2. **Claim ownership**: Run `reloop set <id> --claim --note "Investigating"` so sibling agents and the admin UI see `处理中`.
3. **Fix with trailer**: Include `Reloop-Fixes: <id>` in your commit message footer. On `main` push, `reloop sync --push` marks `triaged + fixCommit` (`已修待上线`); after production deploy, `reloop sync --deploy` marks `resolved + resolvedRevision`.
4. **Unblock live affected objects**: Fixing code only prevents future failures. After deploy, if `samples[].refs` point to live stuck objects (e.g. `resourceId`), inspect their live state: never overwrite subsequent user edits; if still stuck and safely recoverable via an idempotent zero-overwrite path, recover and verify before closing; otherwise pause and hand the admin a ready-to-confirm recovery plan.
5. **Meta-reflect**: If telemetry was missing, truncated, or noisy — or the SDK got in your way — submit a concise `reloop meta` note without secrets or PII.

## 2. Inspect & Filter

```bash
reloop status --schema                          # Counts (incl. fixedPendingDeploy), subtractionSignals, taxonomy, refs, drilldownHints
reloop status --all                             # Configured projects + cross-project summaries
reloop list --owner none                        # Unassigned queue (for triage agents)
reloop list --owner me                          # Assigned to current $ANTIGRAVITY_CONVERSATION_ID
reloop list --code "agent.*" --sort count
reloop list --since 24h                         # Default recent check (hours–24h; or pass ISO T₀_effective for post-fix verification)
reloop list --ref resourceId=<id>               # History for a specific resource (add --since only for a narrow recovery runbook gate)
reloop list --fix-repo <repo>                   # Fixes pending deploy for a specific repo
reloop list --all --scope sdk                   # Cross-project SDK evolution sweep
reloop show <id>
```

In day-to-day Agent conversations, live Reloop queries serve **real-time operational diagnostics and recent feedback** (not 30d archival analytics). Default `--since` (`<N>m|<N>h|<N>d|ISO`) to **last few hours–24h** or **`T₀_effective`** (deploy cutover timestamp + new `appRevision`, never raw `git commit` time, to avoid CI build lag and pre-fix stragglers), expanding gradually only if sparse or to cover expected recurrence / the last active traffic peak — never defaulting to 14d/30d. Strictly separate pre- vs post-`T₀_effective` occurrences instead of pulling multi-day averages.

Short-window honesty (2–3h / 7–8h post-fix):
- **Diurnal / workday traffic comparability**: School/production traffic (`ai.rdfz.cn`, `boxue.openplays.cn`) is strongly diurnal and workday-driven — never compare an overnight/weekend trough (e.g. 22:00–06:00) against a workday school peak; align Before/After baselines to comparable time-of-day/traffic.
- **Pulse / low-frequency paths**: For pulse operations (e.g. grading exams where 2–8h may have 0 live exams), verify immediately via offline benchmarks/replay (`grading-lab`) and evaluate live prod by **event count** rather than wall-clock hours.
- **Intermittent bugs**: Report `Xh` zero-recurrence honestly against prior frequency (e.g. `"0 recurrences in 7h post-deploy on <appRevision>; prior rate ~Y/day"`).

Explicit domain recovery windows (e.g. 7-day affected exam `rid` unblocking after a grading hotfix) are **narrow operational recovery runbook gates**, not general live-data query defaults.

`--owner` accepts `me`, `none`, `any`, `claimed`, an agent ID (`agent:classifier`), or a ref URI (`conversation://...`). `--code` supports trailing `*` prefix matching. Drill down into logs/DB/NAS via `drilldownHints` **only** when `samples[].metadata` is insufficient.

## 3. Report Product Issues (`reloop report`)

```bash
reloop report --kind <runtime_bug|agent_quality|capability_gap|user_feedback> \
  --domain <domain> --area <area> --code <code> --title "<title>" \
  [--summary "<text>"] [--severity <low|medium|high>] [--source <agent|runtime|user>] \
  [--fingerprint "<fp>"] [--event-key "<key>"] [--ref key=value] [--meta key=value] \
  [--meta-json '<json>'] [--rev <sha>] [--project <name>]
```

- Defaults `--source` to `"agent"`; prints `{ ok, id, fingerprint, created, reopened, item }`.
- Rejects `kind: "meta_feedback"` — use `reloop meta` for host/SDK telemetry feedback.
- Server-side `POST /issues` redacts secrets/PII across `title`, `summary`, `refs`, and `metadata`, and defaults the fingerprint to low-cardinality `${domain}:${area}:${kind}:${code}`.

## 4. Triage, Claim, Sync & Resolve

```bash
# Route to an owning agent conversation (auto-promotes open -> triaged)
reloop set <id> --assign agent:<owner> --label "<Display Name>" --ref "conversation://<conv-id>" --note "<root-cause handoff>"

# Clear assignment or claim work as the owning agent
reloop set <id> --assign none
reloop set <id> --claim --note "Investigating"

# Lifecycle closure (revision-aware auto-reopen; pass "" to clear commit/fix-repo/rev)
reloop set <id> --status triaged --commit <sha> --fix-repo <repo> --note "Fixed locally; awaiting deploy"
reloop set <id> --status resolved --commit <sha> --fix-repo <repo> --rev <deployed-sha> --note "Deployed and verified"

# Automated multi-repo git/deploy sync (driven by `Reloop-Fixes: <id>` commit trailers)
reloop sync --push [--range <base..head>] [--repo <name>] [--force] [--dry-run]
reloop sync --deploy [<rev>] [--depth 50] [--repo <name>] [--dry-run]
```

- `--repo` defaults to `.reloop.json` `repo`, then the git repository directory basename. `sync --push` records `fixRepo` alongside `fixCommit` (and backfills missing `fixRepo` when `fixCommit` matches).
- Feature branches are skipped by `reloop sync --push` unless `--force` or `--range` is passed; `POST /deploy` resolves explicit `Reloop-Fixes` matches (stamping `repo` onto `fixRepo`) and only resolves existing `fixCommit` prefix matches when `!input.repo || !doc.fixRepo || doc.fixRepo === input.repo` so satellite repo fixes are never closed prematurely by another repo's deploy.
- Pre-fix straggler events carrying an older `appRevision` do not falsely reopen; genuine recurrences on the new revision reopen automatically (clearing `claimedAt`, `fixCommit`, `fixRepo`, `resolvedRevision`, and `resolutionNote` while keeping `assignee`).
- Agents cannot mark `protectedKinds` (e.g. `user_feedback`) as `ignored` (`403`).
- Retention is automatic via `expiresAt` (`resolved` 30d, closed `meta_feedback` 14d, `ignored` business issues 30d after `lastSeenAt`) — these are **infrastructure storage TTL policies**, strictly decoupled from Agent diagnostic lookup windows (hours–24h / `T₀_effective`).

## 5. Meta-Reflection (`reloop meta`)

```bash
reloop meta --scope host --action add_fields --target <code> --field <field> --title "<title>" --summary "<why; confirm no PII>"
reloop meta --scope host --action drop_fields|tune_threshold|merge_fingerprint|mute_noise --target <code> --title "<title>" --summary "<evidence>"
reloop meta --scope sdk --action sdk_feature|sdk_simplify --title "<title>" --summary "<evidence>"
```

Check `subtractionSignals` in `reloop status` (`noisyIgnored`, `frequentlyTruncated`, `staleOpen`, `unusedDomains`, `unusedAreas`). Never include secrets, tokens, or PII. `--target` accepts a 24-hex issue ID or an issue code.
