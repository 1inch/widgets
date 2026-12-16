export { WIDGET_BRIDGE_CONFIG } from "./lib/widget-bridge-config";
export { provideWidgetBridge, WidgetBridgeManagerService } from "./lib/widget-bridge-manager.service";
export type { WidgetBridgeConfig } from "./lib/widget-bridge-config";

export { widgetBridgeInterceptor } from "./lib/widget-bridge.interceptor";

/**
 * The framework-free types stay reachable from the Angular entry point, so an
 * existing Angular host keeps one import for everything it already used.
 */
export type {
  WidgetBridgeFetchInit,
  WidgetBridgeGetSessionToken,
  WidgetBridgeMethod,
  WidgetBridgeOptions,
  WidgetBridgeQueryValue,
  WidgetBridgeSessionPow,
  WidgetBridgeSessionRequest
} from "@1inch/widgets";
