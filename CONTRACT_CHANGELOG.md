# Contract Changelog · `reloop`

> Tracks externally visible contract evolution (`Additive` | `Deprecate` | `Breaking`) by git `date/rev`. Zero runtime wire version numbers. Newest first. Zero product names.

| Date / Rev | Type | Affected Anchor | Migration & Retirement Gate |
| :--- | :--- | :--- | :--- |
| `2026-12-28` | `Additive` | Unified sanitize contract (`RedactSecretsOptions.stripAllUrlQueries`, `readonly string[]` `extraSecretParams` longest-first & `#frag` boundary, `[redacted]`/`[REDACTED]` idempotency) & `.agents/sisyphus.json` | Downstream consumers keep secret-param-only URL redaction by default, may opt into `stripAllUrlQueries: true`, and gain Sisyphus worktree/merge-gate config. |
| `2026-12-28` / `edf9961` | `Additive` | CLI `--json` boolean flag & `.github/workflows/ci.yml` | Keeps machine-readable CLI output explicit alongside TTY auto-detection; runs package CI. |
| `2026-12-28` / `7494a13` | `Breaking` | Removed host-specific secret param name from `src/core/sanitize.ts`; `PATCH /issues/:id` clears `fixCommit`/`resolvedRevision` with `null` & rejects empty/whitespace (`invalid_patch`); retention `days=0` expires immediately | Hosts needing custom secret query params pass `extraSecretParams?: string[]` via `RedactSecretsOptions` / `ReloopConfig`. |
| `2026-12-28` / `7494a13` | `Additive` | Exported `extractFixTrailersFromLog` (`.`, `src/core/trailers.ts`) and `buildSignaturePayload` / `signReloopRequest` (`./http`); `tsconfig.build.json` excludes `*.test.ts` from `dist/` | Downstream deploy/sync scripts may import shared trailer & HMAC helpers instead of duplicating them. |
| `2026-12-28` / `2f972bf` | `Additive` | `skills/reloop/SKILL.md` neutrality cleanup & `docs/CONTRACT.md` added | Replaced product-specific illustrative CLI examples (`resourceId`, `agent.*`, `agent:classifier`). |
| `2026-12-28` / `d6d175c` | `Additive` | `src/core/sanitize.ts` generic credential/URI/JWT/query/KV/email redaction + `GOLDEN_REDACTION_VECTORS` / `NEGATIVE_PRESERVATION_VECTORS` | Align downstream reporters against golden vectors; core param purity follow-up removes any host-specific query params into `extraSecretParams`. |
