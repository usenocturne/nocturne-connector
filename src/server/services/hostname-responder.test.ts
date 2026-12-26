import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import dgram from "node:dgram";
import type { NetworkInterfaceInfo } from "node:os";
import { startHostnameResponder } from "./hostname-responder";

const name = Buffer.from("\x12nocturne-connector\x05local\0");
const peer = { address: "192.168.1.2", port: 5353 };

function query(question = "00010001", host = name) {
  return Buffer.concat([
    Buffer.from("000000000001000000000000", "hex"), host, Buffer.from(question, "hex"),
  ]);
}

function lan(address: string): NetworkInterfaceInfo {
  return { family: "IPv4", internal: false, address, netmask: "255.255.255.0", mac: "", cidr: null };
}

function fakeSocket() {
  const sent: { data: Buffer; port: number; address: string }[] = [];
  const methods = {
    bind: mock((_port: number, ready: () => void) => ready()),
    setTTL: mock((ttl: number) => ttl),
    setMulticastTTL: mock((ttl: number) => ttl),
    setMulticastInterface: mock((_address: string) => undefined),
    addMembership: mock((_group: string, _interface: string) => true),
    send: (data: Buffer, port: number, address: string) => sent.push({ data, port, address }),
    close: mock(() => undefined),
  };
  const socket = Object.assign(dgram.createSocket("udp4"), methods);
  function receive(data: Buffer, from = peer) {
    socket.emit("message", data, { ...from, family: "IPv4", size: data.length });
  }
  return { socket, ...methods, sent, receive };
}

let service: ReturnType<typeof startHostnameResponder>;
afterEach(() => service?.stop());

function start(interfaces: Record<string, NetworkInterfaceInfo[]> = { wlan0: [lan("192.168.1.50")] }) {
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  service = startHostnameResponder({
    platform: "linux",
    getHostname: () => "Nocturne-Connector",
    getInterfaces: () => interfaces,
    createSocket() {
      const next = fakeSocket();
      sockets.push(next);
      return next.socket;
    },
  });
  return sockets;
}

describe("Pi hostname mDNS", () => {
  test("joins the LAN and multicasts one authoritative cache-flushing A record", () => {
    const [socket] = start();
    expect(socket.bind).toHaveBeenCalledWith(5353, expect.any(Function));
    expect(socket.addMembership).toHaveBeenCalledWith("224.0.0.251", "192.168.1.50");
    expect(socket.setMulticastInterface).toHaveBeenCalledWith("192.168.1.50");
    expect(socket.setMulticastTTL).toHaveBeenCalledWith(255);
    expect(socket.setTTL).toHaveBeenCalledWith(255);
    socket.receive(query());
    expect(socket.sent).toEqual([{
      address: "224.0.0.251", port: 5353,
      data: Buffer.concat([
        Buffer.from("000084000000000100000000", "hex"), name,
        Buffer.from("00018001000000780004c0a80132", "hex"),
      ]),
    }]);
  });

  test("answers a compressed QU question after AAAA by unicast", () => {
    const [socket] = start();
    const packet = Buffer.concat([
      query("001c8001", Buffer.from("\x12NOCTURNE-CONNECTOR\x05local\0")),
      Buffer.from("c00c00018001", "hex"),
    ]);
    packet.writeUInt16BE(2, 4);
    socket.receive(packet);
    expect(socket.sent).toEqual([{ ...peer, data: expect.any(Buffer) }]);
    expect(socket.sent[0].data.subarray(0, 12).toString("hex")).toBe("000084000000000100000000");
  });

  test("echoes the ID and question with a short TTL for legacy unicast ANY queries", () => {
    const [socket] = start();
    const packet = query("00ff0001");
    packet.writeUInt16BE(0x1234);
    socket.receive(packet, { ...peer, port: 51123 });
    expect(socket.sent).toEqual([{
      address: peer.address, port: 51123,
      data: Buffer.concat([
        Buffer.from("123484000001000100000000", "hex"), packet.subarray(12), name,
        Buffer.from("000100010000000a0004c0a80132", "hex"),
      ]),
    }]);
  });

  test("suppresses a known answer only while its address matches and half the TTL remains", () => {
    const [socket] = start();
    const packet = Buffer.concat([query(), Buffer.from("c00c000100010000003c0004c0a80132", "hex")]);
    packet.writeUInt16BE(1, 6);
    socket.receive(packet);
    expect(socket.sent).toHaveLength(0);
    packet.writeUInt32BE(59, packet.length - 10);
    socket.receive(packet);
    expect(socket.sent).toHaveLength(1);
    packet.writeUInt32BE(120, packet.length - 10);
    packet[packet.length - 1] = 49;
    socket.receive(packet);
    expect(socket.sent).toHaveLength(2);
  });

  test("ignores replies, unrelated questions, malformed input and off-link sources", () => {
    const [socket] = start();
    const response = query();
    response.writeUInt16BE(0x8400, 2);
    socket.receive(response);
    socket.receive(query("001c0001"));
    socket.receive(query("00010003"));
    socket.receive(query("00010001", Buffer.from("\x05other\x05local\0")));
    socket.receive(query("00010001", Buffer.from("c00c", "hex")));
    socket.receive(query().subarray(0, -1));
    socket.receive(query(), { address: "172.16.42.2", port: 5353 });
    expect(socket.sent).toHaveLength(0);
    socket.receive(query());
    expect(socket.sent).toHaveLength(1);
  });

  test("waits for DHCP, ignores USB, and replaces stale sockets on address changes or errors", () => {
    const interfaces: Record<string, NetworkInterfaceInfo[]> = { usb0: [lan("172.16.42.1")] };
    const sockets = start(interfaces);
    expect(sockets).toHaveLength(0);
    interfaces.eth0 = [lan("192.168.1.10")];
    service?.refresh();
    service?.refresh();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].addMembership).toHaveBeenCalledWith("224.0.0.251", "192.168.1.10");
    interfaces.eth0 = [lan("192.168.1.11")];
    service?.refresh();
    expect(sockets[0].close).toHaveBeenCalledTimes(1);
    sockets[0].receive(query());
    expect(sockets[0].sent).toHaveLength(0);
    sockets[1].receive(query());
    expect(sockets[1].sent[0].data.subarray(-4)).toEqual(Buffer.from([192, 168, 1, 11]));
    sockets[1].socket.emit("error", new Error("Network down"));
    expect(sockets[1].close).toHaveBeenCalledTimes(1);
    service?.refresh();
    expect(sockets).toHaveLength(3);
    delete interfaces.eth0;
    service?.refresh();
    expect(sockets[2].close).toHaveBeenCalledTimes(1);
  });

  test("switches from Wi-Fi to another subnet after link loss and ignores the old LAN", () => {
    const interfaces: Record<string, NetworkInterfaceInfo[]> = { wlan0: [lan("192.168.1.50")] };
    jest.useFakeTimers();
    try {
      const sockets = start(interfaces);
      delete interfaces.wlan0;
      jest.advanceTimersByTime(5_000);
      expect(sockets[0].close).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);

      interfaces.eth0 = [lan("10.0.0.20")];
      jest.advanceTimersByTime(5_000);
      expect(sockets).toHaveLength(2);
      const [wifi, ethernet] = sockets;
      expect(ethernet.addMembership).toHaveBeenCalledWith("224.0.0.251", "10.0.0.20");
      wifi.receive(query());
      ethernet.receive(query());
      expect(wifi.sent).toBeEmpty();
      expect(ethernet.sent).toBeEmpty();
      ethernet.receive(query(), { address: "10.0.0.42", port: 5353 });
      expect(ethernet.sent).toHaveLength(1);
      expect(ethernet.sent[0].data.subarray(-4)).toEqual(Buffer.from([10, 0, 0, 20]));
    } finally {
      jest.useRealTimers();
    }
  });

  test("retries a rejected multicast membership without failing server startup", () => {
    const failed = fakeSocket();
    failed.addMembership.mockReturnValue(false);
    const next = fakeSocket();
    const createSocket = mock(() => next.socket).mockReturnValueOnce(failed.socket);
    service = startHostnameResponder({
      platform: "linux",
      getHostname: () => "nocturne-connector",
      getInterfaces: () => ({ wlan0: [lan("192.168.1.50")] }),
      createSocket,
    });
    expect(failed.close).toHaveBeenCalledTimes(1);
    service?.refresh();
    next.receive(query());
    expect(next.sent).toHaveLength(1);
  });

  test("does not inspect or expose a desktop network", () => {
    const getInterfaces = mock(() => ({}));
    for (const platform of ["win32", "darwin"] as const) {
      expect(startHostnameResponder({ platform, getInterfaces })).toBeUndefined();
    }
    expect(getInterfaces).not.toHaveBeenCalled();
  });
});
