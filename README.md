# @1inch/widgets

The 1inch Business widget bridge: one framework-free core, plus one adapter per
framework, published as a single package with subpath entry points.

## Install

```bash
pnpm add @1inch/widgets
```

Every framework peer is optional, so install only the framework you use.

## Entry points

| Import                   | Contains                                                                       | Framework peer |
| :----------------------- | :----------------------------------------------------------------------------- | :------------- |
| `@1inch/widgets/core`    | Bridge client, URL building, request shaping, types                            | none           |
| `@1inch/widgets`         | Same as `core`, as the package root                                            | none           |
| `@1inch/widgets/angular` | `provideWidgetBridge`, `WidgetBridgeManagerService`, `widgetBridgeInterceptor` | Angular, rxjs  |
| `@1inch/widgets/react`   | `WidgetBridgeProvider`, `useWidgetBridge`, `useBridgedFetch`                   | React          |

Every framework peer is optional (`peerDependenciesMeta`), so a React user is
never made to install Angular and the reverse. `sideEffects: false` lets a
bundler drop the entry points a host does not import.

## Angular

```ts
import { signal } from "@angular/core";
import { provideHttpClient, withInterceptors } from "@angular/common/http";
import { provideWidgetBridge, widgetBridgeInterceptor } from "@1inch/widgets/angular";

const enabled = signal(true);
const integratorKey = signal("dapp");

bootstrapApplication(AppComponent, {
  providers: [
    provideWidgetBridge({
      widgetOrigin: "https://widget.business.1inch.com",
      publishableKeys: { dapp: "pk_...", ledger: "pk_..." },
      upstreamPrefix: "https://proxy.example.com/v2.0",
      enabled,
      integratorKey,
      getSessionToken: ({ dpopJkt, pow, scopes }) => mintOnYourBackend({ dpopJkt, pow, scopes })
    }),
    provideHttpClient(withInterceptors([widgetBridgeInterceptor]))
  ]
});
```

`enabled` and `integratorKey` are signals the host owns. A server render passes
constant signals, `signal(false)` and `signal("general")`. A request reads those
signals immediately. An effect applies a change while nothing is in flight:
changing `integratorKey` reconnects an open bridge, and setting `enabled` to
`false` disconnects it.

`getSessionToken` is read again on every bridge call, so a hook that returns a
new closure reaches the open iframe without a reconnect. Adding or removing the
hook changes the session mode the iframe connected in, so the bridge reconnects
once when it appears or disappears.

`widgetBridgeInterceptor` still returns an RxJS `Observable`, because that is
what `HttpClient` requires from an interceptor, and unsubscribing aborts the
in-flight bridge call. `rxjs` stays an optional peer for that stream only.

Order the interceptor after any GET deduplication and before anything that
attaches upstream credentials: a bridged request carries no credential of its own.

## React

```tsx
import { WidgetBridgeProvider, useBridgedFetch } from "@1inch/widgets/react";

function App() {
  return (
    <WidgetBridgeProvider
      widgetOrigin="https://widget.business.1inch.com"
      publishableKeys={{ dapp: "pk_..." }}
      upstreamPrefix="https://proxy.example.com/v2.0"
      integratorKey="dapp"
    >
      <Swaps />
    </WidgetBridgeProvider>
  );
}

function Swaps() {
  const bridgedFetch = useBridgedFetch();
  // A URL under upstreamPrefix goes over the bridge; any other URL is passed through.
}
```

Changing `integratorKey` reconnects with the new key. With `enabled={false}` the
provider disconnects: `useBridgedFetch` sends every URL to plain `fetch`, and
`useWidgetBridgeFetch` rejects with `Widget bridge is disabled.`

A `getSessionToken` prop is pushed into the running client on every render, so a
new inline arrow is what the next session mint calls. Adding or removing the prop
reconnects once, because the iframe's session mode changed.

## Rate limits

The gateway refuses widget traffic with `429` and says how long to wait
(`Retry-After`) and which budget refused (`X-Widget-Limit-Bucket`). Core applies
one policy to both adapters, so an app does not write retry logic of its own.

- **A short `Retry-After` is waited out**, in seconds or as an HTTP-date. When the
  header is absent, the client backs off exponentially with full jitter.
- **A long `Retry-After` is not waited for.** Above `maxRetryAfterMs` (2000 by
  default) the call rejects immediately instead of hanging a click. The gateway's
  `60` is well above it, so a spent budget surfaces at once.
- **A write is never replayed.** Order submission (`/fusion/orders`,
  `/fusion-plus/orders`, `/cross-chain/orders`), the relayer and orderbook writes
  are refused on the first answer. Which paths are replayable is a documented
  table (`BRIDGE_REPLAY_RULES`), not a method check.
- **Identical concurrent reads share one call**, so probing the same question many
  times costs one round trip. Nothing is cached: an entry lives only while its
  request is in flight. Pass `coalesceReads: false` for a surface that needs every
  read issued.
- **A dead session is not retried.** `401 WIDGET_SESSION_REVOKED` and
  `403 scope_denied` come back to the caller unchanged.

When the policy gives up it rejects with `WidgetBridgeRateLimitError`, carrying
the budget name and the advertised wait:

```ts
import { WidgetBridgeRateLimitError } from "@1inch/widgets";

try {
  const response = await bridge.fetch("/web3/1", { method: "POST", body: rpc });
} catch (error) {
  if (error instanceof WidgetBridgeRateLimitError) {
    // error.bucket          -> "session-across", "scope", … or null
    // error.retryAfterSeconds -> 60, or null when the gateway sent no header
  }
}
```

Tune it per client with `retry: { maxAttempts, baseDelayMs, maxBackoffMs, maxRetryAfterMs }`.
`maxAttempts: 1` disables retrying.

## What this package does not carry

No scope catalogue, no route patterns and no plan rules. Those stay on the
server, and a browser learns only what its own session may call.
