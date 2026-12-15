import * as utils from '@iobroker/adapter-core';
import { Discovery, Manager, Server, type GHomaOptions, type Plug, type ServerAddress } from 'g-homa';

import { getOwnIpAddresses, isIPv4, normalizeMac, parseAddressList, type AddressList } from './lib/network';
import { ENERGY_MEASUREMENTS, type KnownPlug, type MessageResponse, type SelectItem } from './lib/types';

// some predefined responses so we only have to define them once
const RESPONSES = {
    ACK: { error: null } as MessageResponse,
    ERROR_UNKNOWN_COMMAND: { error: 'Unknown command!' } as MessageResponse,
    MISSING_PARAMETER: (paramName: string): MessageResponse => ({ error: `missing parameter "${paramName}"!` }),
    COMMAND_RUNNING: { error: 'command running' } as MessageResponse,
    RESULT: (result: unknown): MessageResponse => ({ error: null, result }),
};

/** A plug is considered to be online if it reported within this time after the adapter start */
const ALIVE_TIMEOUT = 60_000;

/** js-controller and admin put this in front of every value they encrypt, as long as the system secret allows AES */
const AES_PREFIX = '$/aes-192-cbc:';

/**
 * `info.unreach` is the inverse of `info.alive`: the type detector only knows the role `indicator.maintenance.unreach`.
 * A function, because `setObject()` adds properties to the object it gets.
 */
function getUnreachObject(): ioBroker.SettableObject {
    return {
        type: 'state',
        common: {
            name: { en: 'Device is not reachable', de: 'Gerät ist nicht erreichbar' },
            type: 'boolean',
            role: 'indicator.maintenance.unreach',
            read: true,
            write: false,
        },
        native: {},
    };
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function nameToString(name: ioBroker.StringOrTranslated | undefined): string {
    if (!name) {
        return '';
    }
    if (typeof name === 'string') {
        return name;
    }
    return name.en || Object.values(name).find(text => !!text) || '';
}

class GHomaAdapter extends utils.Adapter {
    private server: Server | null = null;
    private serverAddress: ServerAddress | null = null;
    private manager: Manager | null = null;
    private discovery: Discovery | null = null;
    private inclusionOn = false;
    private gHomaOptions: GHomaOptions = {};
    /** The IP the plugs are pointed to: the one of the network interface or `native.serverIP` */
    private ownIP = '';
    /** The plugs configured on start (`native.configureOnly`); null: all plugs found in the network */
    private configureOnly: AddressList | null = null;
    private readonly plugs: Record<string, KnownPlug> = {};
    private unloaded = false;

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'g-homa' });

        this.on('ready', () => this.onReady());
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('message', obj => this.onMessage(obj));
        this.on('unload', callback => this.onUnload(callback));
    }

    private async onReady(): Promise<void> {
        try {
            await this.migrateWifiKey();
        } catch (e) {
            this.log.warn(`Cannot encrypt the stored WiFi key: ${(e as Error).message}`);
        }

        // Objekte zurücksetzen
        await this.setStateAsync('info.inclusionOn', false, true);

        // richtige IP-Adresse auswählen.
        // The old HTML dialog stored the index as a string; `Number()` keeps "0", "1", … working as before.
        const networkInterfaceIndex = Number(this.config.networkInterfaceIndex || 0);
        this.gHomaOptions = { networkInterfaceIndex };
        const ownIP = getOwnIpAddresses()[networkInterfaceIndex];
        if (ownIP == null) {
            this.log.error('Invalid network interface configured. Please check your configuration!');
            return;
        }
        this.ownIP = ownIP;
        // e.g. in Docker the plugs cannot reach the IP of the network interface (#24)
        const serverIP = String(this.config.serverIP ?? '').trim();
        if (serverIP && isIPv4(serverIP)) {
            this.ownIP = serverIP;
        } else if (serverIP) {
            this.log.error(`Invalid server IP "${serverIP}": the plugs are pointed to ${ownIP}`);
        }

        // Without any entry all plugs are configured. With entries only the valid ones count, even if none is
        // valid: a typo must not lead to all plugs in the network being reconfigured (#26).
        const configureOnly = parseAddressList(this.config.configureOnly);
        for (const entry of configureOnly.invalid) {
            this.log.warn(`"${entry}" in "Configure only these plugs" is neither an IPv4 nor a MAC address`);
        }
        if (configureOnly.ips.length || configureOnly.macs.length || configureOnly.invalid.length) {
            this.configureOnly = configureOnly;
        }

        // bekannte Plugs einlesen
        await this.readPlugs();

        // Server zuerst starten, damit wir den Port kennen
        await this.setStateAsync('info.connection', false, true);
        if (this.unloaded) {
            // stopped while the plugs were read: a server started now would never be closed
            return;
        }
        this.log.info('starting server...');
        // The old HTML dialog stored the port as a string. Without a valid port the server listens on a random one.
        const port = parseInt(String(this.config.serverPort), 10);
        const server = new Server(Number.isNaN(port) ? undefined : port);
        this.server = server;
        server.once('server started', (address: ServerAddress) => {
            this.serverAddress = address;
            this.log.info(`server started on port ${address.port}`);
            void this.setState('info.connection', true, true);

            // aktive Plugs konfigurieren
            this.configurePlugs();
        });
        // auf Events des Servers lauschen
        server
            .on('server closed', () => {
                void this.setState('info.connection', false, true);
                this.log.info('The local server was shut down');
            })
            .on('plug added', (id: string) => {
                // vorerst nichts zu tun
                if (!(id in this.plugs)) {
                    this.log.info(`Added plug with ID ${id}`);
                }
            })
            .on('plug updated', (plug: Plug) => {
                // Objekt merken
                this.plugs[plug.id] = plug;
                this.log.debug(`Got updated info for Plug ${plug.id}:
  state: ${plug.state ? 'on' : 'off'}
  switched from: ${plug.lastSwitchSource}
  type: ${plug.type}`);
                const { current, power, powerFactor, voltage } = plug.energyMeasurement;
                if (voltage != null) {
                    this.log.debug(`  Voltage: ${voltage} V`);
                }
                if (current != null) {
                    this.log.debug(`  Current: ${current} A`);
                }
                if (power != null) {
                    this.log.debug(`  Power: ${power} W`);
                }
                if (powerFactor != null) {
                    this.log.debug(`  Power factor: ${powerFactor}`);
                }
                // und nach ioBroker exportieren
                this.extendPlug(plug).catch(e =>
                    this.log.error(`Cannot update plug ${plug.id}: ${(e as Error).message}`),
                );
            })
            .on('plug dead', (id: string) => this.onPlugAlive(id, false))
            .on('plug alive', (id: string) => this.onPlugAlive(id, true));

        // watch states
        this.subscribeStates('*');
    }

    /**
     * Up to 0.5.3 the WiFi key was stored in plain text. Now it is listed in `encryptedNative`: admin decrypts it for
     * the dialog and encrypts it on save, js-controller decrypts it into `this.config`. A key that is still plain text
     * would come out of the decryption as garbage, so it is encrypted here once.
     */
    private async migrateWifiKey(): Promise<void> {
        const id = `system.adapter.${this.namespace}`;
        const instanceObj = (await this.getForeignObjectAsync(id)) as ioBroker.InstanceObject | null | undefined;
        // the raw value: `this.config.wifiKey` has already been run through the decryption
        const wifiKey: unknown = instanceObj?.native.wifiKey;
        if (
            !instanceObj?.encryptedNative?.includes('wifiKey') ||
            typeof wifiKey !== 'string' ||
            !wifiKey ||
            wifiKey.startsWith(AES_PREFIX)
        ) {
            return;
        }
        const systemConfig = await this.getForeignObjectAsync('system.config');
        const secret: unknown = systemConfig?.native.secret;
        if (typeof secret !== 'string' || !/^[0-9a-f]{48}$/.test(secret)) {
            // With such a secret every value is encrypted without a prefix (legacy format),
            // so a plain-text key cannot be told from an encrypted one.
            this.log.debug('The system secret does not allow AES: the WiFi key is left as it is');
            return;
        }
        this.config.wifiKey = wifiKey;
        instanceObj.native.wifiKey = this.encrypt(secret, wifiKey);
        this.log.info('The WiFi key is stored encrypted from now on');
        // js-controller restarts the instance because its configuration changed
        await this.setForeignObjectAsync(id, instanceObj);
    }

    private onPlugAlive(id: string, alive: boolean): void {
        if (this.plugs[id]) {
            this.plugs[id].online = alive;
        }
        this.log.info(`Plug ${id} is now ${alive ? 'alive' : 'dead'}`);

        // only update the state if the plug was already exported to ioBroker
        const iobID = `${id.toUpperCase()}.info.alive`;
        this.getStateAsync(iobID)
            .then(async state => {
                if (state && state.val != null) {
                    await this.setStateAsync(iobID, alive, true);
                    // readPlugs() or extendPlug() has created it
                    await this.setStateAsync(`${id.toUpperCase()}.info.unreach`, !alive, true);
                }
            })
            .catch(e => this.log.error(`Cannot update ${iobID}: ${(e as Error).message}`));
    }

    // is called if a subscribed state changes
    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state || state.ack) {
            return;
        }
        if (id.endsWith('.state')) {
            // Switch soll geschaltet werden
            // Device finden
            const matches = /([0-9A-Fa-f]{6})\.state$/.exec(id);
            if (matches?.length) {
                const switchId = matches[1];
                this.getObjectAsync(switchId.toUpperCase())
                    .then(obj => {
                        if (obj?.native.id) {
                            // the value is passed on unchanged, as it always was
                            this.server?.switchPlug(obj.native.id, state.val as boolean);
                        }
                    })
                    .catch(e => this.log.error(`Cannot switch plug ${switchId}: ${(e as Error).message}`));
            }
        } else if (/info\.inclusionOn/.test(id)) {
            this.inclusionOn = state.val as boolean;
        }
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj) {
            return;
        }

        // responds to the adapter that sent the original message
        const respond = (response: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, response, obj.callback);
            }
        };

        // make required parameters easier
        const requireParams = (...params: string[]): boolean => {
            for (const param of params) {
                if (!(obj.message && Object.prototype.hasOwnProperty.call(obj.message, param))) {
                    respond(RESPONSES.MISSING_PARAMETER(param));
                    return false;
                }
            }
            return true;
        };

        // handle the message
        switch (obj.command) {
            case 'inclusion':
                if (!requireParams('psk')) {
                    return;
                }
                if (this.inclusionOn) {
                    respond(RESPONSES.COMMAND_RUNNING);
                    return;
                }
                try {
                    await this.startInclusion((obj.message as { psk: string }).psk);
                    respond(RESPONSES.ACK);
                } catch (e) {
                    respond({ error: (e as Error).message });
                }
                return;

            case 'getIPAddresses':
                respond(RESPONSES.RESULT(getOwnIpAddresses()));
                return;

            // used by the selectSendTo control in admin/jsonConfig.json
            case 'getNetworkInterfaces': {
                const list: SelectItem[] = getOwnIpAddresses().map((ip, i) => ({
                    value: i,
                    label: `${i}: IP = ${ip}`,
                }));
                respond(list);
                return;
            }

            // used by the textSendTo control in admin/jsonConfig.json
            case 'getDevices':
                try {
                    respond(await this.getDevicesHtml());
                } catch (e) {
                    respond(`Cannot read devices: ${(e as Error).message}`);
                }
                return;

            default:
                respond(RESPONSES.ERROR_UNKNOWN_COMMAND);
                return;
        }
    }

    private async startInclusion(psk: string): Promise<void> {
        // The flag is set here and not only by a write to info.inclusionOn, so a second request is refused
        this.inclusionOn = true;
        let discovery: Discovery;
        try {
            await this.setStateAsync('info.inclusionOn', true, true);
            discovery = new Discovery(this.gHomaOptions);
        } catch (e) {
            this.inclusionOn = false;
            await this.setStateAsync('info.inclusionOn', false, true);
            throw e;
        }
        this.discovery = discovery;
        discovery
            // `Discovery` reports the found devices as `{ [ip]: mac }`
            .once('inclusion finished', (devices: Record<string, string> | undefined) => {
                this.discovery = null;
                this.inclusionOn = false;
                this.setStateAsync('info.inclusionOn', false, true)
                    .then(() => {
                        // do something with included devices
                        discovery.close();
                        const ipAddresses = Object.keys(devices || {});
                        if (ipAddresses.length > 0) {
                            this.log.info(`Included ${ipAddresses.length} plug(s): ${ipAddresses.join(', ')}`);
                            this.configurePlugs(ipAddresses);
                        }
                    })
                    .catch(e => this.log.error(`Cannot finish the inclusion: ${(e as Error).message}`));
            })
            .once('ready', () => {
                // start inclusion
                discovery.beginInclusion(psk);
            });
    }

    // is called when adapter shuts down - callback has to be called under any circumstances!
    private onUnload(callback: () => void): void {
        this.unloaded = true;
        for (const closable of [this.server, this.manager, this.discovery]) {
            try {
                closable?.close();
            } catch {
                // already closed
            }
        }
        callback();
    }

    private configurePlugs(ipAddresses?: string[]): void {
        if (this.unloaded) {
            return;
        }
        const manager = new Manager(this.gHomaOptions);
        this.manager = manager;
        manager.once('ready', () => {
            this.configurePlugsWith(manager, ipAddresses).catch(e =>
                this.log.error(`Cannot configure plugs: ${(e as Error).message}`),
            );
        });
    }

    private async configurePlugsWith(manager: Manager, ipAddresses?: string[]): Promise<void> {
        const serverPort = this.serverAddress!.port;
        let promises: Promise<boolean>[];
        if (ipAddresses?.length) {
            // configure specific plugs: the ones just included, whatever `configureOnly` says
            promises = ipAddresses.map(ip => manager.configurePlug(ip, this.ownIP, serverPort));
        } else {
            // configure all plugs
            this.log.info('searching plugs');
            // die Steckdosen zu suchen
            let activePlugs = await manager.findAllPlugs();
            const configureOnly = this.configureOnly;
            if (configureOnly) {
                activePlugs = activePlugs.filter(plug => {
                    const selected =
                        configureOnly.ips.includes(plug.ip) || configureOnly.macs.includes(normalizeMac(plug.mac));
                    if (!selected) {
                        this.log.info(`Plug ${plug.ip} (MAC ${plug.mac}) is not in "Configure only these plugs"`);
                    }
                    return selected;
                });
            }
            // und zu konfigurieren
            this.log.debug(`Pointing ${activePlugs.length} plug(s) to ${this.ownIP}:${serverPort}`);
            promises = activePlugs.map(addr => manager.configurePlug(addr.ip, this.ownIP, serverPort));
        }
        await Promise.all(promises);
        manager.close();
    }

    private async readPlugs(): Promise<void> {
        try {
            this.log.info('enumerating known plugs...');
            const iobPlugs = await this.getForeignObjectsAsync(`${this.namespace}.*`, 'device');
            for (const [id, iobPlug] of Object.entries(iobPlugs)) {
                // Objekt erstellen
                const plugId = id.substring(id.lastIndexOf('.') + 1).toLowerCase();
                const plug: KnownPlug = {
                    id: plugId,
                    ip: null,
                    port: null,
                    type: iobPlug.native.type,
                    firmware: iobPlug.native.firmware,
                    lastSeen: 0,
                    lastSwitchSource: 'unknown',
                    shortmac: iobPlug.native.shortmac,
                    mac: iobPlug.native.mac,
                    online: false,
                    state: false,
                    energyMeasurement: {},
                };
                this.plugs[plugId] = plug;
                // Eigenschaften einlesen
                let state = await this.getStateAsync(`${id}.info.lastSeen`);
                if (state && state.val != null) {
                    plug.lastSeen = state.val as number;
                }

                state = await this.getStateAsync(`${id}.info.lastSwitchSource`);
                if (state && state.val != null) {
                    plug.lastSwitchSource = state.val as KnownPlug['lastSwitchSource'];
                }

                state = await this.getStateAsync(`${id}.info.ip`);
                if (state && state.val != null) {
                    plug.ip = state.val as string;
                }

                state = await this.getStateAsync(`${id}.info.port`);
                if (state && state.val != null) {
                    plug.port = state.val as number;
                }

                // nicht den Schaltzustand, der wird vom Gerät selbst verraten

                // Erreichbarkeit prüfen
                plug.online = Date.now() - plug.lastSeen <= ALIVE_TIMEOUT;
                await this.setStateChangedAsync(`${id}.info.alive`, plug.online, true);
                // plugs known from versions before info.unreach existed get it here
                await this.extendOrCreateObject(`${id}.info.unreach`, getUnreachObject());
                await this.setStateChangedAsync(`${id}.info.unreach`, !plug.online, true);
                this.log.info(`found plug with id ${plugId} (${plug.online ? 'online' : 'offline'})`);
            }
        } catch {
            // egal
        }
    }

    private async extendPlug(plug: Plug): Promise<void> {
        const prefix = plug.id.toUpperCase();
        const objects: Promise<{ id: string }>[] = [
            // Gerät selbst
            this.extendOrCreateObject(`${prefix}`, {
                type: 'device',
                common: {
                    name: `G-Homa WiFi plug ${plug.id.toUpperCase()}`,
                },
                native: {
                    id: plug.id,
                    shortmac: plug.shortmac,
                    mac: plug.mac,
                    type: plug.type,
                    firmware: plug.firmware,
                },
            }),
            // Info-Channel
            this.extendOrCreateObject(`${prefix}.info`, {
                type: 'channel',
                common: {
                    name: 'Information über das Gerät',
                },
                native: {},
            }),
            // Kommunikation
            this.extendOrCreateObject(`${prefix}.info.alive`, {
                type: 'state',
                common: {
                    name: 'Ob das Gerät erreichbar ist',
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false,
                },
                native: {},
            }),
            this.extendOrCreateObject(`${prefix}.info.unreach`, getUnreachObject()),
            this.extendOrCreateObject(`${prefix}.info.lastSeen`, {
                type: 'state',
                common: {
                    name: 'Wann zuletzt eine Rückmeldung vom Gerät kam',
                    type: 'number',
                    role: 'value.time',
                    read: true,
                    write: false,
                },
                native: {},
            }),
            this.extendOrCreateObject(`${prefix}.info.ip`, {
                type: 'state',
                common: {
                    name: 'Letzte bekannte IP-Adresse',
                    type: 'string',
                    role: 'value',
                    read: true,
                    write: false,
                },
                native: {},
            }),
            this.extendOrCreateObject(`${prefix}.info.port`, {
                type: 'state',
                common: {
                    name: 'Letzter bekannter Port',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
                native: {},
            }),
            // Schalten des Geräts
            this.extendOrCreateObject(`${prefix}.lastSwitchSource`, {
                type: 'state',
                common: {
                    name: 'Von wo das Gerät zuletzt geschaltet wurde (remote oder lokal)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
                native: {},
            }),
            this.extendOrCreateObject(`${prefix}.state`, {
                type: 'state',
                common: {
                    name: 'Schaltzustand des Geräts',
                    type: 'boolean',
                    role: 'switch',
                    read: true,
                    write: true,
                },
                native: {},
            }),
        ];
        // Alle benötigten Energiemessungs-Objekte erstellen
        this.log.debug(`extendPlug: type = ${plug.type}, energyMeasurement != null: ${plug.energyMeasurement != null}`);
        // The existence of the measurements decides, not plug.type === "withEnergyMeasurement" (see 0.3.2)
        if (plug.energyMeasurement != null) {
            this.log.debug(`current != null: ${plug.energyMeasurement.current != null}`);
            if (plug.energyMeasurement.current != null) {
                objects.push(
                    this.extendOrCreateObject(`${prefix}.current`, {
                        type: 'state',
                        common: {
                            name: 'Stromstärke',
                            type: 'number',
                            role: 'level.current',
                            read: true,
                            write: false,
                            unit: 'A',
                        },
                        native: {},
                    }),
                );
            }

            this.log.debug(`powerFactor != null: ${plug.energyMeasurement.powerFactor != null}`);
            if (plug.energyMeasurement.powerFactor != null) {
                objects.push(
                    this.extendOrCreateObject(`${prefix}.powerFactor`, {
                        type: 'state',
                        common: {
                            name: 'Wirkfaktor',
                            type: 'number',
                            role: 'level.powerFactor',
                            read: true,
                            write: false,
                        },
                        native: {},
                    }),
                );
            }

            this.log.debug(`power != null: ${plug.energyMeasurement.power != null}`);
            if (plug.energyMeasurement.power != null) {
                objects.push(
                    this.extendOrCreateObject(`${prefix}.power`, {
                        type: 'state',
                        common: {
                            name: 'Leistungaufnahme',
                            type: 'number',
                            role: 'level.power',
                            read: true,
                            write: false,
                            unit: 'W',
                        },
                        native: {},
                    }),
                );
            }

            this.log.debug(`voltage != null: ${plug.energyMeasurement.voltage != null}`);
            if (plug.energyMeasurement.voltage != null) {
                objects.push(
                    this.extendOrCreateObject(`${prefix}.voltage`, {
                        type: 'state',
                        common: {
                            name: 'Spannung',
                            type: 'number',
                            role: 'level.voltage',
                            read: true,
                            write: false,
                            unit: 'V',
                        },
                        native: {},
                    }),
                );
            }
        }
        // Sicherstellen, dass die Objekte existieren
        await Promise.all(objects);

        // Jetzt die Werte speichern
        const states: Promise<unknown>[] = [
            this.setStateAsync(`${prefix}.info.alive`, plug.online, true),
            this.setStateAsync(`${prefix}.info.unreach`, !plug.online, true),
            this.setStateAsync(`${prefix}.info.lastSeen`, plug.lastSeen, true),
            this.setStateAsync(`${prefix}.info.ip`, plug.ip, true),
            this.setStateAsync(`${prefix}.info.port`, plug.port, true),
            this.setStateAsync(`${prefix}.lastSwitchSource`, plug.lastSwitchSource, true),
            this.setStateAsync(`${prefix}.state`, plug.state, true),
        ];
        // alle vorhandenen Energiemessungs-Werte speichern
        for (const measurement of ENERGY_MEASUREMENTS) {
            this.log.debug(`${measurement} in plug.energyMeasurement => ${measurement in plug.energyMeasurement}`);
            if (measurement in plug.energyMeasurement) {
                states.push(
                    this.setStateAsync(`${prefix}.${measurement}`, plug.energyMeasurement[measurement] as number, true),
                );
            }
        }
        await Promise.all(states);
    }

    private async extendOrCreateObject(id: string, obj: ioBroker.SettableObject): Promise<{ id: string }> {
        const existing = await this.getObjectAsync(id);
        if (existing == null) {
            return this.setObjectAsync(id, obj);
        }
        // merge all properties together
        const oldObjAsString = JSON.stringify(existing);
        const merged = existing as unknown as Record<string, unknown>;
        for (const [prop, value] of Object.entries(obj)) {
            const current = merged[prop];
            if (typeof current === 'object') {
                if (prop === 'common') {
                    // we prefer to keep the existing properties
                    merged[prop] = { ...(value as object), ...current };
                } else {
                    // overwrite with new ones as the firmware or similar might actually have changed
                    merged[prop] = { ...current, ...(value as object) };
                }
            } else {
                merged[prop] = value;
            }
        }
        if (oldObjAsString !== JSON.stringify(merged)) {
            return this.setObjectAsync(id, existing);
        }
        // nothing to update
        return { id };
    }

    /** Renders the list of known plugs for the configuration dialog (the table of the old HTML dialog) */
    private async getDevicesHtml(): Promise<string> {
        const devices = await this.getForeignObjectsAsync(`${this.namespace}.*`, 'device');
        // a wildcard only at the end lets the states DB use its index
        const states = await this.getForeignStatesAsync(`${this.namespace}.*`);

        const cell = 'padding: 4px 24px 4px 0; text-align: left';
        const rows = Object.keys(devices)
            .sort()
            .map(id => {
                const ip = states[`${id}.info.ip`];
                const port = states[`${id}.info.port`];
                const address = ip && port ? `${String(ip.val)}:${String(port.val)}` : '<unknown>';
                // like the old dialog: a plug without an alive state counts as alive
                const alive = states[`${id}.info.alive`] ? !!states[`${id}.info.alive`].val : true;
                const color = alive ? 'green' : 'darkred';
                return (
                    `<tr><td style="${cell}">${escapeHtml(nameToString(devices[id].common.name))}</td>` +
                    `<td style="${cell}">${escapeHtml(address)}</td>` +
                    `<td style="${cell}"><b style="color: ${color}">&#9724;</b> ${alive ? 'alive' : 'dead'}</td></tr>`
                );
            });

        return (
            '<table style="border-collapse: collapse"><thead><tr>' +
            `<th style="${cell}">Name</th><th style="${cell}">IP/Port</th><th style="${cell}">State</th>` +
            `</tr></thead><tbody>${rows.join('')}</tbody></table>`
        );
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new GHomaAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new GHomaAdapter())();
}
