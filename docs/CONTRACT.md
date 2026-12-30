# Reloop Contract (Cross-Cutting Observability)

> **Scope**: External contract of `@openplaybook/reloop` (library exports, storage adapters, HTTP handler, CLI, and sanitization contract).
> **Product-Agnostic Rule**: Zero product names, zero business IDs, zero consumer lists. Evolve via Expand → Migrate → Contract ([`CONTRACT_CHANGELOG.md`](../CONTRACT_CHANGELOG.md)).

---

## 1. Tier 1 · Canonical Machine Truth (Code SSOT — Do Not Duplicate Here)

| Surface | Canonical Source |
| :--- | :--- |
| Package subpath exports (`.`, `./mongo`, `./sqlite`, `./memory`, `./http`) & `bin.reloop` | `package.json`, `src/index.ts`, `src/adapters/{mongo,sqlite,memory}.ts`, `src/http/index.ts` |
| Core engine, `IssueStore` contract, retention & revision-aware reopen state machine | `src/core/{engine,types,retention}.ts` |
| Storage adapters (incl. 7 Mongo indexes) & HTTP HMAC v1 protocol (`buildSignaturePayload`, `signReloopRequest`) | `src/adapters/{mongo,sqlite,memory}.ts`, `src/http/{auth,handler}.ts` |
| Secret/URI/JWT/query/KV/email redaction (`redactSecrets`, `clipString`, `sanitizeMetadata`, `RedactSecretsOptions`) | `src/core/sanitize.ts` |
| Golden redaction & negative-preservation test vectors (`GOLDEN_REDACTION_VECTORS`, `NEGATIVE_PRESERVATION_VECTORS`) | `src/sanitize.test.ts` |
| 7-command CLI (`status`, `list`, `show`, `set`, `report`, `meta`, `sync`), `Reloop-Fixes` trailer parser (`extractFixTrailersFromLog`) & config loader (`resolveRepoName`) | `src/core/trailers.ts`, `src/cli/{index,config}.ts`, `README.md` |
| Build hygiene & CI (`tsconfig.build.json` excluding `*.test.ts` from `dist/`) | `tsconfig.build.json`, `.github/workflows/ci.yml` |
| Agent operational workflow SOP | `skills/reloop/SKILL.md` |

---

## 2. Tier 2 · Architectural Invariants (`MUST` / `MUST NOT`)

### Sanitization, PII & Cardinality
- **Shared golden redaction contract**: Every ingested/exported issue title, summary, sample, actor label, ref label, and metadata field **MUST** pass through `redactSecrets` / `sanitizeMetadata` matching `GOLDEN_REDACTION_VECTORS` (without corrupting legitimate prose tested by `NEGATIVE_PRESERVATION_VECTORS`). The unified redaction contract uses canonical lowercase `[redacted]` (idempotent against both `[redacted]` and `[REDACTED]`), defaults to secret-param-only URL query redaction with optional `stripAllUrlQueries?: boolean`, and processes `extraSecretParams?: readonly string[]` longest-first while preserving `#frag` boundaries in unquoted query values.
- **Zero PII / secrets**: Tokens, private keys, full database URIs, JWTs, signed query strings, emails, and end-user names **MUST NOT** be stored in issue records or emitted via CLI/HTTP responses.
- **Low-cardinality fingerprints**: Fingerprints **MUST** stay bounded (e.g., `${domain}:${area}:${kind}:${code}`, optional low-card `provider`). Never embed high-cardinality execution/tenant/revision/trace IDs (`runId`, workspace ID, spec revision, `traceId`) in fingerprints.
- **Bounded sample retention**: Keep sample arrays capped and unindexed on high-cardinality subfields so hot error storms cannot cause unbounded document growth or index bloat.

### Ownership & Failure Boundaries
- **Pull-based infra integration**: Lower infrastructure services (control planes, gateways) **MUST NOT** import `@openplaybook/reloop` directly. Product hosts pull infra alerts via `/v1/admin/alerts?since=<cursor>` and ingest them idempotently using stable `eventKey` deduplication.
- **Only real defects enter `runtime_bug`**: Expected `4xx`, auth rejection, client disconnects/`AbortError`/`499`/`503` maintenance, and user-input errors **MUST NOT** be reported as `runtime_bug`.
- **Non-blocking & visible reporter failure**: Product 5xx hooks coalesce per-fingerprint in memory with a bounded ring buffer and enqueue non-blockingly; failures inside issue reporting itself log cleanly to `stderr` rather than recursively failing requests.
- **Product-agnostic package & skill**: Neither `src/`, core redaction lists, nor packaged `skills/reloop/SKILL.md` (shipped in npm `files`) may contain product-specific domain names, param names, or example issue codes. Hosts inject product-specific secret param names via `extraSecretParams?: readonly string[]` (`RedactSecretsOptions` / `ReloopConfig`) rather than hardcoding them inside `src/core/sanitize.ts`.
- **Retention & patch semantics**: `retention` `days=0` means immediate expiry. `PATCH /issues/:id` clears `fixCommit` / `fixRepo` / `resolvedRevision` when passed `null` and rejects empty/whitespace patches with `invalid_patch`.
- **Orthogonal `report` verb**: `reloop report` targets `POST /issues` for product issues (`runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`), defaults `--source` to `"agent"`, enforces server-side redaction and low-cardinality default fingerprint `${domain}:${area}:${kind}:${code}`, and rejects `kind: "meta_feedback"` (use `reloop meta`). `POST /issues` rejects non-empty invalid `source` values with `400 invalid_source`.
- **Multi-repo fix closure (`fixRepo` / `POST /deploy.repo`)**: Unresolved issues record optional `fixRepo` alongside `fixCommit`; `TriageLogEntry` and `ReloopMarkDeployedResult` record optional `repo`. Reopen clears `fixRepo` alongside `fixCommit`, `resolvedRevision`, and `resolutionNote`. During `POST /deploy`, explicit `fixes[id]` validated against `commits` resolve the issue and stamp `repo` onto `fixRepo` when supplied; existing `doc.fixCommit` prefix matches resolve **only** when `!input.repo || !doc.fixRepo || doc.fixRepo === input.repo` (preventing accidental cross-repo closure while keeping backwards compatibility). `POST /deploy` rejects invalid non-string or blank `repo` with `400 invalid_payload`. `GET /issues?fixRepo=<name>` / `reloop list --fix-repo <name>` filter by `fixRepo`. CLI `resolveRepoName` resolves `--repo` > `.reloop.json` `repo` > `basename(git --show-toplevel)`.
- **Pre-reopen fix commit suppression (`preFixCommits`)**: Auto-reopen and manual reopen (`resolved` → non-`resolved`) append any prior `fixCommit` (≥7 chars) into internal `preFixCommits` (deduplicated with prefix-to-longer-SHA upgrade, capped at 20, retained across reopen cycles, omitted from `PublicIssueItem`). `POST /deploy` (`markDeployed`) suppresses both `fixes[id]` trailers and `doc.fixCommit` matches that share a case-insensitive ≥7-char prefix with any entry in `preFixCommits`. Legacy rows lacking `preFixCommits` normalize to `[]`.

### Evolution
- Zero wire version numbers in stored issue records or HTTP payloads. Use `CONTRACT_CHANGELOG.md` and Expand → Migrate → Contract for breaking changes to exports, CLI flags, HTTP shapes, or golden redaction vectors.

---

## 3. Tier 3 · Design Rationale & Trade-Offs (`Prefer` / `Trade-off`)

- **Why ship adapters as subpath exports (`./mongo`, `./sqlite`, `./memory`, `./http`)?** Hosts pay only for the storage driver they use and share identical retention, dedup, and sanitization logic across services and local tests.
- **Why golden redaction vectors + negative-preservation vectors?** Over-aggressive regexes silently destroy diagnostic context; dual vector suites prevent both secret leaks and blind over-redaction when tuning patterns.
- **Why keep `reloop` CLI to 7 verbs (`status`, `list`, `show`, `set`, `report`, `meta`, `sync`)?** Small stable surface separates product issue reporting (`report`), telemetry/SDK meta-feedback (`meta`), triage (`list`/`show`/`set`), and git/deploy closure (`sync`) without overlapping responsibilities.
