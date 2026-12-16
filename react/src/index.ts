/**
 * React adapter for the 1inch Business widget bridge.
 *
 * The provider and hooks are the framework half only: the connection lifecycle
 * is `@1inch/widgets/core`, shared with the Angular adapter.
 */

export {
  WidgetBridgeProvider,
  useBridgedFetch,
  useWidgetBridge,
  useWidgetBridgeConnection,
  useWidgetBridgeFetch,
  type WidgetBridgeContextValue,
  type WidgetBridgeProviderProps
} from "./lib/widget-bridge";
