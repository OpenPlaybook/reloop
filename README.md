# `@openplaybook/reloop`

Zero-runtime-dependency, headless TypeScript SDK for self-evolving issue tracking, telemetry feedback, and multi-agent iteration across applications.

## Three Loops, One Primitive

- **Loop 1 — Product Issues**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`.
- **Loop 2 — Host Telemetry Meta-Feedback**: `meta_feedback` (`scope: "host"`) for missing fields, truncation bloat, noisy thresholds, taxonomy drift, or fragmented/over-merged fingerprints.
- **Loop 3 — SDK Evolution Meta-Feedback**: `meta_feedback` (`scope: "sdk"`) stored inside each host's online DB (zero single-machine dependency) and swept across all projects with `reloop list --all --scope sdk`.

## Subpath Exports

- `@openplaybook/reloop` — Core engine (`createReloop`), types, retention & sanitization helpers.
- `@openplaybook/reloop/mongo` — Structural MongoDB adapter (zero Mongoose dependency; native TTL index on `expiresAt`).
- `@openplaybook/reloop/sqlite` — Node `node:sqlite` adapter with throttled lazy expiration pruning.
- `@openplaybook/reloop/memory` — In-memory adapter for unit tests.
- `@openplaybook/reloop/http` — Framework-agnostic HMAC-signed `(Request, subpath) => Response` handler.

## 7-Command CLI

```bash
reloop status [--schema] [--all]
reloop list [--owner me|none|any|claimed|<id>|<ref>] [--code <exact|prefix*>] [--fix-repo <name>] [--all --scope sdk]
reloop show <id>
reloop set <id> [--status <s>] [--assign <id|none> --label <name> --ref <uri>] [--claim] [--commit <sha>] [--fix-repo <name>] [--rev <sha>] [--note <text>]
reloop report --kind <runtime_bug|agent_quality|capability_gap|user_feedback> --domain <d> --area <a> --code <code> --title "<title>" [--summary <s>] [--severity <low|medium|high>] [--source <agent|runtime|user>] [--fingerprint <fp>] [--event-key <key>] [--ref k=v] [--meta k=v] [--meta-json '<json>'] [--rev <sha>]
reloop meta --scope <host|sdk> --action <action> --title <t> [--summary <s>] [--target <code|issueId>] [--field <name>]
reloop sync --push [--range <base..head>] [--repo <name>] [--dry-run] | --deploy [<rev>] [--depth 50] [--repo <name>] [--dry-run]
```

Output is pretty-printed automatically on interactive TTYs and compact JSON when piped. Register projects in `~/.config/reloop/projects.json` and place a non-secret `.reloop.json` at the root of each host repository.

## Contracts & Architecture

- External observability contract: [`docs/CONTRACT.md`](./docs/CONTRACT.md)
- Contract evolution log: [`CONTRACT_CHANGELOG.md`](./CONTRACT_CHANGELOG.md)
- Org 5-layer constitution: `../architecture/5-layer-architecture.md`
