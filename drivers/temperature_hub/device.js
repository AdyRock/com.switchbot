/* jslint node: true */

'use strict';

const HubDevice = require('../hub_device');

class TemperatureHubDevice extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		const dd = this.getData();
		if (dd.type === 'Hub 2')
		{
			if (!this.hasCapability('measure_luminance'))
			{
				this.addCapability('measure_luminance').catch(this.error);
			}

			await this.safeSetCapabilityOptions('measure_luminance', { title: this.homey.__('capabilities.brightness'), units: '%' });
		}
		else if (this.hasCapability('measure_luminance'))
		{
			this.removeCapability('measure_luminance').catch(this.error);
		}

		// try
		// {
		// 	await this.getHubDeviceValues();
		// }
		// catch (err)
		// {
		// 	this.setUnavailable(err.message);
		// }

		this.homey.app.registerHomeyWebhook(dd.id, this).catch(this.error);

		this.log('TemperatureHubDevice has been initialized');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('TemperatureHubDevice has been added');
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('TemperatureHubDevice was renamed');
	}

	toCelsius(temperature, scale)
	{
		if ((temperature === undefined) || (temperature === null) || (temperature === ''))
		{
			return null;
		}

		const value = Number(temperature);
		if (!Number.isFinite(value))
		{
			return null;
		}

		if (scale && (String(scale).toUpperCase() !== 'CELSIUS'))
		{
			return ((value - 32) * 5) / 9;
		}

		return value;
	}

	async updateSensorValues(data)
	{
		const temperature = this.toCelsius(data && data.temperature, data && data.scale);
		if (temperature !== null)
		{
			await this.setCapabilityValue('measure_temperature', temperature);
		}

		const rawHumidity = data && data.humidity;
		const humidity = (rawHumidity === undefined || rawHumidity === null || rawHumidity === '') ? null : Number(rawHumidity);
		if (humidity !== null && Number.isFinite(humidity))
		{
			await this.setCapabilityValue('measure_humidity', humidity);
		}

		const rawLightLevel = data && data.lightLevel;
		const lightLevel = (rawLightLevel === undefined || rawLightLevel === null || rawLightLevel === '') ? null : Number(rawLightLevel);
		if (this.hasCapability('measure_luminance') && lightLevel !== null && Number.isFinite(lightLevel))
		{
			await this.setCapabilityValue('measure_luminance', lightLevel * 5);
		}

		const battery = this.normalizeBatteryPercentage(data && data.battery);
		if (battery !== null)
		{
			if (!this.hasCapability('measure_battery'))
			{
				await this.addCapability('measure_battery');
			}

			await this.setCapabilityValue('measure_battery', battery);
		}
	}

	async pollHubDeviceValues()
	{
		await this.getHubDeviceValues();
		return true;
	}

	async getHubDeviceValues()
	{
		try
		{
			const data = await this._getHubDeviceValues();
			if (data)
			{
				this.setAvailable();
				this.homey.app.updateLog(`Temperature Hub ${this.getData().id} got: ${this.homey.app.varToString(data)}`, 3, 'hub');

				await this.updateSensorValues(data);
			}
			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Temperature getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0, 'hub');
			this.setWarning(err.message).catch(this.error);
		}
	}

	async processWebhookMessage(message)
	{
		try
		{
			const dd = this.getData();
			if (dd.id === message.context.deviceMac)
			{
				await this.updateSensorValues(message.context);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = TemperatureHubDevice;
