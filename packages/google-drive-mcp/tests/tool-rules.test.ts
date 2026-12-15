// The rules every MCP server in this repository follows. Each server carries an
// identical copy (scripts/check-shared.mjs fails if one drifts or is missing), so
// a new server copied from an existing one is checked from its first test run.
// They cover what MCP directories and trust indexes review (OpenAI's app
// directory checks tool names, titles, descriptions, input schemas and the hints;
// M8ven grades all four hints; the Official MCP Registry checks mcpName and
// server.json) plus this repository's own conventions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { type AlterCaller, describeApproval, describePending } from "../src/alter.js";
import * as serverModule from "../src/server.js";

type Factory = (caller: AlterCaller, options: { log: () => void }) => McpServer;
type PackageJson = {
  name?: string;
  mcpName?: string;
  version?: string;
  description?: string;
  license?: string;
  publishConfig?: { access?: string };
  repository?: { url?: string };
  bin?: Record<string, string>;
};
type ServerManifest = {
  name?: string;
  title?: string;
  description?: string;
  version?: string;
  repository?: { url?: string; source?: string; subfolder?: string };
  packages?: {
    registryType?: string;
    identifier?: string;
    version?: string;
    transport?: { type?: string };
    environmentVariables?: { name?: string; isRequired?: boolean; isSecret?: boolean }[];
  }[];
};

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
// Claude and most MCP clients accept tool names of 1 to 64 characters; this repository uses snake_case.
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const REPOSITORY = "github.com/AlterAIDev/multi-user-mcp-servers";
const MCP_NAMESPACE = "io.github.AlterAIDev";

const packageDir = basename(fileURLToPath(new URL("../../", import.meta.url)));
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as PackageJson;
const manifest = JSON.parse(readFileSync(new URL("../../server.json", import.meta.url), "utf8")) as ServerManifest;
const packageReadme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("../../../../README.md", import.meta.url), "utf8");

async function inspectServer() {
  const factories = Object.entries(serverModule).filter(([name, value]) => /^create\w+Server$/.test(name) && typeof value === "function");
  assert.equal(factories.length, 1, "src/server.ts must export exactly one create<Name>Server function");
  const caller: AlterCaller = {
    proxy: async () => {
      throw new Error("listing tools must not call Alter");
    },
    approvalStatus: async () => {
      throw new Error("listing tools must not call Alter");
    },
  };
  const server = (factories[0]?.[1] as Factory)(caller, { log: () => {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "tool-rules", version: "0.0.0" });
  await client.connect(clientSide);
  try {
    return {
      tools: (await client.listTools()).tools,
      instructions: client.getInstructions(),
    };
  } finally {
    await client.close();
  }
}

async function listTools() {
  return (await inspectServer()).tools;
}

test("every tool has a snake_case name, a title, a description and an object input schema", async () => {
  const tools = await listTools();
  assert.ok(tools.length > 0, "the server registers no tools");
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, "tool names must be unique");
  for (const tool of tools) {
    assert.match(tool.name, TOOL_NAME, `${tool.name}: name`);
    assert.ok(tool.title?.trim(), `${tool.name}: title`);
    assert.ok(tool.description?.trim(), `${tool.name}: description`);
    assert.equal(tool.inputSchema.type, "object", `${tool.name}: input schema`);
  }
});

test("every tool sets all four hints to true or false, and a read-only tool is never destructive", async () => {
  for (const tool of await listTools()) {
    for (const hint of HINTS) assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name}: ${hint}`);
    if (tool.annotations?.readOnlyHint) {
      assert.equal(tool.annotations.destructiveHint, false, `${tool.name}: a read-only tool cannot be destructive`);
      assert.equal(tool.annotations.idempotentHint, true, `${tool.name}: a read-only tool is idempotent`);
    }
  }
});

test("a server whose tools change anything offers a read-only check_approval with anti-polling guidance", async () => {
  const { tools, instructions } = await inspectServer();
  if (tools.every((tool) => tool.annotations?.readOnlyHint)) return;
  const check = tools.find((tool) => tool.name === "check_approval");
  assert.ok(check, "add check_approval: a policy can hold any change for a person's approval");
  assert.equal(check.annotations?.readOnlyHint, true, "check_approval: readOnlyHint");
  assert.match(check.description ?? "", /do not poll/i, "check_approval description must warn clients not to poll in a loop");
  assert.match(check.description ?? "", /webhook/i, "check_approval description must mention Alter approval webhooks");
  assert.match(instructions ?? "", /do not poll/i, "server instructions must warn clients not to poll check_approval");
  assert.match(instructions ?? "", /webhook/i, "server instructions must mention Alter approval webhooks");

  const pendingText = describePending(
    {
      kind: "pending",
      approvalId: "ap_test_1",
      approvalUrls: ["https://wallet.example.com/approvals/ap_test_1"],
      expiresAt: "2026-12-15T00:00:00.000Z",
    },
    "send a test message",
  );
  assert.match(pendingText, /do not poll check_approval/i);
  assert.match(pendingText, /automatically server-side/i);
  assert.match(pendingText, /webhook/i);

  const waitingText = describeApproval({
    status: "pending",
    decidedAt: null,
    executedAt: null,
    decisionReason: null,
    executionError: null,
  });
  assert.match(waitingText, /Still waiting for a decision\./);
  assert.match(waitingText, /do not poll check_approval/i);

  const executingText = describeApproval({
    status: "executing",
    decidedAt: "2026-12-14T23:59:00.000Z",
    executedAt: null,
    decisionReason: null,
    executionError: null,
  });
  assert.match(executingText, /do not poll check_approval/i);
});

test("package.json names, describes, licenses and sets mcpName on the package", () => {
  assert.equal(pkg.name, `@alter-ai/${packageDir}`, "name");
  assert.equal(pkg.mcpName, `${MCP_NAMESPACE}/${packageDir}`, "mcpName");
  assert.equal(serverModule.SERVER_NAME, pkg.name, "SERVER_NAME in src/server.ts");
  assert.ok(pkg.description?.trim(), "description");
  assert.equal(pkg.license, "MIT", "license");
  assert.equal(pkg.publishConfig?.access, "public", "publishConfig.access");
  assert.ok(pkg.repository?.url?.includes(REPOSITORY), "repository.url");
  assert.ok(Object.keys(pkg.bin ?? {}).length > 0, "bin");
});

test("server.json matches package.json for the Official MCP Registry", () => {
  assert.equal(manifest.name, pkg.mcpName, "server.json name");
  assert.equal(manifest.version, pkg.version, "server.json version");
  assert.ok(manifest.title?.trim(), "server.json title");
  assert.ok(manifest.description?.trim(), "server.json description");
  assert.ok((manifest.description?.length ?? 0) <= 100, "server.json description must be <= 100 chars");
  assert.ok(manifest.repository?.url?.includes(REPOSITORY), "server.json repository.url");
  assert.equal(manifest.repository?.source, "github", "server.json repository.source");
  assert.equal(manifest.repository?.subfolder, `packages/${packageDir}`, "server.json repository.subfolder");
  const npmPkg = manifest.packages?.find((entry) => entry.registryType === "npm");
  assert.ok(npmPkg, "server.json must declare an npm package entry");
  assert.equal(npmPkg.identifier, pkg.name, "server.json npm identifier");
  assert.equal(npmPkg.version, pkg.version, "server.json npm version");
  assert.equal(npmPkg.transport?.type, "stdio", "server.json transport.type");
  const agentKey = npmPkg.environmentVariables?.find((env) => env.name === "ALTER_AGENT_API_KEY");
  assert.ok(agentKey, "server.json must declare ALTER_AGENT_API_KEY");
  assert.equal(agentKey.isRequired, true, "ALTER_AGENT_API_KEY isRequired");
  assert.equal(agentKey.isSecret, true, "ALTER_AGENT_API_KEY isSecret");
});

test("package README carries the Built with Alter badge and link", () => {
  assert.match(packageReadme, /Built with Alter/, "package README must include the Built with Alter badge");
  assert.match(packageReadme, /https:\/\/alterauth\.com/, "package README must link back to alterauth.com");
});

test("the root README lists this server with exactly its tools", async () => {
  const row = readme.split("\n").find((line) => line.startsWith("|") && line.includes(`](packages/${packageDir})`));
  assert.ok(row, `add packages/${packageDir} to the Servers table in README.md`);
  const cells = row.split("|").map((cell) => cell.trim());
  assert.equal(cells[2], `\`${pkg.name}\``, "package column");
  const listed = [...(cells[3] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort();
  assert.deepEqual(listed, (await listTools()).map((tool) => tool.name).sort(), "tools column");
});
