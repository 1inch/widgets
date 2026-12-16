import { isPlatformBrowser } from "@angular/common";
import {
  DestroyRef,
  Injectable,
  PLATFORM_ID,
  inject,
  makeEnvironmentProviders,
  untracked,
  type EnvironmentProviders
} from "@angular/core";
import { createWatch } from "@angular/core/primitives/signals";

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
    // `effect()` flushes on the render scheduler. A key change during a call has
    // to land before that call's fetch promise resolves, which is a microtask,
    // so this watch runs on the microtask queue instead. `run` cannot be called
    // from inside the signal write that schedules it.
    const watch = createWatch(
      () => {
        this.push();
      },
      (scheduled) => {
        queueMicrotask(() => scheduled.run());
      },
      // Same policy as effect(): a signal write while the watch runs must not throw.
      true
    );
    watch.run();
    this.destroyRef.onDestroy(() => {
      watch.destroy();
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
  }

  /**
   * Same copy as {@link push}, outside any reactive context. A request in the
   * same turn as a signal write reads the new value here, without waiting for
   * the microtask watch, and without subscribing the caller's effect to it.
   */
  private pushUntracked(): void {
    if (!this.isBrowser) return;
    untracked(() => {
      this.push();
    });
  }
}
