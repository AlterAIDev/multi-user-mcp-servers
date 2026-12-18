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
//                          with no connection yet is offered Connect first,
//                          on a page that polls until the connection exists
//
// The sign-in is bound to the browser that started it. Alter sends the
// one-time code to this Worker's own return address, in the browser that
// signed in, and the Worker redeems it only when that browser also holds the
// cookie set with the sign-in page. A sign-in link forwarded to someone else
// therefore gives the sender nothing: the other person's browser has no
// cookie, and the sender's browser never receives the code.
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
import { Agent, App } from "@alter-ai/alter-sdk";
import type { UnifiedGrantListResult } from "@alter-ai/alter-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

type UnifiedGrant = UnifiedGrantListResult["grants"][number];

export const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
const WAIT_PATH = "/authorize/wait";
/**
 * Where Alter sends the browser after the identity provider's login. The full
 * URL (the Worker's origin plus this path) must be registered on the Alter app
 * as a sign-in return URL.
 */
export const RETURN_PATH = "/authorize/return";
/** The per-sign-in cookie that proves which browser started it; the sign-in's id is appended. */
const BINDING_COOKIE = "__Host-alter-signin";
/** How long one poll waits before answering "still pending". */
const POLL_WINDOW_MS = 20_000;
const CONNECT_CHECK_INTERVAL_MS = 2_500;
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

/** The signed-in person's own connection to the provider, delegated to this server's agent. */
export interface Access {
  /** The person's active delegated connection, found with their identity-provider token, or null. */
  find(userToken: string): Promise<{ grantId: string } | null>;
  /** A Connect link that connects the person's account and delegates it to the agent. */
  connect(userToken: string): Promise<string>;
  close(): Promise<void>;
}

export interface HostedDeps {
  signIn(env: HostedEnv): SignIn;
  access(env: HostedEnv): Access;
  /** Overridable for tests. */
  pollWindowMs?: number;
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
        if (error instanceof Error && /signin_return_url_not_allowed/.test(`${error.message} ${JSON.stringify((error as { details?: unknown }).details ?? "")}`)) {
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

export function alterAccess(env: Pick<HostedEnv, "ALTER_AGENT_API_KEY" | "ALTER_SIGNIN_KEY">, provider: string): Access {
  const agent = new Agent({ apiKey: env.ALTER_AGENT_API_KEY });
  let app: App | undefined;
  return {
    async find(userToken) {
      // Without a token the listing would be every person's delegations: never ask for it.
      if (!userToken) throw new Error("No identity-provider token to look up the connection with.");
      // endUserToken scopes the agent's delegated connections to this person; Alter verifies the token.
      const page = await agent.listGrants({ providerId: provider, status: "active", endUserToken: userToken });
      const mine = page.grants
        .filter((grant) => grant.grantKind === "oauth" && grant.accessVia === "oauth_delegation")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return mine[0] ? { grantId: mine[0].grantId } : null;
    },
    async connect(userToken) {
      const self = await agent.me();
      app ??= new App({ apiKey: env.ALTER_SIGNIN_KEY });
      const session = await app.createConnectSession({ allowedProviders: [provider], agent: self.id, userToken });
      return session.connectUrl;
    },
    async close() {
      await agent.close();
      await app?.close();
    },
  };
}

/**
 * The newest key this person delegated to the agent. A key the agent itself
 * owns is listed for every person, so it is never used: everyone would share it.
 */
export function newestDelegatedKey(grants: readonly UnifiedGrant[], slug: string): { grantId: string } | null {
  const mine = grants
    .filter((grant) => grant.grantKind === "managed_secret" && grant.accessVia === "ms_delegation" && grant.managedSecretSlug === slug)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return mine[0] ? { grantId: mine[0].grantId } : null;
}

/** Access with each person's own API key: they enter it on Alter's page, so this server never sees it. */
export function alterKeyAccess(env: Pick<HostedEnv, "ALTER_AGENT_API_KEY">, slug: string): Access {
  const agent = new Agent({ apiKey: env.ALTER_AGENT_API_KEY });
  return {
    async find(userToken) {
      if (!userToken) throw new Error("No identity-provider token to look up the connection with.");
      const page = await agent.listGrants({ providerId: slug, status: "active", endUserToken: userToken });
      return newestDelegatedKey(page.grants, slug);
    },
    async connect(userToken) {
      const session = await agent.createManagedSecretConnectSession({ provider: slug, userToken });
      return session.connectUrl;
    },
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

// ── The pending sign-in, between the Allow click and the last poll ──────────
// Keyed and encrypted by the upstream `state`, which this browser holds and
// Alter echoes back to the return address: reading KV alone reveals neither
// Alter's session token nor the person's identity-provider token.

const SIGNIN_FAILED = "The sign-in failed or expired. Start again from your MCP client.";

/**
 * Every stage keeps `bindingHash`, the SHA-256 of the starting browser's cookie
 * value: the return address and every poll check it, so knowing `state` alone
 * (from a URL, history or a log) reaches nothing.
 */
type Pending =
  /** Waiting for the browser to come back from the identity provider. */
  | { stage: "signin"; sessionToken: string; bindingHash: string }
  /** The return address redeemed the code for the starting browser and is finishing. */
  | { stage: "signedin"; userToken: string; user: SignedInUser; bindingHash: string }
  /** Signed in with no connection yet: the Connect page polls until there is one. */
  | { stage: "connect"; userToken: string; user: SignedInUser; connectUrl: string; bindingHash: string };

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

// ── The binding cookie: which browser started this sign-in ──────────────────
// The OAuth library binds its upstream `state` to the browser with a cookie of
// its own, but that cookie's value is derived from `state`, so anyone who learns
// `state` can forge it. The Worker sets its own cookie beside the library's: a
// random value only this browser receives, whose hash is kept in the pending
// record. The return address and every poll require it, until the flow ends.
// One cookie per sign-in, so two tabs do not replace each other's.

// The pending record is saved at most three times (sign-in, signed in, connect),
// each with a fresh TTL, so the cookie outlives every one of them.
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

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#111}
h1{font-size:1.4rem}button{font:inherit;padding:.5rem 1.1rem;margin-right:.5rem;border-radius:6px;border:1px solid #111;cursor:pointer}
button.primary{background:#111;color:#fff}.note{color:#555;font-size:.9rem}.warn{background:#fff4e5;padding:.6rem .8rem;border-radius:6px}`;

function page(title: string, body: string, nonce?: string, script?: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style><body>${body}${script && nonce ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
}

function html(body: string, status: number, headers: Headers, nonce?: string): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; connect-src 'self'; ` : ""}frame-ancestors 'none'; base-uri 'none'`,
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

/** A value for an inline script, with `<` escaped so no value can end the script element. */
const scriptValue = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * Shown only to a person who has signed in and has no connection yet. Connect
 * opens in a popup; this page polls until the new connection exists, then
 * returns to the client.
 */
export function connectPage(ui: HostedUi, state: string, connectUrl: string, nonce: string): string {
  const script = `const state=${scriptValue(state)},connectUrl=${scriptValue(connectUrl)};
const status=document.getElementById("status");
document.getElementById("go").addEventListener("click",()=>{if(!window.open(connectUrl,"alter","popup,width=520,height=720"))location.href=connectUrl;});
async function wait(){for(;;){let r;try{r=await fetch(${scriptValue(WAIT_PATH)}+"?state="+encodeURIComponent(state),{credentials:"same-origin"});}catch{await new Promise(s=>setTimeout(s,2000));continue;}
const d=await r.json().catch(()=>({}));
if(r.status===202)continue;
if(r.ok&&d.redirectTo){status.textContent="Done. Returning to your app…";location.replace(d.redirectTo);return;}
status.textContent=d.error||"Sign-in failed. Start again from your MCP client.";return;}}
wait();`;
  const name = escapeHtml(ui.accountName);
  return page(
    `Connect your ${ui.accountName}`,
    `<h1>Connect your ${name}</h1>
<p>You are signed in. One more step: connect your own ${name} to ${escapeHtml(ui.title)}. Alter stores the credential and this server never sees it; every request is checked against the policies set in Alter and recorded.</p>
<p><button class="primary" id="go">Connect ${name}</button></p>
<p id="status" role="status"></p>
<p class="note">This page continues on its own once you have connected. Never complete a connect link someone sent you.</p>`,
    nonce,
    script,
  );
}

function connectResponse(ui: HostedUi, state: string, connectUrl: string): Response {
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  return html(connectPage(ui, state, connectUrl, nonce), 200, new Headers(), nonce);
}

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

const json = (body: unknown, status: number, headers = new Headers()) => {
  headers.set("Content-Type", "application/json");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The default handler: /authorize and the sign-in poll ────────────────────

function isAuthorizationError(error: unknown): error is Error & { redirectTo?: string; description?: string } {
  return error instanceof Error && error.name === "AuthorizationError";
}

export async function handleAuthorize(request: Request, env: HostedEnv, ui: HostedUi, deps: HostedDeps): Promise<Response> {
  const url = new URL(request.url);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (url.pathname === AUTHORIZE_PATH && request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(ui, details, consent.handle), 200, consent.headers);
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
      return await signInReturn(request, url, env, ui, deps);
    }

    if (url.pathname === WAIT_PATH && request.method === "GET") {
      return await poll(request, url.searchParams.get("state") ?? "", env, deps);
    }

    return new Response("Not found", { status: 404 });
  } catch (error) {
    if (isAuthorizationError(error)) {
      if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (url.pathname === WAIT_PATH) return json({ error: error.description ?? error.message }, 400);
      return errorPage(error.description ?? error.message);
    }
    if (error instanceof Error && error.name === "CimdFetchError") return errorPage("This app could not be verified.");
    if (error instanceof SignInStartError) return errorPage(error.message, 502);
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

/** Whoever signed in: refused, finished with their own connection, or offered Connect to make one. */
async function resolveSignedIn(
  request: Request,
  state: string,
  env: HostedEnv,
  access: Access,
  signedIn: { userToken: string; user: SignedInUser; bindingHash: string },
): Promise<Outcome> {
  if (!isAllowed(signedIn.user, parseAllowedUsers(env.ALLOWED_USERS))) return refuseFor(request, state, env, 403, "This account may not use this server.");
  const found = await access.find(signedIn.userToken);
  if (found) return finishFor(request, state, env, signedIn.user, found.grantId);
  const connectUrl = await access.connect(signedIn.userToken);
  const { userToken, user, bindingHash } = signedIn;
  await savePending(env.OAUTH_KV, state, { stage: "connect", userToken, user, connectUrl, bindingHash });
  return { kind: "connect", connectUrl };
}

/**
 * The browser, back from the identity provider with Alter's one-time `code`
 * (or an `error`) and the `state` this Worker chose. Nothing is redeemed, and
 * the pending sign-in is left untouched, unless this browser holds the binding
 * cookie set when the sign-in started: a person who was sent someone else's
 * sign-in link arrives here without it. Someone with a connection goes
 * straight back to the client; someone without one is shown Connect.
 */
async function signInReturn(request: Request, url: URL, env: HostedEnv, ui: HostedUi, deps: HostedDeps): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const pending = state ? await loadPending(env.OAUTH_KV, state) : null;
  if (!pending) return errorPage("This sign-in expired. Start again from your MCP client.", 410);
  const fromThisBrowser = await startedInThisBrowser(request, state, pending.bindingHash);
  // Reloading the Connect page shows it again; nothing is redeemed twice.
  if (pending.stage === "connect" && fromThisBrowser) return connectResponse(ui, state, pending.connectUrl);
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
  let outcome: Outcome;
  try {
    outcome = await resolveSignedIn(request, state, env, access, signedIn);
  } catch (error) {
    if (isAuthorizationError(error)) throw error;
    console.warn("Finishing the sign-in failed:", error instanceof Error ? error.message : String(error));
    await deletePending(env.OAUTH_KV, state);
    return errorPage("The sign-in could not be finished. Start again from your MCP client.", 502, await clearBinding(new Headers(), state));
  } finally {
    await access.close();
  }
  if (outcome.kind === "finished") return redirect(outcome.redirectTo, outcome.headers);
  if (outcome.kind === "refused") return errorPage(outcome.message, outcome.status, outcome.headers);
  return connectResponse(ui, state, outcome.connectUrl);
}

/** The Connect page's poll: only the browser that started the sign-in may follow it. */
async function poll(request: Request, state: string, env: HostedEnv, deps: HostedDeps): Promise<Response> {
  const pending = state ? await loadPending(env.OAUTH_KV, state) : null;
  if (!pending) return json({ error: "This sign-in expired. Start again from your MCP client." }, 410);
  // Not someone who has only learned `state`. Refused without touching the pending record.
  if (!(await startedInThisBrowser(request, state, pending.bindingHash))) {
    return json({ error: "This sign-in was not started in this browser. Start again from your MCP client." }, 403);
  }
  // Before the return address has run there is nothing to do: only it redeems, in the starting browser.
  if (pending.stage === "signin") return json({ status: "pending" }, 202);

  const asJson = (outcome: Outcome): Response => {
    if (outcome.kind === "finished") return json({ redirectTo: outcome.redirectTo }, 200, outcome.headers);
    if (outcome.kind === "refused") return json({ error: outcome.message }, outcome.status, outcome.headers);
    return json({ status: "connect", connectUrl: outcome.connectUrl }, 202);
  };
  const deadline = Date.now() + (deps.pollWindowMs ?? POLL_WINDOW_MS);
  const access = deps.access(env);
  try {
    // Normally the return address finishes this stage; a poll can, if that request stopped part way.
    if (pending.stage === "signedin") return asJson(await resolveSignedIn(request, state, env, access, pending));
    const connecting = pending;

    // stage "connect": wait for the person's new connection to appear.
    for (;;) {
      let found: { grantId: string } | null;
      try {
        found = await access.find(connecting.userToken);
      } catch {
        // Typically the identity-provider token expired while connecting.
        return asJson(await refuseFor(request, state, env, 400, "The sign-in expired before the connection finished. Start again from your MCP client."));
      }
      if (found) return asJson(await finishFor(request, state, env, connecting.user, found.grantId));
      if (Date.now() + CONNECT_CHECK_INTERVAL_MS > deadline) break;
      await sleep(CONNECT_CHECK_INTERVAL_MS);
    }
    return json({ status: "connect", connectUrl: connecting.connectUrl }, 202);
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

export interface HostedConfig<E> extends HostedUi {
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
      return keyProvider ? alterKeyAccess(env, keyProvider) : alterAccess(env, config.provider);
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
        handleAuthorize(request, env as unknown as HostedEnv, { title: config.title, accountName: config.accountName }, resolved),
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
