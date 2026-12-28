# Contract Changelog · `reloop`

> Tracks externally visible contract evolution (`Additive` | `Deprecate` | `Breaking`) by git `date/rev`. Zero runtime wire version numbers. Newest first. Zero product names.

| Date / Rev | Type | Affected Anchor | Migration & Retirement Gate |
| :--- | :--- | :--- | :--- |
| `2026-12-28` / `initial-docs` | `Additive` | `skills/reloop/SKILL.md` neutrality cleanup & `docs/CONTRACT.md` added | Replaced product-specific illustrative CLI examples (`resourceId`, `agent.*`, `agent:classifier`). |
| `2026-12-28` / `d6d175c` | `Additive` | `src/core/sanitize.ts` generic credential/URI/JWT/query/KV/email redaction + `GOLDEN_REDACTION_VECTORS` / `NEGATIVE_PRESERVATION_VECTORS` | Align downstream reporters against golden vectors; core param purity follow-up removes any host-specific query params into `extraSecretParams`. |
