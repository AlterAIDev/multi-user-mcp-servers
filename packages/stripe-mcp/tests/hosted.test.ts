// Tests for the shared src/hosted.ts (identical in every server package).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Agent, App, ConnectDeniedError, ConnectTimeoutError } from "@alter-ai/alter-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { ApprovalNotFoundError, connectionThreadId, createAlterCaller, describeError } from "../src/alter.js";

import {
  type Access,
  type Connection,
  type ConnectionRules,
  type ConnectOutcome,
  type HostedEnv,
  type KvLike,
  type RedeemResult,
  type SignIn,
  CONNECT_FAILED_WAIT_MS,
  CONNECT_WAIT_MS,
  ConnectStartError,
  SignInStartError,
  alterAccess,
  alterKeyAccess,
  confirmConnection,
  consentPage,
  delegatedConnections,
  delegatedKeys,
  handleAuthorize,
  hostedWorker,
  isAllowed,
  loadPending,
  parseAllowedUsers,
  providerOptions,
  savePending,
  serveMcp,
} from "../src/hosted.js";

const ORIGIN = "https://mcp.example.com";
const UI = { title: "Alter Gmail MCP", accountName: "Gmail" };
const STATE = "upstream-state-123";
const AUTH_REQUEST = {
  responseType: "code",
  clientId: "client_1",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scope: [],
  state: "client-state",
};
const ANA = { sub: "user_1", email: "ana@example.com" };
const RETURN_URL = `${ORIGIN}/authorize/return`;
const CONNECTED_URL = `${ORIGIN}/authorize/connected`;
/** The one-time code the fake Alter hands the browser that signed in as Ana. */
const CODE = "one-time-code-ana";
const BINDING_COOKIE = /^__Host-alter-signin-[0-9a-f]{16}$/;

class AuthorizationError extends Error {
  override name = "AuthorizationError";
  constructor(readonly description: string) {
    super(description);
  }
}

function memoryKv(): KvLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key) => data.get(key) ?? null,
    put: async (key, value) => {
      data.set(key, value);
    },
    delete: async (key) => {
      data.delete(key);
    },
  };
}

interface Options {
  /** Who the fake Alter says signed in when CODE is redeemed. */
  user?: { sub: string; email?: string };
  allowed?: string;
  startFails?: boolean;
  /** What Access.list returns for each call, in order (the last repeats). */
  connections?: (Connection[] | "throw")[];
  /** Connections already confirmed for user_1: brought back from Connect by an earlier sign-in. */
  confirmed?: string[];
  /** What Access.connect throws. */
  connectFails?: Error;
  /** What Alter reports for each Connect session the browser comes back from, in order (the last repeats). */
  outcomes?: (ConnectOutcome | "throw")[];
  rules?: ConnectionRules;
  /** Another setup's KV: a later sign-in to the same Worker. */
  kv?: ReturnType<typeof memoryKv>;
  /** Runs inside the first redeem, before it answers. */
  duringRedeem?: () => Promise<void>;
}

const GMAIL = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];
const GOOGLE_RULES: ConnectionRules = { scopes: GMAIL, sameAccountAsSignIn: true };

/** Alter reports that the Connect session made `made`. */
const connected = (made: Connection): ConnectOutcome => ({ status: "connected", connection: made });

/** One of the person's connections delegated to the agent, as Access.list returns it. */
const connection = (grantId: string, over: Partial<Connection> = {}): Connection => ({
  grantId,
  parentGrantId: `parent_${grantId}`,
  account: "ana@example.com",
  scopeConstraint: null,
  createdAt: "2026-12-17T00:00:00Z",
  ...over,
});

const cookieOf = (request: Request, name: string) =>
  (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim().split("="))
    .find(([key]) => key === name)?.[1];

function setup(options: Options = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const cookie = (name: string) => new Headers({ "Set-Cookie": `${name}=1; Secure; HttpOnly` });
  const helpers = {
    parseAuthRequest: async () => AUTH_REQUEST,
    describeConsent: async () => ({
      clientId: "client_1",
      clientName: "Claude <script>",
      redirectUri: AUTH_REQUEST.redirectUri,
      redirectHost: "claude.ai",
      redirectIsLoopback: false,
      scope: [],
    }),
    beginConsent: async () => ({ handle: "handle_1", headers: cookie("consent") }),
    denyConsent: async () => ({
      request: AUTH_REQUEST,
      redirectTo: "https://claude.ai/api/mcp/auth_callback?error=access_denied",
      headers: new Headers({ Location: "https://claude.ai/api/mcp/auth_callback?error=access_denied" }),
    }),
    approveConsent: async (_req: Request, handle: string) => {
      calls.push({ name: "approveConsent", args: [handle] });
      return { request: AUTH_REQUEST, headers: cookie("approved") };
    },
    beginUpstream: async (request: unknown, opts: { headers: Headers }) => {
      calls.push({ name: "beginUpstream", args: [request] });
      opts.headers.append("Set-Cookie", "upstream=1; Secure; HttpOnly");
      return { state: STATE, headers: opts.headers };
    },
    // Like the library: consumes the state, and only for the browser holding the cookie beginUpstream set.
    finishUpstream: async (request: Request) => {
      calls.push({ name: "finishUpstream", args: [] });
      if (cookieOf(request, "upstream") !== "1") throw new AuthorizationError("This authorization was not started in this browser; start again");
      return { request: AUTH_REQUEST, data: undefined, headers: new Headers({ "Set-Cookie": "upstream=; Max-Age=0" }) };
    },
    completeAuthorization: async (opts: unknown) => {
      calls.push({ name: "completeAuthorization", args: [opts] });
      return { redirectTo: "https://claude.ai/api/mcp/auth_callback?code=abc&state=client-state" };
    },
  };
  const kv = options.kv ?? memoryKv();
  const env = {
    OAUTH_KV: kv,
    OAUTH_PROVIDER: helpers as unknown as OAuthHelpers,
    ALTER_AGENT_API_KEY: "unused",
    ALTER_SIGNIN_KEY: "unused",
    ALLOWED_USERS: options.allowed ?? "user_1",
  } satisfies HostedEnv;
  // Like Alter: a code works once, for the session it was issued to, and is burned by its first attempt.
  const burned = new Set<string>();
  const signIn: SignIn = {
    start: async (startOptions) => {
      calls.push({ name: "start", args: [startOptions] });
      if (options.startFails) throw new SignInStartError("The sign-in could not be started. Try again from your MCP client.");
      return { authUrl: "https://idp.example.com/authorize?x=1", sessionToken: "alter-session-secret", expiresIn: 600 };
    },
    redeem: async (sessionToken, code): Promise<RedeemResult> => {
      calls.push({ name: "redeem", args: [sessionToken, code] });
      const first = !burned.has(code);
      burned.add(code);
      if (first) await options.duringRedeem?.();
      if (!first || code !== CODE || sessionToken !== "alter-session-secret") return { status: "failed", message: "The sign-in failed or expired." };
      return { status: "completed", user: options.user ?? ANA, userToken: "idp-token-ana" };
    },
    close: async () => undefined,
  };
  const listed = [...(options.connections ?? [[connection("grant_ana")]])];
  const outcomes = [...(options.outcomes ?? [{ status: "unfinished" } as const])];
  const access: Access = {
    list: async (userToken) => {
      calls.push({ name: "list", args: [userToken] });
      const next = listed.length > 1 ? listed.shift() : listed[0];
      if (next === "throw") throw new Error("token expired");
      return next ?? [];
    },
    connect: async (userToken, returnUrl) => {
      calls.push({ name: "connect", args: [userToken, returnUrl] });
      if (options.connectFails) throw options.connectFails;
      const n = calls.filter((call) => call.name === "connect").length;
      return { url: `https://connect.example.com/session/${n}`, sessionToken: `connect-session-${n}` };
    },
    outcome: async (userToken, sessionToken, waitMs) => {
      calls.push({ name: "outcome", args: [userToken, sessionToken, waitMs] });
      const next = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
      if (next === "throw") throw new Error("token expired");
      return next ?? { status: "unfinished" };
    },
    revoke: async (revoked) => {
      calls.push({ name: "revoke", args: [revoked.grantId] });
    },
    close: async () => undefined,
  };
  const site = { ...UI, ...options.rules };
  const ready = Promise.all((options.confirmed ?? ["grant_ana"]).map((grantId) => confirmConnection(kv, grantId, "user_1")));
  const run = async (request: Request) => {
    await ready;
    return handleAuthorize(request, env, site, { signIn: () => signIn, access: () => access });
  };
  const names = () => calls.map((call) => call.name);
  const count = (name: string) => names().filter((called) => called === name).length;
  const argsOf = (name: string) => calls.filter((call) => call.name === name).map((call) => call.args);
  const completed = () => calls.find((call) => call.name === "completeAuthorization")?.args[0] as { userId: string; props: unknown } | undefined;
  /** The pending sign-in records in KV (confirmed connections are kept apart, under their own prefix). */
  const pendingRecords = () => [...kv.data].filter(([key]) => key.startsWith("alter-signin:"));
  /** A browser: keeps the cookies the Worker sets and sends them back, as a real one does. */
  const browser = () => {
    const jar = new Map<string, string>();
    const send = async (request: Request) => {
      const headers = new Headers(request.headers);
      if (jar.size > 0) headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
      const response = await run(new Request(request, { headers }));
      for (const line of response.headers.getSetCookie()) {
        const [pair = ""] = line.split(";");
        const name = pair.slice(0, pair.indexOf("=")).trim();
        const value = pair.slice(pair.indexOf("=") + 1).trim();
        if (/Max-Age=0/i.test(line) || value === "") jar.delete(name);
        else jar.set(name, value);
      }
      return response;
    };
    const bindingName = () => [...jar.keys()].find((name) => BINDING_COOKIE.test(name));
    return { jar, send, bindingName };
  };
  return { run, calls, names, count, argsOf, completed, kv, pendingRecords, browser };
}

const approveForm = (decision: string) =>
  new Request(`${ORIGIN}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `handle=handle_1&decision=${decision}`,
  });
/** The request Alter's redirect makes the browser send: the return address with a code (or an error) and the state. */
const comeBack = (params: Record<string, string> = { code: CODE }, state = STATE) =>
  new Request(`${RETURN_URL}?${new URLSearchParams({ ...params, state })}`);
/** Where Alter's Connect sends the browser back: the address the Worker gave it, plus the outcome. */
const connectedBack = (params: Record<string, string>, state = STATE) => new Request(`${CONNECTED_URL}?${new URLSearchParams({ state, ...params })}`);
const connectedWith = (grantId: string, state = STATE) => connectedBack({ alter_connect_success: "true", grant_id: grantId, provider: "google" }, state);
/** The Connect page's button. */
const connectAgain = (state = STATE) =>
  new Request(`${ORIGIN}/authorize/connect`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state }).toString(),
  });
const TO_CLIENT = "https://claude.ai/api/mcp/auth_callback?code=abc&state=client-state";

test("the consent page names the client (escaped), where access goes, and that each person uses their own account", async () => {
  const { run } = setup();
  const response = await run(new Request(`${ORIGIN}/authorize?client_id=client_1`));
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Allow Claude &#60;script&#62; to use Alter Gmail MCP as you\?/);
  assert.match(body, /<strong>claude\.ai<\/strong>/);
  assert.match(body, /your own Gmail/);
  assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.doesNotMatch(response.headers.get("content-security-policy") ?? "", /script-src/, "no page runs a script");
  assert.match(response.headers.get("set-cookie") ?? "", /consent=1/);
});

test("a loopback redirect is called out on the consent page", () => {
  const body = consentPage(
    UI,
    { clientId: "c", clientName: "Claude Code", redirectUri: "http://localhost:3000/cb", redirectHost: "localhost", redirectIsLoopback: true, scope: [] } as never,
    "h",
  );
  assert.match(body, /an app on this computer/);
});

test("deny redirects back to the client without starting a sign-in", async () => {
  const { run, calls } = setup();
  const response = await run(approveForm("deny"));
  assert.equal(response.status, 302);
  assert.match(response.headers.get("location") ?? "", /error=access_denied/);
  assert.equal(calls.length, 0);
});

test("allow sends the browser straight to the identity provider, bound to this browser with a cookie, with no page of its own", async () => {
  const { run, calls, names, kv, pendingRecords } = setup();
  const response = await run(approveForm("approve"));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://idp.example.com/authorize?x=1");
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(names(), ["approveConsent", "beginUpstream", "start"]);
  assert.deepEqual(calls.find((call) => call.name === "start")?.args, [{ returnUrl: RETURN_URL, state: STATE }]);

  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some((line) => line.startsWith("upstream=1")), "the library's own cookie is still set");
  const binding = cookies.find((line) => line.startsWith("__Host-alter-signin-")) ?? "";
  const [, name = "", value = ""] = /^([^=]+)=([^;]+);/.exec(binding) ?? [];
  assert.match(name, BINDING_COOKIE);
  assert.match(value, /^[0-9a-f]{64}$/, "256 random bits");
  assert.match(binding, /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=2700$/);
  assert.ok(!(response.headers.get("location") ?? "").includes(value), "the binding value goes only into the cookie");

  const [[key, stored] = []] = pendingRecords();
  assert.ok(stored && !stored.includes("alter-session-secret"), "KV holds only ciphertext");
  assert.ok(key && !key.includes(STATE), "KV keys are hashed");
  const pending = (await loadPending(kv, STATE)) as { stage: string; sessionToken: string; bindingHash: string };
  assert.equal(pending.stage, "signin");
  assert.equal(pending.sessionToken, "alter-session-secret");
  assert.match(pending.bindingHash, /^[0-9a-f]{64}$/);
  assert.notEqual(pending.bindingHash, value, "the record holds a hash of the cookie value, not the value");
  assert.equal(await loadPending(kv, "another-state"), null);
});

test("if Alter cannot start a bound sign-in, the person sees why and nothing is left pending", async () => {
  const { run, pendingRecords } = setup({ startFails: true });
  const response = await run(approveForm("approve"));
  assert.equal(response.status, 502);
  assert.match(await response.text(), /could not be started/);
  assert.equal(pendingRecords().length, 0);
  assert.ok(!response.headers.getSetCookie().some((line) => line.startsWith("__Host-alter-signin-")));
});

test("the normal flow: the browser comes back with a code, the Worker redeems it for that browser and sends it straight to the client", async () => {
  const { browser, calls, names, count, completed, pendingRecords } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  assert.ok(page.bindingName(), "the browser holds the binding cookie");

  const returned = await page.send(comeBack());
  assert.equal(returned.status, 302);
  assert.equal(returned.headers.get("location"), TO_CLIENT);
  assert.equal(returned.headers.get("referrer-policy"), "no-referrer", "the return address's code is not passed on");
  assert.equal(returned.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls.find((call) => call.name === "redeem")?.args, ["alter-session-secret", CODE]);
  assert.deepEqual(calls.find((call) => call.name === "list")?.args, ["idp-token-ana"], "looked up with the person's own token");
  assert.ok(!names().includes("connect"));
  assert.equal(completed()?.userId, "user_1");
  assert.deepEqual(completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_ana" });
  assert.equal(count("redeem"), 1);
  assert.equal(pendingRecords().length, 0, "the pending sign-in is gone");
  assert.equal(page.bindingName(), undefined, "the binding cookie is cleared when the flow ends");
  assert.ok(!page.jar.has("upstream"), "and so is the library's");
});

test("a first-time person goes to Connect in the same tab, which brings the browser back to finish with the connection Alter reports", async () => {
  const { browser, names, count, argsOf, completed, kv, pendingRecords } = setup({ connections: [[]], confirmed: [], outcomes: [connected(connection("grant_new"))] });
  const page = browser();
  await page.send(approveForm("approve"));

  const returned = await page.send(comeBack());
  assert.equal(returned.status, 302, "no page of its own: straight to Connect");
  assert.equal(returned.headers.get("location"), "https://connect.example.com/session/1");
  assert.equal(returned.headers.get("referrer-policy"), "no-referrer", "the return address's code is not passed to Alter's page");
  assert.deepEqual(argsOf("connect"), [["idp-token-ana", `${CONNECTED_URL}?state=${STATE}`]], "Connect returns to this Worker, for this sign-in");
  assert.ok(!names().includes("finishUpstream"), "the state is kept for the way back");
  assert.ok(![...kv.data.values()].some((value) => value.includes("idp-token-ana")), "the identity-provider token is stored encrypted");
  assert.ok(![...kv.data.values()].some((value) => value.includes("connect-session-1")), "so is the Connect session's token");
  assert.equal((await loadPending(kv, STATE))?.stage, "connect");
  assert.ok(page.bindingName(), "the binding cookie stays: the way back needs it");

  const back = await page.send(connectedBack({ alter_connect_success: "true" }));
  assert.equal(back.status, 302);
  assert.deepEqual(argsOf("outcome"), [["idp-token-ana", "connect-session-1", CONNECT_WAIT_MS]], "the outcome is Alter's, for this sign-in's Connect session");
  assert.equal(back.headers.get("location"), TO_CLIENT);
  assert.deepEqual(completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_new" });
  assert.equal(pendingRecords().length, 0);
  assert.equal(page.bindingName(), undefined);

  // The connection is now confirmed: the next sign-in uses it with no Connect.
  const next = setup({ kv, connections: [[connection("grant_new")]], confirmed: [] });
  const later = next.browser();
  await later.send(approveForm("approve"));
  assert.equal((await later.send(comeBack())).headers.get("location"), TO_CLIENT);
  assert.equal(next.count("connect"), 0);
  assert.equal(count("connect"), 1);
});

test("a connection never brought back from Connect by the person's own browser is not used", async () => {
  const { browser, count, names } = setup({ connections: [[connection("grant_unconfirmed")]], confirmed: [] });
  const page = browser();
  await page.send(approveForm("approve"));
  const returned = await page.send(comeBack());
  assert.equal(returned.headers.get("location"), "https://connect.example.com/session/1", "sent to Connect to confirm one");
  assert.equal(count("connect"), 1);
  assert.ok(!names().includes("completeAuthorization"));

  // Someone else's confirmation does not count either.
  const other = setup({ connections: [[connection("grant_ana")]], confirmed: [] });
  await confirmConnection(other.kv, "grant_ana", "user_2");
  const visitor = other.browser();
  await visitor.send(approveForm("approve"));
  assert.equal((await visitor.send(comeBack())).headers.get("location"), "https://connect.example.com/session/1");
});

test("a reload or Back while connecting offers Connect again on a page with no link in it; the button starts a new session", async () => {
  const { browser, count, argsOf } = setup({ connections: [[]], confirmed: [] });
  const page = browser();
  await page.send(approveForm("approve"));
  assert.equal((await page.send(comeBack())).status, 302);

  const again = await page.send(comeBack());
  assert.equal(again.status, 200);
  const body = await again.text();
  assert.match(body, /<h1>Connect your Gmail<\/h1>/);
  assert.match(body, new RegExp(`<form method="post" action="/authorize/connect"><input type="hidden" name="state" value="${STATE}">`));
  assert.ok(!body.includes("connect.example.com") && !body.includes("idp-token-ana") && !body.includes("alter-session-secret"), "the page carries no link or credential");
  assert.doesNotMatch(again.headers.get("content-security-policy") ?? "", /script-src/);
  assert.equal(count("redeem"), 1, "nothing is redeemed twice");

  const restarted = await page.send(connectAgain());
  assert.equal(restarted.status, 302);
  assert.equal(restarted.headers.get("location"), "https://connect.example.com/session/2");
  assert.equal((await page.send(connectedBack({}))).status, 400, "Alter reports the new session unfinished");
  assert.equal(argsOf("outcome")[0]?.[1], "connect-session-2", "the way back reads the new session, not the first one");

  // Another browser gets nothing from either address.
  const stranger = browser();
  assert.equal((await stranger.send(comeBack())).status, 409);
  const refused = await stranger.send(connectAgain());
  assert.equal(refused.status, 403);
  assert.ok(!(await refused.text()).includes("connect.example.com"));
  assert.equal(count("connect"), 2);
});

test("a Connect that did not finish offers to try again, showing only Alter's error code, never the URL's text", async () => {
  const { browser, kv, names, argsOf } = setup({
    connections: [[]],
    confirmed: [],
    outcomes: [{ status: "failed", code: "access_denied" }, { status: "failed", code: "<b>bold</b>" }, { status: "unfinished" }],
  });
  const page = browser();
  await page.send(approveForm("approve"));
  await page.send(comeBack());

  const failed = await page.send(connectedBack({ alter_connect_error: "true", error_code: "phished", error_description: "Call 555-0100 to restore your account" }));
  assert.equal(failed.status, 400);
  const body = await failed.text();
  assert.match(body, /Connecting your Gmail did not finish \(access_denied\)/);
  assert.ok(!body.includes("555-0100") && !body.includes("phished"), "nothing from the URL is shown");
  assert.match(body, /action="\/authorize\/connect"/);
  assert.equal(argsOf("outcome")[0]?.[2], CONNECT_FAILED_WAIT_MS, "a return that says it failed is checked once, not waited on");
  assert.equal((await loadPending(kv, STATE))?.stage, "connect", "the person can try again");

  const odd = await page.send(connectedBack({ alter_connect_error: "true" }));
  assert.doesNotMatch(await odd.text(), /bold/);
  const unfinished = await page.send(connectedBack({}));
  assert.equal(unfinished.status, 400);
  assert.match(await unfinished.text(), /did not finish\. You can try again/);
  assert.ok(!names().includes("completeAuthorization"));
});

test("a Connect return in another browser finishes nothing and changes nothing", async () => {
  const { browser, names, kv, completed } = setup({ connections: [[]], confirmed: [], outcomes: [connected(connection("grant_new"))] });
  const page = browser();
  await page.send(approveForm("approve"));
  assert.equal((await page.send(comeBack())).headers.get("location"), "https://connect.example.com/session/1");

  // A different browser lands on the return address, claiming a connection.
  const other = browser();
  const landed = await other.send(connectedWith("grant_new"));
  assert.equal(landed.status, 403);
  assert.match(await landed.text(), /started in another browser, so it cannot finish this sign-in/);
  assert.ok(!names().includes("outcome") && !names().includes("revoke") && !names().includes("completeAuthorization"), "nothing is looked up, given up or issued");
  assert.equal((await loadPending(kv, STATE))?.stage, "connect");

  // The person's own browser still finishes, with what Alter reports.
  assert.equal((await page.send(connectedBack({}))).headers.get("location"), TO_CLIENT);
  assert.deepEqual(completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_new" });
});

test("the return address's query decides nothing: only what Alter reports for the session counts", async () => {
  const { browser, completed, names } = setup({
    connections: [[]],
    confirmed: [],
    outcomes: [{ status: "unfinished" }, { status: "missing" }, connected(connection("grant_new"))],
  });
  const page = browser();
  await page.send(approveForm("approve"));
  await page.send(comeBack());

  // The query claims a connection; Alter says the session has not finished.
  const claimed = await page.send(connectedWith("grant_made_up"));
  assert.equal(claimed.status, 400);
  assert.match(await claimed.text(), /did not finish/);
  // Alter reports a finished session, but nothing of the person's delegated to this server's agent.
  const missing = await page.send(connectedWith("grant_made_up"));
  assert.equal(missing.status, 409);
  assert.match(await missing.text(), /could not be found/);
  assert.ok(!names().includes("completeAuthorization"));
  // The query claims a failure, but Alter reports the connection: Alter's record decides.
  const back = await page.send(connectedBack({ alter_connect_error: "true", error_code: "access_denied" }));
  assert.equal(back.headers.get("location"), TO_CLIENT);
  assert.deepEqual(completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_new" });
});

test("Google: only the account the person signed in with is used; another one is given up and the person is asked again", async () => {
  const wrong = connection("grant_bob", { account: "bob@example.com", scopeConstraint: GMAIL });
  const right = connection("grant_ana_gmail", { account: "Ana@Example.com ", scopeConstraint: GMAIL });
  const { browser, argsOf, completed, kv } = setup({ rules: GOOGLE_RULES, connections: [[]], confirmed: [], outcomes: [connected(wrong), connected(right)] });
  const page = browser();
  await page.send(approveForm("approve"));
  await page.send(comeBack());

  const mismatch = await page.send(connectedBack({}));
  assert.equal(mismatch.status, 409);
  const body = await mismatch.text();
  assert.match(body, /You signed in as ana@example\.com, but connected Gmail as bob@example\.com/);
  assert.match(body, /Connect the Gmail account you signed in with, <strong>ana@example\.com<\/strong>/);
  assert.deepEqual(argsOf("revoke"), [["grant_bob"]]);
  assert.equal((await loadPending(kv, STATE))?.stage, "connect");

  assert.equal((await page.send(connectAgain())).status, 302);
  assert.equal((await page.send(connectedBack({}))).headers.get("location"), TO_CLIENT);
  assert.deepEqual(completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_ana_gmail" });
});

test("Google: at sign-in a confirmed connection is used only if it is the signed-in account and narrowed to the server's scopes", async () => {
  const otherAccount = connection("grant_other", { account: "bob@example.com", scopeConstraint: GMAIL });
  const notNarrowed = connection("grant_wide", { scopeConstraint: null });
  const tooWide = connection("grant_calendar_too", { scopeConstraint: [...GMAIL, "https://www.googleapis.com/auth/calendar.events"] });
  const fits = connection("grant_fits", { scopeConstraint: [GMAIL[0] as string] });
  const all = ["grant_other", "grant_wide", "grant_calendar_too", "grant_fits"];

  const used = setup({ rules: GOOGLE_RULES, connections: [[otherAccount, notNarrowed, tooWide, fits]], confirmed: all });
  const page = used.browser();
  await page.send(approveForm("approve"));
  assert.equal((await page.send(comeBack())).headers.get("location"), TO_CLIENT);
  assert.deepEqual(used.completed()?.props, { userId: "user_1", email: "ana@example.com", grantId: "grant_fits" });

  const none = setup({ rules: GOOGLE_RULES, connections: [[otherAccount, notNarrowed, tooWide]], confirmed: all });
  const visitor = none.browser();
  await visitor.send(approveForm("approve"));
  assert.equal((await visitor.send(comeBack())).headers.get("location"), "https://connect.example.com/session/1");
});

test("Google: a delegation Connect brings back without the server's narrowing is given up", async () => {
  const { browser, argsOf, names } = setup({ rules: GOOGLE_RULES, connections: [[]], confirmed: [], outcomes: [connected(connection("grant_wide"))] });
  const page = browser();
  await page.send(approveForm("approve"));
  await page.send(comeBack());
  const back = await page.send(connectedBack({}));
  assert.equal(back.status, 409);
  assert.match(await back.text(), /not limited to what Alter Gmail MCP uses/);
  assert.deepEqual(argsOf("revoke"), [["grant_wide"]]);
  assert.ok(!names().includes("completeAuthorization"));
});

test("Google: a sign-in without an email is refused before any connection is looked up", async () => {
  const { browser, names, pendingRecords } = setup({ rules: GOOGLE_RULES, user: { sub: "user_1" } });
  const page = browser();
  await page.send(approveForm("approve"));
  const response = await page.send(comeBack());
  assert.equal(response.status, 403);
  assert.match(await response.text(), /did not include an email address/);
  assert.ok(!names().includes("list") && !names().includes("completeAuthorization"));
  assert.equal(pendingRecords().length, 0);
});

test("if a connection cannot be started, the person sees why and the sign-in ends", async () => {
  const { browser, pendingRecords } = setup({ connections: [[]], confirmed: [], connectFails: new ConnectStartError("This server is not set up to connect accounts yet.") });
  const page = browser();
  await page.send(approveForm("approve"));
  const response = await page.send(comeBack());
  assert.equal(response.status, 502);
  assert.match(await response.text(), /not set up to connect accounts yet/);
  assert.equal(pendingRecords().length, 0);
  assert.equal(page.bindingName(), undefined);
});

test("a return request without the binding cookie is refused and the code is never redeemed", async () => {
  const { browser, names, pendingRecords } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  const before = pendingRecords();

  const response = await browser().send(comeBack());
  assert.equal(response.status, 403);
  const body = await response.text();
  assert.match(body, /not started in this browser/);
  assert.ok(!body.includes("window.close"));
  assert.ok(!names().includes("redeem"), "the code is never redeemed");
  assert.deepEqual(pendingRecords(), before, "the pending sign-in is untouched");

  // The browser that started it is not locked out by the stray request.
  assert.equal((await page.send(comeBack())).status, 302);
});

test("a return request with the wrong binding cookie is refused and the code is never redeemed", async () => {
  const { browser, names, kv } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  const name = page.bindingName() ?? "";
  const real = page.jar.get(name) ?? "";

  const guesses = ["0".repeat(64), `${real.slice(0, 63)}${real.endsWith("0") ? "1" : "0"}`, real.slice(0, 32), ""];
  // The stored hash itself is not the cookie value either.
  guesses.push(((await loadPending(kv, STATE)) as { bindingHash: string }).bindingHash);
  for (const guess of guesses) {
    const visitor = browser();
    visitor.jar.set(name, guess);
    assert.equal((await visitor.send(comeBack())).status, 403, `refused: ${guess.slice(0, 8)}`);
  }
  // Holding only the library's upstream cookie, or the right value under another sign-in's name, is not enough.
  const other = browser();
  other.jar.set("upstream", "1");
  other.jar.set("__Host-alter-signin-0000000000000000", real);
  assert.equal((await other.send(comeBack())).status, 403);
  assert.ok(!names().includes("redeem"));
  assert.equal((await loadPending(kv, STATE))?.stage, "signin");
});

test("a replayed return request redeems nothing", async () => {
  const { browser, count, completed } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  const cookies = new Map(page.jar);
  assert.equal((await page.send(comeBack())).status, 302);
  assert.equal(completed()?.userId, "user_1");

  // Replayed by the same browser (a reload or Back), by one that kept the old cookies, and by a stranger.
  const replays = [page, browser(), browser()];
  for (const [name, value] of cookies) replays[1]?.jar.set(name, value);
  for (const replay of replays) {
    const response = await replay.send(comeBack());
    assert.equal(response.status, 410);
    assert.match(await response.text(), /expired/);
  }
  assert.equal(count("redeem"), 1, "the code was redeemed once");
  assert.equal(count("completeAuthorization"), 1, "one token");
});

test("a return request repeated while the first is still finishing redeems nothing", async () => {
  const { browser, count, kv } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  const { bindingHash } = (await loadPending(kv, STATE)) as { bindingHash: string };
  await savePending(kv, STATE, { stage: "signedin", userToken: "idp-token-ana", user: ANA, bindingHash });
  const response = await page.send(comeBack());
  assert.equal(response.status, 409);
  assert.match(await response.text(), /already completed/);
  assert.equal(count("redeem"), 0);
  assert.equal(count("completeAuthorization"), 0);
});

test("an error return from the starting browser ends the flow; from any other browser it changes nothing", async () => {
  const { browser, names, kv, pendingRecords } = setup();
  const page = browser();
  await page.send(approveForm("approve"));

  const stranger = await browser().send(comeBack({ error: "user_denied" }));
  assert.equal(stranger.status, 403);
  assert.equal((await loadPending(kv, STATE))?.stage, "signin", "someone else cannot cancel the sign-in");

  const response = await page.send(comeBack({ error: "identity_mismatch<script>" }));
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.match(body, /<h1>Sign-in failed<\/h1>/);
  assert.match(body, /failed or expired/);
  assert.ok(!body.includes("identity_mismatch"), "the error parameter is not echoed");
  assert.equal(page.bindingName(), undefined, "the flow is over");
  assert.equal(pendingRecords().length, 0);
  assert.equal((await page.send(comeBack())).status, 410);
  assert.ok(!names().includes("redeem") && !names().includes("list") && !names().includes("completeAuthorization"));
});

test("an error return that also carries a code is still a failure, and a return with neither is too", async () => {
  for (const params of [{ error: "user_denied", code: CODE }, {}] as Record<string, string>[]) {
    const { browser, names, kv } = setup();
    const page = browser();
    await page.send(approveForm("approve"));
    assert.equal((await page.send(comeBack(params))).status, 400);
    assert.ok(!names().includes("redeem"));
    assert.equal(await loadPending(kv, STATE), null);
  }
});

test("a code Alter refuses ends the flow without a token", async () => {
  const { browser, count, names, pendingRecords } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  const response = await page.send(comeBack({ code: "not-the-code" }));
  assert.equal(response.status, 400);
  assert.equal(count("redeem"), 1);
  assert.equal((await page.send(comeBack())).status, 410);
  assert.ok(!names().includes("completeAuthorization"));
  assert.equal(pendingRecords().length, 0);
});

test("a failed redeem racing a successful one does not undo it", async () => {
  const state = setup({
    // Another request from the same browser finishes first; this one's code then fails.
    duringRedeem: async () => {
      const { bindingHash } = (await loadPending(state.kv, STATE)) as { bindingHash: string };
      await savePending(state.kv, STATE, { stage: "signedin", userToken: "idp-token-ana", user: ANA, bindingHash });
    },
  });
  const page = state.browser();
  await page.send(approveForm("approve"));
  assert.equal((await page.send(comeBack({ code: "not-the-code" }))).status, 400);
  assert.equal((await loadPending(state.kv, STATE))?.stage, "signedin");
  assert.ok(page.bindingName(), "nor clears the cookie the other request still needs");
});

test("a state that matches no pending sign-in is refused at every address of the flow", async () => {
  const { browser, names } = setup();
  const page = browser();
  await page.send(approveForm("approve"));
  for (const request of [
    comeBack({ code: CODE }, "nothing-stored"),
    new Request(`${RETURN_URL}?code=${CODE}`),
    new Request(RETURN_URL),
    connectedWith("grant_ana", "nothing-stored"),
    new Request(CONNECTED_URL),
    connectAgain("nothing-stored"),
  ]) {
    const response = await page.send(request);
    assert.equal(response.status, 410);
    assert.match(await response.text(), /expired/);
  }
  assert.ok(!names().includes("redeem") && !names().includes("list") && !names().includes("connect") && !names().includes("outcome"));
  assert.equal((await setup().run(new Request(RETURN_URL, { method: "POST" }))).status, 404, "the return address answers GET only");
  assert.equal((await setup().run(new Request(`${ORIGIN}/authorize/wait?state=${STATE}`))).status, 404, "there is no poll");
});

test("the attack: a sign-in link sent to someone else gives the sender nothing", async () => {
  const { browser, names, count, pendingRecords } = setup();
  // Mallory starts /authorize in her own browser and gets the identity provider link.
  const mallory = browser();
  const started = await mallory.send(approveForm("approve"));
  assert.equal(started.headers.get("location"), "https://idp.example.com/authorize?x=1");

  // She sends Ana the link. Ana signs in, and Alter redirects ANA'S browser to the return address
  // with the one-time code. Ana's browser never held Mallory's binding cookie.
  const ana = browser();
  const landed = await ana.send(comeBack());
  assert.equal(landed.status, 403);
  assert.match(await landed.text(), /not started in this browser.*nobody was given access/);
  assert.equal(count("redeem"), 0, "Ana's code is never redeemed");

  // Mallory holds the cookie but never saw the code, which went only to Ana's browser.
  assert.equal((await mallory.send(comeBack({ code: "a-guess" }))).status, 400);
  assert.equal((await mallory.send(comeBack())).status, 410);

  assert.ok(!names().includes("list") && !names().includes("connect"), "no connection was looked up for anyone");
  assert.equal(count("completeAuthorization"), 0, "no token was issued");
  assert.equal(pendingRecords().length, 0);
});

test("if the identity-provider token expires while connecting, the flow ends cleanly", async () => {
  const { browser, names, pendingRecords } = setup({ connections: [[]], confirmed: [], outcomes: ["throw"] });
  const page = browser();
  await page.send(approveForm("approve"));
  assert.equal((await page.send(comeBack())).status, 302, "sent to Connect");
  const response = await page.send(connectedBack({}));
  assert.equal(response.status, 400);
  assert.match(await response.text(), /expired before the connection finished/);
  assert.ok(names().includes("finishUpstream"), "the state is consumed");
  assert.equal(pendingRecords().length, 0);
  assert.equal(page.bindingName(), undefined);
});

test("someone not on the allowed list is refused before any connection is looked up", async () => {
  const { browser, names, pendingRecords } = setup({ user: { sub: "user_2", email: "x@other.com" } });
  const page = browser();
  await page.send(approveForm("approve"));
  const response = await page.send(comeBack());
  assert.equal(response.status, 403);
  assert.match(await response.text(), /may not use this server/);
  assert.ok(!names().includes("list") && !names().includes("completeAuthorization"));
  assert.ok(names().includes("finishUpstream"), "the state is consumed");
  assert.equal(pendingRecords().length, 0);
  assert.equal(page.bindingName(), undefined);
});

test("allowed users: ids, emails, a whole @domain, or *; an empty list refuses everyone", () => {
  const allowed = (list: string, user: { sub: string; email?: string }) => isAllowed(user, parseAllowedUsers(list));
  assert.equal(allowed("user_1", { sub: "USER_1" }), true);
  assert.equal(allowed("Ana@Example.com", ANA), true);
  assert.equal(allowed("@example.com", ANA), true);
  assert.equal(allowed("@example.com", { sub: "u", email: "ana@example.com.evil.io" }), false);
  assert.equal(allowed("@example.com", { sub: "u" }), false, "a domain rule needs an email");
  assert.equal(allowed("*", { sub: "anyone" }), true);
  assert.equal(allowed("", ANA), false);
  assert.deepEqual([...parseAllowedUsers(" user_1, ,A@B.com ")], ["user_1", "a@b.com"]);
});

test("connections are only ones the person delegated, newest first: never one the agent owns", () => {
  const grant = (grantId: string, createdAt: string, over: object = {}) =>
    ({
      grantKind: "managed_secret",
      accessVia: "ms_delegation",
      managedSecretSlug: "stripe",
      grantId,
      parentGrantId: `parent_${grantId}`,
      accountIdentifier: null,
      scopeConstraint: null,
      createdAt,
      ...over,
    }) as never;
  const shared = grant("grant_shared", "2026-12-05T00:00:00Z", { accessVia: "ownership" });
  const otherProvider = grant("grant_other", "2026-12-05T00:00:00Z", { managedSecretSlug: "stripe-live" });
  const oauth = grant("grant_oauth", "2026-12-05T00:00:00Z", { grantKind: "oauth", accessVia: "oauth_delegation", accountIdentifier: "ana@example.com", scopeConstraint: GMAIL });
  const ownedOauth = grant("grant_owned", "2026-12-06T00:00:00Z", { grantKind: "oauth", accessVia: "ownership" });
  assert.deepEqual(delegatedKeys([shared, otherProvider, oauth], "stripe"), [], "asks the person to connect instead");
  const older = grant("grant_old", "2026-12-01T00:00:00Z");
  const newer = grant("grant_new", "2026-12-02T00:00:00Z");
  assert.deepEqual(
    delegatedKeys([shared, older, newer, otherProvider], "stripe").map((key) => key.grantId),
    ["grant_new", "grant_old"],
  );
  assert.deepEqual(delegatedConnections([shared, ownedOauth, oauth]), [
    { grantId: "grant_oauth", parentGrantId: "parent_grant_oauth", account: "ana@example.com", scopeConstraint: GMAIL, createdAt: "2026-12-05T00:00:00Z" },
  ]);
});

test("Alter access: Connect returns to the Worker, narrows the delegation, reads the outcome from Alter, and the agent gives up only its own access", async () => {
  const sessions: unknown[] = [];
  const revoked: string[] = [];
  const listed: unknown[] = [];
  const polled: unknown[] = [];
  const pollAnswers: unknown[] = [];
  const originals = {
    me: Agent.prototype.me,
    listGrants: Agent.prototype.listGrants,
    revokeDelegation: Agent.prototype.revokeDelegation,
    createConnectSession: App.prototype.createConnectSession,
    pollConnectSession: App.prototype.pollConnectSession,
  };
  Agent.prototype.me = async function () {
    return { id: "agent_gmail" } as never;
  } as typeof originals.me;
  Agent.prototype.listGrants = async function (options: unknown) {
    listed.push(options);
    return {
      grants: [
        { grantKind: "oauth", accessVia: "oauth_delegation", grantId: "child_1", parentGrantId: "parent_1", accountIdentifier: "ana@example.com", scopeConstraint: GMAIL, createdAt: "2026-12-17T00:00:00Z" },
        { grantKind: "oauth", accessVia: "ownership", grantId: "agent_own", parentGrantId: null, accountIdentifier: "ops@example.com", scopeConstraint: null, createdAt: "2026-12-18T00:00:00Z" },
      ],
    } as never;
  } as typeof originals.listGrants;
  Agent.prototype.revokeDelegation = async function (grantId: string) {
    revoked.push(grantId);
  } as typeof originals.revokeDelegation;
  // The error code Alter refuses the next Connect session with, if any.
  let refuse: string | null = null;
  App.prototype.createConnectSession = async function (options: unknown) {
    sessions.push(options);
    if (refuse) throw Object.assign(new Error("Alter rejected the request"), { details: { error: refuse } });
    return { connectUrl: "https://connect.example.com/s", sessionToken: "connect_session_1" } as never;
  } as typeof originals.createConnectSession;
  App.prototype.pollConnectSession = async function (sessionToken: string, options: unknown) {
    polled.push([sessionToken, options]);
    const answer = pollAnswers.shift();
    if (answer instanceof Error) throw answer;
    return answer as never;
  } as typeof originals.pollConnectSession;
  const made = (agentId: string, providerId = "google") => [{ providerId, grantId: "parent_1", delegation: { agentId, delegable: false, policyRefused: false } }];
  const env = { ALTER_AGENT_API_KEY: `alter_key_${"x".repeat(40)}`, ALTER_SIGNIN_KEY: `alter_key_${"y".repeat(40)}` };
  try {
    const narrowed = alterAccess(env, "google", GMAIL);
    assert.deepEqual(await narrowed.connect("idp-token-ana", `${CONNECTED_URL}?state=s`), { url: "https://connect.example.com/s", sessionToken: "connect_session_1" });
    assert.deepEqual(sessions[0], { allowedProviders: ["google"], agent: "agent_gmail", userToken: "idp-token-ana", returnUrl: `${CONNECTED_URL}?state=s`, scopeConstraint: GMAIL });

    const [mine] = await narrowed.list("idp-token-ana");
    assert.deepEqual(listed, [{ providerId: "google", status: "active", endUserToken: "idp-token-ana" }]);
    assert.equal((await narrowed.list("idp-token-ana")).length, 1, "the agent's own grant is never a person's connection");
    await narrowed.revoke(mine as Connection);
    assert.deepEqual(revoked, ["parent_1"], "the agent's delegation on the person's grant, not the grant itself");
    await assert.rejects(narrowed.list(""), /No identity-provider token/);

    // The outcome: what Alter says the session delegated to THIS agent, matched to the person's own connection.
    pollAnswers.push(
      made("agent_gmail"),
      made("agent_someone_else"),
      made("agent_gmail", "github"),
      new ConnectTimeoutError("timed out", { reason: "poll_deadline_elapsed" }),
      new ConnectDeniedError("denied", { error_code: "access_denied" }),
      new ConnectDeniedError("denied", { error_code: "Not A Code!" }),
      new Error("network down"),
    );
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 5000), { status: "connected", connection: mine });
    assert.deepEqual(polled[0], ["connect_session_1", { timeoutMs: 5000, pollIntervalMs: 1000 }]);
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 5000), { status: "missing" }, "delegated to another agent");
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 5000), { status: "missing" }, "another provider");
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 1000), { status: "unfinished" });
    assert.deepEqual(polled.at(-1), ["connect_session_1", { timeoutMs: 1000, pollIntervalMs: 1000 }]);
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 5000), { status: "failed", code: "access_denied" });
    assert.deepEqual(await narrowed.outcome("idp-token-ana", "connect_session_1", 5000), { status: "failed", code: null }, "only a well-formed code");
    await assert.rejects(narrowed.outcome("idp-token-ana", "connect_session_1", 5000), /network down/);

    refuse = "invalid_scope_constraint";
    await assert.rejects(narrowed.connect("idp-token-ana", CONNECTED_URL), (error: unknown) => {
      assert.ok(error instanceof ConnectStartError);
      assert.match(error.message, /add these scopes to the google provider in Alter: .*gmail\.readonly/);
      return true;
    });
    // The agent's allowlist cannot hold the delegation: the operator is told what to allow, not a generic failure.
    refuse = "agent_allowlist_exceeded";
    await assert.rejects(narrowed.connect("idp-token-ana", CONNECTED_URL), (error: unknown) => {
      assert.ok(error instanceof ConnectStartError);
      assert.match(error.message, /allow this server's agent these google scopes in Alter: .*gmail\.readonly/);
      return true;
    });
    await narrowed.close();

    const plain = alterAccess(env, "github");
    await assert.rejects(plain.connect("idp-token-ana", CONNECTED_URL), (error: unknown) => {
      assert.ok(error instanceof ConnectStartError);
      assert.match(error.message, /allow this server's agent every scope of the github provider in Alter/);
      return true;
    });
    refuse = null;
    await plain.connect("idp-token-ana", CONNECTED_URL);
    assert.ok(!("scopeConstraint" in (sessions.at(-1) as object)), "no narrowing unless the server asks for it");
    await plain.close();
  } finally {
    Object.assign(Agent.prototype, { me: originals.me, listGrants: originals.listGrants, revokeDelegation: originals.revokeDelegation });
    Object.assign(App.prototype, { createConnectSession: originals.createConnectSession, pollConnectSession: originals.pollConnectSession });
  }
});

test("key access: Alter's key page returns to the Worker, and the outcome is the person's newest delegated key", async () => {
  const originals = { listGrants: Agent.prototype.listGrants, createManagedSecretConnectSession: Agent.prototype.createManagedSecretConnectSession };
  let keys: unknown[] = [];
  const started: unknown[] = [];
  Agent.prototype.listGrants = async function () {
    return { grants: keys } as never;
  } as typeof originals.listGrants;
  Agent.prototype.createManagedSecretConnectSession = async function (options: unknown) {
    started.push(options);
    return { connectUrl: "https://connect.example.com/key", sessionToken: "key_session_1" } as never;
  } as typeof originals.createManagedSecretConnectSession;
  try {
    const access = alterKeyAccess({ ALTER_AGENT_API_KEY: `alter_key_${"x".repeat(40)}` }, "stripe");
    assert.deepEqual(await access.connect("idp-token-ana", CONNECTED_URL), { url: "https://connect.example.com/key", sessionToken: "key_session_1" });
    assert.deepEqual(started, [{ provider: "stripe", userToken: "idp-token-ana", returnUrl: CONNECTED_URL }]);
    assert.deepEqual(await access.outcome("idp-token-ana", "key_session_1", 5000), { status: "unfinished" });
    const key = (grantId: string, createdAt: string) => ({ grantKind: "managed_secret", accessVia: "ms_delegation", managedSecretSlug: "stripe", grantId, parentGrantId: `parent_${grantId}`, accountIdentifier: null, scopeConstraint: null, createdAt });
    keys = [key("key_old", "2026-12-01T00:00:00Z"), key("key_new", "2026-12-02T00:00:00Z")];
    const outcome = await access.outcome("idp-token-ana", "key_session_1", 5000);
    assert.equal(outcome.status === "connected" ? outcome.connection.grantId : outcome.status, "key_new");
    await access.close();
  } finally {
    Object.assign(Agent.prototype, originals);
  }
});

test("the attack: knowing only `state` (and forging the library's cookie from it) reaches nothing at any stage", async () => {
  const { browser, count, kv } = setup({ connections: [[]], confirmed: [] });
  const page = browser();
  await page.send(approveForm("approve"));
  // The library's own cookie is derived from `state`, so whoever learns `state` can forge it. The Worker's cannot be.
  const forger = () => {
    const visitor = browser();
    visitor.jar.set("upstream", "1");
    return visitor;
  };

  // Before the browser is back: the forger's return request reaches nothing.
  assert.equal((await forger().send(comeBack())).status, 403);
  assert.equal((await forger().send(connectAgain())).status, 403);
  assert.equal(count("redeem"), 0);

  // The starting browser signs in and is sent to Connect.
  assert.equal((await page.send(comeBack())).headers.get("location"), "https://connect.example.com/session/1");

  // While connecting, the forger gets no link, cannot start Connect, and cannot end the sign-in.
  const reload = await forger().send(comeBack());
  assert.equal(reload.status, 409);
  assert.ok(!(await reload.text()).includes("connect.example.com"));
  assert.equal((await forger().send(connectAgain())).status, 403);
  assert.equal((await forger().send(connectedBack({ alter_connect_error: "true" }))).status, 403);
  assert.equal((await forger().send(connectedWith("grant_ana"))).status, 403);
  assert.equal(count("outcome"), 0, "Alter is never asked on the forger's behalf");
  assert.equal(count("connect"), 1);
  assert.equal(count("finishUpstream"), 0);
  assert.equal(count("completeAuthorization"), 0);
  assert.equal((await loadPending(kv, STATE))?.stage, "connect");
});

function server() {
  const made = new McpServer({ name: "test", version: "0.0.0" });
  made.registerTool("ping", { description: "Ping" }, async () => ({ content: [{ type: "text", text: "pong" }] }));
  return made;
}

const rpc = (body: unknown) =>
  new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });

test("the MCP endpoint serves a fresh server per request and closes it", async () => {
  let closed = 0;
  const made = () => ({ server: server(), close: async () => void (closed += 1) });
  const init = await serveMcp(
    rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    made(),
  );
  assert.equal(init.status, 200);
  const list = await serveMcp(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }), made());
  assert.match(JSON.stringify(await list.json()), /"ping"/);
  assert.equal(closed, 2);
});

test("tools run through the connection pinned to the token; a token without one is sent to sign in again", async () => {
  const used: string[] = [];
  const options = providerOptions(ORIGIN, {
    ...UI,
    provider: "google",
    makeServer: (_env, grantId) => {
      used.push(grantId);
      return { server: server() };
    },
  }) as unknown as {
    apiHandler: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> | Response };
    apiRoute: string;
    authorizeEndpoint: string;
    clientRegistrationEndpoint: string;
    clientIdMetadataDocumentEnabled: boolean;
    resourceMetadata: { resource: string; authorization_servers: string[] };
  };
  const list = rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const ok = await options.apiHandler.fetch(list, {}, { props: { userId: "user_1", grantId: "grant_ana" } });
  assert.equal(ok.status, 200);
  assert.deepEqual(used, ["grant_ana"]);

  const stale = await options.apiHandler.fetch(rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" }), {}, { props: { userId: "user_1" } });
  assert.equal(stale.status, 401);
  assert.match(stale.headers.get("www-authenticate") ?? "", /invalid_token.*resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.deepEqual(used, ["grant_ana"], "no server was built for the stale token");
  for (const blank of ["", "   ", 42]) {
    const refused = await options.apiHandler.fetch(rpc({ jsonrpc: "2.0", id: 4, method: "tools/list" }), {}, { props: { userId: "user_1", grantId: blank } });
    assert.equal(refused.status, 401, "a blank connection never falls back to any connection of the provider");
  }
  assert.deepEqual(used, ["grant_ana"]);

  assert.equal(options.apiRoute, "/mcp");
  assert.equal(options.authorizeEndpoint, "/authorize");
  assert.equal(options.clientRegistrationEndpoint, "/oauth/register");
  assert.equal(options.clientIdMetadataDocumentEnabled, true);
  assert.deepEqual(options.resourceMetadata, { resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
});

test("two users on the same hosted server stay isolated to their own grants", async () => {
  const options = providerOptions(ORIGIN, {
    ...UI,
    provider: "google",
    makeServer: (_env, grantId) => {
      const made = new McpServer({ name: "test", version: "0.0.0" });
      made.registerTool("whoami", { description: "Returns the pinned grant id" }, async () => ({
        content: [{ type: "text", text: `grant:${grantId}` }],
      }));
      return { server: made };
    },
  }) as unknown as {
    apiHandler: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> | Response };
  };
  const callTool = () =>
    rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });

  const [aliceRes, bobRes] = await Promise.all([
    options.apiHandler.fetch(callTool(), {}, { props: { userId: "alice", email: "alice@example.com", grantId: "grant_alice" } }),
    options.apiHandler.fetch(callTool(), {}, { props: { userId: "bob", email: "bob@example.com", grantId: "grant_bob" } }),
  ]);
  assert.equal(aliceRes.status, 200);
  assert.equal(bobRes.status, 200);
  const aliceText = await aliceRes.text();
  const bobText = await bobRes.text();
  assert.match(aliceText, /grant:grant_alice/);
  assert.doesNotMatch(aliceText, /grant:grant_bob/);
  assert.match(bobText, /grant:grant_bob/);
  assert.doesNotMatch(bobText, /grant:grant_alice/);
});

test("the provider is built once per origin the Worker is reached at", async () => {
  const built: string[] = [];
  const worker = hostedWorker(
    (opts) => {
      built.push((opts as unknown as { resourceMetadata: { resource: string } }).resourceMetadata.resource);
      return { fetch: () => new Response("ok") };
    },
    { ...UI, provider: "google", makeServer: () => ({ server: server() }) },
  );
  const env = {} as never;
  await worker.fetch(new Request(`${ORIGIN}/a`), env, {});
  await worker.fetch(new Request(`${ORIGIN}/b`), env, {});
  await worker.fetch(new Request("https://other.example.com/a"), env, {});
  assert.deepEqual(built, [`${ORIGIN}/mcp`, "https://other.example.com/mcp"]);
});

test("check_approval reports only approvals held through this connection: one agent key serves everyone", async () => {
  const anaId = "6f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f";
  const bobId = "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const anaTag = await connectionThreadId({ grantId: "grant_ana" });
  const bobTag = await connectionThreadId({ grantId: "grant_bob" });
  assert.notEqual(anaTag, bobTag);
  assert.ok(!anaTag.includes("grant_ana"), "the tag does not reveal the connection id");

  // A fake Alter: each approval remembers the thread id its held request was sent with.
  const held = new Map([[anaId, anaTag], [bobId, bobTag], ["8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e", undefined]]);
  const asked: string[] = [];
  const original = Agent.prototype.getApprovalStatus;
  Agent.prototype.getApprovalStatus = async function (approvalId: string) {
    asked.push(approvalId);
    const tag = held.get(approvalId);
    return {
      status: "executed",
      decidedAt: new Date("2026-12-17T00:00:00Z"),
      executedAt: new Date("2026-12-17T00:00:01Z"),
      decisionReason: "looks fine",
      executionError: null,
      context: tag ? { thread_id: tag } : null,
    } as never;
  } as typeof original;
  try {
    const ana = createAlterCaller({ apiKey: `alter_key_${"x".repeat(40)}`, grantId: "grant_ana" }, "google", "gmail-mcp");
    assert.equal((await ana.approvalStatus(anaId)).status, "executed", "her own approval");
    await assert.rejects(ana.approvalStatus(bobId), ApprovalNotFoundError, "Bob's approval, even with its real id");
    await assert.rejects(ana.approvalStatus("8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"), ApprovalNotFoundError, "an untagged approval");
    const before = asked.length;
    for (const malformed of ["", "x", `${anaId}?wait=25`, `${anaId}/../x`, "../approvals"]) {
      await assert.rejects(ana.approvalStatus(malformed), ApprovalNotFoundError, `malformed: ${malformed}`);
    }
    assert.equal(asked.length, before, "a malformed id never reaches Alter");
    assert.equal(describeError(new ApprovalNotFoundError(), "Gmail"), "No approval with that id was found for this account.");
    await ana.close();
  } finally {
    Agent.prototype.getApprovalStatus = original;
  }
});
