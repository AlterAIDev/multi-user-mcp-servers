// The sign-in check against a stand-in server: it must pass only when the
// server starts a sign-in, and name the missing return URL when Alter refused it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { check } from "./check-hosted.mjs";

const ORIGIN = "https://mcp.example.com";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A hosted server whose "Allow and sign in" step answers with `start`. */
function standIn(start) {
  const seen = {};
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({ registration_endpoint: `${ORIGIN}/oauth/register`, authorization_endpoint: `${ORIGIN}/authorize` });
    }
    if (url.pathname === "/oauth/register" && method === "POST") return Response.json({ client_id: "client-1" }, { status: 201 });
    if (url.pathname === "/authorize" && method === "GET") {
      seen.authorize = url;
      return new Response('<form><input type="hidden" name="handle" value="h&amp;1"></form>', {
        headers: { "content-type": "text/html", "set-cookie": "consent=abc; Path=/; Secure; HttpOnly" },
      });
    }
    if (url.pathname === "/authorize" && method === "POST") {
      seen.cookie = new Headers(init.headers).get("cookie");
      seen.form = new URLSearchParams(String(init.body));
      return start();
    }
    return new Response("not found", { status: 404 });
  };
  return seen;
}

test("passes when the server sends the browser to the sign-in, carrying the consent cookie and handle like a browser", async () => {
  const seen = standIn(() => new Response(null, { status: 302, headers: { location: "https://accounts.example.com/sign-in?s=1" } }));
  const result = await check(ORIGIN);
  assert.equal(result.ok, true);
  assert.match(result.detail, /accounts\.example\.com/);
  assert.equal(seen.cookie, "consent=abc");
  assert.equal(seen.form.get("handle"), "h&1");
  assert.equal(seen.form.get("decision"), "approve");
  assert.equal(seen.authorize.searchParams.get("code_challenge_method"), "S256");
});

test("fails and names the return URL to register when Alter refused it", async () => {
  standIn(
    () =>
      new Response(
        "<p>This server is not set up for sign-in yet: its operator must add https://mcp.example.com/authorize/return to the Alter app's sign-in return URLs.</p>",
        { status: 502, headers: { "content-type": "text/html" } },
      ),
  );
  const result = await check(ORIGIN);
  assert.equal(result.ok, false);
  assert.match(result.detail, /https:\/\/mcp\.example\.com\/authorize\/return/);
  assert.match(result.detail, /Manage provider → Sign-in protection/);
});

test("a redirect back to the server itself is not a sign-in", async () => {
  standIn(() => new Response(null, { status: 302, headers: { location: `${ORIGIN}/authorize` } }));
  assert.equal((await check(ORIGIN)).ok, false);
});

test("fails on any other answer, with the status", async () => {
  standIn(() => new Response("<p>The sign-in could not be started.</p>", { status: 502 }));
  const result = await check(ORIGIN);
  assert.equal(result.ok, false);
  assert.match(result.detail, /502/);
});
