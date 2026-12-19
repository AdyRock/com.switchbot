'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const lockState = require('../lib/lock_state');

function loadDevice(name)
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../drivers', name, 'device.js'), 'utf8'), {
		module: loaded,
		require: (dependency) =>
		{
			if (dependency === '../hub_device') return class {};
			if (dependency === '../../lib/lock_state') return lockState;
			throw new Error(`Unexpected dependency: ${dependency}`);
		},
	});
	return loaded.exports;
}

function fixture(name)
{
	const Device = loadDevice(name);
	const device = new Device();
	const values = {};
	const logs = [];
	device.getData = () => ({ id: 'device-id' });
	device.getCapabilityValue = (capability) => values[capability];
	device.setCapabilityValue = async (capability, value) => { values[capability] = value; };
	device.setAvailable = () => {};
	device.unsetWarning = async () => {};
	device.setWarning = async (message) => { throw new Error(message); };
	device.error = (err) => { throw err; };
	device.homey = { app: { updateLog: (message) => logs.push(message), varToString: JSON.stringify } };
	return { device, values, logs };
}

async function run()
{
	const lock = fixture('lock_hub');
	let lockStatus = { lockState: 'lock', doorState: 'close' };
	lock.device._getHubDeviceValues = async () => lockStatus;
	await lock.device.getHubDeviceValues();
	assert.equal(lock.values.locked, true);
	assert.equal(lock.values.alarm_contact, false);
	await lock.device.processWebhookMessage({ context: { deviceMac: 'device-id', lockState: 'UNLOCKED', doorState: 'OPENED' } });
	assert.equal(lock.values.locked, false);
	assert.equal(lock.values.alarm_contact, true);
	await lock.device.processWebhookMessage({ context: { deviceMac: 'device-id', lockState: 'LOCK', doorState: 'closed' } });
	assert.equal(lock.values.locked, true);
	assert.equal(lock.values.alarm_contact, false);
	lockStatus = { lockState: 'unlocked', doorState: 'open' };
	await lock.device.getHubDeviceValues();
	assert.equal(lock.values.locked, false);
	assert.equal(lock.values.alarm_contact, true);
	await lock.device.processWebhookMessage({ context: { deviceMac: 'device-id', doorState: 'close' } });
	assert.equal(lock.values.locked, false);
	assert.equal(lock.values.alarm_contact, false);
	await lock.device.processWebhookMessage({ context: { deviceMac: 'device-id', lockState: 'unknown', doorState: 'unknown' } });
	assert.equal(lock.values.locked, false);
	assert.equal(lock.values.alarm_contact, false);
	assert.equal(lock.logs.filter((message) => message.startsWith('Unknown')).length, 2);

	const hub = fixture('hub3');
	let hubStatus = { temperature: 20, humidity: 50, lightLevel: 4, moveDetected: true };
	hub.device._getHubDeviceValues = async () => hubStatus;
	await hub.device.getHubDeviceValues();
	assert.equal(hub.values.alarm_motion, true);
	hubStatus = { temperature: 20, humidity: 50, lightLevel: 4, moveDetected: false };
	await hub.device.getHubDeviceValues();
	assert.equal(hub.values.alarm_motion, false);
	hubStatus = { temperature: 20, humidity: 50, lightLevel: 4, detectionState: 'DETECTED' };
	await hub.device.getHubDeviceValues();
	assert.equal(hub.values.alarm_motion, true);
	await hub.device.processWebhookMessage({ context: { deviceMac: 'device-id', detectionState: 'NOT_DETECTED' } });
	assert.equal(hub.values.alarm_motion, false);
	await hub.device.processWebhookMessage({ context: { deviceMac: 'device-id', moveDetected: true } });
	assert.equal(hub.values.alarm_motion, true);
	assert.equal(hub.values.measure_temperature, 20);
	assert.equal(hub.values.measure_humidity, 50);
	assert.equal(hub.values.measure_luminance, 20);
	await hub.device.processWebhookMessage({ context: { deviceMac: 'device-id', detectionState: 'unknown' } });
	assert.equal(hub.values.alarm_motion, true);
	assert.ok(hub.logs.includes('Unknown Hub 3 motion state'));

	const motion = fixture('presence_hub');
	const brightnessChanges = [];
	motion.device.driver = { bright_changed: (device, bright) => brightnessChanges.push(bright) };
	motion.device._getHubDeviceValues = async () => ({ moveDetected: true, brightness: 'bright' });
	await motion.device.getHubDeviceValues();
	assert.equal(motion.values.alarm_motion, true);
	assert.equal(motion.values.bright, true);
	await motion.device.processWebhookMessage({ context: { deviceMac: 'device-id', brightness: 'dim' } });
	assert.equal(motion.values.alarm_motion, true);
	assert.equal(motion.values.bright, false);
	await motion.device.processWebhookMessage({ context: { deviceMac: 'device-id', brightness: 'dim', detectionState: 'NOT_DETECTED' } });
	assert.equal(motion.values.alarm_motion, false);
	await motion.device.processWebhookMessage({ context: { deviceMac: 'device-id', brightness: 'bright', detectionState: 'DETECTED' } });
	assert.equal(motion.values.alarm_motion, true);
	assert.equal(motion.values.bright, true);
	await motion.device.processWebhookMessage({ context: { deviceMac: 'device-id', brightness: 'unknown' } });
	assert.equal(motion.values.bright, true);
	assert.deepEqual(brightnessChanges, [true, false, true]);
	assert.ok(motion.logs.some((message) => message.startsWith('Unknown motion sensor brightness')));
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
