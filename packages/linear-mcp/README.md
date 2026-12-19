# Linear MCP server with approvals (`@alter-ai/linear-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user Linear MCP server for AI agents that lists teams and workflow states, searches and reads issues, creates and updates issues, and adds comments — where **the server never holds a Linear token**, every call runs as the signed-in engineer, and issue mutations wait for a person's approval. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter inspects every Linear GraphQL root operation, enforces per-operation policies, holds risky mutations for approval, and records every call as that person.

## What the server holds vs. never holds

- **Holds:** Only an Alter agent key (`ALTER_AGENT_API_KEY`) — plus `ALTER_SIGNIN_KEY` when hosted on Cloudflare.
- **Never holds:** Linear OAuth tokens, personal API keys, user passwords, or your IdP secret.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `get_viewer` | Returns the signed-in Linear user's id, name and email | Allowed |
| `list_teams` | Lists Linear teams and their workflow states | Allowed |
| `search_issues` | Searches issues by text or lists recent issues by team key | Allowed |
| `get_issue` | Reads one issue (by UUID or identifier like `ENG-123`) and its comments | Allowed |
| `create_issue` | Creates a new issue in a team as the signed-in user | **Held until you approve it** |
| `update_issue` | Updates title, description, priority, state or assignee on an issue | **Held until you approve it** |
| `add_comment` | Posts a Markdown comment on an issue as the signed-in user | **Held until you approve it** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

Deleting or archiving issues is not a tool, and the recommended policy explicitly denies `mutation.issueDelete` and `mutation.issueArchive`.

## Two-user isolation demo

Deploy one Cloudflare Worker URL (`https://alter-linear-mcp.<your-subdomain>.workers.dev/mcp`) for your product and engineering org:

1. **Alice** (Security team) and **Bob** (Growth team) both sign in to the **same** Worker URL via your OIDC IdP.
2. Both call `list_teams` and `search_issues`: Alice sees private Security team issues; Bob sees only teams Bob belongs to.
3. Alice's agent calls `create_issue` or `add_comment` → Alter holds the GraphQL mutation until Alice approves it in the Alter Wallet (or [`slack-approvals`](../slack-approvals)), creates it **as Alice**, and writes an audit row naming `alice@yourcompany.com`.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (0.10 or later). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider). See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Linear as a provider.** Create a Linear OAuth app under [Linear API Settings](https://linear.app/settings/api/applications/new), add Alter's redirect URI (`https://backend.alterauth.com/sdk/oauth/connect/callback`), and add Linear (`linear`) to your Alter app with scopes `read`, `write`, `issues:create`, and `comments:create`. See [Linear provider setup](https://docs.alterauth.com/reference/oauth-providers/linear).

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name linear-agent \
  --scopes '{"linear":["read","write","issues:create","comments:create"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect Linear and delegate it to the agent:**

```bash
alter connect create --provider linear --user-token "$USER_JWT" --agent linear-agent --output json
```

**5. Recommended policy.** Alter inspects each Linear GraphQL root field (`query.*` = `read`, `mutation.issueCreate` = `write`, `mutation.commentCreate` includes `send`, and `mutation.issueUpdate` includes `delete, send, write` because Linear allows trashing via update). Hold `send` and `mutation.issueCreate` for human approval and explicitly deny hard deletes/archives so `update_issue` stays approvable rather than blocked:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["send"], "operations": ["mutation.issueCreate"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve Linear issue writes and comments"

echo '{"when": {"operation": ["mutation.issueDelete", "mutation.issueArchive"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "Block Linear issue deletes and archives"
```

**6. Connect your MCP client.**

```bash
claude mcp add linear --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/linear-mcp
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/linear-mcp/dist/index.js` as the command.

## Host on Cloudflare (remote, multi-user MCP)

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'

cd packages/linear-mcp
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

Register the Worker's sign-in return URL on the Alter app: in the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (use your own domain instead if the Worker is served from one). Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

```
https://alter-linear-mcp.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-linear-mcp.<your-subdomain>.workers.dev/mcp`. A sign-in finishes only in the browser that started it, so a sign-in link sent to someone else gives the sender nothing ([how sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md)).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Linear account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## FAQ

**How does Alter distinguish Linear reads from writes on a single `/graphql` endpoint?** Alter parses the GraphQL query body and classifies each root field individually (`query.issues` → `read`; `mutation.issueCreate` and `mutation.commentCreate` → `send, write`), so reads pass while writes wait for approval.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
