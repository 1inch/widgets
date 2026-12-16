import { bridgeRequestUrl } from "./widget-bridge-url";

describe("bridgeRequestUrl", () => {
  const prefix = "https://proxy.example/v2.0";

  it("returns the gateway path for a request under the prefix", () => {
    expect(bridgeRequestUrl(`${prefix}/swap/v6.0/1/quote`, prefix)).toEqual({
      path: "/swap/v6.0/1/quote",
      query: undefined
    });
  });

  it("matches the prefix root and maps it to the gateway root", () => {
    expect(bridgeRequestUrl(prefix, prefix)).toEqual({ path: "/", query: undefined });
    expect(bridgeRequestUrl(`${prefix}/`, prefix)).toEqual({ path: "/", query: undefined });
    expect(bridgeRequestUrl(`${prefix}/`, `${prefix}/`)).toEqual({ path: "/", query: undefined });
  });

  it("matches on a path boundary and not on a shared prefix", () => {
    expect(bridgeRequestUrl("https://proxy.example/v2.0-extra/swap", prefix)).toBeNull();
    expect(bridgeRequestUrl("https://proxy.example/swap", prefix)).toBeNull();
  });

  it("requires the same origin", () => {
    expect(bridgeRequestUrl("https://example.com/v2.0/swap", prefix)).toBeNull();
  });

  it("rejects a relative URL, because there is no origin to compare", () => {
    expect(bridgeRequestUrl("/swap", prefix)).toBeNull();
    expect(bridgeRequestUrl("nonsense", prefix)).toBeNull();
  });

  it("keeps a repeated query key as a list and a single key as a string", () => {
    const bridged = bridgeRequestUrl(`${prefix}/swap?src=1&src=56&dst=USDC&amount=1%2B2`, prefix);
    expect(bridged?.query).toEqual({ src: ["1", "56"], dst: "USDC", amount: "1+2" });
  });

  it("omits the query entirely when the URL has none", () => {
    expect(bridgeRequestUrl(`${prefix}/swap`, prefix)?.query).toBeUndefined();
  });

  it("treats a root prefix as matching every path on that origin", () => {
    expect(bridgeRequestUrl("https://proxy.example/anything/at/all", "https://proxy.example/")).toEqual({
      path: "/anything/at/all",
      query: undefined
    });
  });
});
