---
name: reloop
description: Query live production issues, triage/assign/claim across agent conversations, sync git/deploy lifecycle via `Reloop-Fixes:` trailers, and run the 3-loop self-evolving meta-feedback workflow (product issues, host telemetry optimization, and SDK evolution) using the 6-command `reloop` CLI. Activate whenever investigating live/production bugs, checking assigned issues, closing fixed issues after deployment, auditing noisy/missing telemetry, or sweeping cross-project `sdk` meta-feedback.
---

# Reloop — Three-Loop Production Issue & Telemetry Workflow

6 orthogonal commands connect local AI engineering directly to live host issue stores:

1. **Loop 1 (Product issues)**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`
2. **Loop 2 (Host telemetry meta-feedback)**: `meta_feedback` with `--scope host`
3. **Loop 3 (SDK evolution meta-feedback)**: `meta_feedback` with `--scope sdk` (stored in each host's online DB; swept with `--all`)

## 1. Standard 5-Step Agent SOP

1. **Check before acting**: Inspect `reloop show <id>` + recent commits to rule out noise (user preconditions / 4xx) or already-fixed issues.
2. **Claim ownership**: Run `reloop set <id> --claim --note "Investigating"` so sibling agents and the admin UI see `处理中`.
3. **Fix with trailer**: Include `Reloop-Fixes: <id>` in your commit message footer. On `main` push, `reloop sync --push` marks `triaged + fixCommit` (`已修待上线`); after production deploy, `reloop sync --deploy` marks `resolved + resolvedRevision`.
4. **Unblock live affected objects**: Fixing code only prevents future failures. After deploy, if `samples[].refs` point to live stuck objects (e.g. `opusId`), inspect their live state: never overwrite subsequent user edits; if still stuck and safely recoverable via an idempotent zero-overwrite path, recover and verify before closing; otherwise pause and hand the admin a ready-to-confirm recovery plan.
5. **Meta-reflect**: If telemetry was missing, truncated, or noisy — or the SDK got in your way — submit a concise `reloop meta` note without secrets or PII.

## 2. Inspect & Filter

```bash
reloop status --schema                          # Counts (incl. fixedPendingDeploy), subtractionSignals, taxonomy, refs, drilldownHints
reloop status --all                             # Configured projects + cross-project summaries
reloop list --owner none                        # Unassigned queue (for triage agents)
reloop list --owner me                          # Assigned to current $ANTIGRAVITY_CONVERSATION_ID
reloop list --code "grading.agent.*" --sort count
reloop list --ref opusId=<id> --since 7d
reloop list --all --scope sdk                   # Cross-project SDK evolution sweep
reloop show <id>
```

`--owner` accepts `me`, `none`, `any`, `claimed`, an agent ID (`agent:grading-identity`), or a ref URI (`conversation://...`). `--code` supports trailing `*` prefix matching. Drill down into logs/DB/NAS via `drilldownHints` **only** when `samples[].metadata` is insufficient.

## 3. Triage, Claim, Sync & Resolve

```bash
# Route to an owning agent conversation (auto-promotes open -> triaged)
reloop set <id> --assign agent:<owner> --label "<Display Name>" --ref "conversation://<conv-id>" --note "<root-cause handoff>"

# Clear assignment or claim work as the owning agent
reloop set <id> --assign none
reloop set <id> --claim --note "Investigating"

# Lifecycle closure (revision-aware auto-reopen)
reloop set <id> --status triaged --commit <sha> --note "Fixed locally; awaiting deploy"
reloop set <id> --status resolved --commit <sha> --rev <deployed-sha> --note "Deployed and verified"

# Automated git/deploy sync (driven by `Reloop-Fixes: <id>` commit trailers)
reloop sync --push [--range <base..head>] [--dry-run]
reloop sync --deploy [<rev>] [--depth 50] [--dry-run]
```

- Feature branches are skipped by `reloop sync --push` unless `--force` or `--range` is passed; `POST /deploy` only resolves `fixCommit` matches that exist in the deployed commit ancestry.
- Pre-fix straggler events carrying an older `appRevision` do not falsely reopen; genuine recurrences on the new revision reopen automatically (clearing `claimedAt` while keeping `assignee`).
- Agents cannot mark `protectedKinds` (e.g. `user_feedback`) as `ignored` (`403`).
- Retention is automatic via `expiresAt`: `resolved` 30d, closed `meta_feedback` 14d, `ignored` business issues 30d after `lastSeenAt`.

## 4. Meta-Reflection (`reloop meta`)

```bash
reloop meta --scope host --action add_fields --target <code> --field <field> --title "<title>" --summary "<why; confirm no PII>"
reloop meta --scope host --action drop_fields|tune_threshold|merge_fingerprint|mute_noise --target <code> --title "<title>" --summary "<evidence>"
reloop meta --scope sdk --action sdk_feature|sdk_simplify --title "<title>" --summary "<evidence>"
```

Check `subtractionSignals` in `reloop status` (`noisyIgnored`, `frequentlyTruncated`, `staleOpen`, `unusedDomains`, `unusedAreas`). Never include secrets, tokens, or PII. `--target` accepts a 24-hex issue ID or an issue code.
