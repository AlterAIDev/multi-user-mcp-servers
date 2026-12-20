// Starts a new MCP server for any provider Alter supports, in packages/<provider>-mcp:
//
//   pnpm new-server asana --name Asana --api https://app.asana.com/api/1.0
//
// The result builds and passes every test as it is: two example tools to replace,
// the shared sign-in, approval and multi-user code, and a README with the provider,
// agent, policy and hosting steps filled in. See docs/build-a-server.md.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const USAGE = `Usage: pnpm new-server <provider> --api <url> [options]

  <provider>          The provider's id in Alter (alter providers list-catalog), or with
                      --auth api-key the slug of its managed secret
  --api <url>         The base URL of the provider's API, e.g. https://api.example.com/v1
  --name <name>       The provider's name as people write it (default: from the id)
  --auth <kind>       oauth (default): each person connects their account.
                      api-key: each person stores their own API key with Alter
  --scopes <a,b>      The OAuth scopes the tools need, filled in to the README. Required for google
  --folder <folder>   The package's folder (default: <provider>-mcp)`;

/** The server the non-tool files are copied from, so versions and settings stay current. */
const SOURCE = "github-mcp";
const SHARED = ["LICENSE", "tsconfig.json", "tsconfig.test.json", "src/alter.ts", "src/hosted.ts", "tests/hosted.test.ts", "tests/tool-rules.test.ts"];

const words = (text) => text.split(/[^A-Za-z0-9]+/).filter(Boolean);
const capital = (word) => word[0].toUpperCase() + word.slice(1);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function newServer({ root, provider, api, name, auth = "oauth", scopes = [], folder }) {
  check(/^[a-z0-9][a-z0-9-]*$/.test(provider ?? ""), "Give the provider's id in Alter, such as asana (alter providers list-catalog).");
  check(/^https:\/\/[^\s"'`\\${}]+$/.test(api ?? ""), "Give the provider's API base URL with --api, starting with https://.");
  check(auth === "oauth" || auth === "api-key", "--auth is oauth or api-key.");
  check(provider !== "google" || scopes.length > 0, "Google serves many products through one provider: pass the scopes this server needs with --scopes.");
  check(scopes.every((scope) => /^[^\s"'\\]+$/.test(scope)), "--scopes is a comma-separated list of scopes.");
  folder ??= `${provider}-mcp`;
  check(/^[a-z][a-z0-9-]*-mcp$/.test(folder), "--folder is lowercase and ends in -mcp, such as asana-mcp.");
  name ??= words(provider).map(capital).join(" ");
  check(/^[A-Za-z0-9][A-Za-z0-9 .&+-]{0,39}$/.test(name), "--name is up to 40 letters, digits, spaces and . & + -");
  const target = join(root, "packages", folder);
  check(!existsSync(target), `packages/${folder} already exists.`);

  const source = join(root, "packages", SOURCE);
  const base = folder.replace(/-mcp$/, "");
  const pascal = words(base).map(capital).join("");
  const read = (path) => readFileSync(path, "utf8");
  const files = {};

  const pkg = JSON.parse(read(join(source, "package.json")));
  pkg.name = `@alter-ai/${folder}`;
  pkg.mcpName = `io.github.AlterAIDev/${folder}`;
  pkg.version = "0.1.0";
  pkg.description = `Multi-user ${name} MCP server where the server never holds a ${name} credential: changes held for human approval and every call audited, backed by Alter.`;
  pkg.repository.directory = `packages/${folder}`;
  pkg.homepage = pkg.homepage.replace(SOURCE, folder);
  pkg.bin = { [`alter-${folder}`]: "./dist/index.js" };
  pkg.keywords = ["mcp", "mcp-server", "model-context-protocol", base, folder, "ai-agents", "human-in-the-loop", "multi-user", "alter"];
  files["package.json"] = `${JSON.stringify(pkg, null, 2)}\n`;

  const manifest = JSON.parse(read(join(source, "server.json")));
  manifest.name = pkg.mcpName;
  manifest.title = `Alter ${name} MCP Server`;
  manifest.description = `Multi-user ${name} MCP server: no tokens on the server, approvals, audit.`;
  manifest.version = pkg.version;
  manifest.repository.subfolder = `packages/${folder}`;
  Object.assign(manifest.packages[0], { identifier: pkg.name, version: pkg.version });
  for (const variable of manifest.packages[0].environmentVariables) variable.description = variable.description.replaceAll("GitHub", name);
  files["server.json"] = `${JSON.stringify(manifest, null, 2)}\n`;

  // The entry points differ between servers only in these names.
  const rename = (text) =>
    text.replaceAll(SOURCE, folder).replaceAll('"github"', `"${provider}"`).replaceAll("createGitHubServer", `create${pascal}Server`).replaceAll("GitHub", name);
  for (const file of ["wrangler.jsonc", "src/index.ts", "src/worker.ts"]) files[file] = rename(read(join(source, file)));
  files["src/version.ts"] = `export const VERSION = "${pkg.version}";\n`;
  if (provider === "google") {
    // One Google connection serves every Google server: narrow this one to its own scopes, and to
    // the Google account the person signed in with.
    files["src/worker.ts"] = files["src/worker.ts"].replace(
      '  provider: "google",\n',
      `  provider: "google",\n  scopes: [\n${scopes.map((scope) => `    ${JSON.stringify(scope)},\n`).join("")}  ],\n  sameAccountAsSignIn: true,\n`,
    );
  }

  const values = {
    __NAME__: name,
    __ID__: provider,
    __KIND__: auth === "oauth" ? "oauth" : "managed",
    __FOLDER__: folder,
    __AGENT__: `${base}-agent`,
    __PASCAL__: pascal,
    __TOOL__: base.replaceAll("-", "_"),
    __API__: api.replace(/\/+$/, ""),
    __HOST__: new URL(api).host,
    __SCOPES__: scopes.join(",") || "<scopes>",
    __SCOPES_JSON__: scopes.length > 0 ? scopes.map((scope) => JSON.stringify(scope)).join(",") : '"<scope>"',
  };
  const fill = (text) => text.replace(/__[A-Z]+(?:_[A-Z]+)*__/g, (key) => values[key] ?? key);
  const section = (text, kind, keep) =>
    text.replace(new RegExp(`<!-- ${kind} -->\\n([\\s\\S]*?)<!-- /${kind} -->\\n`, "g"), (_, inner) => (keep ? inner : ""));
  const template = (file) => read(join(root, "templates/server", file));
  files["src/server.ts"] = fill(template("server.ts"));
  files["tests/server.test.ts"] = fill(template("server.test.ts"));
  files["README.md"] = fill(section(section(template("README.md"), "oauth", auth === "oauth"), "api-key", auth === "api-key"));

  // The root README lists every server with its tools, and the tests hold it to that.
  const catalog = join(root, "README.md");
  const lines = read(catalog).split("\n");
  const last = lines.findLastIndex((line) => /^\| \[.*\]\(packages\/[a-z0-9-]+-mcp\) \|/.test(line));
  check(last >= 0, "The Servers table in README.md was not found.");
  lines.splice(last + 1, 0, `| [${name}](packages/${folder}) | \`${pkg.name}\` | \`list_items\`, \`create_item\`, \`check_approval\` | Every change |`);

  for (const dir of ["src", "tests"]) mkdirSync(join(target, dir), { recursive: true });
  for (const file of SHARED) copyFileSync(join(source, file), join(target, file));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(target, file), text);
  writeFileSync(catalog, lines.join("\n"));
  return { folder, target };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { api: { type: "string" }, name: { type: "string" }, auth: { type: "string" }, scopes: { type: "string" }, folder: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help || positionals.length !== 1) {
      console.log(USAGE);
      process.exit(values.help ? 0 : 1);
    }
    const scopes = (values.scopes ?? "").split(",").map((scope) => scope.trim()).filter(Boolean);
    const { folder } = newServer({ ...values, root: fileURLToPath(new URL("..", import.meta.url)), provider: positionals[0], scopes });
    console.log(`Created packages/${folder} and added it to the Servers table in README.md.

Next:
  1. pnpm install && pnpm --filter ./packages/${folder} test     it passes as it is
  2. Replace the two example tools in packages/${folder}/src/server.ts, with their tests and the README's tables
  3. Follow packages/${folder}/README.md: provider, agent, policy, client
  4. pnpm check:setup --app <app-id> ${folder}     compares your Alter app with that README
  5. Host it for other people: docs/deploy-hosted.md

Run step 4 again whenever a tool needs a new scope or rule.

The whole path: docs/build-a-server.md`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
