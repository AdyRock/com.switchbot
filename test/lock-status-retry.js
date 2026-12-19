'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const lockState = require('../lib/lock_state');

const source = fs.readFileSync(path.join(__dirname, '../lib/lock_advanced_hub_device.js'), 'utf8');
const deviceModule = { exports: {} };
vm.runInNewContext(source, {
	module: deviceModule,
	require: (name) =>
	{
		if (name === '../drivers/hub_device')
		{
			return class {};
		}
		if (name === './lock_state') return lockState;
		throw new Error(`Unexpected dependency: ${name}`);
	},
});
const LockAdvancedHubDevice = deviceModule.exports;

function createDevice(statusError)
{
	const timers = [];
	const device = new LockAdvancedHubDevice();
	device.homey = {
		app: {
			updateLog: () => {},
			varToString: (value) => String(value),
		},
		clearTimeout: () => {},
		setTimeout: (callback, delay) =>
		{
			timers.push({ callback, delay });
			return timers.length;
		},
	};
	device._getHubDeviceValues = async () =>
	{
		throw statusError;
	};
	device.setWarning = async () => {};
	device.error = () => {};

	return { device, timers };
}

async function run()
{
	const { device, timers } = createDevice(new Error('500: Internal Server Error'));
	await device.getHubDeviceValues();

	assert.equal(timers.length, 1);
	assert.equal(timers[0].delay, 10000);

	await timers[0].callback();
	assert.equal(device.lockStatusRetryTimer, null);
	assert.equal(timers.length, 1);

	const rateLimited = createDevice(Object.assign(new Error('Too many requests'), { statusCode: 429 }));
	await rateLimited.device.getHubDeviceValues();
	assert.equal(rateLimited.timers.length, 0);
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
