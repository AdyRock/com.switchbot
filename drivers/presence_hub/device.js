/* jslint node: true */

'use strict';

const HubDevice = require('../hub_device');

class PresenceHubDevice extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		// try
		// {
		// 	await this.getHubDeviceValues();
		// }
		// catch (err)
		// {
		// 	this.setUnavailable(err.message);
		// }

		const dd = this.getData();
		this.homey.app.registerHomeyWebhook(dd.id).catch(this.error);

		this.log('PresenceHubDevice has been initialising');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('PresenceHubDevice has been added');
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('PresenceHubDevice was renamed');
	}

	updateBrightness(brightness)
	{
		if (brightness !== 'bright' && brightness !== 'dim')
		{
			if (brightness !== undefined && brightness !== null)
			{
				this.homey.app.updateLog(`Unknown motion sensor brightness: ${brightness}`, 1, 'hub');
			}
			return;
		}

		const bright = brightness === 'bright';
		if (this.getCapabilityValue('bright') !== bright)
		{
			this.setCapabilityValue('bright', bright).catch(this.error);
			this.driver.bright_changed(this, bright);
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
				this.homey.app.updateLog(`Presence Hub got: ${this.homey.app.varToString(data)}`, 3, 'hub');

				this.setCapabilityValue('alarm_motion', data.moveDetected).catch(this.error);

				this.updateBrightness(data.brightness);

				if (data.battery)
				{
					if (!this.hasCapability('measure_battery'))
					{
						try
						{
							await this.addCapability('measure_battery');
						}
						catch (err)
						{
							this.homey.app.updateLog(this.homey.app.varToString(err), 'hub');
						}
					}

					this.setCapabilityValue('measure_battery', data.battery).catch(this.error);
				}
			}
			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Presence getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 'hub');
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
				if (message.context.detectionState === 'DETECTED' || message.context.detectionState === 'NOT_DETECTED')
				{
					this.setCapabilityValue('alarm_motion', message.context.detectionState === 'DETECTED').catch(this.error);
				}
				else if (message.context.detectionState !== undefined && message.context.detectionState !== null)
				{
					this.homey.app.updateLog(`Unknown motion sensor state: ${message.context.detectionState}`, 1, 'hub');
				}
				this.updateBrightness(message.context.brightness);

				if (message.context.battery)
				{
					if (!this.hasCapability('measure_battery'))
					{
						try
						{
							await this.addCapability('measure_battery');
						}
						catch (err)
						{
							this.homey.app.updateLog(this.homey.app.varToString(err), 'hub');
						}

					}

					this.setCapabilityValue('measure_battery', message.context.battery).catch(this.error);
				}
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = PresenceHubDevice;
