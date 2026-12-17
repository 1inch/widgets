import { isPlatformBrowser } from "@angular/common";
import {
  DestroyRef,
  Injectable,
  PLATFORM_ID,
  effect,
  inject,
  makeEnvironmentProviders,
  untracked,
  type EnvironmentProviders
} from "@angular/core";

import { WidgetBridgeClient } from "@1inch/widgets";
import type { WidgetBridgeFetchInit } from "@1inch/widgets";

import { WIDGET_BRIDGE_CONFIG, type WidgetBridgeConfig } from "./widget-bridge-config";

/**
 * Registers the bridge config and {@link WidgetBridgeManagerService}.
 * Call this in the same injector as `provideHttpClient`, then add
 * `widgetBridgeInterceptor` after any GET dedupe and before interceptors that
 * attach upstream credentials.
 */
export function provideWidgetBridge(config: WidgetBridgeConfig): EnvironmentProviders {
  return makeEnvironmentProviders([{ provide: WIDGET_BRIDGE_CONFIG, useValue: config }, WidgetBridgeManagerService]);
}

/**
 * Angular adapter over the framework-free {@link WidgetBridgeClient}.
 *
 * This service owns only the Angular half: it injects the config and platform,
 * feeds the two signals into the client, and disposes on injector destroy.
 * Every request reads the signals first. An `effect` applies a later change
 * while nothing is in flight: turning the bridge off drops an open connection,
 * and a new integrator key reconnects.
 * The connection lifecycle itself lives in `@1inch/widgets/core`, so React and
 * any later adapter share one implementation rather than a copy.
 *
 * The loader script is injected from `widgetOrigin`; this package does not
 * bundle it. Server rendering never reads `window` or `document`.
 *
 * `fetch` is the entry point for callers that do not use HttpClient.
 */
@Injectable()
export class WidgetBridgeManagerService {
  private readonly config = inject(WIDGET_BRIDGE_CONFIG);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly destroyRef = inject(DestroyRef);
  private readonly isBrowser = isPlatformBrowser(this.platformId);
  private readonly client = new WidgetBridgeClient({
    widgetOrigin: this.config.widgetOrigin,
    publishableKeys: this.config.publishableKeys,
    upstreamPrefix: this.config.upstreamPrefix,
    isBrowser: this.isBrowser,
    ...(this.config.getSessionToken ? { getSessionToken: this.config.getSessionToken } : {})
  });

  constructor() {
    if (!this.isBrowser) return;
    // effect() does not run until a later flush. connect() throws while the
    // client is still disabled, so the current values are applied in this turn.
    this.push();
    effect(() => {
      this.push();
    });
    this.destroyRef.onDestroy(() => {
      this.client.dispose();
    });
  }

  /** True when a browser request should be taken off the normal HttpClient chain. */
  intercepts(url: string): boolean {
    this.pushUntracked();
    return this.client.intercepts(url);
  }

  fetch(path: string, init?: WidgetBridgeFetchInit): Promise<Response> {
    this.pushUntracked();
    return this.client.fetch(path, init);
  }

  /** Copies the host signals into the client. Enabled first, then the integrator. */
  private push(): void {
    this.client.setEnabled(this.config.enabled());
    this.client.setIntegratorKey(this.config.integratorKey());
    // Read on every push rather than only in the constructor, so a host whose
    // `getSessionToken` is a getter over its own state hands the bridge the
    // current closure. The client turns that into a reconnect only when the
    // hook appears or disappears; a replacement reaches the open iframe as is.
    this.client.setSessionTokenHook(this.config.getSessionToken);
  }

  /**
   * The correctness path. {@link push} from the effect only reacts while nothing
   * is in flight, and that effect's first run is deferred, so a request reads
   * the signals here instead of waiting for it. The read stays untracked so the
   * caller's own effect does not subscribe to them.
   */
  private pushUntracked(): void {
    if (!this.isBrowser) return;
    untracked(() => {
      this.push();
    });
  }
}
