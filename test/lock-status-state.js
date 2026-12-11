'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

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
		throw new Error(`Unexpected dependency: ${name}`);
	},
	Set,
});
const LockAdvancedHubDevice = deviceModule.exports;

function createDevice(initialValues = {})
{
	const values = { ...initialValues };
	const calls = [];
	const triggers = [];
	const device = new LockAdvancedHubDevice();
	device.homey = {
		__: (value) => ({
			locked: 'Locked',
			unlocked: 'Unlocked',
			latchboltlocked: 'Latched',
			latched: 'Latched',
			jammed: 'Jammed',
		}[value] || value),
		app: {
			updateLog: () => {},
			varToString: (value) => JSON.stringify(value),
		},
	};
	device.driver = {
		triggerLocked: async () => triggers.push('locked'),
		triggerLatched: async () => triggers.push('latched'),
		triggerUnlocked: async () => triggers.push('unlocked'),
	};
	device.getData = () => ({ id: 'lock-id' });
	device.getCapabilityValue = (capabilityId) => values[capabilityId];
	device.setCapabilityValue = async (capabilityId, value) =>
	{
		calls.push([capabilityId, value]);
		await Promise.resolve();
		values[capabilityId] = value;
	};

	return { device, values, calls, triggers };
}

async function run()
{
	const initial = createDevice();
	await initial.device.updateLockSnapshot({ lockState: 'locked', doorState: 'closed', battery: 100 });
	assert.equal(initial.values.locked, true);
	assert.equal(initial.values.locked_status, 'Locked');
	assert.equal(initial.values.alarm_contact, false);
	assert.deepEqual(initial.triggers, []);

	const partial = createDevice({ locked: true, locked_status: 'Locked', alarm_generic: false });
	await partial.device.updateLockSnapshot({ doorState: 'closed', battery: 99 });
	assert.equal(partial.values.locked, true);
	assert.equal(partial.values.locked_status, 'Locked');
	assert.equal(partial.calls.some(([capabilityId]) => capabilityId === 'locked' || capabilityId === 'locked_status'), false);
	assert.deepEqual(partial.triggers, []);

	const duplicate = createDevice();
	await Promise.all([
		duplicate.device.updateLockSnapshot({ lockState: 'locked' }),
		duplicate.device.updateLockSnapshot({ lockState: 'locked' }),
	]);
	assert.equal(duplicate.calls.filter(([capabilityId]) => capabilityId === 'locked_status').length, 1);
	assert.equal(duplicate.calls.filter(([capabilityId]) => capabilityId === 'locked').length, 1);
	assert.deepEqual(duplicate.triggers, []);

	const transition = createDevice({ locked: true, locked_status: 'Locked', alarm_generic: false });
	await transition.device.updateLockSnapshot({ lockState: 'unlocked' });
	await transition.device.updateLockSnapshot({ lockState: 'unlocked' });
	assert.equal(transition.values.locked, false);
	assert.equal(transition.values.locked_status, 'Unlocked');
	assert.deepEqual(transition.triggers, ['unlocked']);

	const jammed = createDevice({ locked: true, locked_status: 'Locked', alarm_generic: false });
	await jammed.device.updateLockSnapshot({ lockState: 'jammed' });
	assert.equal(jammed.values.locked, true);
	assert.equal(jammed.values.locked_status, 'Jammed');
	assert.equal(jammed.values.alarm_generic, true);
	assert.deepEqual(jammed.triggers, []);

	const retry = createDevice();
	const { setCapabilityValue } = retry.device;
	retry.device.setCapabilityValue = async (...args) =>
	{
		retry.device.setCapabilityValue = setCapabilityValue;
		throw new Error('failed once');
	};
	await assert.rejects(() => retry.device.updateLockSnapshot({ lockState: 'locked' }), /failed once/);
	await retry.device.updateLockSnapshot({ lockState: 'locked' });
	assert.equal(retry.values.locked, true);
	assert.equal(retry.values.locked_status, 'Locked');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
