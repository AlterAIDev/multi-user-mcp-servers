// Shared by every server in this repository. Keep the copies identical
// (scripts/check-shared.mjs fails the build otherwise).
//
// Remote, multi-user hosting on Cloudflare Workers. The Worker is the OAuth
// server MCP clients (claude.ai, Claude Code) sign in with, built on
// @cloudflare/workers-oauth-provider, and it signs each person in through
// Alter: the identity provider configured on the Alter app (Clerk, Auth0,
// Okta, ...) runs the login, so the Worker holds no identity-provider secret.
//
//   client ──/authorize──▶ consent page ──Allow──▶ Alter sign-in (same tab)
//                          the browser comes back to /authorize/return with
//                          a one-time code, which the Worker redeems only for
//                          the browser that started the sign-in
//          ◀──code──────── the Worker checks ALLOWED_USERS, asks Alter for
//                          THIS person's own connection delegated to the
//                          agent, and sends the browser back to the client
//                          with a token bound to that connection. A person
//                          with no connection yet goes to Alter's Connect
//                          in the same tab, which brings the browser back to
//                          /authorize/connected with the new connection
//
// The sign-in is bound to the browser that started it. Alter sends the
// one-time code to this Worker's own return address, in the browser that
// signed in, and the Worker redeems it only when that browser also holds the
// cookie set with the sign-in page. A sign-in link forwarded to someone else
// therefore gives the sender nothing: the other person's browser has no
// cookie, and the sender's browser never receives the code.
//
// Connect is bound the same way. Alter's Connect brings the browser back to
// /authorize/connected, and the Worker finishes there only for the browser
// holding the cookie. It does not take the outcome from the return address:
// it asks Alter which connection the Connect session made, with the session's
// token, which only the Worker holds. Alter has the person sign in before an
// agent's Connect gives the agent anything, so only the signed-in person can
// make that connection. The Worker records it as confirmed, and a later
// sign-in uses only a connection confirmed so. A Connect return in any other
// browser finishes nothing. A server can also require the connected account
// to be the email the person signed in with (Google), and narrow its
// delegation to the scopes its tools use.
//
// Every tool call then runs through the signed-in person's own connection,
// under the policies set in Alter on the agent and on that person, and is
// audited as them. Nobody can reach another person's account: the
// connection is found with the person's identity-provider token, which Alter
// verifies, and pinned to the client's token.
//
// Credentials, never mixed: the client's token for this Worker (issued here,
// stored hashed in KV), ALTER_SIGNIN_KEY (an Alter app key that runs sign-ins
// and starts connections), and the agent key the tools use.
//
// Only the type of the OAuth library is imported here, so this module runs
// under Node for tests; each src/worker.ts constructs the provider.

import type {
  AuthRequest,
  ConsentDescription,
  OAuthHelpers,
  OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { Agent, App, ConnectFlowError, ConnectTimeoutError } from "@alter-ai/alter-sdk";
import type { UnifiedGrantListResult } from "@alter-ai/alter-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

type UnifiedGrant = UnifiedGrantListResult["grants"][number];

export const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
/**
 * Where Alter sends the browser after the identity provider's login. The full
 * URL (the Worker's origin plus this path) must be registered on the Alter app
 * as a sign-in return URL.
 */
export const RETURN_PATH = "/authorize/return";
/** Where Alter's Connect page sends the browser back, with the new connection's id. */
export const CONNECTED_PATH = "/authorize/connected";
/** POST: start another Connect session for the signed-in person (after a failure, or on a reload). */
const CONNECT_PATH = "/authorize/connect";
/** The per-sign-in cookie that proves which browser started it; the sign-in's id is appended. */
const BINDING_COOKIE = "__Host-alter-signin";
/** How long a person has to finish signing in and connecting. */
const PENDING_TTL_SECONDS = 900;

/** The slice of a Workers KV namespace this module uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface HostedEnv {
  OAUTH_KV: KvLike;
  /** Injected by the OAuth library into the default handler's env. */
  OAUTH_PROVIDER: OAuthHelpers;
  /** The agent's key; the tools act as this agent. */
  ALTER_AGENT_API_KEY: string;
  /** Alter app key with idp_users:read, idp_users:write, connect:initiate and grants:write. */
  ALTER_SIGNIN_KEY: string;
  /** Who may sign in: user ids, emails, @domains, or * for anyone the identity provider signs in. */
  ALLOWED_USERS: string;
  /**
   * Optional: the slug of a managed-secret provider in Alter. When set, each
   * person connects their own API key for it instead of an OAuth account.
   */
  ALTER_KEY_PROVIDER?: string;
}

/** What the client's token carries: who signed in and which of their connections the tools use. */
export interface HostedProps {
  userId: string;
  email?: string;
  grantId: string;
}

export interface SignedInUser {
  sub: string;
  email?: string;
  name?: string;
}

export type RedeemResult =
  | { status: "completed"; user: SignedInUser; userToken: string }
  | { status: "failed"; message: string };

/**
 * Alter's redirect sign-in: start a session, send the browser to `authUrl`,
 * and redeem the one-time code Alter returns to `returnUrl`. The caller must
 * redeem only for the browser that started the sign-in.
 */
export interface SignIn {
  /** Throws SignInStartError, with a message fit to show, when no bound sign-in can be started. */
  start(options: { returnUrl: string; state: string }): Promise<{ authUrl: string; sessionToken: string; expiresIn: number }>;
  redeem(sessionToken: string, code: string): Promise<RedeemResult>;
  close(): Promise<void>;
}

/** A sign-in could not be started; `message` is shown to the person. */
export class SignInStartError extends Error {
  override name = "SignInStartError";
}

/** A connection could not be started; `message` is shown to the person. */
export class ConnectStartError extends Error {
  override name = "ConnectStartError";
}

/** One of the signed-in person's connections, delegated to this server's agent. */
export interface Connection {
  grantId: string;
  /** The grant the person delegated from: the agent gives up its access by naming it. */
  parentGrantId: string | null;
  /** The provider account, e.g. the Google email, when Alter knows it. */
  account: string | null;
  /** The scopes the delegation is narrowed to, or null when it is not narrowed. */
  scopeConstraint: readonly string[] | null;
  createdAt: string;
}

/** A Connect session the Worker started. */
export interface ConnectStart {
  /** Where the browser goes to connect. */
  url: string;
  /** Asks Alter how the session ended. Kept by the Worker (encrypted in KV), never sent to the browser. */
  sessionToken: string;
}

/** How a Connect session ended, as Alter reports it. */
export type ConnectOutcome =
  | { status: "connected"; connection: Connection }
  /** Alter reports a finished session, but no connection of the person's delegated to the agent. */
  | { status: "missing" }
  /** Ended without a connection; `code` is Alter's error code, when it gave one. */
  | { status: "failed"; code: string | null }
  /** Not finished yet, or expired. */
  | { status: "unfinished" };

/** The signed-in person's own connections to the provider, delegated to this server's agent. */
export interface Access {
  /** The person's active connections delegated to the agent, newest first, found with their identity-provider token. */
  list(userToken: string): Promise<Connection[]>;
  /**
   * A Connect session that connects the person's account, delegates it to the
   * agent, and brings the browser back to `returnUrl`. Throws
   * ConnectStartError, with a message fit to show, when it cannot be started.
   */
  connect(userToken: string, returnUrl: string): Promise<ConnectStart>;
  /**
   * How the Connect session `sessionToken` ended, from Alter itself and never
   * from the return address, waiting up to `waitMs` for an unfinished one.
   * Throws when it cannot be checked (typically an expired identity-provider token).
   */
  outcome(userToken: string, sessionToken: string, waitMs: number): Promise<ConnectOutcome>;
  /** Removes the agent's access through `connection`; the person's own connection stays. */
  revoke(connection: Connection): Promise<void>;
  close(): Promise<void>;
}

/** What a server requires of a connection before its tools use it. */
export interface ConnectionRules {
  /**
   * Narrow each new delegation to these scopes (Alter's `scopeConstraint`),
   * and use only a delegation narrowed within them. Several servers can then
   * share one provider (Gmail, Calendar and Drive on Google), each with an
   * agent allowed only its own scopes.
   */
  scopes?: readonly string[];
  /** Use only a connection whose account is the email the person signed in with (Google). */
  sameAccountAsSignIn?: boolean;
}

export interface HostedDeps {
  signIn(env: HostedEnv): SignIn;
  access(env: HostedEnv): Access;
}

/** Whether an Alter error carries `code`, in its message or its details. */
function errorMentions(error: unknown, code: string): boolean {
  return error instanceof Error && `${error.message} ${JSON.stringify((error as { details?: unknown }).details ?? "")}`.includes(code);
}

export function alterSignIn(apiKey: string): SignIn {
  const app = new App({ apiKey });
  return {
    async start({ returnUrl, state }) {
      let session: Awaited<ReturnType<App["createAuthSession"]>>;
      try {
        session = await app.createAuthSession({ mode: "redirect", returnUrl, state });
      } catch (error) {
        // Alter refuses a return URL that is not registered on the app (signin_return_url_not_allowed).
        if (errorMentions(error, "signin_return_url_not_allowed")) {
          throw new SignInStartError(`This server is not set up for sign-in yet: its operator must add ${returnUrl} to the Alter app's sign-in return URLs.`);
        }
        throw new SignInStartError("The sign-in could not be started. Try again from your MCP client.");
      }
      // Anything but a redirect session could be finished by whoever holds its link, so refuse it.
      if (session.mode !== "redirect") {
        throw new SignInStartError("This server cannot start a sign-in bound to this browser. Its operator must update it.");
      }
      return { authUrl: session.authUrl, sessionToken: session.sessionToken, expiresIn: session.expiresIn };
    },
    async redeem(sessionToken, code) {
      try {
        const result = await app.redeemAuthSession(sessionToken, code);
        const info = result.userInfo;
        const sub = typeof info.sub === "string" ? info.sub : "";
        if (!sub) return { status: "failed", message: "The identity provider did not return a user id." };
        return {
          status: "completed",
          userToken: result.userToken,
          user: {
            sub,
            ...(typeof info.email === "string" ? { email: info.email } : {}),
            ...(typeof info.name === "string" ? { name: info.name } : {}),
          },
        };
      } catch (error) {
        // The code is single use and short-lived, and Alter burns it on the first attempt.
        // Record why, for the operator: the page shows only a generic message.
        console.warn("Alter sign-in failed:", error instanceof Error ? error.name || "Error" : "Error", error instanceof Error ? error.message : String(error));
        return { status: "failed", message: SIGNIN_FAILED };
      }
    },
    close: () => app.close(),
  };
}

/** The grants `keep` selects, newest first, as connections. */
function connectionsOf(grants: readonly UnifiedGrant[], keep: (grant: UnifiedGrant) => boolean): Connection[] {
  return grants
    .filter(keep)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((grant) => ({
      grantId: grant.grantId,
      parentGrantId: grant.parentGrantId ?? null,
      account: grant.accountIdentifier ?? null,
      scopeConstraint: grant.scopeConstraint ?? null,
      createdAt: grant.createdAt,
    }));
}

/** The person's OAuth connections delegated to the agent. One the agent owns would be everyone's, so it is never listed. */
export function delegatedConnections(grants: readonly UnifiedGrant[]): Connection[] {
  return connectionsOf(grants, (grant) => grant.grantKind === "oauth" && grant.accessVia === "oauth_delegation");
}

/** Gives up the agent's own delegation: the person keeps their connection, and any other agent keeps its access. */
async function revokeOwnDelegation(agent: Agent, connection: Connection): Promise<void> {
  if (!connection.parentGrantId) throw new Error("The connection names no grant it was delegated from.");
  await agent.revokeDelegation(connection.parentGrantId);
}

/** The person's connection that `grantId` names, or the one delegated from it. */
export const connectionNamed = (connections: readonly Connection[], grantId: string) =>
  connections.find((connection) => connection.grantId === grantId) ?? connections.find((connection) => connection.parentGrantId === grantId);

/** An error code safe to show: Alter's codes are short snake_case words. */
const errorCode = (value: unknown) => (typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : null);

/** How often to ask Alter about a Connect session while waiting. */
const CONNECT_POLL_INTERVAL_MS = 1000;

export function alterAccess(env: Pick<HostedEnv, "ALTER_AGENT_API_KEY" | "ALTER_SIGNIN_KEY">, provider: string, scopes?: readonly string[]): Access {
  const agent = new Agent({ apiKey: env.ALTER_AGENT_API_KEY });
  let app: App | undefined;
  let agentId: Promise<string> | undefined;
  // Connect sessions are started, and read back, with the app key: Alter answers a session's outcome only to its app.
  const sessions = () => (app ??= new App({ apiKey: env.ALTER_SIGNIN_KEY }));
  const ownId = () => (agentId ??= agent.me().then((self) => self.id));
  const list = async (userToken: string) => {
    // Without a token the listing would be every person's delegations: never ask for it.
    if (!userToken) throw new Error("No identity-provider token to look up the connection with.");
    // endUserToken scopes the agent's delegated connections to this person; Alter verifies the token.
    const page = await agent.listGrants({ providerId: provider, status: "active", endUserToken: userToken });
    return delegatedConnections(page.grants);
  };
  return {
    list,
    async connect(userToken, returnUrl) {
      const id = await ownId();
      try {
        const session = await sessions().createConnectSession({
          allowedProviders: [provider],
          agent: id,
          userToken,
          returnUrl,
          ...(scopes?.length ? { scopeConstraint: [...scopes] } : {}),
        });
        return { url: session.connectUrl, sessionToken: session.sessionToken };
      } catch (error) {
        // Alter refuses a narrowing outside the provider's configured scopes (invalid_scope_constraint).
        if (scopes?.length && errorMentions(error, "invalid_scope_constraint")) {
          throw new ConnectStartError(
            `This server is not set up to connect accounts yet: its operator must add these scopes to the ${provider} provider in Alter: ${scopes.join(", ")}.`,
          );
        }
        // Alter refuses a delegation this server's agent could not use: its capability allowlist
        // lacks the provider, or a scope the delegation would carry (agent_allowlist_exceeded).
        if (errorMentions(error, "agent_allowlist_exceeded")) {
          throw new ConnectStartError(
            scopes?.length
              ? `This server is not set up to connect accounts yet: its operator must allow this server's agent these ${provider} scopes in Alter: ${scopes.join(", ")}.`
              : `This server is not set up to connect accounts yet: its operator must allow this server's agent every scope of the ${provider} provider in Alter.`,
          );
        }
        throw error;
      }
    },
    async outcome(userToken, sessionToken, waitMs) {
      const id = await ownId();
      let results: Awaited<ReturnType<App["pollConnectSession"]>>;
      try {
        results = await sessions().pollConnectSession(sessionToken, { timeoutMs: waitMs, pollIntervalMs: Math.min(CONNECT_POLL_INTERVAL_MS, waitMs) });
      } catch (error) {
        // A timeout is a ConnectFlowError too: the session has not finished, or it expired.
        if (error instanceof ConnectTimeoutError) return { status: "unfinished" };
        if (error instanceof ConnectFlowError) return { status: "failed", code: errorCode(error.details.error_code) };
        throw error;
      }
      // Only what the session delegated to this server's agent.
      const named = results.filter((result) => result.providerId === provider && result.delegation?.agentId === id);
      if (named.length === 0) return { status: "missing" };
      const connections = await list(userToken);
      for (const result of named) {
        const connection = connectionNamed(connections, result.grantId);
        if (connection) return { status: "connected", connection };
      }
      return { status: "missing" };
    },
    revoke: (connection) => revokeOwnDelegation(agent, connection),
    async close() {
      await agent.close();
      await app?.close();
    },
  };
}

/**
 * The keys this person delegated to the agent, newest first. A key the agent
 * itself owns is listed for every person, so it is never used: everyone would share it.
 */
export function delegatedKeys(grants: readonly UnifiedGrant[], slug: string): Connection[] {
  return connectionsOf(grants, (grant) => grant.grantKind === "managed_secret" && grant.accessVia === "ms_delegation" && grant.managedSecretSlug === slug);
}

/** Access with each person's own API key: they enter it on Alter's page, so this server never sees it. */
export function alterKeyAccess(env: Pick<HostedEnv, "ALTER_AGENT_API_KEY">, slug: string): Access {
  const agent = new Agent({ apiKey: env.ALTER_AGENT_API_KEY });
  const list = async (userToken: string) => {
    if (!userToken) throw new Error("No identity-provider token to look up the connection with.");
    const page = await agent.listGrants({ providerId: slug, status: "active", endUserToken: userToken });
    return delegatedKeys(page.grants, slug);
  };
  return {
    list,
    async connect(userToken, returnUrl) {
      const session = await agent.createManagedSecretConnectSession({ provider: slug, userToken, returnUrl });
      return { url: session.connectUrl, sessionToken: session.sessionToken };
    },
    // The SDK reads back only OAuth Connect sessions. Alter has the person sign in before a key is
    // delegated to the agent, so a key delegated to it is the person's own: the newest is used.
    async outcome(userToken) {
      const [newest] = await list(userToken);
      return newest ? { status: "connected", connection: newest } : { status: "unfinished" };
    },
    revoke: (connection) => revokeOwnDelegation(agent, connection),
    close: () => agent.close(),
  };
}

/** ALLOWED_USERS: user ids, emails, "@example.com" for a whole email domain, or "*" for anyone the identity provider signs in. */
export function parseAllowedUsers(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAllowed(user: SignedInUser, allowed: Set<string>): boolean {
  if (allowed.has("*")) return true;
  if (allowed.has(user.sub.toLowerCase())) return true;
  const email = user.email?.toLowerCase();
  if (!email) return false;
  return allowed.has(email) || allowed.has(email.slice(email.lastIndexOf("@")));
}

// ── The pending sign-in, between the Allow click and the return to the client ─
// Keyed and encrypted by the upstream `state`, which this browser holds and
// Alter echoes back to the return address: reading KV alone reveals neither
// Alter's session token nor the person's identity-provider token.

const SIGNIN_FAILED = "The sign-in failed or expired. Start again from your MCP client.";

/**
 * Every stage keeps `bindingHash`, the SHA-256 of the starting browser's cookie
 * value: every address of the flow checks it, so knowing `state` alone (from a
 * URL, history or a log) reaches nothing.
 */
type Pending =
  /** Waiting for the browser to come back from the identity provider. */
  | { stage: "signin"; sessionToken: string; bindingHash: string }
  /** The return address redeemed the code for the starting browser and is finishing. */
  | { stage: "signedin"; userToken: string; user: SignedInUser; bindingHash: string }
  /** Signed in with no usable connection: sent to Connect, which comes back to CONNECTED_PATH. `connectSession` reads its outcome. */
  | { stage: "connect"; userToken: string; user: SignedInUser; bindingHash: string; connectSession: string };

const encoder = new TextEncoder();

function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(text));
}

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

async function pendingKey(state: string): Promise<string> {
  return `alter-signin:${hex(await sha256(`kv:${state}`))}`;
}

async function cipherKey(state: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await sha256(`key:${state}`), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function savePending(kv: KvLike, state: string, pending: Pending, ttlSeconds = PENDING_TTL_SECONDS): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipherKey(state), encoder.encode(JSON.stringify(pending))),
  );
  const value = btoa(String.fromCharCode(...iv, ...sealed));
  await kv.put(await pendingKey(state), value, { expirationTtl: Math.max(60, Math.min(ttlSeconds, PENDING_TTL_SECONDS)) });
}

export async function loadPending(kv: KvLike, state: string): Promise<Pending | null> {
  const value = await kv.get(await pendingKey(state));
  if (!value) return null;
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await cipherKey(state), bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(plain)) as Pending;
  } catch {
    return null;
  }
}

export async function deletePending(kv: KvLike, state: string): Promise<void> {
  await kv.delete(await pendingKey(state));
}

// ── Confirmed connections ────────────────────────────────────────────────────
// A connection is used only once Alter has reported it as what a Connect
// session made, when the browser that signed in came back from that session.
// One made any other way is never confirmed, so no sign-in picks it up. Keyed
// by a hash of the connection's id; the record holds only whose it is.

async function confirmedKey(grantId: string): Promise<string> {
  return `alter-connection:${hex(await sha256(`connection:${grantId}`))}`;
}

/** Records that `sub`'s own browser brought `grantId` back from Connect. */
export async function confirmConnection(kv: KvLike, grantId: string, sub: string): Promise<void> {
  await kv.put(await confirmedKey(grantId), JSON.stringify({ sub }));
}

async function isConfirmed(kv: KvLike, grantId: string, sub: string): Promise<boolean> {
  const value = await kv.get(await confirmedKey(grantId));
  if (!value) return false;
  try {
    return (JSON.parse(value) as { sub?: unknown }).sub === sub;
  } catch {
    return false;
  }
}

const normalizeEmail = (value: string | null | undefined) => (value ?? "").trim().toLowerCase();

/** Why `connection` may not be used for `user`, or null when it may. */
function ruleBroken(connection: Connection, user: SignedInUser, rules: ConnectionRules): "account" | "scopes" | null {
  if (rules.sameAccountAsSignIn) {
    const email = normalizeEmail(user.email);
    if (!email || normalizeEmail(connection.account) !== email) return "account";
  }
  if (rules.scopes?.length) {
    const allowed = new Set(rules.scopes);
    const narrowed = connection.scopeConstraint ?? [];
    if (narrowed.length === 0 || !narrowed.every((scope) => allowed.has(scope))) return "scopes";
  }
  return null;
}

/** The person's newest connection that this server may use: confirmed, and within its rules. */
async function usableConnection(kv: KvLike, connections: readonly Connection[], user: SignedInUser, rules: ConnectionRules): Promise<Connection | null> {
  for (const connection of connections) {
    if (ruleBroken(connection, user, rules)) continue;
    if (await isConfirmed(kv, connection.grantId, user.sub)) return connection;
  }
  return null;
}

// ── The binding cookie: which browser started this sign-in ──────────────────
// The OAuth library binds its upstream `state` to the browser with a cookie of
// its own, but that cookie's value is derived from `state`, so anyone who learns
// `state` can forge it. The Worker sets its own cookie beside the library's: a
// random value only this browser receives, whose hash is kept in the pending
// record. Every address of the flow requires it, until the flow ends.
// One cookie per sign-in, so two tabs do not replace each other's.

// The pending record is saved again at each step (and at each new try at
// Connect), each time for PENDING_TTL_SECONDS; the cookie lasts three times
// that, longer than a sign-in takes.
const BINDING_COOKIE_MAX_AGE = 3 * PENDING_TTL_SECONDS;

async function bindingCookieName(state: string): Promise<string> {
  return `${BINDING_COOKIE}-${hex(await sha256(`cookie:${state}`)).slice(0, 16)}`;
}

const bindingHash = async (value: string) => hex(await sha256(`binding:${value}`));

function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator !== -1 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

/** Whether this request comes from the browser that started the sign-in `state` names. */
async function startedInThisBrowser(request: Request, state: string, expectedHash: string): Promise<boolean> {
  const value = readCookie(request, await bindingCookieName(state));
  return Boolean(value) && typeof expectedHash === "string" && sameText(await bindingHash(value as string), expectedHash);
}

/** Adds the header that removes this sign-in's binding cookie, once the flow has ended. */
async function clearBinding(headers: Headers, state: string): Promise<Headers> {
  headers.append("Set-Cookie", `${await bindingCookieName(state)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  return headers;
}

// ── Pages ───────────────────────────────────────────────────────────────────

export interface HostedUi {
  /** e.g. "Alter Gmail MCP" */
  title: string;
  /** What each person connects, e.g. "Gmail" */
  accountName: string;
}

/** What the sign-in pages show, and what the server requires of a connection. */
export type HostedSite = HostedUi & ConnectionRules;

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#111}
h1{font-size:1.4rem}button{font:inherit;padding:.5rem 1.1rem;margin-right:.5rem;border-radius:6px;border:1px solid #111;cursor:pointer}
button.primary{background:#111;color:#fff}.note{color:#555;font-size:.9rem}.warn{background:#fff4e5;padding:.6rem .8rem;border-radius:6px}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style><body>${body}</body></html>`;
}

/** A page with no script: every step of the flow is a plain link, form or redirect. */
function html(body: string, status: number, headers: Headers): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    // No form-action: the forms' responses redirect to Alter, which a form-action list would block.
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  headers.set("X-Frame-Options", "DENY");
  // The return address carries a one-time code in its URL.
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(body, { status, headers });
}

export function consentPage(ui: HostedUi, details: ConsentDescription, handle: string): string {
  const client = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>Access goes to an app on this computer.</strong> Continue only if you just started connecting from it.</p>`
    : "";
  return page(
    `Connect ${client}`,
    `<h1>Allow ${client} to use ${escapeHtml(ui.title)} as you?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>${loopback}
<p>Next you sign in with your account. ${escapeHtml(ui.title)} then works with your own ${escapeHtml(ui.accountName)}, within the policies set in Alter.</p>
<form method="post" action="${AUTHORIZE_PATH}"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button class="primary" name="decision" value="approve">Allow and sign in</button><button name="decision" value="deny">Deny</button></form>`,
  );
}

/**
 * Shown to a signed-in person who has not connected yet, when the first trip
 * to Connect did not finish (or on a reload). The button starts a new Connect
 * session in this tab; Connect then brings the browser back here.
 */
export function connectPage(site: HostedSite, state: string, user: SignedInUser, notice?: string): string {
  const name = escapeHtml(site.accountName);
  const which = site.sameAccountAsSignIn && user.email
    ? `<p>Connect the ${name} account you signed in with, <strong>${escapeHtml(user.email)}</strong>.</p>`
    : "";
  return page(
    `Connect your ${site.accountName}`,
    `<h1>Connect your ${name}</h1>${notice ? `\n<p class="warn">${escapeHtml(notice)}</p>` : ""}
<p>You are signed in. One more step: connect your own ${name} to ${escapeHtml(site.title)}. Alter stores the credential and this server never sees it; every request is checked against the policies set in Alter and recorded.</p>${which}
<form method="post" action="${CONNECT_PATH}"><input type="hidden" name="state" value="${escapeHtml(state)}">
<button class="primary">Connect ${name}</button></form>
<p class="note">Never complete a connect link someone sent you.</p>`,
  );
}

function connectResponse(site: HostedSite, state: string, user: SignedInUser, notice?: string, status = 200): Response {
  return html(connectPage(site, state, user, notice), status, new Headers());
}

/** Where Connect brings the browser back for this sign-in. Alter adds the outcome to the query, which the Worker does not trust. */
const connectedUrl = (origin: string, state: string) => `${origin}${CONNECTED_PATH}?${new URLSearchParams({ state })}`;

/** A 302 that keeps the cookies in `headers`. No referrer: the return address carries a one-time code. */
function redirect(location: string, headers: Headers): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

function errorPage(message: string, status = 400, headers = new Headers()): Response {
  return html(page("Cannot connect", `<h1>Cannot connect</h1><p>${escapeHtml(message)}</p>`), status, headers);
}

// ── The default handler: /authorize, the return addresses and Connect ───────

function isAuthorizationError(error: unknown): error is Error & { redirectTo?: string; description?: string } {
  return error instanceof Error && error.name === "AuthorizationError";
}

export async function handleAuthorize(request: Request, env: HostedEnv, site: HostedSite, deps: HostedDeps): Promise<Response> {
  const url = new URL(request.url);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(site, details, consent.handle), 200, consent.headers);
    }

    if (url.pathname === AUTHORIZE_PATH && request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const upstream = await oauth.beginUpstream(approved.request, { headers: approved.headers });
      const signIn = deps.signIn(env);
      try {
        const session = await signIn.start({ returnUrl: `${url.origin}${RETURN_PATH}`, state: upstream.state });
        // Only this response, so only this browser, ever carries the binding value; KV keeps its hash.
        const binding = hex(crypto.getRandomValues(new Uint8Array(32)));
        await savePending(env.OAUTH_KV, upstream.state, {
          stage: "signin",
          sessionToken: session.sessionToken,
          bindingHash: await bindingHash(binding),
        });
        upstream.headers.append(
          "Set-Cookie",
          `${await bindingCookieName(upstream.state)}=${binding}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${BINDING_COOKIE_MAX_AGE}`,
        );
        // Straight to the identity provider, in this tab.
        return redirect(session.authUrl, upstream.headers);
      } finally {
        await signIn.close();
      }
    }

    if (url.pathname === RETURN_PATH && request.method === "GET") {
      return await signInReturn(request, url, env, site, deps);
    }

    if (url.pathname === CONNECTED_PATH && request.method === "GET") {
      return await connectReturn(request, url, env, site, deps);
    }

    if (url.pathname === CONNECT_PATH && request.method === "POST") {
      return await connectAgain(request, url, env, site, deps);
    }

    return new Response("Not found", { status: 404 });
  } catch (error) {
    if (isAuthorizationError(error)) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return errorPage(error.description ?? error.message);
    }
    if (error instanceof Error && error.name === "CimdFetchError") return errorPage("This app could not be verified.");
    if (error instanceof SignInStartError || error instanceof ConnectStartError) return errorPage(error.message, 502);
    throw error;
  }
}

/** How a signed-in person's sign-in ends, or continues to Connect. */
type Outcome =
  | { kind: "finished"; redirectTo: string; headers: Headers }
  | { kind: "refused"; status: number; message: string; headers: Headers }
  | { kind: "connect"; connectUrl: string };

/** Ends the flow with a token: the library consumes the state, then the pending record goes. */
async function finishFor(request: Request, state: string, env: HostedEnv, user: SignedInUser, grantId: string): Promise<Outcome> {
  const oauth = env.OAUTH_PROVIDER;
  const resumed = await oauth.finishUpstream(request);
  await deletePending(env.OAUTH_KV, state);
  const original: AuthRequest = resumed.request;
  const props: HostedProps = { userId: user.sub, ...(user.email ? { email: user.email } : {}), grantId };
  const { redirectTo } = await oauth.completeAuthorization({ request: original, userId: user.sub, metadata: {}, scope: original.scope, props });
  return { kind: "finished", redirectTo, headers: await clearBinding(resumed.headers, state) };
}

/** Ends the flow without a token. */
async function refuseFor(request: Request, state: string, env: HostedEnv, status: number, message: string): Promise<Outcome> {
  const resumed = await env.OAUTH_PROVIDER.finishUpstream(request);
  await deletePending(env.OAUTH_KV, state);
  return { kind: "refused", status, message, headers: await clearBinding(resumed.headers, state) };
}

function respond(outcome: Outcome): Response {
  if (outcome.kind === "finished") return redirect(outcome.redirectTo, outcome.headers);
  if (outcome.kind === "refused") return errorPage(outcome.message, outcome.status, outcome.headers);
  // Connect, in this tab. It comes back to CONNECTED_PATH.
  return redirect(outcome.connectUrl, new Headers());
}

/** Whoever signed in: refused, finished with their own confirmed connection, or sent to Connect to make one. */
async function resolveSignedIn(
  request: Request,
  state: string,
  env: HostedEnv,
  site: HostedSite,
  access: Access,
  signedIn: { userToken: string; user: SignedInUser; bindingHash: string },
): Promise<Outcome> {
  const { userToken, user, bindingHash } = signedIn;
  if (!isAllowed(user, parseAllowedUsers(env.ALLOWED_USERS))) return refuseFor(request, state, env, 403, "This account may not use this server.");
  if (site.sameAccountAsSignIn && !normalizeEmail(user.email)) {
    return refuseFor(request, state, env, 403, `Your sign-in did not include an email address, so ${site.title} cannot check which ${site.accountName} account is yours. Sign in with an account that has one.`);
  }
  const found = await usableConnection(env.OAUTH_KV, await access.list(userToken), user, site);
  if (found) return finishFor(request, state, env, user, found.grantId);
  const started = await access.connect(userToken, connectedUrl(new URL(request.url).origin, state));
  await savePending(env.OAUTH_KV, state, { stage: "connect", userToken, user, bindingHash, connectSession: started.sessionToken });
  return { kind: "connect", connectUrl: started.url };
}

/**
 * The browser, back from the identity provider with Alter's one-time `code`
 * (or an `error`) and the `state` this Worker chose. Nothing is redeemed, and
 * the pending sign-in is left untouched, unless this browser holds the binding
 * cookie set when the sign-in started: a person who was sent someone else's
 * sign-in link arrives here without it. Someone with a connection goes
 * straight back to the client; someone without one goes to Connect.
 */
async function signInReturn(request: Request, url: URL, env: HostedEnv, site: HostedSite, deps: HostedDeps): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const pending = state ? await loadPending(env.OAUTH_KV, state) : null;
  if (!pending) return errorPage("This sign-in expired. Start again from your MCP client.", 410);
  const fromThisBrowser = await startedInThisBrowser(request, state, pending.bindingHash);
  // A reload or Back while connecting offers Connect again; nothing is redeemed twice.
  if (pending.stage === "connect" && fromThisBrowser) return connectResponse(site, state, pending.user);
  if (pending.stage !== "signin") return errorPage("This sign-in was already completed. If you are not connected, start again from your MCP client.", 409);
  if (!fromThisBrowser) {
    return errorPage(
      "This sign-in was not started in this browser, so it was not completed and nobody was given access. If someone sent you this link, do not try again. To connect your own app, start from your MCP client.",
      403,
    );
  }

  const { bindingHash } = pending;
  const failed = async (message: string): Promise<Response> => {
    const headers = new Headers();
    // A second request racing a successful one must not undo it, nor clear the cookie it still needs.
    if ((await loadPending(env.OAUTH_KV, state))?.stage === "signin") {
      await deletePending(env.OAUTH_KV, state);
      await clearBinding(headers, state);
    }
    return html(page("Sign-in failed", `<h1>Sign-in failed</h1><p>${escapeHtml(message)}</p>`), 400, headers);
  };

  const code = url.searchParams.get("code") ?? "";
  if (url.searchParams.get("error") || !code) return failed(SIGNIN_FAILED);

  const signIn = deps.signIn(env);
  let result: RedeemResult;
  try {
    result = await signIn.redeem(pending.sessionToken, code);
  } finally {
    await signIn.close();
  }
  if (result.status === "failed") return failed(result.message);
  // Recorded first, so a replay of this address finds the code already used.
  const signedIn = { userToken: result.userToken, user: result.user, bindingHash };
  await savePending(env.OAUTH_KV, state, { stage: "signedin", ...signedIn });

  const access = deps.access(env);
  try {
    return respond(await resolveSignedIn(request, state, env, site, access, signedIn));
  } catch (error) {
    if (isAuthorizationError(error)) throw error;
    await deletePending(env.OAUTH_KV, state);
    const headers = await clearBinding(new Headers(), state);
    if (error instanceof ConnectStartError) return errorPage(error.message, 502, headers);
    console.warn("Finishing the sign-in failed:", error instanceof Error ? error.message : String(error));
    return errorPage("The sign-in could not be finished. Start again from your MCP client.", 502, headers);
  } finally {
    await access.close();
  }
}

/** How long to wait for Alter to report a Connect session the browser came back from. */
export const CONNECT_WAIT_MS = 5000;
/** When the return address says Connect failed: Alter is asked once, since the address alone proves nothing. */
export const CONNECT_FAILED_WAIT_MS = 1000;

/**
 * The browser, back from Alter's Connect. Only the browser that started the
 * sign-in may finish it. The query is not trusted, since anyone can visit
 * this address: the Worker asks Alter how this sign-in's Connect session
 * ended, and finishes only with the connection Alter reports, when it is the
 * signed-in person's own and meets this server's rules. A return in any other
 * browser finishes nothing and changes nothing.
 */
async function connectReturn(request: Request, url: URL, env: HostedEnv, site: HostedSite, deps: HostedDeps): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const pending = state ? await loadPending(env.OAUTH_KV, state) : null;
  if (!pending) return errorPage("This sign-in expired, so nobody was given access. Start again from your MCP client.", 410);

  if (!(await startedInThisBrowser(request, state, pending.bindingHash))) {
    return errorPage(
      "This connect link was started in another browser, so it cannot finish this sign-in. If someone sent you this link, do not use it. To connect your own app, start from your MCP client.",
      403,
    );
  }
  if (pending.stage !== "connect") return errorPage("This sign-in was already completed. If you are not connected, start again from your MCP client.", 409);
  const { user } = pending;

  const access = deps.access(env);
  try {
    let outcome: ConnectOutcome;
    try {
      const waitMs = url.searchParams.has("alter_connect_error") ? CONNECT_FAILED_WAIT_MS : CONNECT_WAIT_MS;
      outcome = await access.outcome(pending.userToken, pending.connectSession, waitMs);
    } catch (error) {
      // Typically the identity-provider token expired while connecting.
      console.warn("Reading the Connect outcome failed:", error instanceof Error ? error.message : String(error));
      return respond(await refuseFor(request, state, env, 400, "The sign-in expired before the connection finished. Start again from your MCP client."));
    }
    if (outcome.status === "unfinished" || outcome.status === "failed") {
      const code = outcome.status === "failed" ? errorCode(outcome.code) : null;
      return connectResponse(site, state, user, `Connecting your ${site.accountName} did not finish${code ? ` (${code})` : ""}. You can try again.`, 400);
    }
    if (outcome.status === "missing") {
      return connectResponse(site, state, user, `The new ${site.accountName} connection could not be found. Try connecting again.`, 409);
    }
    const { connection } = outcome;

    const broken = ruleBroken(connection, user, site);
    if (broken) {
      // Not one this server may use, so the agent gives it up rather than keep an unused grant.
      await access.revoke(connection).catch((error: unknown) => {
        console.warn("Giving up a connection this server may not use failed:", error instanceof Error ? error.message : String(error));
      });
      const notice =
        broken === "account"
          ? `You signed in as ${user.email ?? "an account without an email"}, but connected ${site.accountName} as ${connection.account ?? "another account"}. Connect the ${site.accountName} account you signed in with.`
          : `That ${site.accountName} connection was not limited to what ${site.title} uses. Connect again.`;
      return connectResponse(site, state, user, notice, 409);
    }

    await confirmConnection(env.OAUTH_KV, connection.grantId, user.sub);
    return respond(await finishFor(request, state, env, user, connection.grantId));
  } finally {
    await access.close();
  }
}

/** The Connect page's button: a new Connect session for the person signed in in this browser. */
async function connectAgain(request: Request, url: URL, env: HostedEnv, site: HostedSite, deps: HostedDeps): Promise<Response> {
  const form = await request.formData();
  const state = String(form.get("state") ?? "");
  const pending = state ? await loadPending(env.OAUTH_KV, state) : null;
  if (!pending) return errorPage("This sign-in expired. Start again from your MCP client.", 410);
  if (!(await startedInThisBrowser(request, state, pending.bindingHash))) {
    return errorPage("This sign-in was not started in this browser. Start again from your MCP client.", 403);
  }
  if (pending.stage !== "connect") return errorPage("This sign-in was already completed. If you are not connected, start again from your MCP client.", 409);
  const access = deps.access(env);
  try {
    const started = await access.connect(pending.userToken, connectedUrl(url.origin, state));
    // The way back reads this session's outcome, not the earlier one's.
    await savePending(env.OAUTH_KV, state, { ...pending, connectSession: started.sessionToken });
    return redirect(started.url, new Headers());
  } finally {
    await access.close();
  }
}

// ── The MCP endpoint ────────────────────────────────────────────────────────

/** Stateless Streamable HTTP: every request gets a fresh server, so the Worker keeps no session. */
export async function serveMcp(request: Request, made: { server: McpServer; close?: () => Promise<void> }): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await made.server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await made.server.close().catch(() => undefined);
    await made.close?.().catch(() => undefined);
  }
}

/** A token issued before connections were pinned (or otherwise without one): make the client sign in again. */
function reauthenticate(request: Request): Response {
  const origin = new URL(request.url).origin;
  return new Response(JSON.stringify({ error: "invalid_token", error_description: "Sign in again to connect your account." }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"`,
    },
  });
}

// ── The Worker ──────────────────────────────────────────────────────────────

export interface HostedConfig<E> extends HostedUi, ConnectionRules {
  /** The OAuth provider id in Alter, e.g. "google". */
  provider: string;
  /** A server whose tools act through the signed-in person's connection `grantId`. */
  makeServer(env: E, grantId: string): { server: McpServer; close?: () => Promise<void> };
}

interface Fetcher<E> {
  fetch(request: Request, env: E, ctx: unknown): Response | Promise<Response>;
}

type WorkerEnv = Omit<HostedEnv, "OAUTH_PROVIDER">;

export function providerOptions<E extends WorkerEnv>(origin: string, config: HostedConfig<E>, deps?: HostedDeps): OAuthProviderOptions<E> {
  const resolved: HostedDeps = deps ?? {
    signIn: (env) => alterSignIn(env.ALTER_SIGNIN_KEY),
    access: (env) => {
      const keyProvider = env.ALTER_KEY_PROVIDER?.trim();
      return keyProvider ? alterKeyAccess(env, keyProvider) : alterAccess(env, config.provider, config.scopes);
    },
  };
  return {
    apiRoute: MCP_PATH,
    apiHandler: {
      fetch: (request: Request, env: E, ctx: { props?: Partial<HostedProps> }) => {
        // A blank id would fall back to "any connection of this provider": never serve one.
        const grantId = typeof ctx.props?.grantId === "string" ? ctx.props.grantId.trim() : "";
        if (!grantId) return reauthenticate(request);
        return serveMcp(request, config.makeServer(env, grantId));
      },
    },
    defaultHandler: {
      fetch: (request: Request, env: E) =>
        handleAuthorize(
          request,
          env as unknown as HostedEnv,
          { title: config.title, accountName: config.accountName, scopes: config.scopes, sameAccountAsSignIn: config.sameAccountAsSignIn },
          resolved,
        ),
    },
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin] },
  } as OAuthProviderOptions<E>;
}

/**
 * The Worker's fetch handler. The provider is built on first use per origin,
 * so the resource URL is the address the Worker is reached at, with nothing to
 * configure.
 */
export function hostedWorker<E extends WorkerEnv>(
  createProvider: (options: OAuthProviderOptions<E>) => Fetcher<E>,
  config: HostedConfig<E>,
): Fetcher<E> {
  const providers = new Map<string, Fetcher<E>>();
  return {
    fetch(request, env, ctx) {
      const origin = new URL(request.url).origin;
      let provider = providers.get(origin);
      if (!provider) {
        provider = createProvider(providerOptions(origin, config));
        providers.set(origin, provider);
      }
      return provider.fetch(request, env, ctx);
    },
  };
}
