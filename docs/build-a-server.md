# Build an MCP server for any provider

Any of the [130+ providers in Alter](https://alterauth.com/integrations/) can have a multi-user MCP server like the ones in this repository. One command writes a working server; you replace its two example tools and choose its controls.

What you get without writing it:

| Control | What it does | Where it comes from |
|---|---|---|
| Own accounts | Each person acts only in their own account at the provider | Shared sign-in code (`src/hosted.ts`) |
| No credentials on the server | The server holds an Alter agent key. Alter adds the person's credential to each request | `caller.proxy(...)` (`src/alter.ts`) |
| Scope limit | The server can never use more than the scopes you allow its agent | The agent (step 3) |
| Approvals and blocks | Changes wait for a person; what you forbid is refused. Enforced by Alter, so neither a prompt nor a client can skip it | Policy rules (step 5) |
| Personal limits | Each person can add limits to their own connection in the Alter Wallet | Alter |
| Who may sign in | Anyone, a company domain, or listed people | `ALLOWED_USERS` (step 7) |
| Audit | Every call, approval and refusal, with the person, agent and tool | Alter |

You need Node 20 or later (22.12 to deploy), an [Alter](https://portal.alterauth.com) account and the [`alter` CLI](https://docs.alterauth.com/reference/cli) (`npm install -g @alter-ai/cli`, then `alter auth login`).

## 1. Look up the provider

```bash
alter providers list-catalog                                          # provider ids
alter providers setup-guide --provider asana --output table           # its scopes, and how to create its OAuth app
alter providers operations list asana --kind oauth --search task      # its API calls
```

Pick the calls your tools will make and the fewest scopes that cover them. Note each call's **REVIEW** column: it matters in step 5.

If the provider isn't in `list-catalog`, its users connect with an API key rather than OAuth. `alter managed-secrets templates --app <app-id>` lists those. Use `--kind managed` above and `--auth api-key` in the next step.

## 2. Generate the server

```bash
git clone https://github.com/AlterAIDev/multi-user-mcp-servers.git
cd multi-user-mcp-servers
npm install -g pnpm && pnpm install

pnpm new-server asana --name Asana --api https://app.asana.com/api/1.0 --scopes default
pnpm install && pnpm --filter ./packages/asana-mcp test
```

This creates `packages/asana-mcp`, which builds and passes its tests as it is. `pnpm new-server --help` lists the options. Two cases need one:

- **API keys:** `--auth api-key`. Each person stores their own key with Alter when they sign in.
- **Google products:** `--folder google-sheets-mcp` and `--scopes <the scopes it needs>`, since all of Google is one provider in Alter. The server then uses only those scopes, and only the Google account the person signed in with.

## 3. Set up the provider and the agent

Follow steps 1 to 4 of the new package's `README.md`. They are filled in for your provider.

**Give the agent every scope the server asks for.** That is every scope configured on the provider in Alter (for Google, the `scopes` in `src/worker.ts`). If one is missing, people see "This server is not set up to connect accounts yet" when they connect.

`pnpm check:setup` in step 5 checks this for you.

## 4. Write the tools

Replace `list_items` and `create_item` in `src/server.ts`. Every tool calls the provider through `caller.proxy`:

```ts
const task = parseJson<Task>(
  await caller.proxy({
    method: "PUT",
    url: `${API}/tasks/{task_gid}`,
    pathParams: { task_gid },          // values from the model go here, never into the URL string
    json: { data: { completed: true } },
    reason,                            // shown to the approver
    tool: "asana.complete_task",       // recorded in the audit log
  }),
  "complete the task",
);
```

- **Held requests need no extra code.** `parseJson` and `run` turn one into "Held for approval", with the link.
- **One change per tool call.** If a tool makes several calls and a later one is held, the earlier ones have already happened.
- **Set all four hints** on every tool (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and keep `check_approval`. The tests require both.
- **GraphQL:** see `packages/linear-mcp`. **File uploads:** see `packages/gmail-mcp/src/media.ts`.

Then update the tests in `tests/server.test.ts`, the tables in the package's `README.md`, and its row in the root `README.md`. `pnpm test` checks that row against the server's real tools.

## 5. Add the controls

Start with the two rules in the new package's README: reads run, every change waits for approval, deletes are refused. They go by HTTP method, so they work for every provider. Change them in two cases:

- **The provider reads with `POST`** (GraphQL, or search calls), so its reads would be held too.
- **You want only some changes held.**

Then name the operations to hold instead of the methods. Use the **NAME IN A RULE** column from `alter providers operations list`:

```bash
echo '{"effect": "require_approval", "when": {"match": {"operations": ["<operation>", "<operation>"]}}, "approval": {"channels": ["email"], "expires_in_seconds": 86400}}' | \
  alter policy rules create --app <app-id> --agent <agent-id> --type require_approval --body - --name "Approve these changes"
```

### If any call is marked UNREVIEWED

Alter has not classified that operation, so **any rule that names operations or families refuses it**, even a rule about something else. Rules that go by HTTP method are not affected. To use a rule that names operations, also add:

1. an `operation_allowlist` rule naming every operation your tools use;
2. a `credential_minting` rule naming the unreviewed ones. It needs an organization admin and expires within a year.

The [Apollo server](../packages/apollo-mcp#set-up) has all three rules to copy. Background: [unreviewed operations](https://docs.alterauth.com/concepts/policies#unreviewed-operations).

### Name what must be held

Rules can also match a family: `read`, `write`, `send`, `delete`, `payment` or `admin`. Families are useful for broad rules such as "no deletes". For anything that *must* wait for a person, name the operation as well. Alter's classification of an operation can change, and may not be what you expect: creating a Jira issue is `write`, commenting on one is `send`.

### Who approves

- **OAuth:** leave `approvers` out. The person who connected the account approves, so people never see each other's requests. Name `approvers` only when someone else must sign off.
- **API keys:** there is no default approver, so the rule must name one, and Alter refuses to save it otherwise.
- **In Slack:** [`slack-approvals`](../packages/slack-approvals) posts held requests with Approve and Deny buttons. It needs named approvers.

### Limits for one person

Add `--user <app-user-id>` in place of `--agent` (`alter end-users list --app <app-id>` shows the ids). See [each person's own limits](../packages/stripe-mcp#each-persons-own-stripe-api-key-instead-of-oauth) for a refund limit, and [Set policies](https://docs.alterauth.com/guides/set-policies) for spending limits, time windows, allowed recipients and rate limits.

### Check the setup

```bash
pnpm check:setup --app <app-id> asana-mcp
```

This compares the provider, the agent and the rules on your Alter app with the package's README, and prints the command that fixes each difference. It only reads. The tests can't do this for you: they use a stand-in provider, so they pass whatever your app looks like.

### Check the rules

Once an account is connected, ask Alter what it would do with a call, without making it:

```bash
alter grants list --app <app-id>                          # the connection's id
alter policy simulate --app <app-id> --agent <agent-id> --grant <grant-id> \
  --method POST --endpoint /api/1.0/tasks
```

Do this for one read, each change and one delete.

## 6. Try it

```bash
pnpm build
claude mcp add asana --env ALTER_AGENT_API_KEY=<agent key> -- node "$PWD/packages/asana-mcp/dist/index.js"
alter audit list --app <app-id> --provider asana --limit 5
```

Call a read and a change. The change should come back as held, run once you approve it, and both should be in the audit log.

## 7. Host it for other people

Follow the [hosted deployment checklist](deploy-hosted.md). The sign-in pages are already in your server. `src/worker.ts` is all there is to configure:

| Option | Meaning |
|---|---|
| `title` | The server's name on the sign-in pages |
| `accountName` | What the person is asked to connect, such as `Asana` |
| `provider` | The provider's id in Alter |
| `scopes` | Optional: narrow each connection to these scopes. The Google servers do this |
| `sameAccountAsSignIn` | Optional: accept only the account whose email the person signed in with. Google only |

Set `ALTER_KEY_PROVIDER` to the managed secret's slug for an API-key server. [How sign-in works](hosted-sign-in.md) has the security model.

## When you change a tool

A server's code, its README and its settings in Alter change separately. A new tool that needs another scope or rule passes every test, deploys, and then fails for people, or runs without the approval you meant it to have. So when a tool starts making a new API call:

1. **Update the package's README in the same change:** the scopes in steps 2 and 3, and the rules in step 5.
2. **Add the scope at the provider, then to the agent, then to the provider in Alter.** In that order, nobody is refused in between.
3. **Update the rules.** Saved rules don't follow the README. A rule that holds every `write` also holds harmless steps, such as uploading a file before the post that uses it, and a tool that makes several calls stops at the first one held.
4. **Run `pnpm check:setup`**, then deploy.
5. **Tell people to connect again** if you added a scope. Their existing connection doesn't have it.

Run `pnpm check:setup` from time to time even when nothing changed, because settings can also be changed in the portal.

## Keep it up to date

`src/alter.ts`, `src/hosted.ts`, `tests/hosted.test.ts` and `tests/tool-rules.test.ts` are the same in every server here, and fixes to sign-in land in them. **Your copy does not update by itself.** Watch the [changelog](../CHANGELOG.md), and after pulling a new version copy them again and redeploy:

```bash
for f in src/alter.ts src/hosted.ts tests/hosted.test.ts tests/tool-rules.test.ts; do
  cp packages/github-mcp/$f packages/asana-mcp/$f
done
pnpm test
```

`pnpm test` fails while your copies differ. To publish under your own npm name, change the names `tests/tool-rules.test.ts` expects in every copy.

## If you already have an MCP server

Keep your tools and send their API calls through Alter. What you add depends on who uses the server:

- **Only you:** give it an agent key and call `agent.proxyRequest` (TypeScript) or `agent.proxy_request` (Python). Nothing else is needed.
- **Other people, TypeScript on Cloudflare Workers:** copy `src/alter.ts`, `src/hosted.ts` and `src/worker.ts` from `packages/github-mcp`, and return your server from `makeServer`. It needs `@alter-ai/alter-sdk`, `@modelcontextprotocol/sdk` and `@cloudflare/workers-oauth-provider`, and a KV namespace bound as `OAUTH_KV`.
- **Other people, Python:** use `AlterAuthProvider` from `alter-sdk[mcp]`, which provides the sign-in. It keeps sign-ins in memory, so people sign in again after a restart, and it has no list of who may sign in. See [Build a governed MCP server](https://docs.alterauth.com/guides/build-a-governed-mcp-server).

Steps 3, 5 and 7 apply to all of them.

Questions, or a provider you'd like to see here? [Open an issue](https://github.com/AlterAIDev/multi-user-mcp-servers/issues/new/choose).
