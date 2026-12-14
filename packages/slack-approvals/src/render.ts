// Turns Alter's approver summary into a Slack message. The content shown is
// what Alter will send: the summary's `body_as_sent` is read from the held
// request itself, not supplied by the agent.

import { decodeGmailRaw } from "./mime.js";

/**
 * The approver-summary version this renderer shows. An approve is sent at this
 * version, so Alter refuses it if the request needs a newer one (fields this
 * renderer has not been taught to show).
 */
export const SHOWN_SUMMARY_VERSION = 7;

/** Slack allows 3,000 characters in a section; leave room for the label. */
const MAX_SECTION_TEXT = 2800;

export interface ApprovalView {
  approvalId: string;
  status: string;
  summary: Readonly<Record<string, unknown>>;
  requiredSummaryVersion: number;
  requestDigest: string | null;
  approvers: readonly string[];
  context: Readonly<Record<string, string>> | null;
  expiresAt: Date;
}

/** What an Approve button carries back: the approval, the digest and version it was shown at. */
export interface ButtonValue {
  a: string;
  d: string;
  v: number;
}

export type Block = Record<string, unknown>;

const APPROVE_ELSEWHERE = "approve-elsewhere";

const TOOL_TITLES: Record<string, string> = {
  "gmail.send_email": "Send an email",
  "linkedin.create_post": "Publish a LinkedIn post",
  "linkedin.comment_on_post": "Comment on a LinkedIn post",
  "linkedin.react_to_post": "React to a LinkedIn post",
  "slack.post_message": "Post a Slack message",
  "slack.send_dm": "Send a Slack direct message",
  "slack.update_message": "Update a Slack message",
  "slack.add_reaction": "Add a Slack reaction",
  "google_calendar.create_event": "Create a calendar event",
  "google_calendar.update_event": "Update a calendar event",
  "google_calendar.respond_to_event": "Respond to a calendar invitation",
  "google_drive.share_file": "Share a Google Drive file",
  "google_drive.create_file": "Create a Google Drive file",
  "github.comment_on_issue": "Comment on a GitHub issue or PR",
  "github.create_pull_request": "Create a GitHub pull request",
  "github.merge_pull_request": "Merge a GitHub pull request",
  "github.create_issue": "Create a GitHub issue",
  "linear.create_issue": "Create a Linear issue",
  "linear.update_issue": "Update a Linear issue",
  "linear.add_comment": "Comment on a Linear issue",
  "jira.create_issue": "Create a Jira issue",
  "jira.update_issue": "Update a Jira issue",
  "jira.add_comment": "Comment on a Jira issue",
  "jira.transition_issue": "Transition a Jira issue",
  "hubspot.create_contact": "Create a HubSpot contact",
  "hubspot.update_contact": "Update a HubSpot contact",
  "hubspot.create_deal": "Create a HubSpot deal",
  "hubspot.update_deal": "Update a HubSpot deal",
  "hubspot.create_ticket": "Create a HubSpot ticket",
  "hubspot.update_ticket": "Update a HubSpot ticket",
  "stripe.create_refund": "Issue a Stripe refund",
  "stripe.send_invoice": "Send a Stripe invoice",
  "stripe.create_invoice": "Create a Stripe invoice",
  "stripe.create_customer": "Create a Stripe customer",
  "apollo.create_contact": "Create an Apollo contact",
  "apollo.update_contact": "Update an Apollo contact",
  "apollo.update_contact_stages": "Change Apollo contact stages",
  "apollo.add_to_list": "Add records to an Apollo list",
  "apollo.remove_from_list": "Remove records from an Apollo list",
  "apollo.create_account": "Create an Apollo account",
  "apollo.update_account": "Update an Apollo account",
  "apollo.create_task": "Create an Apollo task",
  "apollo.create_deal": "Create an Apollo deal",
  "apollo.update_deal": "Update an Apollo deal",
  "apollo.enrich_person": "Enrich a person in Apollo (spends credits)",
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/** Slack mrkdwn needs &, < and > escaped in anything it should not interpret. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function quote(text: string): string {
  const shown = text.length > MAX_SECTION_TEXT ? `${text.slice(0, MAX_SECTION_TEXT)}\n… (cut here; the Alter Wallet shows the rest)` : text;
  return escapeSlack(shown)
    .split("\n")
    .map((line) => `>${line}`)
    .join("\n");
}

/** LinkedIn "little text" escapes; shown as the reader will see them. */
export function unescapeLittleText(text: string): string {
  return text.replace(/\\([\\|{}@[\]()<>#*_~])/g, "$1");
}

export function titleOf(view: Pick<ApprovalView, "summary" | "context">): string {
  const tool = view.context?.tool;
  if (tool && TOOL_TITLES[tool]) return TOOL_TITLES[tool];
  const operation = str(record(view.summary.operation)?.summary);
  if (operation) return operation;
  return `${str(view.summary.method) ?? "Request"} ${str(view.summary.host) ?? ""}${str(view.summary.path_summary) ?? ""}`.trim();
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** The request's content as labelled sections, from what Alter will send. */
export function contentSections(summary: Readonly<Record<string, unknown>>): { label: string; text: string }[] {
  const body = record(summary.body_as_sent) ?? record(record(summary.request_as_sent)?.body);
  if (str(summary.provider_id) === "apollo") {
    // Apollo takes some writes (stage changes, people enrichment) entirely in the query string.
    const entries = body
      ? Object.entries(body)
          .filter(([, value]) => value !== null && value !== undefined && value !== "")
          .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
      : Object.entries(record(summary.request_as_sent) ?? {})
          .filter(([key]) => key.startsWith("query"))
          .map(([key, value]) => `${key.replace(/^query\./, "")}: ${String(value)}`);
    if (entries.length) return [{ label: `Apollo (${str(summary.path_summary) ?? "request"})`, text: entries.join("\n") }];
  }
  if (!body) {
    return [
      {
        label: "Content",
        text: "Alter's summary does not include this request's content. Review it in the Alter Wallet before approving.",
      },
    ];
  }
  const raw = str(body.raw);
  if (raw) {
    const email = decodeGmailRaw(raw);
    const headers = (["from", "to", "cc", "bcc", "subject"] as const)
      .filter((name) => email[name])
      .map((name) => `${name[0]?.toUpperCase()}${name.slice(1)}: ${email[name]}`)
      .join("\n");
    const sections = [
      { label: "Email", text: headers || "(no headers)" },
      { label: "Message", text: email.text || "(empty)" },
    ];
    if (email.attachments.length > 0) {
      sections.push({
        label: `Attachments (${email.attachments.length})`,
        text: email.attachments.map((file) => `${file.filename} (${file.contentType}, ${formatBytes(file.size)})`).join("\n"),
      });
    }
    return sections;
  }
  const commentary = str(body.commentary);
  if (commentary !== undefined) {
    const sections = [{ label: `Post (${str(body.visibility) ?? "PUBLIC"})`, text: unescapeLittleText(commentary) }];
    const content = record(body.content);
    const article = record(content?.article);
    if (article) {
      const card = [str(article.title), str(article.description), str(article.source)].filter(Boolean).join("\n");
      sections.push({ label: "Link card", text: card });
    }
    const media = record(content?.media);
    const images = Array.isArray(record(content?.multiImage)?.images) ? (record(content?.multiImage)?.images as unknown[]).map(record) : [];
    const attached = media ? [media] : images;
    if (attached.length > 0) {
      const lines = attached.map((item) => {
        const id = str(item?.id) ?? "unknown";
        const label = id.startsWith("urn:li:video:") ? "Video" : "Image";
        const detail = str(item?.altText) ?? str(item?.title);
        return `${label} ${id}${detail ? `: ${detail}` : ""}`;
      });
      sections.push({ label: `Media (${attached.length}): the agent's reason says where each file came from`, text: lines.join("\n") });
    }
    return sections;
  }
  const postText = str(body.text);
  if (postText !== undefined && str(summary.provider_id) === "twitter") {
    const sections = [{ label: "Post on X", text: postText }];
    const reply = str(record(body.reply)?.in_reply_to_tweet_id);
    if (reply) sections.push({ label: "In reply to", text: `https://x.com/i/status/${reply}` });
    const ids = Array.isArray(record(body.media)?.media_ids) ? (record(body.media)?.media_ids as unknown[]).map(String) : [];
    if (ids.length > 0) {
      sections.push({ label: `Media (${ids.length}): the agent's reason says where each file came from`, text: ids.map((id) => `media ${id}`).join("\n") });
    }
    return sections;
  }
  if (postText !== undefined && str(summary.provider_id) === "slack") {
    const channel = str(body.channel) ?? "unknown channel";
    const thread = str(body.thread_ts);
    const label = thread ? `Slack message to ${channel} (thread ${thread})` : `Slack message to ${channel}`;
    return [{ label, text: postText }];
  }
  if (str(summary.provider_id) === "google" && (str(body.summary) || record(body.start) || Array.isArray(body.attendees))) {
    const start = str(record(body.start)?.dateTime) ?? str(record(body.start)?.date);
    const end = str(record(body.end)?.dateTime) ?? str(record(body.end)?.date);
    const attendees = Array.isArray(body.attendees)
      ? body.attendees.map(record).map((a) => str(a?.email)).filter((e): e is string => Boolean(e))
      : [];
    const lines = [
      str(body.summary) ? `Title: ${str(body.summary)}` : undefined,
      start ? `When: ${start}${end ? ` → ${end}` : ""}` : undefined,
      str(body.location) ? `Location: ${str(body.location)}` : undefined,
      attendees.length ? `Attendees: ${attendees.join(", ")}` : undefined,
    ].filter(Boolean);
    const sections = [{ label: "Calendar event", text: lines.join("\n") || "(event update)" }];
    if (str(body.description)) sections.push({ label: "Description", text: str(body.description)! });
    return sections;
  }
  if (str(summary.provider_id) === "google" && str(body.role) && str(body.type)) {
    const target = str(body.emailAddress) ?? str(body.domain) ?? str(body.type);
    return [{ label: "Google Drive share", text: `Grant ${str(body.role)} to ${str(body.type)}: ${target}` }];
  }
  if (str(summary.provider_id) === "github") {
    const mergeMethod = str(body.merge_method);
    if (mergeMethod) {
      const lines = [`Method: ${mergeMethod}`, str(body.commit_title), str(body.commit_message)].filter(Boolean);
      return [{ label: `Merge PR (${str(summary.path_summary) ?? "GitHub"})`, text: lines.join("\n") }];
    }
    const title = str(body.title);
    const md = str(body.body);
    if (title) {
      const head = str(body.head);
      const base = str(body.base);
      const sections = [{ label: head && base ? `Pull request (${head} → ${base})` : "GitHub title", text: title }];
      if (md) sections.push({ label: "Body", text: md });
      return sections;
    }
    if (md) return [{ label: `GitHub comment (${str(summary.path_summary) ?? "issue"})`, text: md }];
  }
  if (str(summary.provider_id) === "linear" && record(body.variables)) {
    const vars = record(body.variables)!;
    const input = record(vars.input);
    const op = str(body.operationName) ?? "Linear mutation";
    if (input) {
      const lines = [
        str(vars.id) ? `Issue: ${str(vars.id)}` : undefined,
        str(input.issueId) ? `Issue: ${str(input.issueId)}` : undefined,
        str(input.teamId) ? `Team: ${str(input.teamId)}` : undefined,
        str(input.title) ? `Title: ${str(input.title)}` : undefined,
        str(input.description) ? `Description: ${str(input.description)}` : undefined,
        str(input.body) ? `Comment: ${str(input.body)}` : undefined,
      ].filter(Boolean);
      if (lines.length) return [{ label: op, text: lines.join("\n") }];
    }
  }
  if (str(summary.provider_id) === "atlassian") {
    const fields = record(body.fields);
    if (fields) {
      const lines = [
        str(record(fields.project)?.key) ? `Project: ${str(record(fields.project)?.key)}` : undefined,
        str(record(fields.issuetype)?.name) ? `Type: ${str(record(fields.issuetype)?.name)}` : undefined,
        str(fields.summary) ? `Summary: ${str(fields.summary)}` : undefined,
      ].filter(Boolean);
      if (lines.length) return [{ label: "Jira issue", text: lines.join("\n") }];
    }
    const transitionId = str(record(body.transition)?.id);
    if (transitionId) return [{ label: "Jira transition", text: `Transition id: ${transitionId}` }];
  }
  if (str(summary.provider_id) === "hubspot" && record(body.properties)) {
    const lines = Object.entries(record(body.properties)!)
      .filter(([, value]) => value !== null && value !== undefined && String(value).length > 0)
      .map(([key, value]) => `${key}: ${String(value)}`);
    if (lines.length) return [{ label: `HubSpot CRM (${str(summary.path_summary) ?? "record"})`, text: lines.join("\n") }];
  }
  if (str(summary.provider_id) === "stripe") {
    const entries = Object.entries(body)
      .filter(([, value]) => value !== null && value !== undefined && String(value).length > 0)
      .map(([key, value]) => `${key}: ${String(value)}`);
    if (entries.length) return [{ label: `Stripe (${str(summary.path_summary) ?? "payment"})`, text: entries.join("\n") }];
  }
  const comment = str(record(body.message)?.text);
  if (comment) return [{ label: `Comment on ${str(body.object) ?? "a post"}`, text: comment }];
  const reaction = str(body.reactionType);
  if (reaction) return [{ label: "Reaction", text: `${reaction} on ${str(body.root) ?? "a post"}` }];
  return [{ label: "Request body", text: JSON.stringify(body, null, 2) }];
}

function recipientWarnings(summary: Readonly<Record<string, unknown>>): string | undefined {
  const checks = Array.isArray(summary.recipient_checks) ? summary.recipient_checks : [];
  const outside = checks
    .map(record)
    .filter((check) => check?.in_list === false)
    .map((check) => str(check?.address))
    .filter((address): address is string => address !== undefined);
  return outside.length > 0 ? `Recipients outside the rule's list: ${outside.join(", ")}` : undefined;
}

export function approvalBlocks(view: ApprovalView, options: { approvable: boolean; note?: string }): Block[] {
  const blocks: Block[] = [
    { type: "header", text: { type: "plain_text", text: `Approval needed: ${titleOf(view)}`.slice(0, 150) } },
  ];
  const expires = Math.floor(view.expiresAt.getTime() / 1000);
  const facts = [
    `*Agent:* ${escapeSlack(view.context?.server ?? "unknown")}`,
    `*Provider:* ${escapeSlack(str(view.summary.provider_id) ?? "unknown")}`,
    `*Expires:* <!date^${expires}^{date_short_pretty} at {time}|${view.expiresAt.toISOString()}>`,
  ];
  blocks.push({ type: "section", text: { type: "mrkdwn", text: facts.join("\n") } });
  const reason = str(view.summary.reason);
  if (reason) blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Agent's reason*\n${quote(reason)}` } });
  for (const section of contentSections(view.summary)) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${escapeSlack(section.label)}*\n${quote(section.text)}` } });
  }
  const warning = recipientWarnings(view.summary);
  if (warning) blocks.push({ type: "section", text: { type: "mrkdwn", text: `:warning: ${escapeSlack(warning)}` } });
  if (options.note) blocks.push({ type: "section", text: { type: "mrkdwn", text: options.note } });
  blocks.push({
    type: "context",
    elements: [
      { type: "mrkdwn", text: `Approvers: ${escapeSlack(view.approvers.join(", ") || "the account owner")} · approval ${view.approvalId}` },
    ],
  });
  const deny = {
    type: "button",
    action_id: "deny",
    style: "danger",
    text: { type: "plain_text", text: "Deny" },
    value: JSON.stringify({ a: view.approvalId }),
  };
  if (options.approvable && view.requestDigest) {
    const value: ButtonValue = { a: view.approvalId, d: view.requestDigest, v: SHOWN_SUMMARY_VERSION };
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "approve",
          style: "primary",
          text: { type: "plain_text", text: "Approve" },
          value: JSON.stringify(value),
          confirm: {
            title: { type: "plain_text", text: "Approve this request?" },
            text: { type: "mrkdwn", text: `Alter will ${titleOf(view).toLowerCase()} exactly as shown above.` },
            confirm: { type: "plain_text", text: "Approve" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        deny,
      ],
    });
  } else {
    blocks.push({
      type: "section",
      block_id: APPROVE_ELSEWHERE,
      text: { type: "mrkdwn", text: "Slack can only deny this request. To approve it, open it in the Alter Wallet." },
    });
    blocks.push({ type: "actions", elements: [deny] });
  }
  return blocks;
}

/** The message after a decision: everything it showed, the buttons replaced by the outcome. */
export function settledBlocks(blocks: Block[], outcome: string): Block[] {
  return [
    ...blocks.filter((block) => block.type !== "actions" && block.block_id !== APPROVE_ELSEWHERE),
    { type: "context", elements: [{ type: "mrkdwn", text: outcome }] },
  ];
}
