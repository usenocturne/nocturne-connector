# NOCTURNE-CONNECTOR — RASPBERRY PI BLUETOOTH COMPANION + SETUP UI

**Generated:** 2026-05-05
**Runtime (server):** Bun + TypeScript + Elysia
**Runtime (UI):** Vite + React 19 + Tailwind 4 + Radix UI
**Image:** Alpine-based, A/B rootfs with U-Boot fallback, built via `raspi-alpine`-style scripts
**Car Thing integration:** The daemon, kiosk UI, and firmware image live in `usenocturne/nocturne` under `crates/daemon`, `packages/ui`, and `image`.

## OVERVIEW

The Raspberry Pi Connector communicates with the Car Thing over Bluetooth RFCOMM. The Pi uses its own network connection for online services. Use a phone or computer on the same network to open `http://nocturne-connector.local` for:

1. **Initial setup wizard** (Wi-Fi, account login, BT pair the Car Thing)
2. **Spotify account linking** (OAuth callback handling)
3. **Bridge RPC** between phone/cloud services and the Car Thing
4. **Connector self-updates** (Settings UI checks GitHub release rootfs update assets and flashes the inactive A/B slot)

The Pi acts as a controller box; the Car Thing remains the primary user-facing device.

## STRUCTURE

```
nocturne-connector/
├── README.md
├── LICENSE                       # Apache (NOT GPL — separate from firmware repos)
├── Justfile                      # connector-api, run, test, lint, docker-qemu
├── build.sh                      # Top-level builder — produces output/*.img.gz + *_update.img.gz
├── wpa_supplicant.conf           # Default Wi-Fi config baked into image (user edits before flash)
├── scripts/
├── resources/                    # Image-build assets
├── cache/                        # Build cache (gitignored)
├── output/                       # Final flashable image + rootfs self-update image and .sha256 files
└── src/                          # The actual Bun application — gets baked into the Pi rootfs
    ├── package.json              # bun + vite + elysia + react + dbus-next + supabase-js
    ├── bunfig.toml
    ├── tsconfig.json
    ├── vite.config.ts            # Frontend build → src/dist/client/
    ├── components.json           # Radix UI / shadcn config
    ├── server/
    │   ├── index.ts              # Elysia entrypoint: REST /api/* + WS /ws (topic "events")
    │   ├── nocturne-manager.ts   # CORE orchestrator — RPC bridge + event broadcast
    │   ├── routes/
    │   │   ├── auth.ts           # /api/auth — Supabase OTP, sign-in, callbacks
    │   │   ├── spotify.ts        # /api/spotify — link/disconnect Spotify accounts
    │   │   ├── info.ts           # /api/info — version, OS
    │   │   ├── setup.ts          # /api/setup — onboarding state machine
    │   │   ├── ota.ts            # /api/ota — connector self-update check/start/status
    │   │   └── power.ts          # /api/power — reboot / shutdown
    │   ├── services/
    │   │   ├── auth-service.ts
    │   │   ├── spotify-service.ts
    │   │   ├── bluetooth-service.ts   # dbus-next → BlueZ (BT pair the Car Thing)
    │   │   ├── ota-service.ts
    │   │   └── analytics-service.ts
    │   ├── rpc/                  # Type-safe RPC client/server primitives
    │   └── utils/
    │       ├── logger.ts
    │       ├── encryption.ts
    │       └── version.ts
    └── client/                   # React UI (built into src/dist/client/)
        ├── main.tsx
        ├── App.tsx               # Router + theme provider
        ├── pages/                # SetupWizard.tsx, Dashboard.tsx, SpotifyAuth.tsx, ...
        ├── components/           # Layout.tsx, ui/* (Radix wrappers)
        └── hooks/                # useAuth, useWebSocket, ...
```

## SERVER ↔ CLIENT WIRE CONTRACT

| Surface          | Protocol                | Notes                                                                         |
| ---------------- | ----------------------- | ----------------------------------------------------------------------------- |
| `/api/*`         | HTTP REST (JSON)        | Elysia routes; auth/spotify/info/setup/power                                  |
| `/ws`            | WebSocket               | Single broadcast topic `events`; clients subscribe and receive everything    |
| (server-internal)| RPC over WebSocket      | `nocturne-manager.ts` exposes `onCall(method, handler)` + `onEvent(name, h)` for the Bluetooth-connected Car Thing to call into |

The browser UI talks to the server only via REST + WS; it does NOT implement the RPC layer (that's used between this Pi and the Car Thing).

## CONVENTIONS

- **`src/` IS the deployable.** The image-build process drops `src/` (post-`bun run build`) into the Alpine rootfs at a fixed path, then uses `init` to `bun run start` it on boot.
- **Frontend is built ahead of time.** `bun run build` runs Vite under Bun to avoid Tailwind's deprecated Node loader. Elysia (`@elysiajs/static`) serves the static files from `src/dist/client/`. No SSR.
- **Logger is the only sanctioned log call.** `src/server/utils/logger.ts` (level-based: debug/info/warn/error). Avoid bare `console.log` in `src/server/**`.
- **DBus is the BT API**, not bluez-tools/bluetoothctl shell-outs. `dbus-next` in `bluetooth-service.ts`.
- **State persists in Supabase** (`@supabase/supabase-js`), not local SQLite — multi-device users expect their Pi state in the cloud.
- **Spotify auth checks are single-flighted.** Auth restore already triggers the Spotify auth probe; do not add a second unconditional `checkAuthStatus()` during online boot. `SpotifyService` single-flights status checks, and Supabase `spotify_credentials` reads should select only the credential columns they decrypt/use rather than `select=*`.
- **Spotify device authorization** waits for each token response before scheduling the next poll. Each `slow_down` adds five seconds to every remaining wait for that code. Cancellation, expiry and replacement invalidate pending replies.
- **Spotify linking** keeps the new token private to profile lookup while Cancel is available. Recheck the account and attempt before starting the shared write. Use `loading` during that write, activate the link only on success, and restore the prior linked, skipped or idle state on failure. A delayed browser response must never replace a newer authorization event.
- **Spotify playlists and queue:** Reject a playlist page if its session changes during the library request or any track count lookup. Use `artists.items` when populated. Otherwise combine `firstArtist.items` with `otherArtists.items` in order. Queue rows preserve each entry’s `uid`, join artist credits in `artist_name`, and use `image_url` for the 64 px preview or 300 px fallback.
- **Spotify RPC method aliases are normalized at the dispatcher.** The canonical snake-case methods `spotify.artist.top_tracks`, `spotify.auth.get_status`, `spotify.me.recently_played`, `spotify.me.top_artists`, `spotify.me.top_tracks`, and `spotify.radio.top_mix` also accept their legacy camel-case spellings. Keep both forms working because released Car Thing daemons adapt requests for older connector images.
- **Metadata-only lyrics use LRCLIB directly.** Accept canonical and legacy content-id, title, and artist aliases at the RPC boundary. Requests without a Spotify content id and `spotify:local:` items skip Spotify color lyrics. Every LRCLIB URL contains only `track_name` and `artist_name`, even when a legacy caller supplies album or duration metadata, and uses the conventional unbranded browser user agent from the Spotify web configuration.
- **Spotify local-file library writes use collection v2.** Route `spotify:local:` save and remove requests through the regional spclient `/collection/v2/write` protobuf endpoint with the Spotify username, `collection` set, epoch-second `added_at`, and a fresh 16-hex-character `client_update_id`; removals additionally set `is_removed`. Keep ordinary track mutations and all contains checks on Pathfinder. Do not invent collection-v2 page or contains behavior without a verified wire capture.
- **Spotify Connect volume**. Active devices with positive integer `capabilities.volume_steps` can omit `volume` when muted. Report zero in that case. Leave unknown, malformed and out-of-range values unavailable.
- **Spotify device wake is dispatcher-scoped.** The `spotify.devices` RPC calls `SpotifyService.wakeDevices()` without awaiting it, then reads devices as before. The wake posts an empty body with only the bearer token to `/connect-state/v1/cluster/wake-devices`, is throttled to once per 10 seconds so the UI's delayed refetch does not wake again, and only logs failures. Do not call it from `handleGetDevices`, which transfer also uses. Keep it aligned with the iOS and Android companions.
- **Signed-out Spotify Connect speakers come from zeroconf.** `spotify.devices` also starts a throttled, single-flight mDNS browse for `_spotify-connect._tcp` (`services/spotify-zeroconf.ts`) without awaiting it, then merges cached devices (60 second TTL) whose zeroconf `getInfo` `deviceID` is missing from the Connect-State cluster; that id is the device's cluster id once signed in, and the UI's 2.5 second refetch picks up the first browse. A transfer to a cached local device that is still absent from the cluster first sends zeroconf `addUser` with the OAuth access token (raw for `accesstoken` devices, otherwise a Diffie-Hellman encrypted `AUTHENTICATION_SPOTIFY_TOKEN` credentials blob), then polls the cluster for up to 12 seconds before the normal transfer. Linux and macOS share UDP 5353 for multicast replies and fall back to a legacy unicast query socket; Windows always uses the legacy unicast socket so its firewall accepts the replies. Keep it aligned with the iOS and Android companions.
- **Pi pairing starts in the Connector web UI.** Leave incoming pairing and discoverability off. Only the selected device can ask for matching-code confirmation. Bind the decision to its current request ID and expire it after 60 seconds. Never trust a device before approval. Unsolicited, code-free and legacy PIN pairing must fail. Existing paired peers can reconnect over authenticated SPP.
- **Pairing dialogs on Pi and Windows** follow the current `/api/bluetooth/pairing-request` in every tab. Broadcast `bluetooth.devicePaired` on adapter success. A delayed result for the same address must never dismiss a newer request or apply a decision to it.
- **Pi startup recovery** retries channel 2 with capped backoff only for one identifiable paired and trusted Nocturne device. A new web UI approval pins that device for the first dial and retries even if BlueZ emits no further connection event. Recheck trust before dialing. Active routes, pairing, manual connection, unpairing and power-off take priority. Do not let ACL events start a second dial.
- **Linux RFCOMM** treats both EINPROGRESS and EALREADY as pending. Check writability and SO_ERROR on the original socket without blocking the event loop. Cancel stale attempts and enforce the 15 second deadline.
- **Outbound RFCOMM reconnect is connector-owned.** A client read error or EOF must emit `deviceDisconnected` immediately so `NocturneManager` drops stale RPC state, then redial the last successful outbound address on channel 2 with delays capped at 30 seconds. Successful or manual connects, unpairing, and Bluetooth power-off cancel pending redials. Keep the Bluetooth client and timer dependencies injectable so this state machine remains hardware-independent under Bun tests.
- **Replacement RPC ownership:** A new connection for an existing route must clean up the previous RPC client even when no disconnect event preceded it. Reject its pending calls and prevent stale writers or delayed handshakes from using the replacement transport. Prepared OTA recovery must rebind through the current RPC client.
- **Car Thing clock sync is millisecond precise.** `device.time.get` returns the legacy UTC `datetime` and local `time` strings plus snake-case `timestamp_ms` Unix milliseconds, and `app.ready` carries millisecond `timestamp`. Current daemons step the clock from those fields with half round-trip compensation; older daemons keep parsing `datetime`.
- **Device info is normalized at the RPC boundary.** The daemon's canonical `device.info` response uses snake-case wire fields, while the Connector UI and analytics consume camel-case properties. Normalize canonical and legacy spellings before caching, broadcasting, or serving device info so all consumers see the same typed shape.
- **Local device state persists in `/data`.** Auth/session JSON, setup state, analytics queue data, and `wpa_supplicant.conf` must survive A/B slot changes. Do not write user/device state only into the active rootfs.
- **The data partition expands before first mount.** Partition 4 is deliberately last on disk. `connector-data-grow` runs in `sysinit`, verifies partition 4 is the `data` ext4 filesystem, grows it into the SD card's unused space, checks the unmounted filesystem, and expands it before `localmount`. Full Car Thing OTA packages are staged under `/data`, so do not move this service after `localmount`, weaken the identity checks, or remove its image dependencies.
- **Pi hostname** is advertised by the Linux HTTP service on port 80. Answer IPv4 mDNS queries for the system hostname on Wi-Fi or Ethernet. Share UDP 5353 with Spotify discovery, follow DHCP changes, exclude non-LAN interfaces and keep responder failures nonfatal.
- **Browser access is same-origin.** Serve the UI by IP, local hostname, mDNS or Windows loopback. Require a matching Origin on changes and WebSocket upgrades and reject unknown Host names.
- **Connector auth is fail-stable.** Temporary auth API responses, network failures, and UI status request failures must never route an authenticated user back to pairing. Supabase refresh retries include HTTP 408, 425, 429, and every 5xx response. Only explicit sign-out or a definitively rejected session clears local identity. Persist rotated session tokens atomically with mode `0600` on POSIX and Windows DPAPI protection on Windows. Serialize protected writes, keep the newest in-memory rotation during runtime recovery, retry unavailable protected-session reads, and drain pending writes before sign-out removes the saved session. Account pairing must receive an independent session from the website, never a copy of its browser refresh-token family.
- **Account pairing is shared across tabs.** Reserve each attempt before redeeming its code. A newer login or explicit sign-out supersedes earlier work, including token validation and pending writes. Return HTTP 409 for a superseded pairing and refresh the tab from the current status. Ignore late status replies and token rotations for a different or signed-out account. A failed write must never sign out a newer session or cancel its pending redemption.
- **A/B boot contract:** BOOT is mounted at `/uboot`, root A is partition 2, root B is partition 3, data is partition 4. U-Boot stores slot state in `/uboot/uboot.dat`; the connector helper writes the CRC in U-Boot big-endian order while accepting legacy little-endian records during migration. `uboot-boot-success` resets the boot counter after local mounts. Do not remove that service or healthy devices can roll back after repeated boots.
- **Connector self-update artifacts:** Releases must publish `nocturne-connector_<version>_update.img.gz` and `.sha256` next to the full `nocturne-connector_<version>.img.gz`. The `_update` file is a gzipped rootfs image for the inactive slot, not a full SD-card image.
- **Connector update notifications:** After a Car Thing RPC handshake succeeds, the connector checks the stable connector release channel and sends `notification.show` with category `connector.ota.available` to that Car Thing when a self-update package is available.
- **Car Thing OTA uses protocol v2:** The Pi connector handles `ota.request_check`, `ota.request_install`, `device.ota.transfer`, and `ota.asset_range*` with the same manifest contract as the mobile and macOS companions. Requests retain `from` and send exact `image_from` and `bandaid_from` version lanes, filling omitted lanes from cached device info and then falling them back to `from` for older daemons. When a requested install fails before `ota.begin`, report `ota.error` to the requesting route so the kiosk stops waiting. A changed target also needs a fresh `ota.check_result`. Before `ota.package_ready`, it downloads and SHA-256/size verifies the primary package and every secondary range asset into per-update directories under `/data/nocturne-connector/car-thing-ota/artifacts`; update IDs and asset names must remain bounded single safe filesystem components. Delta ranges must then come only from those local files, never from HTTP in the active install. Completed files and the active session are persisted atomically for verified cache reuse and reconnect recovery, a completed handshake proactively repeats `ota.begin` plus `ota.package_ready`, and terminal completion/error cleanup removes the dedicated OTA cache only. The connector advertises checksum-envelope support with a 128 KiB transfer maximum. Keep `NOCTURNE_OTA_SERVER_URL` available for local release testing.
- A Car Thing OTA check reports no update only for a valid HTTP 200 manifest with `update_available: false`. HTTP errors and invalid manifests must set `ota.check_result.error`.
- **OTA traffic is lower priority than control traffic:** RPC chunk writers retain retransmittable envelopes for both `chunked` and `base64-newline` transports. Transfer responses and delta range chunks use the shared 128 KiB window ceiling; tiny request/ack range chunks can saturate RFCOMM control traffic during sustained delta updates. Transfer responses return native MessagePack binary inside checksum envelopes and reject windows over 128 KiB. The Pi retains its released behavior where `raw_checksum_envelopes` may select raw chunked transfer responses. Windows keeps checksum envelopes inside the active base64-newline SPP transport because its released daemon route decodes each RFCOMM line before parsing the envelope. Bulk OTA chunks yield the send lock between frames without a fixed timer, checksum retransmits use normal priority, and RFCOMM client and server writes use callback-based asynchronous `fs.write` with ordered partial-write loops. Every RPC frame awaits completion before releasing the send lock, and a connection or fd change rejects the captured write.
- **Encryption helpers live in one place** (`server/utils/encryption.ts`); don't roll your own. Shared Spotify credential reads accept Apple uppercase UUID keys and legacy raw and lowercase UUID keys. Writes retain the original user ID key derivation so released connectors can still read refreshed credentials; changing the shared write format requires a coordinated reader rollout. Spotify profile, OAuth polling, refresh and credential writes belong to the active Nocturne account and must be invalidated at sign-out or account change. Temporary Spotify refresh failures retain restored linked state and retry with capped backoff; only a confirmed OAuth rejection after reloading shared credentials may clear authorization.
- **Covers use the bulk lane:** `spotify.image.fetch` replies use bulk priority on the Pi and Windows. Their 2000-byte chunks take turns, so the small Now Playing preview finishes while a full cover is still sending, and playback replies are not held up by covers.
- **RPC CRC32 is IEEE CRC32 with the reflected `0xedb88320` polynomial.** The shared lookup table avoids per-bit work during OTA and artwork transfer. Keep golden checksum and envelope tests independent of the encoder so compatibility regressions cannot pass through matching encoder/decoder changes.

## ANTI-PATTERNS

- **Don't commit `wpa_supplicant.conf` with real credentials.** The repo file ships with placeholders; users fill it in on the SD card after flash.
- **Don't add bluetooth handling in `routes/`.** Routes are thin HTTP handlers — push device logic into `services/bluetooth-service.ts` so the WS RPC path can reuse it.
- **Don't introduce `node-*` packages** without checking Bun compat. The runtime is Bun, not Node — some `node:*` polyfills work, native bindings often don't.
- **Don't add heavy runtime deps without a reason.** A/B booting duplicates the rootfs and adds `/data`, so compressed image size is no longer the old single-rootfs 60 MB target.
- **Don't run as a non-root user inside the Pi image.** It needs DBus system bus + network config; `LICENSE` tooling assumes root password `nocturne`.
- **Don't hardcode `nocturne-connector.local` in client code.** Use relative URLs — the UI is served same-origin.

## COMMANDS

```bash
# Build the flashable Pi image (top-level)
just run                # → output/nocturne-connector_<version>.img.gz + *_update.img.gz + .sha256 files

# Build only the Bun app (no image packaging)
just connector-api      # bun install + tsc check + vite build, in src/

# Unit tests, including image service tests
just test

# Lint
just lint               # TypeScript checks including unused locals and parameters

# Cross-arch QEMU helper (registers binfmt for non-arm64 hosts)
just docker-qemu

# Local dev (runs server + Vite together — but won't have BT/DBus on host)
cd src && bun install && bun run dev
```

### Windows companion

The Windows companion lives under `windows/` plus the platform seams in `src/server/`. It uses a Tauri tray host with a lazily created WebView2 window and a compiled Bun server sidecar. The shared client UI is never forked.

```bash
just windows-check
just windows-host-test
just windows-server
just windows-test
just windows-universal
```

Connector releases use an independent `2.x` version stream. A version bump updates
`build.sh`, `src/package.json`, `windows/src-tauri/Cargo.toml`,
`windows/src-tauri/tauri.conf.json`, `windows/scripts/build-server.ts`, and
`windows/scripts/build-universal.ps1`; run Cargo afterward so `windows/Cargo.lock`
records the new host package version. Keep the Pi image, Windows host, Bun sidecar,
and installer versions aligned.

The host binds RFCOMM channel 1 for Pi-compatible SPP when available (falling back to an automatically allocated channel while advertising the same SPP UUID when Windows reserves channel 1), attempts channel 3 for the desktop probe, and uses channel 2 for the outbound Car Thing route. Windows commonly reserves channel 3 for its built-in incoming serial service, so the probe listener is best effort and paired `Nocturne` devices must also recover through a direct channel 2 dial on startup, adapter return, and route loss. Its owner-ACL named-pipe bridge uses a four-byte little-endian length followed by MessagePack, a per-process token, and connection generations. Windows media events preserve the macOS `media_generation`, metadata-before-artwork ordering, and 300 px JPEG artwork limit. `app.ready.platform` remains `web` for released firmware compatibility.

Windows-specific behavior must never change the Raspberry Pi render or runtime defaults. The native host marks its loopback WebView URL with `connector-platform=windows`; the shared UI requires that marker, a Windows browser user agent, and a loopback host before enabling Windows presentation. A Pi opened from a Windows browser remains on Linux behavior, including through a loopback tunnel unless the native marker is explicitly present. Pi retains its original header spacing, mandatory Spotify setup, BlueZ ACL connection badges, lack of a manual Disconnect control, original connection-list shape and `Device` fallback, original unpair policy, standard keepalive timeout, disk static assets, `0.0.0.0:80` bind defaults, and legacy OTA response framing. Add explicit Linux parity tests for every shared platform seam.

Pi discovery has a 60-second server deadline even if the browser closes. Repeated scans renew one BlueZ session. Manual stop and power-off cancel its deadline. The Pi connections endpoint lists live inbound and outbound RFCOMM peers once each, with only `devicePath` and `address`. Keep the inbound path when both directions are live.

Bluetooth device `connected` state in the shared UI comes from active RFCOMM routes, not the lower-level Windows ACL status. Resolve active connection labels through the normalized device cache and display generated `Bluetooth <address>` names as Unknown Device. Discovery is user-initiated only and has matching sidecar and native 30-second deadlines, and native generations prevent a stale scan worker from extending or stopping its replacement. Windows never changes OS discoverability during startup or adapter hotplug, remains connectable for its RFCOMM listeners, and sidecar initialization cancels any orphaned native discovery left by a prior sidecar. Stop discovery before starting Windows authentication. Windows custom pairing advertises only `ConfirmPinMatch`. Show the same six-digit code as the Car Thing and require explicit confirmation or rejection on Windows. Never request PIN entry, supply a fixed PIN, autoaccept a code-free ceremony, or fall back to the Win32 wizard. Require encryption and authentication in WinRT; unsupported devices need a current Car Thing image and Bluetooth driver. Native deferrals wait off the callback thread, expire after 60 seconds, and scope responses and cancellation to a unique requestId. Windows confirmation routes await native results and preserve the pending request on validation or bridge failure; the shared UI restores it on remount and exposes errors. Log the selected endpoint, ceremony (without logging the code), named numeric result, and elapsed pairing duration. Present `AuthenticationTimeout` with guidance to open the Car Thing pairing screen, keep it nearby, complete any Windows prompt, and retry; a timeout alone does not identify the underlying cause. Propagate native errors to the UI. Manual Disconnect cancels reconnect state and closes every matching inbound and outbound route without removing the bond. Windows Unpair closes every route and removes only the local Windows identities and classic bond; it must never ask the Car Thing to remove its BlueZ bond. Unpair suppresses late ACL and in-flight connection callbacks throughout that sequence. Custom pairing must resolve a fresh classic identity from the Bluetooth address so immediate repair never depends on another scan, and report an actionable error when Windows exposes no usable WinRT classic identity.

Windows device-list responses stably partition recognized `Nocturne` names ahead of all other discoveries as soon as refresh data arrives. Preserve discovery order within both groups and return the adapter's original order unchanged on Pi.

At Windows startup, prefer a connected, paired Nocturne. If a dial fails, try the other saved Car Things in address order with capped backoff. Once connected, retry only that peer. Manual selection, pairing and a live route take priority. A fresh radio lookup determines availability. While the adapter is absent, stop discovery and return powered off with empty lists. Keep saved bonds and resume a pending dial when the radio returns.

The host owns exactly one runtime tray icon; `tauri.conf.json` must not declare another one. Login startup and installer restart pass `--background`, create no window or WebView, and remain in the notification area. A normal cold launch requests one UI window and waits for sidecar readiness; any later invocation focuses that same UI. The Open action creates the shared UI lazily and closing it destroys the WebView while leaving the host and Bun sidecar alive. Sidecar exit clears readiness, supersedes the old named-pipe connection, and clears native RFCOMM routes before the replacement reconnects. Never call a helper that locks the Bluetooth state from inside an existing Bluetooth-state lock.

Windows system media matches the macOS companion setting: it defaults on, persists to `system-media-enabled.json`, and appears as the System media switch in the Windows Settings Media section. Disabling emits a final stopped update, clears metadata and artwork caches, stops volume reporting, and makes controls return `disabled`; enabling restarts monitoring and replay. Spotify-skipped mode forces media active and disables the switch. Track changes and player replacement use both source ID and COM session identity so a restarted player cannot retain a stale control target or artwork epoch. GSMTC timeline positions must be projected from `LastUpdatedTime` to emission time and sent as canonical elapsed milliseconds plus a positive playback-rate multiplier. Keep the 250 ms state poll, reanchor playing progress at most once per second unless status, rate, duration, or a seek changes, and rebase cached playing anchors before Car Thing replay so reconnection cannot move progress backward.

Spotify skip matches the macOS companion. Persist it in `spotify-skipped.json`, expose it through the Spotify API and setup UI, retain it during a relink attempt, and clear it only after authorization succeeds. While the persisted flag is set, `spotify.auth.status`, `spotify.auth.get_status`, and `app.ready` report skipped and system media remains forced on even while authorization is loading or polling.

Windows state belongs under `%LOCALAPPDATA%\\Nocturne\\Connector`; the per-user installer registers login startup and never removes that state on uninstall. Connector self-updates, host reboot, LAN serving, USB-NCM networking, and WinNAT are intentionally unsupported. Car Thing OTA remains enabled.

### Flashing & SSH

- Flash `output/*.img.gz` with Raspberry Pi Imager / balenaEtcher / `dd`.
- Edit `wpa_supplicant.conf` on the SD card root before first boot.
- Visit `http://nocturne-connector.local`. If mDNS doesn't resolve, find the Pi's IP via the router.
- SSH/UART: root password `nocturne`. SSH on port `22` (UART available too — recommended for low-level debug).
- Manual A/B helpers: `ab_active` prints the current root slot; `ab_flash <update.img.gz>` flashes the inactive slot and switches U-Boot for the next reboot.

## NOTES

- **License is Apache** (per `README.md`), distinct from the GPL-licensed firmware repos. Keep new deps' licenses compatible.
- The image generator originates from `gitlab.com/raspi-alpine/builder` — see `resources/` and `build.sh` for the bridging glue.
- Pi 1, Pi 2, Pi Zero 1 are NOT supported (no onboard Wi-Fi or wrong arch). Documented in README.
- `package.json` in `src/` is the source of truth for the runtime stack. The repo root has no `package.json` — keep it that way; the runtime IS the `src/` subtree.

Legacy OTA download bytes stream into a unique partial file and replace the completed package only after EOF/Content-Length verification. The live legacy RPC path awaits streamed MD5 hashing; the synchronous compatibility method reads bounded chunks. Both OTA implementations share `server/utils/file-io.ts` for partial-write handling. Bluetooth refresh/scan failures must remain visible without erasing previously known device/auth state. Expected missing optional files may fall back; unexpected I/O errors must be logged. Client WebSocket subscribers are isolated so one thrown callback cannot prevent delivery to the rest.
