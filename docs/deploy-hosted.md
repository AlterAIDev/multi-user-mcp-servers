# Hosted deployment checklist

Every step to run the servers in this repository as hosted, multi-user Cloudflare Workers behind one Alter app, in order. Each server's README has the server-specific parts (its agent's scopes, the provider to configure); this page ties them together and covers the app-wide settings that are easy to miss.

The steps that are easy to skip are 4 and 5. A server whose return URL is not registered deploys, answers every health check, and still turns away every sign-in with "This server is not set up for sign-in yet". Step 7 catches it.

## Before you start

You need Node 22.12 or later, an [Alter](https://portal.alterauth.com) account, and a [Cloudflare](https://dash.cloudflare.com/sign-up) account (the free plan is enough to try it).

```bash
git clone https://github.com/AlterAIDev/multi-user-mcp-servers.git
cd multi-user-mcp-servers
npm install -g pnpm && pnpm install

npm install -g @alter-ai/cli && alter auth login       # approve it in the browser
(cd packages/gmail-mcp && npx wrangler login)          # any package: wrangler is installed in each
```

Each Worker is served at `https://alter-<server>-mcp.<your-subdomain>.workers.dev`. The subdomain belongs to your Cloudflare account: wrangler offers to register one on your first deploy, and the Cloudflare dashboard shows it under **Workers & Pages**. The steps below call it `<your-subdomain>`, and your Alter app's id (`alter apps list`) `<app-id>`.

## 1. An identity provider on the Alter app

People sign in to every hosted server through the app's identity provider.

- **No provider yet, or a public server:** use **Alter Accounts** with **Google**: a few clicks in the portal, and anyone (or only invited people, or listed domains) signs in with Google. See [Option A of the quickstart](idp-quickstart.md#option-a-alter-accounts-about-2-minutes).
- **Your company already has one** (Okta, Entra ID, Auth0, WorkOS, Clerk): connect it. See [the quickstart](idp-quickstart.md) and Alter's [identity provider docs](https://docs.alterauth.com/admin/identity-provider).

## 2. Each server's provider and agent

Follow **Set up** in each server's README: configure the server's provider on the app (an OAuth provider, or a managed secret for API-key services such as Stripe), and create the server's agent with the scopes listed there. Keep each agent's key for step 3. One agent per server.

Every provider's OAuth app takes the same redirect (callback) URL:

```
https://backend.alterauth.com/sdk/oauth/connect/callback
```

**Give each agent every scope its server asks for.** Alter refuses to connect an account to an agent whose capability allowlist could not use it, and the person sees "This server is not set up to connect accounts yet: its operator must allow this server's agent …". What a server asks for depends on the server:

- **Every server except the Google ones** asks for every scope configured on its provider in Alter. Its agent's allowlist needs all of them, including any you add beyond the README's list: GitHub configured with `user:email` as well as `repo` and `read:user` needs `user:email` on the agent too. When you add a scope to a provider, add it to the agent in the same sitting.
- **The Google servers** share one provider, `google`: give it every scope the Google servers you run list (Gmail's, Calendar's and Drive's), and each agent only its own. Each Google server narrows its access to its own scopes, so its agent's allowlist needs nothing more. The portal may still note that an agent's allowlist does not cover all of the provider's scopes: that is expected here.

To check every server's provider, agent and rules against its README:

```bash
pnpm check:setup --app <app-id>
```

It only reads, and prints the command that fixes each difference:

```
ok     gmail-mcp  google, agent gmail-agent
FAIL   jira-mcp: atlassian does not have write:jira-work, so the tools that need it fail. ...
warn   x-mcp: the README's rule "Approve every post, like and repost" is not on x-agent as written. ...
```

Run it before every deploy. A server can gain a tool that needs another scope or rule, and nothing on your app changes with it. When you replace a server's rules, delete the old ones: a rule left behind can still refuse what the new ones allow, and the check warns about it. Add `--agent <server>=<agent>` if an agent's name doesn't say which server it is for.

**Let other people connect.** A provider's OAuth app often starts out usable only by the people who made it. For a server other people use:

| Provider | What to change |
|---|---|
| Google | Publish the OAuth consent screen (**In production**). Restricted scopes, such as Gmail's, also need Google's verification before people outside your organization stop seeing the unverified-app warning. |
| GitHub | Use an **OAuth App**, not a GitHub App: any GitHub user can authorize an OAuth App. |
| Slack | **Manage Distribution** → turn on public distribution, so people in other workspaces can install the app. |
| Atlassian (Jira) | **Distribution** → set the status to **Sharing** (it needs a vendor name and a privacy policy URL). Until then only the app's owner can connect. |
| Notion | Make it a **public** connection, not an internal one. |

For other providers, check the provider's documentation for how its apps are distributed.

For servers that act through each person's OAuth connection, a rule that requires approval and names no approvers goes to the account's owner, who decides in their Alter Wallet. Leave approvers off agent and provider rules so each person approves only their own actions.

## 3. Deploy each Worker and set its secrets

One app key serves every server's sign-in and Connect links. Mint it once:

```bash
alter keys mint --app <app-id> --name mcp-hosted \
  --scopes idp_users:read,idp_users:write,connect:initiate,grants:write --output json | jq -r '.plain_key'
```

Then, from each `packages/<server>`:

```bash
npx wrangler deploy                          # the first deploy creates the Worker's KV namespace
npx wrangler secret put ALTER_AGENT_API_KEY  # this server's agent key (step 2)
npx wrangler secret put ALTER_SIGNIN_KEY     # the app key above
npx wrangler secret put ALLOWED_USERS        # see step 6
```

To keep a key off your screen and out of your shell history, pipe it straight in, e.g. `... | jq -r '.plain_key' | npx wrangler secret put ALTER_SIGNIN_KEY`. Server-specific secrets are in its README (for example Stripe's `ALTER_KEY_PROVIDER`).

## 4. Register every server's return URL

After signing in, Alter sends the browser back to the server's `/authorize/return`, and only to addresses registered on the app. In the [Alter portal](https://portal.alterauth.com): your app → **Identity Provider** → **Manage provider** → **Sign-in protection** card → **Return URLs**. Add one per server, then **Save return URLs**:

```
https://alter-apollo-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-github-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-gmail-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-google-calendar-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-google-drive-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-hubspot-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-jira-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-linear-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-linkedin-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-notion-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-slack-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-stripe-mcp.<your-subdomain>.workers.dev/authorize/return
https://alter-x-mcp.<your-subdomain>.workers.dev/authorize/return
```

- They are compared exactly: no trailing slash. A Worker served from your own domain registers that domain's address instead.
- An app holds at most 20, so one app fits all thirteen with room for a few custom domains.
- These belong to the app, not the identity provider: they apply with Alter Accounts and with any provider you bring. Only the dashboard can change them, and only an organization admin.

## 5. Turn on sign-in protection

In the same card, turn on **Require sign-in protection** and confirm. A sign-in's result then goes back only to the server that started it, so a sign-in link someone forwards gives nobody anything. New Alter apps start with it on; apps created before the feature start with it off. These servers already start every sign-in the protected way, so turning it on changes nothing for them; it refuses clients still on an Alter SDK that predates it.

## 6. Choose who may sign in

`ALLOWED_USERS` on each Worker is a comma-separated list of identity-provider user ids, emails, whole email domains (`@example.com`), or `*` for anyone your identity provider signs in.

- With Alter Accounts set to **Anyone can sign up**, `*` means anyone with a Google account. Use it for a public server only.
- Prefer user ids, or a domain your provider verifies, when people can sign up with an email they have not verified.
- Changing the value needs no redeploy: `npx wrangler secret put ALLOWED_USERS` takes effect on the next request.

## 7. Check that every server can start a sign-in

```bash
pnpm check:hosted --subdomain <your-subdomain>
# or, for servers on your own domains:
pnpm check:hosted https://gmail-mcp.example.com https://calendar-mcp.example.com
```

For each server it registers a client, opens the consent page and chooses **Allow and sign in**, the step Alter refuses when the return URL is missing:

```
ok   https://alter-gmail-mcp.<your-subdomain>.workers.dev  starts a sign-in
FAIL https://alter-x-mcp.<your-subdomain>.workers.dev  Alter refused the return URL. Register https://alter-x-mcp.<your-subdomain>.workers.dev/authorize/return on the app: ...
```

Nobody signs in and no token is issued. Each run leaves one registered test client in each Worker's KV and one unused Alter sign-in session, which expires. Run it after every deploy and after any change to the app's sign-in settings.

## 8. Sign in from a client

Add a server to a client, e.g. `claude mcp add --transport http gmail https://alter-gmail-mcp.<your-subdomain>.workers.dev/mcp`, then `/mcp` in Claude Code to sign in. Sign in, connect the account when asked, and call a tool. `alter audit list --provider <provider-id> --limit 5` shows the call under your own identity.

To see the servers keep people apart, sign in as a second person in another browser profile, connect a different account, and call the same tool: each sees only their own data, and the audit log shows two different end users.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| "This server is not set up for sign-in yet" | The server's return URL is not registered on the app | Step 4, exactly as the message prints it |
| "The sign-in could not be started" | Alter refused to start a sign-in for another reason, most often an `ALTER_SIGNIN_KEY` without the scopes in step 3 | Mint the key with those scopes and set it again |
| "This server cannot start a sign-in bound to this browser" | Alter answered with a sign-in that is not bound to the browser, which the server refuses | Update the server from this repository (current Alter SDK) and redeploy |
| "This server is not set up to connect accounts yet: its operator must add these scopes …" | The server narrows its access to scopes the provider on the app does not include | Add the scopes it names to the provider (step 2) |
| "This server is not set up to connect accounts yet: its operator must allow this server's agent …" | The server's agent is not allowlisted for every scope the server asks for | Add the scopes to the agent: in the portal, **Agent Identity** → the agent → **Edit**, or `alter agents update` (step 2) |
| "The sign-in could not be finished" | Alter refused to start connecting the account for another reason | `npx wrangler tail` on the Worker, then sign in again: the log names Alter's error |
| Only the person who made the provider's OAuth app can connect | The app at the provider is not shared or distributed | **Let other people connect** in step 2 |
| "You signed in as …, but connected … as …" | A Google server uses only the Google account the person signed in with | Connect that account when asked again |
| "This account may not use this server." after signing in | `ALLOWED_USERS` does not include this person | Step 6 |
| Signed in, but every call asks to sign in again | The person reconnected their account in Alter, so the old connection is gone | Sign in again from the client: it picks up the new connection |
| The provider's consent screen says the app is unverified or blocks sign-in | The OAuth app at the provider is in testing mode or unverified | Publish the provider's OAuth app, or use Alter-managed credentials where the provider offers them |
