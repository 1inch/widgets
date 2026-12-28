import { HttpParams, type HttpRequest } from "@angular/common/http";

import {
  bridgeFetchInit as coreBridgeFetchInit,
  type BridgeFormSerializer,
  type BridgeResponseType,
  type BridgedUrl,
  type WidgetBridgeFetchInit
} from "@1inch/widgets";

/** `HttpParams` is the only form body core cannot recognize on its own. */
const serializeHttpParams: BridgeFormSerializer = (body) => (body instanceof HttpParams ? body.toString() : null);

/**
 * Maps an HttpClient request onto the bridge fetch init.
 * Core owns the rules; this only supplies Angular's field names and the
 * `HttpParams` serializer.
 */
export function bridgeFetchInit(
  request: HttpRequest<unknown>,
  bridged: BridgedUrl,
  signal: AbortSignal
): WidgetBridgeFetchInit {
  return coreBridgeFetchInit(
    {
      method: request.method,
      responseType: request.responseType as BridgeResponseType,
      body: request.body,
      explicitContentType: request.headers.get("Content-Type"),
      locale: request.headers.get("x-locale"),
      ...(bridged.query ? { query: bridged.query } : {}),
      signal
    },
    serializeHttpParams
  );
}
