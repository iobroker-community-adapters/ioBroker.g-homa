// Augments the globally declared ioBroker types with everything this adapter adds.
// Keep in sync with `native` in io-package.json and with admin/jsonConfig.json.
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            /**
             * WiFi key (PSK) that is sent to new plugs during the inclusion. Listed in `encryptedNative`:
             * stored encrypted, decrypted here. Up to 0.5.3 it was stored in plain text, see `migrateWifiKey()`.
             */
            wifiKey: string;
            /**
             * TCP port of the local command server that the plugs connect to.
             * The old HTML dialog stored it as a string, so existing instances may still hold one.
             */
            serverPort: number;
            /**
             * Index into the list of own external IPv4 addresses (`getOwnIpAddresses()`).
             * The old HTML dialog stored it as a string, so existing instances may still hold one.
             */
            networkInterfaceIndex: number;
            /**
             * IPv4 address the plugs are pointed to instead of the one of the network interface (#24),
             * e.g. the address of the Docker host. Empty: the address of the network interface.
             */
            serverIP: string;
            /**
             * IP or MAC addresses of the plugs the adapter reconfigures on start, separated by commas (#26).
             * Empty: every plug found in the network. Plugs found by an inclusion are always configured.
             */
            configureOnly: string;
        }
    }
}

export {}; // required so the file is treated as a module
