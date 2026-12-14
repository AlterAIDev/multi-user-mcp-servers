import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeEncodedWords, decodeGmailRaw } from "../src/mime.js";
import { type ApprovalView, approvalBlocks, contentSections, escapeSlack, settledBlocks, titleOf, unescapeLittleText } from "../src/render.js";

// The same shape @alter-ai/gmail-mcp builds: base64 UTF-8 body, RFC 2047 subject.
function gmailRaw(subject: string, body: string): string {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
  const head = ["To: Ana <ana@example.com>", "Cc: ops@example.com", `Subject: ${encodedSubject}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64"];
  const encodedBody = Buffer.from(body.replace(/\n/g, "\r\n"), "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
  return Buffer.from(`${head.join("\r\n")}\r\n\r\n${encodedBody}`, "utf8").toString("base64url");
}

function view(summary: Record<string, unknown>, overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    approvalId: "ap_1",
    status: "pending",
    summary,
    requiredSummaryVersion: 4,
    requestDigest: "digest_1",
    approvers: ["approver@example.com"],
    context: { tool: "gmail.send_email", server: "@alter-ai/gmail-mcp" },
    expiresAt: new Date("2026-11-21T00:00:00Z"),
    ...overrides,
  };
}

test("decodes a Gmail raw message: headers, encoded subject and UTF-8 body", () => {
  const email = decodeGmailRaw(gmailRaw("Résumé ✓", "Hi Ana,\nThanks — talk soon."));
  assert.equal(email.to, "Ana <ana@example.com>");
  assert.equal(email.cc, "ops@example.com");
  assert.equal(email.subject, "Résumé ✓");
  assert.equal(email.text, "Hi Ana,\nThanks — talk soon.");
});

test("decodes quoted-printable and multipart bodies", () => {
  const qp = Buffer.from('Subject: =?UTF-8?Q?Caf=C3=A9_time?=\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 at 3=\r\npm', "utf8").toString("base64url");
  assert.deepEqual(decodeGmailRaw(qp), { subject: "Café time", text: "Café at 3pm", attachments: [] });
  const multipart = Buffer.from(
    'Content-Type: multipart/alternative; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/html\r\n\r\n<p>html</p>\r\n--b1\r\nContent-Type: text/plain\r\n\r\nplain text\r\n--b1--\r\n',
    "utf8",
  ).toString("base64url");
  assert.equal(decodeGmailRaw(multipart).text, "plain text");
  assert.equal(decodeEncodedWords("=?UTF-8?B?SGk=?= =?UTF-8?B?IHRoZXJl?="), "Hi there");
});

test("a held Gmail send shows recipients, subject and the message Alter will send", () => {
  const sections = contentSections({ body_as_sent: { raw: gmailRaw("Intro", "Hello <team> & co") } });
  assert.equal(sections[0]?.label, "Email");
  assert.match(sections[0]?.text ?? "", /To: Ana <ana@example.com>\nCc: ops@example.com\nSubject: Intro/);
  assert.equal(sections[1]?.text, "Hello <team> & co");
  const blocks = JSON.stringify(approvalBlocks(view({ body_as_sent: { raw: gmailRaw("Intro", "Hello <team> & co") } }), { approvable: true }));
  assert.match(blocks, /Hello &lt;team&gt; &amp; co/); // escaped for Slack
});

test("a held LinkedIn post shows the post as readers will see it, with its link card", () => {
  const sections = contentSections({
    body_as_sent: {
      commentary: "Ship it \\(v2\\) \\#launch",
      visibility: "PUBLIC",
      content: { article: { source: "https://example.com/a", title: "The article", description: "Why" } },
    },
  });
  assert.deepEqual(sections, [
    { label: "Post (PUBLIC)", text: "Ship it (v2) #launch" },
    { label: "Link card", text: "The article\nWhy\nhttps://example.com/a" },
  ]);
  assert.equal(unescapeLittleText("a\\_b \\@c"), "a_b @c");
});

test("a held Slack message shows the channel, thread and text", () => {
  const sections = contentSections({
    provider_id: "slack",
    body_as_sent: { channel: "C0123456789", thread_ts: "1732100000.000100", text: "Deploy ready" },
  });
  assert.deepEqual(sections, [{ label: "Slack message to C0123456789 (thread 1732100000.000100)", text: "Deploy ready" }]);
});

test("a held Google Calendar event shows title, time and attendees", () => {
  const sections = contentSections({
    provider_id: "google",
    body_as_sent: {
      summary: "Design Review",
      start: { dateTime: "2026-12-02T15:00:00Z" },
      end: { dateTime: "2026-12-02T15:30:00Z" },
      attendees: [{ email: "cto@customer.com" }],
    },
  });
  assert.equal(sections[0]?.label, "Calendar event");
  assert.match(sections[0]?.text ?? "", /Title: Design Review/);
  assert.match(sections[0]?.text ?? "", /Attendees: cto@customer\.com/);
});

test("a held Google Drive share shows role and grantee", () => {
  const sections = contentSections({
    provider_id: "google",
    body_as_sent: { type: "user", role: "reader", emailAddress: "partner@external.com" },
  });
  assert.deepEqual(sections, [{ label: "Google Drive share", text: "Grant reader to user: partner@external.com" }]);
});

test("a held GitHub merge or PR shows method, branches and body", () => {
  const merge = contentSections({
    provider_id: "github",
    path_summary: "/repos/acme/app/pulls/12/merge",
    body_as_sent: { merge_method: "squash", commit_title: "Ship fix (#12)" },
  });
  assert.deepEqual(merge, [{ label: "Merge PR (/repos/acme/app/pulls/12/merge)", text: "Method: squash\nShip fix (#12)" }]);
});

test("a held Linear mutation shows operation, target and content", () => {
  const sections = contentSections({
    provider_id: "linear",
    body_as_sent: {
      operationName: "CreateComment",
      variables: { input: { issueId: "ENG-42", body: "Approved for production" } },
    },
  });
  assert.deepEqual(sections, [{ label: "CreateComment", text: "Issue: ENG-42\nComment: Approved for production" }]);
});

test("a held Jira issue create shows project, type and summary", () => {
  const sections = contentSections({
    provider_id: "atlassian",
    body_as_sent: { fields: { project: { key: "SEC" }, issuetype: { name: "Bug" }, summary: "Tighten webhook timeout" } },
  });
  assert.deepEqual(sections, [{ label: "Jira issue", text: "Project: SEC\nType: Bug\nSummary: Tighten webhook timeout" }]);
});

test("a held HubSpot CRM write lists its properties", () => {
  const sections = contentSections({
    provider_id: "hubspot",
    path_summary: "/crm/v3/objects/deals/101",
    body_as_sent: { properties: { dealstage: "closedwon", amount: "75000" } },
  });
  assert.deepEqual(sections, [{ label: "HubSpot CRM (/crm/v3/objects/deals/101)", text: "dealstage: closedwon\namount: 75000" }]);
});

test("a held Stripe refund lists its payment intent, amount and reason", () => {
  const sections = contentSections({
    provider_id: "stripe",
    path_summary: "/v1/refunds",
    body_as_sent: { payment_intent: "pi_3ABC", amount: "2500", reason: "requested_by_customer" },
  });
  assert.deepEqual(sections, [{ label: "Stripe (/v1/refunds)", text: "payment_intent: pi_3ABC\namount: 2500\nreason: requested_by_customer" }]);
});

test("a held Apollo write lists its fields, and a query-only Apollo request lists its query", () => {
  const write = contentSections({
    provider_id: "apollo",
    path_summary: "/api/v1/accounts/63f53afe4ceeca00016bdd2f",
    body_as_sent: { typed_custom_fields: { "60c39ed82bd02f01154c470a": "insurer MDR" }, name: "Coalition" },
  });
  assert.deepEqual(write, [
    { label: "Apollo (/api/v1/accounts/63f53afe4ceeca00016bdd2f)", text: 'typed_custom_fields: {"60c39ed82bd02f01154c470a":"insurer MDR"}\nname: Coalition' },
  ]);
  const enrich = contentSections({
    provider_id: "apollo",
    path_summary: "/api/v1/people/match",
    request_as_sent: { "query.id": '"587cf802f65125cad923a266"', "query.reveal_personal_emails": '"true"' },
  });
  assert.deepEqual(enrich, [
    { label: "Apollo (/api/v1/people/match)", text: 'id: "587cf802f65125cad923a266"\nreveal_personal_emails: "true"' },
  ]);
  assert.equal(titleOf(view({}, { context: { tool: "apollo.enrich_person", server: "@alter-ai/apollo-mcp" } })), "Enrich a person in Apollo (spends credits)");
});

test("a request with no content in the summary says to review it in the Wallet", () => {
  assert.match(contentSections({ method: "POST" })[0]?.text ?? "", /Alter Wallet/);
  assert.equal(contentSections({ body_as_sent: { foo: 1 } })[0]?.label, "Request body");
});

test("titles come from the tool, then the operation, then the method and path", () => {
  assert.equal(titleOf(view({})), "Send an email");
  assert.equal(titleOf(view({ operation: { summary: "Create a post" } }, { context: null })), "Create a post");
  assert.equal(titleOf(view({ method: "POST", host: "api.example.com", path_summary: "/v1/x" }, { context: null })), "POST api.example.com/v1/x");
});

test("approve carries the digest and the shown summary version; not approvable offers only deny", () => {
  const approvable = approvalBlocks(view({}), { approvable: true });
  const actions = approvable.find((block) => block.type === "actions") as { elements: { action_id: string; value: string }[] };
  assert.deepEqual(actions.elements.map((element) => element.action_id), ["approve", "deny"]);
  assert.deepEqual(JSON.parse(actions.elements[0]?.value ?? ""), { a: "ap_1", d: "digest_1", v: 7 });

  const denyOnly = approvalBlocks(view({}), { approvable: false });
  const denyActions = denyOnly.find((block) => block.type === "actions") as { elements: { action_id: string }[] };
  assert.deepEqual(denyActions.elements.map((element) => element.action_id), ["deny"]);
  const noDigest = approvalBlocks(view({}, { requestDigest: null }), { approvable: true });
  assert.ok(!JSON.stringify(noDigest).includes('"approve"'));
});

test("recipients outside a rule's list are flagged", () => {
  const blocks = JSON.stringify(approvalBlocks(view({ recipient_checks: [{ address: "x@other.com", in_list: false }, { address: "ok@example.com", in_list: true }] }), { approvable: true }));
  assert.match(blocks, /outside the rule's list: x@other.com/);
  assert.ok(!blocks.includes("ok@example.com\""));
});

test("a settled message keeps the content and replaces the buttons with the outcome", () => {
  const settled = settledBlocks(approvalBlocks(view({}), { approvable: false }), "Denied");
  assert.ok(!settled.some((block) => block.type === "actions"));
  assert.ok(!JSON.stringify(settled).includes("Slack can only deny"));
  assert.match(JSON.stringify(settled.at(-1)), /Denied/);
  assert.equal(escapeSlack("<a&b>"), "&lt;a&amp;b&gt;");
});

test("a Gmail send with a signature and attachments lists each file the approver is sending", () => {
  const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const message = [
    "To: ana@example.com",
    "Subject: Deck",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="m1"',
    "",
    "--m1",
    'Content-Type: multipart/alternative; boundary="a1"',
    "",
    "--a1",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64("See attached\r\n\r\n-- \r\nSam"),
    "--a1",
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64("<div>See attached</div>"),
    "--a1--",
    "",
    "--m1",
    "Content-Type: application/pdf; name*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    b64("PDF"),
    "--m1",
    'Content-Type: image/png; name="chart.png"',
    'Content-Disposition: attachment; filename="chart.png"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.alloc(2048).toString("base64"),
    "--m1--",
    "",
  ].join("\r\n");
  const sections = contentSections({ body_as_sent: { raw: Buffer.from(message, "utf8").toString("base64url") } });
  assert.equal(sections[1]?.text, "See attached\n\n-- \nSam");
  assert.deepEqual(sections[2], { label: "Attachments (2)", text: "résumé.pdf (application/pdf, 3 B)\nchart.png (image/png, 2 KB)" });
});

test("a LinkedIn post with images or a video shows what is attached", () => {
  const post = (content: unknown) => contentSections({ body_as_sent: { commentary: "Look", visibility: "PUBLIC", content } });
  assert.deepEqual(post({ media: { id: "urn:li:image:I1", altText: "Bar chart" } })[1], {
    label: "Media (1): the agent's reason says where each file came from",
    text: "Image urn:li:image:I1: Bar chart",
  });
  assert.equal(post({ multiImage: { images: [{ id: "urn:li:image:I1" }, { id: "urn:li:image:I2" }] } })[1]?.text, "Image urn:li:image:I1\nImage urn:li:image:I2");
  assert.equal(post({ media: { id: "urn:li:video:V1", title: "Demo" } })[1]?.text, "Video urn:li:video:V1: Demo");
});

test("an X post shows its text, the post it replies to, and its media", () => {
  const sections = contentSections({
    provider_id: "twitter",
    body_as_sent: { text: "Launch day", reply: { in_reply_to_tweet_id: "190" }, media: { media_ids: ["111", "222"] } },
  });
  assert.deepEqual(sections, [
    { label: "Post on X", text: "Launch day" },
    { label: "In reply to", text: "https://x.com/i/status/190" },
    { label: "Media (2): the agent's reason says where each file came from", text: "media 111\nmedia 222" },
  ]);
  assert.equal(contentSections({ provider_id: "notion", body_as_sent: { text: "x" } })[0]?.label, "Request body");
});
