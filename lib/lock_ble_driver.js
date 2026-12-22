'use strict';

const BLEDriver = require('../drivers/ble_driver');

const MODELS = {
	lock_ble: 'o',
	lock_pro_ble: '$',
	lock_ultra_ble: 'LockUltra',
	lock_ultra_max_ble: 'LockUltraMax',
	lock_vision_pro_ble: 'LockVisionPro',
};

class LockBLEDriver extends BLEDriver
{
	async onPairListDevices()
	{
		if (!MODELS[this.id])
		{
			throw new Error(`Unsupported BLE lock driver: ${this.id}`);
		}
		if (this.homey.platform === 'cloud')
		{
			throw new Error('Encrypted locks require Homey with a local BLE radio');
		}
		const status = await this.homey.app.getBLEAccountOAuthStatus();
		if (!status.hasBLEOAuthSession)
		{
			throw new Error('Log in with your SwitchBot account in the app BLE Settings before pairing a lock');
		}
		return this.getBLEDevices(MODELS[this.id]);
	}
}

module.exports = LockBLEDriver;
