import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { AuthChangeEvent, Session, User } from "@supabase/supabase-js";
import { AuthService, type SessionProtector } from "./auth-service";

interface FakeAuthError {
  message: string;
  status?: number;
  code?: string;
  name?: string;
}

type SessionResult = {
  data: { session: Session | null };
  error: FakeAuthError | null;
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | null = null;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return {
    promise,
    resolve: (value) => {
      if (!resolve) throw new Error("Deferred resolver is unavailable");
      resolve(value);
    },
  };
}

class FakeAuthClient {
  private listener: ((event: AuthChangeEvent, session: Session | null) => void) | null = null;
  readonly sessionResults: (SessionResult | Promise<SessionResult>)[] = [];
  readonly setSessionCalls: { access_token: string; refresh_token: string }[] = [];
  signOutScope: string | null = null;
  signOutEvent: { event: AuthChangeEvent; session: Session | null } = {
    event: "SIGNED_OUT",
    session: null,
  };

  onAuthStateChange(
    callback: (event: AuthChangeEvent, session: Session | null) => void
  ): { data: { subscription: { unsubscribe: () => void } } } {
    this.listener = callback;
    return {
      data: {
        subscription: {
          unsubscribe: () => {
            this.listener = null;
          },
        },
      },
    };
  }

  async setSession(tokens: {
    access_token: string;
    refresh_token: string;
  }): Promise<SessionResult> {
    this.setSessionCalls.push(tokens);
    const result = this.sessionResults.shift();
    if (!result) throw new Error("No fake session result queued");
    return await result;
  }

  async signOut(options?: {
    scope?: "global" | "local" | "others";
  }): Promise<{ error: FakeAuthError | null }> {
    this.signOutScope = options?.scope ?? null;
    this.emit(this.signOutEvent.event, this.signOutEvent.session);
    return { error: null };
  }

  emit(event: AuthChangeEvent, session: Session | null): void {
    this.listener?.(event, session);
  }
}

class FakeSessionProtector implements SessionProtector {
  async protect(value: string): Promise<string> {
    return Buffer.from(value, "utf8").toString("base64");
  }

  async unprotect(value: string): Promise<string> {
    return Buffer.from(value, "base64").toString("utf8");
  }
}

const services: AuthService[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) service.destroy();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

async function sessionPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "nocturne-auth-test-"));
  temporaryDirectories.push(directory);
  return join(directory, "auth-session.json");
}

function user(id = "user-1"): User {
  return {
    id,
    aud: "authenticated",
    role: "authenticated",
    email: `${id}@example.com`,
    app_metadata: {},
    user_metadata: {},
    created_at: "2026-01-01T00:00:00.000Z",
  };
}

function session(accessToken: string, refreshToken: string, sessionUser = user()): Session {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: "bearer",
    user: sessionUser,
  };
}

function jwt(expiresAt: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({
    sub: "user-1",
    aud: "authenticated",
    exp: expiresAt,
  })}.${encode({ signature: true })}`;
}

function success(result: Session): SessionResult {
  return { data: { session: result }, error: null };
}

function failure(message: string, status: number, code?: string): SessionResult {
  const error = Object.assign(new Error(message), { status, code, name: "AuthApiError" });
  return { data: { session: null }, error };
}

function createService(authClient: FakeAuthClient, path: string): AuthService {
  const service = new AuthService({
    authClient,
    sessionPath: path,
    restoreRetryBaseDelayMs: 1,
  });
  services.push(service);
  return service;
}

function holdFirstWrite(authClient: FakeAuthClient, path: string) {
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  const service = new AuthService({
    authClient,
    sessionPath: path,
    async persistSessionFile(target, data) {
      if (first) {
        first = false;
        writing.resolve();
        await release.promise;
      }
      writeFileSync(target, data);
    },
  });
  services.push(service);
  return { service, writing: writing.promise, release };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for auth state");
    await Bun.sleep(1);
  }
}

describe("AuthService", () => {
  test("wires retryable refresh responses into the production Supabase client", async () => {
    const path = await sessionPath();
    let requestCount = 0;
    const rotatedAccessToken = jwt(Math.floor(Date.now() / 1000) + 3600);
    const fetcher = Object.assign(
      async (): Promise<Response> => {
        requestCount++;
        if (requestCount === 1) {
          return new Response(JSON.stringify({ error: "temporary failure" }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            access_token: rotatedAccessToken,
            refresh_token: "rotated-refresh-token",
            expires_in: 3600,
            token_type: "bearer",
            user: user(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
      { preconnect: (_url: string | URL) => undefined }
    );
    const service = new AuthService({ baseFetch: fetcher, sessionPath: path });
    services.push(service);

    const result = await service.setSessionFromTokens(
      jwt(Math.floor(Date.now() / 1000) - 60),
      "initial-refresh-token"
    );

    expect(result.error).toBeNull();
    expect(requestCount).toBe(2);
    expect(JSON.parse(readFileSync(path, "utf-8")).refresh_token).toBe(
      "rotated-refresh-token"
    );
    await Bun.sleep(1);
  });

  test("persists rotated tokens atomically with owner-only permissions", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));

    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));

    await waitFor(() => JSON.parse(readFileSync(path, "utf-8")).refresh_token === "refresh-2");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(path, "..")).filter((name) => name.startsWith("auth-session.json.tmp."))).toEqual([]);
  });

  test("stores and restores protected sessions through the platform protector", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const protector = new FakeSessionProtector();
    const service = new AuthService({
      authClient,
      sessionPath: path,
      sessionProtector: protector,
    });
    services.push(service);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));

    await service.setSessionFromTokens("pair-access", "pair-refresh");
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    expect(typeof persisted.protected_data).toBe("string");
    expect(persisted.access_token).toBeUndefined();

    service.destroy();
    const restoredClient = new FakeAuthClient();
    const restored = new AuthService({
      authClient: restoredClient,
      sessionPath: path,
      sessionProtector: protector,
    });
    services.push(restored);
    restoredClient.sessionResults.push(success(session("access-2", "refresh-2")));
    await restored.initialize();
    expect(restoredClient.setSessionCalls[0]).toEqual({
      access_token: "access-1",
      refresh_token: "refresh-1",
    });
  });

  test("retains identity and retries after an unexpected runtime sign-out", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    const recovery = deferred<SessionResult>();
    authClient.sessionResults.push(success(session("access-1", "refresh-1")), recovery.promise);
    const observedUsers: (string | null)[] = [];
    service.onAuthStateChange((currentUser) => observedUsers.push(currentUser?.id ?? null));

    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.emit("SIGNED_OUT", null);

    await waitFor(() => authClient.setSessionCalls.length === 2);
    expect(service.getStatus().authenticated).toBeTrue();
    expect(observedUsers).not.toContain(null);
    recovery.resolve(success(session("access-2", "refresh-2")));
    await waitFor(() => JSON.parse(readFileSync(path, "utf-8")).refresh_token === "refresh-2");
    expect(JSON.parse(readFileSync(path, "utf-8")).refresh_token).toBe("refresh-2");
    expect(observedUsers).not.toContain(null);
  });

  test("retries persistence after a rotated token write fails", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    let writeCount = 0;
    const service = new AuthService({
      authClient,
      sessionPath: path,
      restoreRetryBaseDelayMs: 1,
      persistSessionFile: (target, data) => {
        writeCount++;
        if (writeCount === 2) throw new Error("temporary disk error");
        writeFileSync(target, data, { mode: 0o600 });
      },
    });
    services.push(service);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");

    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));

    await waitFor(() => writeCount === 3);
    expect(JSON.parse(readFileSync(path, "utf-8")).refresh_token).toBe("refresh-2");
  });

  test("fails pairing when the new session cannot be persisted", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = new AuthService({
      authClient,
      sessionPath: path,
      persistSessionFile: () => {
        throw new Error("read-only data partition");
      },
    });
    services.push(service);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));

    const result = await service.setSessionFromTokens("pair-access", "pair-refresh");

    expect(result.error).toBe("Unable to persist the connector session");
    expect(service.getStatus().authenticated).toBeFalse();
    expect(authClient.signOutScope).toBe("local");
  });

  test.each(["login", "sign-out"])("late session validation cannot undo a newer %s", async (action) => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    const validation = deferred<SessionResult>();
    authClient.sessionResults.push(validation.promise);

    const pending = service.setSessionFromTokens("access-a", "refresh-a");
    await waitFor(() => authClient.setSessionCalls.length === 1);
    if (action === "sign-out") {
      await service.signOut();
    } else {
      authClient.sessionResults.push(success(session("access-b", "refresh-b", user("b"))));
      await service.setSessionFromTokens("access-b", "refresh-b");
    }
    validation.resolve(success(session("access-a", "refresh-a", user("a"))));

    expect((await pending).error).not.toBeNull();
    expect(service.currentUser?.id ?? null).toBe(action === "sign-out" ? null : "b");
    if (action === "sign-out") expect(existsSync(path)).toBeFalse();
    else expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("refresh-b");
  });

  test("a new login survives an earlier sign-out that is still draining", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    const signingOut = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    authClient.signOut = async () => {
      signingOut.resolve();
      await release.promise;
      return { error: null };
    };
    authClient.sessionResults.push(
      success(session("access-a", "refresh-a", user("a"))),
      success(session("access-b", "refresh-b", user("b"))),
    );
    await service.setSessionFromTokens("access-a", "refresh-a");
    const logout = service.signOut();
    await signingOut.promise;
    const login = service.setSessionFromTokens("access-b", "refresh-b");
    release.resolve();
    await Promise.all([logout, login]);

    expect(service.currentUser?.id).toBe("b");
    expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("refresh-b");
  });

  test("a superseded protected write cannot sign out a newer login", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const protector = new FakeSessionProtector();
    const protecting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = new AuthService({
      authClient,
      sessionPath: path,
      sessionProtector: {
        unprotect: (value) => protector.unprotect(value),
        async protect(value) {
          protecting.resolve();
          await release.promise;
          return protector.protect(value);
        },
      },
    });
    services.push(service);
    const users: (string | null)[] = [];
    service.onAuthStateChange((current) => users.push(current?.id ?? null));
    authClient.sessionResults.push(
      success(session("access-a", "refresh-a", user("a"))),
      success(session("access-b", "refresh-b", user("b"))),
    );
    const first = service.setSessionFromTokens("access-a", "refresh-a");
    await protecting.promise;
    const second = service.setSessionFromTokens("access-b", "refresh-b");
    await waitFor(() => authClient.setSessionCalls.length === 2);
    release.resolve();
    const [a, b] = await Promise.all([first, second]);

    expect(b.user?.id).toBe("b");
    expect(a.error).not.toBeNull();
    expect(authClient.signOutScope).toBeNull();
    expect(users).toEqual(["b"]);
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    const saved = JSON.parse(await protector.unprotect(persisted.protected_data));
    expect(saved.refresh_token).toBe("refresh-b");
  });

  test("a sign-out drains an in-flight pairing write without reporting a successful login", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const { service, writing, release } = holdFirstWrite(authClient, path);
    authClient.sessionResults.push(success(session("access-a", "refresh-a")));
    const first = service.setSessionFromTokens("access-a", "refresh-a");
    await writing;
    const logout = service.signOut();
    release.resolve();
    await logout;
    expect((await first).error).not.toBeNull();
    expect(service.currentUser).toBeNull();
    expect(existsSync(path)).toBeFalse();
  });

  test("cleanup for a failed write does not cancel a newer code awaiting redemption", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const { service, writing, release } = holdFirstWrite(authClient, path);
    authClient.sessionResults.push(
      success(session("access-a", "refresh-a", user("a"))),
      success(session("access-b", "refresh-b", user("b"))),
    );
    const first = service.setSessionFromTokens("access-a", "refresh-a");
    await writing;
    const attempt = service.beginPairing();
    release.reject(new Error("Temporary storage failure"));
    expect((await first).error).not.toBeNull();
    const second = await service.setSessionFromTokens("access-b", "refresh-b", attempt);
    expect(second.user?.id).toBe("b");
    expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("refresh-b");
  });

  test("a late token refresh cannot replace another account or revive a signed-out session", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(
      success(session("access-a", "refresh-a", user("a"))),
      success(session("access-b", "refresh-b", user("b"))),
    );
    await service.setSessionFromTokens("access-a", "refresh-a");
    await service.setSessionFromTokens("access-b", "refresh-b");
    authClient.emit("TOKEN_REFRESHED", session("late-a", "late-refresh-a", user("a")));
    await Bun.sleep(5);
    expect(service.currentUser?.id).toBe("b");
    expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("refresh-b");

    await service.signOut();
    authClient.emit("TOKEN_REFRESHED", session("late-b", "late-refresh-b", user("b")));
    await Bun.sleep(5);
    expect(service.currentUser).toBeNull();
    expect(existsSync(path)).toBeFalse();
  });

  test("a rotation during the restore write still finishes initialization", async () => {
    const path = await sessionPath();
    writeFileSync(path, JSON.stringify({ access_token: "saved", refresh_token: "original" }));
    const authClient = new FakeAuthClient();
    const { service, writing, release } = holdFirstWrite(authClient, path);
    const users: (string | null)[] = [];
    service.onAuthStateChange((current) => users.push(current?.id ?? null));
    authClient.sessionResults.push(success(session("saved", "original")));
    const restoring = service.initialize();
    await writing;
    authClient.emit("TOKEN_REFRESHED", session("new", "rotated"));
    await waitFor(() => service.session?.refresh_token === "rotated");
    release.resolve();
    await restoring;
    expect(service.isInitializing).toBeFalse();
    expect(users).toEqual(["user-1"]);
    await waitFor(() => JSON.parse(readFileSync(path, "utf8")).refresh_token === "rotated");
    expect(JSON.parse(readFileSync(path, "utf8")).refresh_token).toBe("rotated");
  });

  test("clears identity once when runtime recovery is definitively rejected", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(
      success(session("access-1", "refresh-1")),
      failure("Refresh token has already been used", 400, "refresh_token_already_used")
    );
    const observedUsers: (string | null)[] = [];
    service.onAuthStateChange((currentUser) => observedUsers.push(currentUser?.id ?? null));
    await service.setSessionFromTokens("pair-access", "pair-refresh");

    authClient.emit("SIGNED_OUT", null);

    await waitFor(() => !service.getStatus().authenticated);
    expect(observedUsers.filter((id) => id === null)).toHaveLength(1);
    await Bun.sleep(5);
    expect(authClient.setSessionCalls).toHaveLength(2);
  });

  test("explicit sign-out invalidates an already queued recovery event", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");

    authClient.emit("SIGNED_OUT", null);
    await service.signOut();
    await Bun.sleep(5);

    expect(service.getStatus().authenticated).toBeFalse();
    expect(authClient.setSessionCalls).toHaveLength(1);
  });

  test("destroy invalidates queued auth events", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");
    const observedUsers: (string | null)[] = [];
    service.onAuthStateChange((currentUser) => observedUsers.push(currentUser?.id ?? null));

    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));
    service.destroy();
    await Bun.sleep(5);

    expect(JSON.parse(readFileSync(path, "utf-8")).refresh_token).toBe("refresh-1");
    expect(observedUsers).toEqual([]);
  });

  test("retries a transient startup restore without exposing pairing", async () => {
    const path = await sessionPath();
    writeFileSync(path, JSON.stringify({ access_token: "saved-access", refresh_token: "saved-refresh" }));
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(
      failure("rate limited", 429),
      success(session("access-2", "refresh-2"))
    );

    await service.initialize();

    expect(service.getStatus().isInitializing).toBeTrue();
    await waitFor(() => service.getStatus().authenticated);
    expect(service.getStatus().isInitializing).toBeFalse();
  });

  test("retries protected session reads while the Windows bridge is unavailable at startup", async () => {
    const path = await sessionPath();
    const protector = new FakeSessionProtector();
    writeFileSync(path, JSON.stringify({
      protected_data: await protector.protect(JSON.stringify({
        access_token: "saved-access", refresh_token: "saved-refresh",
      })),
    }));
    const authClient = new FakeAuthClient();
    let reads = 0;
    const service = new AuthService({
      authClient,
      sessionPath: path,
      restoreRetryBaseDelayMs: 1,
      sessionProtector: {
        protect: (value) => protector.protect(value),
        unprotect: async (value) => {
          if (++reads === 1) throw new Error("Windows host bridge is disconnected");
          return protector.unprotect(value);
        },
      },
    });
    services.push(service);
    const observedUsers: (string | null)[] = [];
    service.onAuthStateChange((currentUser) => observedUsers.push(currentUser?.id ?? null));
    authClient.sessionResults.push(success(session("access-2", "refresh-2")));

    await service.initialize();
    expect(service.getStatus().isInitializing).toBeTrue();
    await waitFor(() => service.getStatus().authenticated);
    expect(reads).toBe(2);
    expect(observedUsers).not.toContain(null);
  });

  test("serializes protected token writes so an older rotation cannot overwrite the latest", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const protector = new FakeSessionProtector();
    const pendingProtection = deferred<string>();
    let protections = 0;
    const service = new AuthService({
      authClient,
      sessionPath: path,
      sessionProtector: {
        unprotect: (value) => protector.unprotect(value),
        protect: async (value) => {
          if (++protections === 2) return pendingProtection.promise;
          return protector.protect(value);
        },
      },
    });
    services.push(service);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));
    await waitFor(() => protections === 2);
    authClient.emit("TOKEN_REFRESHED", session("access-3", "refresh-3"));
    await Bun.sleep(5);
    expect(protections).toBe(2);
    pendingProtection.resolve(await protector.protect(JSON.stringify({
      access_token: "access-2", refresh_token: "refresh-2",
    })));
    await waitFor(() => protections === 3);
    await Bun.sleep(5);
    const saved = JSON.parse(await protector.unprotect(JSON.parse(readFileSync(path, "utf8")).protected_data));
    expect(saved.refresh_token).toBe("refresh-3");
  });

  test("sign-out waits for an in-flight write before deleting the saved session", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const pendingWrite = deferred<void>();
    let writes = 0;
    const service = new AuthService({
      authClient,
      sessionPath: path,
      persistSessionFile: async (target, data) => {
        if (++writes === 2) await pendingWrite.promise;
        writeFileSync(target, data);
      },
    });
    services.push(service);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));
    await waitFor(() => writes === 2);
    const signingOut = service.signOut();
    pendingWrite.resolve();
    await signingOut;
    expect(existsSync(path)).toBeFalse();
    expect(service.getStatus().authenticated).toBeFalse();
  });

  test("runtime recovery uses the latest rotation when its disk write failed", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    let writes = 0;
    const service = new AuthService({
      authClient,
      sessionPath: path,
      persistSessionFile: (target, data) => {
        if (++writes === 2) throw new Error("Windows bridge unavailable");
        writeFileSync(target, data);
      },
    });
    services.push(service);
    authClient.sessionResults.push(
      success(session("access-1", "refresh-1")),
      success(session("access-3", "refresh-3"))
    );
    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.emit("TOKEN_REFRESHED", session("access-2", "refresh-2"));
    await waitFor(() => writes === 2);
    authClient.emit("SIGNED_OUT", null);
    await waitFor(() => authClient.setSessionCalls.length === 2);
    expect(authClient.setSessionCalls[1]?.refresh_token).toBe("refresh-2");
    await waitFor(() => service.session?.refresh_token === "refresh-3");
  });

  test("explicit sign-out is local and clears persisted state", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");

    const result = await service.signOut();

    expect(result.error).toBeNull();
    expect(authClient.signOutScope).toBe("local");
    expect(service.getStatus().authenticated).toBeFalse();
    expect(existsSync(path)).toBeFalse();
    await Bun.sleep(1);
    expect(authClient.setSessionCalls).toHaveLength(1);
  });

  test("ignores a token refresh event emitted during explicit sign-out", async () => {
    const path = await sessionPath();
    const authClient = new FakeAuthClient();
    const service = createService(authClient, path);
    authClient.sessionResults.push(success(session("access-1", "refresh-1")));
    await service.setSessionFromTokens("pair-access", "pair-refresh");
    authClient.signOutEvent = {
      event: "TOKEN_REFRESHED",
      session: session("access-2", "refresh-2"),
    };

    await service.signOut();
    await Bun.sleep(5);

    expect(service.getStatus().authenticated).toBeFalse();
    expect(existsSync(path)).toBeFalse();
  });
});
