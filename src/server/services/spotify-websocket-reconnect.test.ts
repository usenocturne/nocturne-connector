import { afterEach, describe, expect, test } from "bun:test";
import { SpotifyService } from "./spotify-service";
import { SpotifyDatabaseStorage } from "./spotify-database";
import { SpotifyWebSocketService } from "./spotify-websocket";

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.closed = true;
  }
}

afterEach(() => {
  globalThis.WebSocket = originalWebSocket;
  globalThis.fetch = originalFetch;
  FakeWebSocket.instances = [];
});

describe("Spotify dealer reconnect", () => {
  test("a late close from the replaced socket does not tear down the new one", async () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({ "dealer-g2": ["dealer.example:443"], spclient: ["spclient.example:443"] }),
      { preconnect: (_url: string | URL) => undefined },
    );
    const spotify = {
      getValidAccessToken: async () => "access-token",
      setSpclientEndpoint: () => undefined,
    } as unknown as SpotifyService;
    const errors: Error[] = [];
    const service = new SpotifyWebSocketService(spotify);
    service.setDelegate({
      onPlayerEvent: () => undefined,
      onConnectionStateChange: () => undefined,
      onError: (error) => errors.push(error),
    });

    await service.connect();
    const first = FakeWebSocket.instances[0];
    first.onopen?.();

    await service.reconnect();
    const second = FakeWebSocket.instances[1];
    second.onopen?.();
    expect(service.isConnected).toBeTrue();

    await new Promise((resolve) => setTimeout(resolve, 150));
    first.onclose?.();

    expect(service.isConnected).toBeTrue();
    expect(errors).toHaveLength(0);
    expect(second.closed).toBeFalse();
    service.disconnect();
  });
});

test("a failed initial dealer lookup retries and a failed health reconnect retries too", async () => {
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket });
  let lookups = 0;
  globalThis.fetch = Object.assign(async () => {
    if (++lookups === 1) throw new Error("offline");
    return Response.json({ dealer: ["dealer.example:443"], spclient: ["spclient.example:443"] });
  }, { preconnect: (_url: string | URL) => undefined });
  let attempts = 0;
  const spotify = new SpotifyService(new SpotifyDatabaseStorage(), () => "user", undefined, false);
  spotify.getValidAccessToken = async () => {
    if (++attempts === 2) throw new Error("temporarily offline");
    return "fixture";
  };
  const service = new SpotifyWebSocketService(spotify);
  service["reconnectBaseDelay"] = 5;
  try {
    await expect(service.connect()).rejects.toThrow("offline");
    await Bun.sleep(30);
    expect(FakeWebSocket.instances).toHaveLength(1);
    FakeWebSocket.instances[0].onopen?.();
    await expect(service.reconnect()).rejects.toThrow("temporarily offline");
    await Bun.sleep(30);
    expect(FakeWebSocket.instances).toHaveLength(2);
  } finally {
    service.disconnect();
  }
});
