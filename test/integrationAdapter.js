'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

/**
 * Starts the adapter, sends a message to it and checks the answer.
 * Every call needs its own suite: within one suite the adapter keeps running, and a second
 * `startAdapterAndWait()` would only resolve with the next update of the `alive` state.
 */
function testSendTo(getHarness, command, check) {
    return new Promise((resolve, reject) => {
        const harness = getHarness();
        harness
            .startAdapterAndWait()
            .then(() => {
                harness.sendTo('g-homa.0', command, null, resp => {
                    try {
                        check(resp);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
            })
            .catch(reject);
    });
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('sendTo() with an unknown command', getHarness => {
            it('Should answer with an error', function () {
                // the adapter start alone takes about 2 seconds
                this.timeout(30_000);
                return testSendTo(getHarness, 'someUnknownCommand', resp =>
                    assert.deepStrictEqual(resp, { error: 'Unknown command!' }),
                );
            });
        });

        suite('sendTo() getNetworkInterfaces', getHarness => {
            it('Should list the network interfaces', function () {
                this.timeout(30_000);
                return testSendTo(getHarness, 'getNetworkInterfaces', resp => {
                    assert.ok(Array.isArray(resp));
                    resp.forEach((item, i) => assert.strictEqual(item.value, i));
                });
            });
        });

        suite('A WiFi key stored in plain text (up to 0.5.3)', getHarness => {
            it('Should be stored encrypted after the start', async function () {
                this.timeout(30_000);
                const harness = getHarness();
                const id = 'system.adapter.g-homa.0';
                const plainKey = '0123456789 Schlüssel';

                // Written past `changeAdapterConfig()` on purpose, which would encrypt the key
                const obj = await harness.objects.getObjectAsync(id);
                assert.deepStrictEqual(obj.encryptedNative, ['wifiKey']);
                obj.native.wifiKey = plainKey;
                await harness.objects.setObjectAsync(id, obj);

                await harness.startAdapterAndWait();
                // the instance is "alive" before onReady() has run, so wait for the migration
                let stored = plainKey;
                for (let i = 0; i < 50 && stored === plainKey; i++) {
                    await new Promise(resolve => setTimeout(resolve, 200));
                    stored = (await harness.objects.getObjectAsync(id)).native.wifiKey;
                }
                assert.ok(stored.startsWith('$/aes-192-cbc:'), `not encrypted: ${stored}`);

                // decrypted like js-controller and admin do it, the plain key must come back
                const { secret } = (await harness.objects.getObjectAsync('system.config')).native;
                const [, iv, encrypted] = stored.split(':');
                const decipher = crypto.createDecipheriv(
                    'aes-192-cbc',
                    Buffer.from(secret, 'hex'),
                    Buffer.from(iv, 'hex'),
                );
                const decrypted = Buffer.concat([
                    decipher.update(Buffer.from(encrypted, 'hex')),
                    decipher.final(),
                ]).toString('utf8');
                assert.strictEqual(decrypted, plainKey);
            });
        });

        suite('A plug known from a version without info.unreach', getHarness => {
            it('Should get info.unreach as the inverse of info.alive', async function () {
                this.timeout(30_000);
                const harness = getHarness();
                // the objects 0.5.3 created for a plug (the rest is not needed by readPlugs())
                await harness.objects.setObjectAsync('g-homa.0.ABCDEF', {
                    type: 'device',
                    common: { name: 'G-Homa WiFi plug ABCDEF' },
                    native: { id: 'abcdef', shortmac: 'abcdef', mac: 'ACCF23ABCDEF', type: 'normal', firmware: '' },
                });
                await harness.objects.setObjectAsync('g-homa.0.ABCDEF.info.alive', {
                    type: 'state',
                    common: { name: 'alive', type: 'boolean', role: 'indicator.reachable', read: true, write: false },
                    native: {},
                });

                await harness.startAdapterAndWait();
                // never seen: offline, so unreachable
                let state = null;
                for (let i = 0; i < 50 && !state; i++) {
                    await new Promise(resolve => setTimeout(resolve, 200));
                    state = await harness.states.getStateAsync('g-homa.0.ABCDEF.info.unreach');
                }
                assert.ok(state, 'info.unreach was not written');
                assert.strictEqual(state.val, true);
                assert.strictEqual(state.ack, true);
                assert.strictEqual((await harness.states.getStateAsync('g-homa.0.ABCDEF.info.alive')).val, false);
                const obj = await harness.objects.getObjectAsync('g-homa.0.ABCDEF.info.unreach');
                assert.strictEqual(obj.common.role, 'indicator.maintenance.unreach');
            });
        });

        suite('sendTo() getDevices', getHarness => {
            it('Should render the (empty) device table', function () {
                this.timeout(30_000);
                return testSendTo(getHarness, 'getDevices', resp => {
                    assert.strictEqual(typeof resp, 'string');
                    assert.ok(resp.startsWith('<table'));
                });
            });
        });
    },
});
