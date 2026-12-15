import type { Plug } from 'g-homa';

/** A plug as the adapter knows it: plugs restored from the ioBroker objects have no address until they report in */
export type KnownPlug = Omit<Plug, 'ip' | 'port'> & {
    ip: string | null;
    port: number | null;
};

/** The answer of the `inclusion` and `getIPAddresses` commands */
export interface MessageResponse {
    error: string | null;
    result?: unknown;
}

/** An entry of a list that a `selectSendTo` control shows */
export interface SelectItem {
    value: number | string;
    label: string;
}

/** The measurements that are exported as states, in the order in which they are written */
export const ENERGY_MEASUREMENTS = ['voltage', 'current', 'power', 'powerFactor'] as const;
