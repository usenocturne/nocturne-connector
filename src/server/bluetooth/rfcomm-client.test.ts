import { expect, spyOn, test } from "bun:test";
import { dlopen, ptr } from "bun:ffi";
import { closeSync, read } from "node:fs";
import { RFCOMMClient } from "./rfcomm-client";

function pendingDial(connectErrno = 115, socketError = 111, events = 4) {
  const errno = new Int32Array([connectErrno]);
  const closed: number[] = [];
  let polls = 0;
  let type = 0;
  const client = new RFCOMMClient({
    socket(_family, flags) {
      type = flags;
      return 41;
    },
    __errno_location: () => ptr(errno),
    connect: () => -1,
    poll(fds, _count, timeout) {
      expect(timeout).toBe(0);
      if (++polls === 1) return 0;
      fds[1] |= events << 16;
      return 1;
    },
    getsockopt(_fd, _level, _name, value) {
      value[0] = socketError;
      return 0;
    },
    fcntl: () => 0,
    shutdown: () => 0,
    close(fd) {
      closed.push(fd);
      return 0;
    },
  });
  return { client, closed, type: () => type, polls: () => polls };
}

test.each([115, 114])("a pending RFCOMM dial (errno %i) yields and reports SO_ERROR", async (errno) => {
  const dial = pendingDial(errno);
  const connecting = dial.client.connect("AA:BB:CC:DD:EE:FF");
  expect(dial.type() & 0x800).toBe(0x800);
  await Bun.sleep(1);
  expect(dial.closed).toEqual([]);
  await expect(connecting).rejects.toThrow("111");
  expect(dial.closed).toEqual([41]);
  expect(dial.client.connected).toBeFalse();
});

test("a terminal SO_ERROR of 114 closes the socket so the service can redial", async () => {
  const dial = pendingDial(115, 114);
  await expect(dial.client.connect("AA:BB:CC:DD:EE:FF")).rejects.toThrow("114");
  expect(dial.closed).toEqual([41]);
  expect(dial.client.connected).toBeFalse();
});

test("a hangup after EALREADY cannot report a successful connection with zero SO_ERROR", async () => {
  const dial = pendingDial(114, 0, 16);
  await expect(dial.client.connect("AA:BB:CC:DD:EE:FF")).rejects.toThrow("not writable");
  expect(dial.closed).toEqual([41]);
  expect(dial.client.connected).toBeFalse();
});

test("a terminal connect error closes immediately without polling", async () => {
  const dial = pendingDial(111);
  await expect(dial.client.connect("AA:BB:CC:DD:EE:FF")).rejects.toThrow("111");
  expect(dial.polls()).toBe(0);
  expect(dial.closed).toEqual([41]);
});

test("an EALREADY socket that never becomes writable has a deadline", async () => {
  const dial = pendingDial(114);
  const now = spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(15_001);
  try {
    await expect(dial.client.connect("AA:BB:CC:DD:EE:FF")).rejects.toThrow("timed out");
    expect(dial.polls()).toBe(1);
    expect(dial.closed).toEqual([41]);
  } finally {
    now.mockRestore();
  }
});

test("an abandoned dial closes without resuming on a reused descriptor", async () => {
  const dial = pendingDial();
  const connecting = dial.client.connect("AA:BB:CC:DD:EE:FF");
  dial.client.disconnect();
  await expect(connecting).rejects.toThrow("cancelled");
  expect(dial.polls()).toBe(1);
  expect(dial.closed).toEqual([41]);
});

async function checkSocketPair(connectErrno: number) {
  const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
    socketpair: { args: ["i32", "i32", "i32", "ptr"], returns: "i32" },
    dup: { args: ["i32"], returns: "i32" },
    shutdown: { args: ["i32", "i32"], returns: "i32" },
  });
  const pair = new Int32Array(2);
  expect(libc.symbols.socketpair(1, 1, 0, ptr(pair))).toBe(0);
  const held = libc.symbols.dup(pair[0]);
  const errno = new Int32Array([connectErrno]);
  let connects = 0;
  let checkedSocket = -1;
  const sockets = {
    socket: () => pair[0],
    __errno_location: () => ptr(errno),
    connect: () => { connects++; return connectErrno ? -1 : 0; },
    poll(fds: Int32Array) {
      fds[1] |= 4 << 16;
      return 1;
    },
    getsockopt(fd: number) { checkedSocket = fd; return 0; },
    fcntl: () => 0,
    close: () => -1,
    shutdown: libc.symbols.shutdown,
  };
  const client = new RFCOMMClient(sockets);
  try {
    await client.connect("AA:BB:CC:DD:EE:FF");
    expect(connects).toBe(1);
    expect(checkedSocket).toBe(connectErrno ? pair[0] : -1);
    expect(client.connected).toBeTrue();
    const eof = new Promise<number>((resolve, reject) => {
      read(pair[1], Buffer.alloc(1), 0, 1, null, (err, bytes) => err ? reject(err) : resolve(bytes));
    });
    client.disconnect();
    expect(await Promise.race([eof, Bun.sleep(250).then(() => -1)])).toBe(0);
  } finally {
    client.disconnect();
    closeSync(held);
    closeSync(pair[1]);
    libc.close();
  }
}

test.skipIf(process.platform === "win32")("disconnect wakes a peer despite an outstanding socket reference", () => checkSocketPair(0));
test.skipIf(process.platform === "win32")("EALREADY completes on the original writable socket", () => checkSocketPair(114));
