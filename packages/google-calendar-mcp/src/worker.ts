// Cloudflare Worker entry for the hosted, multi-user Google Calendar MCP server. See README, "Host on Cloudflare".
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";

import { createAlterCaller, loadConfig } from "./alter.js";
import { type HostedEnv, hostedWorker } from "./hosted.js";
import { SERVER_NAME, createGoogleCalendarServer } from "./server.js";

type Env = Omit<HostedEnv, "OAUTH_PROVIDER">;

export default hostedWorker<Env>((options) => new OAuthProvider(options), {
  title: "Alter Google Calendar MCP",
  accountName: "Google Calendar",
  provider: "google",
  // One Google connection can serve Gmail, Calendar and Drive: this server's delegation is
  // narrowed to its own scopes, and only the Google account the person signed in with is used.
  scopes: [
    "https://www.googleapis.com/auth/calendar.readonly",
    "https://www.googleapis.com/auth/calendar.events",
  ],
  sameAccountAsSignIn: true,
  makeServer(env, grantId) {
    // grantId is the signed-in person's own Google connection, pinned at sign-in.
    const caller = createAlterCaller(loadConfig({ ALTER_AGENT_API_KEY: env.ALTER_AGENT_API_KEY, ALTER_GRANT_ID: grantId }), "google", SERVER_NAME);
    return { server: createGoogleCalendarServer(caller), close: () => caller.close() };
  },
});
