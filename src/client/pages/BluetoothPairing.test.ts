import { expect, spyOn, test } from "bun:test";
import { runDeviceAction } from "./BluetoothPairing";

test.each(["pair", "unpair", "connect", "disconnect"] as const)(
  "Bluetooth %s handles a rejected request and shows its error",
  async (action) => {
    const request = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ error: "Device unavailable" }, { status: 500 }),
    );
    const messages: Array<string | null> = [];
    try {
      await runDeviceAction(action, "A", (message) => messages.push(message), async () => {});
      expect(messages.at(-1)).toBe("Device unavailable");
    } finally {
      request.mockRestore();
    }
  },
);

test("Pi Pair starts pairing without trusting a device before confirmation", async () => {
  const request = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true }));
  try {
    await runDeviceAction("pair", "A", () => {}, async () => {});
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe("/api/bluetooth/pair/A");
  } finally {
    request.mockRestore();
  }
});
