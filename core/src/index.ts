/**
 * Framework-free widget bridge core.
 *
 * Everything here is plain TypeScript with no framework import: the bridge
 * protocol, the fetch wrapper, URL building, request shaping and the connection
 * lifecycle. An adapter (`@1inch/widgets/angular`, `@1inch/widgets/react`)
 * adds its own reactivity and DI on top; nothing in this entry point knows what
 * a framework is.
 */

export {
  WIDGET_BRIDGE_SSR_MESSAGE,
  type WidgetBridgeGetSessionToken,
  type WidgetBridgeOptions,
  type WidgetBridgeSessionPow,
  type WidgetBridgeSessionRequest
} from "./lib/widget-bridge-session";

export {
  WIDGET_BRIDGE_METHODS,
  isBridgeMethod,
  isGatewayPath,
  normalizeFetchInit,
  type WidgetBridgeFetchInit,
  type WidgetBridgeMethod,
  type WidgetBridgeQueryValue
} from "./lib/widget-bridge-fetch";

export { bridgeRequestUrl, type BridgedUrl } from "./lib/widget-bridge-url";

export {
  ACCEPT_BY_RESPONSE_TYPE,
  BRIDGE_ALLOWED_REQUEST_HEADERS,
  FORM_CONTENT_TYPE,
  JSON_CONTENT_TYPE,
  TEXT_CONTENT_TYPE,
  WidgetBridgeRequestError,
  bridgeFetchInit,
  bridgeRequestBody,
  readBridgeResponseBody,
  readBridgeTransportFailure,
  sanitizeBridgeHeaders,
  type BridgeBody,
  type BridgeFormSerializer,
  type BridgeRequestShape,
  type BridgeResponseType,
  type BridgeTransportFailure
} from "./lib/widget-bridge-request";

export { WidgetBridgeClient, type WidgetBridgeClientOptions } from "./lib/widget-bridge-client";

export {
  BRIDGE_REPLAY_RULES,
  DEFAULT_RETRY_POLICY,
  InflightCoalescer,
  LIMIT_BUCKET_HEADER,
  RETRY_AFTER_HEADER,
  WIDGET_LIMIT_BUCKETS,
  WidgetBridgeNonRetryableError,
  WidgetBridgeRateLimitError,
  backoffDelay,
  bridgeReplay,
  bridgeRequestKey,
  defaultReplay,
  isRetryableStatus,
  nextDelay,
  parseRetryAfter,
  readLimitBucket,
  readRefusalCode,
  type BridgeReplay,
  type BridgeReplayRule,
  type WidgetBridgeRetryPolicy,
  type WidgetLimitBucket
} from "./lib/widget-bridge-retry";
