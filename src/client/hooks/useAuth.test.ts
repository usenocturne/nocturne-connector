import { describe, expect, spyOn, test } from "bun:test";
import { applyAuthStatusFailure, applyAuthStatusSuccess, createAuthActions, shouldPollAuthStatus } from "./useAuth";

function authProvider() {
  let state: ReturnType<typeof applyAuthStatusSuccess> = {
    auth: {
      authenticated: false,
      user: null,
      loading: true,
      isInitializing: false,
      passwordResetPending: false,
      setupComplete: true,
    },
    retryPending: false,
  };
  const actions = createAuthActions((change) => { state = change(state); });
  return { ...actions, state: () => state };
}

function status(id: string) {
  return Response.json({ authenticated: true, user: { id }, setupComplete: true });
}

describe("auth status refresh state", () => {
  test("a delayed status cannot replace a newer login or restore a signed-out account", async () => {
    const provider = authProvider();
    const first = Promise.withResolvers<Response>();
    const beforeLogout = Promise.withResolvers<Response>();
    const request = spyOn(globalThis, "fetch")
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(status("b"))
      .mockReturnValueOnce(beforeLogout.promise)
      .mockResolvedValueOnce(Response.json({ success: true }));
    try {
      const stale = provider.refresh();
      await provider.refresh();
      first.resolve(status("a"));
      await stale;
      expect(provider.state().auth.user?.id).toBe("b");

      const poll = provider.poll();
      await provider.signOut();
      beforeLogout.resolve(status("b"));
      await poll;
      expect(provider.state().auth).toMatchObject({ authenticated: false, user: null, setupComplete: true });
      expect(provider.state().retryPending).toBeFalse();
    } finally {
      request.mockRestore();
    }
  });

  test("slow polls can finish in order and a late failure cannot restart polling", async () => {
    const provider = authProvider();
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const request = spyOn(globalThis, "fetch")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(status("b"));
    try {
      const loading = provider.refresh();
      const slow = provider.poll();
      first.resolve(status("a"));
      await loading;
      expect(provider.state().auth.user?.id).toBe("a");
      await provider.poll();
      second.resolve(new Response("Offline", { status: 503 }));
      await slow;
      expect(provider.state().auth.user?.id).toBe("b");
      expect(provider.state().retryPending).toBeFalse();
    } finally {
      request.mockRestore();
    }
  });

  test("retains a confirmed user, retries, and consumes the later success", () => {
    const failed = applyAuthStatusFailure({
      auth: {
        authenticated: true,
        user: { id: "user-1", email: "user-1@example.com" },
        loading: false,
        isInitializing: false,
        passwordResetPending: false,
        setupComplete: true,
      },
      retryPending: false,
    });

    expect(failed.auth.authenticated).toBeTrue();
    expect(failed.auth.user?.id).toBe("user-1");
    expect(failed.auth.setupComplete).toBeTrue();
    expect(failed.auth.loading).toBeFalse();
    expect(shouldPollAuthStatus(failed.auth, failed.retryPending)).toBeTrue();

    const recovered = applyAuthStatusSuccess(failed, {
      authenticated: true,
      user: { id: "user-1", email: "updated@example.com" },
      setupComplete: true,
    });
    expect(recovered.retryPending).toBeFalse();
    expect(recovered.auth.user?.email).toBe("updated@example.com");
    expect(shouldPollAuthStatus(recovered.auth, recovered.retryPending)).toBeFalse();
  });

  test("keeps initial loading active so status polling continues", () => {
    const state = applyAuthStatusFailure({
      auth: {
        authenticated: false,
        user: null,
        loading: true,
        isInitializing: false,
        passwordResetPending: false,
        setupComplete: false,
      },
      retryPending: false,
    });

    expect(state.auth.loading).toBeTrue();
    expect(state.auth.authenticated).toBeFalse();
    expect(shouldPollAuthStatus(state.auth, state.retryPending)).toBeTrue();
  });
});
