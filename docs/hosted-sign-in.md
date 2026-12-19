# How Sign-In Works on a Hosted Server

Every MCP server in this repository can be hosted remotely on Cloudflare Workers using the MCP standard's own authorization flow ([OAuth 2.1, as the MCP specification defines it](https://modelcontextprotocol.io/specification/draft/basic/authorization)). It is not tied to any one client: Claude (web, desktop, and Claude Code) and other MCP clients that support remote servers with OAuth sign in the same way. Clients register themselves through Dynamic Client Registration or a Client ID Metadata Document, so there is nothing to set up per client.

The server is the sign-in service the client talks to, but it does not run the login. It hands that to Alter, which uses the identity provider configured on your Alter app (Okta, Microsoft Entra ID, Auth0, WorkOS, Clerk, or any OIDC provider).

```text
MCP client ──opens in your browser──▶ MCP server: consent page
                                        "Allow <client> to use <server> as you?"
                                              │ Allow and sign in
                                              ▼
                                      Alter sign-in ──▶ your identity provider's login page
                                              │ a one-time code, to the same browser
                                              ▼
                                      MCP server: redeems it only for the browser that
                                      started the sign-in (a cookie set when you chose Allow)
                                              │
                                      MCP server: checks ALLOWED_USERS, finds YOUR own
                                      connection through Alter
                                              │ none yet: Alter Connect, same tab, and back
                                              │ to the server, which accepts the connection
                                              │ only in the browser that signed in
                                              │
MCP client ◀──one-time code─────────── your browser returns to the client
MCP client ──code──▶ MCP server ──▶ an access token for this server, bound to that connection
```

## Who sees what

| | The MCP client (Claude or another) | The MCP server | Alter | Your identity provider |
|---|---|---|---|---|
| The consent page (and, the first time, Connect) | No: they go to your browser | Serves them | Runs the sign-in | Shows the login |
| Your password | No | No | No | Yes |
| Your identity-provider token | No | Briefly, to find your connection; kept encrypted only until sign-in finishes | Verifies it | Issues it |
| An access token for this server | Yes, and it works nowhere else | Issues it; stores only a hash | No | No |
| Your provider OAuth credential | No | No | Holds it and adds it to each request | No |

The AI model never takes part in sign-in. It sees only the tools and what they return.

## Details & security notes

- **Where the one-time code goes.** A web client receives it at its own callback address; the consent page shows that host (for example `claude.ai`). A local client such as Claude Code receives it on your computer at a `localhost` address, and the consent page warns that access is going to an app on this computer, so continue only if you just started connecting from it.
- **After sign-in.** The client sends its access token with every tool call. The server checks it, acts through the one connection the token is bound to, and Alter applies your policies and records the call. Access tokens last an hour and the client refreshes them; you sign in again after 30 days, or after you reconnect your account in Alter.
- **Approvals stay with their owner.** One agent key serves everyone, so each request is tagged with a hash of the connection it acts through, and `check_approval` answers only for approvals held through the caller's own connection.
- **API keys instead of OAuth.** When the server sets `ALTER_KEY_PROVIDER`, the connect step asks each person for their own API key on Alter's page instead of sending them to the provider. The key goes to Alter only. See the [Stripe server](../packages/stripe-mcp#each-persons-own-stripe-api-key-instead-of-oauth) for an example.
- **Bound to your browser.** After the login, Alter sends your browser back to the server's own return address (`/authorize/return`) with a one-time code. The server redeems the code only when that browser holds the cookie it set when you chose **Allow and sign in**, so a sign-in link someone forwards cannot be finished for them: the other person's browser has no cookie, and the sender's browser never receives the code. The same cookie is required by every step after that (being offered Connect, coming back from Connect, finishing), so knowing a sign-in's `state` alone reaches nothing. The operator registers the return address on the Alter app once (see each package's "Host on Cloudflare"). Still start sign-ins only from your MCP client, and never finish a sign-in or connect link someone sends you.

- **Connect is bound too.** The first time, the same tab goes to Alter Connect. Alter has you sign in before it connects anything for the server's agent, so only you can make that connection. Connect then brings the browser back to the server's `/authorize/connected`. The server finishes there only in the browser holding the cookie, and it does not take the outcome from that address: it asks Alter which connection the Connect session made, using the session's token, which only the server holds. It records that connection, and later sign-ins use only connections recorded so. A Connect return in any other browser finishes nothing.
- **Google servers.** Gmail, Google Calendar and Google Drive use only the Google account you signed in with, and each narrows its access to its own scopes, so one Google account serves all three without any of them holding the others' access.

Want this sign-in on a server of your own? See [Build an MCP server for any provider](build-a-server.md). No identity provider yet? See [docs/idp-quickstart.md](idp-quickstart.md). Deploying the servers? Follow [the hosted deployment checklist](deploy-hosted.md). Back to [README.md](../README.md).
