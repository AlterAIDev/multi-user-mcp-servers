import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AlterCaller, ProxyArgs, ProxyOutcome } from "../src/alter.js";
import { createStripeServer } from "../src/server.js";
import { VERSION } from "../src/version.js";

const json = (body: unknown, status = 200): ProxyOutcome => ({ kind: "result", status, headers: {}, body: JSON.stringify(body) });

function fakeCaller(respond: (args: ProxyArgs) => ProxyOutcome) {
  const calls: ProxyArgs[] = [];
  const caller: AlterCaller = {
    async proxy(args) {
      calls.push(args);
      return respond(args);
    },
    async approvalStatus() {
      return { status: "executed", decidedAt: "2026-11-30T00:00:00.000Z", executedAt: "2026-11-30T00:00:02.000Z", decisionReason: null, executionError: null };
    },
  };
  return { caller, calls };
}

async function connect(caller: AlterCaller) {
  const server = createStripeServer(caller, { log: () => {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

const textOf = (result: unknown) => (result as { content: { text: string }[] }).content.map((p) => p.text).join("\n");

test("version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test("get_balance, search_customers and list_invoices format amounts cleanly", async () => {
  const { caller, calls } = fakeCaller((args) => {
    if (args.url.endsWith("/balance")) return json({ available: [{ amount: 125000, currency: "usd" }], pending: [{ amount: 5000, currency: "usd" }] });
    if (args.url.endsWith("/customers/search")) return json({ data: [{ id: "cus_12345", name: "Acme Corp", email: "billing@acme.com" }] });
    return json({ data: [{ id: "in_12345", number: "INV-001", status: "open", amount_due: 49900, amount_paid: 0, currency: "usd", customer: "cus_12345" }] });
  });
  const client = await connect(caller);

  const bal = textOf(await client.callTool({ name: "get_balance", arguments: {} }));
  assert.match(bal, /Available: 1250\.00 USD/);
  assert.match(bal, /Pending: 50\.00 USD/);

  const cust = textOf(await client.callTool({ name: "search_customers", arguments: { query: "email:'billing@acme.com'" } }));
  assert.match(cust, /untrusted data/);
  assert.match(cust, /Acme Corp \(id: cus_12345\)/);

  const inv = textOf(await client.callTool({ name: "list_invoices", arguments: { customer_id: "cus_12345" } }));
  assert.match(inv, /INV-001 · open.*due 499\.00 USD/);
  assert.equal(calls[2]?.queryParams?.customer, "cus_12345");
});

test("list_payment_intents shows which payments were refunded", async () => {
  const { caller, calls } = fakeCaller(() =>
    json({
      data: [
        { id: "pi_full1", amount: 48000, currency: "usd", status: "succeeded", latest_charge: { id: "ch_1", amount_refunded: 48000 } },
        { id: "pi_part1", amount: 4500, currency: "usd", status: "succeeded", latest_charge: { id: "ch_2", amount_refunded: 2000 } },
        { id: "pi_none1", amount: 2000, currency: "usd", status: "succeeded", latest_charge: { id: "ch_3", amount_refunded: 0 } },
        { id: "pi_unexp1", amount: 3000, currency: "usd", status: "succeeded", latest_charge: "ch_4" },
      ],
    }),
  );
  const out = textOf(await (await connect(caller)).callTool({ name: "list_payment_intents", arguments: {} }));
  assert.match(out, /pi_full1 · succeeded · fully refunded\] 480\.00 USD/);
  assert.match(out, /pi_part1 · succeeded · 20\.00 USD refunded\] 45\.00 USD/);
  assert.match(out, /pi_none1 · succeeded\] 20\.00 USD/);
  assert.match(out, /pi_unexp1 · succeeded\] 30\.00 USD/);
  assert.equal(calls[0]?.queryParams?.["expand[]"], "data.latest_charge");
});

test("create_refund runs as Alter's managed refund operation and returns approval holds", async () => {
  const { caller, calls } = fakeCaller(() => ({
    kind: "pending",
    approvalId: "ap_stripe_1",
    approvalUrls: ["https://wallet.alterauth.com/approvals/ap_stripe_1"],
    expiresAt: "2026-12-01T00:00:00.000Z",
  }));
  const client = await connect(caller);

  const missing = (await client.callTool({ name: "create_refund", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Provide either payment_intent/);

  const held = textOf(
    await client.callTool({
      name: "create_refund",
      arguments: { payment_intent: "pi_3ABC123", amount: 2500, refund_reason: "requested_by_customer", reason: "Customer cancelled within 7 days" },
    }),
  );
  assert.match(held, /Held for approval/);
  assert.match(held, /ap_stripe_1/);
  assert.equal(calls[0]?.body, undefined, "no raw body: an approval cannot hold one");
  assert.deepEqual(calls[0]?.operation, {
    integration: "stripe",
    version: "2026-10-28",
    id: "stripe.postrefunds",
    arguments: { body: { payment_intent: "pi_3ABC123", amount: 2500, reason: "requested_by_customer" } },
  });
  assert.equal(calls[0]?.tool, "stripe.create_refund");
});

test("a full refund sends the amount left, so an amount policy can judge it", async () => {
  const charges = [
    { id: "ch_failed1", paid: false, amount_captured: 0, amount_refunded: 0 },
    { id: "ch_paid1", paid: true, amount_captured: 48000, amount_refunded: 3000 },
  ];
  const { caller, calls } = fakeCaller((args) => {
    if (args.method === "POST") return json({ id: "re_12345", status: "succeeded", amount: 45000, currency: "usd" });
    return json(args.pathParams?.charge ? charges[1] : { data: charges });
  });
  const client = await connect(caller);

  const byIntent = textOf(await client.callTool({ name: "create_refund", arguments: { payment_intent: "pi_3ABC123" } }));
  assert.match(byIntent, /Refund re_12345 \(succeeded\): 450\.00 USD/);
  assert.equal(calls[0]?.queryParams?.payment_intent, "pi_3ABC123");
  assert.deepEqual(calls[1]?.operation?.arguments, { body: { payment_intent: "pi_3ABC123", amount: 45000 } });

  await client.callTool({ name: "create_refund", arguments: { charge: "ch_paid1" } });
  assert.deepEqual(calls[3]?.operation?.arguments, { body: { charge: "ch_paid1", amount: 45000 } });
});

test("a full refund stops when nothing is left or the amount cannot be read", async () => {
  const spent = fakeCaller(() => json({ data: [{ id: "ch_paid1", paid: true, amount_captured: 2000, amount_refunded: 2000 }] }));
  assert.match(textOf(await (await connect(spent.caller)).callTool({ name: "create_refund", arguments: { payment_intent: "pi_3ABC123" } })), /Nothing is left to refund/);
  const held = fakeCaller(() => ({ kind: "pending", approvalId: "ap_1", approvalUrls: ["https://w"], expiresAt: "2026-12-09T00:00:00.000Z" }));
  assert.match(textOf(await (await connect(held.caller)).callTool({ name: "create_refund", arguments: { payment_intent: "pi_3ABC123" } })), /Pass amount/);
  assert.ok([...spent.calls, ...held.calls].every((call) => call.method === "GET"), "no refund was attempted");
});
