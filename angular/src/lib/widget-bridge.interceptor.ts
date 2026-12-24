import { HttpErrorResponse, HttpEventType, HttpHeaders, HttpResponse } from "@angular/common/http";
import type { HttpEvent, HttpInterceptorFn } from "@angular/common/http";
import { inject } from "@angular/core";
import { Observable } from "rxjs";

import { bridgeRequestUrl, readBridgeResponseBody, readBridgeTransportFailure } from "@1inch/widgets";
import type { BridgeResponseType } from "@1inch/widgets";

import { WIDGET_BRIDGE_CONFIG } from "./widget-bridge-config";
import { WidgetBridgeManagerService } from "./widget-bridge-manager.service";
import { bridgeFetchInit } from "./widget-bridge-request";

/**
 * Sends matching requests through the widget bridge and leaves every other
 * request on the normal HttpClient chain. Non-OK responses are `HttpErrorResponse`.
 * Transport failures use status 0. Unsubscribing aborts the in-flight bridge call.
 */
export const widgetBridgeInterceptor: HttpInterceptorFn = (request, next) => {
  const manager = inject(WidgetBridgeManagerService);
  const config = inject(WIDGET_BRIDGE_CONFIG);
  if (!manager.intercepts(request.urlWithParams)) return next(request);

  const bridged = bridgeRequestUrl(request.urlWithParams, config.upstreamPrefix);
  if (!bridged) return next(request);

  return new Observable<HttpEvent<unknown>>((observer) => {
    const controller = new AbortController();
    let active = true;

    const fail = (error: unknown): void => {
      if (!active) return;
      observer.error(error);
    };

    const deliver = async (response: Response): Promise<void> => {
      if (!active) return;
      const headers = new HttpHeaders(response.headers);
      const url = response.url || request.urlWithParams;
      try {
        const body = await readBridgeResponseBody(response, request.responseType as BridgeResponseType);
        if (!active) return;
        if (!response.ok) {
          fail(
            new HttpErrorResponse({
              error: body,
              headers,
              status: response.status,
              statusText: response.statusText,
              url
            })
          );
          return;
        }
        observer.next(
          new HttpResponse({ body, headers, status: response.status, statusText: response.statusText, url })
        );
        observer.complete();
      } catch (error) {
        fail(
          new HttpErrorResponse({
            error,
            headers,
            status: response.status,
            statusText: response.statusText,
            url
          })
        );
      }
    };

    try {
      const init = bridgeFetchInit(request, bridged, controller.signal);
      observer.next({ type: HttpEventType.Sent });
      void manager.fetch(bridged.path, init).then(
        (response) => {
          void deliver(response);
        },
        (error: unknown) => {
          fail(bridgeHttpError(request, error));
        }
      );
    } catch (error) {
      fail(bridgeHttpError(request, error));
    }

    return () => {
      active = false;
      controller.abort();
    };
  });
};

function bridgeHttpError(request: Parameters<HttpInterceptorFn>[0], error: unknown): HttpErrorResponse {
  const failure = readBridgeTransportFailure(error);
  const headers = transportHeaders(failure.headers);
  return new HttpErrorResponse({
    error,
    status: failure.status,
    statusText: failure.statusText,
    url: request.urlWithParams,
    headers
  });
}

function transportHeaders(headers: unknown): HttpHeaders | undefined {
  if (headers instanceof HttpHeaders) return headers;
  const values = headerRecord(headers);
  return Object.keys(values).length > 0 ? new HttpHeaders(values) : undefined;
}

function headerRecord(headers: unknown): Record<string, string> {
  const values: Record<string, string> = {};
  if (typeof headers !== "object" || headers === null) return values;
  const source = headers as {
    forEach?: (visit: (value: string, name: string) => void) => void;
    get?: (name: string) => unknown;
  };
  if (typeof source.forEach === "function") {
    source.forEach((value, name) => {
      if (typeof name === "string" && typeof value === "string" && value.length > 0) values[name] = value;
    });
  }
  if (Object.keys(values).length === 0 && typeof source.get === "function") {
    for (const name of ["retry-after", "x-widget-limit-bucket", "content-type", "x-widget-error", "x-request-id"]) {
      const value = source.get(name);
      if (typeof value === "string" && value.length > 0) values[name] = value;
    }
  }
  if (Object.keys(values).length === 0) {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 0) values[name] = value;
    }
  }
  return values;
}
