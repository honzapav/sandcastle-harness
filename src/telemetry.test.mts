import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, normalizeConfig } from "./config.mts";
import { resourceAttributes, type TelemetryConfig, telemetryEnv } from "./telemetry.mts";

const config: TelemetryConfig = {
  endpoint: "https://otlp.example.net/otlp",
  headerKeychainService: "skill.grafana-cloud.otlp-auth-header",
  resourceAttributes: {},
  logUserPrompts: false,
};

const ctx = {
  project: "portuni",
  run: 2,
  iteration: 3,
  profile: "tempo",
  header: "Authorization=Basic abc",
};

const minimal = { project: "demo", keychain: { githubToken: "g" } };

test("the agent env turns Claude Code's own OTLP export on", () => {
  assert.deepEqual(telemetryEnv(config, ctx), {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.net/otlp",
    OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic abc",
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative",
    OTEL_LOG_USER_PROMPTS: "0",
    OTEL_RESOURCE_ATTRIBUTES:
      "service.name=sandcastle-portuni,project=portuni,run=2,iteration=3,profile=tempo,phase=implement",
  });
});

test("no telemetry and no header both mean no telemetry environment", () => {
  assert.deepEqual(telemetryEnv(undefined, ctx), {});
  assert.deepEqual(telemetryEnv(config, { ...ctx, header: undefined }), {});
  assert.deepEqual(telemetryEnv(config, { ...ctx, header: "" }), {});
});

test("prompt logging is opt-in", () => {
  assert.equal(telemetryEnv({ ...config, logUserPrompts: true }, ctx).OTEL_LOG_USER_PROMPTS, "1");
});

test("configured attributes are merged, and may override the generated ones", () => {
  const attributes = resourceAttributes(
    { ...config, resourceAttributes: { "deployment.environment": "loop-mac", project: "other" } },
    ctx,
  );
  assert.match(attributes, /deployment\.environment=loop-mac/);
  assert.match(attributes, /project=other/);
  assert.match(attributes, /service\.name=sandcastle-portuni/);
});

test("config accepts a telemetry block and defaults the optional parts", () => {
  const c = normalizeConfig({
    ...minimal,
    telemetry: { endpoint: "https://otlp.example.net/otlp", headerKeychainService: "s" },
  });
  assert.deepEqual(c.telemetry, {
    endpoint: "https://otlp.example.net/otlp",
    headerKeychainService: "s",
    resourceAttributes: {},
    logUserPrompts: false,
  });
  assert.equal(normalizeConfig(minimal).telemetry, undefined);
});

test("config refuses a header in the file, a non-URL endpoint and a secret-looking attribute", () => {
  assert.throws(
    () =>
      normalizeConfig({
        ...minimal,
        telemetry: {
          endpoint: "https://o/otlp",
          headerKeychainService: "s",
          headers: "Authorization=Basic abc",
        },
      }),
    (e: unknown) => e instanceof ConfigError && /Keychain/.test((e as Error).message),
  );
  assert.throws(
    () =>
      normalizeConfig({
        ...minimal,
        telemetry: { endpoint: "otlp.example.net", headerKeychainService: "s" },
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      normalizeConfig({
        ...minimal,
        telemetry: {
          endpoint: "https://o/otlp",
          headerKeychainService: "s",
          resourceAttributes: { API_KEY: "x" },
        },
      }),
    ConfigError,
  );
  assert.throws(
    () => normalizeConfig({ ...minimal, telemetry: { endpoint: "https://o/otlp" } }),
    ConfigError,
  );
});

test("the review phase is told apart by its own phase attribute", () => {
  assert.match(resourceAttributes(config, { ...ctx, phase: "review" }), /phase=review/);
});
