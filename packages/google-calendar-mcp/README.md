# Google Calendar MCP server with approvals (`@alter-ai/google-calendar-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user Google Calendar MCP server for AI agents that lists calendars, searches events, checks availability (`freeBusy`), creates and updates meetings, and RSVPs — where **the server never holds a Google token** and every meeting invite or change waits for a person's approval. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter stores each user's Google credential, adds it per request, enforces policies (including allowed invitee domains), and records every call as that person.

## What the server holds vs. never holds

- **Holds:** Only an Alter agent key (`ALTER_AGENT_API_KEY`) — plus `ALTER_SIGNIN_KEY` when hosted on Cloudflare.
- **Never holds:** Google OAuth tokens, user passwords, or your IdP client secret.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `list_calendars` | Lists calendars on the connected Google account with ids and time zones | Allowed |
| `list_events` | Lists or searches events in a time window (expands recurring events) | Allowed |
| `get_event` | Reads one event's full description, location, Meet link and attendees | Allowed |
| `check_free_busy` | Checks busy intervals across calendars without exposing event details | Allowed |
| `create_event` | Creates an event and optionally invites attendees | **Held until you approve it** |
| `update_event` | Updates title, time, description, location or attendees on an event | **Held until you approve it** |
| `respond_to_event` | Sets your RSVP (`accepted`, `declined`, `tentative`) on an invite | **Held until you approve it** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

Deleting events is not a tool, and the recommended policy also blocks Google Calendar `delete` operations.

## Two-user isolation demo

Deploy one Cloudflare Worker URL (`https://alter-google-calendar-mcp.<your-subdomain>.workers.dev/mcp`) for your team:

1. **Alice** and **Bob** connect their MCP clients to the **same** hosted URL and sign in through your company OIDC IdP.
2. Both ask *"What is on my calendar this afternoon?"* Alice sees only Alice's 1:1s; Bob sees only Bob's schedule. Neither can touch the other's grant.
3. Alice asks her agent to invite an external customer to a review meeting. Alter holds `create_event` before any calendar invite goes out; Alice approves in the Alter Wallet (or [`slack-approvals`](../slack-approvals)), and Alter logs the call under `alice@yourcompany.com`.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (0.10 or later). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider). See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Google as a provider.** Enable **Google Calendar API** in Google Cloud Console and add Google (`google`) to your Alter app with these scopes:

- `https://www.googleapis.com/auth/calendar.readonly`
- `https://www.googleapis.com/auth/calendar.events`

For a Google Workspace domain, set the OAuth consent screen user type to **Internal** to skip Google app verification. See [Google provider setup](https://docs.alterauth.com/reference/oauth-providers/google).

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name calendar-agent \
  --scopes '{"google":["https://www.googleapis.com/auth/calendar.readonly","https://www.googleapis.com/auth/calendar.events"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect Google Calendar and delegate it to the agent:**

```bash
alter connect create --provider google --user-token "$USER_JWT" --agent calendar-agent --output json
```

**5. Recommended policy.** Allow reads and availability checks, hold every event create/update/RSVP (`send`) for approval, and block deletes:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["send"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve calendar invites and changes"

echo '{"when": {"family": ["delete"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "No deletes"
```

Optionally, restrict who the agent is allowed to invite at all (Alter reads attendees into the `recipients` parameter):

```bash
echo '{"match": {"families": ["send"]}, "params": [{"name": "recipients", "op": "not_subset_of", "value": ["*@example.com"]}], "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type content_match --body - --name "Only internal attendees"
```

**6. Connect your MCP client.**

```bash
claude mcp add google-calendar --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/google-calendar-mcp
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/google-calendar-mcp/dist/index.js` as the command.

## Host on Cloudflare (remote, multi-user MCP)

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'

cd packages/google-calendar-mcp
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

Each person connects their Google account once, in the same tab, the first time they sign in. The Worker uses only the Google account they signed in with, and narrows its access to this server's scopes (`calendar.readonly` and `calendar.events`), so the same Google account can serve the Gmail and Drive servers too, each limited to its own scopes. The Google provider on the Alter app must include these scopes: until it does, connecting stops with a message naming them.

Register the Worker's sign-in return URL on the Alter app: in the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (use your own domain instead if the Worker is served from one). Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

```
https://alter-google-calendar-mcp.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-google-calendar-mcp.<your-subdomain>.workers.dev/mcp`. A sign-in finishes only in the browser that started it, so a sign-in link sent to someone else gives the sender nothing ([how sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md)).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Google account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## FAQ

**Can it send calendar invites without me?** Not with the recommended policy: Alter classifies event inserts and patches as `send` and holds them until you approve.

**What about prompt injection inside meeting invites?** Every read tool labels calendar data as untrusted, event creates/updates wait for human approval, and deletes are blocked.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
