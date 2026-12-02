'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class HubDevice
{
	normalizeBatteryPercentage(value)
	{
		if ((value === undefined) || (value === null) || (value === ''))
		{
			return null;
		}

		const percentage = Number(value);
		if (!Number.isFinite(percentage) || (percentage < 0) || (percentage > 100))
		{
			return null;
		}

		return Math.round(percentage);
	}
}

function load(file)
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
		module: loaded,
		require: (name) =>
		{
			if (name === '../hub_device') return HubDevice;
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return loaded.exports;
}

async function run()
{
	const Thermostat = load('../drivers/radiator_themostat/device.js');
	const values = {};
	const device = Object.create(Thermostat.prototype);

	device.error = () => {};
	device.setCapabilityValue = async (id, value) =>
	{
		values[id] = value;
	};

	assert.equal(device.normalizeTemperature('20.5', 'CELSIUS'), 20.5);
	assert.equal(device.normalizeTemperature('68', 'FAHRENHEIT'), 20);
	assert.equal(device.normalizeTemperature('', 'CELSIUS'), null);

	device.setThermostatValues({
		temperature: 21,
		targetTemperature: 23,
		mode: 1,
		battery: 72,
		scale: 'CELSIUS',
	});

	assert.equal(values.measure_temperature, 21);
	assert.equal(values.target_temperature, 23);
	assert.equal(values.radiator_thermostat_mode, '1');
	assert.equal(values.measure_battery, 72);

	let polled = false;
	device.getHubDeviceValues = async () => { polled = true; };
	await device.pollHubDeviceValues();
	assert.equal(polled, true);
}

run()
	.catch((err) =>
	{
		process.exitCode = 1;
		throw err;
	});
