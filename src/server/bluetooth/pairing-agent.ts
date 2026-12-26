import { RFCOMM_UUID } from "../config";
import { createLogger } from "../utils/logger";

const log = createLogger("PairingAgent");
const DBUS_MODULE = ["dbus", "next"].join("-");

export interface PairingPinEvent {
  address: string;
  name: string;
  pin: string;
  type: "bluetooth_pin";
  confirmationRequired?: boolean;
  requestId?: string;
}

export class PairingAgent {
  private bus: any = null;
  private dbusModule: any = null;
  private agentPath = "/com/usenocturne/agent";
  private registered = false;
  private selection: { path: string; approved: boolean; cancelled: boolean } | null = null;
  private pending: {
    event: PairingPinEvent;
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;
  private onPinDisplay: ((event: PairingPinEvent) => void) | null = null;
  private onPairingCancelled: ((error?: string) => void) | null = null;

  setOnPinDisplay(handler: (event: PairingPinEvent) => void): void {
    this.onPinDisplay = handler;
  }

  setOnPairingCancelled(handler: (error?: string) => void): void {
    this.onPairingCancelled = handler;
  }

  get pendingPin(): PairingPinEvent | null {
    return this.pending?.event ?? null;
  }

  isPairing(path: string): boolean {
    return this.selection?.path === path;
  }

  pair(
    path: string,
    device: { Pair(): Promise<void>; CancelPairing(): Promise<void> },
    removeBond: () => Promise<void>,
  ): Promise<void> {
    if (!this.registered) throw new Error("Bluetooth pairing agent is unavailable");
    if (this.selection) throw new Error("Another pairing is already in progress");
    const selection = { path, approved: false, cancelled: false };
    this.selection = selection;
    const timeout = setTimeout(() => {
      this.cancel("Bluetooth pairing timed out");
      void device.CancelPairing().catch((error) => log.warn("Cannot cancel timed out pairing", error));
    }, 60_000);
    return Promise.resolve()
      .then(() => device.Pair())
      .then(async () => {
        if (selection.approved && !selection.cancelled) return;
        await removeBond();
        throw new Error("Pairing requires matching-code confirmation");
      })
      .finally(() => {
        clearTimeout(timeout);
        if (this.pending) this.cancel("Pairing ended before confirmation");
        this.selection = null;
      });
  }

  confirmPairing(requestId?: string): void {
    if (!this.selection || !this.pending || this.pending.event.requestId !== requestId) {
      throw new Error("Bluetooth pairing request has expired");
    }
    this.selection.approved = true;
    this.pending.resolve();
    this.pending = null;
  }

  rejectPairing(requestId?: string): void {
    if (!this.pending || this.pending.event.requestId !== requestId) {
      throw new Error("Bluetooth pairing request has expired");
    }
    this.cancel("User rejected pairing");
  }

  private rejected(message = "Pairing requires matching-code confirmation"): Error {
    return new this.dbusModule.DBusError("org.bluez.Error.Rejected", message);
  }

  private cancel(message: string): void {
    if (!this.selection || this.selection.cancelled) return;
    this.selection.cancelled = true;
    this.pending?.reject(this.rejected(message));
    this.pending = null;
    this.onPairingCancelled?.(message);
  }

  private devicePathToAddress(path: string): string {
    const match = path.match(/dev_([\w_]+)$/);
    if (match) return match[1].replace(/_/g, ":");
    return path;
  }

  private async getDeviceName(devicePath: string): Promise<string> {
    if (!this.bus) return "";
    try {
      const obj = await this.bus.getProxyObject("org.bluez", devicePath);
      const props = obj.getInterface("org.freedesktop.DBus.Properties");
      const nameVariant = await props.Get("org.bluez.Device1", "Name");
      return nameVariant?.value ?? "";
    } catch {
      return "";
    }
  }

  async register(): Promise<void> {
    try {
      const dbus = await import(DBUS_MODULE);
      this.dbusModule = dbus;
      this.bus = dbus.systemBus();

      const DbusInterface = dbus.interface.Interface;
      const agent = this;

      class Agent1 extends DbusInterface {
        constructor() {
          super("org.bluez.Agent1");
        }

        Release() {
          agent.registered = false;
          agent.cancel("Bluetooth pairing agent was released");
        }
        RequestPinCode() { throw agent.rejected(); }
        DisplayPinCode() { throw agent.rejected(); }
        RequestPasskey() { throw agent.rejected(); }
        DisplayPasskey() { throw agent.rejected(); }
        RequestAuthorization() { throw agent.rejected(); }
        RequestConfirmation(devicePath: string, passkey: number) {
          const selection = agent.selection;
          if (
            !selection || selection.path !== devicePath || selection.approved ||
            selection.cancelled || agent.pending || !Number.isInteger(passkey) ||
            passkey < 0 || passkey > 999999
          ) throw agent.rejected();

          return new Promise<void>((resolve, reject) => {
            const event: PairingPinEvent = {
              address: agent.devicePathToAddress(devicePath),
              name: "",
              pin: String(passkey).padStart(6, "0"),
              type: "bluetooth_pin",
              confirmationRequired: true,
              requestId: crypto.randomUUID(),
            };
            agent.pending = { event, resolve, reject };
            agent.getDeviceName(devicePath).then((name) => {
              if (agent.pending?.event !== event) return;
              event.name = name;
              agent.onPinDisplay?.(event);
            });
          });
        }
        async AuthorizeService(path: string, uuid: string) {
          if (uuid.toLowerCase() !== RFCOMM_UUID) throw agent.rejected("Unsupported Bluetooth service");
          const obj = await agent.bus.getProxyObject("org.bluez", path);
          const props = obj.getInterface("org.freedesktop.DBus.Properties");
          const paired = await props.Get("org.bluez.Device1", "Paired");
          const selection = agent.selection;
          if (paired.value !== true || (selection?.path === path && (!selection.approved || selection.cancelled))) {
            throw agent.rejected("Bluetooth device is not paired");
          }
        }
        Cancel() {
          agent.cancel("Bluetooth pairing was cancelled");
        }
      }

      Agent1.configureMembers({
        methods: {
          Release: { inSignature: "", outSignature: "" },
          RequestPinCode: { inSignature: "o", outSignature: "s" },
          DisplayPinCode: { inSignature: "os", outSignature: "" },
          RequestPasskey: { inSignature: "o", outSignature: "u" },
          DisplayPasskey: { inSignature: "ouu", outSignature: "" },
          RequestConfirmation: { inSignature: "ou", outSignature: "" },
          RequestAuthorization: { inSignature: "o", outSignature: "" },
          AuthorizeService: { inSignature: "os", outSignature: "" },
          Cancel: { inSignature: "", outSignature: "" },
        },
      });

      const agentInstance = new Agent1();
      this.bus.export(this.agentPath, agentInstance);

      const obj = await this.bus.getProxyObject("org.bluez", "/org/bluez");
      const agentManager = obj.getInterface("org.bluez.AgentManager1");
      await agentManager.RegisterAgent(this.agentPath, "DisplayYesNo");
      await agentManager.RequestDefaultAgent(this.agentPath);

      this.registered = true;
      log.info("Pairing agent registered as default (DisplayYesNo)");
    } catch (err) {
      log.warn(`Pairing agent not available: ${err}`);
    }
  }

  async unregister(): Promise<void> {
    this.registered = false;
    this.cancel("Bluetooth pairing agent was unregistered");
    if (!this.bus) return;
    try {
      const obj = await this.bus.getProxyObject("org.bluez", "/org/bluez");
      const agentManager = obj.getInterface("org.bluez.AgentManager1");
      await agentManager.UnregisterAgent(this.agentPath);
    } catch (error) {
      log.warn("Unable to unregister Bluetooth pairing agent", error);
    }
  }
}
