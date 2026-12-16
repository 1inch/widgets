import { InjectionToken, type Signal } from "@angular/core";

import type { WidgetBridgeOptions } from "@1inch/widgets";

/**
 * Runtime settings for the widget bridge in Angular.
 *
 * `publishableKeys` is data, not an enum: a new white-label is another entry.
 * `enabled` and `integratorKey` are signals the host owns. The bridge reads the
 * current value before it sends, so the first request sees the active flag and
 * integrator. On the server, pass a constant signal such as `signal(false)` and
 * `signal("general")`. The service takes those signals as they are: it does not
 * call a factory, and it does not read them while rendering on the server.
 * Everything except those two signals is the framework-free
 * {@link WidgetBridgeOptions} the other adapters take as well.
 */
export interface WidgetBridgeConfig extends WidgetBridgeOptions {
  /** Turns bridging on and off. The host owns the signal. */
  enabled: Signal<boolean>;
  /** Names the active integrator. The value is a key of `publishableKeys`. */
  integratorKey: Signal<string>;
}

export const WIDGET_BRIDGE_CONFIG = new InjectionToken<WidgetBridgeConfig>("WIDGET_BRIDGE_CONFIG");
