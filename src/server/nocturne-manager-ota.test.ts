import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { NocturneManager } from "./nocturne-manager";
import { RPCClient, type RPCClientDelegate } from "./rpc/rpc-client";
import {
  BluetoothService,
  type BluetoothAdapterLike,
  type BluetoothTimerHandle,
  type BluetoothTimerScheduler,
  type PairingAgentLike,
  type RFCOMMClientLike,
  type RFCOMMServerLike,
} from "./services/bluetooth-service";
import { CarThingOTAService, type CarThingAvailableUpdate } from "./services/car-thing-ota-service";

const DEVICE_ADDRESS = "30:E3:D6:00:B5:5F";
const PRIMARY_BYTES = Buffer.from("signed swu fixture");
const RANGE_BYTES = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");

class NoopTimer implements BluetoothTimerHandle {
  cancel(): void {}
}

class HeldTimers implements BluetoothTimerScheduler {
  setTimeout(): BluetoothTimerHandle {
    return new NoopTimer();
  }

  clearTimeout(handle: BluetoothTimerHandle): void {
    handle.cancel();
  }
}

class LoopbackDaemon implements RPCClientDelegate {
  readonly client = new RPCClient("test-daemon", "base64-newline", {
    preserveConnectionWireFormat: true,
  });
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly events: Array<{ topic: string; data: unknown }> = [];
  heldProgress: Promise<void> | null = null;
  private connectorDataHandler: ((data: Buffer) => void) | null = null;

  constructor() {
    this.client.setDelegate(this);
    this.client.setSocket({
      write: async (data) => {
        this.connectorDataHandler?.(Buffer.from(data));
      },
      end() {},
    });
  }

  setConnectorDataHandler(handler: (data: Buffer) => void): void {
    this.connectorDataHandler = handler;
  }

  async receive(data: Buffer | Uint8Array): Promise<void> {
    await this.client.handleIncomingData(Buffer.from(data));
  }

  async onCall(
    _id: string,
    method: string,
    params: unknown,
  ): Promise<{ result?: unknown; error?: string }> {
    this.calls.push({ method, params });
    if (method === "ota.download_progress") await this.heldProgress;
    if (method === "device.info") {
      return {
        result: {
          device: "Nocturne",
          version: "4.1.0",
          image_version: "4.1.0",
          bandaid_version: "4.1.0",
        },
      };
    }
    if (method === "ota.begin") {
      return { result: { resume_from_offset: 3 } };
    }
    return { result: {} };
  }

  onEvent(topic: string, data: unknown): void {
    this.events.push({ topic, data });
  }

  onError(): void {}
  onDisconnect(): void {}
}

class LoopbackRFCOMMClient implements RFCOMMClientLike {
  connected = false;
  address = "";
  private disconnectHandler: ((address: string) => void) | null = null;

  constructor(private readonly daemon: LoopbackDaemon) {}

  setDataHandler(handler: (data: Buffer) => void): void {
    this.daemon.setConnectorDataHandler(handler);
  }

  setDisconnectHandler(handler: (address: string) => void): void {
    this.disconnectHandler = handler;
  }

  async connect(address: string): Promise<void> {
    this.address = address;
    this.connected = true;
  }

  async write(data: Buffer | Uint8Array): Promise<void> {
    await this.daemon.receive(data);
  }

  disconnect(): void {
    const address = this.address;
    this.connected = false;
    this.disconnectHandler?.(address);
  }
}

function fakeBluetoothService(daemon: LoopbackDaemon): {
  service: BluetoothService;
  client: LoopbackRFCOMMClient;
} {
  const adapter: BluetoothAdapterLike = {
    async initialize() {},
    async powerOn() {},
    async powerOff() {},
    async setDiscoverable() {},
    async setPairable() {},
    async startDiscovery() {},
    async stopDiscovery() {},
    async getDevices() { return []; },
    async pairDevice() {},
    async trustDevice() {},
    async removeDevice() {},
    async getAdapterStatus() {
      return {
        powered: true,
        discovering: false,
        address: "00:00:00:00:00:00",
      };
    },
    setOnPairComplete() {},
    setOnDeviceConnected() {},
    setOnDeviceFound() {},
    setOnDeviceUpdated() {},
  };
  const server: RFCOMMServerLike = {
    setConnectionHandler() {},
    setDisconnectionHandler() {},
    setDataHandler() {},
    async register() {},
    async writeToDevice() {},
    getConnections() { return new Map(); },
  };
  const pairingAgent: PairingAgentLike = {
    pendingPin: null,
    setOnPinDisplay() {},
    setOnPairingCancelled() {},
    async register() {},
    confirmPairing() {},
    rejectPairing() {},
  };
  const client = new LoopbackRFCOMMClient(daemon);
  return {
    client,
    service: new BluetoothService({
      platform: "linux",
      adapter,
      rfcommServer: server,
      rfcommClient: client,
      pairingAgent,
      timers: new HeldTimers(),
    }),
  };
}

describe("NocturneManager Car Thing OTA", () => {
  test("only a successful, explicitly empty catalog reports no updates", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "nocturne-check-"));
    const daemon = new LoopbackDaemon();
    const bluetooth = fakeBluetoothService(daemon);
    const cases = [
      { status: 503, body: { update_available: false } },
      { status: 206, body: { update_available: false } },
      { status: 200, body: { error: "Invalid metadata" } },
      { status: 200, body: { update_available: "false" } },
      { status: 200, body: { update_available: true } },
      { status: 200, body: { update_available: false } },
    ];
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const { body, status } = cases[requests++];
        return Response.json(body, { status });
      },
    });
    const manager = new NocturneManager({
      bluetoothService: bluetooth.service,
      carThingOtaService: new CarThingOTAService({ stateDir, serverUrl: server.url.origin }),
    });
    try {
      await manager.initializeOffline();
      await bluetooth.service.connect(DEVICE_ADDRESS);
      for (const [index, { body, status }] of cases.entries()) {
        await daemon.client.sendEvent("ota.request_check", { currentVersion: "4.1.0", channel: "stable" });
        await waitFor(() => eventCount(daemon, "ota.check_result") === index + 1);
        const reply = lastEventData(daemon, "ota.check_result");
        expect(reply.available).toBe(false);
        if (status === 200 && body.update_available === false) {
          expect(reply.error ?? null).toBeNull();
        } else {
          expect(reply.error).toMatch(/\S/);
        }
      }
      expect(requests).toBe(cases.length);
      expect(callCount(daemon, "ota.begin")).toBe(0);
    } finally {
      server.stop(true);
      bluetooth.client.disconnect();
      daemon.client.cleanup();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test.each([
    "missing version", "refresh failed", "no update", "changed version", "changed kind", "reflash",
    "already active", "session ended", "after begin",
  ])("reports only current preflight failures for %s", async (scenario) => {
    const stateDir = await mkdtemp(join(tmpdir(), "nocturne-install-"));
    const daemon = new LoopbackDaemon();
    const bluetooth = fakeBluetoothService(daemon);
    const service = new CarThingOTAService({ stateDir });
    const manager = new NocturneManager({
      bluetoothService: bluetooth.service,
      carThingOtaService: service,
    });
    const update: CarThingAvailableUpdate = {
      version: "4.2.0", channel: "stable", kind: "image", updateId: "release-4.2.0",
      expectedSha256: sha256(PRIMARY_BYTES), expectedSize: PRIMARY_BYTES.length,
      updateUrlBase: "https://fixture.invalid", primaryAsset: "nocturne.swu", rangeAssets: [],
      requiresReflash: scenario === "reflash", flashthingZipUrl: null,
    };
    const check = spyOn(service, "checkUpdate").mockImplementation(async () => {
      if (scenario === "refresh failed") throw new Error("offline");
      if (scenario === "session ended") manager.onEvent("ota.complete", {});
      const available = scenario !== "no update";
      return { available, update: available ? update : null, channel: "stable" };
    });
    spyOn(service, "prepareUpdateArtifacts").mockRejectedValue(new Error("offline"));
    try {
      await manager.initializeOffline();
      await bluetooth.service.connect(DEVICE_ADDRESS);
      if (scenario === "already active") manager["activeCarThingUpdate"] = update;
      manager.onEvent("ota.request_install", {
        current_version: scenario === "missing version" ? undefined : "4.1.0",
        target_version: scenario === "changed version" ? "4.1.9" : update.version,
        target_kind: scenario === "changed kind" ? "bandaid" : update.kind,
      });
      await manager["carThingInstallPromise"];
      if (scenario === "session ended") await waitFor(() => !existsSync(stateDir));
      if (scenario === "already active") {
        expect(check).not.toHaveBeenCalled();
        expect(manager["activeCarThingUpdate"]).toBe(update);
      }
      if (scenario.startsWith("changed")) {
        expect(lastEventData(daemon, "ota.check_result")).toMatchObject({
          available: true, kind: update.kind, version: update.version,
        });
      }
      const began = scenario === "after begin";
      expect(callCount(daemon, "ota.begin")).toBe(began ? 1 : 0);
      expect(callCount(daemon, "ota.abandon")).toBe(began ? 1 : 0);
      if (began || scenario === "already active" || scenario === "session ended") {
        expect(eventCount(daemon, "ota.error")).toBe(0);
      } else {
        expect(eventCount(daemon, "ota.error")).toBe(1);
        expect(lastEventData(daemon, "ota.error")).toMatchObject({
          code: "unknownUpdate", msg: expect.stringMatching(/\S/),
        });
      }
    } finally {
      bluetooth.client.disconnect();
      daemon.client.cleanup();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("a rejected install only reports to the requesting Car Thing", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "nocturne-install-route-"));
    const daemon = new LoopbackDaemon();
    const other = new LoopbackDaemon();
    const bluetooth = fakeBluetoothService(daemon);
    const service = new CarThingOTAService({ stateDir });
    spyOn(service, "checkUpdate").mockRejectedValue(new Error("offline"));
    const manager = new NocturneManager({ bluetoothService: bluetooth.service, carThingOtaService: service });
    const first = new RPCClient("other", "base64-newline");
    first.setSocket({ write: (data) => other.receive(data), end() {} });
    try {
      await manager.initializeOffline();
      manager["connections"].set(first.id, { rpcClient: first, deviceInfo: null });
      await bluetooth.service.connect(DEVICE_ADDRESS);
      await daemon.client.sendEvent("ota.request_install", { current_version: "4.1.0" });
      await manager["carThingInstallPromise"];
      expect(eventCount(daemon, "ota.error")).toBe(1);
      expect(eventCount(other, "ota.error")).toBe(0);
    } finally {
      manager["connections"].delete(first.id);
      first.cleanup();
      other.client.cleanup();
      bluetooth.client.disconnect();
      daemon.client.cleanup();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("replacing a route rejects pending calls and prevents stale OTA writes", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "nocturne-manager-replace-"));
    const daemon = new LoopbackDaemon();
    const bluetooth = fakeBluetoothService(daemon);
    const manager = new NocturneManager({
      bluetoothService: bluetooth.service,
      carThingOtaService: new CarThingOTAService({ stateDir }),
    });
    let releaseProgress = () => {};
    daemon.heldProgress = new Promise<void>((resolve) => { releaseProgress = resolve; });
    const clients: RPCClient[] = [];
    try {
      await manager.initializeOffline();
      await bluetooth.service.connect(DEVICE_ADDRESS, 2);
      const stale = manager["connections"].get(`rfcomm-client:${DEVICE_ADDRESS}`)!.rpcClient;
      clients.push(stale);
      let pendingError: unknown;
      const pending = stale.call("ota.download_progress", { percent: 50 }).catch((error) => {
        pendingError = error;
      });
      await waitFor(() => callCount(daemon, "ota.download_progress") === 1);
      await bluetooth.service.connect(DEVICE_ADDRESS, 2);
      const replacement = manager["connections"].get(`rfcomm-client:${DEVICE_ADDRESS}`)!.rpcClient;
      clients.push(replacement);
      await waitFor(() => pendingError !== undefined);
      await pending;
      expect(pendingError).toBeInstanceOf(Error);
      expect((pendingError as Error).message).toBe("Connection closed");
      const writesBefore = daemon.events.length;
      await expect(stale.sendEvent("ota.package_ready", { updateId: "stale" }))
        .rejects.toThrow("closed connection");
      expect(daemon.events.length).toBe(writesBefore);
      await expect(replacement.call("ping", {})).resolves.toEqual({});
    } finally {
      releaseProgress();
      bluetooth.client.disconnect();
      for (const client of clients) client.cleanup();
      daemon.client.cleanup();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("prefetches every asset before package-ready and resumes offline", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "nocturne-manager-ota-"));
    const daemon = new LoopbackDaemon();
    const bluetooth = fakeBluetoothService(daemon);
    let secondaryRequested = false;
    let releaseSecondary = () => {};
    const secondaryGate = new Promise<void>((resolve) => {
      releaseSecondary = resolve;
    });
    let secondaryRequests = 0;
    let rangeHeaderSeen = false;
    let server: ReturnType<typeof Bun.serve> | null = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const origin = url.origin;
        if (url.pathname === "/v2/manifest") {
          return Response.json({
            manifest_version: 2,
            channel: "stable",
            update_available: true,
            update: {
              update_id: "release-4.2.0",
              version: "4.2.0",
              kind: "image",
              expected_sha256: sha256(PRIMARY_BYTES),
              expected_size: PRIMARY_BYTES.length,
              update_url_base: `${origin}/v2/artifacts/release-4.2.0`,
              assets: [
                {
                  name: "nocturne.swu",
                  size: PRIMARY_BYTES.length,
                  sha256: sha256(PRIMARY_BYTES),
                },
                {
                  name: "system.img.zck",
                  size: RANGE_BYTES.length,
                  sha256: sha256(RANGE_BYTES),
                },
              ],
            },
          });
        }
        if (url.pathname.endsWith("/nocturne.swu")) {
          return new Response(PRIMARY_BYTES);
        }
        if (url.pathname.endsWith("/system.img.zck")) {
          secondaryRequests++;
          rangeHeaderSeen ||= request.headers.has("range");
          secondaryRequested = true;
          await secondaryGate;
          return new Response(RANGE_BYTES);
        }
        return new Response("not found", { status: 404 });
      },
    });

    const manager = new NocturneManager({
      bluetoothService: bluetooth.service,
      carThingOtaService: new CarThingOTAService({
        serverUrl: server.url.origin,
        stateDir,
      }),
    });

    try {
      await manager.initializeOffline();
      await bluetooth.service.connect(DEVICE_ADDRESS, 2);
      await waitFor(() => eventCount(daemon, "app.ready") === 1);

      await daemon.client.sendEvent("ota.request_install", {
        current_version: "4.1.0",
        image_version: "4.1.0",
        bandaid_version: "4.1.0",
        channel: "stable",
        target_version: "4.2.0",
        target_kind: "image",
      });
      await waitFor(() => secondaryRequested);
      expect(eventCount(daemon, "ota.package_ready")).toBe(0);
      expect(rangeHeaderSeen).toBe(false);

      await bluetooth.service.connect(DEVICE_ADDRESS, 2);
      await waitFor(() => eventCount(daemon, "app.ready") === 2);

      releaseSecondary();
      await waitFor(() => eventCount(daemon, "ota.package_ready") === 1);
      expect(callCount(daemon, "ota.begin")).toBe(2);
      expect(secondaryRequests).toBe(1);

      server.stop(true);
      server = null;
      await daemon.client.sendEvent("ota.asset_range", {
        update_id: "release-4.2.0",
        request_id: "range-1",
        asset: "system.img.zck",
        ranges: [{ start: 5, length: 12 }],
      });
      await waitFor(() => callCount(daemon, "ota.asset_range_chunk") === 1);
      const rangeChunk = lastCallParams(daemon, "ota.asset_range_chunk");
      expect(Buffer.from(rangeChunk.bytes as Uint8Array)).toEqual(
        RANGE_BYTES.subarray(5, 17),
      );

      bluetooth.client.disconnect();
      await bluetooth.service.connect(DEVICE_ADDRESS, 2);
      await waitFor(() => eventCount(daemon, "ota.package_ready") === 2);
      expect(callCount(daemon, "ota.begin")).toBe(3);
      expect(secondaryRequests).toBe(1);
      expect(lastEventData(daemon, "ota.package_ready")).toMatchObject({
        updateId: "release-4.2.0",
        resumeFromOffset: 3,
      });
    } finally {
      server?.stop(true);
      bluetooth.client.disconnect();
      daemon.client.cleanup();
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function eventCount(daemon: LoopbackDaemon, topic: string): number {
  return daemon.events.filter((event) => event.topic === topic).length;
}

function callCount(daemon: LoopbackDaemon, method: string): number {
  return daemon.calls.filter((call) => call.method === method).length;
}

function lastCallParams(
  daemon: LoopbackDaemon,
  method: string,
): Record<string, unknown> {
  const params = daemon.calls
    .slice()
    .reverse()
    .find((call) => call.method === method)?.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error(`Missing ${method} call parameters`);
  }
  return params as Record<string, unknown>;
}

function lastEventData(
  daemon: LoopbackDaemon,
  topic: string,
): Record<string, unknown> {
  const data = daemon.events
    .slice()
    .reverse()
    .find((event) => event.topic === topic)?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Missing ${topic} event data`);
  }
  return data as Record<string, unknown>;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(5);
  }
}
