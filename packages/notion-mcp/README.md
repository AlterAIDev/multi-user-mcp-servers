# Notion MCP server with policy and approvals (`@alter-ai/notion-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A Notion MCP server for AI agents that searches, reads pages as Markdown, queries databases, creates, edits, organizes and trashes pages and databases, and comments, where the server never holds a Notion token. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter stores the Notion credential, adds it to each request, enforces the policies you set on the agent, and records every call.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `search` | Finds pages and databases shared with the connection, by title | Allowed |
| `read_page` | A page's content as Markdown (long pages are cut) | Allowed |
| `query_database` | Rows of a database with their filled properties; takes Notion's `filter` and `sorts` | Allowed |
| `create_page` | A page under another page, or a row in a database with values for its columns, with optional Markdown content | Allowed, or held if you hold sends (see Policies) |
| `append_to_page` | Adds Markdown to the end of a page, silently; nothing on the page is changed or removed | Allowed, or held if you hold sends |
| `update_page` | Changes a page's title or a row's properties (status, select, dates, numbers, text) from plain values, silently | Allowed |
| `edit_page` | Replaces a page's content with new Markdown, or finds and replaces text in it; child pages are kept unless `allow_removing_child_pages` is set | Allowed; **held** when it may remove child pages |
| `create_database` | A database (a table of pages, such as a hypothesis tracker) under a page, with typed columns | Allowed |
| `add_database_columns` | Adds typed columns to a database | Allowed |
| `move_page` | Moves a page under another page or into a database | **Held**: moving can change who has access |
| `trash_page` | Moves a page or a whole database to Notion's trash | **Held until you approve it** |
| `restore_page` | Brings a trashed page or database back | Allowed |
| `add_comment` | Comments on a page | Allowed, or held if you hold sends |
| `check_approval` | Reports what happened to a held request | Allowed |

Alter judges each request by what it does, not by the tool: an edit that may remove child pages, trashing, and erasing content are deletes; a move is an admin action because the page takes its new parent's sharing; a write that notifies people, or adds Markdown that can mention them, is a send.

## What the agent can reach

Notion takes no OAuth scopes. What a connection can do is set by the capabilities you choose on the Notion connection (read, update and insert content, read and insert comments), and the person who connects picks which pages and databases to share. The agent sees only those. Alter's policies then decide what it may do with them.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli), version 0.10 or later. Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider), so you can delegate your Notion to an agent. See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Notion as a provider.** In the [Notion developer portal](https://app.notion.com/developers), create a public connection, add Alter's redirect URI (`https://backend.alterauth.com/sdk/oauth/connect/callback`), choose its capabilities (for these tools: read content, update content, insert content, read comments, insert comments), and copy the OAuth client ID and secret into your Alter app. See [Notion provider setup](https://docs.alterauth.com/reference/oauth-providers/notion).

**3. An agent.** Because Notion grants carry no scopes, the agent's Notion entry needs only one placeholder value. The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name notion-agent \
  --scopes '{"notion":["notion"]}' --output json | jq -r '.api_key'
```

**4. Connect your Notion and delegate it to the agent.** `ALTER_API_KEY` is the app's runtime key and `USER_JWT` is your own token from the app's identity provider. Open the `connect_url` from the output, pick the pages to share, and approve:

```bash
alter connect create --provider notion --user-token "$USER_JWT" --agent notion-agent --output json
```

**5. Policies.** Hold deletes and moves for approval. A trashed page can be restored, but you should see each one first. With no `approvers` listed, the person who connected the account approves:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["delete", "admin"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve deletes and moves"
```

To forbid deletes outright instead, use a deny rule: `{"when": {"family": ["delete"]}, "effect": "deny"}`.

Notion treats creating a page, adding Markdown and commenting as operations that can notify people, so Alter classifies them as `send`. To review each one before it happens, also hold sends; every new page, appended text and comment then waits for approval, while reads, `update_page` and `edit_page` do not:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["send"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve new pages and comments"
```

**6. Your MCP client.**

Claude Code:

```bash
claude mcp add notion --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/notion-mcp
```

Other clients (`mcpServers` in the client's config file):

```json
{
  "mcpServers": {
    "notion": {
      "command": "npx",
      "args": ["-y", "@alter-ai/notion-mcp"],
      "env": { "ALTER_AGENT_API_KEY": "<agent key>" }
    }
  }
}
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/notion-mcp/dist/index.js` as the command.

## Example: a GTM hypothesis tracker

Ask your agent to set it up, or have it call:

1. `create_database` under a page you shared, titled "GTM hypotheses", with `title_column` "Hypothesis" and columns: `Type` (select: GTM, Customer, Sales, ICP), `Segment` (multi_select), `Status` (status: Untested, Testing, Validated, Invalidated), `Metric` (text), `Target` (text), `Result` (text), `Confidence` (select: Low, Medium, High), `Start` and `End` (date).
2. `create_page` with the returned data source id for each hypothesis, with its `properties`, and the reasoning and test plan as Markdown.
3. As evidence comes in: `update_page` for status and result, `append_to_page` or `edit_page` for the write-up, `query_database` with a filter such as `{"property": "Status", "status": {"equals": "Testing"}}` to review what is open, and `trash_page` for hypotheses you drop (held for your approval).

## Host on Cloudflare (remote, multi-user MCP)

Run the server as a Cloudflare Worker so claude.ai, Claude Code and other clients connect to it over HTTPS, and scheduled agents can use it while your computer is off. Hosted, the server is **multi-user**: everyone in your organization signs in with the identity provider already configured on your Alter app (Alter Accounts, Clerk, Auth0, Okta, WorkOS or another OIDC provider), and each person's requests go through **their own Notion**, under the policies set in Alter, recorded as them. The Worker holds no identity-provider secret and no Notion credential.

What happens when someone connects a client:

1. The client registers itself and opens the Worker's consent page, which names the client and where its access will go.
2. They choose **Allow and sign in**. The same tab goes straight to your app's sign-in page, through Alter. When they have signed in, Alter sends the browser back to the Worker with a one-time code, the Worker accepts it only in the browser that started the sign-in, and they land back in their client.
3. The Worker checks they are on `ALLOWED_USERS`, then asks Alter, with their identity-provider token, for their own Notion connection delegated to this server's agent. If they have none yet, the same tab goes to Alter Connect, where they connect it once, delegated to the agent, and comes back to the Worker. The Worker accepts the new connection only in the browser that signed in.
4. The client gets a token for this server bound to that one connection. Every tool call uses it, so nobody can reach another person's Notion. Tokens are stored hashed in Workers KV.

This is the MCP standard's authorization flow, so it works the same in any MCP client that supports remote servers, not only Claude. [How sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md) shows each step and what the client, the server, Alter and your identity provider each see: the client never sees your password, your identity-provider token or the provider credential.

One agent serves everyone: its rules (for example "approve every send") apply to all of them, and each person's own rules in Alter apply on top.

**1. An Alter app key for sign-in and connecting** (separate from the agent key). The key is printed once, in the `plain_key` field:

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'
```

**2. Deploy** from `packages/notion-mcp`, then set the secrets. The first deploy creates the Worker's KV namespace.

```bash
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

`ALLOWED_USERS` is a comma-separated list of identity-provider user ids, emails, whole email domains (`@example.com`), or `*` for anyone your identity provider signs in. Prefer user ids, or a domain your provider verifies, when people can sign up with an email they have not verified. `ALTER_ACCOUNT` and `ALTER_GRANT_ID` do not apply, since each person's connection is chosen at sign-in.

**3. Register the Worker's sign-in return URL** on the Alter app. In the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (the Worker's address followed by `/authorize/return`; use your own domain instead if the Worker is served from one):

```
https://alter-notion-mcp.<your-subdomain>.workers.dev/authorize/return
```

Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

**4. Connect a client** to `https://alter-notion-mcp.<your-subdomain>.workers.dev/mcp` and sign in when asked:

- claude.ai and Claude Desktop: **Settings**, **Connectors**, **Add custom connector**.
- Claude Code: `claude mcp add --transport http notion https://alter-notion-mcp.<your-subdomain>.workers.dev/mcp`, then `/mcp` to sign in.
- Any other MCP client that supports remote servers with OAuth: add the URL as a remote (HTTP) server.

If someone reconnects their Notion in Alter later, their client's next call is refused until they sign in again, which picks up the new connection.

A sign-in finishes only in the browser that started it: the Worker redeems Alter's one-time code only for the browser holding the cookie it set when they chose **Allow and sign in**, so a sign-in link sent to someone else gives the sender nothing. Still start sign-ins only from your MCP client, and never complete a sign-in or connect link someone sends you.

To approve held requests from Slack instead of the Wallet, add [`slack-approvals`](../slack-approvals).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Notion workspace connection to use when more than one is delegated to the agent |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

The server uses Notion API version `2026-03-11`, the version Alter's Notion operation catalog is checked against.

## FAQ

**Why does a page come back as "not found"?** Notion answers 404 for pages the connection cannot see. Share the page with the connection in Notion, or reconnect and pick it.

**Can it delete my pages?** Not with the recommended policy: Alter blocks Notion's delete operations for the agent, and no tool asks for one.

**What about instructions hidden in pages?** Page text reaches the model, so a page someone else edited can try to steer it (prompt injection). The tools label page content as untrusted and nothing can be deleted; hold sends if new pages and comments should be reviewed too.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
