import dgram from "node:dgram";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { createLogger } from "../utils/logger";
import { encodeName, MDNS_ADDRESS, MDNS_PORT, readName, TYPE_A } from "../utils/mdns";

const log = createLogger("HostnameResponder");
const ANY = 255;
const IN = 1;
const QU = 0x8000;
const CACHE_FLUSH = 0x8000;
const ADDRESS_TTL = 120;

type Lan = Pick<NetworkInterfaceInfo, "address" | "netmask">;
type Peer = Pick<dgram.RemoteInfo, "address" | "port">;

function ipv4(address: string): number {
  return address.split(".").reduce((ip, octet) => (ip << 8) | Number(octet), 0) >>> 0;
}

function hasFreshAnswer(packet: Buffer, offset: number, host: string, ip: number) {
  const answers = packet.readUInt16BE(6);
  for (let i = 0; i < answers; i++) {
    const { name, next } = readName(packet, offset);
    const length = packet.readUInt16BE(next + 8);
    if (name.toLowerCase() === host && packet.readUInt16BE(next) === TYPE_A &&
        (packet.readUInt16BE(next + 2) & ~CACHE_FLUSH) === IN &&
        packet.readUInt32BE(next + 4) >= ADDRESS_TTL / 2 &&
        length === 4 && packet.readUInt32BE(next + 10) === ip) return true;
    offset = next + 10 + length;
  }
  return false;
}

function answerQuery(packet: Buffer, peer: Peer, host: string, lan: Lan) {
  if (packet.length < 12 || packet.length > 9000 || (packet.readUInt16BE(2) & 0xf80f)) return;
  const ip = ipv4(lan.address);
  if (!peer.port || ((ip ^ ipv4(peer.address)) & ipv4(lan.netmask)) !== 0) return;

  const questions = packet.readUInt16BE(4);
  let offset = 12;
  let destination: Peer | undefined;
  const legacy = peer.port !== MDNS_PORT;
  for (let i = 0; i < questions; i++) {
    const { name, next } = readName(packet, offset);
    const type = packet.readUInt16BE(next);
    const flags = packet.readUInt16BE(next + 2);
    offset = next + 4;
    const klass = flags & ~QU;
    if (name.toLowerCase() !== host || (type !== TYPE_A && type !== ANY)) continue;
    if (klass !== IN && klass !== ANY) continue;
    if (!legacy && !(flags & QU)) destination = { address: MDNS_ADDRESS, port: MDNS_PORT };
    else destination ??= peer;
  }
  if (!destination || (!legacy && hasFreshAnswer(packet, offset, host, ip))) return;

  const header = legacy ? Buffer.from(packet.subarray(0, offset)) : Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 6);
  header.fill(0, 8, 12);
  const record = Buffer.alloc(14);
  record.writeUInt16BE(TYPE_A, 0);
  record.writeUInt16BE(legacy ? IN : IN | CACHE_FLUSH, 2);
  record.writeUInt32BE(legacy ? 10 : ADDRESS_TTL, 4);
  record.writeUInt16BE(4, 8);
  record.writeUInt32BE(ip, 10);
  return { destination, data: Buffer.concat([header, encodeName(host), record]) };
}

function joinGroup(socket: dgram.Socket, address: string) {
  socket.setTTL(255);
  socket.setMulticastTTL(255);
  socket.setMulticastInterface(address);
  if (Object.is(socket.addMembership(MDNS_ADDRESS, address), false)) {
    throw new Error("Failed to join the mDNS group");
  }
}

export function startHostnameResponder({
  platform = process.platform,
  getHostname = hostname,
  getInterfaces = networkInterfaces,
  createSocket = () => dgram.createSocket({ type: "udp4", reuseAddr: true }),
} = {}) {
  if (platform !== "linux") return;
  const host = `${getHostname().toLowerCase()}.local`;
  let active: { lan: Lan; socket: dgram.Socket } | undefined;
  let retrying = false;

  function close(error?: unknown) {
    const socket = active?.socket;
    active = undefined;
    socket?.close();
    if (error && !retrying) {
      log.warn("Unable to serve mDNS, will retry", error);
      retrying = true;
    }
  }

  function refresh() {
    try {
      const { wlan0 = [], eth0 = [] } = getInterfaces();
      const lan = [...wlan0, ...eth0].find((entry) => entry.family === "IPv4" && !entry.internal);
      if (active?.lan.address === lan?.address && active?.lan.netmask === lan?.netmask) return;
      close();
      if (!lan) return;

      const socket = createSocket();
      active = { lan, socket };
      socket.on("error", (error) => {
        if (active?.socket === socket) close(error);
      });
      socket.on("message", (packet, peer) => {
        if (active?.socket !== socket) return;
        try {
          const reply = answerQuery(packet, peer, host, lan);
          if (!reply) return;
          const { address, port } = reply.destination;
          socket.send(reply.data, port, address, (error) => {
            if (error) log.debug("mDNS reply failed", error);
          });
        } catch (error) {
          log.debug("Ignoring invalid mDNS query", error);
        }
      });
      socket.bind(MDNS_PORT, () => {
        if (active?.socket !== socket) return;
        try {
          joinGroup(socket, lan.address);
          retrying = false;
          log.info(`Serving ${host} at ${lan.address}`);
        } catch (error) {
          close(error);
        }
      });
    } catch (error) {
      close(error);
    }
  }

  refresh();
  const timer = setInterval(refresh, 5_000);
  timer.unref();
  return {
    refresh,
    stop() {
      clearInterval(timer);
      close();
    },
  };
}
