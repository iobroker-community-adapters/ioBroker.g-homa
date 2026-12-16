# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`iobroker.g-homa` is an ioBroker adapter for **G-Homa WiFi plugs** (switchable sockets, some with energy measurement). It runs a local TCP command server and reconfigures the plugs to talk to that server instead of the vendor cloud. The protocol itself lives in the npm package [`g-homa`](https://github.com/AlCalzone/node-g-homa) (`Server`, `Manager`, `Discovery`); this adapter only maps it onto ioBroker objects and states.

TypeScript (CommonJS output). Sources live in `src/`, the published/runnable code is the compiled `build/` (`package.json` `main` is `build/main.js`). `build/` is gitignored — always run the build before starting the adapter or the integration tests.

## Commands

```bash
npm run build                             # tsc -p tsconfig.build.json  -> build/
npm run watch                             # same in watch mode
npm run check                             # type check only (tsconfig.json, noEmit)
npm run lint                              # eslint (@iobroker/eslint-config, flat config)
npx eslint -c eslint.config.mjs --fix src # autofix + prettier formatting

npm run test:package                      # validates package.json / io-package.json / admin JSON (fast)
npm run test:unit                         # mocha tests of src/lib helpers, run against build/ (build first)
npm run test:integration                  # starts a real js-controller + adapter instance
npm run translate                         # fills admin/i18n/*.json from en.json
npm run release-patch                     # @alcalzone/release-script, moves README changelog into io-package news
```

There is deliberately **no `prepare` script** — `npm ci`/`npm install` does not build. Because `build/` is neither committed nor built on install, `common.nogit` is `true` in `io-package.json`: the adapter can only be installed from npm, not from GitHub. The integration test requires that **no** js-controller is running on the machine, otherwise it aborts with "JS-Controller is already running!".

## Architecture

### Layout

| Path | Content |
| --- | --- |
| `src/main.ts` | the whole adapter: one `GHomaAdapter extends utils.Adapter` class |
| `src/setup.ts` | standalone CLI (`node build/setup.js include|configure …`) to include/configure plugs without ioBroker |
| `src/lib/network.ts` | `getOwnIpAddresses()` — the list `native.networkInterfaceIndex` indexes into; `isIPv4()`, `normalizeMac()`, `parseAddressList()` for `serverIP`/`configureOnly` |
| `src/lib/types.ts` | `KnownPlug`, message response shapes, `ENERGY_MEASUREMENTS` |
| `src/lib/adapter-config.d.ts` | augments `ioBroker.AdapterConfig` |
| `admin/jsonConfig.json` | the configuration dialog |

`src/lib/adapter-config.d.ts` is hand-maintained and must be kept in sync with `native` in `io-package.json` **and** with `admin/jsonConfig.json` — nothing generates it.

### Startup (`onReady`)

1. `migrateWifiKey()`: a WiFi key still stored in plain text (up to 0.5.3) is encrypted once, see below.
2. `info.inclusionOn` is reset to `false`.
3. The own IP is `getOwnIpAddresses()[networkInterfaceIndex]`. An invalid index logs an error and the adapter stays idle. The same index goes into `GHomaOptions` for `Manager`/`Discovery`, which pick the broadcast address by it — the order of the list must not change. A valid `native.serverIP` replaces the IP the plugs are pointed to (#24, e.g. the Docker host), not the interface used for the broadcasts. `native.configureOnly` (IP/MAC list, #26) is parsed here; once it has any entry, only plugs matching a valid one are configured — a typo must not reconfigure every plug in the network.
4. `readPlugs()` restores known plugs from the `device` objects (`native.type/firmware/shortmac/mac`) and their `info.*` states; a plug counts as online if `info.lastSeen` is younger than 60 s.
5. `Server(serverPort)` starts; on `server started` the adapter runs `configurePlugs()`: a `Manager` broadcasts `findAllPlugs()` and points every plug at `ownIP:serverPort` (only the ones in `configureOnly`, if set). Plugs found by an inclusion are always configured.

`wifiKey` is listed in `protectedNative` and `encryptedNative`: admin decrypts it for the dialog and encrypts it on save, js-controller decrypts it into `this.config`. The adapter itself never reads `this.config.wifiKey` — the dialog sends the key with the `inclusion` message. Up to 0.5.3 the key was stored in plain text, which the decryption would turn into garbage; `migrateWifiKey()` reads the raw instance object and, if the key lacks the `$/aes-192-cbc:` prefix, writes it back encrypted (js-controller then restarts the instance once). A system secret that is not 48 hex digits makes js-controller and admin fall back to the legacy format without a prefix; then a plain key cannot be told from an encrypted one and nothing is migrated.

`serverPort` and `networkInterfaceIndex` were stored as **strings** by the old HTML dialog; the code converts them with `Number()`/`parseInt()` and existing instances keep working.

### Objects and states

Per plug, `<PLUGID>` is the plug id in upper case (6 hex digits):

| ID | Notes |
| --- | --- |
| `<PLUGID>` | `device`, `native.id` is the lower-case id that `Server.switchPlug()` needs |
| `<PLUGID>.info.alive/lastSeen/ip/port` | written on every `plug updated`; `alive` also on `plug alive`/`plug dead`, but only if the state already has a value |
| `<PLUGID>.info.unreach` | always `!alive`, role `indicator.maintenance.unreach` for the type detector (`alive` has the deprecated `indicator.reachable` and stays for compatibility); `readPlugs()` creates it for plugs known from older versions |
| `<PLUGID>.lastSwitchSource` | `remote`/`local`/`unknown` |
| `<PLUGID>.state` | the switch; a non-ack write calls `server.switchPlug()` |
| `<PLUGID>.voltage/current/power/powerFactor` | only created when the plug reports that measurement |

`extendOrCreateObject()` merges instead of overwriting: for `common` the **existing** values win (user-renamed objects keep their names), for `native` the new ones win (firmware may change). It only writes when the JSON actually changed — this avoids log spam with history adapters (0.3.1). The German object names are historic; changing them would only affect new objects anyway.

### Messages (`onMessage`, `common.messagebox`)

| Command | Answer | Used by |
| --- | --- | --- |
| `inclusion` `{ psk }` | `{ error: null }`, or `{ error: 'command running' / 'missing parameter "psk"!' }` | `sendTo` button in jsonConfig |
| `getIPAddresses` | `{ error: null, result: string[] }` | kept for scripts / the old dialog |
| `getNetworkInterfaces` | `[{ value: index, label: 'index: IP = …' }]` | `selectSendTo` in jsonConfig |
| `getDevices` | HTML table (name, IP:port, alive) | `textSendTo` in jsonConfig |
| anything else | `{ error: 'Unknown command!' }` | |

The inclusion sets `info.inclusionOn`, starts a `Discovery` and sends the WiFi key for 60 s (SmartLink); `inclusion finished` delivers `{ [ip]: mac }` of the found plugs, which are then configured right away.

### Conventions

- Timers: none of the adapter's own; the `g-homa` library manages its sockets and timers. `onUnload` closes server, manager and discovery.
- Async work started from event emitters is wrapped with `.catch(e => this.log.error(...))` — never leave a floating promise.
- `main.ts` exports a factory when required (compact mode) and self-starts when run directly.

## Release flow

Changelog lives in `README.md` under the `### **WORK IN PROGRESS**` placeholder; `release-script` (config in `.releaseconfig.json`, plugins `iobroker`, `license`, `manual-review`) moves it into `io-package.json` `common.news`. CI (`.github/workflows/test-and-release.yml`) type-checks and lints (`ioBroker/testing-action-check`), then runs the adapter tests on Node 22/24/26 × Linux/Windows with `build: true` (no macOS: its runners were so scarce that jobs were cancelled after 15+ minutes in the queue and blocked the deploy). Pushing a `v*` tag publishes to npm via trusted publishing.

- `manual-review` stops before the commit with an interactive "Are you done?" that hangs in a non-interactive shell. There, run `npx release-script <patch|minor|major> --yes --plugins iobroker license` (CLI `--plugins` replaces the list of the config file), after a `--dry` run, and review the release commit yourself.
- `CHANGELOG_OLD.md` must use `##` headings, newest first: the release script moves README entries beyond the newest ones there and does not recognize `###` entries.
- The release script writes `io-package.json` with 2-space indentation; keep it that way to avoid whole-file diffs.
