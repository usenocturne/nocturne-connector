export const MDNS_ADDRESS = "224.0.0.251";
export const MDNS_PORT = 5353;
export const TYPE_A = 1;

export function encodeName(name: string): Buffer {
  const labels = name.split(".").filter(Boolean).map((label) => {
    const bytes = Buffer.from(label, "utf8");
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  return Buffer.concat([...labels, Buffer.from([0])]);
}

export function readName(packet: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let offset = start;
  let next = -1;
  let jumps = 0;
  let size = 1;
  for (;;) {
    const length = packet[offset];
    if (length === undefined) throw new Error("Truncated DNS name");
    if (length === 0) {
      return { name: labels.join("."), next: next === -1 ? offset + 1 : next };
    }
    if ((length & 0xc0) === 0xc0) {
      if (++jumps > 16) throw new Error("DNS name compression loop");
      if (next === -1) next = offset + 2;
      offset = packet.readUInt16BE(offset) & 0x3fff;
      continue;
    }
    size += length + 1;
    if (length > 63 || size > 255) throw new Error("Invalid DNS name");
    if (offset + 1 + length > packet.length) throw new Error("Truncated DNS name");
    labels.push(packet.toString("utf8", offset + 1, offset + 1 + length));
    offset += length + 1;
  }
}
