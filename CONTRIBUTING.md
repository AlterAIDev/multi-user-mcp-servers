# Contributing

Pull requests are welcome.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test     # also checks that shared files are identical across every server
pnpm build
```

Node 20 or later. Tests use Node's built-in test runner against a fake Alter client, so they need no Alter or provider accounts.

## Add a server

`pnpm new-server <provider> --api <url>` writes a server that passes every check below. [Build an MCP server for any provider](docs/build-a-server.md) covers the rest, from writing the tools to choosing the policy. To contribute one here, also:

1. Keep `src/alter.ts`, `src/hosted.ts`, `src/media.ts` (for servers that attach media), `tests/hosted.test.ts`, and `tests/tool-rules.test.ts` identical to the other servers. Every server carries a copy so each publishes independently; `pnpm test` (`scripts/check-shared.mjs`) fails if one drifts or is missing.
2. Keep tool descriptions honest about what is held for approval and what the tool cannot do, and test every tool against a fake Alter client in `tests/server.test.ts`.
3. In the README's policy, name the operations that must be held rather than relying on a family alone, and check each one with `alter policy simulate`.
4. Add a renderer case in `packages/slack-approvals/src/render.ts` if held writes should show formatted previews in Slack.
5. Add the server to the lists in [README.md](README.md#servers), and to the return URLs in [docs/deploy-hosted.md](docs/deploy-hosted.md#4-register-every-servers-return-url).

`pnpm test` holds every server to the same rules MCP directories and trust indexes check:

- every tool has a `snake_case` name, a title, a description, and an object input schema;
- every tool sets `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` to `true` or `false`, and a read-only tool is never destructive;
- a server whose tools change anything also offers a read-only `check_approval`;
- `package.json` names, describes, licenses, and sets `mcpName` on the package, and `server.json` matches it for the Official MCP Registry;
- the package README carries the **Built with Alter** badge and link;
- the root `README.md` catalog lists the server with its exact set of tools.
