import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { AlterCaller, ProxyArgs, ProxyOutcome } from "../src/alter.js";
import { errorDetail, withArrayQuery } from "../src/apollo.js";
import { createApolloServer } from "../src/server.js";
import { VERSION } from "../src/version.js";

const API = "https://api.apollo.io/api/v1";
const CONTACT = "66302798d03b9601c7934ebf";
const ACCOUNT = "63f53afe4ceeca00016bdd2f";
const STAGE = "6095a710bd01d100a506d4af";
const FIELD = "60c39ed82bd02f01154c470a";
const USER = "5f0c2a4e7d1b2c0001a1b2c3";
const DEAL = "6713a1b2c3d4e5f600112233";

const json = (body: unknown, status = 200): ProxyOutcome => ({ kind: "result", status, headers: {}, body: JSON.stringify(body) });
const held: ProxyOutcome = {
  kind: "pending",
  approvalId: "ap_apollo_1",
  approvalUrls: ["https://wallet.alterauth.com/approvals/ap_apollo_1"],
  expiresAt: "2026-12-10T00:00:00.000Z",
};

function fakeCaller(respond: (args: ProxyArgs) => ProxyOutcome) {
  const calls: ProxyArgs[] = [];
  const caller: AlterCaller = {
    async proxy(args) {
      calls.push(args);
      return respond(args);
    },
    async approvalStatus() {
      return { status: "executed", decidedAt: "2026-12-02T00:00:00.000Z", executedAt: "2026-12-02T00:00:02.000Z", decisionReason: null, executionError: null };
    },
  };
  return { caller, calls };
}

async function connect(caller: AlterCaller) {
  const server = createApolloServer(caller, { log: () => {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

type CallResult = { isError?: boolean; content: { text: string }[] };
const textOf = (result: unknown) => (result as CallResult).content.map((p) => p.text).join("\n");
const isError = (result: unknown) => (result as CallResult).isError === true;

test("version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test("withArrayQuery spells array names exactly as Apollo declares them", () => {
  assert.equal(withArrayQuery(`${API}/x`, { "a[]": ["one two", "b&c"], "empty[]": [] }), `${API}/x?a%5B%5D=one%20two&a%5B%5D=b%26c`);
  assert.equal(withArrayQuery(`${API}/x`, { "a[]": undefined }), `${API}/x`);
  assert.equal(errorDetail('{"error":"Invalid access","error_code":"API_INACCESSIBLE"}'), "API_INACCESSIBLE: Invalid access");
  assert.equal(errorDetail("not json"), "");
});

test("search_people sends array filters in the query, spends no credits, and needs a filter", async () => {
  const { caller, calls } = fakeCaller(() =>
    json({ total_entries: 31, people: [{ id: "587cf802f65125cad923a266", first_name: "Ray", last_name_obfuscated: "Pu***h", title: "Senior Director, Security Operations", has_email: true, organization: { name: "Expel" } }] }),
  );
  const client = await connect(caller);

  assert.equal(isError(await client.callTool({ name: "search_people", arguments: {} })), true);
  assert.equal(calls.length, 0);

  const out = textOf(
    await client.callTool({
      name: "search_people",
      arguments: { person_titles: ["head of MDR", "SOC director"], q_organization_domains_list: ["expel.com"], include_similar_titles: false, per_page: 10 },
    }),
  );
  assert.match(out, /Found 31/);
  assert.match(out, /Ray Pu\*\*\*h \(person id: 587cf802f65125cad923a266\)/);
  assert.match(out, /at Expel · email on file in Apollo/);
  assert.equal(calls[0]?.method, "POST");
  assert.equal(
    calls[0]?.url,
    `${API}/mixed_people/api_search?person_titles%5B%5D=head%20of%20MDR&person_titles%5B%5D=SOC%20director&q_organization_domains_list%5B%5D=expel.com`,
  );
  assert.deepEqual(calls[0]?.queryParams, { page: 1, per_page: 10, include_similar_titles: "false" });
  assert.equal(calls[0]?.json, undefined);
  assert.equal(calls[0]?.tool, "apollo.search_people");
});

test("search_contacts, get_contact, search_accounts and get_account read the CRM", async () => {
  const contact = { id: CONTACT, name: "Tim Example", title: "GM", organization_name: "Coalition", contact_stage_id: STAGE, label_ids: ["l1"], typed_custom_fields: { [FIELD]: "Wrote the witness-tools post" } };
  const account = { id: ACCOUNT, name: "Coalition", domain: "coalitioninc.com", num_contacts: 3, typed_custom_fields: { [FIELD]: "insurer MDR" } };
  const { caller, calls } = fakeCaller((args) => {
    if (args.url.endsWith("/contacts/search")) return json({ contacts: [contact], pagination: { total_entries: 1 } });
    if (args.url.endsWith("/contacts/{contact_id}")) return json({ contact });
    if (args.url.endsWith("/accounts/search")) return json({ accounts: [account], pagination: { total_entries: 1 } });
    return json({ account });
  });
  const client = await connect(caller);

  const found = textOf(await client.callTool({ name: "search_contacts", arguments: { q_keywords: "Coalition", contact_stage_ids: [STAGE], sort_by_field: "contact_updated_at" } }));
  assert.match(found, /untrusted data/);
  assert.match(found, /Tim Example \(contact id: 66302798d03b9601c7934ebf\)/);
  assert.match(found, /custom 60c39ed82bd02f01154c470a: Wrote the witness-tools post/);
  assert.deepEqual(calls[0]?.json, { q_keywords: "Coalition", contact_stage_ids: [STAGE], sort_by_field: "contact_updated_at", per_page: 25, page: 1 });

  assert.match(textOf(await client.callTool({ name: "get_contact", arguments: { contact_id: CONTACT } })), /stage: 6095a710bd01d100a506d4af/);
  assert.deepEqual(calls[1]?.pathParams, { contact_id: CONTACT });
  assert.equal(calls[1]?.method, "GET");

  const accounts = textOf(await client.callTool({ name: "search_accounts", arguments: { q_organization_name: "Coalition" } }));
  assert.match(accounts, /Coalition \(account id: 63f53afe4ceeca00016bdd2f\)/);
  assert.match(accounts, /coalitioninc\.com · 3 contacts/);
  assert.deepEqual(calls[2]?.json, { q_organization_name: "Coalition", per_page: 25, page: 1 });

  assert.match(textOf(await client.callTool({ name: "get_account", arguments: { account_id: ACCOUNT } })), /custom 60c39ed82bd02f01154c470a: insurer MDR/);
  assert.deepEqual(calls[3]?.pathParams, { id: ACCOUNT });

  assert.equal(isError(await client.callTool({ name: "get_contact", arguments: { contact_id: "../labels" } })), true);
  assert.equal(calls.length, 4);
});

test("list_lists, list_contact_stages and list_custom_fields return the ids the writes take", async () => {
  const { caller } = fakeCaller((args) => {
    if (args.url.endsWith("/labels")) {
      return json([
        { id: "l1", name: "MDR: Start with", modality: "contacts", cached_count: 4 },
        { id: "l2", name: "MDR: Wave 1", modality: "accounts", cached_count: 10 },
      ]);
    }
    if (args.url.endsWith("/contact_stages")) return json({ contact_stages: [{ id: STAGE, display_name: "Approaching", category: "in_progress" }] });
    return json({ typed_custom_fields: [{ id: FIELD, name: "Signal summary", type: "textarea", modality: "account" }, { id: "f2", name: "Signal source", type: "picklist", picklist_options: [{ id: "o1", value: "LinkedIn" }] }] });
  });
  const client = await connect(caller);

  const contactLists = textOf(await client.callTool({ name: "list_lists", arguments: { modality: "contacts" } }));
  assert.match(contactLists, /MDR: Start with \(list id: l1\) · contacts · 4 records/);
  assert.doesNotMatch(contactLists, /Wave 1/);
  assert.match(textOf(await client.callTool({ name: "list_contact_stages", arguments: {} })), /Approaching \(stage id: 6095a710bd01d100a506d4af\) · in_progress/);
  const fields = textOf(await client.callTool({ name: "list_custom_fields", arguments: {} }));
  assert.match(fields, /Signal summary \(field id: 60c39ed82bd02f01154c470a\) · textarea · account/);
  assert.match(fields, /options: LinkedIn = o1/);
});

test("search_tasks and list_deals page through tasks and deals", async () => {
  const { caller, calls } = fakeCaller((args) => {
    if (args.url.endsWith("/tasks/search")) {
      return json({ tasks: [{ id: "t1", type: "linkedin_step_message", status: "scheduled", priority: "high", title: "Follow up with Ray", due_at: "2026-12-09T15:00:00Z", contact_id: CONTACT }], pagination: { total_entries: 1 } });
    }
    return json({ opportunities: [{ id: DEAL, name: "Expel pilot", amount: 25000, is_closed: false, account_id: ACCOUNT }], pagination: { total_entries: 1 } });
  });
  const client = await connect(caller);

  const tasks = textOf(await client.callTool({ name: "search_tasks", arguments: {} }));
  assert.match(tasks, /\[linkedin_step_message · scheduled · high\] Follow up with Ray \(task id: t1\)/);
  assert.match(tasks, /due 2026-12-09T15:00:00Z · contact: 66302798d03b9601c7934ebf/);
  assert.deepEqual(calls[0]?.queryParams, { sort_by_field: "task_due_at", page: 1, per_page: 25 });

  const deals = textOf(await client.callTool({ name: "list_deals", arguments: { account_ids: [ACCOUNT], opportunity_is_closed: false } }));
  assert.match(deals, /\[Deal · open\] Expel pilot \(deal id: 6713a1b2c3d4e5f600112233\)/);
  assert.equal(calls[1]?.method, "GET");
  assert.equal(calls[1]?.url, `${API}/opportunities/search?account_ids%5B%5D=${ACCOUNT}`);
  assert.deepEqual(calls[1]?.queryParams, { page: 1, per_page: 25, opportunity_is_closed: "false" });
});

test("create_contact and update_contact send only the fields given", async () => {
  const { caller, calls } = fakeCaller((args) => json({ contact: { id: CONTACT, name: "Ray Pugh", contact_stage_id: STAGE, ...(args.method === "PATCH" ? { title: "Director" } : {}) } }));
  const client = await connect(caller);

  assert.equal(isError(await client.callTool({ name: "create_contact", arguments: { title: "Director" } })), true);
  const created = textOf(
    await client.callTool({
      name: "create_contact",
      arguments: { first_name: "Ray", last_name: "Pugh", organization_name: "Expel", account_id: ACCOUNT, contact_stage_id: STAGE, label_names: ["MDR: Start with"], reason: "Picked from Sales Navigator" },
    }),
  );
  assert.match(created, /Saved contact:\nRay Pugh/);
  assert.deepEqual(calls[0]?.json, { first_name: "Ray", last_name: "Pugh", organization_name: "Expel", account_id: ACCOUNT, contact_stage_id: STAGE, label_names: ["MDR: Start with"], run_dedupe: false });
  assert.equal(calls[0]?.reason, "Picked from Sales Navigator");
  assert.equal(calls[0]?.tool, "apollo.create_contact");

  assert.equal(isError(await client.callTool({ name: "update_contact", arguments: { contact_id: CONTACT } })), true);
  await client.callTool({ name: "update_contact", arguments: { contact_id: CONTACT, title: "Director", typed_custom_fields: { [FIELD]: "Hook: AWS key auto-remediation" } } });
  assert.equal(calls[1]?.method, "PATCH");
  assert.equal(calls[1]?.url, `${API}/contacts/{contact_id}`);
  assert.deepEqual(calls[1]?.pathParams, { contact_id: CONTACT });
  assert.deepEqual(calls[1]?.json, { title: "Director", typed_custom_fields: { [FIELD]: "Hook: AWS key auto-remediation" } });
});

test("update_contact_stages moves several contacts with array query parameters", async () => {
  const other = "66302798d03b9601c7934ec0";
  const { caller, calls } = fakeCaller(() => json({ contacts: [{ id: CONTACT }, { id: other }] }));
  const client = await connect(caller);

  const out = textOf(await client.callTool({ name: "update_contact_stages", arguments: { contact_ids: [CONTACT, other], contact_stage_id: STAGE } }));
  assert.equal(out, `Moved 2 contacts to stage ${STAGE}.`);
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.url, `${API}/contacts/update_stages?contact_ids%5B%5D=${CONTACT}&contact_ids%5B%5D=${other}`);
  assert.deepEqual(calls[0]?.queryParams, { contact_stage_id: STAGE });
  assert.equal(calls[0]?.json, undefined);
});

test("add_to_list and remove_from_list change list membership by name", async () => {
  const { caller, calls } = fakeCaller(() => json({ message: "ok" }));
  const client = await connect(caller);

  const added = textOf(await client.callTool({ name: "add_to_list", arguments: { modality: "contacts", entity_ids: [CONTACT], label_names: ["MDR: Start with"] } }));
  assert.match(added, /Added 1 contacts to MDR: Start with/);
  assert.equal(calls[0]?.url, `${API}/labels/add_entity_ids_to_label_names`);
  assert.deepEqual(calls[0]?.json, { entity_ids: [CONTACT], label_names: ["MDR: Start with"], modality: "contacts", async: false });

  await client.callTool({ name: "remove_from_list", arguments: { modality: "accounts", entity_ids: [ACCOUNT], label_names: ["MDR: Wave 2"] } });
  assert.equal(calls[1]?.url, `${API}/labels/remove_entity_ids_from_label_names`);
  assert.deepEqual(calls[1]?.json, { entity_ids: [ACCOUNT], label_names: ["MDR: Wave 2"], modality: "accounts", async: false });

  assert.equal(isError(await client.callTool({ name: "add_to_list", arguments: { modality: "people", entity_ids: [CONTACT], label_names: ["x"] } })), true);
});

test("create_account and update_account write accounts and their custom fields", async () => {
  const { caller, calls } = fakeCaller(() => json({ account: { id: ACCOUNT, name: "Expel", domain: "expel.com", typed_custom_fields: { [FIELD]: "auto-disables AWS keys" } } }));
  const client = await connect(caller);

  assert.match(textOf(await client.callTool({ name: "create_account", arguments: { name: "Expel", domain: "expel.com" } })), /Saved account:\nExpel/);
  assert.deepEqual(calls[0]?.json, { name: "Expel", domain: "expel.com" });

  assert.equal(isError(await client.callTool({ name: "update_account", arguments: { account_id: ACCOUNT } })), true);
  const updated = textOf(await client.callTool({ name: "update_account", arguments: { account_id: ACCOUNT, typed_custom_fields: { [FIELD]: "auto-disables AWS keys" } } }));
  assert.match(updated, /custom 60c39ed82bd02f01154c470a: auto-disables AWS keys/);
  assert.equal(calls[1]?.method, "PATCH");
  assert.deepEqual(calls[1]?.pathParams, { account_id: ACCOUNT });
  assert.deepEqual(calls[1]?.json, { typed_custom_fields: { [FIELD]: "auto-disables AWS keys" } });
});

test("create_task defaults the owner to the signed-in person", async () => {
  const { caller, calls } = fakeCaller((args) => {
    if (args.url.endsWith("/users/api_profile")) return json({ id: USER, email: "founder@example.com" });
    return json({ task: { id: "t9", type: "linkedin_step_message", status: "scheduled", title: "5-day follow-up", due_at: "2026-12-09T15:00:00Z", contact_id: CONTACT, user_id: USER } });
  });
  const client = await connect(caller);

  assert.equal(isError(await client.callTool({ name: "create_task", arguments: { contact_id: CONTACT, type: "linkedin_step_message", due_at: "next week" } })), true);
  const out = textOf(
    await client.callTool({ name: "create_task", arguments: { contact_id: CONTACT, type: "linkedin_step_message", due_at: "2026-12-09T15:00:00Z", title: "5-day follow-up" } }),
  );
  assert.match(out, /Created task:\n\[linkedin_step_message · scheduled\] 5-day follow-up/);
  assert.equal(calls[0]?.url, `${API}/users/api_profile`);
  assert.deepEqual(calls[1]?.json, { contact_id: CONTACT, type: "linkedin_step_message", due_at: "2026-12-09T15:00:00Z", title: "5-day follow-up", status: "scheduled", user_id: USER });

  await client.callTool({ name: "create_task", arguments: { contact_id: CONTACT, type: "call", due_at: "2026-12-09T09:00:00-06:00", user_id: USER } });
  assert.equal(calls.length, 3, "no profile read when user_id is given");
  assert.equal((calls[2]?.json as { user_id?: string }).user_id, USER);
});

test("create_deal and update_deal take digit-only amounts and YYYY-MM-DD dates", async () => {
  const { caller, calls } = fakeCaller(() => json({ opportunity: { id: DEAL, name: "Coalition pilot", amount: 0, is_closed: false } }));
  const client = await connect(caller);

  assert.equal(isError(await client.callTool({ name: "create_deal", arguments: { name: "Coalition pilot", amount: "$25,000" } })), true);
  assert.match(textOf(await client.callTool({ name: "create_deal", arguments: { name: "Coalition pilot", account_id: ACCOUNT, closed_date: "2027-03-31" } })), /Created deal:\n\[Deal · open\] Coalition pilot/);
  assert.deepEqual(calls[0]?.json, { name: "Coalition pilot", account_id: ACCOUNT, closed_date: "2027-03-31" });

  await client.callTool({ name: "update_deal", arguments: { opportunity_id: DEAL, amount: "25000" } });
  assert.equal(calls[1]?.method, "PATCH");
  assert.deepEqual(calls[1]?.pathParams, { opportunity_id: DEAL });
  assert.deepEqual(calls[1]?.json, { amount: "25000" });
});

test("enrich_person is held for approval and reveals nothing extra by default", async () => {
  const { caller, calls } = fakeCaller(() => held);
  const client = await connect(caller);

  assert.equal(isError(await client.callTool({ name: "enrich_person", arguments: { first_name: "Ray" } })), true);
  assert.equal(calls.length, 0);

  const out = textOf(await client.callTool({ name: "enrich_person", arguments: { id: "587cf802f65125cad923a266", reason: "Brandt's email for the switch to email" } }));
  assert.match(out, /Held for approval/);
  assert.match(out, /ap_apollo_1/);
  assert.equal(calls[0]?.url, `${API}/people/match`);
  assert.deepEqual(calls[0]?.queryParams, { id: "587cf802f65125cad923a266" });
  assert.equal(calls[0]?.tool, "apollo.enrich_person");

  await client.callTool({ name: "enrich_person", arguments: { first_name: "Ray", last_name: "Pugh", domain: "expel.com", reveal_personal_emails: true } });
  assert.deepEqual(calls[1]?.queryParams, { first_name: "Ray", last_name: "Pugh", domain: "expel.com", reveal_personal_emails: "true" });
});

test("enrich_person shows the matched email once approved", async () => {
  const { caller } = fakeCaller(() =>
    json({ person: { id: "587cf802f65125cad923a266", name: "Ray Pugh", title: "Senior Director", email: "ray@example.com", email_status: "verified", match_confidence: "high", organization: { name: "Expel" } } }),
  );
  const client = await connect(caller);
  const out = textOf(await client.callTool({ name: "enrich_person", arguments: { linkedin_url: "https://www.linkedin.com/in/example" } }));
  assert.match(out, /email: ray@example\.com \(verified\) · match confidence: high/);
});

test("Apollo errors come back as readable failures", async () => {
  const { caller } = fakeCaller(() => json({ error: "The access token does not have the required scope", error_code: "insufficient_scope" }, 403));
  const client = await connect(caller);
  const res = await client.callTool({ name: "list_contact_stages", arguments: {} });
  assert.equal(isError(res), true);
  assert.match(textOf(res), /Apollo refused to list contact stages \(HTTP 403\): insufficient_scope: The access token does not have the required scope/);
});

test("check_approval reports a held request's outcome", async () => {
  const { caller } = fakeCaller(() => held);
  const client = await connect(caller);
  const out = textOf(await client.callTool({ name: "check_approval", arguments: { approval_id: "ap_apollo_1" } }));
  assert.equal(out, "Approved and done at 2026-12-02T00:00:02.000Z.");
});
