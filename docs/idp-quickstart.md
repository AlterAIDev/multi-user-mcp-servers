# Identity Provider Quickstart

Every hosted server in this repository signs each person in through the identity provider configured on your Alter app, then acts only with that person's own connected accounts. The MCP server itself **never holds an identity-provider secret or any provider token**.

Pick one:

| | Alter Accounts (Option A) | Your own provider (Options B and C) |
|---|---|---|
| Best for | A public launch, a demo, or a team with no identity provider yet | A company that already signs people in with Okta, Entra ID, Auth0, WorkOS or Clerk |
| Setup | A few clicks in the Alter portal, nothing at a third party | An OIDC application at the provider, then its issuer, client ID and secret in Alter |
| Who can sign in | Anyone with a Google account (or email), or only people you invite or listed domains | Your provider's directory |
| Gmail, Calendar and Drive servers | Sign in with Google and it works | Each person's address at your provider must be their Google account's address |

**The Google servers use only the Google account a person signed in with.** Someone who signs in as `alice@acme.com` can connect only the Google account `alice@acme.com`; any other is refused. The other servers connect whichever account the person picks.

Whichever you pick, finish with [the hosted deployment checklist](deploy-hosted.md): every server's return URL must be registered on the app before anyone can sign in.

## Option A: Alter Accounts (about 2 minutes)

Alter hosts the sign-in page for your app's users, at your app's own address, with your app's name.

1. In the [Alter portal](https://portal.alterauth.com), open your app, then **Identity Provider**.
   - **No provider yet:** under **Alter Accounts**, select **Set up Alter Accounts**.
   - **Already on another provider:** select **Manage provider**, then **Switch to Alter Accounts**. Its users are kept and matched on their first sign-in; turn on **Match by email** to match them automatically.
2. Choose:
   - **Label:** the last part of the sign-in address (`https://accounts.alterauth.com/<label>`). It can never be changed.
   - **Sign-in methods:** **Google** for "sign in with Gmail". Add **Emailed code** for people without a Google account.
   - **Who can sign up:** **Anyone** for a public server; **Invited people only** or **Only listed email domains** otherwise.
3. Turn it on. People can sign in at once: no invitation and no account created ahead of time.

Google sign-in uses Alter's own Google client unless you add yours under **Use your own Google client** (then Google's consent screen shows your app's name instead of Alter's). Full reference: [Alter Accounts](https://docs.alterauth.com/admin/alter-accounts).

## Option B: Auth0 free tier (about 5 minutes)

The CLI prints the exact steps, the values to register at Auth0, and the command that finishes the setup:

```bash
alter identity-providers setup-guide --idp auth0 --output table
```

In short:

1. In [manage.auth0.com](https://manage.auth0.com), **Applications → Applications → Create Application**, name it `Alter MCP`, type **Regular Web Application**. Note the tenant's issuer URL (the guide shows its format).
2. Under **Allowed Callback URLs**, register **both** callback URLs the guide prints (Alter's sign-in callback and its Wallet callback), and the logout URL it prints under **Allowed Logout URLs**. Save.
3. Run the guide's `next_command`. It opens the Alter portal, where you type the client ID and secret, so neither passes through your terminal.
4. For a two-person isolation test, create two users (**User Management → Users**) with the addresses of two real Google accounts you can sign in to. Made-up addresses can sign in, but cannot connect an account on the Gmail, Calendar or Drive servers.

## Option C: Okta free developer edition (about 5 minutes)

```bash
alter identity-providers setup-guide --idp okta --output table
```

1. In the Okta Admin Console, **Applications → Applications → Create App Integration**, choose **OIDC - OpenID Connect** and **Web Application**.
2. Register **both** callback URLs the guide prints under **Sign-in redirect URIs**, and its logout URL under **Sign-out redirect URIs**. Assign two test users, or **Everyone** in a dev org. Save. To test the Gmail, Calendar or Drive servers, give them the addresses of real Google accounts.
3. Run the guide's `next_command` and type the client ID and secret in the Alter portal.

For Clerk, WorkOS or any other OIDC provider, run the same command with `--idp clerk`, `--idp workos` or `--idp custom_oidc`. Reference: [Connecting an identity provider](https://docs.alterauth.com/admin/identity-provider).

## Then: return URLs, sign-in protection and who may sign in

These belong to the app, not the provider, so they apply to every option above:

1. **Register each server's return URL:** **Identity Provider → Manage provider → Sign-in protection → Return URLs**, one per server: `https://<worker address>/authorize/return`. Until it is registered, no one can sign in to that server.
2. **Turn on Require sign-in protection** in the same card.
3. **Choose who may sign in** with each Worker's `ALLOWED_USERS` secret:

```bash
npx wrangler secret put ALLOWED_USERS
# Examples: @yourcompany.com   or   alice@example.com,bob@example.com   or   *
```

[The hosted deployment checklist](deploy-hosted.md) has every step, and `pnpm check:hosted` confirms each server can start a sign-in.

Need help wiring this up with your production Okta or Entra ID tenant (plus SIEM audit streaming or an on-prem vault)? [Book a 20-minute architecture review](https://alterauth.com?utm_source=github&utm_medium=docs&utm_campaign=multi-user-mcp-servers) or email [founders@alterauth.com](mailto:founders@alterauth.com).
