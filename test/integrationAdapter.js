'use strict';

const assert = require('node:assert');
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
