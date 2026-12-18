# Changelog

All notable changes to the Alter multi-user MCP servers are documented here.

## Unreleased

- `docs/deploy-hosted.md`: one checklist for running the servers on Cloudflare behind one Alter app, including the two app-wide steps that are easy to miss: registering every server's return URL (Identity Provider → Manage provider → Sign-in protection) and turning on sign-in protection.
- `pnpm check:hosted`: checks that each hosted server can start a sign-in, the step Alter refuses when the server's return URL is not registered.
- `docs/idp-quickstart.md` leads with Alter Accounts (Alter-hosted sign-in with Google), uses `alter identity-providers setup-guide` for Auth0 and Okta, and registers both of Alter's callback URLs. Every server's README names the exact place to register its return URL.
- Hosted servers keep each sign-in bound to its browser until the flow ends: every poll of `/authorize/wait` now requires the per-sign-in cookie, not only the return address. Before this, anyone who learned a sign-in's `state` (from a URL, browser history or a log) could read that person's Connect link, connect an account of their own into that person's identity, or cancel the sign-in. A sign-in in progress while a server is upgraded has to be started again.
- `check_approval` reports only approvals held through the caller's own connection. Every request is tagged with a hash of the connection it acts through (Alter's `thread_id`), and an approval whose tag differs, or an id that is not a UUID, answers "not found". Before this, one person could read another's approval status and decision note by its id, because one agent key serves everyone on a hosted server. Approvals held before the upgrade answer "not found"; they can still be checked in the Alter Wallet.
- Hosted servers refuse a token whose pinned connection id is blank instead of falling back to any connection of the provider, and never list connections without the person's identity-provider token.
- `@alter-ai/linear-mcp`: the README's "Block Linear issue deletes and archives" rule used `operations`, which Alter rejects; it is `operation`.
- Hosted servers can use each person's own API key instead of OAuth: set `ALTER_KEY_PROVIDER` to a managed-secret provider's slug, and sign-in asks each person for their key on Alter's page.
- `@alter-ai/stripe-mcp`: `create_refund` always sends an amount. A full refund first reads what is left on the payment, so amount-based policies can judge it and approvers see the figure.
- `@alter-ai/stripe-mcp`: `create_refund` runs as Alter's managed Stripe operation (`stripe.postrefunds`), so a refund a policy holds for approval shows the approver its payment and amount; a raw form body cannot be held. The shared Alter caller takes an optional managed `operation` for this.
- `@alter-ai/stripe-mcp`: `list_payment_intents` shows which payments were refunded, fully or in part (a refunded payment keeps the status `succeeded`).
- Hosted servers log why an Alter sign-in failed; the page still shows only a generic message.
- Hosted servers bind each sign-in to the browser that started it. The Worker starts Alter's sign-in in redirect mode, Alter returns the browser to `/authorize/return` with a one-time code, and the Worker redeems it only for the browser holding the per-sign-in cookie set with the sign-in page; the poll no longer asks Alter for the result. Before this, a person who completed a sign-in link someone sent them gave the sender access as them. Operators must register `https://<worker address>/authorize/return` as a sign-in return URL on the Alter app. Every server now requires `@alter-ai/alter-sdk` 0.35.2 or newer, the first release with redirect sign-in.
- `@alter-ai/apollo-mcp`: `search_people` (0 credits), `search_contacts`, `get_contact`, `search_accounts`, `get_account`, `list_lists`, `list_contact_stages`, `list_custom_fields`, `search_tasks`, `list_deals`, `create_contact`, `update_contact`, `update_contact_stages`, `add_to_list`, `remove_from_list`, `create_account`, `update_account`, `create_task`, `create_deal`, `update_deal`, `enrich_person` (spends Apollo credits; held for approval under the recommended policy), and `check_approval` on Apollo's REST API v1 through Alter's `apollo` OAuth provider, each call in the signed-in person's own Apollo account. `slack-approvals` renders held Apollo requests with the fields Alter will send.

## 0.1.0 (2026-12-01)

Initial public release — all 12 `@alter-ai/*-mcp@0.1.0` packages published to npm (with Sigstore provenance) and registered in the Official MCP Registry (`io.github.AlterAIDev/*-mcp`).

### Security
- Bumped transitive `cross-spawn` from `7.0.6` to `7.1.2` via `pnpm.overrides` (`^7.1.0`) to resolve `GHSA-ghv9-86vm-4v8m` / `CVE-2026-137199` while keeping Node 20 compatibility.

### Multi-User MCP Servers (12)
- `@alter-ai/gmail-mcp`: `search_emails`, `read_email`, `create_draft`, `send_email` (held for approval under the recommended policy), and `check_approval`. Supports verified `from` aliases, automatic Gmail signatures (plain text and Arial 14px HTML), and file attachments up to 5 MB total.
- `@alter-ai/linkedin-mcp`: `get_profile`, `create_post`, `comment_on_post`, `react_to_post` (posts, comments, and reactions held for approval under the recommended policy), and `check_approval` on LinkedIn's official API only. Supports article link cards, 1–20 images with alt text, and MP4 video.
- `@alter-ai/x-mcp`: `get_profile`, `search_posts`, `get_mentions`, `create_post` (with `reply_to` and up to 4 images, a GIF, or a video via chunked upload), `like_post`, `repost` (posts, likes, and reposts held for approval), and `check_approval` on X's official API only.
- `@alter-ai/notion-mcp`: `search`, `read_page` (Markdown), `query_database`, `create_page` (with typed database properties), `append_to_page`, `update_page`, `edit_page`, `create_database`, `add_database_columns`, `move_page`, `trash_page`, `restore_page`, `add_comment`, and `check_approval` on Notion API `2026-03-11`; deletes and moves held for approval under the recommended policy.
- `@alter-ai/slack-mcp`: `list_channels`, `read_channel`, `read_thread`, `list_users`, `get_user`, `post_message`, `send_dm`, `update_message`, `add_reaction`, and `check_approval` (posts, DMs, and edits held for approval under the recommended policy). `slack-approvals` renders held Slack messages with destination channel, thread, and message text.
- `@alter-ai/google-calendar-mcp`: `list_calendars`, `list_events`, `get_event`, `check_free_busy`, `create_event`, `update_event`, `respond_to_event`, and `check_approval` (event creates, updates, and RSVPs held for approval under the recommended policy). `slack-approvals` renders held calendar events with title, time window, and attendees.
- `@alter-ai/google-drive-mcp`: `search_files`, `get_file`, `read_file`, `list_permissions`, `create_file`, `share_file`, and `check_approval` (sharing/permission grants held for approval under the recommended policy). `slack-approvals` renders held Google Drive sharing requests with grantee, role, and target file.
- `@alter-ai/github-mcp`: `list_repos`, `search_issues`, `get_issue`, `list_pull_requests`, `get_pull_request`, `get_file_contents`, `create_issue`, `comment_on_issue`, `create_pull_request`, `merge_pull_request`, and `check_approval` (comments, PR opens, and merges held for approval under the recommended policy). `slack-approvals` renders held GitHub comments, PRs, and merges cleanly.
- `@alter-ai/linear-mcp`: `get_viewer`, `list_teams`, `search_issues`, `get_issue`, `create_issue`, `update_issue`, `add_comment`, and `check_approval` on Linear's GraphQL API (issue creates, updates, and comments held for approval under Alter's root-level GraphQL policy). `slack-approvals` renders held Linear mutations cleanly.
- `@alter-ai/jira-mcp`: `list_sites`, `list_projects`, `search_issues`, `get_issue`, `list_transitions`, `create_issue`, `update_issue`, `add_comment`, `transition_issue`, and `check_approval` on Jira Cloud REST API v3 via Alter's `atlassian` OAuth provider (issue creates, updates, comments, and transitions held for approval). `slack-approvals` renders held Jira writes cleanly.
- `@alter-ai/hubspot-mcp`: `search_records`, `list_records`, `get_record`, `create_contact`, `update_contact`, `create_deal`, `update_deal`, `create_ticket`, `update_ticket`, and `check_approval` (CRM writes held for approval under the recommended policy). `slack-approvals` renders held HubSpot CRM property changes cleanly.
- `@alter-ai/stripe-mcp`: `get_balance`, `search_customers`, `get_customer`, `list_invoices`, `list_subscriptions`, `list_payment_intents`, `create_customer`, `create_invoice`, `send_invoice`, `create_refund`, and `check_approval` (all payment actions held for human approval and deletes/voids blocked under the recommended policy). `slack-approvals` renders held Stripe payment requests cleanly.

### Distribution, Docs & Testing
- Rewrote root [README.md](README.md) around the zero-token multi-user isolation thesis, Mermaid flow diagram, security/policy/audit guarantees, build-your-own instructions for Alter's 130+ providers, and hosting/Enterprise IdP options.
- Added the **Built with Alter** badge and Enterprise / Company IdP pointer to all package READMEs.
- Added Official MCP Registry manifests (`server.json`), `"mcpName"` and public `publishConfig` fields, automated npm + Official MCP Registry release workflow (`.github/workflows/publish-registry.yml`), and root `glama.json`.
- Added [docs/hosted-sign-in.md](docs/hosted-sign-in.md), [docs/idp-quickstart.md](docs/idp-quickstart.md), and [docs/demo-script.md](docs/demo-script.md).
- Extended shared tests (`tests/tool-rules.test.ts` and `tests/hosted.test.ts`, enforced by `scripts/check-shared.mjs`) to verify registry metadata, public publish config, package README badges, and explicit two-user grant isolation on hosted Workers.

### Multi-User Hosting & Shared Architecture
- Cloudflare Worker remote hosting (`src/worker.ts`, `src/hosted.ts`, `wrangler.jsonc`) on every server: stateless Streamable HTTP behind OAuth 2.1 (`@cloudflare/workers-oauth-provider`). Each person signs in through the Alter app's OIDC identity provider, is checked against `ALLOWED_USERS`, and receives a token pinned strictly to their own delegated connection.
- Shared `src/alter.ts` supports `GET`, `POST`, `PATCH`, and `PUT` plus raw byte bodies; shared `src/media.ts` reads media from public `https` URLs (or local absolute paths when running locally) and surfaces sources to the approver.
- Shared `tests/tool-rules.test.ts` and `scripts/check-shared.mjs` enforce MCP directory rules (tool names, titles, descriptions, object input schemas, all four hints, `check_approval`, package metadata, and README server table sync) across every server.

### Companion Approvals
- `slack-approvals`: Cloudflare Worker that turns Alter's `approval.requested` webhooks into interactive Slack messages displaying exact held content (including email attachments, LinkedIn media, and X media) with **Approve** and **Deny** buttons decided as the clicking approver.
