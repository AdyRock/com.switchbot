/* jslint node: true */

'use strict';

const HubDevice = require('../drivers/hub_device');

const LOCK_STATUS_RETRY_DELAY_MS = 10 * 1000;
const KNOWN_LOCK_STATES = new Set(['locked', 'unlocked', 'latchboltlocked', 'latched', 'jammed']);

class LockAdvancedHubDevice extends HubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		if (!this.hasCapability('locked'))
		{
			await this.addCapability('locked');
		}

		this.registerCapabilityListener('lock', this.onCapabilityLock.bind(this));
		this.registerCapabilityListener('unlock', this.onCapabilityUnlock.bind(this));

		if (this.supportsDeadbolt())
		{
			this.registerCapabilityListener('deadbolt', this.onCapabilityDeadbolt.bind(this));

			if (!this.hasCapability('deadbolt'))
			{
				await this.addCapability('deadbolt');
			}
		}

		if (this.supportsNightLatch())
		{
			this.registerCapabilityListener('nightlatchunlock', this.onCapabilityNightLatchUnlock.bind(this));

			if (!this.hasCapability('nightlatchunlock'))
			{
				await this.addCapability('nightlatchunlock');
			}
		}

		const dd = this.getData();
		this.homey.app.registerHomeyWebhook(dd.id).catch(this.error);

		this.log(`${this.constructor.name} has been initialized`);
	}

	supportsDeadbolt()
	{
		return false;
	}

	supportsNightLatch()
	{
		return false;
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log(`${this.constructor.name} has been added`);
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log(`${this.constructor.name} was renamed`);
	}

	async onSettings({ oldSettings, newSettings, changedKeys })
	{
		// Called when settings changed
	}

	// this method is called when the Homey device has requested to lock
	async onCapabilityLock(value, opts)
	{
		return this._operateBot('lock');
	}

	// this method is called when the Homey device has requested to unlock
	async onCapabilityUnlock(value, opts)
	{
		return this._operateBot('unlock');
	}

	// this method is called when the Homey device has requested to deadbolt
	async onCapabilityDeadbolt(value, opts)
	{
		return this._operateBot('deadbolt');
	}

	// this method is called when the Homey device has requested a night latch unlock
	async onCapabilityNightLatchUnlock(value, opts)
	{
		return this._operateBot('nightLatchUnlock');
	}

	async onOAuth2Deleted()
	{
		this.clearLockStatusRetry();
		await super.onOAuth2Deleted();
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

	isRetryableLockStatusError(err)
	{
		const statusCode = Number(err && (err.statusCode || err.status || (err.response && err.response.status)));
		const message = (err && err.message) ? err.message : String(err);
		return (statusCode >= 500 && statusCode < 600)
			|| /\b(?:internal server error|bad gateway|service unavailable|gateway timeout)\b/i.test(message);
	}

	scheduleLockStatusRetry()
	{
		if (this.lockStatusRetryTimer !== undefined && this.lockStatusRetryTimer !== null)
		{
			return;
		}

		this.homey.app.updateLog(`Lock status request failed; retrying in ${LOCK_STATUS_RETRY_DELAY_MS / 1000} seconds`, 1, 'hub');
		this.lockStatusRetryTimer = this.homey.setTimeout(() =>
		{
			this.lockStatusRetryTimer = null;
			return this.getHubDeviceValues(true);
		}, LOCK_STATUS_RETRY_DELAY_MS);
	}

	clearLockStatusRetry()
	{
		if (this.lockStatusRetryTimer === undefined || this.lockStatusRetryTimer === null)
		{
			return;
		}

		this.homey.clearTimeout(this.lockStatusRetryTimer);
		this.lockStatusRetryTimer = null;
	}

	translateLockStatus(lockState)
	{
		const translatedState = lockState ? this.homey.__(lockState) : null;
		return translatedState || lockState;
	}

	toNormalizedState(lockState)
	{
		return String(lockState || '').toLowerCase();
	}

	toDoorOpenState(doorState)
	{
		const value = String(doorState || '').toLowerCase();
		if (value === 'open' || value === 'opened')
		{
			return true;
		}

		if (value === 'close' || value === 'closed')
		{
			return false;
		}

		return null;
	}

	async setCapabilityValueIfChanged(capabilityId, value)
	{
		if (this.getCapabilityValue(capabilityId) === value)
		{
			return false;
		}

		await this.setCapabilityValue(capabilityId, value);
		return true;
	}

	async applyLockState(rawState, triggerChange = true)
	{
		if (rawState === 'locked')
		{
			await this.setCapabilityValueIfChanged('locked', true);
			if (triggerChange)
			{
				await this.driver.triggerLocked(this, null, null);
			}
			return;
		}

		if ((rawState === 'latchboltlocked') || (rawState === 'latched'))
		{
			await this.setCapabilityValueIfChanged('locked', true);
			if (triggerChange)
			{
				await this.driver.triggerLatched(this, null, null);
			}
			return;
		}

		if (rawState === 'unlocked')
		{
			await this.setCapabilityValueIfChanged('locked', false);
			if (triggerChange)
			{
				await this.driver.triggerUnlocked(this, null, null);
			}
		}
	}

	async updateLockState(lockState)
	{
		const rawState = this.toNormalizedState(lockState);
		if (!KNOWN_LOCK_STATES.has(rawState))
		{
			return;
		}

		const lockStatus = this.translateLockStatus(rawState);
		const previousRawState = this._lastLockState;
		const previousStatus = this.getCapabilityValue('locked_status');
		const hadPreviousRuntimeState = previousRawState !== undefined;
		const hadPreviousStatus = previousStatus !== undefined && previousStatus !== null && previousStatus !== '';
		const stateChanged = hadPreviousRuntimeState
			? previousRawState !== rawState
			: previousStatus !== lockStatus;

		// Record the state before awaiting Homey updates so a simultaneous poll/webhook cannot duplicate the transition.
		this._lastLockState = rawState;

		if (!stateChanged && hadPreviousRuntimeState)
		{
			return;
		}

		try
		{
			await this.setCapabilityValueIfChanged('locked_status', lockStatus);
			await this.setCapabilityValueIfChanged('alarm_generic', rawState === 'jammed');
			await this.applyLockState(rawState, stateChanged && (hadPreviousRuntimeState || hadPreviousStatus));
		}
		catch (err)
		{
			if (this._lastLockState === rawState)
			{
				this._lastLockState = previousRawState;
			}
			throw err;
		}
	}

	async updateLockSnapshot(data)
	{
		await this.updateLockState(data.lockState);

		const doorOpen = this.toDoorOpenState(data.doorState);
		if (doorOpen !== null)
		{
			await this.setCapabilityValueIfChanged('alarm_contact', doorOpen);
		}

		if (data.battery !== undefined && data.battery !== null)
		{
			await this.setCapabilityValueIfChanged('measure_battery', data.battery);
		}
	}

	async getHubDeviceValues(isRetry = false)
	{
		try
		{
			const data = await this._getHubDeviceValues();
			if (data)
			{
				this.clearLockStatusRetry();
				this.setAvailable();
				this.homey.app.updateLog(`Lock Hub got: ${this.homey.app.varToString(data)}`, 3);
				await this.updateLockSnapshot(data);
			}

			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Lock getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0);
			this.setWarning(err.message).catch(this.error);
			if (!isRetry && this.isRetryableLockStatusError(err))
			{
				this.scheduleLockStatusRetry();
			}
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
				this.clearLockStatusRetry();
				await this.updateLockSnapshot(message.context);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0);
		}
	}

}

module.exports = LockAdvancedHubDevice;
