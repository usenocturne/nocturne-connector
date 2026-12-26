import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { BlueZAdapter } from "./dbus-adapter";
import { RFCOMM_UUID } from "../config";
import { RFCOMMServer } from "./rfcomm-server";
import { createBluetoothRoutes } from "../routes/bluetooth";
import { BluetoothService, createUnavailableBluetoothService } from "../services/bluetooth-service";

const address = "AA:BB:CC:DD:EE:FF";
const path = "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF";
interface AgentCallbacks {
  RequestConfirmation(path: string, pin: number): Promise<void>;
  RequestAuthorization(path: string): void;
  RequestPinCode(path: string): string;
  RequestPasskey(path: string): number;
  AuthorizeService(path: string, uuid: string): Promise<void>;
  Cancel(): void;
}

let restore: (() => void) | undefined;
afterEach(() => restore?.());

async function setup() {
  let exported: AgentCallbacks | undefined;
  const name = Promise.withResolvers<{ value: string }>();
  const paired = Promise.withResolvers<void>();
  const result = Promise.withResolvers<string>();
  const state = { paired: false, trusted: false, removed: false, cancelled: false, profile: {} };
  const properties = Object.assign(new EventEmitter(), {
    GetManagedObjects: async () => ({}),
    RegisterAgent: async () => {},
    RequestDefaultAgent: async () => {},
    RegisterProfile: async (_path: string, _uuid: string, options: object) => { state.profile = options; },
    Get: async (_iface: string, prop: string) => prop === "Name"
      ? name.promise : { value: prop === "Paired" ? state.paired : state.trusted },
    Set: async (_iface: string, prop: string) => { if (prop === "Trusted") state.trusted = true; },
    Pair: async () => { await paired.promise; state.paired = true; },
    CancelPairing: async () => { state.cancelled = true; },
    RemoveDevice: async () => { state.removed = true; state.paired = false; },
  });
  const bus = {
    export(objectPath: string, agent: AgentCallbacks) {
      if (objectPath.endsWith("/agent")) exported = agent;
    },
    async getProxyObject() { return { getInterface: () => properties }; },
  };
  const dbus: { systemBus(): object } = await import("dbus-next");
  const connect = spyOn(dbus, "systemBus").mockReturnValue(bus);
  restore = () => connect.mockRestore();
  const adapter = new BlueZAdapter();
  const agent = adapter.pairingAgent;
  adapter.setOnPairComplete(() => result.resolve("paired"));
  adapter.setOnPairFailed((_address, error) => result.resolve(error));
  await adapter.initialize();
  await agent.register();
  if (!exported) throw new Error("Agent was not registered");
  return { adapter, agent, bluez: exported, name, paired, result, state };
}

test("BlueZ cancellation during a name lookup cannot restore a dead confirmation", async () => {
  const { adapter, agent, bluez, name, paired, result } = await setup();
  let displayed = 0;
  agent.setOnPinDisplay(() => { displayed++; });
  await adapter.pairDevice(address);
  const request = bluez.RequestConfirmation(path, 123);
  const denied = request.catch((error: unknown) => error);
  bluez.Cancel();
  name.resolve({ value: "Device" });
  paired.reject(new Error("cancelled"));
  await result.promise;
  expect(await denied).toBeInstanceOf(Error);
  expect(agent.pendingPin).toBeNull();
  expect(displayed).toBe(0);
});

test("unsolicited, code-free, PIN and passkey requests are rejected", async () => {
  const { bluez } = await setup();
  expect(() => bluez.RequestAuthorization(path)).toThrow();
  expect(() => bluez.RequestPinCode(path)).toThrow();
  expect(() => bluez.RequestPasskey(path)).toThrow();
  expect(() => bluez.RequestConfirmation(path, 123)).toThrow();
});

test("only the selected device and the current web confirmation can complete pairing", async () => {
  const { adapter, agent, bluez, name, paired, result, state } = await setup();
  await adapter.pairDevice(address);
  await expect(adapter.requirePaired(address)).rejects.toThrow();
  expect(() => bluez.RequestConfirmation(path + "_00", 123)).toThrow();
  name.resolve({ value: "Device" });
  const request = bluez.RequestConfirmation(path, 123);
  expect(agent.pendingPin?.pin).toBe("000123");
  const requestId = agent.pendingPin?.requestId;
  expect(requestId).toBeTruthy();
  await expect(adapter.pairDevice(address)).rejects.toThrow("already in progress");
  expect(() => agent.confirmPairing("stale")).toThrow();
  await adapter.trustDevice(address);
  expect(state.trusted).toBeFalse();
  agent.confirmPairing(requestId);
  await request;
  paired.resolve();
  expect(await result.promise).toBe("paired");
  expect(state.trusted).toBeTrue();
  await bluez.AuthorizeService(path, RFCOMM_UUID);
  await expect(bluez.AuthorizeService(path, "other-service")).rejects.toThrow();
});

test("a silent Just Works completion is removed without trusting or connecting", async () => {
  const { adapter, paired, result, state } = await setup();
  await adapter.pairDevice(address);
  paired.resolve();
  expect(await result.promise).not.toBe("paired");
  expect(state.removed).toBeTrue();
  expect(state.trusted).toBeFalse();
});

test("SPP requires authentication and permits existing paired peers only", async () => {
  const { state, bluez, adapter } = await setup();
  await new RFCOMMServer().register();
  expect(state.profile).toMatchObject({
    RequireAuthentication: { value: true }, RequireAuthorization: { value: true },
  });
  await expect(bluez.AuthorizeService(path, RFCOMM_UUID)).rejects.toThrow();
  state.paired = true;
  await expect(adapter.pairDevice(address)).rejects.toThrow("unpaired");
  await adapter.requirePaired(address);
  await expect(adapter.requirePaired(address, true)).rejects.toThrow("trusted");
  state.trusted = true;
  await adapter.requirePaired(address, true);
  await bluez.AuthorizeService(path, RFCOMM_UUID);
});

test("Pi web UI rejects only its current request and cannot approve it later", async () => {
  const { adapter, bluez, paired, result, state } = await setup();
  const app = createBluetoothRoutes(new BluetoothService({
    platform: "linux",
    adapter,
    rfcommClient: createUnavailableBluetoothService().rfcommOutbound,
  }));
  const url = "http://localhost/api/bluetooth/";
  const decision = (action: string, requestId?: string) => app.handle(new Request(url + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
  }));
  await adapter.pairDevice(address);
  const request = bluez.RequestConfirmation(path, 42).catch((error: unknown) => error);
  const pending = await (await app.handle(new Request(url + "pairing-request"))).json();
  const { requestId } = pending.request;
  expect(pending.request.pin).toBe("000042");
  expect((await decision("pairing-confirm")).ok).toBeFalse();
  expect((await decision("pairing-reject", "old")).ok).toBeFalse();
  expect((await decision("pairing-reject", requestId)).ok).toBeTrue();
  expect(await request).toBeInstanceOf(Error);
  expect((await decision("pairing-confirm", requestId)).ok).toBeFalse();
  paired.reject(new Error("rejected"));
  expect(await result.promise).toBe("rejected");
  expect(state.trusted).toBeFalse();
});

test("a disconnected Pi web UI cannot approve a timed-out request, even if BlueZ completes late", async () => {
  const { adapter, agent, bluez, name, paired, result, state } = await setup();
  const app = createBluetoothRoutes(new BluetoothService({
    platform: "linux",
    adapter,
    rfcommClient: createUnavailableBluetoothService().rfcommOutbound,
  }));
  const url = "http://localhost/api/bluetooth/";
  jest.useFakeTimers();
  try {
    expect((await app.handle(new Request(url + "pair/" + address, { method: "POST" }))).ok).toBeTrue();
    name.resolve({ value: "Nocturne" });
    expect(() => bluez.RequestConfirmation("/org/bluez/hci0/dev_00_11_22_33_44_55", 42)).toThrow();
    const request = bluez.RequestConfirmation(path, 42).catch((error: unknown) => error);
    const pending = await app.handle(new Request(url + "pairing-request"));
    const { requestId } = (await pending.json()).request;
    expect(requestId).toBeTruthy();
    jest.advanceTimersByTime(59_999);
    expect(agent.pendingPin?.requestId).toBe(requestId);
    expect(state.trusted).toBeFalse();
    jest.advanceTimersByTime(1);
    expect(await request).toBeInstanceOf(Error);
    expect(state.cancelled).toBeTrue();
    const restored = await app.handle(new Request(url + "pairing-request"));
    expect(await restored.json()).toEqual({ pending: false, request: null });
    const late = await app.handle(new Request(url + "pairing-confirm", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
    }));
    expect(late.ok).toBeFalse();
    paired.resolve();
    expect(await result.promise).not.toBe("paired");
    expect(state.removed).toBeTrue();
    expect(state.trusted).toBeFalse();
  } finally {
    jest.useRealTimers();
  }
});
