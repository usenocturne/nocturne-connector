import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Message, Variant } from "dbus-next";
import { BlueZAdapter } from "./dbus-adapter";

function discoveryFixture(errors: {
  filter?: Error;
  start?: Error;
  stop?: Error;
} = {}) {
  const adapter = new BlueZAdapter();
  const state = { discovering: false, filterAttempts: 0, filter: {} };
  Reflect.set(adapter, "dbus", { Variant });
  // Replace only the D-Bus boundary, without opening a real system bus.
  Reflect.set(adapter, "adapter", {
    async SetDiscoveryFilter(filter: object) {
      state.filter = filter;
      state.filterAttempts++;
      if (errors.filter) throw errors.filter;
    },
    async StartDiscovery() {
      if (errors.start) throw errors.start;
      state.discovering = true;
    },
    async StopDiscovery() {
      if (errors.stop) throw errors.stop;
      state.discovering = false;
    },
  });
  return { adapter, state };
}

describe("BlueZ discovery failure handling", () => {
  test("still starts and stops discovery when the optional filter is unsupported", async () => {
    const { adapter, state } = discoveryFixture({
      filter: new Error("org.bluez.Error.NotSupported"),
    });

    await adapter.startDiscovery();
    expect(state.filterAttempts).toBe(1);
    expect(state.discovering).toBe(true);
    await adapter.stopDiscovery();
    expect(state.discovering).toBe(false);
  });

  test.each([false, true])("propagates start failure when the optional filter fails: %s", async (filterFails) => {
    const failure = new Error("org.bluez.Error.NotReady");
    const { adapter, state } = discoveryFixture({
      start: failure,
      filter: filterFails ? new Error("org.bluez.Error.NotSupported") : undefined,
    });

    await expect(adapter.startDiscovery()).rejects.toBe(failure);
    expect(state.discovering).toBe(false);
  });

  test("propagates stop failure so callers cannot report discovery stopped", async () => {
    const failure = new Error("org.bluez.Error.Failed");
    const { adapter, state } = discoveryFixture({ stop: failure });

    await adapter.startDiscovery();
    await expect(adapter.stopDiscovery()).rejects.toBe(failure);
    expect(state.discovering).toBe(true);
  });

  test("rejects starting without an adapter and allows idempotent stop", async () => {
    const adapter = new BlueZAdapter();

    await expect(adapter.startDiscovery()).rejects.toThrow("Bluetooth adapter is unavailable");
    await adapter.stopDiscovery();
  });
});

test("the discovery filter marshals as a D-Bus variant dictionary", async () => {
  const { adapter, state } = discoveryFixture();
  await adapter.startDiscovery();
  const message = new Message({
    path: "/org/bluez/hci0", member: "SetDiscoveryFilter", signature: "a{sv}", body: [state.filter],
  });
  message.serial = 1;
  const { marshallMessage } = require("dbus-next/lib/marshall-compat");
  expect(() => marshallMessage(message)).not.toThrow();
  expect(state.filter).toEqual({
    Transport: new Variant("s", "auto"), DuplicateData: new Variant("b", true), RSSI: new Variant("n", -100),
  });
});

test("removing a BlueZ device detaches its proxy even across in-flight lookups", async () => {
  const manager = Object.assign(new EventEmitter(), { GetManagedObjects: async () => ({}) });
  const first = new EventEmitter();
  const late = new EventEmitter();
  const current = new EventEmitter();
  const proxies = [first, late, current];
  const bus = {
    async getProxyObject(_service: string, path: string) {
      const props = path.startsWith("/org/bluez/hci0/dev_") ? proxies.shift() : { Set: async () => {} };
      return { getInterface: () => path === "/" ? manager : props };
    },
  };
  const dbus: { systemBus(): object } = await import("dbus-next");
  const connect = spyOn(dbus, "systemBus").mockReturnValue(bus);
  try {
    const adapter = new BlueZAdapter();
    await adapter.initialize();
    const path = "/org/bluez/hci0/dev_AB";
    const add = () => manager.emit("InterfacesAdded", path, { "org.bluez.Device1": {} });
    const remove = () => manager.emit("InterfacesRemoved", path, ["org.bluez.Device1"]);
    add();
    await Promise.resolve();
    expect(first.listenerCount("PropertiesChanged")).toBe(1);
    remove();
    add();
    remove();
    add();
    await Promise.resolve();
    expect(first.listenerCount("PropertiesChanged")).toBe(0);
    expect(late.listenerCount("PropertiesChanged")).toBe(0);
    expect(current.listenerCount("PropertiesChanged")).toBe(1);
  } finally {
    connect.mockRestore();
  }
});
