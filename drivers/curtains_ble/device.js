/* jslint node: true */

'use strict';

const Homey = require('homey');
const {
	advanceSession,
	buildEncryptedCommand,
	buildSessionRequest,
	isAcceptedResponse,
	parseSessionReply,
	verifyResponseAuthentication,
} = require('../../lib/switchbot_ble_encryption');

class CurtainsBLEDevice extends Homey.Device
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		if (this.hasCapability('open_close'))
		{
			this.removeCapability('open_close').catch(this.error);
		}
		if (!this.hasCapability('windowcoverings_closed'))
		{
			this.addCapability('windowcoverings_closed').catch(this.error);
		}
		if (!this.hasCapability('position'))
		{
			this.addCapability('position').catch(this.error);
		}
		if (this.hasCapability('onoff'))
		{
			this.removeCapability('onoff').catch(this.error);
		}
		if (!this.hasCapability('light_level'))
		{
			this.addCapability('light_level').catch(this.error);
		}
		if (!this.hasCapability('windowcoverings_state'))
		{
			this.addCapability('windowcoverings_state').catch(this.error);
		}

		this.bestRSSI = 100;
		this.bestHub = '';
		this.sendingCommand = false;

		this._operateCurtain = this._operateCurtain.bind(this);
		this._operateBotLoop = this._operateCurtainsLoop.bind(this);

		this.invertPosition = this.getSetting('invertPosition');
		if (this.invertPosition === null)
		{
			this.invertPosition = false;
		}

		this.motionMode = Number(this.getSetting('motionMode'));
		if (this.motionMode === null)
		{
			this.motionMode = 2;
		}

		if (this.hasCapability('windowcoverings_closed'))
		{
			this.registerCapabilityListener('windowcoverings_closed', this.onCapabilityopenClose.bind(this));
		}

		this.registerCapabilityListener('windowcoverings_set', this.onCapabilityPosition.bind(this));
		this.registerCapabilityListener('windowcoverings_state', this.onCapabilityState.bind(this));

		this.homey.app.registerBLEPolling(this);

		this.log('CurtainsBLEDevice has been initialized');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('CurtainsBLEDevice has been added');
	}

	/**
	 * onSettings is called when the user updates the device's settings.
	 * @param {object} event the onSettings event data
	 * @param {object} event.oldSettings The old settings object
	 * @param {object} event.newSettings The new settings object
	 * @param {string[]} event.changedKeys An array of keys changed since the previous version
	 * @returns {Promise<string|void>} return a custom message that will be displayed
	 */
	async onSettings({ oldSettings, newSettings, changedKeys })
	{
		if (changedKeys.indexOf('invertPosition') >= 0)
		{
			this.invertPosition = newSettings.invertPosition;
		}

		if (changedKeys.indexOf('motionMode') >= 0)
		{
			this.motionMode = Number(newSettings.motionMode);
		}

		if (changedKeys.indexOf('classType') >= 0)
		{
			this.setClass(newSettings.classType);
		}
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('CurtainsBLEDevice was renamed');
	}

	/**
	 * onDeleted is called when the user deleted the device.
	 */
	async onDeleted()
	{
		this.homey.app.unregisterBLEPolling(this);
		await this.blePeripheral.disconnect();
		this.log('CurtainsBLEDevice has been deleted');
	}

	// this method is called when the Homey device switches the device on or off
	async onCapabilityopenClose(value, opts)
	{
		value = value ? 1 : 0;

		if (this.invertPosition)
		{
			value = 1 - value;
		}

		return this.runToPos(value * 100, this.motionMode);
	}

	// this method is called when the Homey device has requested a position change ( 0 to 1)
	async onCapabilityPosition(value, opts)
	{
		let mode = this.motionMode;

		if (opts === 'fast')
		{
			mode = 0;
		}
		else if (opts === 'slow')
		{
			mode = 1;
		}

		if (this.invertPosition)
		{
			value = 1 - value;
		}
		return this.runToPos(value * 100, mode);
	}

	async onCapabilityState(value, opts)
	{
		if (this.pollTimer)
		{
			this.homey.clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}

		if (value === 'idle')
		{
			await this.pause();
			this.pollTimer = this.homey.setTimeout(() => {
				this.getDeviceValues(true).catch(this.error);
			}, 1000);
		}
		else if (value === 'up')
		{
			return this.onCapabilityopenClose(true);
		}
		else if (value === 'down')
		{
			return this.onCapabilityopenClose(false);
		}

		return Promise.resolve();
	}

	/* ------------------------------------------------------------------
	 * pause()
	 * - pause the curtain
	 *
	 * [Arguments]
	 * - none
	 *
	 * [Return value]
	 * - Promise object
	 *   Nothing will be passed to the `resolve()`.
	 * ---------------------------------------------------------------- */
	async pause()
	{
		return this._operateCurtain([0x57, 0x0f, 0x45, 0x01, 0x00, 0xff]);
	}

	/* ------------------------------------------------------------------
	 * runToPos()
	 * - run to the targe position
	 *
	 * [Arguments]
	 * - percent | number | Required | the percentage of target position
	 * - mode | number | Optional | the Motion Mode, 0 = Silent, 1 = Performance, 3 = App setting
	 *
	 * [Return value]
	 * - Promise object
	 *   Nothing will be passed to the `resolve()`.
	 * ---------------------------------------------------------------- */
	async runToPos(percent, mode = 0xff)
	{
		this.homey.app.updateLog(`COMMAND: Setting curtain to:${percent}`, 2, 'ble');
		this.setCapabilityValue('position', null).catch(this.error);
		return this._operateCurtain([0x57, 0x0f, 0x45, 0x01, 0x05, mode, percent]);
	}

	async _operateCurtain(bytes)
	{
		const name = this.getName();
		if (this.sendingCommand)
		{
			throw new Error(`Still sending previous command for ${name}`);
		}
		this.sendingCommand = true;

		const deviceData = this.getData();
		const encrypted = deviceData.modelName === 'WoCurtain4';
		if (this.homey.app.BLEHub && encrypted && typeof this.homey.app.BLEHub.sendEncryptedBLEHubCommand === 'function')
		{
			try
			{
				const key = await this.homey.app.getBLECommunicationKey(deviceData.address);
				if (await this.homey.app.BLEHub.sendEncryptedBLEHubCommand(deviceData.address, bytes, key, [0x01, 0x06, 0x0e], this.bestHub))
				{
					this.homey.app.updateLog(`Command complete for ${name}`, 2, 'esp32');
					return;
				}
			}
			finally
			{
				this.sendingCommand = false;
			}
			this.sendingCommand = true;
		}
		if (this.homey.app.BLEHub && !encrypted)
		{
			const dd = this.getData();
			if (await this.homey.app.BLEHub.sendBLEHubCommand(dd.address, bytes, this.bestHub))
			{
				this.sendingCommand = false;
				return;
			}
		}

		let loops = 5;
		let response = null;
		while (loops-- > 0)
		{
			while (this.homey.app.bleBusy)
			{
				await this.homey.app.Delay(200);
			}

			this.homey.app.bleBusy = true;
			try
			{
				response = await this._operateCurtainsLoop(name, bytes);
				if (response === true)
				{
					this.homey.app.bleBusy = false;
					this.homey.app.updateLog(`Command complete for ${name}`, 2, 'ble');
					this.sendingCommand = false;
					return;
				}
			}
			catch (err)
			{
				this.homey.app.updateLog(`_operateBot error: ${name} : ${err.message}`, 0, 'ble');
			}

			this.homey.app.bleBusy = false;

			if (loops > 0)
			{
				this.homey.app.updateLog(`Retry command (${4 - loops} of 3) for ${name} in 5 seconds`, 2, 'ble');
				await this.homey.app.Delay(5000);
			}
		}

		this.sendingCommand = false;

		if (response instanceof Error)
		{
			this.homey.app.updateLog(`!!!!!!! Command for ${name} failed\r\n`, 0, 'ble');
			throw response;
		}
	}

	async _operateCurtainsLoop(name, bytes)
	{
		let sending = true;

		try
		{
			this.homey.app.updateLog(`Looking for BLE device: ${name}`, 2, 'ble');

			const dd = this.getData();
			const bleAdvertisement = await this.homey.ble.find(dd.id);
			if (!bleAdvertisement)
			{
				this.homey.app.updateLog(`BLE device ${name} not found`, 2, 'ble');
				return false;
			}

			this.homey.app.updateLog(`Connecting to BLE device: ${name}`, 2, 'ble');
			const blePeripheral = await bleAdvertisement.connect();

			this.homey.app.updateLog(`BLE device ${name} connected`, 2, 'ble');

			const reqBuf = Buffer.from(bytes);
			try
			{
				this.homey.app.updateLog(`Getting service for ${name}`, 2, 'ble');
				const bleService = await blePeripheral.getService('cba20d00224d11e69fb80002a5d5c51b');

				this.homey.app.updateLog(`Getting write characteristic for ${name}`, 2, 'ble');
				const bleCharacteristic = await bleService.getCharacteristic('cba20002224d11e69fb80002a5d5c51b');
				const encrypted = dd.modelName === 'WoCurtain4';

				if (encrypted || (parseInt(this.homey.version, 10) >= 6))
				{
					this.homey.app.updateLog(`Getting notify characteristic for ${name}`, 2, 'ble');
					const bleNotifyCharacteristic = await bleService.getCharacteristic('cba20003224d11e69fb80002a5d5c51b');

					try
					{
						let replyResolve = null;
						let replyTimer = null;
						await bleNotifyCharacteristic.subscribeToNotifications((data) =>
						{
							this.homey.app.updateLog(`received notification for ${name}: ${this.homey.app.varToString(data)}`, 3, 'ble');
							if (replyResolve)
							{
								const resolve = replyResolve;
								replyResolve = null;
								if (replyTimer)
								{
									this.homey.clearTimeout(replyTimer);
									replyTimer = null;
								}
								resolve(Buffer.from(data));
							}
							else if (!encrypted)
							{
								sending = false;
							}
						});

						const exchange = async (frame) =>
						{
							const replyPromise = new Promise((resolve, reject) =>
							{
								replyResolve = resolve;
								replyTimer = this.homey.setTimeout(() =>
								{
									replyResolve = null;
									replyTimer = null;
									reject(new Error(`BLE reply timeout for ${name}`));
								}, 5000);
							});
							try
							{
								await bleCharacteristic.write(frame);
								return await replyPromise;
							}
							catch (err)
							{
								replyResolve = null;
								if (replyTimer)
								{
									this.homey.clearTimeout(replyTimer);
									replyTimer = null;
								}
								throw err;
							}
						};

						if (encrypted)
						{
							const communicationKey = await this.homey.app.getBLECommunicationKey(dd.address);
							const sessionReply = await exchange(buildSessionRequest(communicationKey.keyId));
							const session = parseSessionReply(sessionReply);
							const encryptedFrame = buildEncryptedCommand(
								communicationKey.keyId,
								communicationKey.encryptionKey,
								session,
								reqBuf,
							);
							this.homey.app.updateLog(`Sending encrypted ${session.mode.toUpperCase()} command via Homey BLE for ${name}`, 2, 'ble');
							const commandReply = await exchange(encryptedFrame);
							if (session.mode === 'gcm')
							{
								verifyResponseAuthentication(communicationKey.encryptionKey, session, commandReply);
							}
							advanceSession(session);
							if (!isAcceptedResponse(commandReply))
							{
								throw new Error(`Curtain 4 rejected the command for ${name}`);
							}
							this.homey.app.updateLog(`Curtain 4 encrypted command accepted for ${name} (${session.mode === 'gcm' ? '2-byte GCM response tag verified' : 'CTR response status only; no authentication tag'})`, 2, 'ble');
							sending = false;
						}
					}
					catch (err)
					{
						this.homey.app.updateLog(`subscribeToNotifications: ${name}: ${err.message}`, 0, 'ble');
						if (encrypted)
						{
							throw err;
						}
					}
				}

				if (!encrypted)
				{
					this.homey.app.updateLog(`Writing unencrypted data to ${name}`, 2, 'ble');
					await bleCharacteristic.write(reqBuf);
				}
			}
			catch (err)
			{
				this.homey.app.updateLog(`Catch 2: ${name}: ${err.message}`, 0, 'ble');
				if (dd.modelName === 'WoCurtain4')
				{
					this.homey.app.clearBLECommunicationKey(dd.address);
				}
				sending = false;
				return err;
				// throw(err);
			}
			finally
			{
				this.homey.app.updateLog(`Finally 2: ${name}`, 3, 'ble');
				let retries = 6;
				while (sending && (retries-- > 0))
				{
					await this.homey.app.Delay(500);
				}

				await blePeripheral.disconnect();
				this.homey.app.updateLog(`Disconnected: ${name}`, 2, 'ble');
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`Catch 1: ${name}: ${err.toString()}`, 0, 'ble');
			return err;
		}
		finally
		{
			this.homey.app.updateLog(`finally 1: ${name}`, 3, 'ble');
		}

		return true;
	}

	async getDeviceValues()
	{
		const name = this.getName();
		try
		{
			const dd = this.getData();
			if (this.bestHub !== '')
			{
				// This device is being controlled by a BLE hub
				if (this.homey.app.BLEHub && this.homey.app.BLEHub.IsBLEHubAvailable(this.bestHub))
				{
					return;
				}

				this.bestHub = '';
			}

			if (dd.id)
			{
				this.homey.app.updateLog(`Finding Curtain BLE device ${name}`, 3, 'ble');
				const bleAdvertisement = await this.homey.ble.find(dd.id);
				if (!bleAdvertisement)
				{
					this.homey.app.updateLog(`BLE device ${name} not found`, 'ble');
					this.homey.app.markBLEPollServiceData(this, false);
					return;
				}

				this.homey.app.updateLog(this.homey.app.varToString(bleAdvertisement), 4, 'ble');
				const { rssi } = bleAdvertisement;
				this.setCapabilityValue('rssi', rssi).catch(this.error);

				const data = this.driver.parse(bleAdvertisement);
				if (data)
				{
					this.homey.app.markBLEPollServiceData(this, true, rssi);
					this.homey.app.updateLog(`Parsed Curtain BLE (${name}) ${this.homey.app.varToString(data)}`, 3, 'ble');
					let position = data.serviceData.position / 100;
					if (this.invertPosition)
					{
						position = 1 - position;
					}

					if (this.hasCapability('open_close'))
					{
						if (position > 0.5)
						{
							this.setCapabilityValue('open_close', true).catch(this.error);
						}
						else
						{
							this.setCapabilityValue('open_close', false).catch(this.error);
						}
					}
					else if (position > 0.5)
					{
						this.setCapabilityValue('windowcoverings_closed', true).catch(this.error);
					}
					else
					{
						this.setCapabilityValue('windowcoverings_closed', false).catch(this.error);
					}

					if (position === 1)
					{
						this.setCapabilityValue('windowcoverings_state', 'up').catch(this.error);
					}
					else if (position === 0)
					{
						this.setCapabilityValue('windowcoverings_state', 'down').catch(this.error);
					}
					else
					{
						this.setCapabilityValue('windowcoverings_state', null).catch(this.error);
					}

					if ((data.serviceData.lightLevel) && data.serviceData.lightLevel !== this.getCapabilityValue('light_level'))
					{
						this.setCapabilityValue('light_level', data.serviceData.lightLevel).catch(this.error);

						const tokens = {
							light_level: data.serviceData.lightLevel,
						};

						this.driver.triggerLightLevelChanged(this, tokens, null).catch(this.error);
					}

					this.setCapabilityValue('windowcoverings_set', position).catch(this.error);
					this.setCapabilityValue('position', position * 100).catch(this.error);

					if (this.lastPosition)
					{
						if (this.lastPosition !== position)
						{
							this.homey.app.triggerPositionLessThan(this, { lastPosition: this.lastPosition, position }, { lastPosition: this.lastPosition, position }).catch(this.error);
							this.homey.app.triggerPositionGreaterThan(this, { lastPosition: this.lastPosition, position }, { lastPosition: this.lastPosition, position }).catch(this.error);
						}
					}

					this.lastPosition = position;

					this.setCapabilityValue('measure_battery', data.serviceData.battery).catch(this.error);
					this.homey.app.updateLog(`Parsed Curtain BLE (${name}): position = ${data.serviceData.position}, battery = ${data.serviceData.battery}`, 3, 'ble');
				}
				else
				{
					this.homey.app.markBLEPollServiceData(this, false, rssi);
					this.homey.app.updateLog(`Parsed Curtain BLE (${name}): No service data`, 0, 'ble');
				}
			}
			else
			{
				this.setUnavailable(`SwitchBot Curtain BLE (${name}) no ID`);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(err.message, 2, 'ble');
		}
		finally
		{
			this.homey.app.updateLog(`Finding Curtain device (${name}) --- COMPLETE`, 3, 'ble');
		}
	}

	async syncBLEEvents(events)
	{
		const name = this.getName();
		this.homey.app.updateLog(`syncEvents for (${name})`, 3, 'ble');
		try
		{
			const dd = this.getData();
			for (const event of events)
			{
				if (event.address
					&& (event.address.localeCompare(dd.address, 'en', { sensitivity: 'base' }) === 0)
					&& ((event.serviceData.modelName === 'WoCurtain')
						|| (event.serviceData.modelName === 'WoCurtain3')
						|| (event.serviceData.modelName === 'WoCurtain4')))
				{
					if (this.pollTimer)
					{
						this.homey.clearTimeout(this.pollTimer);
						this.pollTimer = null;
					}

					let position = event.serviceData.position / 100;
					if (this.invertPosition)
					{
						position = 1 - position;
					}
					this.setCapabilityValue('windowcoverings_set', position).catch(this.error);
					this.setCapabilityValue('position', position * 100).catch(this.error);

					if (this.lastPosition)
					{
						if (this.lastPosition !== position)
						{
							this.homey.app.triggerPositionLessThan(this, { lastPosition: this.lastPosition, position }, { lastPosition: this.lastPosition, position }).catch(this.error);
							this.homey.app.triggerPositionGreaterThan(this, { lastPosition: this.lastPosition, position }, { lastPosition: this.lastPosition, position }).catch(this.error);
						}
					}

					this.lastPosition = position;

					if (this.hasCapability('open_close'))
					{
						if (position > 0.5)
						{
							this.setCapabilityValue('open_close', true).catch(this.error);
						}
						else
						{
							this.setCapabilityValue('open_close', false).catch(this.error);
						}
					}
					else if (position > 0.5)
					{
						this.setCapabilityValue('windowcoverings_closed', true).catch(this.error);
					}
					else
					{
						this.setCapabilityValue('windowcoverings_closed', false).catch(this.error);
					}

					if (position === 1)
					{
						this.setCapabilityValue('windowcoverings_state', 'up').catch(this.error);
					}
					else if (position === 0)
					{
						this.setCapabilityValue('windowcoverings_state', 'down').catch(this.error);
					}
					else
					{
						this.setCapabilityValue('windowcoverings_state', null).catch(this.error);
					}

					if (event.serviceData.lightLevel && event.serviceData.lightLevel !== this.getCapabilityValue('light_level'))
					{
						this.setCapabilityValue('light_level', event.serviceData.lightLevel).catch(this.error);

						const tokens = {
							light_level: event.serviceData.lightLevel,
						};

						this.driver.triggerLightLevelChanged(this, tokens, null).catch(this.error);
					}

					this.setCapabilityValue('measure_battery', event.serviceData.battery).catch(this.error);
					this.setCapabilityValue('rssi', event.rssi).catch(this.error);
					this.homey.app.updateLog(`Parsed Curtain BLE (${name}): position = ${event.serviceData.position}, battery = ${event.serviceData.battery}`, 3, 'ble');

					if (event.hubMAC && ((event.rssi < this.bestRSSI) || (event.hubMAC.localeCompare(this.bestHub, 'en', { sensitivity: 'base' }) === 0)))
					{
						this.bestHub = event.hubMAC;
						this.bestRSSI = event.rssi;
					}

					this.setAvailable();
				}
			}
		}
		catch (error)
		{
			this.homey.app.updateLog(`Error in curtains (${name}) syncEvents: ${this.homey.app.varToString(error)}`, 0, 'ble');
		}
	}

}

module.exports = CurtainsBLEDevice;
