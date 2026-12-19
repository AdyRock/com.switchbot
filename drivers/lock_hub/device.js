/* jslint node: true */

'use strict';

const HubDevice = require('../hub_device');
const { normalizeLockState, toDoorOpenState } = require('../../lib/lock_state');

class LockHubDevice extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		this.registerCapabilityListener('locked', this.onCapabilityLocked.bind(this));

		if (!this.hasCapability('alarm_generic'))
		{
			this.addCapability('alarm_generic').catch(this.error);
		}

		if (!this.hasCapability('alarm_contact'))
		{
			this.addCapability('alarm_contact').catch(this.error);
		}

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

		this.log('LockHubDevice has been initialized');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('LockHubDevice has been added');
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('LockHubDevice was renamed');
	}

	async onSettings({ oldSettings, newSettings, changedKeys })
	{
		// Called when settings changed
	}

	// this method is called when the Homey device has requested a position change ( 0 to 1)
	async onCapabilityLocked(value, opts)
	{
		if (value)
		{
			return this._operateBot('lock');
		}

		return this._operateBot('unlock');
	}

	async _operateBot(command)
	{
		const data = {
			command,
			parameter: 'default',
			commandType: 'command',
		};

		return super.setDeviceData(data).catch(this.error);
	}

	updateLockStates(data)
	{
		const lockState = normalizeLockState(data.lockState);
		if (['locked', 'unlocked', 'jammed'].includes(lockState))
		{
			this.setCapabilityValue('locked', lockState === 'locked').catch(this.error);
			this.setCapabilityValue('alarm_generic', lockState === 'jammed').catch(this.error);
		}
		else if (data.lockState !== undefined && data.lockState !== null)
		{
			this.homey.app.updateLog(`Unknown lock state: ${data.lockState}`, 1, 'hub');
		}

		const doorOpen = toDoorOpenState(data.doorState);
		if (doorOpen !== null)
		{
			this.setCapabilityValue('alarm_contact', doorOpen).catch(this.error);
		}
		else if (data.doorState !== undefined && data.doorState !== null)
		{
			this.homey.app.updateLog(`Unknown door state: ${data.doorState}`, 1, 'hub');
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
				this.homey.app.updateLog(`Lock Hub got: ${this.homey.app.varToString(data)}`, 3, 'hub');

				this.updateLockStates(data);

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
			this.homey.app.updateLog(`Lock getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0, 'hub');
			this.setWarning(err.message).catch(this.error);
		}
	}

	async pollHubDeviceValues()
	{
		await this.getHubDeviceValues();
		return true;
	}

	async processWebhookMessage(message)
	{
		try
		{
			const dd = this.getData();
			if (dd.id === message.context.deviceMac)
			{
				// message is for this device
				this.updateLockStates(message.context);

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

module.exports = LockHubDevice;
