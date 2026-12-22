'use strict';

const Homey = require('homey');
const {
	buildSessionRequest,
	parseSessionReply,
	buildEncryptedCommand,
	verifyResponseAuthentication,
} = require('./switchbot_ble_encryption');

const LOCK_STATES = ['Locked', 'Unlocked', 'Locking', 'Unlocking', 'Jammed while locking', 'Jammed while unlocking', 'Not fully locked', 'Half locked'];
const LOCK_MODELS = new Set(['WoLock', 'WoLockPro', 'WoLockUltra', 'WoLockUltraMax', 'WoLockVisionPro']);
const PREFERRED_HUB_MAX_AGE_MS = 120000;
const LOCK_COMMANDS = {
	lock: { suffix: '00', description: 'lock' },
	unlock: { suffix: '80', description: 'unlock (with unlatch)' },
	deadbolt: { suffix: 'a0', description: 'unlock without unlatch' },
};

class LockBLEDevice extends Homey.Device
{
	async onInit()
	{
		this.sendingCommand = false;
		this.bestHub = '';
		this.bestRSSI = -999;
		this.bestHubSeenAt = 0;
		this.registerCapabilityListener('lock', this.onCapabilityLock.bind(this));
		this.registerCapabilityListener('unlock', this.onCapabilityUnlock.bind(this));
		this.registerCapabilityListener('deadbolt', this.onCapabilityDeadbolt.bind(this));
		if (!this.hasCapability('deadbolt'))
		{
			await this.addCapability('deadbolt');
		}
		this.homey.app.registerBLEPolling(this);
	}

	async onDeleted()
	{
		this.homey.app.unregisterBLEPolling(this);
	}

	async onCapabilityLock()
	{
		return this.sendLockCommand('lock');
	}

	async onCapabilityUnlock()
	{
		return this.sendLockCommand('unlock');
	}

	async onCapabilityDeadbolt()
	{
		return this.sendLockCommand('deadbolt');
	}

	async sendLockCommand(action)
	{
		const { app } = this.homey;
		const name = this.getName();
		if (this.sendingCommand)
		{
			throw new Error(`Still sending the previous lock command for ${name}`);
		}
		this.sendingCommand = true;
		let ownsRadio = false;
		let peripheral = null;
		let paused = [];
		try
		{
			const data = this.getData();
			if (!LOCK_MODELS.has(data.modelName))
			{
				throw new Error(`Unsupported BLE lock model: ${data.modelName}`);
			}
			if (!Object.prototype.hasOwnProperty.call(LOCK_COMMANDS, action))
			{
				throw new Error(`Unsupported BLE lock action: ${action}`);
			}
			const key = await app.getBLECommunicationKey(data.address);
			let prefix = data.modelName === 'WoLock' ? '570f4e010110' : '570f4e01010001';
			// The documented unlock-without-unlatch command uses 00 for all modern models.
			if (data.modelName === 'WoLockUltraMax' || (action === 'deadbolt' && data.modelName !== 'WoLock')) prefix = '570f4e01010000';
			const command = Buffer.from(`${prefix}${LOCK_COMMANDS[action].suffix}`, 'hex');
			if (app.BLEHub && typeof app.BLEHub.sendEncryptedBLEHubCommand === 'function')
			{
				const age = Date.now() - this.bestHubSeenAt;
				const usePreferredHub = !!this.bestHub && this.bestHubSeenAt > 0 && age >= 0 && age < PREFERRED_HUB_MAX_AGE_MS;
				const sent = await app.BLEHub.sendEncryptedBLEHubCommand(data.address, command, key, [0x01, 0x06], this.bestHub, usePreferredHub);
				if (sent)
				{
					await this.unsetWarning();
					return true;
				}
			}
			let waits = 75;
			while (app.bleBusy && waits-- > 0)
			{
				await app.Delay(200);
			}
			if (app.bleBusy)
			{
				throw new Error('Homey BLE radio is busy; try again');
			}
			app.bleBusy = true;
			ownsRadio = true;
			paused = await app.pauseBLEAdvertisementSubscriptions();
			const advertisement = await this.homey.ble.find(data.id);
			if (!advertisement)
			{
				throw new Error(`BLE lock ${name} not found`);
			}
			peripheral = await advertisement.connect();
			const service = await peripheral.getService('cba20d00224d11e69fb80002a5d5c51b');
			const write = await service.getCharacteristic('cba20002224d11e69fb80002a5d5c51b');
			const notify = await service.getCharacteristic('cba20003224d11e69fb80002a5d5c51b');
			let pending = null;
			await notify.subscribeToNotifications((value) =>
			{
				const reply = Buffer.from(value);
				app.updateLog(`Lock BLE notification for ${name}: ${reply.toString('hex')}`, 3, 'ble');
				// Status pushes are not acknowledgements and must not complete an exchange.
				if (pending && reply.length > 0 && reply[0] !== 0x0f)
				{
					pending(reply);
				}
			});
			const exchange = (frame) => new Promise((resolve, reject) =>
			{
				let timer = null;
				let settled = false;
				const finish = (err, reply) =>
				{
					if (settled) return;
					settled = true;
					pending = null;
					this.homey.clearTimeout(timer);
					if (err) reject(err);
					else resolve(reply);
				};
				timer = this.homey.setTimeout(() => finish(new Error(`BLE reply timeout for ${name}; the command may have executed`)), 5000);
				pending = (reply) => finish(null, reply);
				Promise.resolve().then(() => write.write(frame)).catch((err) => finish(err));
			});
			const session = parseSessionReply(await exchange(buildSessionRequest(key.keyId)));
			app.updateLog(`Sending encrypted ${session.mode.toUpperCase()} ${LOCK_COMMANDS[action].description} command via Homey BLE for ${name}`, 2, 'ble');
			const reply = await exchange(buildEncryptedCommand(key.keyId, key.encryptionKey, session, command));
			if (session.mode === 'gcm')
			{
				verifyResponseAuthentication(key.encryptionKey, session, reply);
			}
			else if (reply.length < 4)
			{
				throw new Error(`Invalid encrypted lock response for ${name}`);
			}
			if (![0x01, 0x06].includes(reply[0]))
			{
				throw new Error(`Lock ${name} rejected the command (status ${reply[0]})`);
			}
			app.updateLog(`Lock command accepted for ${name} (${session.mode === 'gcm' ? '2-byte GCM response tag verified' : 'CTR response status only; no authentication tag'}). Awaiting advertised lock state.`, 2, 'ble');
			await this.unsetWarning();
			return true;
		}
		catch (err)
		{
			app.updateLog(`Lock BLE command failed for ${name}: ${err.message}`, 0, 'ble');
			await this.setWarning(err.message);
			throw err;
		}
		finally
		{
			try
			{
				if (peripheral) await peripheral.disconnect();
			}
			finally
			{
				try
				{
					if (ownsRadio) await app.resumeBLEAdvertisementSubscriptions(paused);
				}
				finally
				{
					if (ownsRadio) app.bleBusy = false;
					this.sendingCommand = false;
				}
			}
		}
	}

	async updateAdvertisement(event)
	{
		const data = event.serviceData;
		if (data.modelName !== this.getData().modelName)
		{
			throw new Error(`Unexpected BLE lock model: ${data.modelName}`);
		}
		if (typeof event.rssi === 'number') await this.setCapabilityValue('rssi', event.rssi);
		if (data.battery <= 100) await this.setCapabilityValue('measure_battery', data.battery);
		if (!data.calibration)
		{
			await this.setCapabilityValue('locked', null);
			await this.setCapabilityValue('locked_status', 'Not calibrated');
			await this.setWarning('Calibrate the lock in the SwitchBot app');
			return;
		}
		const state = data.lockStatus;
		if (!Number.isInteger(state) || state < 0 || state >= LOCK_STATES.length)
		{
			await this.setCapabilityValue('locked', null);
			await this.setCapabilityValue('locked_status', `Unknown (${state})`);
			await this.setWarning(`Unknown BLE lock status: ${state}`);
			throw new Error(`Unknown BLE lock status: ${state}`);
		}
		const jammed = state === 4 || state === 5;
		let locked = null;
		if (state === 0) locked = true;
		else if ([1, 6, 7].includes(state)) locked = false;
		await this.setCapabilityValue('locked_status', LOCK_STATES[state]);
		await this.setCapabilityValue('locked', locked);
		await this.setCapabilityValue('alarm_generic', jammed);
		await this.setCapabilityValue('alarm_contact', data.doorOpen);
		await this.setAvailable();
		if (jammed) await this.setWarning(LOCK_STATES[state]);
		else if (!this.sendingCommand) await this.unsetWarning();
		this.homey.app.updateLog(`Lock BLE ${this.getName()}: ${LOCK_STATES[state]}, door ${data.doorOpen ? 'open' : 'closed'}, battery ${data.battery}%`, 2, 'ble');
	}

	async getDeviceValues()
	{
		if (this.sendingCommand) return;
		try
		{
			if (this.homey.app.BLEHub)
			{
				const event = await this.homey.app.BLEHub.getBLEHubDevice(this.getData().address);
				if (event && event.serviceData && event.serviceData.modelName === this.getData().modelName)
				{
					await this.syncBLEEvents([event], false);
					this.homey.app.markBLEPollServiceData(this, true, event.rssi);
					return;
				}
			}
			const advertisement = await this.homey.ble.find(this.getData().id);
			const event = advertisement && this.driver.parse(advertisement);
			this.homey.app.markBLEPollServiceData(this, !!event, advertisement && advertisement.rssi);
			if (!event) throw new Error(`No BLE lock advertisement for ${this.getName()}`);
			await this.updateAdvertisement(event);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Lock BLE polling failed: ${err.message}`, 0, 'ble');
			await this.setWarning(err.message);
			throw err;
		}
	}

	async syncBLEEvents(events, recordHubSighting = true)
	{
		for (const event of events)
		{
			if (event.address && event.address.toLowerCase() === this.getData().address.toLowerCase())
			{
				const now = Date.now();
				if (recordHubSighting && event.hubMAC && Number.isFinite(event.rssi)
					&& (now - this.bestHubSeenAt >= PREFERRED_HUB_MAX_AGE_MS || event.rssi > this.bestRSSI || event.hubMAC === this.bestHub))
				{
					this.bestHub = event.hubMAC;
					this.bestRSSI = event.rssi;
					this.bestHubSeenAt = now;
				}
				await this.updateAdvertisement(event);
			}
		}
	}
}

module.exports = LockBLEDevice;
