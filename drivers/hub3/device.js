/* jslint node: true */

'use strict';

const HubDevice = require('../hub_device');

class Hub3Device extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		const dd = this.getData();
		await this.safeSetCapabilityOptions('measure_luminance', { title: this.homey.__('capabilities.brightness'), units: '%' });

		this.homey.app.registerHomeyWebhook(dd.id).catch(this.error);

		this.log('Hub3Device has been initialized');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('Hub3Device has been added');
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('Hub3Device was renamed');
	}

	updateMotionState(data)
	{
		if (typeof data.moveDetected === 'boolean')
		{
			this.setCapabilityValue('alarm_motion', data.moveDetected).catch(this.error);
		}
		else if (data.detectionState === 'DETECTED' || data.detectionState === 'NOT_DETECTED')
		{
			this.setCapabilityValue('alarm_motion', data.detectionState === 'DETECTED').catch(this.error);
		}
		else if (data.moveDetected !== undefined || data.detectionState !== undefined)
		{
			this.homey.app.updateLog('Unknown Hub 3 motion state', 1, 'hub');
		}
	}

	async getHubDeviceValues()
	{
		try
		{
			const data = await this._getHubDeviceValues();
			if (data)
			{
				this.setAvailable();
				this.homey.app.updateLog(`Hub3Device got: ${this.homey.app.varToString(data)}`, 3, 'hub');

				this.setCapabilityValue('measure_temperature', data.temperature).catch(this.error);
				this.setCapabilityValue('measure_humidity', data.humidity).catch(this.error);

				this.setCapabilityValue('measure_luminance', data.lightLevel * 5).catch(this.error);
				this.updateMotionState(data);
			}
			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Hub3Device getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0, 'hub');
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
				// message is for this device
				if (message.context.temperature !== undefined && message.context.temperature !== null)
				{
					let { temperature } = message.context;
					if (message.context.scale && message.context.scale !== 'CELSIUS')
					{
						// Convert F to C
						temperature = ((temperature - 32) * 5) / 9;
					}
					this.setCapabilityValue('measure_temperature', temperature).catch(this.error);
				}
				if (message.context.humidity !== undefined && message.context.humidity !== null)
				{
					this.setCapabilityValue('measure_humidity', message.context.humidity).catch(this.error);
				}
				if (message.context.lightLevel !== undefined && message.context.lightLevel !== null)
				{
					this.setCapabilityValue('measure_luminance', message.context.lightLevel * 5).catch(this.error);
				}
				this.updateMotionState(message.context);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = Hub3Device;
