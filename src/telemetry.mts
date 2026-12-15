// OTLP export from the loop. Claude Code exports its own metrics and events
// when the environment says so, so the harness only has to build that
// environment: the endpoint from config, the auth header from the Keychain
// (never from config, never in argv), and resource attributes that tell one
// loop from another and from the interactive sessions of the same stack.

export interface TelemetryConfig {
  /** OTLP HTTP endpoint, e.g. https://otlp-gateway-prod-eu-west-2.grafana.net/otlp. */
  endpoint: string;
  /** Keychain service holding the `Authorization: ...` header value. */
  headerKeychainService: string;
  /** Extra resource attributes merged into the generated ones. */
  resourceAttributes: Record<string, string>;
  /** Whether prompt text is exported with the events. Off unless a repo asks for it. */
  logUserPrompts: boolean;
}

export interface TelemetryContext {
  project: string;
  /** Run number within this supervisor lifetime. */
  run: number;
  /** Iteration number within the run. */
  iteration: number;
  /** Claude token profile the loop runs on ("default" when started without one). */
  profile: string;
  /** `implement`, `review`, `fix` (a review's fix round, on the implementation model) or `plan`. */
  phase?: "implement" | "review" | "fix" | "plan";
  /** Header value read from the Keychain by the loop process. */
  header: string | undefined;
}

/** `key=value,key=value` in the order a reader of the dashboard expects them. */
export function resourceAttributes(config: TelemetryConfig, ctx: TelemetryContext): string {
  const attributes: Record<string, string> = {
    "service.name": `sandcastle-${ctx.project}`,
    project: ctx.project,
    run: String(ctx.run),
    iteration: String(ctx.iteration),
    profile: ctx.profile,
    phase: ctx.phase ?? "implement",
    ...config.resourceAttributes,
  };
  return Object.entries(attributes)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

/**
 * Agent environment for telemetry. Empty when telemetry is off or the header
 * could not be read: a loop that cannot authenticate to the collector runs
 * without telemetry rather than not at all.
 */
export function telemetryEnv(
  config: TelemetryConfig | undefined,
  ctx: TelemetryContext,
): Record<string, string> {
  if (!config || !ctx.header) return {};
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_ENDPOINT: config.endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: ctx.header,
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: "cumulative",
    OTEL_LOG_USER_PROMPTS: config.logUserPrompts ? "1" : "0",
    OTEL_RESOURCE_ATTRIBUTES: resourceAttributes(config, ctx),
  };
}

/** Environment variable the launcher puts the Keychain header in. */
export const HEADER_ENV = "SANDCASTLE_OTLP_HEADER";
/** Environment variable the launcher puts the token profile in. */
export const PROFILE_ENV = "SANDCASTLE_PROFILE";
