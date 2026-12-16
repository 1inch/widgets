import { InjectionToken } from "@angular/core";
import type { Observable } from "rxjs";

import type { WidgetBridgeOptions } from "@1inch/widgets";

/**
 * Runtime settings for the widget bridge in Angular.
 *
 * `publishableKeys` is data, not an enum: a new white-label is another entry.
 * `enabled$` and `integratorKey$` must replay their current value (for example a
 * `BehaviorSubject`) so the first request sees the active flag and integrator.
 * Everything except those two observables is the framework-free
 * {@link WidgetBridgeOptions} the other adapters take as well.
 */
export interface WidgetBridgeConfig extends WidgetBridgeOptions {
  /** Turns bridging on and off. The host owns the flag. */
  enabled$: Observable<boolean>;
  /** Names the active integrator. The value is a key of `publishableKeys`. */
  integratorKey$: Observable<string>;
}

export const WIDGET_BRIDGE_CONFIG = new InjectionToken<WidgetBridgeConfig>("WIDGET_BRIDGE_CONFIG");
