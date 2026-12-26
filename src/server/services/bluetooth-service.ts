import { BlueZAdapter } from "../bluetooth/dbus-adapter";
import type { BluetoothDevice } from "../bluetooth/types";
import { RFCOMMServer, type RFCOMMConnection } from "../bluetooth/rfcomm-server";
import { RFCOMMClient } from "../bluetooth/rfcomm-client";
import { PairingAgent, type PairingPinEvent } from "../bluetooth/pairing-agent";
import { createLogger } from "../utils/logger";

const log = createLogger("BluetoothService");

export type BluetoothEventType =
  | "deviceFound"
  | "deviceUpdated"
  | "devicePaired"
  | "deviceConnected"
  | "deviceDisconnected"
  | "adapterStatus"
  | "agent"
  | "pairingCancelled";

export interface BluetoothAdapterStatus {
  powered: boolean;
  discovering: boolean;
  address: string;
}

export interface BluetoothAdapterLike {
  readonly pairingAgent?: PairingAgentLike;
  requirePaired?(address: string, requireTrusted?: boolean): Promise<void>;
  initialize(): Promise<void>;
  powerOn(): Promise<void>;
  powerOff(): Promise<void>;
  setDiscoverable(enabled: boolean): Promise<void>;
  setPairable(enabled: boolean): Promise<void>;
  startDiscovery(): Promise<void>;
  stopDiscovery(): Promise<void>;
  getDevices(): Promise<BluetoothDevice[]>;
  pairDevice(address: string): Promise<void>;
  trustDevice(address: string): Promise<void>;
  removeDevice(address: string): Promise<void>;
  getAdapterStatus(): Promise<BluetoothAdapterStatus>;
  setOnPairComplete(handler: (address: string) => void): void;
  setOnPairFailed?(handler: (address: string, error: string) => void): void;
  setOnDeviceConnected(handler: (address: string) => void): void;
  setOnDeviceFound(handler: (device: BluetoothDevice) => void): void;
  setOnDeviceUpdated(handler: (device: BluetoothDevice) => void): void;
  setOnAdapterStatus?(handler: (status: BluetoothAdapterStatus) => void): void;
}

export interface RFCOMMServerLike {
  setConnectionHandler(handler: (conn: RFCOMMConnection) => void): void;
  setDisconnectionHandler(handler: (devicePath: string) => void): void;
  setDataHandler(handler: (devicePath: string, data: Buffer) => void): void;
  register(): Promise<void>;
  writeToDevice(devicePath: string, data: Buffer): Promise<void>;
  getConnections(): Map<string, RFCOMMConnection>;
  disconnectDevice?(address: string): boolean | Promise<boolean>;
}

export interface RFCOMMClientLike {
  readonly connected: boolean;
  readonly address: string;
  setDataHandler(handler: (data: Buffer) => void): void;
  setDisconnectHandler(handler: (address: string) => void): void;
  setConnectionHandler?(handler: (address: string) => void): void;
  connect(address: string, channel?: number): Promise<void>;
  write(data: Buffer | Uint8Array): Promise<void>;
  disconnect(): void | Promise<void>;
}

export interface PairingAgentLike {
  readonly pendingPin: PairingPinEvent | null;
  setOnPinDisplay(handler: (event: PairingPinEvent) => void): void;
  setOnPairingCancelled(handler: (error?: string) => void): void;
  register(): Promise<void>;
  confirmPairing(requestId?: string): void | Promise<void>;
  rejectPairing(requestId?: string): void | Promise<void>;
}

export interface BluetoothTimerHandle {
  cancel(): void;
}

export interface BluetoothTimerScheduler {
  setTimeout(
    callback: () => void | Promise<void>,
    delayMs: number
  ): BluetoothTimerHandle;
  clearTimeout(handle: BluetoothTimerHandle): void;
}

export interface BluetoothServiceDependencies {
  platform?: NodeJS.Platform;
  adapter?: BluetoothAdapterLike;
  rfcommServer?: RFCOMMServerLike;
  rfcommClient?: RFCOMMClientLike;
  pairingAgent?: PairingAgentLike;
  timers?: BluetoothTimerScheduler;
  reconnectDelaysMs?: readonly number[];
  scanDurationMs?: number;
}

const systemTimers: BluetoothTimerScheduler = {
  setTimeout(callback, delayMs) {
    const timer = setTimeout(() => {
      void callback();
    }, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
  clearTimeout(handle) {
    handle.cancel();
  },
};

const DEFAULT_RECONNECT_DELAYS_MS = [
  1_000,
  2_000,
  4_000,
  8_000,
  16_000,
  30_000,
] as const;
const WINDOWS_SCAN_DURATION_MS = 30_000;
const PI_SCAN_DURATION_MS = 60_000;

interface OutboundTarget {
  address: string;
  channel: number;
}

interface ReconnectTarget extends OutboundTarget {
  windowsStartup?: boolean;
}

export class BluetoothService {
  private readonly windowsHost: boolean;
  private adapter: BluetoothAdapterLike;
  private rfcomm: RFCOMMServerLike;
  private rfcommClient: RFCOMMClientLike;
  private agent: PairingAgentLike;
  private timers: BluetoothTimerScheduler;
  private reconnectDelaysMs: readonly number[];
  private eventListeners: ((event: BluetoothEventType, data: any) => void)[] = [];
  private _initialized = false;
  private autoConnectTimer: BluetoothTimerHandle | null = null;
  private reconnectTimer: BluetoothTimerHandle | null = null;
  private reconnectAttempt = 0;
  private reconnectTarget: ReconnectTarget | null = null;
  private lastOutboundTarget: OutboundTarget | null = null;
  private piDial: OutboundTarget | null = null;
  private piStartupPending = false;
  private windowsStartupGeneration = 0;
  private windowsStartupDial: { address: string; owner: ReconnectTarget } | null = null;
  private windowsStartupAllowed = true;
  private windowsRadioOffline = false;
  private piPairing = false;
  private confirming: { request: PairingPinEvent; paired: boolean } | null = null;
  private rfcommClientReportsConnections = false;
  private initializationRetryTimer: BluetoothTimerHandle | null = null;
  private initializationInFlight = false;
  private scanTimer: BluetoothTimerHandle | null = null;
  private piScanQueue = Promise.resolve();
  private readonly scanDurationMs: number;
  private readonly suppressedOutboundAddresses = new Set<string>();

  constructor(dependencies: BluetoothServiceDependencies = {}) {
    this.windowsHost = (dependencies.platform ?? process.platform) === "win32";
    this.adapter = dependencies.adapter ?? new BlueZAdapter();
    this.rfcomm = dependencies.rfcommServer ?? new RFCOMMServer();
    this.rfcommClient = dependencies.rfcommClient ?? new RFCOMMClient();
    this.agent = dependencies.pairingAgent ?? this.adapter.pairingAgent ?? new PairingAgent();
    this.timers = dependencies.timers ?? systemTimers;
    this.reconnectDelaysMs =
      dependencies.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.scanDurationMs = dependencies.scanDurationMs ??
      (this.windowsHost ? WINDOWS_SCAN_DURATION_MS : PI_SCAN_DURATION_MS);

    if (this.reconnectDelaysMs.length === 0) {
      throw new Error("reconnectDelaysMs must contain at least one delay");
    }
    if (!Number.isFinite(this.scanDurationMs) || this.scanDurationMs <= 0) {
      throw new Error("scanDurationMs must be a positive duration");
    }
  }

  get rfcommServer(): RFCOMMServerLike {
    return this.rfcomm;
  }

  get rfcommOutbound(): RFCOMMClientLike {
    return this.rfcommClient;
  }

  get usesWindowsRouteSemantics(): boolean {
    return this.windowsHost;
  }

  onEvent(listener: (event: BluetoothEventType, data: any) => void): void {
    this.eventListeners.push(listener);
  }

  private emit(event: BluetoothEventType, data: any): void {
    for (const listener of this.eventListeners) listener(event, data);
  }

  get pendingPairingPin(): PairingPinEvent | null {
    return this.agent.pendingPin;
  }

  async confirmPairing(requestId?: string): Promise<void> {
    const request = this.pendingPairingPin;
    if (!this.windowsHost || !request || request.requestId !== requestId || this.confirming?.request === request) {
      return this.agent.confirmPairing(requestId);
    }
    const confirmation = { request, paired: false };
    this.confirming = confirmation;
    try {
      await this.agent.confirmPairing(requestId);
    } finally {
      if (this.confirming === confirmation) this.confirming = null;
      if (confirmation.paired) this.emit("devicePaired", { address: request.address });
    }
  }

  async rejectPairing(requestId?: string): Promise<void> {
    await this.agent.rejectPairing(requestId);
  }

  async initialize(): Promise<void> {
    if (this._initialized || this.initializationInFlight) return;
    this.initializationInFlight = true;
    try {
      await this.adapter.initialize();
      await this.powerOn();
      if (this.windowsHost) await this.adapter.setPairable(true);

      this.agent.setOnPinDisplay((event) => {
        log.info(`PIN display: ${event.address} (${event.name})`);
        this.emit("agent", event);
      });
      this.agent.setOnPairingCancelled((error) => {
        log.info("Pairing cancelled by remote device");
        this.emit("pairingCancelled", error ? { error } : {});
      });

      await this.agent.register();

      this.adapter.setOnPairComplete((address) => this.handlePairComplete(address));
      this.adapter.setOnPairFailed?.((address, error) => {
        this.piPairing = false;
        this.emit("pairingCancelled", { error: `Pairing with ${address} failed: ${error}` });
      });

      this.adapter.setOnDeviceConnected((address) => this.handleDeviceConnected(address));
      this.adapter.setOnDeviceFound((device) => {
        this.emit("deviceFound", device);
      });
      this.adapter.setOnDeviceUpdated((device) => {
        this.emit("deviceUpdated", device);
      });
      if (this.windowsHost) {
        this.adapter.setOnAdapterStatus?.((status) => this.handleWindowsAdapterStatus(status));
      }

      this.rfcomm.setConnectionHandler((conn) => this.handleInboundConnection(conn));
      this.rfcomm.setDisconnectionHandler((devicePath) => {
        log.info(`Inbound RFCOMM disconnected: ${devicePath}`);
        this.emit("deviceDisconnected", { devicePath });
      });

      this.rfcommClient.setDisconnectHandler((address) => {
        log.info(`Outbound RFCOMM disconnected from ${address}`);
        this.emit("deviceDisconnected", {
          address,
          devicePath: outboundPath(address),
        });

        const matchesLastTarget = this.windowsHost
          ? this.lastOutboundTarget &&
            sameAddress(this.lastOutboundTarget.address, address)
          : this.lastOutboundTarget?.address === address;
        if (matchesLastTarget && this.lastOutboundTarget) {
          this.scheduleReconnect(this.lastOutboundTarget);
        }
      });

      if (this.windowsHost && this.rfcommClient.setConnectionHandler) {
        this.rfcommClientReportsConnections = true;
        this.rfcommClient.setConnectionHandler((address) => this.handleNativeOutboundConnection(address));
      }

      await this.rfcomm.register();
      this._initialized = true;
      if (this.initializationRetryTimer) {
        this.timers.clearTimeout(this.initializationRetryTimer);
        this.initializationRetryTimer = null;
      }
      log.info("Bluetooth service initialized");
      if (this.windowsHost) {
        await this.recoverWindowsStartup();
      } else {
        await this.recoverPiStartup();
      }
    } catch (err) {
      log.warn(`Bluetooth init failed (expected on dev): ${err}`);
      if (this.windowsHost && !this._initialized) {
        this.scheduleInitializationRetry();
      }
    } finally {
      this.initializationInFlight = false;
    }
  }

  private scheduleInitializationRetry(): void {
    if (this.initializationRetryTimer) return;
    this.initializationRetryTimer = this.timers.setTimeout(() => {
      this.initializationRetryTimer = null;
      void this.initialize();
    }, 5_000);
  }

  private handlePairComplete(address: string): void {
    if (this.confirming?.request.address === address) this.confirming.paired = true;
    else this.emit("devicePaired", { address });

    if (this.windowsHost) {
      this.suppressedOutboundAddresses.delete(normalizeAddress(address));
      log.info(`Pairing complete for ${address}, will auto-connect RFCOMM in 3s`);
      this.scheduleAutoConnect(address, 3_000);
      return;
    }

    this.piPairing = false;
    if (!this.canAutoConnect()) return;
    this.lastOutboundTarget = { address, channel: 2 };
    this.scheduleReconnect(this.lastOutboundTarget, 3_000);
  }

  private handleDeviceConnected(address: string): void {
    if (!this.windowsHost && (!this.canAutoConnect() || this.reconnectTarget || this.autoConnectTimer)) return;
    if (this.isSuppressed(address)) {
      log.info(`Ignoring automatic RFCOMM recovery for unpaired device ${address}`);
      return;
    }
    if (this.rfcommClient.connected && this.rfcommClient.address === address) return;
    log.info(`Paired device ${address} connected, auto-connecting RFCOMM channel 2 in 2s`);
    this.scheduleAutoConnect(address, 2_000);
  }

  private handleWindowsAdapterStatus(status: BluetoothAdapterStatus): void {
    const wasOffline = this.windowsRadioOffline;
    this.windowsRadioOffline = !status.powered;
    if (!status.powered) {
      this.windowsStartupGeneration++;
      this.cancelScanTimer();
      if (this.reconnectTimer) this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      if (this.reconnectTarget) this.reconnectTarget = { ...this.reconnectTarget };
    } else if (wasOffline && this._initialized) {
      if (this.reconnectTarget) this.scheduleReconnect(this.reconnectTarget, 1_000);
      else void this.recoverWindowsStartup();
    }
    this.emit("adapterStatus", status);
  }

  private handleInboundConnection(conn: RFCOMMConnection): void {
    if (this.isSuppressed(conn.address)) {
      log.info(`Closing inbound RFCOMM route from unpaired device ${conn.address}`);
      void Promise.resolve(this.rfcomm.disconnectDevice?.(conn.address)).catch((error) => {
        log.warn(`Unable to close suppressed inbound route from ${conn.address}: ${error}`);
      });
      return;
    }
    log.info(`Inbound RFCOMM from ${conn.address}`);
    if (this.windowsHost) {
      this.windowsStartupAllowed = true;
      this.cancelWindowsStartup();
    } else {
      this.cancelAutoConnect();
      this.cancelReconnect();
    }
    this.emit("deviceConnected", { address: conn.address, devicePath: conn.devicePath });
  }

  private handleNativeOutboundConnection(address: string): void {
    const dial = this.windowsStartupDial;
    if (dial && sameAddress(dial.address, address)) {
      if (this.reconnectTarget !== dial.owner) return;
      this.windowsStartupDial = null;
    }
    if (this.isSuppressed(address)) {
      log.info(`Closing outbound RFCOMM route to unpaired device ${address}`);
      void Promise.resolve(this.rfcommClient.disconnect()).catch((error) => {
        log.warn(`Unable to close suppressed outbound route to ${address}: ${error}`);
      });
      return;
    }
    this.cancelAutoConnect();
    this.cancelReconnect();
    this.lastOutboundTarget = { address, channel: 2 };
    log.info(`Native RFCOMM channel 2 connected to ${address}`);
    this.emit("deviceConnected", { address, devicePath: outboundPath(address) });
  }

  private isSuppressed(address: string): boolean {
    return this.suppressedOutboundAddresses.has(normalizeAddress(address));
  }

  private canAutoConnect(): boolean {
    if (this.rfcommClient.connected) return false;
    return this.windowsHost || (
      !this.piDial && !this.piPairing && !this.pendingPairingPin &&
      this.rfcomm.getConnections().size === 0
    );
  }

  private scheduleAutoConnect(address: string, delayMs: number): void {
    this.cancelAutoConnect();
    this.autoConnectTimer = this.timers.setTimeout(async () => {
      this.autoConnectTimer = null;
      if (!this.canAutoConnect()) return;
      try {
        await this.connectOutbound({ address, channel: 2 }, true);
      } catch (err) {
        if (this.isSuppressed(address)) {
          log.info(`Automatic connection to unpaired device ${address} was cancelled`);
          return;
        }
        log.warn(`Auto-connect to ${address} channel 2 failed: ${err}`);
        if (this.windowsHost) {
          const target = { address, channel: 2 };
          this.lastOutboundTarget = target;
          this.scheduleReconnect(target);
        }
      }
    }, delayMs);
  }

  private async recoverPiStartup(): Promise<void> {
    if (!this.canAutoConnect() || this.autoConnectTimer || this.reconnectTarget) return;
    this.piStartupPending = true;
    try {
      const target = selectPiConnectorTarget(await this.adapter.getDevices());
      if (target && this.piStartupPending) {
        this.scheduleReconnect({ address: target.address, channel: 2 });
      }
    } catch (err) {
      log.warn(`Unable to inspect paired Pi connector targets: ${err}`);
    } finally {
      this.piStartupPending = false;
    }
  }

  private async recoverWindowsStartup(): Promise<void> {
    if (
      !this.windowsStartupAllowed || this.windowsRadioOffline || this.reconnectTarget ||
      this.autoConnectTimer || this.rfcommClient.connected || this.rfcomm.getConnections().size
    ) return;
    const generation = ++this.windowsStartupGeneration;
    try {
      const target = selectWindowsConnectorTarget(await this.adapter.getDevices());
      if (target && generation === this.windowsStartupGeneration) {
        this.scheduleReconnect({ address: target.address, channel: 2, windowsStartup: true }, 1_000);
      }
    } catch (err) {
      log.warn(`Unable to inspect paired Windows connector targets: ${err}`);
    }
  }

  private cancelWindowsStartup(): void {
    this.windowsStartupGeneration++;
    if (this.reconnectTarget?.windowsStartup) this.cancelReconnect();
  }

  private scheduleReconnect(target: ReconnectTarget, initialDelayMs?: number): void {
    if (this.reconnectTimer) return;
    if (!this.windowsHost && !this.canAutoConnect()) return;

    this.reconnectTarget = target;
    if (this.windowsRadioOffline) return;
    const delayIndex = Math.min(
      this.reconnectAttempt,
      this.reconnectDelaysMs.length - 1
    );
    const delayMs = initialDelayMs ?? this.reconnectDelaysMs[delayIndex];
    log.info(
      `Scheduling RFCOMM reconnect to ${target.address} channel ${target.channel} in ${delayMs}ms`
    );

    this.reconnectTimer = this.timers.setTimeout(() => this.redial(), delayMs);
  }

  private async redial(): Promise<void> {
    this.reconnectTimer = null;
    const target = this.reconnectTarget;
    if (!target || !this.canAutoConnect()) {
      this.cancelReconnect();
      return;
    }

    let attempt = target;
    try {
      const devices = await this.adapter.getDevices();
      if (this.reconnectTarget !== target) return;

      if (target.windowsStartup) {
        const address = this.nextWindowsStartupAddress(target, devices);
        if (!address) {
          this.cancelReconnect();
          return;
        }
        attempt = { ...target, address };
        log.info(`Trying saved Windows device ${address} on startup`);
        await this.connectOutbound({ address, channel: target.channel }, true);
        return;
      }

      if (!this.canRedial(target, devices)) {
        this.cancelReconnect();
        this.lastOutboundTarget = null;
        return;
      }
      await this.connectOutbound(target, true);
      log.info(`RFCOMM reconnect succeeded for ${target.address}`);
    } catch (err) {
      if (this.reconnectTarget !== target) return;
      if (this.isSuppressed(attempt.address)) {
        this.cancelReconnect();
        return;
      }
      this.reconnectAttempt++;
      log.warn(`RFCOMM reconnect failed for ${attempt.address}: ${err}`);
      this.scheduleReconnect(attempt);
    }
  }

  private nextWindowsStartupAddress(target: ReconnectTarget, devices: BluetoothDevice[]): string | undefined {
    if (!this.canAutoConnect() || this.rfcomm.getConnections().size > 0) return undefined;
    return selectWindowsConnectorTarget(
      devices.filter((device) => !this.isSuppressed(device.address)),
      this.reconnectAttempt > 0 ? target.address : undefined,
    )?.address;
  }

  private canRedial(target: OutboundTarget, devices: BluetoothDevice[]): boolean {
    const device = devices.find((candidate) => sameAddress(candidate.address, target.address));
    if (this.windowsHost) return !device || device.paired;
    return device !== undefined && this.canAutoConnect() &&
      selectPiConnectorTarget(devices, this.lastOutboundTarget) === device;
  }

  private cancelAutoConnect(): void {
    this.piStartupPending = false;
    if (this.windowsHost) this.cancelWindowsStartup();
    this.cancelPiDial();
    if (!this.autoConnectTimer) return;
    this.timers.clearTimeout(this.autoConnectTimer);
    this.autoConnectTimer = null;
  }

  private cancelPiDial(): void {
    if (!this.piDial) return;
    if (this.lastOutboundTarget === this.piDial) this.lastOutboundTarget = null;
    this.piDial = null;
    if (this.rfcommClient.connected) return;
    void Promise.resolve(this.rfcommClient.disconnect()).catch((error) => {
      log.warn(`Unable to cancel pending RFCOMM connection: ${error}`);
    });
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.reconnectTarget = null;
  }

  private connectOutbound(target: OutboundTarget, automatic = false): Promise<void> {
    return this.windowsHost ? this.dialFromWindows(target, automatic) : this.dialFromPi(target, automatic);
  }

  private async dialFromPi(target: OutboundTarget, automatic: boolean): Promise<void> {
    this.piDial = target;
    try {
      await this.adapter.requirePaired?.(target.address, automatic);
      if (this.piDial !== target) throw new Error("RFCOMM dial cancelled");
      await this.rfcommClient.connect(target.address, target.channel);
      if (this.piDial !== target) {
        if (!this.piDial && !this.lastOutboundTarget && this.rfcommClient.address === target.address) {
          await this.rfcommClient.disconnect();
        }
        throw new Error("RFCOMM dial cancelled");
      }
    } finally {
      if (this.piDial === target) this.piDial = null;
    }
    this.completeOutbound(target);
  }

  private async dialFromWindows(target: OutboundTarget, automatic: boolean): Promise<void> {
    if (this.isSuppressed(target.address)) {
      throw new Error(`Automatic connection to unpaired device ${target.address} is suppressed`);
    }
    const startup = automatic && this.reconnectTarget?.windowsStartup ? this.reconnectTarget : null;
    if (startup) this.windowsStartupDial = { address: target.address, owner: startup };
    try {
      await this.rfcommClient.connect(target.address, target.channel);
      if (startup && this.windowsStartupDial?.owner === startup && this.reconnectTarget !== startup) {
        if (this.rfcommClient.address === target.address) await this.rfcommClient.disconnect();
        throw new Error("Windows startup dial superseded");
      }
    } finally {
      if (startup && this.windowsStartupDial?.owner === startup) this.windowsStartupDial = null;
    }
    if (this.isSuppressed(target.address)) {
      await this.rfcommClient.disconnect();
      throw new Error(`Connection to unpaired device ${target.address} became stale`);
    }
    this.completeOutbound(target);
  }

  private completeOutbound(target: OutboundTarget): void {
    this.lastOutboundTarget = target;
    this.cancelReconnect();
    if (this.rfcommClientReportsConnections) return;
    this.emit("deviceConnected", { address: target.address, devicePath: outboundPath(target.address) });
  }

  get initialized(): boolean {
    return this._initialized;
  }

  async getStatus() {
    return this.adapter.getAdapterStatus();
  }

  async powerOn(): Promise<void> {
    await this.adapter.powerOn();
    if (!this.windowsHost) {
      await this.adapter.setPairable(false);
      await this.adapter.setDiscoverable(false);
    }
  }

  async powerOff(): Promise<void> {
    this.cancelAutoConnect();
    this.cancelReconnect();
    this.lastOutboundTarget = null;
    if (!this.windowsHost) {
      return this.queuePiScan(async () => {
        await this.adapter.powerOff();
        this.cancelScanTimer();
      });
    }
    this.windowsStartupAllowed = false;
    this.cancelScanTimer();
    if (this.initializationRetryTimer) {
      this.timers.clearTimeout(this.initializationRetryTimer);
      this.initializationRetryTimer = null;
    }
    await this.adapter.powerOff();
  }

  private queuePiScan(operation: () => Promise<void>): Promise<void> {
    this.piScanQueue = this.piScanQueue.then(operation, operation);
    return this.piScanQueue;
  }

  async startScan(): Promise<void> {
    if (!this.windowsHost) {
      return this.queuePiScan(async () => {
        if (!this.scanTimer) await this.adapter.startDiscovery();
        this.scheduleScanStop();
      });
    }
    this.cancelScanTimer();
    await this.adapter.startDiscovery();
    this.emit("adapterStatus", await this.adapter.getAdapterStatus());
    this.scheduleScanStop();
  }

  private scheduleScanStop(retrying = false): void {
    this.cancelScanTimer();
    const timer = this.timers.setTimeout(async () => {
      try {
        if (!this.windowsHost) await this.stopPiScan(timer);
        else if (this.scanTimer === timer) await this.stopScan();
      } catch (error) {
        log.warn(`Automatic Bluetooth scan stop failed: ${error}`);
        if (!this.windowsHost && !retrying && this.scanTimer === timer) {
          this.scheduleScanStop(true);
        }
      }
    }, retrying ? 1_000 : this.scanDurationMs);
    this.scanTimer = timer;
  }

  private stopPiScan(expected?: BluetoothTimerHandle): Promise<void> {
    return this.queuePiScan(async () => {
      if (!this.scanTimer || (expected && this.scanTimer !== expected)) return;
      await this.adapter.stopDiscovery();
      this.cancelScanTimer();
    });
  }

  async stopScan(): Promise<void> {
    if (!this.windowsHost) return this.stopPiScan();
    this.cancelScanTimer();
    await this.adapter.stopDiscovery();
    this.emit("adapterStatus", await this.adapter.getAdapterStatus());
  }

  async getDevices(): Promise<BluetoothDevice[]> {
    const devices = await this.adapter.getDevices();
    if (!this.windowsHost) return devices;
    const connectedAddresses = new Set(
      Array.from(this.getConnections().values(), (connection) =>
        connection.address.toUpperCase(),
      ),
    );
    const normalized = devices.map((device) => ({
      ...device,
      name: bluetoothDisplayName(device.name, device.address),
      connected: connectedAddresses.has(device.address.toUpperCase()),
    }));
    return prioritizeWindowsDevices(normalized);
  }

  async pair(address: string): Promise<void> {
    if (this.windowsHost) {
      this.windowsStartupAllowed = false;
      this.cancelWindowsStartup();
      this.cancelScanTimer();
      try {
        await this.adapter.stopDiscovery();
        this.emit("adapterStatus", await this.adapter.getAdapterStatus());
      } catch (error) {
        log.warn(`Unable to stop Windows discovery before pairing: ${error}`);
      }
    } else {
      this.cancelAutoConnect();
      this.cancelReconnect();
      this.piPairing = true;
    }
    try {
      await this.adapter.pairDevice(address);
    } catch (error) {
      this.piPairing = false;
      throw error;
    }
  }

  async connect(address: string, channel?: number): Promise<void> {
    if (this.windowsHost) {
      this.windowsStartupAllowed = false;
      this.suppressedOutboundAddresses.delete(normalizeAddress(address));
    }
    this.cancelAutoConnect();
    this.cancelReconnect();
    this.lastOutboundTarget = null;
    await this.connectOutbound({ address, channel: channel ?? 2 });
  }

  async disconnect(address: string): Promise<void> {
    if (!this.windowsHost) {
      throw new Error("Manual Bluetooth disconnect is not supported on this platform");
    }
    this.windowsStartupAllowed = false;
    this.cancelAutoConnect();
    this.cancelReconnect();
    this.lastOutboundTarget = null;

    const normalized = address.toUpperCase();
    let disconnected = false;
    if (
      this.rfcommClient.connected &&
      this.rfcommClient.address.toUpperCase() === normalized
    ) {
      await this.rfcommClient.disconnect();
      this.emit("deviceDisconnected", {
        address,
        devicePath: outboundPath(address),
      });
      disconnected = true;
    }

    if (await this.rfcomm.disconnectDevice?.(address)) disconnected = true;
    if (!disconnected) {
      throw new Error(`No active RFCOMM connection for ${address}`);
    }
  }

  async recoverOutboundConnection(address: string): Promise<void> {
    if (this.isSuppressed(address)) return;
    const target = { address, channel: 2 };
    this.cancelAutoConnect();
    this.cancelReconnect();
    this.lastOutboundTarget = target;
    try {
      await this.rfcommClient.disconnect();
    } catch (err) {
      log.warn(`Failed to close stale RFCOMM route for ${address}: ${err}`);
    }
    this.emit("deviceDisconnected", {
      address,
      devicePath: outboundPath(address),
    });
    this.scheduleReconnect(target);
  }

  async trust(address: string): Promise<void> {
    await this.adapter.trustDevice(address);
  }

  async unpair(address: string): Promise<void> {
    if (this.windowsHost) this.suppressedOutboundAddresses.add(normalizeAddress(address));
    this.cancelAutoConnect();
    if (
      sameAddress(this.lastOutboundTarget?.address, address) ||
      sameAddress(this.reconnectTarget?.address, address)
    ) {
      this.cancelReconnect();
      this.lastOutboundTarget = null;
    }

    if (this.windowsHost) {
      const hasActiveRoute = Array.from(this.getConnections().values()).some(
        (connection) => connection.address.toUpperCase() === address.toUpperCase(),
      );
      if (hasActiveRoute) await this.disconnect(address);
    }
    await this.adapter.removeDevice(address);
  }

  getConnections(): Map<string, RFCOMMConnection> {
    const connections = new Map(this.rfcomm.getConnections());
    const { connected, address } = this.rfcommClient;
    if (!connected || !address) return connections;
    if (!this.windowsHost) {
      const target = normalizeAddress(address);
      for (const inbound of connections.values()) {
        const peer = normalizeAddress(inbound.address);
        if (peer === target || peer === `DEV:${target}`) return connections;
      }
    }
    const devicePath = outboundPath(address);
    connections.set(devicePath, { devicePath, address, fd: -1, stream: null });
    return connections;
  }

  private cancelScanTimer(): void {
    if (!this.scanTimer) return;
    this.timers.clearTimeout(this.scanTimer);
    this.scanTimer = null;
  }
}

export function bluetoothDisplayName(name: string, address: string): string {
  const trimmed = name.trim();
  const addressPattern = address.replaceAll(":", "[:\\-]?");
  const generated = new RegExp(`^Bluetooth\\s+${addressPattern}$`, "i");
  if (!trimmed || trimmed === address || generated.test(trimmed)) {
    return "Unknown Device";
  }
  return trimmed;
}

function normalizeAddress(address: string): string {
  return address.trim().toUpperCase();
}

function sameAddress(a: string | undefined, b: string): boolean {
  return a !== undefined && normalizeAddress(a) === normalizeAddress(b);
}

function outboundPath(address: string): string {
  return `rfcomm-client:${address}`;
}

function selectPiConnectorTarget(
  devices: BluetoothDevice[],
  previous?: OutboundTarget | null,
): BluetoothDevice | undefined {
  const candidates = devices.filter((device) =>
    device.address && device.paired && device.trusted &&
    (previous
      ? sameAddress(device.address, previous.address)
      : isNocturneDeviceName(device.name))
  );
  if (candidates.length !== 1 || devices.some((device) => device !== candidates[0] && device.connected)) {
    return undefined;
  }
  return candidates[0];
}

export function selectWindowsConnectorTarget(
  devices: BluetoothDevice[],
  previousAddress?: string,
): BluetoothDevice | undefined {
  const paired = devices.filter((device) => device.paired && isNocturneDeviceName(device.name));
  if (!previousAddress) return paired.find((device) => device.connected) ?? paired[0];

  const previous = normalizeAddress(previousAddress);
  paired.sort((a, b) => normalizeAddress(a.address).localeCompare(normalizeAddress(b.address)));
  return paired.find((device) => normalizeAddress(device.address).localeCompare(previous) > 0) ?? paired[0];
}

export function prioritizeWindowsDevices<T extends Pick<BluetoothDevice, "name">>(
  devices: readonly T[],
): T[] {
  const nocturne: T[] = [];
  const others: T[] = [];
  for (const device of devices) {
    (isNocturneDeviceName(device.name) ? nocturne : others).push(device);
  }
  return [...nocturne, ...others];
}

function isNocturneDeviceName(name: string): boolean {
  return /^nocturne(?:\s|$)/i.test(name.trim());
}

export function createUnavailableBluetoothService(): BluetoothService {
  const adapter: BluetoothAdapterLike = {
    async initialize() {},
    async powerOn() {},
    async powerOff() {},
    async setDiscoverable() {},
    async setPairable() {},
    async startDiscovery() {},
    async stopDiscovery() {},
    async getDevices() { return []; },
    async pairDevice() { throw new Error("Bluetooth is unavailable on this platform"); },
    async trustDevice() { throw new Error("Bluetooth is unavailable on this platform"); },
    async removeDevice() { throw new Error("Bluetooth is unavailable on this platform"); },
    async getAdapterStatus() { return { powered: false, discovering: false, address: "" }; },
    setOnPairComplete() {},
    setOnDeviceConnected() {},
    setOnDeviceFound() {},
    setOnDeviceUpdated() {},
  };
  const rfcommServer: RFCOMMServerLike = {
    setConnectionHandler() {},
    setDisconnectionHandler() {},
    setDataHandler() {},
    async register() {},
    async writeToDevice() { throw new Error("Bluetooth is unavailable on this platform"); },
    getConnections() { return new Map(); },
    disconnectDevice() { return false; },
  };
  const rfcommClient: RFCOMMClientLike = {
    connected: false,
    address: "",
    setDataHandler() {},
    setDisconnectHandler() {},
    async connect() { throw new Error("Bluetooth is unavailable on this platform"); },
    async write() { throw new Error("Bluetooth is unavailable on this platform"); },
    disconnect() {},
  };
  const pairingAgent: PairingAgentLike = {
    pendingPin: null,
    setOnPinDisplay() {},
    setOnPairingCancelled() {},
    async register() {},
    confirmPairing() {},
    rejectPairing() {},
  };
  return new BluetoothService({ adapter, rfcommServer, rfcommClient, pairingAgent });
}
