'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadModule(filename, dependencies)
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, filename), 'utf8'), {
		module: loaded,
		require: (name) =>
		{
			if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name];
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return loaded.exports;
}

const HubDevice = loadModule('../drivers/hub_device.js', { 'homey-oauth2app': { OAuth2Device: class {} } });
const FanDevice = loadModule('../drivers/smart_fan_Pro2_hub/device.js', { '../hub_device': HubDevice });
const manifest = require('../drivers/smart_fan_Pro2_hub/driver.compose.json');
const appManifest = require('../app.json');

function fixture(battery, existingCapability = false)
{
	const device = new FanDevice();
	const calls = { values: {}, added: 0, warnings: [], logs: [] };
	let hasBattery = existingCapability;
	device._getHubDeviceValues = async () => ({ power: 'on', mode: 'normal', fanSpeed: 50, nightStatus: false, battery });
	device.hasCapability = (capability) => (capability === 'measure_battery') && hasBattery;
	device.addCapability = async () =>
	{
		calls.added += 1;
		hasBattery = true;
	};
	device.setCapabilityValue = async (capability, value) =>
	{
		assert.ok((capability !== 'measure_battery') || hasBattery);
		calls.values[capability] = value;
	};
	device.setAvailable = async () => {};
	device.unsetWarning = async () => {};
	device.setWarning = async (message) => calls.warnings.push(message);
	device.error = (err) => { throw err; };
	device.homey = { app: { updateLog: (message) => calls.logs.push(message), varToString: String } };
	return { device, calls };
}

async function run()
{
	assert.ok(manifest.capabilities.includes('measure_battery'));
	const driver = appManifest.drivers.find((item) => item.id === 'smart_fan_Pro2_hub');
	assert.ok(driver.capabilities.includes('measure_battery'));

	const existing = fixture('45');
	await existing.device.getHubDeviceValues();
	assert.equal(existing.calls.added, 1);
	assert.equal(existing.calls.values.measure_battery, 45);
	assert.equal(existing.calls.values.fan_speed, 0.5);
	await existing.device.getHubDeviceValues();
	assert.equal(existing.calls.added, 1);

	const paired = fixture(0, true);
	await paired.device.getHubDeviceValues();
	assert.equal(paired.calls.added, 0);
	assert.equal(paired.calls.values.measure_battery, 0);

	for (const battery of [undefined, null, -1, 101, 'invalid'])
	{
		const invalid = fixture(battery);
		await invalid.device.getHubDeviceValues();
		assert.equal(invalid.calls.added, 0);
		assert.equal(Object.prototype.hasOwnProperty.call(invalid.calls.values, 'measure_battery'), false);
		assert.equal(invalid.calls.values.onoff, true);
	}

	const failed = fixture(50);
	failed.device.addCapability = async () => { throw new Error('Cannot add battery'); };
	await failed.device.getHubDeviceValues();
	assert.equal(Object.prototype.hasOwnProperty.call(failed.calls.values, 'measure_battery'), false);
	assert.equal(failed.calls.warnings[0], 'Cannot add battery');
	assert.ok(failed.calls.logs.some((message) => message.includes('Cannot add battery')));
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack}\n`);
	process.exitCode = 1;
});
