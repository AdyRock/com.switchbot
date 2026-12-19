'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class HomeyBase {}

function load(file)
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
		module: loaded,
		require: (name) =>
		{
			if (name === '../hub_device') return HomeyBase;
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return loaded.exports;
}

async function run()
{
	const Relay2pmHubDevice = load('../drivers/relay2pm_hub/device.js');
	const triggerCounts = { relay1On: 0, relay1Off: 0, relay2On: 0, relay2Off: 0 };
	const values = { 'onoff.one': false, 'onoff.two': false };
	const device = Object.create(Relay2pmHubDevice.prototype);

	device.initialised = true;
	device.getData = () => ({ id: 'relay-id' });
	device.getCapabilityValue = (id) => values[id];
	device.setCapabilityValue = async (id, value) =>
	{
		values[id] = value;
	};
	device.error = () => {};
	device.homey = {
		app: {
			updateLog: () => {},
			varToString: JSON.stringify,
		},
	};
	device.driver = {
		relay1OnTrigger: { trigger: async () => { triggerCounts.relay1On++; } },
		relay1OffTrigger: { trigger: async () => { triggerCounts.relay1Off++; } },
		relay2OnTrigger: { trigger: async () => { triggerCounts.relay2On++; } },
		relay2OffTrigger: { trigger: async () => { triggerCounts.relay2Off++; } },
	};

	await device.processWebhookMessage({
		context: {
			deviceMac: 'relay-id',
			switch1Status: 1,
			switch2Status: 1,
		},
	});
	await device.processWebhookMessage({
		context: {
			deviceMac: 'relay-id',
			switch1Status: 1,
			switch2Status: 1,
		},
	});
	await device.processWebhookMessage({
		context: {
			deviceMac: 'relay-id',
			switch1Status: 0,
			switch2Status: 0,
		},
	});

	assert.deepEqual(triggerCounts, {
		relay1On: 1,
		relay1Off: 1,
		relay2On: 1,
		relay2Off: 1,
	});

	await device.processWebhookMessage({
		context: { deviceMac: 'relay-id', switch1Overload: true, switch2Overload: false },
	});
	assert.equal(values['alarm_power.one'], true);
	assert.equal(values['alarm_power.two'], false);

	await device.processWebhookMessage({
		context: { deviceMac: 'relay-id', switch1Overload: 0, switch2Overload: 1 },
	});
	assert.equal(values['alarm_power.one'], false);
	assert.equal(values['alarm_power.two'], true);

	await device.processWebhookMessage({
		context: { deviceMac: 'relay-id', switch1Overload: 'unknown' },
	});
	assert.equal(values['alarm_power.one'], false);
	assert.equal(values['alarm_power.two'], true);
}

run()
	.catch((err) =>
	{
		process.exitCode = 1;
		throw err;
	});
