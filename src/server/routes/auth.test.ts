import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "../services/auth-service";
import { SetupStateService } from "../services/setup-state-service";
import { createAuthRoutes } from "./auth";

function tokens(id: string) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = encode({ sub: id, exp: Math.floor(Date.now() / 1000) + 3600 });
  return {
    access_token: `${encode({ alg: "none" })}.${payload}.${encode({ fixture: true })}`,
    refresh_token: `refresh-${id}`,
  };
}

function pair(code: string) {
  return new Request("http://localhost/api/auth/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

for (const signOut of [false, true]) {
  test(`delayed redemption cannot undo a later ${signOut ? "sign-out" : "login"} across restarts`, async () => {
    const directory = mkdtempSync(join(tmpdir(), "connector-pair-"));
    const sessionPath = join(directory, "auth-session.json");
    const a = tokens("a");
    const b = tokens("b");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const redeem = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async (...[, init]: Parameters<typeof fetch>) => {
        const { code } = JSON.parse(String(init?.body));
        if (code === "AAAA-AAAA") {
          started.resolve();
          await release.promise;
          return Response.json(a);
        }
        if (code === "BBBB-BBBB") return Response.json(b);
        return Response.json({ error: "Invalid code" }, { status: 404 });
      },
      { preconnect: () => undefined },
    ));
    const baseFetch = Object.assign(
      async (...[url, init]: Parameters<typeof fetch>) => {
        if (String(url).includes("/logout")) return new Response(null, { status: 204 });
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth === `Bearer ${a.access_token}`) return Response.json({ id: "a" });
        if (auth === `Bearer ${b.access_token}`) return Response.json({ id: "b" });
        return Response.json({ message: "Unexpected session" }, { status: 401 });
      },
      { preconnect: () => undefined },
    );
    let service = new AuthService({ sessionPath, baseFetch });
    try {
      await service.initialize();
      const setup = new SetupStateService();
      spyOn(setup, "isComplete").mockReturnValue(true);
      const app = createAuthRoutes(service, setup);
      const observed: (string | null)[] = [];
      service.onAuthStateChange((user) => observed.push(user?.id ?? null));
      const late = app.handle(pair("AAAA-AAAA"));
      await started.promise;
      const second = await app.handle(pair("BBBB-BBBB"));
      expect(await second.json()).toMatchObject({ success: true, user: { id: "b" } });
      if (signOut) {
        const logout = await app.handle(new Request("http://localhost/api/auth/signout", { method: "POST" }));
        expect(await logout.json()).toEqual({ success: true });
      }
      release.resolve();
      const response = await late;
      const expected = signOut ? null : "b";
      const status = await app.handle(new Request("http://localhost/api/auth/status"));
      expect((await status.json()).user?.id ?? null).toBe(expected);
      expect((await service.client.auth.getSession()).data.session?.user.id ?? null).toBe(expected);
      expect(observed).toEqual(signOut ? ["b", null] : ["b"]);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: expect.any(String) });
      if (signOut) expect(existsSync(sessionPath)).toBeFalse();
      else expect(JSON.parse(readFileSync(sessionPath, "utf8"))).toEqual(b);
      service.destroy();
      service = new AuthService({ sessionPath, baseFetch });
      await service.initialize();
      expect(service.currentUser?.id ?? null).toBe(expected);
    } finally {
      release.resolve();
      redeem.mockRestore();
      service.destroy();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
