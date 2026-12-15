'use strict';

// Tests the address helpers of the compiled adapter: run `npm run build` first
const assert = require('node:assert');
const { isIPv4, normalizeMac, parseAddressList } = require('../build/lib/network');

describe('lib/network', () => {
    describe('isIPv4()', () => {
        it('Should accept IPv4 addresses', () => {
            assert.ok(isIPv4('192.168.1.20'));
            assert.ok(isIPv4('0.0.0.0'));
            assert.ok(isIPv4('255.255.255.255'));
        });

        it('Should refuse everything else', () => {
            for (const text of ['', '192.168.1', '192.168.1.256', '192.168.1.20.1', 'host.local', ' 192.168.1.20']) {
                assert.strictEqual(isIPv4(text), false, text);
            }
        });
    });

    describe('normalizeMac()', () => {
        it('Should remove the separators and use upper case like the plugs', () => {
            assert.strictEqual(normalizeMac('ac:cf:23:ab:cd:ef'), 'ACCF23ABCDEF');
            assert.strictEqual(normalizeMac('AC-CF-23-AB-CD-EF'), 'ACCF23ABCDEF');
            assert.strictEqual(normalizeMac('ACCF23ABCDEF'), 'ACCF23ABCDEF');
        });
    });

    describe('parseAddressList()', () => {
        it('Should return empty lists for an empty setting', () => {
            for (const text of [undefined, null, '', ' , ;']) {
                assert.deepStrictEqual(parseAddressList(text), { ips: [], macs: [], invalid: [] });
            }
        });

        it('Should split IP and MAC addresses separated by commas, semicolons or blanks', () => {
            assert.deepStrictEqual(parseAddressList('192.168.1.20, ac:cf:23:ab:cd:ef;192.168.1.21 ACCF23000001'), {
                ips: ['192.168.1.20', '192.168.1.21'],
                macs: ['ACCF23ABCDEF', 'ACCF23000001'],
                invalid: [],
            });
        });

        it('Should report entries that are neither', () => {
            assert.deepStrictEqual(parseAddressList('192.168.1.300, plug1, ACCF23'), {
                ips: [],
                macs: [],
                invalid: ['192.168.1.300', 'plug1', 'ACCF23'],
            });
        });
    });
});
