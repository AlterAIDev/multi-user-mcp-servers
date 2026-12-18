// Shared by every server in this repository. Keep the copies identical
// (scripts/check-shared.mjs fails the build otherwise).
//
// The server holds only an Alter agent key. Alter holds the provider token,
// injects it into each request, enforces the policies set on the agent, and
// records every call. A request a policy holds for approval comes back as
// "pending" and runs only after a person approves it in the Alter Wallet.

import {
  Agent,
  AgentDelegationMissingError,
  AlterSDKError,
  AmbiguousGrantError,
  ApprovalPayloadTooLargeError,
  CredentialRevokedError,
  GrantExpiredError,
  GrantNotFoundError,
  GrantRevokedError,
  NoDelegatedGrantError,
  PendingApproval,
  PolicyViolationError,
  QuotaExceededError,
  RateLimitError,
  ReAuthRequiredError,
} from "@alter-ai/alter-sdk";

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface Config {
  apiKey: string;
  grantId?: string;
  account?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const apiKey = env.ALTER_AGENT_API_KEY?.trim();
  if (!apiKey) {
    throw new ConfigError(
      "ALTER_AGENT_API_KEY is not set. Create an agent in Alter, connect the account to it, and set the agent's key (see the README).",
    );
  }
  const grantId = env.ALTER_GRANT_ID?.trim() || undefined;
  const account = env.ALTER_ACCOUNT?.trim() || undefined;
  if (grantId && account) {
    throw new ConfigError("Set ALTER_GRANT_ID or ALTER_ACCOUNT, not both.");
  }
  return { apiKey, ...(grantId ? { grantId } : {}), ...(account ? { account } : {}) };
}

export interface ProxyArgs {
  method: "GET" | "POST" | "PATCH" | "PUT";
  url: string;
  /** `{name}` placeholders in `url`, URL-encoded by the SDK. */
  pathParams?: Record<string, string>;
  queryParams?: Record<string, string | number>;
  json?: unknown;
  /** Raw bytes (a file or a multipart body); set its Content-Type in `headers`. Not with `json`. */
  body?: Uint8Array;
  /**
   * Run this managed operation instead of the raw request: Alter builds the
   * request from `arguments` (`path`, `query`, `body`), so policies and an
   * approver can read every field. Use it where the raw body would be opaque to
   * an approval, such as a form-encoded body. `method` and `url` still
   * describe the call.
   */
  operation?: { integration: string; version: string; id: string; arguments: Record<string, unknown> };
  headers?: Record<string, string>;
  /** Shown to the approver when a policy holds the request. */
  reason?: string;
  /** Recorded in Alter's audit log with the call. */
  tool: string;
}

export type ProxyOutcome =
  | { kind: "pending"; approvalId: string; approvalUrls: string[]; expiresAt: string }
  | { kind: "result"; status: number; headers: Record<string, string>; body: string };

export interface ApprovalOutcome {
  status: string;
  decidedAt: string | null;
  executedAt: string | null;
  decisionReason: string | null;
  executionError: string | null;
}

export interface AlterCaller {
  proxy(args: ProxyArgs): Promise<ProxyOutcome>;
  approvalStatus(approvalId: string): Promise<ApprovalOutcome>;
}

/**
 * An approval id that is malformed, unknown, or was created through another
 * connection. The three are reported the same way, so ids cannot be probed.
 */
export class ApprovalNotFoundError extends Error {
  override name = "ApprovalNotFoundError";
  constructor() {
    super("No approval with that id was found for this account.");
  }
}

const APPROVAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The thread id every request is tagged with: a hash of the one connection this
 * caller acts through. Hosted, one agent key serves everyone, so Alter alone
 * cannot tell whose approval an id names; it stores this tag with a held
 * request and returns it when the request's status is read, and
 * `approvalStatus` refuses an approval whose tag is not this connection's.
 */
export async function connectionThreadId(grant: { grantId: string } | { provider: string; account?: string }): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`mcp-connection:${JSON.stringify(grant)}`));
  return `mcp-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function createAlterCaller(
  config: Config,
  provider: string,
  serverName: string,
): AlterCaller & { close(): Promise<void> } {
  const agent = new Agent({ apiKey: config.apiKey, caller: serverName });
  const grant = config.grantId
    ? { grantId: config.grantId }
    : { provider, ...(config.account ? { account: config.account } : {}) };
  const threadId = connectionThreadId(grant);

  return {
    async proxy(args) {
      const context = { tool: args.tool, framework: "mcp", server: serverName, thread_id: await threadId };
      const result = args.operation
        ? await agent.integrations.execute({
            integration: args.operation.integration,
            version: args.operation.version,
            operation: args.operation.id,
            arguments: args.operation.arguments,
            ...grant,
            ...(args.reason ? { reason: args.reason } : {}),
            context,
          })
        : await agent.proxyRequest({
            method: args.method,
            url: args.url,
            ...grant,
            ...(args.pathParams ? { pathParams: args.pathParams } : {}),
            ...(args.queryParams ? { queryParams: args.queryParams } : {}),
            ...(args.json !== undefined ? { json: args.json } : {}),
            ...(args.body !== undefined ? { body: args.body } : {}),
            ...(args.headers ? { extraHeaders: args.headers } : {}),
            ...(args.reason ? { reason: args.reason } : {}),
            context,
          });
      if (result instanceof PendingApproval) {
        const urls = result.gates.map((gate) => gate.approvalUrl);
        return {
          kind: "pending",
          approvalId: result.approvalId,
          approvalUrls: urls.length > 0 ? urls : [result.approvalUrl],
          expiresAt: result.expiresAt.toISOString(),
        };
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(result.headers)) {
        headers[key.toLowerCase()] = value;
      }
      return { kind: "result", status: result.statusCode, headers, body: result.bodyText() };
    },

    async approvalStatus(approvalId) {
      if (!APPROVAL_ID.test(approvalId)) throw new ApprovalNotFoundError();
      const status = await agent.getApprovalStatus(approvalId);
      // Held through another person's connection (or before requests were tagged).
      if (status.context?.thread_id !== (await threadId)) throw new ApprovalNotFoundError();
      return {
        status: status.status,
        decidedAt: status.decidedAt ? status.decidedAt.toISOString() : null,
        executedAt: status.executedAt ? status.executedAt.toISOString() : null,
        decisionReason: status.decisionReason,
        executionError: status.executionError,
      };
    },

    close: () => agent.close(),
  };
}

// The SDK's classes are matched by instance and by name, so an error still
// maps correctly if two copies of the SDK end up installed.
function is(error: unknown, type: abstract new (...args: never[]) => Error): boolean {
  return error instanceof type || (error instanceof Error && error.name === type.name);
}

/** A message safe to show the model and the user; never a stack or raw payload. */
export function describeError(error: unknown, providerName: string): string {
  if (
    is(error, GrantNotFoundError) ||
    is(error, NoDelegatedGrantError) ||
    is(error, AgentDelegationMissingError)
  ) {
    return `No ${providerName} account is connected to this agent. Connect it in Alter and delegate it to the agent (see the README).`;
  }
  if (is(error, AmbiguousGrantError)) {
    return `More than one ${providerName} account is connected to this agent. Set ALTER_ACCOUNT to the one to use.`;
  }
  if (
    is(error, ReAuthRequiredError) ||
    is(error, GrantExpiredError) ||
    is(error, GrantRevokedError) ||
    is(error, CredentialRevokedError)
  ) {
    return `The ${providerName} connection was revoked or expired. Reconnect it in Alter.`;
  }
  if (is(error, PolicyViolationError)) {
    return `Blocked by a policy on this agent: ${(error as Error).message}`;
  }
  if (is(error, ApprovalPayloadTooLargeError)) {
    return "The request is too large to hold for approval. Shorten it and try again.";
  }
  if (is(error, RateLimitError) || is(error, QuotaExceededError)) {
    return "Alter's rate limit or quota was reached. Wait and try again.";
  }
  if (error instanceof ConfigError || error instanceof ApprovalNotFoundError) {
    return error.message;
  }
  if (is(error, AlterSDKError)) {
    return `Alter refused the request: ${(error as Error).message}`;
  }
  return "Unexpected error. See the server's log for details.";
}

/**
 * Server-level MCP instructions sent during initialize so clients know not to
 * poll `check_approval` in a loop when Alter holds a request for human review.
 */
export const APPROVAL_INSTRUCTIONS =
  "When a tool returns 'Held for approval', stop and show the approval link to the user. " +
  "Alter runs the exact held request automatically server-side once approved — do not poll check_approval in a loop. " +
  "Only call check_approval in a later turn when the user confirms they acted or asks for the status. " +
  "Autonomous or background agents should subscribe to Alter approval webhooks (approval.decided, approval.executed, approval.failed, approval.expired) instead of polling.";

/** Tool description for `check_approval`, including explicit anti-polling guidance. */
export function checkApprovalDescription(provider?: string): string {
  const subject = provider ? `a held ${provider} request` : "a request held for approval";
  return (
    `Check once what happened to ${subject}: waiting, approved and done, denied, expired, or failed. ` +
    "Do not poll this tool in a loop — Alter executes the request automatically once approved. " +
    "Return the approval link to the user and only call check_approval in a later turn when asked, " +
    "or use Alter approval webhooks for autonomous agents."
  );
}

/** Tool text for a request a policy held: nothing has happened yet. */
export function describePending(outcome: Extract<ProxyOutcome, { kind: "pending" }>, action: string): string {
  return [
    `Held for approval: ${action}. Nothing has happened yet.`,
    `Approve or deny it in the Alter Wallet: ${outcome.approvalUrls.join(" , ")}`,
    `Approval id: ${outcome.approvalId} (expires ${outcome.expiresAt}).`,
    "Once approved, Alter executes the exact held request automatically server-side — you do not need to keep waiting for it to run.",
    "Do not poll check_approval in a loop. Return this approval link to the user and stop; only call check_approval in a later turn if the user asks or confirms they acted (autonomous agents should subscribe to Alter approval webhooks instead).",
  ].join("\n");
}

export function describeApproval(outcome: ApprovalOutcome): string {
  switch (outcome.status) {
    case "pending":
      return "Still waiting for a decision. Stop and wait for the user (or an Alter approval webhook) — do not poll check_approval in a loop; Alter runs the request automatically once approved.";
    case "approved":
    case "executing":
      return "Approved; Alter is running the request server-side. Wait before checking again — do not poll check_approval in a tight loop.";
    case "executed":
      return `Approved and done${outcome.executedAt ? ` at ${outcome.executedAt}` : ""}.`;
    case "denied":
      return `Denied${outcome.decisionReason ? `: ${outcome.decisionReason}` : ""}. Nothing was sent.`;
    case "expired":
      return "Expired before anyone decided. Nothing was sent.";
    case "failed":
      return `Approved, but the request failed when it ran${outcome.executionError ? `: ${outcome.executionError}` : ""}.`;
    default:
      return `Status: ${outcome.status}.`;
  }
}
