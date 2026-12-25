---
name: reloop
description: Query live production issues, manage triage/resolution lifecycles, and run the 3-loop self-evolving meta-feedback workflow (product issues, host telemetry optimization, and SDK evolution) using the `reloop` CLI. Activate whenever investigating live/production bugs, checking reported issues or feedback for a module, closing fixed issues after deployment, auditing noisy/missing telemetry, or sweeping cross-project `sdk` meta-feedback.
---

# Reloop — Three-Loop Production Issue & Telemetry Workflow

`reloop` connects local AI engineering directly to live host issue stores via a self-describing HMAC-signed API. Use it to keep all three loops converging without duplicating tooling:

1. **Loop 1 (Product issues)**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`
2. **Loop 2 (Host instrumentation meta-feedback)**: `meta_feedback` with `--scope host`
3. **Loop 3 (SDK self-evolution meta-feedback)**: `meta_feedback` with `--scope sdk` (stored in each host's online DB; swept cross-project with `--all`)

## 1. Discover Before Deep-Diving

Inside any repo with `.reloop.json` (or with `--project <name>`):

```bash
reloop schema     # Learn host domains, areas, searchable refs, protectedKinds, currentRevision & drilldownHints
reloop summary    # See counts, top recent/frequent issues, and built-in subtractionSignals
```

Then narrow down cleanly:

```bash
reloop list --kind runtime_bug --domain grading --sort count
reloop list --ref opusId=<id> --since 7d
reloop show <id>
```

Drill down into logs/DB/NAS via the host's `drilldownHints` **only** when `samples[].metadata` is insufficient to diagnose the root cause.

## 2. Lifecycle & Revision-Aware Resolution

- **Fix written locally (not yet deployed)**: mark `triaged` with `--commit <sha>`.
  ```bash
  reloop update <id> --status triaged --commit <short-sha> --note "Fixed locally; awaiting deploy"
  ```
- **After deploy completes & `reloop schema` shows the new `currentRevision`**: mark `resolved` with `--revision <deployed-sha>`.
  ```bash
  reloop update <id> --status resolved --commit <short-sha> --revision <deployed-sha> --note "Deployed and verified"
  ```
- Pre-fix straggler events carrying an older `appRevision` will NOT falsely reopen a resolved issue; genuine recurrences on the new revision automatically reopen.
- Never attempt to mark `protectedKinds` (e.g. `user_feedback`) as `ignored` — the API rejects it with HTTP `403`.
- Retention is automatic: `resolved` expires after 30d, closed `meta_feedback` after 14d, and `ignored` business issues expire 30d after their last occurrence (`lastSeenAt`).

## 3. Mandatory 10-Second Meta-Reflection (Loop 2 & Loop 3)

After finishing an investigation, check objectively whether the telemetry or framework itself needs tightening:

- **Forced to drill down for a non-PII diagnostic field?**
  ```bash
  reloop meta --scope host --action add_fields --target-code <code> --field <fieldName> \
    --title "<concise Chinese/English title>" --summary "<why needed; confirm no PII>"
  ```
- **Redundant/oversized field causing truncation, noisy threshold, or bad grouping?**
  Check `subtractionSignals` in `reloop summary` (`noisyIgnored`, `frequentlyTruncated`, `staleOpen`, `unusedDomains`, `unusedAreas`).
  Prefer pairing every `add_fields` proposal with a `drop_fields` check so metadata stays lean.
  Actions: `add_fields`, `drop_fields`, `tune_threshold`, `adjust_taxonomy`, `split_fingerprint`, `merge_fingerprint`, `mute_noise`.
- **Friction, missing filter, or unnecessary complexity in `@openplaybook/reloop` / CLI / Skill?**
  ```bash
  reloop meta --scope sdk --action sdk_feature|sdk_simplify --title "<title>" --summary "<evidence>"
  ```
- **Do not spam**: deterministic fingerprints aggregate duplicates automatically, so repeated pain naturally climbs to the top by `occurrenceCount`. Never include secrets, tokens, or PII in summaries or metadata.

## 4. Multi-Agent Triage, Assignment & Claiming

Keep core statuses minimal (`open`, `triaged`, `resolved`, `ignored`) and route work across parallel agent conversations using `assignee`:

- **Triage agent**: check `reloop list --unassigned`, inspect root causes, then route owned issues without modifying another agent's code:
  ```bash
  reloop assign <id> --to agent:<owner> --label "<Human-readable agent name>" \
    --ref "conversation://<conv-id>" --note "<concise root-cause handoff>"
  ```
  Leave unowned items `triaged` with no assignee (`--status triaged --note "..."`) for human dispatch.
- **Owner agent**: find your queue and claim when starting work:
  ```bash
  reloop list --assignee agent:<owner> --status unresolved
  reloop list --assignee-ref "conversation://$ANTIGRAVITY_CONVERSATION_ID"
  reloop claim <id> --note "Investigating"
  ```
  After fixing and deploying, close with `reloop update <id> --status resolved --commit <sha> --revision <deployed-sha>`.

## 5. Cross-Project SDK Evolution Sweep

When working in the `reloop` repository or reviewing system-wide ergonomics:

```bash
reloop list --all --scope sdk --status unresolved
```
