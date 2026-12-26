import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { SpotifyDatabaseStorage, type SpotifyDatabaseCredentials } from "./spotify-database";
import { SpotifyService } from "./spotify-service";

class MemoryCredentials extends SpotifyDatabaseStorage {
  deleted = 0;
  saved = 0;
  credentials: SpotifyDatabaseCredentials | null = {
    accessToken: "expired-access-token",
    refreshToken: "persisted-refresh-token",
    scope: null,
    tokenType: "Bearer",
    accessTokenExpiresAt: new Date(0),
  };

  override async loadCredentials(): Promise<SpotifyDatabaseCredentials> {
    if (!this.credentials) throw new Error("No credentials found");
    return this.credentials;
  }

  override async saveCredentials(
    accessToken: string, refreshToken: string, scope: string | null, tokenType: string, accessTokenExpiresAt: Date,
  ): Promise<void> {
    this.saved++;
    this.credentials = { accessToken, refreshToken, scope, tokenType, accessTokenExpiresAt };
  }

  override async deleteCredentials(): Promise<void> {
    this.deleted++;
    this.credentials = null;
  }
}

const services: SpotifyService[] = [];
const fetchSpy = spyOn(globalThis, "fetch");
afterAll(() => fetchSpy.mockRestore());
afterEach(async () => {
  for (const service of services.splice(0)) await service.disconnect();
  fetchSpy.mockReset();
});

function createService(database = new MemoryCredentials(), getUserID: () => string | null = () => "user-1") {
  const service = new SpotifyService(database, getUserID, undefined, false);
  service.performPathfinderRequest = async () => ({ data: { me: { profile: { name: "Listener" } } } });
  services.push(service);
  return { database, service };
}

describe("Spotify startup recovery", () => {
  test("retains restored login on server failure, then recovers when online", async () => {
    const { database, service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 503 }));
    await service.checkAuthStatus();
    expect(service.authState.status).toBe("linked");
    expect(database.deleted).toBe(0);
    expect(database.saved).toBe(0);

    fetchSpy.mockResolvedValueOnce(Response.json({ access_token: "fresh", expires_in: 3600, token_type: "Bearer" }));
    await service.checkAuthStatus();
    expect(service.authState).toEqual({ status: "linked", displayName: "Listener" });
    expect(await service.getValidAccessToken()).toBe("fresh");
    expect(database.saved).toBe(1);
  });

  test("does not save malformed success responses or erase existing login", async () => {
    const { database, service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({}));
    await service.checkAuthStatus();
    expect(service.authState.status).toBe("linked");
    expect(database.saved).toBe(0);
    expect(database.deleted).toBe(0);
  });

  test("returns to linking only for a confirmed OAuth rejection", async () => {
    const { database, service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await service.checkAuthStatus();
    expect(service.authState.status).toBe("idle");
    expect(database.deleted).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("Spotify account boundaries", () => {
  test("recently played uses the current account's Spotify profile after sign-out", async () => {
    let user: string | null = "one";
    const database = new MemoryCredentials();
    (await database.loadCredentials()).accessTokenExpiresAt = new Date(Date.now() + 3_600_000);
    const service = new SpotifyService(database, () => user, undefined, false);
    services.push(service);
    service.performPathfinderRequest = async () => ({
      data: { me: { profile: { uri: `spotify:user:profile-${user}` } } },
    });
    fetchSpy.mockResolvedValueOnce(Response.json({ playContexts: [] }));
    fetchSpy.mockResolvedValueOnce(Response.json({ playContexts: [] }));
    await service.checkAuthStatus();
    await service.handleGetRecentlyPlayed();
    user = null;
    await service.checkAuthStatus();
    user = "two";
    await service.checkAuthStatus();
    await service.handleGetRecentlyPlayed();
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/user/profile-one/");
    expect(String(fetchSpy.mock.calls[1][0])).toContain("/user/profile-two/");
  });

  test("a refresh returning after disconnect cannot relink a user", async () => {
    const { service, database } = createService();
    const response = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    fetchSpy.mockImplementationOnce(Object.assign(() => {
      started.resolve();
      return response.promise;
    }, { preconnect: () => undefined }));
    const check = service.checkAuthStatus();
    await started.promise;
    await service.disconnect();
    response.resolve(Response.json({ access_token: "late", token_type: "Bearer", expires_in: 3600 }));
    await check;
    expect(database.deleted).toBe(1);
    expect(database.saved).toBe(0);
    expect(service.authState.status).toBe("idle");
  });

  test("disconnect deletes credentials after an already started save settles", async () => {
    const { service, database } = createService();
    const saving = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const order: string[] = [];
    database.saveCredentials = async () => {
      saving.resolve();
      await finish.promise;
      order.push("saved");
    };
    database.deleteCredentials = async () => { order.push("deleted"); };
    fetchSpy.mockResolvedValueOnce(Response.json({ access_token: "new", token_type: "Bearer", expires_in: 3600 }));
    const check = service.checkAuthStatus();
    await saving.promise;
    const disconnect = service.disconnect();
    finish.resolve();
    await Promise.all([check, disconnect]);
    expect(order).toEqual(["saved", "deleted"]);
    expect(service.authState.status).toBe("idle");
  });
});

describe("Spotify device authorization", () => {
  test("failed startup returns to idle and allows retry", async () => {
    const { service } = createService();
    fetchSpy.mockRejectedValueOnce(new Error("offline"));
    await expect(service.startDeviceAuthorization()).rejects.toThrow("offline");
    expect(service.authState.status).toBe("idle");
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(service.startDeviceAuthorization()).rejects.toThrow("503");
    expect(service.authState.status).toBe("idle");
  });

  test("denied authorization stops polling and clears the code", async () => {
    const { service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "fixture", interval: 0.005 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "access_denied" }, { status: 400 }));
    await service.startDeviceAuthorization();
    expect(service.authState.status).toBe("polling");
    for (let i = 0; i < 100 && fetchSpy.mock.calls.length < 2; i++) await Bun.sleep(5);
    expect(service.authState).toEqual({ status: "idle" });
  });
});

describe("Spotify device polling", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchSpy.mockRejectedValue(new Error("Unexpected request"));
  });
  afterEach(() => { jest.useRealTimers(); });

  async function advance(ms: number) {
    jest.advanceTimersByTime(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function expectPollAfter(ms: number) {
    const previous = fetchSpy.mock.calls.length;
    await advance(ms - 1);
    expect(fetchSpy).toHaveBeenCalledTimes(previous);
    await advance(1);
    expect(fetchSpy).toHaveBeenCalledTimes(previous + 1);
    expect(String(fetchSpy.mock.calls[previous][0])).toEndWith("/api/token");
  }

  async function consent(service: SpotifyService, token = "candidate") {
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: token, interval: 1, expires_in: 2 }));
    fetchSpy.mockResolvedValueOnce(Response.json({
      access_token: token, refresh_token: `refresh-${token}`, token_type: "Bearer", expires_in: 3600,
    }));
    await service.startDeviceAuthorization();
    await expectPollAfter(1_000);
  }

  test("a failed save ends the wait, keeps the token private and allows a fresh login", async () => {
    const { service, database } = createService();
    database.credentials = null;
    const states: string[] = [];
    service.onAuthStateChange(({ status }) => states.push(status));
    spyOn(database, "saveCredentials").mockRejectedValueOnce(new Error("Database error: 503"));
    await consent(service);
    await advance(2_000);
    expect(states.at(-1)).toBe("idle");
    expect(service.authState).toEqual({ status: "idle" });
    await expect(service.getValidAccessToken()).rejects.toThrow("No credentials found");
    expect(database.credentials).toBeNull();
    expect(database.deleted).toBe(0);
    await consent(service, "retry");
    expect(service.authState).toEqual({ status: "linked", displayName: "Listener" });
    expect(await service.getValidAccessToken()).toBe("retry");
    expect((await database.loadCredentials()).accessToken).toBe("retry");
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  test.each(["cancel", "expiry", "sign-out"])("%s during profile lookup stays unlinked after restart", async (reason) => {
    let owner: string | null = "user-1";
    const { service, database } = createService(new MemoryCredentials(), () => owner);
    database.credentials = null;
    const profile = Promise.withResolvers<unknown>();
    const lookup = spyOn(service, "performPathfinderRequest").mockReturnValueOnce(profile.promise);
    await consent(service);
    expect(lookup).toHaveBeenCalledTimes(1);
    if (reason === "cancel") service.cancelAuthorization();
    else if (reason === "expiry") await advance(1_000);
    else {
      owner = null;
      await service.checkAuthStatus();
    }
    profile.resolve({ data: { me: { profile: { name: "Late" } } } });
    await advance(0);
    const restarted = createService(database).service;
    await restarted.checkAuthStatus();
    expect(restarted.authState).toEqual({ status: "idle" });
    expect(service.authState).toEqual({ status: "idle" });
    await expect(restarted.getValidAccessToken()).rejects.toThrow("No credentials found");
    await expect(service.getValidAccessToken()).rejects.toThrow(reason === "sign-out" ? "Not authenticated" : "No credentials found");
    expect(database.saved).toBe(0);
    expect(database.deleted).toBe(0);
  });

  test.each(["cancel", "save failure"])("a relink interrupted by %s preserves the prior link", async (reason) => {
    const { service, database } = createService();
    await consent(service, "prior");
    const profile = Promise.withResolvers<unknown>();
    spyOn(service, "performPathfinderRequest").mockReturnValueOnce(profile.promise);
    if (reason === "save failure") spyOn(database, "saveCredentials").mockRejectedValueOnce(new Error("503"));
    await consent(service);
    if (reason === "cancel") service.cancelAuthorization();
    profile.resolve({ data: { me: { profile: { name: "Replacement" } } } });
    await advance(0);
    expect(await service.getValidAccessToken()).toBe("prior");
    expect(service.authState).toEqual({ status: "linked", displayName: "Listener" });
    expect((await database.loadCredentials()).accessToken).toBe("prior");
    expect(database.deleted).toBe(0);
  });

  test("a superseded profile cannot save or disturb a later link", async () => {
    const { service, database } = createService();
    const profile = Promise.withResolvers<unknown>();
    spyOn(service, "performPathfinderRequest").mockReturnValueOnce(profile.promise);
    await consent(service, "older");
    await consent(service, "newer");
    profile.resolve({ data: { me: { profile: { name: "Late" } } } });
    await advance(0);
    service.cancelAuthorization();
    expect(database.saved).toBe(1);
    expect(database.deleted).toBe(0);
    expect((await database.loadCredentials()).accessToken).toBe("newer");
    expect(await service.getValidAccessToken()).toBe("newer");
    expect(service.authState).toEqual({ status: "linked", displayName: "Listener" });
  });

  test("a startup probe returning after a fresh link cannot restore the old token", async () => {
    const { service, database } = createService();
    const prior = await database.loadCredentials();
    const pending = Promise.withResolvers<SpotifyDatabaseCredentials>();
    spyOn(database, "loadCredentials").mockReturnValueOnce(pending.promise);
    const checking = service.checkAuthStatus();
    await consent(service, "newer");
    pending.resolve({ ...prior, accessTokenExpiresAt: new Date(Date.now() + 3_600_000) });
    await checking;
    expect(await service.getValidAccessToken()).toBe("newer");
    expect(database.saved).toBe(1);
    expect(database.deleted).toBe(0);
  });

  test("a submitted save stays private and disconnect waits for it before deleting", async () => {
    const { service, database } = createService();
    database.credentials = null;
    const finish = Promise.withResolvers<void>();
    const save = database.saveCredentials.bind(database);
    database.saveCredentials = async (...args) => {
      await finish.promise;
      await save(...args);
    };
    await consent(service);
    try {
      expect(service.authState.status).toBe("loading");
      await expect(service.getValidAccessToken()).rejects.toThrow("Not authenticated");
    } finally {
      finish.resolve();
    }
    await service.disconnect();
    expect(database.saved).toBe(1);
    expect(database.deleted).toBe(1);
    expect(database.credentials).toBeNull();
    expect(service.authState).toEqual({ status: "idle" });
  });

  test("each slow_down adds five seconds to this and all subsequent waits", async () => {
    const { service, database } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "fixture", interval: 2, expires_in: 120 }));
    for (const error of ["slow_down", "authorization_pending", "slow_down"]) {
      fetchSpy.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
    }
    fetchSpy.mockResolvedValueOnce(Response.json({
      access_token: "new", refresh_token: "refresh", token_type: "Bearer", expires_in: 3600,
    }));
    await service.startDeviceAuthorization();
    for (const delay of [2_000, 7_000, 7_000, 12_000]) await expectPollAfter(delay);
    expect(service.authState).toEqual({ status: "linked", displayName: "Listener" });
    expect(database.saved).toBe(1);
    await advance(120_000);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(service.authState.status).toBe("linked");
  });

  test.each(["cancel", "expire"])("a late result cannot overlap or revive a poll after %s", async (action) => {
    const { service, database } = createService();
    const response = Promise.withResolvers<Response>();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "old", expires_in: 30 }));
    fetchSpy.mockImplementationOnce(Object.assign(() => response.promise, { preconnect: () => undefined }));
    await service.startDeviceAuthorization();
    await expectPollAfter(5_000);
    await advance(6_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    if (action === "cancel") service.cancelAuthorization();
    else await advance(19_000);
    expect(service.authState).toEqual({ status: "idle" });
    response.resolve(Response.json({ access_token: "late", refresh_token: "old", expires_in: 3600 }));
    await advance(0);
    await advance(60_000);
    expect(service.authState).toEqual({ status: "idle" });
    expect(database.saved).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("device code expiry ends a longer slow_down wait without another request", async () => {
    const { service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "fixture", expires_in: 12 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 400 }));
    await service.startDeviceAuthorization();
    await expectPollAfter(5_000);
    await advance(6_999);
    expect(service.authState.status).toBe("polling");
    await advance(1);
    expect(service.authState).toEqual({ status: "idle" });
    await advance(30_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("cancellation clears the increased delay and expired_token ends the next code", async () => {
    const { service } = createService();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "old", interval: 1 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "slow_down" }, { status: 400 }));
    await service.startDeviceAuthorization();
    await expectPollAfter(1_000);
    service.cancelAuthorization();
    fetchSpy.mockResolvedValueOnce(Response.json({ device_code: "new", interval: 2 }));
    fetchSpy.mockResolvedValueOnce(Response.json({ error: "expired_token" }, { status: 400 }));
    await service.startDeviceAuthorization();
    await expectPollAfter(2_000);
    expect(service.authState).toEqual({ status: "idle" });
    await advance(30_000);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});
