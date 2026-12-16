import { HttpClient, provideHttpClient, withInterceptors } from "@angular/common/http";
import { HttpTestingController, provideHttpClientTesting } from "@angular/common/http/testing";
import { PLATFORM_ID, computed, destroyPlatform } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { BrowserTestingModule, platformBrowserTesting } from "@angular/platform-browser/testing";
import { firstValueFrom } from "rxjs";

import {
  WidgetBridgeManagerService,
  provideWidgetBridge,
  widgetBridgeInterceptor,
  type WidgetBridgeConfig
} from "../index";

const ORIGIN = "https://widget.business.1inch.com";
const PREFIX = "https://proxy-app.1inch.com/v2.0";

/**
 * `PLATFORM_ID` lives on the platform injector, so a testing-module provider
 * cannot replace it. These tests boot the browser test platform with the
 * server id, which is what Angular uses while rendering on the server.
 */
describe("widget bridge during server rendering", () => {
  beforeAll(() => {
    TestBed.resetTestEnvironment();
    destroyPlatform();
    TestBed.initTestEnvironment(
      BrowserTestingModule,
      platformBrowserTesting([{ provide: PLATFORM_ID, useValue: "server" }]),
      { teardown: { destroyAfterEach: true } }
    );
  });

  afterAll(() => {
    TestBed.resetTestEnvironment();
    destroyPlatform();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  function bridgeConfig(): { value: WidgetBridgeConfig; reads: { enabled: number; key: number } } {
    const reads = { enabled: 0, key: 0 };
    const value: WidgetBridgeConfig = {
      widgetOrigin: ORIGIN,
      publishableKeys: { general: "pk_general" },
      upstreamPrefix: PREFIX,
      enabled: computed(() => {
        reads.enabled += 1;
        return true;
      }),
      integratorKey: computed(() => {
        reads.key += 1;
        return "general";
      })
    };
    return { value, reads };
  }

  it("does not read host signals or touch the document from the manager", async () => {
    const create = jest.spyOn(document, "createElement");
    const { value, reads } = bridgeConfig();
    TestBed.configureTestingModule({ providers: [provideWidgetBridge(value)] });
    const service = TestBed.inject(WidgetBridgeManagerService);

    expect(TestBed.inject(PLATFORM_ID)).toBe("server");
    await expect(service.fetch("/swap")).rejects.toThrow(/server rendering/);
    expect(reads).toEqual({ enabled: 0, key: 0 });
    expect(service.intercepts(`${PREFIX}/swap`)).toBe(false);
    expect(create.mock.calls.filter(([tag]) => tag === "script")).toEqual([]);
  });

  it("leaves matching requests on the normal client", async () => {
    const create = jest.spyOn(document, "createElement");
    const { value, reads } = bridgeConfig();
    TestBed.configureTestingModule({
      providers: [
        provideWidgetBridge(value),
        provideHttpClient(withInterceptors([widgetBridgeInterceptor])),
        provideHttpClientTesting()
      ]
    });
    const http = TestBed.inject(HttpClient);
    const httpMock = TestBed.inject(HttpTestingController);
    const url = `${PREFIX}/swap`;
    const pending = firstValueFrom(http.get(url));
    const request = httpMock.expectOne(url);

    expect(reads).toEqual({ enabled: 0, key: 0 });
    request.flush({ via: "server" });
    await expect(pending).resolves.toEqual({ via: "server" });
    httpMock.verify();
    expect(create.mock.calls.filter(([tag]) => tag === "script")).toEqual([]);
  });
});
