'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createCipheriv, createDecipheriv } = require('crypto');
const encryption = require('../lib/switchbot_ble_encryption');

function load(file, dependencies)
{
	const module = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), {
		module,
		Buffer,
		Error,
		require: (name) =>
		{
			if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name];
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return module.exports;
}

class HomeyBase {}

const BLEDriver = load('../drivers/ble_driver.js', { homey: { Driver: HomeyBase } });
const LockDriver = load('../lib/lock_ble_driver.js', { '../drivers/ble_driver': BLEDriver });
const LockDevice = load('../lib/lock_ble_device.js', {
	homey: { Device: HomeyBase },
	'./switchbot_ble_encryption': encryption,
});
const MODELS = [
	{ id: 'lock_ble', model: 'o', name: 'WoLock', service: '6f005a', classic: true, prefix: '0f4e010110' },
	{ id: 'lock_pro_ble', model: '$', name: 'WoLockPro', service: '24005a', prefix: '0f4e01010001' },
	{ id: 'lock_ultra_ble', model: 'LockUltra', name: 'WoLockUltra', service: '00205a0010a5b8', prefix: '0f4e01010001' },
	{ id: 'lock_ultra_max_ble', model: 'LockUltraMax', name: 'WoLockUltraMax', service: '00804701119fb8', prefix: '0f4e01010000' },
	{ id: 'lock_ultra_max_ble', model: 'LockUltraMax', name: 'WoLockUltraMax', service: '008064001272a8', prefix: '0f4e01010000' },
	{ id: 'lock_vision_pro_ble', model: 'LockVisionPro', name: 'WoLockVisionPro', service: '00205a00116909', prefix: '0f4e01010001' },
];

function advertisement(model, status = 0, calibrated = true)
{
	const payload = Buffer.alloc(model.classic ? 9 : 12);
	Buffer.from('aabbccddeeff', 'hex').copy(payload);
	payload[6] = 17;
	payload[7] = (calibrated ? 0x80 : 0) | (status << (model.classic ? 4 : 3));
	if (model.classic) payload[7] |= 4;
	else
	{
		payload[8] = 16;
		payload[9] = 82;
	}
	return {
		id: 'aa-bb',
		uuid: 'homey-peripheral-id',
		address: 'aa:bb:cc:dd:ee:ff',
		rssi: -50,
		serviceData: [{ uuid: 'fd3d', data: Buffer.from(model.service, 'hex') }],
		manufacturerData: Buffer.concat([Buffer.from('6909', 'hex'), payload]),
	};
}

function parserFixture()
{
	const parser = new BLEDriver();
	parser.homey = { app: { updateLog: () => {} } };
	return parser;
}

function deviceFixture(model, mode = 'gcm', behavior = 'ok', status = 1)
{
	const device = new LockDevice();
	const values = {};
	const writes = [];
	const logs = [];
	const capabilities = new Set(['lock', 'unlock']);
	const listeners = {};
	let disconnected = 0;
	let resumed = 0;
	let notify;
	let timerCount = 0;
	const key = { keyId: '3a', encryptionKey: '11223344556677889900112233445566' };
	const iv = Buffer.from(mode === 'gcm' ? '112233445566778899001122' : '00112233445566778899aabbccddeeff', 'hex');
	device.getData = () => ({ id: 'homey-peripheral-id', address: 'aa:bb:cc:dd:ee:ff', modelName: model.name });
	device.getName = () => 'test-lock';
	device.setCapabilityValue = async (capability, value) => { values[capability] = value; };
	device.setWarning = async (warning) => { values.warning = warning; };
	device.unsetWarning = async () => { values.warning = null; };
	device.setAvailable = async () => {};
	device.hasCapability = (capability) => capabilities.has(capability);
	device.addCapability = async (capability) => { capabilities.add(capability); };
	device.registerCapabilityListener = (capability, listener) => { listeners[capability] = listener; };
	const peripheral = {
		disconnect: async () => { disconnected++; },
		getService: async () => ({
			getCharacteristic: async (id) => (id.startsWith('cba20003')
				? { subscribeToNotifications: async (callback) => { notify = callback; } }
				: { write: async (frame) =>
				{
					writes.push(Buffer.from(frame));
					if (writes.length === 1)
					{
						notify(Buffer.concat([Buffer.from([1, 0, mode === 'gcm' ? 1 : 0, 0]), iv, mode === 'gcm' ? Buffer.alloc(4) : Buffer.alloc(0)]));
						return;
					}
					if (behavior === 'write-failure') throw new Error('write failed');
					notify(Buffer.from([0x0f, 0, 0, 0, 1]));
					if (behavior === 'timeout') return;
					const cipher = createCipheriv(mode === 'gcm' ? 'aes-128-gcm' : 'aes-128-ctr', Buffer.from(key.encryptionKey, 'hex'), iv);
					const ciphertext = Buffer.concat([cipher.update(Buffer.from([0, 0])), cipher.final()]);
					const tag = mode === 'gcm' ? cipher.getAuthTag().subarray(0, 2) : iv.subarray(0, 2);
					const reply = Buffer.concat([Buffer.from([status, 0]), tag, ciphertext]);
					if (behavior === 'tamper') reply[2] ^= 1;
					notify(reply);
				} }),
		}),
	};
	device.homey = {
		app: {
			bleBusy: false,
			BLEHub: { sendBLEHubCommand: () => assert.fail('Locks must not use ESP32') },
			getBLECommunicationKey: async () => key,
			pauseBLEAdvertisementSubscriptions: async () => ['monitor'],
			resumeBLEAdvertisementSubscriptions: async (ids) => { assert.equal(ids[0], 'monitor'); resumed++; },
			Delay: async () => {},
			registerBLEPolling: () => {},
			updateLog: (message, level, source) =>
			{
				assert.equal(typeof level, 'number');
				assert.equal(source, 'ble');
				logs.push(message);
			},
		},
		ble: { find: async (id) =>
		{
			assert.equal(id, 'homey-peripheral-id');
			return { connect: async () => peripheral };
		} },
		setTimeout: (callback) =>
		{
			timerCount++;
			return setTimeout(callback, behavior === 'timeout' && timerCount === 2 ? 5 : 5000);
		},
		clearTimeout,
	};
	device.driver = parserFixture();
	return { device, values, writes, logs, capabilities, listeners, key, iv, disconnected: () => disconnected, resumed: () => resumed };
}

async function run()
{
	const parser = parserFixture();
	for (const model of MODELS)
	{
		const raw = advertisement(model);
		const parsed = parser.parse(raw);
		assert.equal(parsed.serviceData.model, model.model);
		assert.equal(parsed.serviceData.modelName, model.name);
		assert.equal(parsed.serviceData.lockStatus, 0);
		assert.equal(parsed.serviceData.doorOpen, true);
		assert.equal(parsed.serviceData.battery, model.classic ? 90 : 82);
		assert.equal(parsed.id, 'homey-peripheral-id');
		const pairingService = Buffer.from(raw.serviceData[0].data);
		pairingService[0] = 1;
		if (model.classic) pairingService[0] = 0x4f;
		else if (model.id === 'lock_pro_ble') pairingService[0] = 0x04;
		raw.serviceData[0].data = pairingService;
		assert.equal(parser.parse(raw).serviceData.modelName, model.name, 'pairing codes identify the same model');
		raw.manufacturerData = raw.manufacturerData.subarray(0, -1);
		assert.equal(parser.parse(raw), null, 'short manufacturer payloads must not invent lock state');
		const driver = new LockDriver();
		driver.id = model.id;
		driver.homey = { app: { getBLEAccountOAuthStatus: async () => ({ hasBLEOAuthSession: true }) } };
		driver.getBLEDevices = async (type, hubs) =>
		{
			assert.equal(type, model.model);
			assert.notEqual(hubs, false, 'ESP32 discovery must be included');
			return [{ data: { modelName: model.name } }];
		};
		assert.equal((await driver.onPairListDevices())[0].data.modelName, model.name);
		driver.homey.app.getBLEAccountOAuthStatus = async () => ({ hasBLEOAuthSession: false });
		await assert.rejects(driver.onPairListDevices(), /Log in/);
		for (const mode of ['gcm', 'ctr'])
		{
			for (const action of ['lock', 'unlock', 'deadbolt'])
			{
				const fixture = deviceFixture(model, mode);
				await fixture.device.onInit();
				assert.ok(fixture.capabilities.has('deadbolt'), 'existing paired devices gain the capability');
				await fixture.listeners[action]();
				assert.equal(fixture.writes.length, 2, 'one session and one physical command; no retry');
				const counter = mode === 'gcm' ? Buffer.concat([fixture.iv, Buffer.from([0, 0, 0, 2])]) : fixture.iv;
				const decipher = createDecipheriv('aes-128-ctr', Buffer.from(fixture.key.encryptionKey, 'hex'), counter);
				const command = Buffer.concat([decipher.update(fixture.writes[1].subarray(4)), decipher.final()]);
				const prefix = action === 'deadbolt' && !model.classic ? '0f4e01010000' : model.prefix;
				assert.equal(command.toString('hex'), `${prefix}${{ lock: '00', unlock: '80', deadbolt: 'a0' }[action]}`);
				assert.equal(fixture.values.locked, undefined, 'acknowledgement must not invent final lock state');
				assert.equal(fixture.disconnected(), 1);
				assert.equal(fixture.resumed(), 1);
				assert.equal(fixture.device.homey.app.bleBusy, false);
				assert.equal(fixture.device.sendingCommand, false);
				assert.ok(fixture.logs.some((message) => message.includes('Lock command accepted')));
				assert.ok(!fixture.logs.join('\n').includes(fixture.key.encryptionKey));
			}
		}
		const stateFixture = deviceFixture(model);
		for (const state of [0, 1, 2, 3, 4, 5, 6, 7])
		{
			await stateFixture.device.syncBLEEvents([parser.parse(advertisement(model, state))]);
			let expectedLocked = null;
			if (state === 0) expectedLocked = true;
			else if ([1, 6, 7].includes(state)) expectedLocked = false;
			assert.equal(stateFixture.values.locked, expectedLocked);
			assert.equal(stateFixture.values.alarm_generic, state === 4 || state === 5);
		}
		await stateFixture.device.updateAdvertisement(parser.parse(advertisement(model, 0, false)));
		assert.equal(stateFixture.values.locked, null);
		assert.equal(stateFixture.values.locked_status, 'Not calibrated');
		if (!model.classic)
		{
			await stateFixture.device.updateAdvertisement(parser.parse(advertisement(model, 0)));
			await assert.rejects(stateFixture.device.updateAdvertisement(parser.parse(advertisement(model, 8))), /Unknown BLE lock status/);
			assert.equal(stateFixture.values.locked, null, 'unknown state must invalidate the previous secure locked state');
		}
	}
	for (const [behavior, status, error] of [['tamper', 1, /authentication failed/], ['timeout', 1, /timeout/], ['write-failure', 1, /write failed/], ['ok', 0x0e, /rejected/]])
	{
		const fixture = deviceFixture(MODELS[2], 'gcm', behavior, status);
		await assert.rejects(fixture.device.onCapabilityUnlock(), error);
		assert.equal(fixture.writes.length, 2);
		assert.equal(fixture.disconnected(), 1);
		assert.equal(fixture.resumed(), 1);
		assert.equal(fixture.device.sendingCommand, false);
		assert.equal(fixture.device.homey.app.bleBusy, false);
		assert.ok(!fixture.logs.some((message) => message.includes('Lock command accepted')));
	}
	const lowBattery = deviceFixture(MODELS[0], 'ctr', 'ok', 6);
	await lowBattery.device.onCapabilityLock();
	const existingCapability = deviceFixture(MODELS[3]);
	existingCapability.capabilities.add('deadbolt');
	existingCapability.device.addCapability = async () => { assert.fail('Existing deadbolt capability must not be added again'); };
	await existingCapability.device.onInit();
	assert.equal(typeof existingCapability.listeners.deadbolt, 'function');
	const unknownModel = deviceFixture({ name: 'Unknown' });
	await assert.rejects(unknownModel.device.onCapabilityDeadbolt(), /Unsupported BLE lock model/);
	assert.equal(unknownModel.writes.length, 0);
	const preference = deviceFixture(MODELS[3]);
	await preference.device.onInit();
	const preferredEvent = parser.parse(advertisement(MODELS[3]));
	preferredEvent.hubMAC = 'preferred';
	await preference.device.syncBLEEvents([preferredEvent]);
	let preferredDirectly;
	preference.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async (address, command, key, statuses, hub, direct) =>
	{
		assert.equal(hub, 'preferred');
		preferredDirectly = direct;
		return true;
	};
	await preference.device.onCapabilityUnlock();
	assert.equal(preferredDirectly, true, 'recent hub sighting skips lookup');
	preference.device.bestHubSeenAt = Date.now() - 120001;
	await preference.device.onCapabilityUnlock();
	assert.equal(preferredDirectly, false, 'stale hub sighting requires lookup');
	preference.device.homey.app.BLEHub.getBLEHubDevice = async () => preferredEvent;
	preference.device.homey.app.markBLEPollServiceData = () => {};
	await preference.device.getDeviceValues();
	await preference.device.onCapabilityUnlock();
	assert.equal(preferredDirectly, false, 'a polled hub cache entry must not refresh sighting age');
	const alternateEvent = { ...preferredEvent, hubMAC: 'alternate', rssi: -80 };
	await preference.device.syncBLEEvents([alternateEvent]);
	assert.equal(preference.device.bestHub, 'alternate', 'a new sighting replaces a stale stronger hub');
	const esp32 = deviceFixture(MODELS[0]);
	let relayCalls = 0;
	esp32.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async (address, command, key, statuses) =>
	{
		relayCalls++;
		assert.equal(address, 'aa:bb:cc:dd:ee:ff');
		assert.equal(command.toString('hex'), '570f4e01011080');
		assert.equal(key.keyId, '3a');
		assert.equal(statuses.join(','), '1,6');
		return true;
	};
	await esp32.device.onCapabilityUnlock();
	assert.equal(relayCalls, 1);
	assert.equal(esp32.writes.length, 0, 'ESP32 success must not also send via Homey BLE');
	const maxRelay = deviceFixture(MODELS[3]);
	maxRelay.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async (address, command) =>
	{
		assert.equal(command.toString('hex'), '570f4e0101000080');
		return true;
	};
	await maxRelay.device.onCapabilityUnlock();
	assert.equal(maxRelay.writes.length, 0, 'Ultra Max relay must not also send via Homey BLE');
	maxRelay.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async (address, command) =>
	{
		assert.equal(command.toString('hex'), '570f4e01010000a0');
		return true;
	};
	await maxRelay.device.onCapabilityDeadbolt();
	assert.equal(maxRelay.writes.length, 0, 'Deadbolt relay must not also send via Homey BLE');
	maxRelay.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async () => { throw new Error('ESP32 command response lost'); };
	await assert.rejects(maxRelay.device.onCapabilityDeadbolt(), /response lost/);
	assert.equal(maxRelay.writes.length, 0, 'uncertain Deadbolt relay must not be retried locally');
	esp32.device.homey.app.BLEHub.sendEncryptedBLEHubCommand = async () => { throw new Error('ESP32 command response lost'); };
	await assert.rejects(esp32.device.onCapabilityUnlock(), /response lost/);
	assert.equal(esp32.writes.length, 0, 'uncertain ESP32 command must not be retried locally');
	const busy = deviceFixture(MODELS[0]);
	busy.device.homey.app.bleBusy = true;
	await assert.rejects(busy.device.onCapabilityLock(), /radio is busy/);
	assert.equal(busy.device.homey.app.bleBusy, true, 'must not release another operation radio lock');
	assert.equal(busy.device.sendingCommand, false);
	assert.equal(busy.writes.length, 0);
	const unknown = advertisement(MODELS[2]);
	unknown.serviceData[0].data[6] = 0xff;
	assert.equal(parser.parse(unknown), null, 'unknown extended product IDs must not become locks');
	const fd3dSixByte = advertisement(MODELS[3]);
	fd3dSixByte.serviceData[0].data = Buffer.from([0x00, 0x00, 0x00, 0x11, 0x9f, 0xb8]);
	assert.equal(parser.parse(fd3dSixByte).serviceData.modelName, 'WoLockUltraMax', 'six-byte FD3D product data must identify Ultra Max');
	const fd3dWithTrailingByte = advertisement(MODELS[3]);
	fd3dWithTrailingByte.serviceData[0].data = Buffer.from([0x00, 0x11, 0x9f, 0xb8, 0x01]);
	assert.equal(parser.parse(fd3dWithTrailingByte).serviceData.modelName, 'WoLockUltraMax', 'FD3D Ultra Max data with a trailing byte must remain identifiable');
	const wrongFd3dProduct = advertisement(MODELS[3]);
	wrongFd3dProduct.serviceData[0].data = Buffer.from([0x00, 0x00, 0x00, 0x12, 0x9f, 0xb8]);
	assert.equal(parser.parse(wrongFd3dProduct), null, 'missing or unknown FD3D product data must not become locks');
	process.stdout.write('PASS Lock BLE discovery, status and encrypted commands\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
