import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { createHttpApp } from "./http-app";

describe("Connector origin policy", () => {
  let writes = 0;
  const app = createHttpApp()
    .get("/api/status", () => "status")
    .post("/api/change", () => ++writes)
    .ws("/ws", { message() {} });

  function request(host: string, origin: string | null, method: "GET" | "POST" | "WS") {
    const headers = new Headers({ host });
    if (origin !== null) headers.set("origin", origin);
    if (method === "WS") headers.set("upgrade", "websocket");
    const path = method === "WS" ? "/ws" : method === "GET" ? "/api/status" : "/api/change";
    return app.handle(new Request(`http://${host}${path}`, {
      method: method === "WS" ? "GET" : method, headers,
    }));
  }

  test("foreign reads and simple posts are rejected before dispatch", async () => {
    const before = writes;
    for (const origin of ["http://foreign.test", "null", "http://localhost:3333", "https://localhost", null]) {
      const response = await request("localhost", origin, "POST");
      expect(response.status).toBe(403);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(writes).toBe(before);
    expect((await request("localhost", "http://foreign.test", "GET")).status).toBe(403);
  });

  test("rejects foreign or absent origins on websocket upgrades", async () => {
    for (const origin of ["http://foreign.test", "null", null]) {
      expect((await request("localhost", origin, "WS")).status).toBe(403);
    }
  });

  test("a matching origin cannot authorize a foreign host", async () => {
    for (const method of ["GET", "POST", "WS"] as const) {
      expect((await request("remote.test", "http://remote.test", method)).status).toBe(403);
    }
    expect((await request("remote.test", null, "GET")).status).toBe(403);
  });

  test("accepts the Pi, LAN, desktop and dev server origins", async () => {
    for (const host of ["192.168.0.9", "127.0.0.1:54221", "[::1]:5173", "localhost:5173",
      hostname().toLowerCase(), "nocturne-connector.local"]) {
      expect((await request(host, null, "GET")).status).toBe(200);
      expect((await request(host, `http://${host}`, "POST")).status).toBe(200);
    }
  });
});
