// Checks that each hosted server can start a sign-in, the step that fails when
// its return URL is not registered on the Alter app. For each server it does
// what an MCP client and a browser do up to Alter's sign-in page:
//   1. reads the OAuth metadata and registers a client (dynamic registration),
//   2. opens the consent page, then
//   3. chooses "Allow and sign in", which makes the server start a sign-in
//      with Alter in redirect mode.
// Step 3 redirects the browser to Alter's sign-in page when Alter accepted the
// return URL, and answers "This server is not set up for sign-in yet" when it
// refused it.
//
// Side effects, per server and run: one registered OAuth client stays in the
// Worker's KV, and one Alter sign-in session is started and left to expire.
// Nobody signs in and no token is issued.
//
// Usage:
//   pnpm check:hosted --subdomain <workers-subdomain>   every packages/*-mcp Worker
//   pnpm check:hosted https://mcp.example.com ...        explicit server addresses
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const REDIRECT_URI = "http://127.0.0.1:53682/callback";
const TIMEOUT_MS = 20_000;

function usage(message) {
  if (message) console.error(message);
  console.error("Usage: pnpm check:hosted --subdomain <workers-subdomain> | <server address> ...");
  process.exit(2);
}

function workerNames() {
  const root = new URL("../packages/", import.meta.url).pathname;
  return readdirSync(root)
    .filter((dir) => dir.endsWith("-mcp"))
    .map((dir) => {
      const config = readFileSync(join(root, dir, "wrangler.jsonc"), "utf8");
      const name = config.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
      if (!name) throw new Error(`packages/${dir}/wrangler.jsonc has no "name".`);
      return name;
    });
}

function targets(argv) {
  const at = argv.indexOf("--subdomain");
  if (at !== -1) {
    const subdomain = argv[at + 1];
    if (!subdomain || subdomain.startsWith("-")) usage("--subdomain needs a value, e.g. my-team (from my-team.workers.dev).");
    return workerNames().map((name) => `https://${name}.${subdomain}.workers.dev`);
  }
  const urls = argv.filter((arg) => !arg.startsWith("-"));
  if (urls.length === 0) usage();
  return urls.map((url) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") usage(`${url}: a hosted server is reached over https.`);
    return parsed.origin;
  });
}

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const unescapeHtml = (text) =>
  text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const pageText = (html) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

async function call(url, init = {}) {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
}

export async function check(origin) {
  const metadataResponse = await call(`${origin}/.well-known/oauth-authorization-server`);
  if (!metadataResponse.ok) return { ok: false, detail: `OAuth metadata answered ${metadataResponse.status}: is the Worker deployed at this address?` };
  const metadata = await metadataResponse.json();

  const registration = await call(metadata.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Alter sign-in check",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });
  if (!registration.ok) return { ok: false, detail: `client registration answered ${registration.status}` };
  const { client_id: clientId } = await registration.json();

  const verifier = base64url(randomBytes(48));
  const authorize = new URL(metadata.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: base64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    state: base64url(randomBytes(16)),
  }).toString();

  const consent = await call(authorize);
  const consentHtml = await consent.text();
  const handle = consentHtml.match(/name="handle" value="([^"]*)"/)?.[1];
  if (consent.status !== 200 || handle === undefined) {
    return { ok: false, detail: `the consent page answered ${consent.status}: ${pageText(consentHtml).slice(0, 160)}` };
  }
  const cookies = consent.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");

  const start = await call(new URL("/authorize", origin), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookies ? { cookie: cookies } : {}) },
    body: new URLSearchParams({ handle: unescapeHtml(handle), decision: "approve" }),
  });
  const startText = pageText(await start.text());
  const location = start.headers.get("location") ?? "";
  if (start.status === 302 && URL.canParse(location) && new URL(location).origin !== new URL(origin).origin) {
    return { ok: true, detail: `starts a sign-in at ${new URL(location).host}` };
  }
  if (/not set up for sign-in yet/.test(startText)) {
    return {
      ok: false,
      detail: `Alter refused the return URL. Register ${origin}/authorize/return on the app: Identity Provider → Manage provider → Sign-in protection → Return URLs.`,
    };
  }
  return { ok: false, detail: `starting a sign-in answered ${start.status}: ${startText.slice(0, 200)}` };
}

async function main() {
  const origins = targets(process.argv.slice(2));
  const results = await Promise.all(
    origins.map(async (origin) => {
      try {
        return { origin, ...(await check(origin)) };
      } catch (error) {
        return { origin, ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  for (const { origin, ok, detail } of results) console.log(`${ok ? "ok  " : "FAIL"} ${origin}  ${detail}`);
  const failed = results.filter((result) => !result.ok).length;
  console.log(failed ? `\n${failed} of ${results.length} servers cannot start a sign-in.` : `\nAll ${results.length} servers can start a sign-in.`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
