# __NAME__ MCP server with approvals (`@alter-ai/__FOLDER__`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A multi-user __NAME__ MCP server for AI agents. Each person acts as themselves in their own __NAME__ account, **the server never holds a __NAME__ credential**, and changes wait for a person's approval. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers), which stores each person's credential, enforces the policies, and records every call.

## Tools

| Tool | What it does | With the recommended policy |
|---|---|---|
| `list_items` | Lists items | Allowed |
| `create_item` | Creates an item | **Held until a person approves it** |
| `check_approval` | Reports what happened to a held request: waiting, done, denied, expired or failed | Allowed |

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli). Replace `<app-id>` and `<agent-id>` below. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider.** See the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

<!-- oauth -->
**2. __NAME__ as a provider.** This prints how to create the OAuth app at __NAME__, the redirect URL to register (`https://backend.alterauth.com/sdk/oauth/connect/callback`), and the command that adds it to your Alter app:

```bash
alter providers setup-guide --provider __ID__ --scopes __SCOPES__ --output table
```

**3. An agent**, allowed every scope configured on the provider. Alter refuses to connect an account the agent could not use. The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name __AGENT__ \
  --scopes '{"__ID__":[__SCOPES_JSON__]}' --output json | jq -r '.api_key'
```

**4. Connect __NAME__ and delegate it to the agent** (only to run the server locally; hosted, each person does this when they sign in):

```bash
alter connect create --provider __ID__ --user-token "$USER_JWT" --agent __AGENT__ --output json
```

**5. Policy.** Reads run. Every change waits for the person who connected the account, who decides in their Alter Wallet. Deletes are refused:

```bash
echo '{"effect": "require_approval", "when": {"method": ["POST", "PUT", "PATCH"]}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve every change"

echo '{"when": {"method": ["DELETE"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "No deletes"
```
<!-- /oauth -->
<!-- api-key -->
**2. __NAME__ as a managed secret**, with no key of its own: each person stores their own. `__ID__` must be the slug this prints, in the `slug` field:

```bash
alter managed-secrets create --app <app-id> --name __ID__ --template <template-id> --allowed-host __HOST__
```

`alter managed-secrets templates --app <app-id>` lists the template ids.

**3. An agent** that may use it. The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name __AGENT__ \
  --scopes '{"managed_secret_slugs":["__ID__"]}' --output json | jq -r '.api_key'
```

**4. Store your key and delegate it to the agent** (only to run the server locally; hosted, each person does this when they sign in):

```bash
alter connect create --secret __ID__ --user-token "$USER_JWT" --agent __AGENT__ --output json
```

**5. Policy.** Reads run, every change waits for approval, and deletes are refused. An API key has no default approver, so the rule must name one:

```bash
echo '{"effect": "require_approval", "when": {"method": ["POST", "PUT", "PATCH"]}, "approval": {"approvers": ["<approver email>"], "channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve every change"

echo '{"when": {"method": ["DELETE"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "No deletes"
```
<!-- /api-key -->

These rules go by HTTP method, so they work for every provider. If __NAME__ reads with `POST`, or you want to hold only some changes, see [choosing a policy](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/build-a-server.md#5-add-the-controls).

**6. Check the setup.** This compares the provider, agent and rules on your Alter app with the steps above, and prints the command that fixes each difference. It only reads. Keep this README's scopes and rules up to date as you change the tools, and run it again:

```bash
pnpm check:setup --app <app-id> __FOLDER__
```

**7. Connect your MCP client.** Run `pnpm install && pnpm build` at the repository root, then:

```bash
claude mcp add __AGENT__ --env ALTER_AGENT_API_KEY=<agent key> -- node <path to the repository>/packages/__FOLDER__/dist/index.js
```

## Host on Cloudflare (remote, multi-user MCP)

Follow the [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) from this directory. In short:

```bash
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
<!-- api-key -->
npx wrangler secret put ALTER_KEY_PROVIDER   # __ID__
<!-- /api-key -->
```

Register this return URL on the Alter app (**Identity Provider → Manage provider → Sign-in protection → Return URLs**):

```
https://alter-__FOLDER__.<your-subdomain>.workers.dev/authorize/return
```

Then connect clients to `https://alter-__FOLDER__.<your-subdomain>.workers.dev/mcp`. [How sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `ALTER_ACCOUNT` | no | Which __NAME__ account to use when more than one is delegated |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## License

MIT
