# Jira Cloud MCP server with approvals (`@alter-ai/jira-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user Jira Cloud MCP server for AI agents that lists accessible Atlassian sites and projects, searches issues with JQL, reads issues and workflow transitions, and creates, updates, comments on, and transitions issues — where **the server never holds an Atlassian token**, every call respects the signed-in employee's Jira project permissions, and issue writes wait for a person's approval. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) using the `atlassian` OAuth 2.0 (3LO) provider.

## What the server holds vs. never holds

- **Holds:** Only an Alter agent key (`ALTER_AGENT_API_KEY`) — plus `ALTER_SIGNIN_KEY` when hosted on Cloudflare.
- **Never holds:** Atlassian OAuth tokens, Jira API tokens, user passwords, or your IdP secret.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `list_sites` | Lists Atlassian Cloud sites (`cloud_id`) accessible to the signed-in user | Allowed |
| `list_projects` | Lists Jira projects visible to the signed-in user | Allowed |
| `search_issues` | Searches issues with JQL (`project = ENG AND status != Done`) | Allowed |
| `get_issue` | Reads one issue's summary, description (ADF decoded), status, assignee and comments | Allowed |
| `list_transitions` | Lists available workflow transitions for an issue | Allowed |
| `create_issue` | Creates a new Jira issue as the signed-in user | **Held until you approve it** |
| `update_issue` | Updates summary, description, labels or assignee on an issue | **Held until you approve it** |
| `add_comment` | Adds a comment to an issue as the signed-in user | **Held until you approve it** |
| `transition_issue` | Transitions an issue to a new workflow status | **Held until you approve it** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

Deleting issues or comments is not a tool, and the recommended policy denies all Jira `delete` operations.

## Two-user isolation demo

Deploy one Cloudflare Worker URL (`https://alter-jira-mcp.<your-subdomain>.workers.dev/mcp`) for your company:

1. **Alice** (Security project member) and **Bob** (Product team without access to `SEC`) sign in to the **same** Worker URL via your OIDC IdP.
2. Both run `search_issues` with `project = SEC`. Alice reads open security tickets; Bob gets zero results because every request runs through his own Atlassian OAuth grant.
3. Alice's agent calls `create_issue` or `transition_issue` → Alter holds the request until Alice approves it in the Alter Wallet (or [`slack-approvals`](../slack-approvals)), creates it under Alice's Atlassian account, and records `alice@yourcompany.com` in the audit log.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (0.10 or later). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider). See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Atlassian as a provider.** Create an OAuth 2.0 (3LO) integration in the [Atlassian Developer Console](https://developer.atlassian.com/console/myapps/), add Alter's redirect URI (`https://backend.alterauth.com/sdk/oauth/connect/callback`), enable Jira API permissions, and add Atlassian (provider **`atlassian`**) to your Alter app with scopes:

- `read:jira-work`
- `write:jira-work`
- `read:jira-user`
- `offline_access`

See [Atlassian provider setup](https://docs.alterauth.com/reference/oauth-providers/atlassian).

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name jira-agent \
  --scopes '{"atlassian":["read:jira-work","write:jira-work","read:jira-user","offline_access"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect Atlassian and delegate it to the agent:**

```bash
alter connect create --provider atlassian --user-token "$USER_JWT" --agent jira-agent --output json
```

**5. Recommended policy.** Allow site/project/issue reads, hold every issue create, update, comment, and transition for approval, and block deletes. Alter classifies updates and comments as `send`, but creates and transitions as `write`, so the rule names those two:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["send"], "operations": ["createissue", "dotransition"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve Jira writes and transitions"

echo '{"when": {"family": ["delete"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "No deletes"
```

**6. Connect your MCP client.**

```bash
claude mcp add jira --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/jira-mcp
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/jira-mcp/dist/index.js` as the command.

## Host on Cloudflare (remote, multi-user MCP)

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'

cd packages/jira-mcp
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

Register the Worker's sign-in return URL on the Alter app: in the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (use your own domain instead if the Worker is served from one). Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

```
https://alter-jira-mcp.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-jira-mcp.<your-subdomain>.workers.dev/mcp`. A sign-in finishes only in the browser that started it, so a sign-in link sent to someone else gives the sender nothing ([how sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md)).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Atlassian account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## FAQ

**Do I have to pass `cloud_id` on every call?** No. When the signed-in user has access to one Jira Cloud site, the server resolves it automatically via `/oauth/token/accessible-resources`. If they have multiple sites, pass `cloud_id` from `list_sites`.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
