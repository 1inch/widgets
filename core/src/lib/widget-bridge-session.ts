/**
 * The bridge's session contract, framework-free.
 *
 * The iframe owns its DPoP key and the browser never holds a credential: this
 * hook only carries the public-key thumbprint out and the session token back.
 */

/** Proof-of-work the widget iframe can ask the session hook to solve. */
export interface WidgetBridgeSessionPow {
  epoch: number;
  nonce: string;
  difficulty: number;
}

/** What the iframe passes to {@link WidgetBridgeGetSessionToken}. */
export interface WidgetBridgeSessionRequest {
  dpopJkt: string;
  pow?: WidgetBridgeSessionPow;
  scopes?: readonly string[];
}

/**
 * Mints a widget session for an integrator that has its own backend.
 * The iframe owns the DPoP key; this hook only returns the session token.
 */
export type WidgetBridgeGetSessionToken = (request: WidgetBridgeSessionRequest) => Promise<string>;

/**
 * Everything the bridge needs that does not depend on a framework.
 *
 * `publishableKeys` is data, not an enum: a new white-label is another entry.
 * An adapter adds its own reactivity on top of these fields; it does not
 * redefine them.
 */
export interface WidgetBridgeOptions {
  /** Origin that serves `loader.js` and the hidden bridge iframe. */
  widgetOrigin: string;
  /** Integrator id to publishable key. Supplied by the host at runtime. */
  publishableKeys: Readonly<Record<string, string>>;
  /**
   * Absolute origin and path prefix to intercept, for example
   * `https://proxy.example.com/v2.0`.
   */
  upstreamPrefix: string;
  /**
   * When set, the bridge asks this hook for a session token.
   * Omit it for a no-backend integrator.
   */
  getSessionToken?: WidgetBridgeGetSessionToken;
}

/** Rejection text on the server. Both adapters answer the same way. */
export const WIDGET_BRIDGE_SSR_MESSAGE = "Widget bridge is unavailable during server rendering.";
