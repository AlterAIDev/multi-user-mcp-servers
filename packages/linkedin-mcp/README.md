# LinkedIn MCP server on the official API (`@alter-ai/linkedin-mcp`)

[![Built with Alter](https://img.shields.io/badge/Built_with-Alter-111111?style=flat)](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers)

A LinkedIn MCP server for AI agents that posts, comments and reacts through **LinkedIn's official API only**: no browser automation, no scraping, nothing that puts your account at risk. Posts and comments wait for a person's approval, and the server never holds a LinkedIn token. It is backed by [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers): Alter stores the LinkedIn credential, adds it to each request, enforces the policies you set on the agent, and records every call.

## What it can and cannot do

LinkedIn's official API lets a member app read the member's profile and publish posts, comments and reactions. It does not offer messaging or connection requests to apps, so this server does not either. Servers that claim to send LinkedIn messages or invitations do it by driving a logged-in browser or an unofficial API, which LinkedIn's terms prohibit.

| Tool | What it does | With the recommended policy |
|---|---|---|
| `get_profile` | The connected member's name, email and member URN | Allowed |
| `create_post` | Publishes a post (public or connections only), up to 3,000 characters, with one of: an article link card (`link`: URL, title, description), 1 to 20 images (`images`), or a video (`video`) | **Held until you approve it** |
| `comment_on_post` | Comments on a post as the member, up to 1,250 characters | **Held until you approve it** |
| `react_to_post` | Likes, celebrates, supports and so on | **Held until you approve it** |
| `check_approval` | Reports what happened to a held request | Allowed |

## Images and video

`create_post` takes `images` (1 to 20, JPEG, PNG or GIF, up to 8 MB each, each with optional `alt_text`; two or more make a multi-image post) or `video` (one MP4, 75 KB to 500 MB, 3 seconds to 30 minutes, with an optional `title`). Each file is an `https` URL anyone can open, or, when the server runs on your computer (`npx`), an absolute file path. A hosted server takes URLs only, and a local one refuses URLs that point at private network addresses. A file you drop into a chat cannot be passed to a remote MCP server, so put it at a URL first.

Images are uploaded through Alter, which adds the member's token LinkedIn requires for them. A video is started and finished through Alter, and its pieces go straight to LinkedIn's upload addresses, which LinkedIn requires to carry no token. The post is what waits for approval: the approver sees it and, in the agent's reason, each file's name, type, size and source.

## How a post works

1. The agent calls `create_post`. Alter matches your approval rule and holds the exact request, encrypted.
2. The tool returns an approval link and an approval id. Nothing has been posted.
3. You review it in the Alter Wallet (or in Slack, with [`slack-approvals`](../slack-approvals)), with the agent's `reason`, and approve or deny.
4. On approval Alter publishes exactly the held post, once. `check_approval` reports the outcome.

## Set up

You need an Alter account and the [`alter` CLI](https://docs.alterauth.com/reference/cli), version 0.10 or later (policy changes need it). Replace `<app-id>` and `<agent-id>` below with your app's and agent's ids. Every step can also be done in the [Alter portal](https://portal.alterauth.com).

**1. An Alter app with an identity provider** (Alter Accounts, Auth0, Clerk, Okta, WorkOS, Entra ID, or another OIDC provider), so you can delegate your LinkedIn account to an agent. See [identity providers](https://docs.alterauth.com/admin/identity-provider) or the [identity provider quickstart](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/idp-quickstart.md).

**2. LinkedIn as a provider.** Create an app in the [LinkedIn developer portal](https://www.linkedin.com/developers/apps), add the **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** products (both self-service), add Alter's redirect URL (`https://backend.alterauth.com/sdk/oauth/connect/callback`) under **Auth**, and add it to your Alter app with the scopes `openid`, `profile`, `email` and `w_member_social`. See [LinkedIn provider setup](https://docs.alterauth.com/reference/oauth-providers/linkedin).

**3. An agent.** The key is printed once, in the `api_key` field:

```bash
alter agents create --app <app-id> --name linkedin-agent \
  --scopes '{"linkedin":["openid","profile","email","w_member_social"]}' \
  --output json | jq -r '.api_key'
```

**4. Connect your LinkedIn and delegate it to the agent.** `ALTER_API_KEY` is the app's runtime key and `USER_JWT` is your own token from the app's identity provider. Open the `connect_url` from the output and approve:

```bash
alter connect create --provider linkedin --user-token "$USER_JWT" --agent linkedin-agent --output json
```

**5. Policies.** Hold posts, comments and reactions for approval for up to 24 hours, and block deletes. Alter classifies posts and comments as `send`, and reactions and media uploads as `write`; an upload is not visible until the post carrying it is published, so the rule holds posts and comments and names the reaction operation rather than holding every `write`. With no `approvers` listed, you (who connected the account) approve:

```bash
echo '{"effect": "require_approval", "when": {"match": {"families": ["send"], "operations": ["reactions/create"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve every post"

echo '{"when": {"family": ["delete"]}, "effect": "deny"}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --body - --name "No deletes"
```

**6. Your MCP client.**

Claude Code:

```bash
claude mcp add linkedin --env ALTER_AGENT_API_KEY=<agent key> -- npx -y @alter-ai/linkedin-mcp
```

Other clients (`mcpServers` in the client's config file):

```json
{
  "mcpServers": {
    "linkedin": {
      "command": "npx",
      "args": ["-y", "@alter-ai/linkedin-mcp"],
      "env": { "ALTER_AGENT_API_KEY": "<agent key>" }
    }
  }
}
```

To run it from source instead, run `pnpm install && pnpm build` at the repository root and use `node <path to the repository>/packages/linkedin-mcp/dist/index.js` as the command.

## Host on Cloudflare (remote, multi-user MCP)

Run the server as a Cloudflare Worker so claude.ai, Claude Code and other clients connect to it over HTTPS, and scheduled agents can use it while your computer is off. Hosted, the server is **multi-user**: everyone in your organization signs in with the identity provider already configured on your Alter app (Alter Accounts, Clerk, Auth0, Okta, WorkOS or another OIDC provider), and each person's requests go through **their own LinkedIn**, under the policies set in Alter, recorded as them. The Worker holds no identity-provider secret and no LinkedIn credential.

What happens when someone connects a client:

1. The client registers itself and opens the Worker's consent page, which names the client and where its access will go.
2. They choose **Allow and sign in**. The same tab goes straight to your app's sign-in page, through Alter. When they have signed in, Alter sends the browser back to the Worker with a one-time code, the Worker accepts it only in the browser that started the sign-in, and they land back in their client.
3. The Worker checks they are on `ALLOWED_USERS`, then asks Alter, with their identity-provider token, for their own LinkedIn connection delegated to this server's agent. If they have none yet, the same tab goes to Alter Connect, where they connect it once, delegated to the agent, and comes back to the Worker. The Worker accepts the new connection only in the browser that signed in.
4. The client gets a token for this server bound to that one connection. Every tool call uses it, so nobody can reach another person's LinkedIn. Tokens are stored hashed in Workers KV.

This is the MCP standard's authorization flow, so it works the same in any MCP client that supports remote servers, not only Claude. [How sign-in works](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/hosted-sign-in.md) shows each step and what the client, the server, Alter and your identity provider each see: the client never sees your password, your identity-provider token or the provider credential.

One agent serves everyone: its rules (for example "approve every send") apply to all of them, and each person's own rules in Alter apply on top.

**1. An Alter app key for sign-in and connecting** (separate from the agent key). The key is printed once, in the `plain_key` field:

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'
```

**2. Deploy** from `packages/linkedin-mcp`, then set the secrets. The first deploy creates the Worker's KV namespace.

```bash
npx wrangler deploy
npx wrangler secret put ALTER_AGENT_API_KEY
npx wrangler secret put ALTER_SIGNIN_KEY
npx wrangler secret put ALLOWED_USERS
```

`ALLOWED_USERS` is a comma-separated list of identity-provider user ids, emails, whole email domains (`@example.com`), or `*` for anyone your identity provider signs in. Prefer user ids, or a domain your provider verifies, when people can sign up with an email they have not verified. The optional `LINKEDIN_API_VERSION` under [Configuration](#configuration) is also a Worker secret; `ALTER_ACCOUNT` and `ALTER_GRANT_ID` do not apply, since each person's connection is chosen at sign-in.

**3. Register the Worker's sign-in return URL** on the Alter app. In the Alter dashboard, open the app's **Identity Provider** page, then **Manage provider**, and in the **Sign-in protection** card add this exact address under **Return URLs** and save (the Worker's address followed by `/authorize/return`; use your own domain instead if the Worker is served from one):

```
https://alter-linkedin-mcp.<your-subdomain>.workers.dev/authorize/return
```

Until it is registered, Alter refuses to start a sign-in and the page says so. In the same card, turn on **Require sign-in protection**. The [hosted deployment checklist](https://github.com/AlterAIDev/multi-user-mcp-servers/blob/main/docs/deploy-hosted.md) covers every step, and `pnpm check:hosted` confirms each server can start a sign-in.

**4. Connect a client** to `https://alter-linkedin-mcp.<your-subdomain>.workers.dev/mcp` and sign in when asked:

- claude.ai and Claude Desktop: **Settings**, **Connectors**, **Add custom connector**.
- Claude Code: `claude mcp add --transport http linkedin https://alter-linkedin-mcp.<your-subdomain>.workers.dev/mcp`, then `/mcp` to sign in.
- Any other MCP client that supports remote servers with OAuth: add the URL as a remote (HTTP) server.

If someone reconnects their LinkedIn in Alter later, their client's next call is refused until they sign in again, which picks up the new connection.

A sign-in finishes only in the browser that started it: the Worker redeems Alter's one-time code only for the browser holding the cookie it set when they chose **Allow and sign in**, so a sign-in link sent to someone else gives the sender nothing. Still start sign-ins only from your MCP client, and never complete a sign-in or connect link someone sends you.

To approve held requests from Slack instead of the Wallet, add [`slack-approvals`](../slack-approvals).

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `ALTER_AGENT_API_KEY` | yes | The agent's key from step 3 |
| `LINKEDIN_API_VERSION` | no | LinkedIn API version in `YYYYMM` form for the versioned endpoints (default `202609`) |
| `ALTER_ACCOUNT` | no | Which LinkedIn account to use when more than one is delegated to the agent |
| `ALTER_GRANT_ID` | no | Use this exact grant instead of resolving by provider (not with `ALTER_ACCOUNT`) |

## FAQ

**Will this get my LinkedIn account restricted?** It uses only LinkedIn's official API through your own LinkedIn app, the way any approved integration does. It does not drive a browser or call unofficial endpoints.

**Can it send messages or connection requests?** No. LinkedIn does not offer those to apps.

**Can it post without me?** Not with the recommended policy: Alter holds every post, comment and reaction until you approve it, and the AI client cannot skip that.

**Formatting.** Text is posted as written. LinkedIn's post format treats some characters specially, so the server escapes them; hashtags appear as plain text.

**Links.** LinkedIn does not turn a URL in the text of an API post into a preview card. Pass `link` to attach the article as a card with its title and description. The card has no image, because adding one needs an image upload.

## Enterprise / Company IdP

This server works with Alter Accounts or any OIDC IdP (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk). For company-wide policy, audit to SIEM, and on-prem vault → [Alter](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers). Want help connecting your company IdP? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=readme&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).

## License

MIT
