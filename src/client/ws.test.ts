import { afterEach, expect, test } from "bun:test";

const originalSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (originalSocket) Object.defineProperty(globalThis, "WebSocket", originalSocket);
  else Reflect.deleteProperty(globalThis, "WebSocket");
  if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
  else Reflect.deleteProperty(globalThis, "location");
});

test("a failing event subscriber cannot prevent later subscribers receiving the message", async () => {
  const observed: { socket?: TestSocket } = {};
  class TestSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onmessage?: (event: { data: string }) => void;
    constructor() { observed.socket = this; }
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: TestSocket });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { protocol: "http:", host: "localhost" } });
  const { connectWebSocket, subscribe, subscribeAll } = await import("./ws");
  const values: unknown[] = [];
  cleanups.push(subscribe("fixture", () => { throw new Error("Broken subscriber"); }));
  cleanups.push(subscribe("fixture", (value) => values.push(value)));
  cleanups.push(subscribeAll((topic, value) => values.push({ topic, value })));
  connectWebSocket();
  const activeSocket = observed.socket;
  cleanups.push(() => { if (observed.socket) observed.socket.readyState = 3; });
  expect(activeSocket).toBeDefined();
  activeSocket?.onmessage?.({ data: JSON.stringify({ type: "event", topic: "fixture", data: 42 }) });
  expect(values).toEqual([42, { topic: "fixture", value: 42 }]);
});

test("a restored websocket invalidates page data once after missing events", async () => {
  const sockets: TestSocket[] = [];
  class TestSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onopen?: () => void;
    onclose?: () => void;
    constructor() { sockets.push(this); }
  }
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: TestSocket });
  Object.defineProperty(globalThis, "location", { configurable: true, value: { protocol: "http:", host: "localhost" } });
  const { connectWebSocket, subscribe } = await import("./ws");
  let refreshes = 0;
  cleanups.push(subscribe("ws.reconnected", () => { refreshes++; }));
  connectWebSocket();
  sockets[0].onopen?.();
  expect(refreshes).toBe(0);
  sockets[0].readyState = 3;
  sockets[0].onclose?.();
  connectWebSocket();
  sockets[1].onopen?.();
  sockets[1].readyState = 3;
  expect(refreshes).toBe(1);
});
