/* jslint node: true */

'use strict';

const Homey = require('homey');

class BLEDriver extends Homey.Driver
{

	/**
	 * onInit is called when the driver is initialized.
	 */
	async onInit()
	{
		this.getBLEDevices = this.getBLEDevices.bind(this);
	}

	checkExist(devices, device)
	{
		return devices.findIndex((device1) => device1.data.address.localeCompare(device.data.address, 'en', { sensitivity: 'base' }) === 0);
	}

	async getBLEDevices(type, includeBLEHub = true)
	{
		const { app } = this.homey;
		return app.withLogTransaction
			? app.withLogTransaction(`BLE discovery ${type}`, () => this.getBLEDevicesTransaction(type, includeBLEHub))
			: this.getBLEDevicesTransaction(type, includeBLEHub);
	}

	async getBLEDevicesTransaction(type, includeBLEHub = true)
	{
		// Wait before claiming the radio, otherwise the startup discovery cannot run.
		await this.homey.app.whenInitialBLEDiscoveryComplete();

		// Cloud-only installations do not scan in the background, so populate the cache on demand.
		await this.homey.app.refreshBLEDeviceCache();

		this.homey.app.bleDiscovery = true;
		this.homey.app.updateLog('BLE Discovery started', 'ble');
		this.homey.app.detectedDevices = '';
		try
		{
			const devices = [];

			if (includeBLEHub && this.homey.app.BLEHub)
			{
				const searchData = await this.homey.app.BLEHub.getBLEHubDevices();
				this.homey.app.updateLog(`BLE HUB Discovery: ${this.homey.app.varToString(searchData)}`, 3, 'ble');

				// Create an array of devices
				for (const deviceData of searchData)
				{
					try
					{
						const { model } = deviceData.serviceData;
						const matchesType = (model === type)
							|| ((type === 'c') && ((model === '{') || (model === '|')))
							|| ((type === 'c') && (
								deviceData.serviceData.modelName === 'WoCurtain'
								|| deviceData.serviceData.modelName === 'WoCurtain3'
								|| deviceData.serviceData.modelName === 'WoCurtain4'
							));
						if (matchesType)
						{
							if (deviceData.address)
							{
								const lcAddress = deviceData.address.toLowerCase();
								const id = lcAddress.replace(/:/g, '');

								const data = {
									id,
									pid: id,
									address: lcAddress,
									model: deviceData.serviceData.model,
									modelName: deviceData.serviceData.modelName,
								};

								const device = {
									name: lcAddress,
									data,
								};

								this.homey.app.detectedDevices += '\r\nBLE Hub Found device:\r\n';
								this.homey.app.detectedDevices += this.homey.app.varToString(device);
								this.homey.api.realtime('com.switchbot.detectedDevicesUpdated', { devices: this.homey.app.detectedDevices }).catch(this.error);

								// Add this device to the table
								devices.push(device);
							}
						}
					}
					catch (err)
					{
						this.homey.app.updateLog(`BLE Discovery: ${err.message}`, 0, 'ble');
					}
				}
			}

			let retries = 10;
			while (this.homey.app.blePolling && (retries-- > 0))
			{
				await this.homey.app.Delay(500);
			}

			// Include previous sightings even if they missed the on-demand scan's advertisement window.
			const cachedDevices = this.homey.app.getCachedBLEDevices(type);
			this.homey.app.updateLog(`BLE Discovery using cache: ${cachedDevices.length} device(s) of type ${type}`, 2, 'ble');

			this.homey.app.detectedDevices += '\r\nBLE cached devices:\r\n';
			this.homey.app.detectedDevices += this.homey.app.varToString(cachedDevices);
			this.homey.api.realtime('com.switchbot.detectedDevicesUpdated', { devices: this.homey.app.detectedDevices }).catch(this.error);

			for (const cachedDevice of cachedDevices)
			{
				try
				{
					const lcAddress = cachedDevice.address.toLowerCase();
					const device = {
						name: lcAddress,
						data:
						{
							id: cachedDevice.id,
							pid: cachedDevice.pid,
							address: lcAddress,
							model: cachedDevice.model,
							modelName: cachedDevice.modelName,
						},
					};

					const existing = this.checkExist(devices, device);
					if (existing < 0)
					{
						devices.push(device);
					}
					else
					{
						devices[existing] = device;
					}
				}
				catch (err)
				{
					this.homey.app.updateLog(`BLE Discovery: ${err.message}`, 0, 'ble');
				}
			}

			this.homey.app.updateLog('BLE Discovery finished', 'ble');
			this.homey.app.bleDiscovery = false;
			return devices;
		}
		catch (err)
		{
			this.homey.app.updateLog(`BLE Discovery: ${err.message}`, 0, 'ble');
			this.homey.app.bleDiscovery = false;
			throw new Error(err.msg);
		}
	}

	/* ------------------------------------------------------------------
	 * parse(device)
	 * - Parse advertising packets coming from switchbot devices
	 *
	 * [Arguments]
	 * - device | Object  | Required | A `device` object of noble
	 *
	 * [Return value]
	 * - An object as follows:
	 *
	 * WoHand
	 * {
	 *   id: 'c12e453e2008',
	 *   address: 'c1:2e:45:3e:20:08',
	 *   rssi: -43,
	 *   serviceData: {
	 *     model: 'H',
	 *     modelName: 'WoHand',
	 *     mode: false,
	 *     state: false,
	 *     battery: 95
	 *   }
	 * }
	 *
	 * WoSensorTH
	 * {
	 *   id: 'cb4eb903c96d',
	 *   address: 'cb:4e:b9:03:c9:6d',
	 *   rssi: -54,
	 *   serviceData: {
	 *     model: 'T',
	 *     modelName: 'WoSensorTH',
	 *     temperature: { c: 26.2, f: 79.2 },
	 *     fahrenheit: false,
	 *     humidity: 45,
	 *     battery: 100
	 *   }
	 * }
	 *
	 * WoCurtain
	 * {
	 *   id: 'ec58c5d00111',
	 *   address: 'ec:58:c5:d0:01:11',
	 *   rssi: -39,
	 *   serviceData: {
	 *     model: 'c',
	 *     modelName: 'WoCurtain',
	 *     calibration: true,
	 *     battery: 91,
	 *     position: 1,
	 *     lightLevel: 1
	 *   }
	 * }
	 *
	 * If the specified `device` does not represent any switchbot
	 * device, this method will return `null`.
	 * ---------------------------------------------------------------- */
	_normalizeBLEBuffer(value)
	{
		if (Buffer.isBuffer(value))
		{
			return value;
		}

		if (value instanceof Uint8Array || Array.isArray(value))
		{
			return Buffer.from(value);
		}

		if (value && value.type === 'Buffer' && Array.isArray(value.data))
		{
			return Buffer.from(value.data);
		}

		return null;
	}

	_getBLEServiceDataEntries(serviceData)
	{
		if (Array.isArray(serviceData))
		{
			return serviceData;
		}

		if (serviceData && typeof serviceData === 'object')
		{
			return Object.entries(serviceData).map(([uuid, data]) => ({ uuid, data }));
		}

		return [];
	}

	parse(device)
	{
		if (!device)
		{
			return null;
		}
		const hasNoServiceData = !device.serviceData || (Array.isArray(device.serviceData)
			? device.serviceData.length === 0
			: Object.keys(device.serviceData).length === 0);
		if (hasNoServiceData)
		{
			this.homey.app.updateLog(`BLE Device missing serviceData for ${device.address || device.uuid || 'unknown'} (localName=${device.localName || 'n/a'}, manufacturerData=${device.manufacturerData ? 'present' : 'missing'})`, 4, 'ble');
			if (device.localName === 'WoHand')
			{
				// looks like a bot device with no service data so make it up
				const data = {
					id: device.uuid,
					pid: device.id,
					address: device.address,
					rssi: device.rssi,
					serviceData:
					{
						model: 'H',
						modelName: 'WoHand',
						mode: false,
						state: false,
						battery: 0,
					},
				};
				return data;
			}
			return null;
		}

		const serviceData = this._getBLEServiceDataEntries(device.serviceData);
		if (!serviceData[0])
		{
			return null;
		}

		const { uuid } = serviceData[0];
		if (typeof uuid !== 'string')
		{
			return null;
		}
		if ((uuid.search('0d00') < 0) && (uuid.search('fd3d') < 0))
		{
			return null;
		}
		const buf = this._normalizeBLEBuffer(serviceData[0].data);
		if (!buf || buf.length < 3)
		{
			return null;
		}
		const manufacturerData = this._normalizeBLEBuffer(device.manufacturerData);

		const model = buf.slice(0, 1).toString('utf8');
		let sd = null;
		const isCurtain4 = (model === '\0') && this._isCurtain4ProductId(buf);
		const lockModel = this._getLockModel(buf, uuid.search('fd3d') >= 0);

		// Log the data with bytes grouped to avoid null join errors on empty buffers.
		const serviceHex = (buf.toString('hex').match(/.{1,2}/g) || []).join(' ');
		const manufacturerHex = device.manufacturerData
			? ((device.manufacturerData.toString('hex').match(/.{1,2}/g) || []).join(' '))
			: '';
		this.homey.app.updateLog(`BLE Device: ${device.address}, "${model}", (${device.rssi})\nServ: ${serviceHex}\nManu: ${manufacturerHex}`, 3, 'ble');

		if (lockModel)
		{
			sd = this._parseLockAdvertisement(buf, manufacturerData, lockModel);
		}
		else if (model === 'H')
		{ // WoHand
			sd = this._parseServiceDataForWoHand(buf);
		}
		else if ((model === 'T') || (model === 'i'))
		{ // WoSensorTH
			sd = this._parseServiceDataForWoSensorTH(buf);
		}
		else if (isCurtain4)
		{ // WoCurtain4 with a four-byte product identifier
			sd = this._parseServiceDataForWoCurtain4(buf, manufacturerData);
		}
		else if ((model === 'c') || (model === '{') || (model === '|'))
		{ // WoCurtain
			sd = this._parseServiceDataForWoCurtain(buf);
		}
		else if (model === 's')
		{ // WoPresence
			sd = this._parseServiceDataForWoPresence(buf);
		}
		else if (model === 'd')
		{ // WoContact
			sd = this._parseServiceDataForWoContact(buf);
		}
		else if (model === 'u')
		{ // WoBulb
			sd = this._parseServiceDataForWoBulb(manufacturerData);
		}
		else if ((model === 'w') || (model === 'W'))
		{ // WoIndoor/Outdoor temp/humidity
			sd = this._parseServiceDataForWoIOSensor(buf, manufacturerData);
		}
		else if (model === 'x')
		{ // WoTilt
			sd = this._parseServiceDataForWoTilt(buf, manufacturerData);
		}
		else if (model === '&')
		{ // WoWaterLeak
			sd = this._parseServiceDataForWaterLeak(buf, manufacturerData);
		}
		else if (model === '4')
		{ // WoMeterPro
			sd = this._parseServiceDataForProMeter(buf, manufacturerData);
		}
		else if (model === '5')
		{ // WoMeterPro(CO2)
			sd = this._parseServiceDataForCO2Meter(buf, manufacturerData);
		}
		else if (model === '?')
		{ // WoPlug
			sd = this._parseServiceDataForPlug(buf, manufacturerData);
		}
		else if (model === "'" || model === ',')
		{ // WoCRollerBlind
			sd = this._parseServiceDataForWoRollerblind(buf);
		}
		else if ((buf.length === 7) && buf[5] === 0xcc && buf[6] === 0xc8 && (buf[4] === 0x00 || buf[4] === 0x10))
		{ // WoPresenceMM
			sd = this._parseServiceDataForPresenceMM(buf, manufacturerData);
		}
		else
		{
			return null;
		}

		if (!sd)
		{
			return null;
		}
		let address = device.address || '';
		if (address === '')
		{
			address = device.advertisement.manufacturerData || '';
			if (address !== '')
			{
				const str = device.advertisement.manufacturerData.toString('hex').slice(4);
				address = str.substr(0, 2);
				for (let i = 2; i < str.length; i += 2)
				{
					address = `${address}:${str.substr(i, 2)}`;
				}
				// console.log("address", typeof(address), address);
			}
		}
		else
		{
			address = address.replace(/-/g, ':');
		}
		const data = {
			id: device.uuid,
			pid: device.id,
			address,
			rssi: device.rssi,
			serviceData: sd,
		};
		return data;
	}

	_getLockModel(buf, isFd3d)
	{
		const code = buf[0] & 0x7f;
		if (code === 0x6f || code === 0x4f)
		{
			return { model: 'o', modelName: 'WoLock', classic: true };
		}
		if (code === 0x24 || code === 0x04)
		{
			return { model: '$', modelName: 'WoLockPro', classic: false };
		}
		if (code === 0 || code === 1)
		{
			if (buf.length >= 7)
			{
				const product = buf.subarray(4, 7).toString('hex');
				if (product === '10a5b8')
				{
					return { model: 'LockUltra', modelName: 'WoLockUltra', classic: false };
				}
				if (product === '119fb8' || product === '1272a8')
				{
					return { model: 'LockUltraMax', modelName: 'WoLockUltraMax', classic: false };
				}
				if (product === '116909')
				{
					return { model: 'LockVisionPro', modelName: 'WoLockVisionPro', classic: false };
				}
			}
			if (isFd3d)
			{
				for (let offset = 0; offset <= buf.length - 4; offset++)
				{
					const product = buf.subarray(offset, offset + 4).toString('hex');
					if (product === '00119fb8' || product === '01119fb8')
					{
						return { model: 'LockUltraMax', modelName: 'WoLockUltraMax', classic: false };
					}
				}
			}
		}
		return null;
	}

	_parseLockAdvertisement(buf, manufacturerData, identity)
	{
		if (!manufacturerData || manufacturerData.length < 2
			|| manufacturerData[0] !== 0x69 || manufacturerData[1] !== 0x09)
		{
			return null;
		}
		const payload = manufacturerData.subarray(2);
		if (payload.length < (identity.classic ? 9 : 12))
		{
			return null;
		}
		const status = identity.classic ? ((payload[7] >> 4) & 7) : ((payload[7] >> 3) & 15);
		return {
			model: identity.model,
			modelName: identity.modelName,
			encrypted: true,
			calibration: !!(payload[7] & 0x80),
			lockStatus: status,
			doorOpen: !!((identity.classic ? payload[7] : payload[8]) & (identity.classic ? 4 : 16)),
			battery: (identity.classic ? buf[2] : payload[9]) & 0x7f,
			sequenceNumber: payload[6],
		};
	}

	_parseServiceDataForWoHand(buf)
	{
		if (buf.length < 3)
		{
			return null;
		}
		const byte1 = buf.readUInt8(1);
		const byte2 = buf.readUInt8(2);

		const mode = (byte1 & 0b10000000) !== 0; // Whether the light switch Add-on is used or not
		const state = (byte1 & 0b01000000) === 0; // Whether the switch status is ON or OFF
		const battery = byte2 & 0b01111111; // %

		const data = {
			model: 'H',
			modelName: 'WoHand',
			mode,
			state,
			battery,
		};

		return data;
	}

	_parseServiceDataForWoSensorTH(buf)
	{
		if (buf.length !== 6)
		{
			return null;
		}
		const byte2 = buf.readUInt8(2);
		const byte3 = buf.readUInt8(3);
		const byte4 = buf.readUInt8(4);
		const byte5 = buf.readUInt8(5);

		const tempSign = (byte4 & 0b10000000) ? 1 : -1;
		const tempC = tempSign * ((byte4 & 0b01111111) + ((byte3 & 0b01111111) / 10));
		let tempF = ((tempC * 9) / 5) + 32;
		tempF = Math.round(tempF * 10) / 10;

		const data = {
			model: 'T',
			modelName: 'WoSensorTH',
			temperature:
			{
				c: tempC,
				f: tempF,
			},
			fahrenheit: !!((byte5 & 0b10000000)),
			humidity: (byte5 & 0b01111111),
			battery: (byte2 & 0b01111111),
		};

		return data;
	}

	_parseServiceDataForWoIOSensor(buf, man)
	{
		if (!man || man.length !== 14)
		{
			return null;
		}
		const byte2 = buf.readUInt8(2);

		const byte10 = man.readUInt8(10);
		const byte11 = man.readUInt8(11);
		const byte12 = man.readUInt8(12);

		const tempSign = (byte11 & 0b10000000) ? 1 : -1;
		const tempC = tempSign * ((byte11 & 0b01111111) + ((byte10 & 0b01111111) / 10));
		let tempF = ((tempC * 9) / 5) + 32;
		tempF = Math.round(tempF * 10) / 10;

		const data = {
			model: 'T',
			modelName: 'WoIOSensor',
			temperature:
			{
				c: tempC,
				f: tempF,
			},
			fahrenheit: !!((byte12 & 0b10000000)),
			humidity: (byte12 & 0b01111111),
			battery: (byte2 & 0b01111111),
		};

		return data;
	}

	_parseServiceDataForWoCurtain(buf)
	{
		if (buf.length < 5)
		{
			return null;
		}
		const byte1 = buf.readUInt8(1);
		const byte2 = buf.readUInt8(2);
		const byte3 = buf.readUInt8(3);
		const byte4 = buf.readUInt8(4);
		const firstByte = buf.readUInt8(0);

		const calibration = byte1 & 0b01000000; // Whether the calibration is completed
		const battery = (byte2 & 0b01111111); // %
		const currPosition = (byte3 & 0b01111111); // current position %
		const lightLevel = (byte4 >> 4) & 0b00001111; // light sensor level (1-10)
		let modelName = 'WoCurtain';
		if (firstByte === 0x7b)
		{
			modelName = 'WoCurtain3';
		}
		else if (firstByte === 0x7c)
		{
			modelName = 'WoCurtain4';
		}

		const data = {
			model: 'c',
			modelName,
			calibration: !!calibration,
			battery,
			position: currPosition,
			lightLevel,
		};

		return data;
	}

	_isCurtain4ProductId(buf)
	{
		for (let offset = Math.max(1, buf.length - 5); offset <= buf.length - 4; offset++)
		{
			if (((buf[offset] & 0xfe) === 0)
				&& (buf[offset + 1] === 0x10)
				&& (buf[offset + 2] === 0xc8)
				&& (buf[offset + 3] === 0xe0))
			{
				return true;
			}
		}

		return false;
	}

	_parseServiceDataForWoCurtain4(serviceData, manufacturerData)
	{
		if (!manufacturerData || manufacturerData.length < 14)
		{
			return null;
		}

		const companyPrefixLength = ((manufacturerData[0] === 0x69) && (manufacturerData[1] === 0x09)) ? 2 : 0;
		const data = manufacturerData.subarray(companyPrefixLength);
		if (data.length < 12)
		{
			return null;
		}

		return {
			model: 'c',
			modelName: 'WoCurtain4',
			encrypted: (serviceData[1] & 0b00100000) !== 0,
			pairing: (serviceData[3] & 0b00000001) !== 0,
			calibration: (data[7] & 0b00000001) !== 0,
			position: data[8] & 0b01111111,
			moving: (data[8] & 0b10000000) !== 0,
			chainLength: data[9] & 0b00001111,
			battery: data[12] & 0b01111111,
			extendedBatteryInstalled: data.length > 13 ? (data[13] & 0b10000000) !== 0 : null,
		};
	}

	_parseServiceDataForWoPresence(buf)
	{
		if (buf.length !== 6)
		{
			return null;
		}

		const byte1 = buf.readUInt8(1);
		const byte2 = buf.readUInt8(2);
		const byte3 = buf.readUInt8(3);
		const byte4 = buf.readUInt8(4);
		const byte5 = buf.readUInt8(5);

		// console.log( "Pd: ", buf );

		const data = {
			model: 'P',
			modelName: 'WoPresence',
			battery: (byte2 & 0b01111111),
			light: ((byte5 & 0b00000011) === 2),
			range: ((byte5 >> 2) & 0b00000011),
			motion: ((byte1 & 0b01000000) === 0b01000000),
			lastMotion: (byte3 * 256) + byte4,
		};

		return data;
	}

	_parseServiceDataForWoContact(buf)
	{
		if (buf.length !== 9)
		{
			return null;
		}

		const byte1 = buf.readUInt8(1);
		const byte2 = buf.readUInt8(2);
		const byte3 = buf.readUInt8(3);
		const byte4 = buf.readUInt8(4);
		const byte5 = buf.readUInt8(5);
		const byte6 = buf.readUInt8(6);
		const byte7 = buf.readUInt8(7);
		const byte8 = buf.readUInt8(8);

		// this.log('Cd: ', buf);

		const data = {
			model: 'd',
			modelName: 'WoContact',
			motion: ((byte1 & 0b01000000) === 0b01000000),
			battery: (byte2 & 0b01111111),
			light: ((byte3 & 0b00000001) === 0b000000001),
			contact: ((byte3 & 0b00000110) !== 0),
			leftOpen: ((byte3 & 0b00000100) !== 0),
			lastMotion: (byte4 * 256) + byte5,
			lastContact: (byte6 * 256) + byte7,
			buttonPresses: (byte8 & 0b00001111), // Increments every time button is pressed
			entryCount: ((byte8 >> 6) & 0b00000011), // Increments every time button is pressed
			exitCount: ((byte8 >> 4) & 0b00000011), // Increments every time button is pressed
		};

		return data;
	}

	_parseServiceDataForWoBulb(buf)
	{
		if ((buf.length !== 13) || (buf.readUInt8(1) !== 9) || (buf.readUInt8(0) !== 0x69))
		{
			return null;
		}

		const byte8 = buf.readUInt8(8);
		const byte9 = buf.readUInt8(9);
		const byte10 = buf.readUInt8(10);

		// this.log('Cd: ', buf);

		const data = {
			model: 'u',
			modelName: 'WoBulb',
			sequence: byte8,
			on_off: ((byte9 & 0x80) === 0x80),
			dim: (byte9 & 0x7F),
			lightState: (byte10 & 0x03),
		};

		return data;
	}

	_parseServiceDataForWoTilt(buf, man)
	{
		if ((buf.length === 3) && (!man || ((man.length !== 11) && (man.length !== 13))))
		{
			const byte2 = buf.readUInt8(2);
			const battery = (byte2 & 0b01111111); // %

			const data = {
				model: 'x',
				modelName: 'WoBlindTilt',
				battery,
				version: 1,
			};
			return data;
		}
		if ((buf.length === 3) && man && (man.length === 13))
		{
			const byte2 = buf.readUInt8(2);
			const battery = (byte2 & 0b01111111); // %
			const tilt = man[10];

			const data = {
				model: 'x',
				modelName: 'WoBlindTilt',
				battery,
				position: tilt,
				version: 2,
			};
			return data;
		}
		if ((buf.length === 3) && man && (man.length === 11))
		{
			const byte2 = buf.readUInt8(2);
			const battery = (byte2 & 0b01111111); // %
			const tilt = man[8];

			const data = {
				model: 'x',
				modelName: 'WoBlindTilt',
				battery,
				position: tilt,
				version: 2,
			};
			return data;
		}

		if (buf.length !== 8)
		{
			return null;
		}

		const tilt = buf[6];
		const moving = ((buf[5] & 0b00000011) !== 0);

		return {
			battery: buf[1],
			firmware: buf[2] / 10.0,
			light: ((buf[4] & 0b00100000) !== 0),
			fault: ((buf[4] & 0b00001000) !== 0),
			solarPanel: ((buf[5] & 0b00001000) !== 0),
			calibrated: ((buf[5] & 0b00000100) !== 0),
			inMotion: moving,
			position: tilt,
			timers: buf[7],
			version: 2,
		};
	}

	_parseServiceDataForWaterLeak(buf, man)
	{
		if (buf.length !== 3 || !man || man.length < 11)
		{
			return null;
		}

		const byte2 = buf.readUInt8(2);
		const battery = (byte2 & 0b01111111); // %

		const state = man.readUInt8(10);

		const data = {
			model: '&',
			modelName: 'WoWaterLeak',
			status: (state & 1) !== 0,
			battery,
		};

		return data;
	}

	_parseServiceDataForProMeter(buf, man)
	{
		if (!man || man.length < 12)
		{
			return null;
		}
		const byte2 = buf.readUInt8(2);

		const byte10 = man.readUInt8(10);
		const byte11 = man.readUInt8(11);
		const byte12 = man.readUInt8(12);

		const tempSign = (byte11 & 0b10000000) ? 1 : -1;
		const tempC = tempSign * ((byte11 & 0b01111111) + ((byte10 & 0b01111111) / 10));
		let tempF = ((tempC * 9) / 5) + 32;
		tempF = Math.round(tempF * 10) / 10;

		const data = {
			model: '4',
			modelName: 'MeterPro',
			temperature:
			{
				c: tempC,
				f: tempF,
			},
			fahrenheit: !!((byte12 & 0b10000000)),
			humidity: (byte12 & 0b01111111),
			battery: (byte2 & 0b01111111),
		};

		return data;
	}

	_parseServiceDataForCO2Meter(buf, man)
	{
		if (!man || man.length < 16)
		{
			return null;
		}
		const byte2 = buf.readUInt8(2);

		const byte10 = man.readUInt8(10);
		const byte11 = man.readUInt8(11);
		const byte12 = man.readUInt8(12);

		const byte15 = man.readUInt8(15);
		const byte16 = man.readUInt8(16);

		const tempSign = (byte11 & 0b10000000) ? 1 : -1;
		const tempC = tempSign * ((byte11 & 0b01111111) + ((byte10 & 0b01111111) / 10));
		let tempF = ((tempC * 9) / 5) + 32;
		tempF = Math.round(tempF * 10) / 10;

		const data = {
			model: '5',
			modelName: 'MeterPro(CO2)',
			temperature:
			{
				c: tempC,
				f: tempF,
			},
			fahrenheit: !!((byte12 & 0b10000000)),
			humidity: (byte12 & 0b01111111),
			battery: (byte2 & 0b01111111),
			co2: (byte15 * 256) + byte16,
		};

		return data;
	}

	_parseServiceDataForPlug(buf, man)
	{
		if (!man || man.length < 14)
		{
			return null;
		}

		const byte9 = man.readUInt8(9);
		const byte11 = man.readUInt8(11);
		const byte12 = man.readUInt8(12);
		const byte13 = man.readUInt8(13);

		const state = (byte9 & 0b10000000) !== 0; // ON or OFF
		const wifiRSSI = byte11; // Wi-Fi signal strength in dBm (0-255)
		const overload = (byte12 & 0b10000000) !== 0; // Whether the overload protection is activated
		const power = ((byte12 & 0b01111111) * 256) + byte13; // Current power consumption in watts (0-32767)

		const data = {
			model: '?',
			modelName: 'Plug',
			state,
			wifiRSSI,
			overload,
			power,
		};

		return data;
	}

	_parseServiceDataForWoRollerblind(buf)
	{
		if (buf.length < 4)
		{
			return null;
		}
		const byte1 = buf.readUInt8(1);
		const byte2 = buf.readUInt8(2);
		const byte3 = buf.readUInt8(3);

		const calibration = byte1 & 0b01000000; // Whether the calibration is completed
		const battery = (byte2 & 0b01111111); // %
		const currPosition = (byte3 & 0b01111111); // current position %

		const data = {
			model: "'",
			modelName: 'WoRollerBlind',
			calibration: !!calibration,
			battery,
			position: currPosition,
		};

		return data;
	}

	_parseServiceDataForPresenceMM(buf, man)
	{
		if (!man || man.length < 12) return null;
		// decode manufacturer payload AFTER the 2-byte company id (0x0969 => 69 09)
		const p = man.subarray(2); // Buffer slice, 12 bytes

		// let logData = '\r\n';
		// logData += p.toString('hex').match(/.{1,2}/g).join(' ');

		// {
		// 	if (!this.homey.app.detectedDevices)
		// 	{
		// 		this.homey.app.detectedDevices = '';
		// 	}
		// 	this.homey.app.detectedDevices += logData;
		// 	this.homey.api.realtime('com.switchbot.detectedDevicesUpdated', { devices: this.homey.app.detectedDevices }).catch(this.error);
		// }

		const uuidBytes = p.subarray(0, 6);
		const uuid = [...uuidBytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

		const seq_number = p.readUInt8(6);

		const flags = p.readUInt8(7);
		const adaptive_state = (flags & 0x80) !== 0;
		const presence = (flags & 0x40) !== 0;

		const battery = this.batteryBucketToPercent(((flags >> 2) & 0x03)); // 0..3

		const duration = (p.readUInt8(8) << 8) | p.readUInt8(9);
		const trigger_flag = p.readUInt8(10);

		const status = p.readUInt8(11);
		const led_state = (status & 0x80) !== 0;
		const light_level = status & 0x0F; // 0..31 raw bucket

		return {
			model: 'Presence',
			modelName: 'Presence(mm)',
			uuid,
			seq_number,
			adaptive_state,
			presence,
			battery,
			duration,
			trigger_flag,
			led_state,
			light_level,
		};
	}

	batteryBucketToPercent(bucket)
	{
		// bucket is 0..3
		switch (bucket)
		{
			case 0: return 10; // very low / almost empty
			case 1: return 35; // low
			case 2: return 65; // medium
			case 3: return 100; // high / full
			default: return 0;
		}
	}

}
module.exports = BLEDriver;
