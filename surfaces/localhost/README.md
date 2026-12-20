# Local HTTP authentication

The server binds to `127.0.0.1`. After binding, it writes an owner-only launch URL to
`$AGENTNET_HOME/localhost-auth/<port>.url` (default home: `~/.agentnet`). Open that
link to authorize the browser. The capability is in its fragment, is removed from
browser history on startup, and is sent only in Authorization headers. It is not
returned by a public HTTP endpoint, stored in cookies, or printed in server logs.

For a manual macOS browser launch after starting the server:

```sh
open "$(cat "${AGENTNET_HOME:-$HOME/.agentnet}/localhost-auth/${AGENTNET_PORT:-4317}.url")"
```

The browser keeps the capability in origin-scoped sessionStorage. Desktop and
Android wrappers read the private launch file and validate `/session` before
opening the UI; native notification RPCs authenticate as well. Reusing an older,
unauthenticated server fails closed. OAuth redirect callbacks retain their
existing flow.

For Vite hot reload, preserve the private link's fragment when opening the dev
server URL. Its API proxy forwards the capability and rejects foreign UI origins.
`AGENTNET_HOME` changes application storage, not the CLI wallet path: disposable
wallet tests must also use an isolated `HOME`, as the reproduction does.

`/session`, `/events`, and `/rpc` reject missing or stale capabilities. Host and
Origin checks additionally reject cross-origin requests and DNS-rebinding hosts.
This protects the HTTP boundary. It cannot protect a plaintext wallet key against
malware already running as its owner or against compromised application code.

Run `pnpm --filter agentnet-localhost test` for the HTTP and transport regressions.
The security reproduction uses a disposable wallet and a sandbox with no access
to personal wallet files or external RPC networks; no transaction is needed.
