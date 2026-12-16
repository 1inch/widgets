import { isPlatformBrowser } from "@angular/common";
import {
  DestroyRef,
  Injectable,
  PLATFORM_ID,
  inject,
  makeEnvironmentProviders,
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
 * feeds the two observables into the client, and disposes on injector destroy.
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
    const enabledSub = this.config.enabled$.subscribe((enabled) => {
      this.client.setEnabled(enabled);
    });
    const keySub = this.config.integratorKey$.subscribe((key) => {
      this.client.setIntegratorKey(key);
    });
    this.destroyRef.onDestroy(() => {
      enabledSub.unsubscribe();
      keySub.unsubscribe();
      this.client.dispose();
    });
  }

  /** True when a browser request should be taken off the normal HttpClient chain. */
  intercepts(url: string): boolean {
    return this.client.intercepts(url);
  }

  fetch(path: string, init?: WidgetBridgeFetchInit): Promise<Response> {
    return this.client.fetch(path, init);
  }
}
