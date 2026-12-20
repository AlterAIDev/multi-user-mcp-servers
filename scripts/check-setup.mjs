// Compares what each server needs with what is set up in your Alter app. The code, its
// README and the app's settings change separately, and the tests use stand-in providers, so
// nothing else notices when a server gains a tool and the live app is not updated with it.
//
// What a server needs is read from its README, the steps people follow to set it up:
//   - the scopes in `alter agents create`,
//   - the rules in the first `alter policy rules create` block after it.
// For each server it then checks, in the app:
//   - the provider (or managed secret) exists, is active, and has every scope the server needs,
//   - the agent may use every scope the server asks people for,
//   - each recommended rule applies to the agent, and no other rule does. A different or extra
//     rule may be your choice, so this is a warning.
//
// It only reads, through the `alter` CLI you are signed in to. It cannot see settings at the
// provider, such as whether its OAuth app lets other people connect.
//
// Usage:
//   pnpm check:setup --app <app-id>                          every server set up on the app
//   pnpm check:setup --app <app-id> asana-mcp                one server, set up or not
//   pnpm check:setup --app <app-id> --agent asana-mcp=my-bot when the agent's name does not say which server it is for
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

export const USAGE = "Usage: pnpm check:setup --app <app-id> [<server> ...] [--agent <server>=<agent name or id>]";
const SECRETS = "managed_secret_slugs";
const RULES_PAGE = 100;

/** What a README says to set up, one entry per `alter agents create` (Stripe's has two: OAuth and API keys). */
export function readmeSetup(readme) {
  return readme
    .split(/^(?=alter agents create )/m)
    .slice(1)
    .map((part) => {
      const agentName = part.match(/--name (\S+)/)?.[1];
      const allowed = Object.entries(JSON.parse(part.match(/--scopes '(\{.*?\})'/s)?.[1] ?? "{}"));
      if (!agentName || allowed.length !== 1) throw new Error("its README's `alter agents create` needs a --name, and --scopes for one provider.");
      const [[key, values]] = allowed;
      const block = (part.match(/^```bash\n[\s\S]*?^```$/gm) ?? []).find((text) => text.includes("alter policy rules create")) ?? "";
      const rules = [...block.matchAll(/^echo '(.*)' \| \\\n\s+alter policy rules create (.*)$/gm)]
        .filter(([, , options]) => options.includes("--agent "))
        .map(([, body, options]) => ({
          name: options.match(/--name "([^"]+)"/)?.[1] ?? "unnamed",
          type: options.match(/--type (\S+)/)?.[1] ?? "json_match",
          body: JSON.parse(body),
        }));
      return key === SECRETS ? { agentName, secret: values[0], scopes: [], rules } : { agentName, provider: key, scopes: values, rules };
    });
}

/** The scopes a hosted server narrows each connection to (the Google servers), or undefined: it asks for all of the provider's. */
export function workerScopes(source) {
  const list = source.match(/^ {2}scopes: \[([^\]]*)\]/m)?.[1];
  return list === undefined ? undefined : [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

/** A rule body in a form that compares equal whatever its order, without the parts that are yours to choose. */
function comparable(body, agentId) {
  const { approval: _approval, expires_at: _expires, reason: _reason, ...rest } = body;
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
    return value === "<agent-id>" ? agentId : value;
  };
  return JSON.stringify(sorted(rest));
}

const missing = (needed, held) => needed.filter((scope) => !held.includes(scope));

function allows(agent, setup) {
  return setup.secret ? (agent.scopes?.[SECRETS] ?? []).includes(setup.secret) : setup.provider in (agent.scopes ?? {});
}

/** The agent a server runs as: the one named with --agent, or the README's name, or a name containing the server's (gtm-x for x-agent). */
function findAgent(agents, setup, { chosen, named }) {
  if (chosen) return { agent: agents.find((agent) => agent.id === chosen || agent.name === chosen) };
  const candidates = agents.filter((agent) => allows(agent, setup));
  const word = setup.agentName.replace(/-agent$/, "");
  const alike = candidates.filter((agent) => `-${agent.name}-`.includes(`-${word}-`));
  const exact = agents.find((agent) => agent.name === setup.agentName);
  if (exact) return { agent: exact };
  if (alike.length === 1) return { agent: alike[0] };
  if (named && candidates.length === 1) return { agent: candidates[0] };
  return { candidates };
}

function appliesTo(rule, agent, setup) {
  const matches = (binding) =>
    binding.level === "app" ||
    (binding.level === "agent" && binding.target_id === agent.id) ||
    (binding.level === "provider" && setup.provider !== undefined && binding.provider_id === setup.provider) ||
    (setup.secret !== undefined && binding.target_slug === setup.secret);
  const bindings = rule.bindings ?? [];
  return rule.enabled && bindings.some((b) => b.mode === "include" && matches(b)) && !bindings.some((b) => b.mode === "exclude" && matches(b));
}

/** Compares one server with the app. `live` holds the app's providers, secrets, agents and rules. */
export function checkServer({ folder, setups, narrowed, live, app = "<app-id>", chosen, named = false }) {
  const found = setups.map((setup) => ({ setup, ...findAgent(live.agents, setup, { chosen, named }) }));
  const isSetUp = ({ setup }) =>
    setup.secret ? live.secrets.some((s) => s.slug === setup.secret) : live.providers.some((p) => p.provider_id === setup.provider);
  const match = found.find((f) => f.agent && isSetUp(f)) ?? found.find((f) => f.agent) ?? found.find(isSetUp) ?? found[0];
  const { setup, agent, candidates = [] } = match;
  const what = setup.provider ?? setup.secret;
  if (!agent && !named && !chosen) {
    const hint = candidates.length > 0 ? ` If it runs as ${candidates.map((a) => a.name).join(" or ")}, add --agent ${folder}=<agent>.` : "";
    return { folder, skipped: `no agent on this app looks like its own.${hint}` };
  }

  const fails = [];
  const warnings = [];
  const placeholder = [...setup.scopes, setup.secret ?? ""].find((scope) => scope.startsWith("<"));
  if (placeholder) return { folder, what, agent: agent?.name, fails: [`its README still says ${placeholder}. Fill in the scopes its tools need (docs/build-a-server.md, step 1).`], warnings };
  const needed = narrowed ?? setup.scopes;

  let asked = needed;
  if (setup.secret) {
    const secret = live.secrets.find((s) => s.slug === setup.secret);
    if (!secret) fails.push(`the managed secret ${setup.secret} is not on this app, so nobody can connect. README, step 2.`);
    else if (secret.status !== "active") fails.push(`the managed secret ${setup.secret} is ${secret.status}.`);
  } else {
    const provider = live.providers.find((p) => p.provider_id === setup.provider);
    if (!provider) {
      fails.push(`${setup.provider} is not set up on this app, so nobody can connect. README, step 2.`);
    } else {
      if (provider.status !== "active") fails.push(`the ${setup.provider} provider is ${provider.status}.`);
      // A provider without selectable scopes, such as Notion, is saved with none.
      const lacking = provider.scopes.length === 0 ? [] : missing(needed, provider.scopes);
      if (lacking.length > 0) {
        const them = lacking.length === 1 ? "it" : "them";
        const first =
          provider.credential_source === "shared_dev"
            ? `You use Alter's shared ${setup.provider} app: alter providers setup-guide --provider ${setup.provider} --scopes <scopes> says whether it covers ${them}. If not, add your own OAuth app. Then:`
            : `Allow ${them} in the OAuth app at ${setup.provider}, then:`;
        fails.push(
          `${setup.provider} does not have ${lacking.join(", ")}, so the tools that need ${them} fail. ${first}\n` +
            `alter providers update --app ${app} --provider ${setup.provider} --scopes ${[...provider.scopes, ...lacking].join(",")} --fields breaking_changes\n` +
            "People who already connected must connect again.",
        );
      }
      if (!narrowed) asked = provider.scopes.length === 0 ? [] : [...new Set([...provider.scopes, ...needed])];
    }
  }

  if (!agent) {
    fails.push(chosen ? `there is no active agent ${chosen} on this app.` : `it has no agent of its own on this app. README, step 3, or name it with --agent ${folder}=<agent>.`);
    return { folder, what, fails, warnings };
  }
  if (!allows(agent, setup)) {
    fails.push(`the agent ${agent.name} may not use ${what}. README, step 3, has its --scopes.`);
  } else if (setup.provider) {
    const held = agent.scopes[setup.provider];
    const lacking = missing(asked, held);
    if (lacking.length > 0) {
      const scopes = JSON.stringify({ ...agent.scopes, [setup.provider]: [...held, ...lacking] });
      // First: an agent allowed more than the provider asks for refuses nobody, the reverse does.
      fails.unshift(
        `the agent ${agent.name} may not use ${lacking.join(", ")}, so Alter refuses to connect accounts to it:\n` +
          `alter agents update --app ${app} --agent ${agent.id} --expected-version ${agent.version} --scopes '${scopes}'`,
      );
    }
  }

  const applied = live.rules.filter((rule) => appliesTo(rule, agent, setup));
  const same = (rule, other) => other.rule_type === rule.type && comparable(other.rule_body, agent.id) === comparable(rule.body, agent.id);
  const extra = applied.filter((other) => !setup.rules.some((rule) => same(rule, other)));
  let differs = false;
  for (const rule of setup.rules) {
    if (applied.some((other) => same(rule, other))) continue;
    differs = true;
    const others = extra.filter((other) => other.rule_type === rule.type).map((other) => `"${other.name}" ${JSON.stringify(other.rule_body.when ?? other.rule_body)}`);
    warnings.push(
      `the README's rule "${rule.name}" is not on ${agent.name} as written. Keep yours if you chose it.\n` +
        `README: ${JSON.stringify(rule.body.when ?? rule.body)}\n` +
        `App:    ${others.join("\n        ") || "no rule of this type"}`,
    );
  }
  // An older rule left beside the new ones can still refuse or hold what they allow.
  if (!differs && extra.length > 0) {
    warnings.push(
      `${agent.name} also has ${extra.length === 1 ? "a rule" : "rules"} the README does not. Keep ${extra.length === 1 ? "it" : "them"} if you chose ${extra.length === 1 ? "it" : "them"}, and check that the tools still work:\n` +
        extra.map((rule) => `"${rule.name}" (${rule.rule_type}) ${JSON.stringify(rule.rule_body.when ?? rule.rule_body)}`).join("\n"),
    );
  }
  return { folder, what, agent: agent.name, fails, warnings };
}

/** Everything the check compares with, read through the CLI. `alter` runs one command and returns its JSON. */
export async function readApp(alter, app) {
  const target = app ? ["--app", app] : [];
  const pages = async (args, size) => {
    const all = [];
    for (;;) {
      const page = await alter([...args, ...target, "--limit", String(size), "--offset", String(all.length), "--output", "json"]);
      all.push(...page);
      if (page.length < size) return all;
    }
  };
  const [providers, secrets, agents, rules] = await Promise.all([
    alter(["providers", "list", ...target, "--output", "json"]),
    alter(["managed-secrets", "list", ...target, "--output", "json"]),
    pages(["agents", "list", "--status", "active"], RULES_PAGE),
    pages(["policy", "rules", "list", "--all-levels"], RULES_PAGE),
  ]);
  return { providers, secrets, agents, rules: rules.map((row) => row.rule) };
}

export function readServer(root, folder) {
  const read = (file) => readFileSync(join(root, "packages", folder, file), "utf8");
  return { folder, setups: readmeSetup(read("README.md")), narrowed: workerScopes(read("src/worker.ts")) };
}

const run = promisify(execFile);
async function alterCli(args) {
  try {
    const { stdout } = await run("alter", args, { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("The alter CLI is not installed: npm install -g @alter-ai/cli, then alter auth login.");
    throw new Error(`alter ${args.slice(0, 3).join(" ")} failed: ${(error.stderr || error.message).trim()}`);
  }
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { app: { type: "string" }, agent: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(USAGE);
  const chosen = Object.fromEntries(
    (values.agent ?? []).map((pair) => {
      const at = pair.indexOf("=");
      if (at < 1) throw new Error(`--agent takes <server>=<agent name or id>, such as asana-mcp=my-bot.\n${USAGE}`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
  for (const folder of [...positionals, ...Object.keys(chosen)]) {
    if (!/^[a-z0-9-]+-mcp$/.test(folder) || !existsSync(join(root, "packages", folder))) throw new Error(`There is no server packages/${folder}.`);
  }
  const folders = positionals.length > 0 ? positionals : readdirSync(join(root, "packages")).filter((name) => name.endsWith("-mcp"));
  const servers = folders.map((folder) => {
    try {
      return readServer(root, folder);
    } catch (error) {
      throw new Error(`packages/${folder}: ${error.message}`);
    }
  });
  const live = await readApp(alterCli, values.app);

  const results = servers.map((server) => checkServer({ ...server, live, app: values.app, chosen: chosen[server.folder], named: positionals.includes(server.folder) }));
  const indent = (text) => text.replaceAll("\n", "\n       ");
  for (const { folder, what, agent, fails, warnings, skipped } of results) {
    if (skipped) {
      console.log(`skip   ${folder}: ${skipped}`);
      continue;
    }
    if (fails.length + warnings.length === 0) console.log(`ok     ${folder}  ${what}, agent ${agent}`);
    for (const text of fails) console.log(`FAIL   ${folder}: ${indent(text)}`);
    for (const text of warnings) console.log(`warn   ${folder}: ${indent(text)}`);
  }
  const checked = results.filter((result) => !result.skipped);
  const failed = checked.filter((result) => result.fails.length > 0);
  console.log(
    checked.length === 0
      ? "\nNo server here is set up on this app."
      : failed.length > 0
        ? `\n${failed.length} of ${checked.length} servers cannot do everything their README says.`
        : `\nAll ${checked.length} servers checked have the scopes they need.`,
  );
  console.log("Not checked: whether each provider's OAuth app lets other people connect (docs/deploy-hosted.md, step 2).");
  process.exitCode = failed.length > 0 || checked.length === 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
