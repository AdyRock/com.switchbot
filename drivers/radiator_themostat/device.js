/* jslint node: true */

'use strict';

const HubDevice = require('../hub_device');

class RadiatorThermostatHubDevice extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		this.registerCapabilityListener('target_temperature', this.onCapabilityTargetTemperature.bind(this));
		this.registerCapabilityListener('radiator_thermostat_mode', this.onCapabilityRadiatorThermostatMode.bind(this));

		const dd = this.getData();
		this.homey.app.registerHomeyWebhook(dd.id).catch(this.error);

		this.log('RadiatorThermostatHubDevice has been initialized');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('RadiatorThermostatHubDevice has been added');
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('RadiatorThermostatHubDevice was renamed');
	}

	async onCapabilityTargetTemperature(value)
	{
		this.log(`RadiatorThermostatHubDevice onCapabilityTargetTemperature: ${value}`);
		return this._operateDevice('setManualModeTemperature', value);
	}

	async onCapabilityRadiatorThermostatMode(value)
	{
		const valueNum = parseInt(value, 10);
		this.log(`RadiatorThermostatHubDevice onCapabilityRadiatorThermostatMode: ${valueNum}`);
		return this._operateDevice('setMode', valueNum);
	}

	async pollHubDeviceValues()
	{
		await this.getHubDeviceValues();
		return true;
	}

	setThermostatValues(data)
	{
		if (!data)
		{
			return;
		}

		const temperature = this.normalizeTemperature(data.temperature, data.scale);
		if (temperature !== null)
		{
			this.setCapabilityValue('measure_temperature', temperature).catch(this.error);
		}

		const targetTemperature = this.normalizeTemperature(
			data.targetTemperature ?? data.targetTemperatureC ?? data.targetTemp,
			data.scale,
		);
		if (targetTemperature !== null)
		{
			this.setCapabilityValue('target_temperature', targetTemperature).catch(this.error);
		}

		const mode = data.radiatorThermostatMode ?? data.mode ?? data.thermostatMode;
		if ((mode !== undefined) && (mode !== null))
		{
			this.setCapabilityValue('radiator_thermostat_mode', String(mode)).catch(this.error);
		}

		const battery = this.normalizeBatteryPercentage(data.battery);
		if (battery !== null)
		{
			this.setCapabilityValue('measure_battery', battery).catch(this.error);
		}
	}

	normalizeTemperature(value, scale)
	{
		if ((value === undefined) || (value === null) || (value === ''))
		{
			return null;
		}

		let temperature = Number(value);
		if (Number.isFinite(temperature) && scale && scale !== 'CELSIUS')
		{
			temperature = ((temperature - 32) * 5) / 9;
		}
		return Number.isFinite(temperature) ? temperature : null;
	}

	async getHubDeviceValues()
	{
		try
		{
			const data = await this._getHubDeviceValues();
			if (data)
			{
				this.setAvailable();
				this.homey.app.updateLog(`Thermostat Hub got: ${this.homey.app.varToString(data)}`, 3, 'hub');
				this.setThermostatValues(data);
			}
			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Thermostat getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0, 'hub');
			this.setWarning(err.message).catch(this.error);
			this.setUnavailable(err.message).catch(this.error);
		}
	}

	async processWebhookMessage(message)
	{
		try
		{
			const dd = this.getData();
			if (dd.id === message.context.deviceMac)
			{
				// message is for this device
				this.setAvailable();
				this.setThermostatValues(message.context);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`Thermostat processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = RadiatorThermostatHubDevice;
