import { bridgeFetchInit } from "./widget-bridge-request";

const SIGNAL = new AbortController().signal;

describe("bridgeFetchInit headers", () => {
  it("carries a caller's x-locale into the outgoing request", () => {
    const init = bridgeFetchInit({ method: "GET", responseType: "json", body: null, locale: "de-DE", signal: SIGNAL });

    expect(init.headers).toEqual({ accept: "application/json, text/plain, */*", "x-locale": "de-DE" });
  });

  it("keeps x-locale beside an explicit content-type on a write", () => {
    const init = bridgeFetchInit({
      method: "POST",
      responseType: "json",
      body: { amount: 1 },
      locale: "pt-BR",
      signal: SIGNAL
    });

    expect(init.headers).toEqual({
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
      "x-locale": "pt-BR"
    });
  });

  it("sends no x-locale when the caller set none", () => {
    const init = bridgeFetchInit({ method: "GET", responseType: "json", body: null, signal: SIGNAL });

    expect(init.headers).toEqual({ accept: "application/json, text/plain, */*" });
  });

  it("sends no x-locale for an empty value rather than an empty header", () => {
    const init = bridgeFetchInit({ method: "GET", responseType: "json", body: null, locale: "", signal: SIGNAL });

    expect(init.headers).not.toHaveProperty("x-locale");
  });
});
