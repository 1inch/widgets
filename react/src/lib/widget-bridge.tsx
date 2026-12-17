import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import { WidgetBridgeClient, bridgeRequestUrl } from "@1inch/widgets";
import type { WidgetBridgeFetchInit, WidgetBridgeOptions } from "@1inch/widgets";

/**
 * React settings: the same framework-free {@link WidgetBridgeOptions} the other
 * adapters take, with plain values instead of observables. React re-renders on
 * change, so a prop is the reactive source here and no subscription is needed.
 */
export interface WidgetBridgeProviderProps extends WidgetBridgeOptions {
  /** Turns bridging on and off. Defaults to on, which is the usual shape for a React host. */
  enabled?: boolean;
  /** Names the active integrator. Must be a key of `publishableKeys`. */
  integratorKey: string;
  children?: ReactNode;
}

/** What a hook can rely on. `ready` tracks the handshake, not individual calls. */
export interface WidgetBridgeContextValue {
  /** True when the provider is enabled and the iframe has handshaken. */
  ready: boolean;
  /** Why the last connect attempt failed, if it did. Cleared on the next attempt. */
  error: Error | null;
  /** Opens the connection now instead of waiting for the first call. */
  connect: () => void;
  /** Drops the connection; the next call reconnects on demand. */
  disconnect: () => void;
  /** One gateway call, by relative gateway path. */
  fetch: (path: string, init?: WidgetBridgeFetchInit) => Promise<Response>;
  /**
   * A call by absolute URL: a URL under `upstreamPrefix` is bridged, and any
   * other URL resolves to `null` so the caller can fall back to plain `fetch`.
   */
  fetchUrl: (url: string, init?: WidgetBridgeFetchInit) => Promise<Response> | null;
}

const WidgetBridgeContext = createContext<WidgetBridgeContextValue | null>(null);

/**
 * Provides the widget bridge to a React tree.
 *
 * The connection lifecycle is `@1inch/widgets/core`, the same code the Angular
 * adapter runs; this component only turns props into client calls and disposes
 * on unmount. Server rendering finds no `window`, so the client is built with
 * `isBrowser: false` and refuses every call without touching the DOM.
 *
 * The client is rebuilt only when the wiring changes — `widgetOrigin`,
 * `upstreamPrefix` or the rendering environment. `publishableKeys` and
 * `getSessionToken` are pushed into the existing client instead, because a host
 * normally passes both inline and they are new objects on every parent render;
 * rebuilding on them would tear down the iframe, abort in-flight calls and hand
 * every hook a new identity on each render.
 */
export function WidgetBridgeProvider(props: WidgetBridgeProviderProps): ReactNode {
  const { enabled = true, integratorKey, children } = props;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const isBrowser = typeof window !== "undefined" && typeof document !== "undefined";

  // Bumped after a dispose so the next render builds a fresh client. Disposal is
  // terminal on purpose (a disposed client must never open another iframe), and
  // React StrictMode mounts, unmounts and remounts in development, so the
  // provider has to be able to replace a client it has already torn down.
  const [epoch, setEpoch] = useState(0);

  // The two values a host normally passes inline. Held in refs so the client
  // memo can depend on the wiring alone without capturing stale ones.
  const publishableKeysRef = useRef(props.publishableKeys);
  publishableKeysRef.current = props.publishableKeys;
  const sessionTokenRef = useRef(props.getSessionToken);
  sessionTokenRef.current = props.getSessionToken;

  const { widgetOrigin, upstreamPrefix } = props;
  const client = useMemo(
    () =>
      new WidgetBridgeClient({
        widgetOrigin,
        publishableKeys: publishableKeysRef.current,
        upstreamPrefix,
        isBrowser,
        ...(sessionTokenRef.current ? { getSessionToken: sessionTokenRef.current } : {})
      }),
    // Only the wiring rebuilds the client. `publishableKeys` and `getSessionToken`
    // are pushed into the existing client below, because a new object or arrow on
    // each parent render must not tear down the iframe or churn hook identities.
    [widgetOrigin, upstreamPrefix, isBrowser, epoch]
  );

  // Runs before the connect effect so the first handshake reads current values.
  useEffect(() => {
    client.setPublishableKeys(props.publishableKeys);
    client.setSessionTokenHook(props.getSessionToken);
  });

  // Presence, not identity: a new inline arrow is the normal React shape and
  // must not reconnect, but gaining or losing the hook changes the iframe's
  // session mode, so the handshake below has to run again.
  const hasSessionHook = props.getSessionToken !== undefined;

  useEffect(() => {
    // StrictMode's simulated remount re-runs this effect with the client the
    // previous cleanup disposed. Replace it rather than use a dead one.
    if (client.isDisposed) {
      setEpoch((current) => current + 1);
      return;
    }
    return () => {
      client.dispose();
    };
  }, [client]);

  useEffect(() => {
    client.setIntegratorKey(integratorKey);
  }, [client, integratorKey]);

  useEffect(() => {
    client.setEnabled(enabled);
    if (!enabled || !isBrowser) {
      setReady(false);
      setError(null);
      return;
    }
    let active = true;
    setReady(false);
    setError(null);
    void client.connect().then(
      () => {
        if (active) setReady(true);
      },
      (cause: unknown) => {
        if (active) setError(toError(cause));
      }
    );
    return () => {
      active = false;
    };
  }, [client, enabled, integratorKey, isBrowser, hasSessionHook]);

  const connect = useCallback(() => {
    setError(null);
    void client.connect().then(
      () => setReady(true),
      (cause: unknown) => setError(toError(cause))
    );
  }, [client]);

  const disconnect = useCallback(() => {
    client.disconnect();
    setReady(false);
  }, [client]);

  // The call functions are memoized on the client alone, not inside the state
  // object, so a readiness change does not hand a host a new `fetchUrl` identity
  // and force it to reinstall a patched `window.fetch`.
  const fetch = useCallback((path: string, init?: WidgetBridgeFetchInit) => client.fetch(path, init), [client]);

  const fetchUrl = useCallback(
    (url: string, init?: WidgetBridgeFetchInit) => {
      if (!client.intercepts(url)) return null;
      const bridged = bridgeRequestUrl(url, upstreamPrefix);
      if (!bridged) return null;
      return client.fetch(bridged.path, withQuery(init, bridged.query));
    },
    [client, upstreamPrefix]
  );

  const value = useMemo<WidgetBridgeContextValue>(
    () => ({ ready, error, connect, disconnect, fetch, fetchUrl }),
    [ready, error, connect, disconnect, fetch, fetchUrl]
  );

  return createElement(WidgetBridgeContext.Provider, { value }, children);
}

/**
 * The bridge for the nearest {@link WidgetBridgeProvider}.
 * Throws outside a provider rather than returning a silent no-op, so a
 * misconfigured tree fails at the hook instead of at the first request.
 */
export function useWidgetBridge(): WidgetBridgeContextValue {
  const value = useContext(WidgetBridgeContext);
  if (!value) throw new Error("useWidgetBridge must be used inside a WidgetBridgeProvider.");
  return value;
}

/** One gateway call over the bridge, for a component that only needs that. */
export function useWidgetBridgeFetch(): (path: string, init?: WidgetBridgeFetchInit) => Promise<Response> {
  return useWidgetBridge().fetch;
}

/** Connect/disconnect plus the readiness the provider tracks. */
export function useWidgetBridgeConnection(): Pick<
  WidgetBridgeContextValue,
  "ready" | "error" | "connect" | "disconnect"
> {
  const { ready, error, connect, disconnect } = useWidgetBridge();
  return { ready, error, connect, disconnect };
}

/**
 * A `fetch` shaped function that bridges what the bridge owns and hands every
 * other URL to `fallback`. A host that swaps `window.fetch` for this gets
 * bridged calls and ordinary passthrough from one function.
 *
 * The default fallback is a module-level value on purpose: a default parameter
 * would be a new closure on every render, and the returned identity would churn
 * for a host that installs it once.
 */
export function useBridgedFetch(
  fallback: typeof fetch = passthroughFetch
): (input: string, init?: WidgetBridgeFetchInit) => Promise<Response> {
  const { fetchUrl } = useWidgetBridge();
  return useCallback(
    (input: string, init?: WidgetBridgeFetchInit) => fetchUrl(input, init) ?? fallback(input, init),
    [fetchUrl, fallback]
  );
}

/** Ordinary fetch, looked up at call time so a host that patches it still wins. */
const passthroughFetch: typeof fetch = (...args) => globalThis.fetch(...args);

/** Carries the URL's query onto the bridge init. A caller's explicit `query` wins. */
function withQuery(
  init: WidgetBridgeFetchInit | undefined,
  query: Readonly<Record<string, string | readonly string[]>> | undefined
): WidgetBridgeFetchInit | undefined {
  if (!query || init?.query) return init;
  return { ...init, query };
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error("Widget bridge connection failed.");
}
