---
name: reloop
description: Query live production issues, triage/assign/claim across agent conversations, and run the 3-loop self-evolving meta-feedback workflow (product issues, host telemetry optimization, and SDK evolution) using the 5-command `reloop` CLI. Activate whenever investigating live/production bugs, checking assigned issues, closing fixed issues after deployment, auditing noisy/missing telemetry, or sweeping cross-project `sdk` meta-feedback.
---

# Reloop — Three-Loop Production Issue & Telemetry Workflow

5 orthogonal commands connect local AI engineering directly to live host issue stores:

1. **Loop 1 (Product issues)**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`
2. **Loop 2 (Host telemetry meta-feedback)**: `meta_feedback` with `--scope host`
3. **Loop 3 (SDK evolution meta-feedback)**: `meta_feedback` with `--scope sdk` (stored in each host's online DB; swept with `--all`)

## 1. Inspect & Filter

```bash
reloop status --schema                          # Counts, subtractionSignals, revision, taxonomy, refs, drilldownHints
reloop status --all                             # Configured projects + cross-project summaries
reloop list --owner none                        # Unassigned queue (for triage agents)
reloop list --owner me                          # Assigned to current $ANTIGRAVITY_CONVERSATION_ID
reloop list --code "grading.agent.*" --sort count
reloop list --ref opusId=<id> --since 7d
reloop list --all --scope sdk                   # Cross-project SDK evolution sweep
reloop show <id>
```

`--owner` accepts `me`, `none`, `any`, `claimed`, an agent ID (`agent:grading-identity`), or a ref URI (`conversation://...`). `--code` supports trailing `*` prefix matching. Drill down into logs/DB/NAS via `drilldownHints` **only** when `samples[].metadata` is insufficient.

## 2. Triage, Claim & Resolve (`reloop set`)

All mutations go through `reloop set <id>`:

```bash
# Route to an owning agent conversation (auto-promotes open -> triaged)
reloop set <id> --assign agent:<owner> --label "<Display Name>" --ref "conversation://<conv-id>" --note "<root-cause handoff>"

# Clear assignment or claim work as the owning agent
reloop set <id> --assign none
reloop set <id> --claim --note "Investigating"

# Lifecycle closure (revision-aware auto-reopen)
reloop set <id> --status triaged --commit <sha> --note "Fixed locally; awaiting deploy"
reloop set <id> --status resolved --commit <sha> --rev <deployed-sha> --note "Deployed and verified"
```

- Pre-fix straggler events carrying an older `appRevision` do not falsely reopen; genuine recurrences on the new revision reopen automatically (clearing `claimedAt` while keeping `assignee`).
- Agents cannot mark `protectedKinds` (e.g. `user_feedback`) as `ignored` (`403`).
- Retention is automatic via `expiresAt`: `resolved` 30d, closed `meta_feedback` 14d, `ignored` business issues 30d after `lastSeenAt`.

## 3. Meta-Reflection (`reloop meta`)

After every investigation, check objectively whether telemetry or the SDK itself needs tightening:

```bash
reloop meta --scope host --action add_fields --target <code> --field <field> --title "<title>" --summary "<why; confirm no PII>"
reloop meta --scope host --action drop_fields|tune_threshold|merge_fingerprint|mute_noise --target <code> --title "<title>" --summary "<evidence>"
reloop meta --scope sdk --action sdk_feature|sdk_simplify --title "<title>" --summary "<evidence>"
```

Check `subtractionSignals` in `reloop status` (`noisyIgnored`, `frequentlyTruncated`, `staleOpen`, `unusedDomains`, `unusedAreas`). Never include secrets, tokens, or PII. `--target` accepts a 24-hex issue ID or an issue code.
