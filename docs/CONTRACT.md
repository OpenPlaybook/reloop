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
| 6-command CLI (`status`, `list`, `show`, `set`, `meta`, `sync`), `Reloop-Fixes` trailer parser (`extractFixTrailersFromLog`) & config loader | `src/core/trailers.ts`, `src/cli/{index,config}.ts`, `README.md` |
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
- **Retention & patch semantics**: `retention` `days=0` means immediate expiry. `PATCH /issues/:id` clears `fixCommit` / `resolvedRevision` when passed `null` and rejects empty/whitespace patches with `invalid_patch`.

### Evolution
- Zero wire version numbers in stored issue records or HTTP payloads. Use `CONTRACT_CHANGELOG.md` and Expand → Migrate → Contract for breaking changes to exports, CLI flags, HTTP shapes, or golden redaction vectors.

---

## 3. Tier 3 · Design Rationale & Trade-Offs (`Prefer` / `Trade-off`)

- **Why ship adapters as subpath exports (`./mongo`, `./sqlite`, `./memory`, `./http`)?** Hosts pay only for the storage driver they use and share identical retention, dedup, and sanitization logic across services and local tests.
- **Why golden redaction vectors + negative-preservation vectors?** Over-aggressive regexes silently destroy diagnostic context; dual vector suites prevent both secret leaks and blind over-redaction when tuning patterns.
- **Why keep `reloop` CLI to 6 verbs (`status`, `list`, `show`, `set`, `meta`, `sync`)?** Small stable surface minimizes agent prompt overhead and keeps automated triage scripts predictable.
