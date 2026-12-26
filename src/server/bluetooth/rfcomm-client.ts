import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { read as fsRead, closeSync } from "fs";
import { createLogger } from "../utils/logger";
import { writeAllAsync } from "./async-fd-writer";

const log = createLogger("RFCOMMClient");

const AF_BLUETOOTH = 31;
const SOCK_STREAM = 1;
const BTPROTO_RFCOMM = 3;
const SOCK_NONBLOCK = 0x800;
const EALREADY = 114;
const EINPROGRESS = 115;
const POLLOUT = 4;
const POLLERR = 8;
const POLLHUP = 16;
const POLLNVAL = 32;
const CONNECT_TIMEOUT_MS = 15_000;
const SOL_SOCKET = 1;
const SO_ERROR = 4;
const F_SETFL = 4;
const SHUT_RDWR = 2;

interface SocketOps {
  socket(family: number, type: number, protocol: number): number;
  connect(fd: number, address: Pointer, size: number): number;
  __errno_location(): Pointer | null;
  poll(fds: Int32Array, count: number, timeout: number): number;
  getsockopt(fd: number, level: number, name: number, value: Int32Array, length: Uint32Array): number;
  fcntl(fd: number, command: number, flags: number): number;
  shutdown(fd: number, how: number): number;
  close(fd: number): number;
}

function openLibc() {
  return dlopen("libc.so.6", {
    socket: { args: ["i32", "i32", "i32"], returns: "i32" },
    connect: { args: ["i32", "ptr", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
    poll: { args: ["ptr", "usize", "i32"], returns: "i32" },
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
    fcntl: { args: ["i32", "i32", "i32"], returns: "i32" },
    shutdown: { args: ["i32", "i32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
  });
}

function parseAddress(address: string): Uint8Array {
  const sockaddr = new Uint8Array(10);
  new DataView(sockaddr.buffer).setUint16(0, AF_BLUETOOTH, true);
  const parts = address.split(":").map((h) => parseInt(h, 16));
  for (let i = 0; i < 6; i++) sockaddr[2 + i] = parts[5 - i];
  return sockaddr;
}

export type ClientDataHandler = (data: Buffer) => void;
export type ClientDisconnectHandler = (address: string) => void;

interface ClientWriteState {
  fd: number;
  generation: number;
  tail: Promise<void>;
}

export class RFCOMMClient {
  constructor(private readonly sockets: SocketOps = openLibc().symbols) {}
  private fd: number = -1;
  private onData: ClientDataHandler | null = null;
  private onDisconnect: ClientDisconnectHandler | null = null;
  private _connected = false;
  private _address = "";
  private _generation = 0;
  private writeState: ClientWriteState | null = null;

  setDataHandler(handler: ClientDataHandler): void {
    this.onData = handler;
  }

  setDisconnectHandler(handler: ClientDisconnectHandler): void {
    this.onDisconnect = handler;
  }

  get connected(): boolean {
    return this._connected;
  }

  get address(): string {
    return this._address;
  }

  async connect(address: string, channel?: number): Promise<void> {
    if (this._connected) {
      log.warn("Already connected, disconnecting first");
      this.disconnect();
    }

    const generation = ++this._generation;
    const targetChannel = channel ?? 2;
    this._address = address;

    log.info(`Connecting RFCOMM to ${address} channel ${targetChannel}`);

    const fd = this.sockets.socket(
      AF_BLUETOOTH,
      SOCK_STREAM | SOCK_NONBLOCK,
      BTPROTO_RFCOMM
    );
    if (fd < 0) {
      throw new Error(`Failed to create Bluetooth socket (returned ${fd})`);
    }

    const sockaddr = parseAddress(address);
    sockaddr[8] = targetChannel;

    try {
      const errno = this.sockets.__errno_location();
      if (!errno) throw new Error("Cannot read socket error");
      if (this.sockets.connect(fd, ptr(sockaddr), sockaddr.length) < 0) {
        const error = read.i32(errno);
        if (error !== EINPROGRESS && error !== EALREADY) {
          throw new Error(`connect errno ${error}`);
        }
        await this.waitForConnect(fd, errno, generation);
      }
      if (this.sockets.fcntl(fd, F_SETFL, 0) < 0) {
        throw new Error(`restoring blocking I/O failed: ${read.i32(errno)}`);
      }
    } catch (error) {
      this.sockets.close(fd);
      throw new Error(`RFCOMM connect to ${address} channel ${targetChannel} failed: ${error}`, { cause: error });
    }

    this.fd = fd;
    this._connected = true;
    this.writeState = {
      fd,
      generation: this._generation,
      tail: Promise.resolve(),
    };
    log.info(`RFCOMM connected to ${address} channel ${targetChannel}, fd=${fd}`);

    this.startReadLoop(fd, address);
  }

  private async waitForConnect(fd: number, errno: Pointer, generation: number): Promise<void> {
    const descriptor = new Int32Array([fd, POLLOUT]);
    const deadline = performance.now() + CONNECT_TIMEOUT_MS;
    while (true) {
      const ready = this.sockets.poll(descriptor, 1, 0);
      if (ready < 0) throw new Error(`poll errno ${read.i32(errno)}`);
      if (ready > 0) break;
      if (performance.now() >= deadline) throw new Error("connect timed out");
      await Bun.sleep(25);
      if (generation !== this._generation) throw new Error("cancelled");
    }

    const result = new Int32Array(1);
    const length = new Uint32Array([result.byteLength]);
    if (this.sockets.getsockopt(fd, SOL_SOCKET, SO_ERROR, result, length) < 0) {
      throw new Error(`getsockopt errno ${read.i32(errno)}`);
    }
    if (result[0]) throw new Error(`connect errno ${result[0]}`);
    const events = descriptor[1] >>> 16;
    if (!(events & POLLOUT) || (events & (POLLERR | POLLHUP | POLLNVAL))) {
      throw new Error(`socket not writable after connect (poll events ${events})`);
    }
  }

  private startReadLoop(fd: number, address: string): void {
    const gen = this._generation;
    const buf = Buffer.alloc(4096);

    const doRead = () => {
      if (gen !== this._generation) return;

      fsRead(fd, buf, 0, buf.length, null, (err, bytesRead) => {
        if (gen !== this._generation) return;

        if (err) {
          log.warn(`RFCOMM read error for ${address}: ${err.message}`);
          this.finishReadLoop(fd, address);
          return;
        }

        if (!bytesRead) {
          log.info(`RFCOMM read loop ended for ${address}`);
          this.finishReadLoop(fd, address);
          return;
        }

        this.onData?.(Buffer.from(buf.subarray(0, bytesRead)));
        doRead();
      });
    };

    doRead();
  }

  private finishReadLoop(fd: number, address: string): void {
    if (this.fd === fd) {
      try {
        closeSync(fd);
      } catch (error) {
        log.warn("Unable to close RFCOMM socket", error);
      }
      this.fd = -1;
    }
    this._connected = false;
    this._generation++;
    this.writeState = null;
    this.onDisconnect?.(address);
  }

  write(data: Buffer | Uint8Array): Promise<void> {
    const state = this.writeState;
    if (!state || this.fd < 0 || !this._connected) {
      throw new Error("Not connected");
    }
    const buffer = Buffer.from(data);
    const isCurrent = () =>
      this.writeState === state &&
      this.fd === state.fd &&
      this._generation === state.generation &&
      this._connected;
    const write = state.tail
      .catch((error) => {
        log.warn(`Previous RFCOMM write failed: ${error}`);
      })
      .then(() => writeAllAsync(state.fd, buffer, isCurrent));
    state.tail = write;
    return write;
  }

  disconnect(): void {
    this._generation++;
    if (this.fd >= 0) {
      if (this.sockets.shutdown(this.fd, SHUT_RDWR) < 0) {
        log.debug("RFCOMM shutdown failed, closing the descriptor");
      }
      try {
        closeSync(this.fd);
      } catch (error) {
        log.warn("Unable to close RFCOMM socket", error);
      }
      this.fd = -1;
    }
    this._connected = false;
    this.writeState = null;
  }
}
