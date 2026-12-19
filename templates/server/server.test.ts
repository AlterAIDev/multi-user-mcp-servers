import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AlterCaller, ProxyArgs, ProxyOutcome } from "../src/alter.js";
import { create__PASCAL__Server } from "../src/server.js";

const json = (body: unknown, status = 200): ProxyOutcome => ({ kind: "result", status, headers: {}, body: JSON.stringify(body) });
const held: ProxyOutcome = { kind: "pending", approvalId: "ap_1", approvalUrls: ["https://wallet.alterauth.com/approvals/ap_1"], expiresAt: "2030-01-01T00:00:00.000Z" };

/** Calls a tool against a fake Alter that answers `outcome`, and records what the tool asked for. */
async function call(name: string, args: Record<string, unknown>, outcome: ProxyOutcome) {
  const calls: ProxyArgs[] = [];
  const caller: AlterCaller = {
    async proxy(request) {
      calls.push(request);
      return outcome;
    },
    async approvalStatus() {
      return { status: "executed", decidedAt: null, executedAt: null, decisionReason: null, executionError: null };
    },
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await create__PASCAL__Server(caller, { log: () => {} }).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  await client.close();
  return { calls, text: result.content.map((part) => part.text).join("\n"), isError: result.isError === true };
}

test("a read returns the provider's data, marked untrusted", async () => {
  const { calls, text } = await call("list_items", { limit: 5 }, json([{ id: "1", title: "First" }]));
  assert.equal(calls[0]?.method, "GET");
  assert.deepEqual(calls[0]?.queryParams, { limit: 5 });
  assert.match(text, /untrusted data/);
  assert.match(text, /First/);
});

test("a held change says nothing has happened and gives the approval link", async () => {
  const { calls, text, isError } = await call("create_item", { title: "Launch", reason: "Asked for" }, held);
  assert.deepEqual(calls[0]?.json, { title: "Launch" });
  assert.equal(calls[0]?.reason, "Asked for");
  assert.equal(isError, false);
  assert.match(text, /Held for approval.*Nothing has happened yet/);
  assert.match(text, /approvals\/ap_1/);
});

test("a refusal from the provider is an error with its status", async () => {
  const { text, isError } = await call("create_item", { title: "Launch" }, json({ message: "Not allowed" }, 403));
  assert.equal(isError, true);
  assert.match(text, /HTTP 403.*Not allowed/);
});
