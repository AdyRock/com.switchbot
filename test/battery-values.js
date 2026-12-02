'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class OAuth2Device {}

function loadHubDevice()
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../drivers/hub_device.js'), 'utf8'), {
		module: loaded,
		require: (name) =>
		{
			if (name === 'homey-oauth2app') return { OAuth2Device };
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return loaded.exports;
}

const HubDevice = loadHubDevice();
const device = Object.create(HubDevice.prototype);

assert.equal(device.normalizeBatteryPercentage(64), 64);
assert.equal(device.normalizeBatteryPercentage(0), 0);
assert.equal(device.normalizeBatteryPercentage('45'), 45);
assert.equal(device.normalizeBatteryPercentage(64.4), 64);
assert.equal(device.normalizeBatteryPercentage(null), null);
assert.equal(device.normalizeBatteryPercentage(undefined), null);
assert.equal(device.normalizeBatteryPercentage(-1), null);
assert.equal(device.normalizeBatteryPercentage(101), null);
assert.equal(device.normalizeBatteryPercentage('not-a-percentage'), null);

process.stdout.write('PASS Hub battery percentage normalization\n');
