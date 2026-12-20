// The setup check against a stand-in app: it must report what stops a server's tools from
// working, and the rules that differ, and nothing when the app matches the README.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkServer, readApp, readServer, readmeSetup } from "./check-setup.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVERS = readdirSync(new URL("../packages/", import.meta.url)).filter((name) => name.endsWith("-mcp"));
const X_SCOPES = ["tweet.read", "tweet.write", "users.read", "like.write", "media.write", "offline.access"];
const include = (binding) => [{ mode: "include", provider_id: null, target_id: null, target_slug: null, ...binding }];
const onAgent = include({ level: "agent", target_id: "a1" });

/** An app on which the X server is set up as its README says, after `change` has altered it. */
function checkX(change = () => {}, options = {}) {
  const server = readServer(ROOT, "x-mcp");
  const live = {
    providers: [{ provider_id: "twitter", status: "active", credential_source: "custom", scopes: [...X_SCOPES] }],
    secrets: [],
    agents: [{ id: "a1", name: "gtm-x", version: 3, scopes: { twitter: [...X_SCOPES] } }],
    rules: server.setups[0].rules.map(({ name, type, body }) => ({ name, rule_type: type, rule_body: structuredClone(body), enabled: true, bindings: onAgent })),
  };
  change(live);
  return checkServer({ ...server, live, app: "app-1", ...options });
}

test("every server's README says what to set up, and asks for the scopes its worker does", () => {
  for (const folder of SERVERS) {
    const { setups, narrowed } = readServer(ROOT, folder);
    assert.ok(setups.length > 0, `packages/${folder}/README.md has no \`alter agents create\``);
    for (const setup of setups) {
      assert.ok(setup.secret || setup.scopes.length > 0, `${folder}: no scopes`);
      assert.ok(setup.rules.length > 0, `${folder}: no recommended rule after \`alter agents create\``);
    }
    if (narrowed) assert.deepEqual([...narrowed].sort(), [...setups[0].scopes].sort(), `${folder}: src/worker.ts and the README ask for different scopes`);
  }
});

test("reports nothing when the app matches, whatever the order and the approvers", () => {
  const { agent, fails, warnings } = checkX((live) => {
    live.providers[0].scopes.reverse();
    const rule = live.rules.find((r) => r.rule_type === "require_approval").rule_body;
    rule.when.match.operations.reverse();
    rule.approval = { approvers: ["lead@example.com"], channels: ["slack"], expires_in_seconds: 60 };
  });
  assert.deepEqual({ agent, fails, warnings }, { agent: "gtm-x", fails: [], warnings: [] });
});

test("a scope missing from the provider fails, with the command that adds it to the ones there", () => {
  const without = (live) => (live.providers[0].scopes = X_SCOPES.filter((scope) => scope !== "media.write"));
  const [fail, ...rest] = checkX(without).fails;
  assert.equal(rest.length, 0);
  assert.match(fail, /^twitter does not have media\.write, so the tools that need it fail\. Allow it in the OAuth app at twitter/);
  assert.match(fail, /alter providers update --app app-1 --provider twitter --scopes tweet\.read,tweet\.write,users\.read,like\.write,offline\.access,media\.write --fields breaking_changes\n/);

  const [shared] = checkX((live) => {
    without(live);
    live.providers[0].credential_source = "shared_dev";
  }).fails;
  assert.match(shared, /Alter's shared twitter app: alter providers setup-guide/);
});

test("a scope missing from the agent fails, including one only the provider has, and keeps the agent's others", () => {
  const [fail, ...rest] = checkX((live) => {
    live.providers[0].scopes.push("bookmark.read");
    live.agents[0].scopes.slack = ["chat:write"];
  }).fails;
  assert.equal(rest.length, 0);
  assert.match(fail, /the agent gtm-x may not use bookmark\.read, so Alter refuses to connect accounts/);
  const scopes = JSON.parse(fail.match(/--expected-version 3 --scopes '(.*)'/)[1]);
  assert.deepEqual(scopes, { twitter: [...X_SCOPES, "bookmark.read"], slack: ["chat:write"] });
});

test("a server that narrows its connections needs only its own scopes on the agent", () => {
  const server = readServer(ROOT, "gmail-mcp");
  const scopes = server.narrowed;
  const live = {
    providers: [{ provider_id: "google", status: "active", scopes: [...scopes, "https://www.googleapis.com/auth/calendar.events"] }],
    secrets: [],
    agents: [{ id: "a1", name: "gmail-agent", version: 1, scopes: { google: scopes } }],
    rules: [],
  };
  assert.deepEqual(checkServer({ ...server, live }).fails, []);
});

test("a provider that is missing or disabled fails; one without selectable scopes does not", () => {
  assert.match(checkX((live) => (live.providers = [])).fails[0], /^twitter is not set up on this app/);
  assert.match(checkX((live) => (live.providers[0].status = "disabled")).fails[0], /^the twitter provider is disabled/);
  const notion = {
    providers: [{ provider_id: "notion", status: "active", scopes: [] }],
    secrets: [],
    agents: [{ id: "a1", name: "notion-agent", version: 1, scopes: { notion: ["notion"] } }],
    rules: [],
  };
  assert.deepEqual(checkServer({ ...readServer(ROOT, "notion-mcp"), live: notion }).fails, []);
});

test("a rule that differs, is off, or excludes the agent is a warning; one set on the app or provider counts", () => {
  const approval = (live) => live.rules.find((rule) => rule.rule_type === "require_approval");
  const everyWrite = checkX((live) => (approval(live).rule_body.when = { match: { families: ["send", "write"] } }));
  assert.deepEqual(everyWrite.fails, []);
  assert.equal(everyWrite.warnings.length, 1);
  assert.match(everyWrite.warnings[0], /"Approve every post, like and repost" is not on gtm-x as written/);
  assert.match(everyWrite.warnings[0], /App: .*\{"match":\{"families":\["send","write"\]\}\}/);

  for (const change of [
    (live) => (approval(live).enabled = false),
    (live) => (approval(live).bindings = include({ level: "agent", target_id: "another" })),
    (live) => (approval(live).bindings = [...include({ level: "app" }), { mode: "exclude", level: "agent", target_id: "a1" }]),
  ]) assert.equal(checkX(change).warnings.length, 1);
  for (const binding of [{ level: "app" }, { level: "provider", provider_id: "twitter" }])
    assert.deepEqual(checkX((live) => (approval(live).bindings = include(binding))).warnings, []);
});

test("a rule the README does not have is a warning: it can refuse what the others allow", () => {
  const old = { name: "No reads", rule_type: "json_match", enabled: true, rule_body: { when: { family: ["read"] }, effect: "deny" } };
  const { fails, warnings } = checkX((live) => live.rules.push({ ...old, bindings: onAgent }));
  assert.deepEqual(fails, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /gtm-x also has a rule the README does not.*\n"No reads" \(json_match\) \{"family":\["read"\]\}$/);
  assert.deepEqual(checkX((live) => live.rules.push({ ...old, bindings: onAgent, enabled: false })).warnings, []);
});

test("finds the server's agent by name, skips a server without one, and never guesses between several", () => {
  const rename = (...names) => (live) => (live.agents = names.map((name, i) => ({ ...live.agents[0], id: `a${i + 1}`, name })));
  assert.equal(checkX(rename("other", "x-agent")).agent, "x-agent");
  assert.match(checkX(rename("poster")).skipped, /If it runs as poster, add --agent x-mcp=<agent>/);
  assert.equal(checkX(rename("poster"), { named: true }).agent, "poster");
  assert.match(checkX(rename("poster", "writer"), { named: true }).fails.at(-1), /name it with --agent x-mcp=<agent>/);
  assert.equal(checkX(rename("poster", "writer"), { chosen: "writer" }).agent, "writer");
  assert.match(checkX(undefined, { chosen: "nobody" }).fails.at(-1), /no active agent nobody/);
  assert.match(checkX((live) => (live.agents = [])).skipped, /no agent on this app/);
});

test("uses the API-key setup when the app has the managed secret instead of the OAuth provider", () => {
  const server = readServer(ROOT, "stripe-mcp");
  const live = {
    providers: [],
    secrets: [{ slug: "stripe", status: "active" }],
    agents: [{ id: "a1", name: "finance-agent", version: 1, scopes: { managed_secret_slugs: ["stripe"] } }],
    rules: [{ name: "r", rule_type: "operation_allowlist", enabled: true, bindings: onAgent, rule_body: { operations: ["PostRefunds"], families: ["read"] } }],
  };
  assert.deepEqual(checkServer({ ...server, live }), { folder: "stripe-mcp", what: "stripe", agent: "finance-agent", fails: [], warnings: [] });
  live.secrets = [];
  assert.match(checkServer({ ...server, live }).fails[0], /managed secret stripe is not on this app/);
});

test("a README nobody filled in fails before it is compared", () => {
  const readme = readFileSync(new URL("../templates/server/README.md", import.meta.url), "utf8").replaceAll("__ID__", "asana").replaceAll("__AGENT__", "asana-agent").replaceAll("__SCOPES_JSON__", '"<scope>"');
  const live = { providers: [], secrets: [], agents: [{ id: "a1", name: "asana-agent", scopes: {} }], rules: [] };
  assert.match(checkServer({ folder: "asana-mcp", setups: readmeSetup(readme), live }).fails[0], /still says <scope>/);
});

test("reads every page of rules, and only ever reads", async () => {
  const calls = [];
  const rows = Array.from({ length: 130 }, (_, i) => ({ rule: { id: i } }));
  const { rules } = await readApp(async (args) => {
    calls.push(args.join(" "));
    if (args[0] !== "policy") return [];
    const at = Number(args[args.indexOf("--offset") + 1]);
    return rows.slice(at, at + Number(args[args.indexOf("--limit") + 1]));
  }, "app-1");
  assert.equal(rules.length, 130);
  for (const call of calls) assert.match(call, /^(providers|managed-secrets|agents|policy rules) list .*--app app-1/);
});
