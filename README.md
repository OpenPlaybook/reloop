# `@openplaybook/reloop`

Zero-runtime-dependency, headless TypeScript SDK for self-evolving issue tracking, telemetry feedback, and agent-driven iteration across multiple applications.

## Three Loops, One Primitive

- **Loop 1 — Product Issues**: `runtime_bug`, `agent_quality`, `capability_gap`, `user_feedback`.
- **Loop 2 — Host Telemetry Meta-Feedback**: `meta_feedback` (`scope: "host"`) for missing fields, truncation bloat, noisy thresholds, taxonomy drift, or fragmented/over-merged fingerprints.
- **Loop 3 — SDK Evolution Meta-Feedback**: `meta_feedback` (`scope: "sdk"`) stored right inside each host's online DB (zero single-machine dependency) and swept across all projects with `reloop list --all --scope sdk`.

## Subpath Exports

- `@openplaybook/reloop` — Core engine (`createReloop`), types, retention & sanitization helpers.
- `@openplaybook/reloop/mongo` — Structural MongoDB adapter (zero Mongoose dependency; native TTL index on `expiresAt`).
- `@openplaybook/reloop/sqlite` — Node `node:sqlite` adapter with throttled lazy expiration pruning.
- `@openplaybook/reloop/memory` — In-memory adapter for unit tests.
- `@openplaybook/reloop/http` — Framework-agnostic HMAC-signed `(Request, subpath) => Response` handler.

## Quick Start

```ts
import { createReloop } from "@openplaybook/reloop";
import { createMongoStore } from "@openplaybook/reloop/mongo";
import { createReloopHttpHandler } from "@openplaybook/reloop/http";

export const reloop = createReloop({
  store: createMongoStore({ getCollection: () => db.collection("issues") }),
  taxonomy: {
    domains: { app: "Application", platform: "Platform" },
    areas: { api: "API", telemetry: "Telemetry" },
  },
  refs: { userId: { label: "User" }, jobId: { label: "Job" } },
  getRevision: () => process.env.APP_REVISION,
  policy: { protectedKinds: ["user_feedback"] },
});

export const handleReloop = createReloopHttpHandler({
  reloop,
  getSecret: () => process.env.RELOOP_AGENT_SECRET,
});
```

## CLI & Agent Skill

```bash
reloop schema
reloop summary
reloop list --kind runtime_bug --sort count
reloop list --all --scope sdk
reloop show <id>
reloop update <id> --status resolved --commit abc1234 --revision abc1234 --note "Deployed"
reloop meta --scope host --action add_fields --target-code app.api.timeout --field upstream --title "Capture upstream" --summary "Needed to triage timeouts"
```

Register projects in `~/.config/reloop/projects.json` and place a non-secret `.reloop.json` at the root of each host repository.
