import { Elysia } from "elysia";
import { isIP } from "node:net";
import { hostname } from "node:os";

const device = hostname().toLowerCase();
const localHosts = new Set(["localhost", "nocturne-connector", "nocturne-connector.local", device, `${device}.local`]);

export function createHttpApp() {
  return new Elysia().onRequest(({ request }) => {
    const host = request.headers.get("host")?.toLowerCase();
    const url = host && URL.parse(`http://${host}`);
    if (!url || (host !== url.host && host !== `${url.hostname}:80`)) {
      return new Response("Invalid host", { status: 403 });
    }

    const name = url.hostname.replace(/^\[|\]$/g, "");
    if (!localHosts.has(name) && !isIP(name)) {
      return new Response("Unknown host", { status: 403 });
    }

    const origin = request.headers.get("origin");
    const read = request.method === "GET" || request.method === "HEAD";
    if (origin === null && read && !request.headers.has("upgrade")) return;
    if (origin !== url.origin) return new Response("Forbidden origin", { status: 403 });
  });
}
