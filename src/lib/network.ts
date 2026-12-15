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
