# Apollo.io MCP server for sales teams (`@alter-ai/apollo-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user Apollo.io MCP server for AI agents that finds prospects, reads and updates contacts, accounts, lists, tasks and deals, and enriches people, where **the server never holds an Apollo key** and every call runs in the signed-in person's own Apollo account. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter holds each person's Apollo OAuth connection, holds credit-spending enrichment for that person's approval, and records every call with the person, the agent and the tool.

## What the server holds vs. never holds

- **Holds:** Only an Alter agent key (`ALTER_AGENT_API_KEY`), plus `ALTER_SIGNIN_KEY` when hosted on Cloudflare.
- **Never holds:** Apollo API keys, Apollo OAuth tokens, user passwords, or your IdP secret.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `search_people` | Finds net-new prospects by title, seniority, location, employer domain or keywords (0 credits; no emails or phones) | Allowed |
| `search_contacts` | Searches saved contacts by keywords, stage or list | Allowed |
| `get_contact` | Reads one contact with its account, stage, lists and custom fields | Allowed |
| `search_accounts` | Searches saved accounts by name, stage or list | Allowed |
| `get_account` | Reads one account with its stage, lists and custom fields | Allowed |
| `list_lists` | Lists contact and account lists with their ids | Allowed |
| `list_contact_stages` | Lists contact stages (Cold, Approaching, Replied, ...) with their ids | Allowed |
| `list_custom_fields` | Lists custom fields with their ids and picklist option ids | Allowed |
| `search_tasks` | Lists tasks by due date or priority | Allowed |
| `list_deals` | Lists deals by name, account or open/closed | Allowed |
| `create_contact` | Saves a person as a contact, on an account, at a stage, on lists | Allowed |
| `update_contact` | Changes a contact's fields, stage or custom fields | Allowed |
| `update_contact_stages` | Moves contacts to a stage | Allowed |
| `add_to_list` | Adds contacts or accounts to lists by name | Allowed |
| `remove_from_list` | Removes contacts or accounts from lists | Allowed |
| `create_account` | Saves a company as an account | Allowed |
| `update_account` | Changes an account's fields or custom fields (such as a "Signal summary") | Allowed |
| `create_task` | Creates a follow-up task on a contact, owned by the signed-in person by default | Allowed |
| `create_deal` | Creates a deal | Allowed |
| `update_deal` | Changes a deal's amount, close date, stage or owner | Allowed |
| `enrich_person` | Looks a person up and returns their work email (**spends Apollo credits**) | **Held until the person approves** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

No tool deletes anything, sends email, or adds anyone to a sequence. Phone numbers are not revealed.

## Approval & audit walkthrough

Each person connects their own Apollo login, so one hosted Worker (`https://alter-apollo-mcp.<your-subdomain>.workers.dev/mcp`) serves a whole sales team without sharing a key:

1. **Alice** and **Bob** sign in through your company OIDC IdP to the same Worker URL. Each connects their own Apollo account once.
2. Alice's agent finds a prospect with `search_people` (free), saves them with `create_contact`, and moves them to Approaching with `update_contact_stages`, all in Alice's Apollo account.
3. Alice's agent asks for the prospect's email with `enrich_person`. Alter holds `POST /people/match` (the `people-enrichment` operation); Alice approves in the Alter Wallet (or in Slack with [`slack-approvals`](../slack-approvals)) before any credit is spent.
4. Every call, approved or not, is in Alter's audit log with Alice, the agent and the tool.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (0.10 or later). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider). See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Apollo as a provider.** In Apollo, open **Settings → Integrations → API Keys → OAuth registration**, add Alter's redirect URI (`https://backend.alterauth.com/sdk/oauth/connect/callback`), and select the scopes the tools use:

| Scope | Used by |
|---|---|
| `read_user_profile` | Identifies who connected (Apollo adds it) and `create_task`'s default owner |
| `mixed_people_api_search` | `search_people` |
| `contacts_search`, `contact_read`, `contact_write`, `contact_update` | `search_contacts`, `get_contact`, `create_contact`, `update_contact` |
| `contact_stages_list`, `contact_stages_update` | `list_contact_stages`, `update_contact_stages` |
| `accounts_search`, `account_read`, `account_write`, `account_update` | `search_accounts`, `get_account`, `create_account`, `update_account` |
| `tags_list`, `lists_add_entities`, `lists_remove_entities` | `list_lists`, `add_to_list`, `remove_from_list` |
| `custom_fields_list` | `list_custom_fields` |
| `tasks_list`, `tasks_create` | `search_tasks`, `create_task` |
| `opportunities_list`, `opportunity_write`, `opportunity_update` | `list_deals`, `create_deal`, `update_deal` |
| `people_match` | `enrich_person` |

Then add Apollo (`apollo`) to your Alter app with the same scopes. See [Apollo provider setup](https://docs.alterauth.com/reference/oauth-providers/apollo). A tool whose scope is missing returns Apollo's refusal, not a crash.

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name apollo-agent \
  --scopes '{"apollo":["read_user_profile","mixed_people_api_search","contacts_search","contact_read","contact_write","contact_update","contact_stages_list","contact_stages_update","accounts_search","account_read","account_write","account_update","tags_list","lists_add_entities","lists_remove_entities","custom_fields_list","tasks_list","tasks_create","opportunities_list","opportunity_write","opportunity_update","people_match"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect Apollo and delegate it to the agent:**

```bash
alter connect create --provider apollo --user-token "$USER_JWT" --agent apollo-agent --output json
```

**5. Recommended policy.** Allow exactly the operations this server's tools use, and hold people enrichment, the one that spends credits, for approval. Everything else in Apollo's API, deletes and bulk enrichment included, is refused:

```bash
echo '{"operations": ["apollo:people-api-search", "search-for-contacts", "view-a-contact", "create-a-contact", "update-a-contact", "list-contact-stages", "update-contact-stage", "apollo:search-for-accounts", "apollo:get_accounts{id}", "create-an-account", "update-an-account", "apollo:get-a-list-of-all-lists", "apollo:add-records-to-a-list", "apollo:remove-records-from-a-list", "apollo:get-a-list-of-all-custom-fields", "search-tasks", "create-a-task", "get-current-user-profile", "list-all-deals", "create-deal", "update-deal", "people-enrichment"]}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type operation_allowlist --body - --name "Only what the Apollo server uses"

echo '{"mode": "allow", "provider": "apollo", "operations": ["apollo:people-api-search", "apollo:search-for-accounts", "apollo:get_accounts{id}", "apollo:get-a-list-of-all-lists", "apollo:get-a-list-of-all-custom-fields", "apollo:add-records-to-a-list", "apollo:remove-records-from-a-list"], "caller_type": "agent", "caller_id": "<agent-id>", "expires_at": "<a date within a year, e.g. 2027-12-01T00:00:00Z>", "reason": "People search, account reads and list changes by the Apollo MCP server"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type credential_minting --body - --yes --name "Apollo: operations Alter has not reviewed"

echo '{"effect": "require_approval", "when": {"match": {"operations": ["people-enrichment"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve every Apollo credit spend"
```

The second rule is there because seven of these operations (the names starting with `apollo:`) are ones Alter has [not reviewed](https://docs.alterauth.com/concepts/policies#unreviewed-operations), and Alter refuses those under any operation or family rule until you name them. The first two rules need an organization admin, and the second expires: renew it before its `expires_at`, or people search, account reads and list tools stop working.

**6. Connect your MCP client.**

This server is not on npm yet, so run it from source: `pnpm install && pnpm build` at the repository root, then

```bash
claude mcp add apollo --env ALTER_AGENT_API_KEY=<agent key> -- node <path to the repository>/packages/apollo-mcp/dist/index.js
```

## Host on Cloudflare (remote, multi-user MCP)

Hosted, each person signs in through your identity provider and connects their own Apollo account; the server then uses only that person's connection. One URL works from any MCP client or AI account.

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'

cd packages/apollo-mcp
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

Register the Worker's sign-in return URL on the Alter app: in the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (use your own domain instead if the Worker is served from one). Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

```
https://alter-apollo-mcp.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-apollo-mcp.<your-subdomain>.workers.dev/mcp`. A sign-in finishes only in the browser that started it, so a sign-in link sent to someone else gives the sender nothing ([how sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md)).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Apollo account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## FAQ

**Can the agent spend Apollo credits without asking?** Not under the recommended policy: Alter holds people enrichment until the person approves, and runs exactly the request they saw. Bulk enrichment is refused. `search_people` and every CRM read and write spend no credits.

**Whose Apollo account does a hosted call use?** The signed-in person's own connection, pinned to their token at sign-in. One person's agent cannot read or change another person's Apollo data through this server.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
