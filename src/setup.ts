// Command line tool to include and configure G-Homa plugs without ioBroker: `node build/setup.js <command>`
import { Discovery, Manager, type GHomaOptions } from 'g-homa';
import minimist from 'minimist';

// keep these as strings: a numeric WiFi key or MAC must not lose leading zeros
const argv = minimist(process.argv.slice(2), { string: ['psk', 'server', 'ignore', 'restore'] });

function printUsage(): void {
    console.log('usage: node setup.js <command> [options]');
    console.log('the supported commands are:');
    console.log('');
    console.log('  include [--interface=<network interface index>] --psk=<wifi key>');
    console.log('include new plugs into the WiFi network');
    console.log('');
    console.log(
        '  configure [--interface=<network interface index>] [--server=<server ip> --port=<server port>] [--ignore <MAC>] [--restore <MAC>]',
    );
    console.log('configures all plugs to communicate with the given server.');
    console.log('Plugs can be ignored (--ignore) or restored (--restore) to the original settings.');
    console.log('By writing those arguments multiple times, more plugs can be ignored or restored');
    console.log('');
}

// The process is never ended forcibly: it ends by itself once the UDP socket of the library is closed.
function fail(): void {
    printUsage();
}

function ensureArray(arrOrString: string | string[]): string[] {
    if (typeof arrOrString === 'string') {
        return [arrOrString];
    }
    return arrOrString;
}

function include(options: GHomaOptions | undefined): void {
    // make sure we have a psk
    if (!('psk' in argv)) {
        return fail();
    }

    console.log('starting inclusion...');
    console.log('Please put your plug into inclusion mode (LED flashing fast)');

    const discovery = new Discovery(options);
    discovery
        .on('inclusion finished', (devices: Record<string, string>) => {
            // do something with included devices
            console.log('inclusion process finished...');
            const numPlugs = Object.keys(devices).length;
            if (numPlugs > 0) {
                console.log(`found ${numPlugs} plugs:`);
                for (const [ip, mac] of Object.entries(devices)) {
                    console.log(`  IP = ${ip}, MAC = ${mac}`);
                }
            } else {
                console.log('no plugs found!');
            }
            // we're done!
            discovery.close();
        })
        .once('ready', () => {
            // start inclusion
            discovery.beginInclusion(String(argv.psk));
        });
}

async function configure(options: GHomaOptions | undefined): Promise<void> {
    const manager = new Manager(options);
    try {
        await configureWith(manager);
    } finally {
        manager.close();
    }
}

async function configureWith(manager: Manager): Promise<void> {
    const ignoredMacs = ensureArray(argv.ignore || []);
    const restoredMacs = ensureArray(argv.restore || []);
    await new Promise<void>(resolve => manager.once('ready', () => resolve()));

    console.log('searching plugs...');
    const plugs = await manager.findAllPlugs(/* optional duration in ms */);
    console.log(`${plugs.length} plugs found`);

    console.log('');
    console.log('configuring plugs...');
    // do the work
    const promises = plugs.map((p): Promise<boolean | undefined> => {
        if (ignoredMacs.includes(p.mac)) {
            // don't care
        } else if (restoredMacs.includes(p.mac)) {
            // reset this plug
            return manager.restorePlug(p.ip);
        } else if ('server' in argv && 'port' in argv) {
            // configure this plug
            return manager.configurePlug(p.ip, String(argv.server), argv.port as number | string);
        }
        return Promise.resolve(undefined);
    });
    await Promise.all(promises);
    console.log('done!');
}

function main(): void {
    // make sure we have exactly one command
    if (argv._.length !== 1) {
        return fail();
    }

    let options: GHomaOptions | undefined;
    if ('interface' in argv) {
        const index = parseInt(String(argv.interface), 10);
        if (!Number.isNaN(index) && index >= 0) {
            options = { networkInterfaceIndex: index };
        }
    }

    switch (argv._[0]) {
        case 'include':
            include(options);
            break;

        case 'configure':
            configure(options).catch(e => {
                console.error(`Cannot configure plugs: ${(e as Error).message}`);
                process.exitCode = 1;
            });
            break;

        default:
            return fail();
    }
}

main();
