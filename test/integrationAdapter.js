'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Test sendTo()', getHarness => {
            it('Should answer unknown commands with an error', function () {
                // the adapter start alone takes about 2 seconds
                this.timeout(30_000);
                return new Promise((resolve, reject) => {
                    // Create a fresh harness instance each test!
                    const harness = getHarness();
                    // Start the adapter and wait until it has started
                    harness
                        .startAdapterAndWait()
                        .then(() => {
                            harness.sendTo('g-homa.0', 'someUnknownCommand', null, resp => {
                                try {
                                    assert.deepStrictEqual(resp, { error: 'Unknown command!' });
                                    resolve();
                                } catch (e) {
                                    reject(e);
                                }
                            });
                        })
                        .catch(reject);
                });
            });

            it('Should list the network interfaces', function () {
                this.timeout(30_000);
                return new Promise((resolve, reject) => {
                    const harness = getHarness();
                    harness
                        .startAdapterAndWait()
                        .then(() => {
                            harness.sendTo('g-homa.0', 'getNetworkInterfaces', null, resp => {
                                try {
                                    assert.ok(Array.isArray(resp));
                                    resp.forEach((item, i) => assert.strictEqual(item.value, i));
                                    resolve();
                                } catch (e) {
                                    reject(e);
                                }
                            });
                        })
                        .catch(reject);
                });
            });
        });
    },
});
