// A generated server must compile and pass every shared rule before anyone edits it,
// whatever the provider. Each is generated into a throwaway copy of the repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { readServer } from "./check-setup.mjs";
import { newServer } from "./new-server.mjs";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temporary = [];
after(() => temporary.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** The parts of the repository the generator reads, with its installed dependencies linked in. */
function copyOfRepository() {
  const root = mkdtempSync(join(tmpdir(), "new-server-"));
  temporary.push(root);
  for (const path of ["README.md", "package.json", "tsconfig.base.json", "templates"]) cpSync(join(ROOT, path), join(root, path), { recursive: true });
  cpSync(join(ROOT, "packages/github-mcp"), join(root, "packages/github-mcp"), { recursive: true, filter: (path) => !/\/(node_modules|dist|dist-test)(\/|$)/.test(path) });
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"));
  return root;
}

const read = (dir, file) => readFileSync(join(dir, file), "utf8");
/** The rule bodies a README tells people to save, each of which must be valid JSON. */
const policies = (readme) => [...readme.matchAll(/^echo '(.*)' \| \\$/gm)].map((match) => JSON.parse(match[1]));

const CASES = {
  "an OAuth provider": { provider: "cal-com", name: "Cal.com", api: "https://api.cal.com/v2/" },
  "a provider whose users store an API key": { provider: "openai", name: "OpenAI", api: "https://api.openai.com/v1", auth: "api-key" },
  "a Google product, narrowed to its own scopes": { provider: "google", name: "Google Sheets", folder: "google-sheets-mcp", api: "https://sheets.googleapis.com/v4", scopes: ["https://www.googleapis.com/auth/spreadsheets"] },
};

for (const [what, options] of Object.entries(CASES)) {
  test(`generates a server that compiles and passes every shared rule: ${what}`, { timeout: 120_000 }, async () => {
    const root = copyOfRepository();
    const { folder, target } = newServer({ root, ...options });
    symlinkSync(join(ROOT, "packages/github-mcp/node_modules"), join(target, "node_modules"));

    const tsc = join(root, "node_modules/typescript/bin/tsc");
    await run(process.execPath, [tsc, "-p", "tsconfig.test.json"], { cwd: target });
    mkdirSync(join(target, "dist"));
    await run(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: target });
    // NODE_TEST_CONTEXT would make the inner run report to this one instead of exiting with its own result.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    await run(process.execPath, ["--test", ...["hosted", "server", "tool-rules"].map((name) => `dist-test/tests/${name}.test.js`)], { cwd: target, env });

    const generated = ["README.md", "package.json", "server.json", "wrangler.jsonc", "src/index.ts", "src/worker.ts", "src/server.ts", "tests/server.test.ts"];
    for (const file of generated) {
      assert.doesNotMatch(read(target, file), /__[A-Z]+__|<!-- \/?(oauth|api-key) -->/, `${file}: unfilled placeholder`);
      assert.doesNotMatch(read(target, file).replaceAll("utm_source=github", "").replace(/"source": "github"|\.github|github\.com/g, ""), /github-mcp|"github"|GitHub/, `${file}: left over from the server it was copied from`);
    }
    assert.match(read(target, "wrangler.jsonc"), new RegExp(`"name": "alter-${folder}"`));

    // pnpm check:setup reads what the server needs from this README.
    const { setups, narrowed } = readServer(root, folder);
    assert.equal(setups.length, 1);
    assert.deepEqual(narrowed, options.provider === "google" ? options.scopes : undefined);
    assert.equal(setups[0].secret ?? setups[0].provider, options.provider);
    assert.equal(setups[0].rules.length, 2);

    const [approve, block] = policies(read(target, "README.md"));
    assert.deepEqual(approve.when, { method: ["POST", "PUT", "PATCH"] });
    assert.deepEqual(block, { when: { method: ["DELETE"] }, effect: "deny" });
    // An OAuth connection's owner approves by default; an API key has no default approver, so the rule must name one.
    assert.equal("approvers" in approve.approval, options.auth === "api-key");
  });
}

test("a Google server asks only for its own scopes and the signed-in account; others set neither", () => {
  const root = copyOfRepository();
  const worker = (options) => read(newServer({ root, ...options }).target, "src/worker.ts");
  const google = worker(CASES["a Google product, narrowed to its own scopes"]);
  assert.match(google, /scopes: \[\n\s+"https:\/\/www\.googleapis\.com\/auth\/spreadsheets",\n\s+\],\n\s+sameAccountAsSignIn: true/);
  assert.doesNotMatch(worker(CASES["an OAuth provider"]), /scopes:|sameAccountAsSignIn/);
});

test("refuses input that would write a broken or unsafe server, and never overwrites one", () => {
  const root = copyOfRepository();
  const asana = { root, provider: "asana", api: "https://app.asana.com/api/1.0" };
  for (const [change, message] of [
    [{ provider: "../evil" }, /provider's id/],
    [{ api: "http://app.asana.com" }, /https/],
    [{ api: "https://x.com/`${process.env.KEY}`" }, /https/],
    [{ name: 'A"; import "evil' }, /--name/],
    [{ folder: "asana" }, /-mcp/],
    [{ auth: "basic" }, /--auth/],
    [{ provider: "google", scopes: [] }, /--scopes/],
  ]) {
    assert.throws(() => newServer({ ...asana, ...change }), message);
  }
  const before = read(root, "README.md");
  newServer(asana);
  assert.notEqual(read(root, "README.md"), before);
  assert.throws(() => newServer(asana), /already exists/);
});
