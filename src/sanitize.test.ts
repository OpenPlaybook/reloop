import assert from "node:assert/strict";
import test from "node:test";
import { clipString, redactSecrets, sanitizeMetadata } from "./core/sanitize.js";

interface GoldenVector {
  name: string;
  input: string;
  expected: string;
}

const GOLDEN_REDACTION_VECTORS: GoldenVector[] = [
  {
    name: "mongodb and mongodb+srv URIs",
    input: "failed connecting mongodb://user:s3cr3t@10.0.0.5:27017/app and mongodb+srv://u:p@h.example.net/db?authSource=admin",
    expected: "failed connecting [redacted] and [redacted]",
  },
  {
    name: "redis, rediss, postgres, postgresql, mysql URIs",
    input: "pool err redis://:pass@127.0.0.1:6379/0 rediss://default:tok@r:6380 postgres://pg:pwd@h:5432/d postgresql://pg:pwd@h/d mysql://root:pw@h:3306/d",
    expected: "pool err [redacted] [redacted] [redacted] [redacted] [redacted]",
  },
  {
    name: "Bearer and Basic auth headers",
    input: "Authorization: Bearer eyJ123456 and Basic dXNlcjpwYXNz failed",
    expected: "Authorization: Bearer [redacted] and Basic [redacted] failed",
  },
  {
    name: "JWT tokens",
    input: "invalid jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c rejected",
    expected: "invalid jwt [redacted] rejected",
  },
  {
    name: "API keys and cloud tokens (sk-, LTAI, ghp_, github_pat_)",
    input: "keys sk-proj-1234567890abcdef LTAI5tExampleKey12 ghp_1234567890abcdef github_pat_1234567890_abcdef",
    expected: "keys [redacted] [redacted] [redacted] [redacted]",
  },
  {
    name: "URL query secret params on absolute URLs and relative paths",
    input: "GET /api/auth?token=abc&_state=xyz and /cb?sig=t1&Signature=sig and https://oss.example.com/a.pdf?OSSAccessKeyId=LTAI1234567890ab&SecurityToken=st&access_token=at&api_key=ak&key=k1&secret=s1&password=p1&signature=sg",
    expected: "GET /api/auth?[redacted] and /cb?[redacted] and https://oss.example.com/a.pdf?[redacted]",
  },
  {
    name: "KV secrets in text, headers, and JSON",
    input: 'password=my_pass passwd: hunter2 secret="top-sec" api_key=xyz123 token: tok_val authorization: CustomSecret123 {"apiKey": "abc999"}',
    expected: 'password=[redacted] passwd: [redacted] secret="[redacted]" api_key=[redacted] token: [redacted] authorization: [redacted] {"apiKey": "[redacted]"}',
  },
  {
    name: "emails",
    input: "notify operator@org.example.edu or user.test+ci@mail.example.com",
    expected: "notify [redacted] or [redacted]",
  },
];

const NEGATIVE_PRESERVATION_VECTORS: GoldenVector[] = [
  {
    name: "normal IDs and 24-hex runId",
    input: "runId=676f1234abcd567890123456 workspaceId=ws_abc123 tenant_1 acct_9876 export_job01 build_123 job_task-a",
    expected: "runId=676f1234abcd567890123456 workspaceId=ws_abc123 tenant_1 acct_9876 export_job01 build_123 job_task-a",
  },
  {
    name: "file paths and pnpm package versions",
    input: "/srv/app-specs/prompts/task/choice.md node_modules/.pnpm/next@16.0.1/node_modules/next/index.js",
    expected: "/srv/app-specs/prompts/task/choice.md node_modules/.pnpm/next@16.0.1/node_modules/next/index.js",
  },
  {
    name: "HTTP status codes, non-secret query params, and normal prose",
    input: "HTTP 502 Bad Gateway on GET /v1/items?limit=50&status=running; Basic auth mode check; key=workspace:123",
    expected: "HTTP 502 Bad Gateway on GET /v1/items?limit=50&status=running; Basic auth mode check; key=workspace:123",
  },
];

test("reloop sanitize: golden redaction vectors and idempotency", () => {
  for (const vec of GOLDEN_REDACTION_VECTORS) {
    const once = redactSecrets(vec.input);
    assert.equal(once, vec.expected, `failed vector: ${vec.name}`);
    assert.equal(redactSecrets(once), once, `not idempotent: ${vec.name}`);
  }
});

test("reloop sanitize: preserves normal IDs, runIds, file paths, and HTTP status codes", () => {
  for (const vec of NEGATIVE_PRESERVATION_VECTORS) {
    assert.equal(redactSecrets(vec.input), vec.expected, `mangled negative vector: ${vec.name}`);
  }
});

test("reloop sanitize: clipString and sanitizeMetadata apply redaction and keep China PII out of core", () => {
  const clipped = clipString("token=abc1234567890 on /api/auth?_state=xyz", 200);
  assert.equal(clipped.value, "token=[redacted] on /api/auth?[redacted]");

  // China 18-digit ID & phone stay untouched in reloop core (left to host redact hook)
  const chinaSample = "phone 13812345678 id 11010120080101123X";
  assert.equal(redactSecrets(chinaSample), chinaSample);

  const meta = sanitizeMetadata(
    {
      detail: "postgres://u:p@db/app failed for operator@org.example.edu",
      runId: "676f1234abcd567890123456",
      apiKey: "should-drop-key",
    },
    {
      maxSamples: 10,
      maxActors: 50,
      maxEventKeys: 200,
      maxTriageLog: 20,
      maxMetadataDepth: 3,
      maxMetadataKeys: 24,
      maxArrayItems: 20,
      maxStringLength: 400,
    },
  );
  assert.deepEqual(meta.value, {
    detail: "[redacted] failed for [redacted]",
    runId: "676f1234abcd567890123456",
  });
});

test("reloop sanitize: extraSecretParams longest-first precedence, #frag preservation, stripAllUrlQueries, and idempotency", () => {
  const input =
    "GET /cb?_custom_tok=sec123&page=2 and /ok?page=2&sort=asc; _custom_tok=kv_val _custom_tok=\"quoted\" other_tok=keep_me";
  assert.equal(
    redactSecrets(input, { extraSecretParams: ["_custom_tok"] }),
    'GET /cb?[redacted] and /ok?page=2&sort=asc; _custom_tok=[redacted] _custom_tok="[redacted]" other_tok=keep_me',
  );
  // Regex metacharacters in extraSecretParams are safely escaped
  assert.equal(
    redactSecrets("GET /x?a+b=1&c=2 a+b=secret axb=keep", { extraSecretParams: ["a+b"] }),
    "GET /x?[redacted] a+b=[redacted] axb=keep",
  );

  // Longest-first precedence ensures shorter prefix params never shadow longer ones
  assert.equal(
    redactSecrets("tok_ext=secret tok=secret2 https://example.com/cb?tok_ext=sec&keep=1", {
      extraSecretParams: ["tok", "tok_ext"] as const,
    }),
    "tok_ext=[redacted] tok=[redacted] https://example.com/cb?[redacted]",
  );

  // #frag preservation in unquoted query strings matched via extraKvRe
  assert.equal(
    redactSecrets("host.example/cb?x+sig(1)=abc&keep=1&custom_tok=qval#frag", {
      extraSecretParams: ["x+sig(1)", "custom_tok"],
    }),
    "host.example/cb?x+sig(1)=[redacted]&keep=1&custom_tok=[redacted]#frag",
  );

  // stripAllUrlQueries: true strips non-secret query strings while default preserves them
  const queryUrl = "GET /v1/items?limit=50&status=running and https://api.example.com/search?q=hello#top";
  assert.equal(redactSecrets(queryUrl), queryUrl);
  assert.equal(
    redactSecrets(queryUrl, { stripAllUrlQueries: true }),
    "GET /v1/items?[redacted] and https://api.example.com/search?[redacted]#top",
  );

  // Idempotency on both [redacted] and [REDACTED]
  const alreadyRedactedLower =
    'Authorization: Bearer [redacted] token=[redacted] custom_tok=[redacted] GET /v1/items?[redacted]';
  const alreadyRedactedUpper =
    'Authorization: Bearer [REDACTED] token=[REDACTED] custom_tok=[REDACTED] GET /v1/items?[REDACTED]';
  assert.equal(
    redactSecrets(alreadyRedactedLower, { extraSecretParams: ["custom_tok"], stripAllUrlQueries: true }),
    alreadyRedactedLower,
  );
  assert.equal(
    redactSecrets(alreadyRedactedUpper, { extraSecretParams: ["custom_tok"] }),
    alreadyRedactedUpper,
  );
  assert.equal(
    redactSecrets(alreadyRedactedUpper, { extraSecretParams: ["custom_tok"], stripAllUrlQueries: true }),
    'Authorization: Bearer [REDACTED] token=[REDACTED] custom_tok=[REDACTED] GET /v1/items?[redacted]',
  );
});

test("reloop sanitize: ReDoS guard completes quickly on pathological inputs", () => {
  const evil = `${"a".repeat(20_000)}@${"b.".repeat(5_000)}1 /${"x/".repeat(5_000)}?foo=${"1".repeat(10_000)}`;
  const start = performance.now();
  const out = redactSecrets(evil);
  const elapsedMs = performance.now() - start;
  assert.ok(out.length > 0);
  assert.ok(elapsedMs < 200, `sanitize took too long: ${elapsedMs.toFixed(1)}ms`);
});
