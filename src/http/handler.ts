import type { ReloopInstance } from "../core/engine.js";
import {
  META_ACTIONS,
  META_SCOPES,
  RELOOP_ASSIGNMENT_FILTERS,
  RELOOP_KINDS,
  RELOOP_SEVERITIES,
  RELOOP_SORTS,
  RELOOP_SOURCES,
  RELOOP_STATUSES,
  RELOOP_STATUS_FILTERS,
  ReloopError,
  type IssueAssignmentFilter,
  type IssueKind,
  type IssueSeverity,
  type IssueSort,
  type IssueSource,
  type IssueStatus,
  type IssueStatusFilter,
  type MetaAction,
  type MetaScope,
} from "../core/types.js";
import {
  RELOOP_ACTOR_HEADER,
  RELOOP_SIG_HEADER,
  RELOOP_TS_HEADER,
  verifyReloopRequest,
} from "./auth.js";

const NO_STORE = { "cache-control": "no-store, max-age=0" } as const;
const MAX_BODY_BYTES = 128 * 1024;

export type ReloopAuditEvent = {
  action: "create" | "meta" | "update";
  actor: string;
  targetId: string;
  request: Request;
  metadata?: Record<string, unknown>;
};

export type ReloopHttpHandlerOptions<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
> = {
  reloop: ReloopInstance<TDomain, TArea, TRefKey>;
  getSecret: () => string | undefined | null;
  onAudit?: (event: ReloopAuditEvent) => void | Promise<void>;
  maxDriftSeconds?: number;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE },
  });
}

async function readBoundedText(request: Request, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new ReloopError("payload_too_large", 413);
  }
  return Buffer.from(buf).toString("utf8");
}

function asEnum<T extends string>(raw: string | null, allowed: readonly T[]): T | undefined {
  if (!raw) return undefined;
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : undefined;
}

export function createReloopHttpHandler<
  TDomain extends string = string,
  TArea extends string = string,
  TRefKey extends string = string,
>(options: ReloopHttpHandlerOptions<TDomain, TArea, TRefKey>) {
  return async function handleReloopRequest(
    request: Request,
    subpath: string,
  ): Promise<Response> {
    const secret = (options.getSecret() ?? "").trim();
    if (!secret) {
      return json({ ok: false, error: "reloop_not_configured" }, 503);
    }

    const url = new URL(request.url);
    const normalizedPath = `/${subpath.replace(/^\/+|\/+$/g, "")}`;
    const pathAndQuery = `${normalizedPath}${url.search}`;
    const method = request.method.toUpperCase();

    let rawBody = "";
    if (method !== "GET" && method !== "HEAD") {
      try {
        rawBody = await readBoundedText(request);
      } catch (error) {
        if (error instanceof ReloopError) {
          return json({ ok: false, error: error.code }, error.status);
        }
        return json({ ok: false, error: "payload_too_large" }, 413);
      }
    }

    const actorHeader = request.headers.get(RELOOP_ACTOR_HEADER)?.trim() || "";
    const authorized = verifyReloopRequest({
      secret,
      ts: request.headers.get(RELOOP_TS_HEADER),
      sig: request.headers.get(RELOOP_SIG_HEADER),
      method,
      pathAndQuery,
      actor: actorHeader,
      body: rawBody,
      maxDriftSeconds: options.maxDriftSeconds,
    });
    if (!authorized) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }

    const actor = actorHeader || "agent:cli";

    try {
      if (method === "GET" && normalizedPath === "/schema") {
        return json(await options.reloop.getSchema());
      }

      if (method === "GET" && normalizedPath === "/summary") {
        return json(await options.reloop.summary());
      }

      if (method === "GET" && normalizedPath === "/issues") {
        const sp = url.searchParams;
        const refs: Record<string, string> = {};
        for (const [k, v] of sp.entries()) {
          if (k.startsWith("ref.") && v.trim()) {
            refs[k.slice(4)] = v.trim();
          }
        }
        const page = Number.parseInt(sp.get("page") ?? "1", 10);
        const pageSize = Number.parseInt(sp.get("limit") ?? sp.get("pageSize") ?? "30", 10);
        const payload = await options.reloop.list({
          kind: asEnum<IssueKind>(sp.get("kind"), RELOOP_KINDS),
          domain: (sp.get("domain")?.trim() || undefined) as TDomain | "all" | undefined,
          area: sp.get("area")?.trim() || undefined,
          code: sp.get("code")?.trim() || undefined,
          codePrefix: sp.get("codePrefix")?.trim() || undefined,
          fingerprint: sp.get("fingerprint")?.trim() || undefined,
          status: asEnum<IssueStatusFilter>(sp.get("status"), RELOOP_STATUS_FILTERS) ?? "unresolved",
          assignee: sp.get("assignee")?.trim() || undefined,
          assigneeRef: sp.get("assigneeRef")?.trim() || undefined,
          assignment: asEnum<IssueAssignmentFilter>(sp.get("assignment"), RELOOP_ASSIGNMENT_FILTERS),
          source: asEnum<IssueSource>(sp.get("source"), RELOOP_SOURCES),
          metaScope: asEnum<MetaScope>(sp.get("metaScope") ?? sp.get("scope"), META_SCOPES),
          revision: sp.get("revision")?.trim() || undefined,
          fixRepo: sp.get("fixRepo")?.trim() || undefined,
          since: sp.get("since")?.trim() || undefined,
          q: sp.get("q")?.trim().slice(0, 200) || undefined,
          refs: Object.keys(refs).length > 0 ? (refs as Partial<Record<TRefKey, string>>) : undefined,
          sort: asEnum<IssueSort>(sp.get("sort"), RELOOP_SORTS) ?? "recent",
          page: Number.isSafeInteger(page) && page > 0 ? page : 1,
          pageSize: Number.isSafeInteger(pageSize) && pageSize > 0 ? pageSize : 30,
        });
        return json(payload);
      }

      if (method === "POST" && normalizedPath === "/issues") {
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawBody || "{}");
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return json({ ok: false, error: "invalid_json" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return json({ ok: false, error: "invalid_json" }, 400);
        }

        const rawSource = body.source;
        const parsedSource = asEnum<IssueSource>(
          typeof rawSource === "string" ? rawSource : null,
          RELOOP_SOURCES,
        );
        if (
          rawSource !== undefined &&
          rawSource !== null &&
          rawSource !== "" &&
          !parsedSource
        ) {
          return json({ ok: false, error: "invalid_source" }, 400);
        }
        const source: IssueSource = parsedSource ?? "agent";

        const kind = asEnum<IssueKind>(typeof body.kind === "string" ? body.kind : null, RELOOP_KINDS);
        if (kind === "meta_feedback" || body.meta) {
          const metaObj =
            body.meta && typeof body.meta === "object" && !Array.isArray(body.meta)
              ? (body.meta as Record<string, unknown>)
              : body;
          const scope = asEnum<MetaScope>(
            typeof metaObj.scope === "string" ? metaObj.scope : null,
            META_SCOPES,
          );
          const action = asEnum<MetaAction>(
            typeof metaObj.action === "string" ? metaObj.action : null,
            META_ACTIONS,
          );
          if (!scope || !action) {
            return json({ ok: false, error: "invalid_meta_scope_or_action" }, 400);
          }
          const title = typeof body.title === "string" ? body.title.trim() : "";
          const summary = typeof body.summary === "string" ? body.summary.trim() : title;
          if (!title) {
            return json({ ok: false, error: "issue_title_required" }, 400);
          }
          const created = await options.reloop.reportMeta({
            scope,
            action,
            title,
            summary,
            domain: typeof body.domain === "string" ? (body.domain as TDomain) : undefined,
            area: typeof body.area === "string" ? (body.area as TArea) : undefined,
            severity: asEnum<IssueSeverity>(
              typeof body.severity === "string" ? body.severity : null,
              RELOOP_SEVERITIES,
            ) ?? "low",
            source,
            targetCode: typeof metaObj.targetCode === "string" ? metaObj.targetCode : undefined,
            targetFingerprint:
              typeof metaObj.targetFingerprint === "string" ? metaObj.targetFingerprint : undefined,
            targetIssueId:
              typeof metaObj.targetIssueId === "string" ? metaObj.targetIssueId : undefined,
            fieldKey: typeof metaObj.fieldKey === "string" ? metaObj.fieldKey : undefined,
            suggestion: typeof metaObj.suggestion === "string" ? metaObj.suggestion : undefined,
            fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : undefined,
            eventKey: typeof body.eventKey === "string" ? body.eventKey : undefined,
            actor: { id: actor },
            refs:
              body.refs && typeof body.refs === "object" && !Array.isArray(body.refs)
                ? (body.refs as Partial<Record<TRefKey, string>>)
                : undefined,
            metadata:
              body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
                ? (body.metadata as Record<string, unknown>)
                : undefined,
          });
          await options.onAudit?.({
            action: "meta",
            actor,
            targetId: created.id,
            request,
            metadata: { scope, action, targetCode: metaObj.targetCode, fingerprint: created.fingerprint },
          });
          const item = await options.reloop.getById(created.id);
          return json({ ok: true, ...created, item }, created.created ? 201 : 200);
        }

        if (!kind) {
          return json({ ok: false, error: "invalid_kind" }, 400);
        }
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const domain = typeof body.domain === "string" ? (body.domain.trim() as TDomain) : undefined;
        const area = typeof body.area === "string" ? (body.area.trim() as TArea) : undefined;
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!title || !domain || !area || !code) {
          return json({ ok: false, error: "missing_required_fields" }, 400);
        }
        const created = await options.reloop.reportStrict({
          kind,
          source,
          domain,
          area,
          code,
          title,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          severity: asEnum<IssueSeverity>(
            typeof body.severity === "string" ? body.severity : null,
            RELOOP_SEVERITIES,
          ),
          fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : undefined,
          eventKey: typeof body.eventKey === "string" ? body.eventKey : undefined,
          actor: { id: actor },
          refs:
            body.refs && typeof body.refs === "object" && !Array.isArray(body.refs)
              ? (body.refs as Partial<Record<TRefKey, string>>)
              : undefined,
          appRevision: typeof body.appRevision === "string" ? body.appRevision : undefined,
          metadata:
            body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
              ? (body.metadata as Record<string, unknown>)
              : undefined,
        });
        await options.onAudit?.({
          action: "create",
          actor,
          targetId: created.id,
          request,
          metadata: { kind, domain, area, code, fingerprint: created.fingerprint },
        });
        const item = await options.reloop.getById(created.id);
        return json({ ok: true, ...created, item }, created.created ? 201 : 200);
      }

      if (method === "POST" && normalizedPath === "/deploy") {
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(rawBody || "{}");
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return json({ ok: false, error: "invalid_json" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return json({ ok: false, error: "invalid_json" }, 400);
        }
        const revision = typeof body.revision === "string" ? body.revision.trim() : "";
        if (!revision) {
          return json({ ok: false, error: "invalid_revision" }, 400);
        }
        let repo: string | undefined;
        if (body.repo !== undefined) {
          if (typeof body.repo !== "string" || !body.repo.trim()) {
            return json({ ok: false, error: "invalid_payload" }, 400);
          }
          repo = body.repo.trim();
        }
        const commits = Array.isArray(body.commits)
          ? body.commits.filter((c): c is string => typeof c === "string")
          : undefined;
        let fixes: Record<string, string> | undefined;
        if (body.fixes && typeof body.fixes === "object" && !Array.isArray(body.fixes)) {
          fixes = {};
          for (const [k, v] of Object.entries(body.fixes as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim()) fixes[k] = v.trim();
          }
        }
        const result = await options.reloop.markDeployed(
          { revision, ...(repo ? { repo } : {}), commits, fixes },
          { actor, actorType: "agent" },
        );
        for (const item of result.resolved) {
          await options.onAudit?.({
            action: "update",
            actor,
            targetId: item.id,
            request,
            metadata: {
              status: "resolved",
              resolvedRevision: result.revision,
              ...(result.repo ? { repo: result.repo } : {}),
              ...(item.fixCommit ? { fixCommit: item.fixCommit } : {}),
            },
          });
        }
        return json(result, 200);
      }

      const idMatch = normalizedPath.match(/^\/issues\/([^/]+)$/);
      if (idMatch) {
        let id: string;
        try {
          id = decodeURIComponent(idMatch[1]!);
        } catch {
          return json({ ok: false, error: "invalid_issue_id" }, 400);
        }
        if (method === "GET") {
          const item = await options.reloop.getById(id);
          if (!item) return json({ ok: false, error: "issue_not_found" }, 404);
          return json({ ok: true, item });
        }
        if (method === "PATCH") {
          let body: Record<string, unknown>;
          try {
            const parsed = JSON.parse(rawBody || "{}");
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return json({ ok: false, error: "invalid_json" }, 400);
            }
            body = parsed as Record<string, unknown>;
          } catch {
            return json({ ok: false, error: "invalid_json" }, 400);
          }
          const rawStatus = typeof body.status === "string" ? body.status : null;
          const status = rawStatus ? asEnum<IssueStatus>(rawStatus, RELOOP_STATUSES) : undefined;
          if (rawStatus && !status) {
            return json({ ok: false, error: "invalid_status" }, 400);
          }

          let assignee: { id: string; label: string; ref?: string } | null | undefined;
          if (body.assignee === null) {
            assignee = null;
          } else if (body.assignee !== undefined) {
            if (typeof body.assignee !== "object" || Array.isArray(body.assignee)) {
              return json({ ok: false, error: "invalid_assignee" }, 400);
            }
            const a = body.assignee as Record<string, unknown>;
            const aId = typeof a.id === "string" ? a.id.trim() : "";
            const aLabel = typeof a.label === "string" ? a.label.trim() : aId;
            if (!aId) {
              return json({ ok: false, error: "invalid_assignee" }, 400);
            }
            assignee = {
              id: aId,
              label: aLabel,
              ...(typeof a.ref === "string" && a.ref.trim() ? { ref: a.ref.trim() } : {}),
            };
          }
          if (
            (body.fixCommit !== undefined &&
              body.fixCommit !== null &&
              (typeof body.fixCommit !== "string" || !body.fixCommit.trim())) ||
            (body.fixRepo !== undefined &&
              body.fixRepo !== null &&
              (typeof body.fixRepo !== "string" || !body.fixRepo.trim())) ||
            (body.resolvedRevision !== undefined &&
              body.resolvedRevision !== null &&
              (typeof body.resolvedRevision !== "string" || !body.resolvedRevision.trim())) ||
            (body.resolutionNote !== undefined && typeof body.resolutionNote !== "string")
          ) {
            return json({ ok: false, error: "invalid_patch" }, 400);
          }
          const claim = body.claim === true;
          const hasCommit = body.fixCommit === null || typeof body.fixCommit === "string";
          const hasFixRepo = body.fixRepo === null || typeof body.fixRepo === "string";
          const hasRev = body.resolvedRevision === null || typeof body.resolvedRevision === "string";
          const hasNote = typeof body.resolutionNote === "string";
          if (!status && assignee === undefined && !claim && !hasCommit && !hasFixRepo && !hasRev && !hasNote) {
            return json({ ok: false, error: "empty_patch" }, 400);
          }

          const updated = await options.reloop.update(
            id,
            {
              ...(status ? { status } : {}),
              ...(assignee !== undefined ? { assignee } : {}),
              ...(claim ? { claim: true } : {}),
              resolutionNote:
                typeof body.resolutionNote === "string" ? body.resolutionNote : undefined,
              fixCommit:
                body.fixCommit === null
                  ? null
                  : typeof body.fixCommit === "string"
                    ? body.fixCommit
                    : undefined,
              fixRepo:
                body.fixRepo === null
                  ? null
                  : typeof body.fixRepo === "string"
                    ? body.fixRepo
                    : undefined,
              resolvedRevision:
                body.resolvedRevision === null
                  ? null
                  : typeof body.resolvedRevision === "string"
                    ? body.resolvedRevision
                    : undefined,
            },
            { actor, actorType: "agent" },
          );
          if (!updated) return json({ ok: false, error: "issue_not_found" }, 404);
          await options.onAudit?.({
            action: "update",
            actor,
            targetId: id,
            request,
            metadata: {
              status: updated.status,
              ...(assignee !== undefined ? { assignee: assignee?.id ?? null } : {}),
              ...(claim ? { claim: true } : {}),
              fixCommit: body.fixCommit,
              fixRepo: body.fixRepo,
              resolvedRevision: body.resolvedRevision,
            },
          });
          return json({ ok: true, item: updated });
        }
      }

      return json({ ok: false, error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof ReloopError) {
        return json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      return json({ ok: false, error: "reloop_internal_error" }, 500);
    }
  };
}
