import { expect, test } from "bun:test";
import { createClient } from "@supabase/supabase-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsService } from "./analytics-service";

test("a sync only removes items it processed, including when another event arrived", async () => {
  const state = mkdtempSync(join(tmpdir(), "connector-analytics-"));
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const events: string[] = [];
  const client = createClient("https://fixture.invalid", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: Object.assign(async (...[, options]: Parameters<typeof fetch>) => {
        const { event_type } = JSON.parse(String(options?.body));
        events.push(event_type);
        if (events.length === 2) {
          started.resolve();
          await resume.promise;
          return new Response(null, { status: 201 });
        }
        return Response.json({ message: "offline" }, { status: 400 });
      }, { preconnect: () => undefined }),
    },
  });
  try {
    const service = new AnalyticsService(client, state);
    const event = { deviceSerial: "test", userId: "user" };
    await service.trackEvent({ ...event, eventType: "before" });
    const sync = service.syncPendingAnalytics();
    await started.promise;
    await service.trackEvent({ ...event, eventType: "during" });
    resume.resolve();
    await sync;
    await service.syncPendingAnalytics();
    expect(events).toEqual(["before", "before", "during", "during"]);
  } finally {
    rmSync(state, { force: true, recursive: true });
  }
});
