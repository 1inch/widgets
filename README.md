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

## What this package does not carry

No scope catalogue, no route patterns and no plan rules. Those stay on the
server, and a browser learns only what its own session may call.
