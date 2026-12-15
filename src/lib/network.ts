import { networkInterfaces } from 'node:os';

/**
 * Returns the external IPv4 addresses of all connected interfaces.
 * The index into this list is what `native.networkInterfaceIndex` refers to, so the order must not change.
 */
export function getOwnIpAddresses(): string[] {
    return (
        Object.values(networkInterfaces())
            // flatten the array structure
            .flatMap(addresses => addresses ?? [])
            // only use external IPv4 ones
            .filter(address => !address.internal && address.family === 'IPv4')
            // extract address as number array
            .map(address => address.address.split('.').map(num => +num))
            // ignore unconnected ones
            .filter(address => address[0] !== 169)
            // turn the address into a string again
            .map(a => `${a[0]}.${a[1]}.${a[2]}.${a[3]}`)
    );
}

/** Whether the text is an IPv4 address in dotted notation */
export function isIPv4(text: string): boolean {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(text) && text.split('.').every(part => Number(part) <= 255);
}

/** A MAC address as the plugs report it: without separators, in upper case ("ACCF23ABCDEF") */
export function normalizeMac(mac: string): string {
    return mac.replace(/[^0-9a-f]/gi, '').toUpperCase();
}

/** The IP and MAC addresses of a list like "192.168.1.20, AC:CF:23:AB:CD:EF" */
export interface AddressList {
    ips: string[];
    /** normalized with `normalizeMac()` */
    macs: string[];
    /** entries that are neither an IPv4 nor a MAC address */
    invalid: string[];
}

/** Splits a list of IP and MAC addresses separated by commas, semicolons or white space */
export function parseAddressList(text: string | undefined | null): AddressList {
    const list: AddressList = { ips: [], macs: [], invalid: [] };
    for (const entry of String(text ?? '').split(/[\s,;]+/)) {
        if (!entry) {
            continue;
        }
        if (isIPv4(entry)) {
            list.ips.push(entry);
        } else if (/^[0-9a-f]{2}([:-]?[0-9a-f]{2}){5}$/i.test(entry)) {
            list.macs.push(normalizeMac(entry));
        } else {
            list.invalid.push(entry);
        }
    }
    return list;
}
