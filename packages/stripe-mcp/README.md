# Stripe MCP server with payment approvals (`@alter-ai/stripe-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user Stripe MCP server for AI agents that reads balances, customers, invoices, subscriptions and payment intents, and creates customers, drafts/sends invoices, and issues refunds — where **the server never holds a Stripe key** and every payment action (`create_refund`, `send_invoice`, `create_invoice`, `create_customer`) waits for a person's approval before money moves. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter holds the Stripe Connect OAuth credential, enforces payment policies and human approval gates, blocks deletes and voids, and records every call with the signed-in employee and the approver.

## What the server holds vs. never holds

- **Holds:** Only an Alter agent key (`ALTER_AGENT_API_KEY`) — plus `ALTER_SIGNIN_KEY` when hosted on Cloudflare.
- **Never holds:** Stripe secret keys (`sk_live_...`), Stripe Connect OAuth tokens, user passwords, or your IdP secret.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `get_balance` | Reads available and pending account balances | Allowed |
| `search_customers` | Searches customers by Stripe search query or exact email | Allowed |
| `get_customer` | Reads one Stripe customer by id (`cus_...`) | Allowed |
| `list_invoices` | Lists invoices filtered by customer or status | Allowed |
| `list_subscriptions` | Lists subscriptions filtered by customer or status | Allowed |
| `list_payment_intents` | Lists recent payment intents and how much of each was refunded | Allowed |
| `create_customer` | Creates a new Stripe customer | **Held until finance/owner approves** |
| `create_invoice` | Creates a draft invoice for a customer | **Held until finance/owner approves** |
| `send_invoice` | Finalizes and emails an invoice to a customer | **Held until finance/owner approves** |
| `create_refund` | Issues a full or partial refund on a payment intent or charge | **Held until finance/owner approves** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

Deleting customers, cancelling subscriptions, and voiding invoices are not tools, and the recommended policy denies all Stripe `delete` operations.

## Approval & audit walkthrough

Unlike personal inbox servers, Stripe accounts are typically shared across finance or support operators. Hosting one Cloudflare Worker (`https://alter-stripe-mcp.<your-subdomain>.workers.dev/mcp`) still removes every Stripe secret from the server and enforces per-person attribution:

1. **Alice** (Support) and **Bob** (Finance) sign in through your company OIDC IdP to the same Worker URL.
2. Alice looks up a customer's `payment_intent` and asks the agent to issue a $25 refund (`create_refund`).
3. Alter intercepts `POST /v1/refunds` before anything reaches Stripe and posts the exact refund details (`payment_intent`, `amount`, `reason`) to [`slack-approvals`](../slack-approvals) (or the Alter Wallet) where **Bob** clicks **Approve**.
4. Alter executes the exact held refund once and records both Alice (requester) and Bob (approver) in the audit log.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (0.10 or later). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider). See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. Stripe as a provider.** Enable **Onboard accounts with OAuth** in [Stripe Connect OAuth Settings](https://dashboard.stripe.com/settings/connect/onboarding-options/oauth), add Alter's redirect URI (`https://backend.alterauth.com/sdk/oauth/connect/callback`), and add Stripe (`stripe`) to your Alter app with scope `read_write`. See [Stripe provider setup](https://docs.alterauth.com/reference/oauth-providers/stripe).

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name stripe-agent \
  --scopes '{"stripe":["read_write"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect Stripe and delegate it to the agent:**

```bash
alter connect create --provider stripe --user-token "$USER_JWT" --agent stripe-agent --output json
```

**5. Recommended policy.** Allow balance/customer/invoice/subscription reads, require human approval on every operation that moves money (`payment`) and on each of this server's writes by name (`create_refund`, `send_invoice`, `create_invoice`, `create_customer`), and block every `delete` operation (voiding invoices, deleting customers, cancelling subscriptions):

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["payment"], "operations": ["PostCustomers", "PostInvoices", "PostInvoicesInvoiceSend", "PostRefunds"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve every Stripe payment action"

echo '{"when": {"family": ["delete"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "Block Stripe deletes and voids"
```

**6. Connect your MCP client.**

```bash
claude mcp add stripe --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/stripe-mcp
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/stripe-mcp/dist/index.js` as the command.

## Host on Cloudflare (remote, multi-user MCP)

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'

cd packages/stripe-mcp
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

Register the Worker's sign-in return URL on the Alter app: in the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (use your own domain instead if the Worker is served from one). Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

```
https://alter-stripe-mcp.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-stripe-mcp.<your-subdomain>.workers.dev/mcp`. A sign-in finishes only in the browser that started it, so a sign-in link sent to someone else gives the sender nothing ([how sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md)).

## Each person's own Stripe API key (instead of OAuth)

Hosted, the server can use a Stripe API key per person, with no Stripe Connect setup. At sign-in, each person enters their own key on Alter's page and approves the agent's use of it. The key goes to Alter, never to this server or the AI client.

**1. Add Stripe as a managed secret, with no key of its own, and an agent that may use it.** The slug is printed in the `slug` field (`stripe` below):

```bash
alter managed-secrets create --app <app-id> --name Stripe --template stripe --allowed-host api.stripe.com

alter agents create --app <app-id> --name finance-agent \
  --scopes '{"managed_secret_slugs":["stripe"]}' --output json | jq -r '.api_key'
```

**2. Deploy as above, and name the slug.** In this mode `ALTER_SIGNIN_KEY` needs only `idp_users:read,idp_users:write`:

```bash
npx wrangler secret put ALTER_KEY_PROVIDER   # stripe
```

**3. Give each person their own limits.** The agent may only read and refund; one person is read-only; another refunds up to $50.00 alone and needs approval above that (amounts are in cents):

```bash
echo '{"families": ["read"], "operations": ["PostRefunds"]}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type operation_allowlist --body - --name "Read and refund only"

echo '{"when": {"agent_id": "<agent-id>", "family": ["write", "payment", "send", "delete", "admin"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --user <read-only-user-id> --body - --name "Read-only"

echo '{"effect": "require_approval", "when": {"agent_id": "<agent-id>", "match": {"operations": ["PostRefunds"]}, "params": [{"name": "amount", "op": "gt", "value": 5000}]}, "approval": {"approvers": ["finance-lead@example.com"], "channels": ["email"], "expires_in_seconds": 3600}}' | \
  alter policy rules create --app <app-id> --user <refunds-user-id> --type require_approval --body - --name "Approve refunds over 50.00"
```

The approval names its approver because a stored API key, unlike an OAuth connection, has no default one: Alter refuses to save the rule without `approvers`.

`create_refund` always sends an amount: for a full refund it first reads what is left on the payment, so the rule can judge it and the approver sees the figure. The limit applies to each refund, not to their total.

To try it with two Stripe test accounts, fill each one with sample payments using [`scripts/seed-demo.mjs`](scripts/seed-demo.mjs).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which Stripe account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |
| `ALTER_KEY_PROVIDER` | no | Hosted only: the slug of the managed-secret provider each person stores their own Stripe key under |

## FAQ

**Can the agent issue a refund or send an invoice without human review?** No. Under the recommended policy, Alter holds refunds, invoices and customer creates server-side and executes the exact held request only after its approver signs off.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
