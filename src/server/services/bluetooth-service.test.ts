import { describe, expect, test } from "bun:test";
import { NocturneManager } from "../nocturne-manager";
import type { BluetoothDevice } from "../bluetooth/dbus-adapter";
import type { PairingPinEvent } from "../bluetooth/pairing-agent";
import type { RFCOMMConnection } from "../bluetooth/rfcomm-server";
import { createBluetoothRoutes } from "../routes/bluetooth";
import {
  BluetoothService,
  bluetoothDisplayName,
  prioritizeWindowsDevices,
  type BluetoothAdapterLike,
  type BluetoothTimerHandle,
  type BluetoothTimerScheduler,
  type PairingAgentLike,
  type RFCOMMClientLike,
  type RFCOMMServerLike,
} from "./bluetooth-service";

const DEVICE_ADDRESS = "30:E3:D6:00:B5:5F";
const OTHER_ADDRESS = "00:00:00:00:00:01";

function bluetoothDevice(name: string, address: string): BluetoothDevice {
  return {
    address,
    name,
    paired: false,
    connected: false,
    trusted: false,
    rssi: -100,
    icon: "computer",
  };
}

function pairedCarThing(address = DEVICE_ADDRESS): BluetoothDevice {
  return { ...bluetoothDevice("Nocturne (Q01S)", address), paired: true, trusted: true };
}

class FakeTimerHandle implements BluetoothTimerHandle {
  cancelled = false;

  cancel(): void {
    this.cancelled = true;
  }
}

class FakeTimers implements BluetoothTimerScheduler {
  readonly scheduledDelays: number[] = [];
  private tasks: Array<{
    callback: () => void | Promise<void>;
    handle: FakeTimerHandle;
  }> = [];

  setTimeout(
    callback: () => void | Promise<void>,
    delayMs: number
  ): BluetoothTimerHandle {
    const handle = new FakeTimerHandle();
    this.scheduledDelays.push(delayMs);
    this.tasks.push({ callback, handle });
    return handle;
  }

  clearTimeout(handle: BluetoothTimerHandle): void {
    handle.cancel();
  }

  get pendingCount(): number {
    return this.tasks.filter(({ handle }) => !handle.cancelled).length;
  }

  takeNext(): () => void | Promise<void> {
    while (this.tasks.length > 0) {
      const task = this.tasks.shift();
      if (!task || task.handle.cancelled) continue;
      return task.callback;
    }
    throw new Error("No pending timer");
  }

  async runNext(): Promise<void> {
    const callback = this.takeNext();
    await callback();
  }
}

class FakeRFCOMMClient implements RFCOMMClientLike {
  connected = false;
  address = "";
  readonly connectCalls: Array<{ address: string; channel?: number }> = [];
  disconnectCalls = 0;
  private disconnectHandler: ((address: string) => void) | null = null;
  private connectFailures: Error[] = [];
  private deferredConnect: {
    started: () => void;
    gate: Promise<void>;
  } | null = null;

  setDataHandler(_handler: (data: Buffer) => void): void {}

  setDisconnectHandler(handler: (address: string) => void): void {
    this.disconnectHandler = handler;
  }

  async connect(address: string, channel?: number): Promise<void> {
    this.connectCalls.push({ address, channel });
    this.address = address;
    const deferred = this.deferredConnect;
    if (deferred) {
      this.deferredConnect = null;
      deferred.started();
      await deferred.gate;
    }
    const failure = this.connectFailures.shift();
    if (failure) {
      this.connected = false;
      throw failure;
    }
    this.connected = true;
  }

  async write(_data: Buffer | Uint8Array): Promise<void> {}

  disconnect(): void {
    this.disconnectCalls++;
    this.connected = false;
  }

  failNextConnects(count: number): void {
    for (let index = 0; index < count; index++) {
      this.connectFailures.push(new Error("connect failed"));
    }
  }

  triggerUnexpectedDisconnect(): void {
    this.connected = false;
    this.disconnectHandler?.(this.address);
  }

  deferNextConnection(): { started: Promise<void>; release: () => void } {
    let markStarted = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.deferredConnect = { started: markStarted, gate };
    return { started, release };
  }
}

type StatusHandler = Parameters<NonNullable<BluetoothAdapterLike["setOnAdapterStatus"]>>[0];

class FakeAdapter implements BluetoothAdapterLike {
  requirePaired?: BluetoothAdapterLike["requirePaired"];
  readonly removedAddresses: string[] = [];
  readonly discoverableValues: boolean[] = [];
  readonly pairableValues: boolean[] = [];
  devices: BluetoothDevice[] = [];
  startDiscoveryCalls = 0;
  stopDiscoveryCalls = 0;
  private deviceConnectedHandler: ((address: string) => void) | null = null;
  pairComplete: ((address: string) => void) | null = null;
  adapterStatus: StatusHandler | null = null;
  private pairFailedHandler: ((address: string, error: string) => void) | null = null;

  async initialize(): Promise<void> {}
  async powerOn(): Promise<void> {}
  async powerOff(): Promise<void> {}
  async setDiscoverable(enabled: boolean): Promise<void> {
    this.discoverableValues.push(enabled);
  }
  async setPairable(enabled: boolean): Promise<void> {
    this.pairableValues.push(enabled);
  }
  async startDiscovery(): Promise<void> { this.startDiscoveryCalls++; }
  async stopDiscovery(): Promise<void> { this.stopDiscoveryCalls++; }
  async pairDevice(_address: string): Promise<void> {}
  async trustDevice(_address: string): Promise<void> {}

  async removeDevice(address: string): Promise<void> {
    this.removedAddresses.push(address);
  }

  async getDevices(): Promise<BluetoothDevice[]> {
    return this.devices;
  }

  async getAdapterStatus(): Promise<{
    powered: boolean;
    discovering: boolean;
    address: string;
  }> {
    return { powered: true, discovering: false, address: "00:00:00:00:00:00" };
  }

  setOnPairComplete(handler: (address: string) => void): void {
    this.pairComplete = handler;
  }
  setOnAdapterStatus(handler: StatusHandler): void {
    this.adapterStatus = handler;
  }
  setOnPairFailed(handler: (address: string, error: string) => void): void {
    this.pairFailedHandler = handler;
  }
  setOnDeviceConnected(handler: (address: string) => void): void {
    this.deviceConnectedHandler = handler;
  }

  triggerPairFailed(address: string, error: string): void {
    this.pairFailedHandler?.(address, error);
  }

  setOnDeviceFound(_handler: (device: BluetoothDevice) => void): void {}
  setOnDeviceUpdated(_handler: (device: BluetoothDevice) => void): void {}

  triggerDeviceConnected(address: string): void {
    this.deviceConnectedHandler?.(address);
  }
}

class FakeRFCOMMServer implements RFCOMMServerLike {
  private connections = new Map<string, RFCOMMConnection>();
  private connectionHandler: ((conn: RFCOMMConnection) => void) | null = null;
  private disconnectionHandler: ((devicePath: string) => void) | null = null;
  disconnectCalls = 0;

  setConnectionHandler(handler: (conn: RFCOMMConnection) => void): void {
    this.connectionHandler = handler;
  }
  setDisconnectionHandler(handler: (devicePath: string) => void): void {
    this.disconnectionHandler = handler;
  }
  setDataHandler(_handler: (devicePath: string, data: Buffer) => void): void {}
  async register(): Promise<void> {}
  async writeToDevice(_devicePath: string, _data: Buffer): Promise<void> {}

  getConnections(): Map<string, RFCOMMConnection> {
    return this.connections;
  }

  disconnectDevice(address: string): boolean {
    const matches = Array.from(this.connections.entries()).filter(
      ([, connection]) => connection.address === address,
    );
    for (const [devicePath] of matches) {
      this.connections.delete(devicePath);
      this.disconnectCalls++;
      this.disconnectionHandler?.(devicePath);
    }
    return matches.length > 0;
  }

  addConnection(devicePath: string, address: string): void {
    const connection = { devicePath, address, fd: -1, stream: null };
    this.connections.set(devicePath, connection);
    this.connectionHandler?.(connection);
  }
}

class FakePairingAgent implements PairingAgentLike {
  pendingPin: PairingPinEvent | null = null;

  setOnPinDisplay(_handler: (event: PairingPinEvent) => void): void {}
  setOnPairingCancelled(_handler: () => void): void {}
  async register(): Promise<void> {}
  confirmPairing(): void {}
  rejectPairing(): void {}
}

function makeHarness(
  reconnectDelaysMs: readonly number[] = [1_000, 2_000, 4_000],
  platform: NodeJS.Platform = "win32",
) {
  const adapter = new FakeAdapter();
  const client = new FakeRFCOMMClient();
  const server = new FakeRFCOMMServer();
  const timers = new FakeTimers();
  const service = new BluetoothService({
    platform,
    adapter,
    rfcommClient: client,
    rfcommServer: server,
    pairingAgent: new FakePairingAgent(),
    timers,
    reconnectDelaysMs,
  });
  return { adapter, client, server, service, timers };
}

test.each(["linux", "win32"] as const)(
  "%s broadcasts a completed pairing to every Bluetooth page before the RFCOMM dial",
  async (platform) => {
    const { adapter, service, client } = makeHarness([1_000], platform);
    const manager = new NocturneManager({ bluetoothService: service, platform });
    const paired: unknown[] = [];
    manager.setWSBroadcast((topic, data) => {
      if (topic === "bluetooth.devicePaired") paired.push(data);
    });
    await manager.initializeOffline();
    await service.pair(DEVICE_ADDRESS);
    expect(paired).toBeEmpty();

    adapter.pairComplete?.(DEVICE_ADDRESS);
    expect(paired).toEqual([{ address: DEVICE_ADDRESS }]);
    expect(client.connectCalls).toBeEmpty();
  },
);

describe("BluetoothService Pi startup recovery", () => {
  test("with two saved Car Things, failed dials never fall back to the other bond", async () => {
    const { adapter, client, service, timers } = makeHarness([10, 20], "linux");
    adapter.devices = [pairedCarThing(), pairedCarThing(OTHER_ADDRESS)];
    const connected: string[] = [];
    service.onEvent((event, data) => {
      if (event === "deviceConnected") connected.push(data.address);
    });
    await service.initialize();
    expect(timers.pendingCount).toBe(0);
    client.failNextConnects(1);
    await expect(service.connect(OTHER_ADDRESS)).rejects.toThrow("connect failed");
    expect(connected).toBeEmpty();
    expect(timers.pendingCount).toBe(0);

    await service.connect(OTHER_ADDRESS);
    client.triggerUnexpectedDisconnect();
    client.failNextConnects(2);
    for (let attempt = 0; attempt < 3; attempt++) {
      adapter.devices.reverse();
      adapter.triggerDeviceConnected(DEVICE_ADDRESS);
      expect(timers.pendingCount).toBe(1);
      await timers.runNext();
    }
    expect(timers.scheduledDelays).toEqual([10, 20, 20]);
    expect(client.connectCalls).toEqual(Array(5).fill({ address: OTHER_ADDRESS, channel: 2 }));
    expect(connected).toEqual([OTHER_ADDRESS, OTHER_ADDRESS]);
    expect(timers.pendingCount).toBe(0);
  });

  test("retries a failed first dial to the device just approved in the Pi UI without another ACL event", async () => {
    const { adapter, client, service, timers } = makeHarness([10, 20], "linux");
    await service.initialize();
    await service.pair(DEVICE_ADDRESS);
    adapter.devices = [pairedCarThing(OTHER_ADDRESS), pairedCarThing()];
    adapter.pairComplete?.(DEVICE_ADDRESS);
    expect(timers.scheduledDelays).toEqual([3_000]);
    client.failNextConnects(1);
    await timers.runNext();
    expect(timers.pendingCount).toBe(1);
    adapter.triggerDeviceConnected(DEVICE_ADDRESS);
    await timers.runNext();
    expect(client.connectCalls).toEqual([
      { address: DEVICE_ADDRESS, channel: 2 },
      { address: DEVICE_ADDRESS, channel: 2 },
    ]);
    expect(client.connected).toBeTrue();
    expect(timers.pendingCount).toBe(0);
  });

  test("unpair cancels a new Pi bond's pending retry", async () => {
    const { adapter, client, service, timers } = makeHarness([10, 20], "linux");
    await service.initialize();
    await service.pair(DEVICE_ADDRESS);
    adapter.devices = [pairedCarThing()];
    adapter.pairComplete?.(DEVICE_ADDRESS);
    client.failNextConnects(1);
    await timers.runNext();
    expect(timers.pendingCount).toBe(1);
    await service.unpair(DEVICE_ADDRESS);
    expect(timers.pendingCount).toBe(0);
  });

  test.each([false, true])("redials the trusted Car Thing without an ACL event (connected=%p)", async (connected) => {
    const { adapter, client, service, timers } = makeHarness([10, 20], "linux");
    adapter.devices = [{ ...pairedCarThing(), connected }];
    const events: string[] = [];
    service.onEvent((event) => events.push(event));
    await service.initialize();
    expect(adapter.startDiscoveryCalls).toBe(0);
    expect(timers.scheduledDelays).toEqual([10]);
    client.failNextConnects(1);
    await timers.runNext();
    expect(events).toEqual([]);
    expect(timers.scheduledDelays).toEqual([10, 20]);
    await timers.runNext();
    expect(client.connectCalls).toEqual([
      { address: DEVICE_ADDRESS, channel: 2 },
      { address: DEVICE_ADDRESS, channel: 2 },
    ]);
    expect(events).toEqual(["deviceConnected"]);
    expect(timers.pendingCount).toBe(0);
    client.triggerUnexpectedDisconnect();
    expect(timers.scheduledDelays.at(-1)).toBe(10);
    await timers.runNext();
    expect(events).toEqual(["deviceConnected", "deviceDisconnected", "deviceConnected"]);
  });

  test("does not guess between bonds or connect unrelated or unapproved devices", async () => {
    for (const devices of [
      [{ ...pairedCarThing(), paired: false }],
      [{ ...pairedCarThing(), trusted: false }],
      [{ ...pairedCarThing(), name: "NocturneDevice" }],
      [pairedCarThing(), pairedCarThing(OTHER_ADDRESS)],
      [pairedCarThing(), { ...bluetoothDevice("Phone", OTHER_ADDRESS), connected: true }],
    ]) {
      const { adapter, service, timers } = makeHarness([10], "linux");
      adapter.devices = devices;
      await service.initialize();
      expect(timers.pendingCount).toBe(0);
    }
  });

  test("stops retrying if the approved target changes or another device connects", async () => {
    for (const devices of [
      [],
      [{ ...pairedCarThing(), paired: false }],
      [{ ...pairedCarThing(), trusted: false }],
      [pairedCarThing(), pairedCarThing(OTHER_ADDRESS)],
      [pairedCarThing(), { ...bluetoothDevice("Phone", OTHER_ADDRESS), connected: true }],
    ]) {
      const { adapter, client, service, timers } = makeHarness([10], "linux");
      adapter.devices = [pairedCarThing()];
      await service.initialize();
      client.failNextConnects(1);
      await timers.runNext();
      adapter.devices = devices;
      await timers.runNext();
      expect(client.connectCalls).toHaveLength(1);
      expect(timers.pendingCount).toBe(0);
    }
  });

  test("an inbound route wins before or after startup scheduling", async () => {
    for (const alreadyConnected of [true, false]) {
      const { adapter, client, server, service, timers } = makeHarness([10], "linux");
      adapter.devices = [pairedCarThing()];
      if (alreadyConnected) server.addConnection("inbound", OTHER_ADDRESS);
      await service.initialize();
      if (!alreadyConnected) server.addConnection("inbound", OTHER_ADDRESS);
      adapter.triggerDeviceConnected(DEVICE_ADDRESS);
      expect(timers.pendingCount).toBe(0);
      expect(client.connectCalls).toBeEmpty();
    }
  });

  test("power-off invalidates an outstanding startup device lookup", async () => {
    const { adapter, service, timers } = makeHarness([10], "linux");
    const started = Promise.withResolvers<void>();
    const devices = Promise.withResolvers<BluetoothDevice[]>();
    adapter.getDevices = () => {
      started.resolve();
      return devices.promise;
    };
    const initializing = service.initialize();
    await started.promise;
    await service.powerOff();
    devices.resolve([pairedCarThing()]);
    await initializing;
    expect(timers.pendingCount).toBe(0);
  });

  test("manual connect, pairing, unpair and power-off cancel startup recovery", async () => {
    for (const action of ["connect", "pair", "unpair", "powerOff"]) {
      const { adapter, client, service, timers } = makeHarness([10], "linux");
      adapter.devices = [pairedCarThing()];
      await service.initialize();
      expect(timers.pendingCount).toBe(1);
      if (action === "connect") await service.connect(OTHER_ADDRESS);
      if (action === "pair") await service.pair(OTHER_ADDRESS);
      if (action === "unpair") await service.unpair(DEVICE_ADDRESS.toLowerCase());
      if (action === "powerOff") await service.powerOff();
      expect(timers.pendingCount).toBe(0);
      expect(client.connectCalls).toEqual(action === "connect" ? [{ address: OTHER_ADDRESS, channel: 2 }] : []);
    }
  });

  test("an ACL event during a dial does not launch a second channel 2 socket", async () => {
    const { adapter, client, service, timers } = makeHarness([10], "linux");
    adapter.devices = [pairedCarThing()];
    await service.initialize();
    const deferred = client.deferNextConnection();
    const attempt = timers.runNext();
    await deferred.started;
    adapter.triggerDeviceConnected(DEVICE_ADDRESS);
    expect(timers.pendingCount).toBe(0);
    deferred.release();
    await attempt;
    expect(client.connectCalls).toHaveLength(1);
    expect(client.connected).toBeTrue();
  });

  test("unpair during BlueZ approval cancels before the first socket opens", async () => {
    const { adapter, client, service, timers } = makeHarness([10], "linux");
    adapter.devices = [pairedCarThing()];
    const checking = Promise.withResolvers<void>();
    const approved = Promise.withResolvers<void>();
    adapter.requirePaired = async (address, requireTrusted) => {
      expect(address).toBe(DEVICE_ADDRESS);
      expect(requireTrusted).toBeTrue();
      checking.resolve();
      await approved.promise;
    };
    await service.initialize();
    const attempt = timers.runNext();
    await checking.promise;
    await service.unpair(DEVICE_ADDRESS);
    approved.resolve();
    await attempt;
    expect(client.connectCalls).toBeEmpty();
    expect(timers.pendingCount).toBe(0);
  });

  test("an inbound connection supersedes a pending startup dial", async () => {
    const { adapter, client, server, service, timers } = makeHarness([10], "linux");
    adapter.devices = [pairedCarThing()];
    const connected: string[] = [];
    service.onEvent((event, data) => {
      if (event === "deviceConnected") connected.push(data.address);
    });
    await service.initialize();
    const deferred = client.deferNextConnection();
    const attempt = timers.runNext();
    await deferred.started;
    server.addConnection("inbound", OTHER_ADDRESS);
    deferred.release();
    await attempt;
    expect(connected).toEqual([OTHER_ADDRESS]);
    expect(client.connected).toBeFalse();
    expect(timers.pendingCount).toBe(0);
  });
});

describe("BluetoothService Pi parity", () => {
  test("reports a failed BlueZ pairing to the pairing UI", async () => {
    const { adapter, service } = makeHarness([1_000], "linux");
    const events: Array<[string, unknown]> = [];
    service.onEvent((event, data) => events.push([event, data]));
    await service.initialize();

    adapter.triggerPairFailed(DEVICE_ADDRESS, "Page Timeout");

    expect(events).toContainEqual([
      "pairingCancelled",
      { error: `Pairing with ${DEVICE_ADDRESS} failed: Page Timeout` },
    ]);
  });

  test("preserves adapter order even when a Nocturne device is found later", async () => {
    const { adapter, service } = makeHarness([1_000], "linux");
    adapter.devices = [
      bluetoothDevice("Keyboard", "00:00:00:00:00:01"),
      bluetoothDevice("Nocturne (Q01S)", DEVICE_ADDRESS),
    ];
    await service.initialize();

    const devices = await service.getDevices();

    expect(devices).toBe(adapter.devices);
    expect(devices.map(({ name }) => name)).toEqual([
      "Keyboard",
      "Nocturne (Q01S)",
    ]);
  });

  test("bounds a Pi scan without a browser and preserves BlueZ device state", async () => {
    const { adapter, server, service, timers } = makeHarness(
      [1_000, 2_000, 4_000],
      "linux",
    );
    adapter.devices = [{
      address: DEVICE_ADDRESS,
      name: `Bluetooth ${DEVICE_ADDRESS}`,
      paired: true,
      connected: true,
      trusted: true,
      rssi: -42,
      icon: "computer",
    }];
    server.addConnection("rfcomm-server:one", DEVICE_ADDRESS);
    await service.initialize();
    expect(adapter.discoverableValues).toEqual([false]);
    expect(adapter.pairableValues).toEqual([false]);
    const app = createBluetoothRoutes(service);
    const post = (action: string) => app.handle(new Request(
      `http://localhost/api/bluetooth/${action}`, { method: "POST" },
    ));
    expect((await post("scan")).ok).toBeTrue();
    expect(adapter.startDiscoveryCalls).toBe(1);
    expect(timers.scheduledDelays).toEqual([60_000]);
    await timers.runNext();
    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
    expect((await post("stop-scan")).ok).toBeTrue();
    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(await service.getDevices()).toEqual(adapter.devices);
    expect(service.getConnections().has("rfcomm-server:one")).toBeTrue();
  });

  test("overlapping Pi scans renew one BlueZ session and only the latest deadline can stop it", async () => {
    const { adapter, service, timers } = makeHarness([1_000], "linux");
    await Promise.all([service.startScan(), service.startScan()]);
    expect(adapter.startDiscoveryCalls).toBe(1);
    expect(timers.scheduledDelays).toEqual([60_000, 60_000]);
    expect(timers.pendingCount).toBe(1);
    const expired = timers.takeNext();
    await service.startScan();
    await expired();
    expect(adapter.stopDiscoveryCalls).toBe(0);
    expect(timers.pendingCount).toBe(1);
    await timers.runNext();
    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
  });

  test.each(["stopScan", "powerOff"] as const)("Pi %s cancels a scan whose start is still pending", async (action) => {
    const { adapter, service, timers } = makeHarness([1_000], "linux");
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const calls: string[] = [];
    adapter.startDiscovery = async () => {
      started.resolve();
      await ready.promise;
      calls.push("started");
    };
    adapter.stopDiscovery = async () => { calls.push("stopped"); };
    adapter.powerOff = async () => { calls.push("powered off"); };
    const scan = service.startScan();
    await started.promise;
    const cancel = service[action]();
    ready.resolve();
    await Promise.all([scan, cancel]);
    expect(calls).toEqual(["started", action === "stopScan" ? "stopped" : "powered off"]);
    expect(timers.pendingCount).toBe(0);
  });

  test("a failed Pi start can be retried and a failed manual stop keeps its deadline", async () => {
    const { adapter, service, timers } = makeHarness([1_000], "linux");
    const start = adapter.startDiscovery.bind(adapter);
    adapter.startDiscovery = async () => { throw new Error("start failed"); };
    await expect(service.startScan()).rejects.toThrow("start failed");
    expect(timers.pendingCount).toBe(0);
    adapter.startDiscovery = start;
    await service.startScan();
    const stop = adapter.stopDiscovery.bind(adapter);
    adapter.stopDiscovery = async () => { throw new Error("stop failed"); };
    await expect(service.stopScan()).rejects.toThrow("stop failed");
    expect(timers.pendingCount).toBe(1);
    adapter.stopDiscovery = stop;
    await timers.runNext();
    expect(adapter.stopDiscoveryCalls).toBe(1);
  });

  test("an unattended Pi scan retries a failed automatic stop once", async () => {
    const { adapter, service, timers } = makeHarness([1_000], "linux");
    let attempts = 0;
    adapter.stopDiscovery = async () => {
      attempts++;
      throw new Error("BlueZ busy");
    };
    await service.startScan();
    await timers.runNext();
    expect(timers.pendingCount).toBe(1);
    await timers.runNext();
    expect(attempts).toBe(2);
    expect(timers.pendingCount).toBe(0);
  });

  test("the Pi connections endpoint lists a post-pair dial only while RFCOMM is live", async () => {
    const { adapter, client, server, service, timers } = makeHarness([1_000], "linux");
    await service.initialize();
    const app = createBluetoothRoutes(service);
    const connections = async () => {
      const response = await app.handle(new Request("http://localhost/api/bluetooth/connections"));
      expect(response.ok).toBeTrue();
      return response.json();
    };
    await service.pair(DEVICE_ADDRESS);
    adapter.devices = [{ ...pairedCarThing(), connected: true }];
    adapter.pairComplete?.(DEVICE_ADDRESS);
    const dial = client.deferNextConnection();
    const attempt = timers.runNext();
    await dial.started;
    expect(await connections()).toEqual({ connections: [] });
    dial.release();
    await attempt;
    const outbound = { devicePath: `rfcomm-client:${DEVICE_ADDRESS}`, address: DEVICE_ADDRESS };
    expect(await connections()).toEqual({ connections: [outbound] });
    expect(server.getConnections().size).toBe(0);
    client.triggerUnexpectedDisconnect();
    expect(await connections()).toEqual({ connections: [] });
    expect((await service.getDevices())[0].connected).toBeTrue();
    await timers.runNext();
    expect(await connections()).toEqual({ connections: [outbound] });
  });

  test("Pi keeps the inbound entry for a peer reachable in both directions", async () => {
    const { server, service } = makeHarness([1_000], "linux");
    await service.connect(DEVICE_ADDRESS);
    const path = `/org/bluez/hci0/dev_${DEVICE_ADDRESS.replaceAll(":", "_")}`;
    server.addConnection("other", OTHER_ADDRESS);
    for (const address of [DEVICE_ADDRESS.toLowerCase(), `dev:${DEVICE_ADDRESS}`]) {
      server.addConnection(path, address);
      expect([...service.getConnections().keys()]).toEqual(["other", path]);
      server.disconnectDevice(address);
      expect([...service.getConnections().keys()]).toEqual(["other", `rfcomm-client:${DEVICE_ADDRESS}`]);
    }
  });

  test("keeps manual disconnect and close-before-unpair disabled", async () => {
    const { adapter, client, server, service } = makeHarness(
      [1_000, 2_000, 4_000],
      "linux",
    );
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    server.addConnection("rfcomm-server:one", DEVICE_ADDRESS);

    await expect(service.disconnect(DEVICE_ADDRESS)).rejects.toThrow(
      "not supported",
    );
    await service.unpair(DEVICE_ADDRESS);

    expect(client.disconnectCalls).toBe(0);
    expect(server.disconnectCalls).toBe(0);
    expect(adapter.removedAddresses).toEqual([DEVICE_ADDRESS]);
  });

  test("does not enter Windows retry backoff after a post-pair connect failure", async () => {
    const { adapter, client, service, timers } = makeHarness(
      [1_000, 2_000, 4_000],
      "linux",
    );
    await service.initialize();
    client.failNextConnects(1);
    adapter.triggerDeviceConnected(DEVICE_ADDRESS);
    expect(timers.scheduledDelays).toEqual([2_000]);

    await timers.runNext();

    expect(client.connectCalls).toEqual([{ address: DEVICE_ADDRESS, channel: 2 }]);
    expect(timers.pendingCount).toBe(0);
  });

  test("pairing leaves the Pi discovery deadline intact", async () => {
    const { adapter, service, timers } = makeHarness(
      [1_000, 2_000, 4_000],
      "linux",
    );
    await service.initialize();
    await service.startScan();
    await service.pair(DEVICE_ADDRESS);

    expect(adapter.stopDiscoveryCalls).toBe(0);
    expect(timers.scheduledDelays).toEqual([60_000]);
    await timers.runNext();
    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
  });
});

describe("BluetoothService outbound reconnect", () => {
  test("Windows tries the next saved Car Thing on startup and pins the one that answers", async () => {
    const { adapter, client, service, timers } = makeHarness();
    adapter.devices = [
      pairedCarThing(),
      { ...pairedCarThing("11:22:33:44:55:66"), name: "Headphones" },
      bluetoothDevice("Nocturne (NEW)", "11:22:33:44:55:77"),
      pairedCarThing(OTHER_ADDRESS),
    ];
    client.failNextConnects(1);
    await service.initialize();
    await timers.runNext();
    adapter.devices.reverse();
    await timers.runNext();
    expect(client.connectCalls.map((call) => call.address)).toEqual([DEVICE_ADDRESS, OTHER_ADDRESS]);
    expect(client.connected).toBeTrue();
    expect(timers.pendingCount).toBe(0);

    client.triggerUnexpectedDisconnect();
    client.failNextConnects(1);
    await timers.runNext();
    await timers.runNext();
    expect(client.connectCalls.slice(2).map((call) => call.address)).toEqual([OTHER_ADDRESS, OTHER_ADDRESS]);
  });

  test("Windows checks the current bond before startup and stops when none remain", async () => {
    const { adapter, service, client, timers } = makeHarness();
    adapter.devices = [pairedCarThing()];
    await service.initialize();
    adapter.devices[0].paired = false;
    await timers.runNext();
    expect(client.connectCalls).toBeEmpty();
    expect(timers.pendingCount).toBe(0);
  });

  test("Windows resumes startup after a radio loss during device enumeration", async () => {
    const { adapter, service, client, timers } = makeHarness();
    adapter.devices = [pairedCarThing()];
    await service.initialize();
    adapter.getDevices = async () => {
      adapter.adapterStatus?.({ powered: false, discovering: false, address: "" });
      return [];
    };
    await timers.runNext();
    expect(client.connectCalls).toBeEmpty();
    adapter.getDevices = async () => adapter.devices;
    adapter.adapterStatus?.({ powered: true, discovering: false, address: "00:00:00:00:00:02" });
    expect(timers.pendingCount).toBe(1);
    await timers.runNext();
    expect(client.address).toBe(DEVICE_ADDRESS);
    expect(client.connected).toBeTrue();
  });

  test.each(["initial", "retry", "inbound"])("Windows recovers after an unplug with no outbound target (%s)", async (phase) => {
    const { adapter, service, client, server, timers } = makeHarness();
    const offline = { powered: false, discovering: false, address: "" };
    if (phase === "initial") {
      adapter.getDevices = async () => {
        adapter.adapterStatus?.(offline);
        return [];
      };
    } else {
      adapter.devices = [pairedCarThing()];
    }
    await service.initialize();
    if (phase === "inbound") {
      server.addConnection("inbound", DEVICE_ADDRESS);
      server.disconnectDevice(DEVICE_ADDRESS);
      adapter.adapterStatus?.(offline);
    } else if (phase === "retry") {
      adapter.devices = [];
      await timers.runNext();
      adapter.adapterStatus?.(offline);
    }
    adapter.getDevices = async () => [pairedCarThing()];
    adapter.adapterStatus?.({ ...offline, powered: true, address: OTHER_ADDRESS });
    await Promise.resolve();
    expect(timers.pendingCount).toBe(1);
    await timers.runNext();
    expect(client.address).toBe(DEVICE_ADDRESS);
    expect(client.connected).toBeTrue();
  });

  test.each(["inbound", "pair"])("Windows drops a late startup dial superseded by %s", async (action) => {
    const { adapter, service, client, server, timers } = makeHarness();
    let nativeConnection: (address: string) => void = () => { throw new Error("No connection handler"); };
    Object.assign(client, {
      setConnectionHandler(handler: (address: string) => void) {
        nativeConnection = handler;
      },
    });
    const connections: string[] = [];
    service.onEvent((event, data) => {
      if (event === "deviceConnected") connections.push(data.address);
    });
    adapter.devices = [pairedCarThing()];
    await service.initialize();
    const dial = client.deferNextConnection();
    const pending = timers.runNext();
    await dial.started;
    if (action === "inbound") server.addConnection("inbound", OTHER_ADDRESS);
    else await service.pair(OTHER_ADDRESS);
    nativeConnection(DEVICE_ADDRESS);
    dial.release();
    await pending;
    expect(client.connected).toBeFalse();
    expect(connections).toEqual(action === "inbound" ? [OTHER_ADDRESS] : []);
    expect(timers.pendingCount).toBe(0);
  });

  test("Windows leaves a manual disconnect in effect across an adapter cycle", async () => {
    const { adapter, service, timers } = makeHarness();
    adapter.devices = [pairedCarThing()];
    await service.initialize();
    await timers.runNext();
    await service.disconnect(DEVICE_ADDRESS);
    adapter.adapterStatus?.({ powered: false, discovering: false, address: "" });
    adapter.adapterStatus?.({ powered: true, discovering: false, address: OTHER_ADDRESS });
    await Promise.resolve();
    expect(timers.pendingCount).toBe(0);
  });

  test("Windows tries each bond despite a changing discovery order and capped backoff", async () => {
    const { adapter, service, client, timers } = makeHarness([10, 20]);
    const addresses = [DEVICE_ADDRESS, OTHER_ADDRESS, "AA:BB:CC:DD:EE:FF"];
    adapter.devices = addresses.map((address) => pairedCarThing(address));
    client.failNextConnects(5);
    await service.initialize();
    for (let index = 0; index < 6; index++) {
      await timers.runNext();
      adapter.devices.reverse();
      expect(timers.pendingCount).toBe(index === 5 ? 0 : 1);
    }
    const attempts = client.connectCalls.map((call) => call.address);
    expect(new Set(attempts.slice(0, 3))).toEqual(new Set(addresses));
    expect(attempts.slice(3)).toEqual(attempts.slice(0, 3));
    expect(timers.scheduledDelays.at(-1)).toBe(20);
  });

  test("Windows startup respects a live inbound session or explicit pairing", async () => {
    for (const action of ["inbound", "pair"]) {
      const { adapter, service, server, client, timers } = makeHarness();
      adapter.devices = [pairedCarThing(), pairedCarThing(OTHER_ADDRESS)];
      await service.initialize();
      if (action === "inbound") server.addConnection("server-1", OTHER_ADDRESS);
      else await service.pair(OTHER_ADDRESS);
      if (timers.pendingCount) await timers.runNext();
      expect(client.connectCalls).toBeEmpty();
      expect(timers.pendingCount).toBe(0);
    }
  });

  test("Windows never redials a different bond after a failed post-pair connection", async () => {
    const { adapter, service, client, timers } = makeHarness();
    adapter.devices = [pairedCarThing(), pairedCarThing(OTHER_ADDRESS)];
    await service.initialize();
    await service.pair(OTHER_ADDRESS);
    adapter.pairComplete?.(OTHER_ADDRESS);
    client.failNextConnects(1);
    await timers.runNext();
    await timers.runNext();
    expect(client.connectCalls.map((call) => call.address)).toEqual([OTHER_ADDRESS, OTHER_ADDRESS]);
    expect(timers.pendingCount).toBe(0);
  });

  test("stably moves newly found Nocturne devices ahead of other Windows devices", async () => {
    const { adapter, service } = makeHarness();
    adapter.devices = [
      bluetoothDevice("Unknown Device", "00:00:00:00:00:01"),
      bluetoothDevice("Phone", "00:00:00:00:00:02"),
      bluetoothDevice("Nocturne (Q01S)", DEVICE_ADDRESS),
      bluetoothDevice("Nocturned", "00:00:00:00:00:03"),
      bluetoothDevice("nocturne (TEST)", "00:00:00:00:00:04"),
      bluetoothDevice("NocturneDevice", "00:00:00:00:00:05"),
    ];
    await service.initialize();

    const devices = await service.getDevices();

    expect(devices.map(({ name }) => name)).toEqual([
      "Nocturne (Q01S)",
      "nocturne (TEST)",
      "Unknown Device",
      "Phone",
      "Nocturned",
      "NocturneDevice",
    ]);
  });

  test("does not mutate the native discovery order while prioritizing Nocturne", () => {
    const devices = [
      bluetoothDevice("Phone", "00:00:00:00:00:01"),
      bluetoothDevice("Nocturne (Q01S)", DEVICE_ADDRESS),
    ];

    expect(prioritizeWindowsDevices(devices).map(({ name }) => name)).toEqual([
      "Nocturne (Q01S)",
      "Phone",
    ]);
    expect(devices.map(({ name }) => name)).toEqual([
      "Phone",
      "Nocturne (Q01S)",
    ]);
  });

  test("normalizes generated Windows Bluetooth names", () => {
    expect(bluetoothDisplayName("", DEVICE_ADDRESS)).toBe("Unknown Device");
    expect(bluetoothDisplayName(`Bluetooth ${DEVICE_ADDRESS.toLowerCase()}`, DEVICE_ADDRESS))
      .toBe("Unknown Device");
    expect(bluetoothDisplayName("Nocturne (Q01S)", DEVICE_ADDRESS))
      .toBe("Nocturne (Q01S)");
  });

  test("does not scan during initialization and stops a requested scan after 30 seconds", async () => {
    const { adapter, service, timers } = makeHarness();
    await service.initialize();
    expect(adapter.startDiscoveryCalls).toBe(0);
    expect(adapter.discoverableValues).toBeEmpty();
    expect(adapter.pairableValues).toEqual([true]);

    await service.startScan();
    expect(adapter.startDiscoveryCalls).toBe(1);
    expect(timers.scheduledDelays.at(-1)).toBe(30_000);

    await timers.runNext();
    expect(adapter.stopDiscoveryCalls).toBe(1);
  });

  test("manual scan stop cancels the automatic timeout", async () => {
    const { adapter, service, timers } = makeHarness();
    await service.initialize();
    await service.startScan();
    expect(timers.pendingCount).toBe(1);

    await service.stopScan();

    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
  });

  test("stops Windows discovery before starting authentication", async () => {
    const { adapter, service, timers } = makeHarness();
    await service.initialize();
    await service.startScan();
    expect(timers.pendingCount).toBe(1);

    await service.pair(DEVICE_ADDRESS);

    expect(adapter.stopDiscoveryCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
  });

  test("emits disconnect before redialing the last outbound address", async () => {
    const { client, service, timers } = makeHarness();
    const events: string[] = [];
    service.onEvent((event) => events.push(event));
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    events.length = 0;

    client.triggerUnexpectedDisconnect();

    expect(events).toEqual(["deviceDisconnected"]);
    expect(timers.scheduledDelays).toEqual([1_000]);
    expect(client.connectCalls).toHaveLength(1);

    await timers.runNext();

    expect(client.connectCalls).toEqual([
      { address: DEVICE_ADDRESS, channel: 2 },
      { address: DEVICE_ADDRESS, channel: 2 },
    ]);
    expect(events).toEqual(["deviceDisconnected", "deviceConnected"]);
  });

  test("backs off to the configured maximum and resets after success", async () => {
    const { client, service, timers } = makeHarness([10, 20, 30]);
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    client.failNextConnects(3);
    client.triggerUnexpectedDisconnect();

    await timers.runNext();
    await timers.runNext();
    await timers.runNext();

    expect(timers.scheduledDelays).toEqual([10, 20, 30, 30]);

    await timers.runNext();
    expect(client.connected).toBeTrue();
    expect(timers.pendingCount).toBe(0);

    client.triggerUnexpectedDisconnect();
    expect(timers.scheduledDelays.at(-1)).toBe(10);
  });

  test("a bond removed through Windows settings cancels an automatic redial", async () => {
    const { adapter, client, service, timers } = makeHarness();
    await service.initialize();
    await service.connect(DEVICE_ADDRESS);
    client.triggerUnexpectedDisconnect();
    adapter.devices = [bluetoothDevice("Nocturne", DEVICE_ADDRESS)];
    await timers.runNext();
    expect(client.connectCalls).toHaveLength(1);
    expect(timers.pendingCount).toBe(0);
  });

  test("resets a stale outbound route before entering reconnect backoff", async () => {
    const { client, service, timers } = makeHarness();
    const events: string[] = [];
    service.onEvent((event) => events.push(event));
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    events.length = 0;

    await service.recoverOutboundConnection(DEVICE_ADDRESS);

    expect(client.disconnectCalls).toBe(1);
    expect(events).toEqual(["deviceDisconnected"]);
    expect(timers.scheduledDelays.at(-1)).toBe(1_000);
  });

  test("manual disconnect closes the route and updates route-backed device state", async () => {
    const { adapter, client, service, timers } = makeHarness();
    const events: string[] = [];
    adapter.devices = [{
      address: DEVICE_ADDRESS,
      name: "Nocturne (Q01S)",
      paired: true,
      connected: true,
      trusted: true,
      rssi: -42,
      icon: "computer",
    }];
    service.onEvent((event) => events.push(event));
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    expect((await service.getDevices())[0]?.connected).toBeTrue();
    expect(service.getConnections().has(`rfcomm-client:${DEVICE_ADDRESS}`)).toBeTrue();
    events.length = 0;

    await service.disconnect(DEVICE_ADDRESS);

    expect(client.disconnectCalls).toBe(1);
    expect(client.connected).toBeFalse();
    expect(events).toEqual(["deviceDisconnected"]);
    expect(timers.pendingCount).toBe(0);
    expect((await service.getDevices())[0]?.connected).toBeFalse();
    expect(service.getConnections().size).toBe(0);
  });

  test("manual disconnect closes outbound and every inbound route for the address", async () => {
    const { client, server, service } = makeHarness();
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    server.addConnection("rfcomm-server:one", DEVICE_ADDRESS);
    server.addConnection("rfcomm-server:two", DEVICE_ADDRESS);

    await service.disconnect(DEVICE_ADDRESS);

    expect(client.disconnectCalls).toBe(1);
    expect(server.disconnectCalls).toBe(2);
    expect(service.getConnections().size).toBe(0);
  });

  test("unpair closes an active route before removing the bond", async () => {
    const { adapter, client, service, timers } = makeHarness();
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);

    await service.unpair(DEVICE_ADDRESS);

    expect(client.disconnectCalls).toBe(1);
    expect(adapter.removedAddresses).toEqual([DEVICE_ADDRESS]);
    expect(timers.pendingCount).toBe(0);

    adapter.triggerDeviceConnected(DEVICE_ADDRESS);
    expect(timers.pendingCount).toBe(0);
  });

  test("unpair closes an automatic connection that completes after suppression", async () => {
    const { adapter, client, service, timers } = makeHarness();
    await service.initialize();
    const deferred = client.deferNextConnection();
    adapter.triggerDeviceConnected(DEVICE_ADDRESS);
    const attempt = timers.runNext();
    await deferred.started;

    await service.unpair(DEVICE_ADDRESS);
    deferred.release();
    await attempt;

    expect(client.connected).toBeFalse();
    expect(client.disconnectCalls).toBe(1);
    expect(adapter.removedAddresses).toEqual([DEVICE_ADDRESS]);
    expect(timers.pendingCount).toBe(0);
  });

  test("cancels pending redials on manual connect and unpair", async () => {
    const { adapter, client, service, timers } = makeHarness();
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    client.triggerUnexpectedDisconnect();
    expect(timers.pendingCount).toBe(1);

    await service.connect(DEVICE_ADDRESS, 2);
    expect(timers.pendingCount).toBe(0);

    client.triggerUnexpectedDisconnect();
    expect(timers.pendingCount).toBe(1);
    await service.unpair(DEVICE_ADDRESS);

    expect(timers.pendingCount).toBe(0);
    expect(adapter.removedAddresses).toEqual([DEVICE_ADDRESS]);
  });

  test("cancels pending redials when Bluetooth powers off", async () => {
    const { client, service, timers } = makeHarness();
    await service.initialize();
    await service.connect(DEVICE_ADDRESS, 2);
    client.triggerUnexpectedDisconnect();
    expect(timers.pendingCount).toBe(1);

    await service.powerOff();

    expect(timers.pendingCount).toBe(0);
  });

  test("removes the stale manager connection before scheduling redial", async () => {
    const { client, service, timers } = makeHarness();
    const manager = new NocturneManager({ bluetoothService: service });
    await manager.initializeOffline();
    await service.connect(DEVICE_ADDRESS, 2);
    expect(manager.getConnectionStatus().connected).toBeTrue();

    client.triggerUnexpectedDisconnect();

    expect(manager.getConnectionStatus()).toEqual({
      connected: false,
      deviceCount: 0,
      devices: [],
    });
    expect(timers.pendingCount).toBe(1);
  });
});
