'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createCipheriv } = require('crypto');
const encryption = require('../lib/switchbot_ble_encryption');

const driverModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../drivers/curtains_ble/device.js'), 'utf8'), {
	module: driverModule,
	Buffer,
	Error,
	require: (name) =>
	{
		if (name === 'homey') return { Device: class {} };
		if (name === '../../lib/switchbot_ble_encryption') return encryption;
		throw new Error(`Unexpected dependency: ${name}`);
	},
});
const CurtainsBLEDevice = driverModule.exports;

async function testCommand(encrypted, tamper = false, relay = false)
{
	const device = new CurtainsBLEDevice();
	const logs = [];
	const writes = [];
	const key = { keyId: '3a', encryptionKey: '11223344556677889900112233445566' };
	let notify;
	let keyRequests = 0;
	const command = [0x57, 0x0f, 0x45, 0x01, 0x05, 0xff, 50];
	const writeCharacteristic = {
		write: async (frame) =>
		{
			writes.push(Buffer.from(frame));
			if (encrypted && writes.length % 2 === 1)
			{
				notify(Buffer.from('0100010011223344556677889900112200000000', 'hex'));
			}
			else if (encrypted)
			{
				const cipher = createCipheriv('aes-128-gcm', Buffer.from(key.encryptionKey, 'hex'), Buffer.from('112233445566778899001122', 'hex'));
				const payload = Buffer.concat([cipher.update(Buffer.from([0, 0])), cipher.final()]);
				const reply = Buffer.concat([Buffer.from([1, 0]), cipher.getAuthTag().subarray(0, 2), payload]);
				if (tamper) reply[2] ^= 1;
				notify(reply);
			}
			else notify(Buffer.from([0x01, 0, 0, 0]));
		},
	};
	const peripheral = {
		getService: async () => ({
			getCharacteristic: async (id) => (id.startsWith('cba20002') ? writeCharacteristic
				: { subscribeToNotifications: async (callback) => { notify = callback; } }),
		}),
		disconnect: async () => {},
	};
	device.getName = () => 'test-curtain';
	device.getData = () => ({ id: 'test-id', address: 'test-address', modelName: encrypted ? 'WoCurtain4' : 'WoCurtain' });
	device.setCapabilityValue = async () => {};
	device.homey = {
		version: '12',
		setTimeout,
		clearTimeout,
		ble: { find: async () => ({ connect: async () => peripheral }) },
		app: {
			bleBusy: false,
			BLEHub: {
				sendBLEHubCommand: async () => { assert.fail('Unexpected unencrypted ESP32 command'); },
				...(relay ? { sendEncryptedBLEHubCommand: async (address, bytes, relayKey, statuses) =>
				{
					assert.equal(address, 'test-address');
					assert.equal(Buffer.from(bytes).toString('hex'), Buffer.from(command).toString('hex'));
					assert.equal(relayKey.keyId, key.keyId);
					assert.equal(statuses.join(','), '1,6,14');
					return true;
				} } : {}),
			},
			Delay: async () => {},
			varToString: (value) => JSON.stringify(value),
			updateLog: (message, level, source) =>
			{
				assert.equal(typeof level, 'number');
				assert.equal(source, relay && message.startsWith('Command complete') ? 'esp32' : 'ble');
				if (level <= 2) logs.push(message);
			},
			getBLECommunicationKey: async () => { keyRequests++; return key; },
			clearBLECommunicationKey: () => {},
		},
	};
	if (!encrypted) device.homey.app.BLEHub = null;
	if (tamper)
	{
		await assert.rejects(device.runToPos(50), /response authentication failed/);
		assert.ok(!logs.some((message) => message.startsWith('Curtain 4 encrypted command accepted')));
		assert.ok(!logs.includes('Command complete for test-curtain'));
		return;
	}
	await device.runToPos(50);
	assert.ok(logs.includes('COMMAND: Setting curtain to:50'));
	assert.ok(logs.includes('Command complete for test-curtain'));
	if (relay)
	{
		assert.equal(keyRequests, 1);
		assert.equal(writes.length, 0, 'ESP32 success must not send a local command');
		assert.equal(device.sendingCommand, false);
		return;
	}
	if (encrypted)
	{
		assert.equal(keyRequests, 1);
		assert.equal(writes.length, 2);
		assert.equal(writes[0].toString('hex'), encryption.buildSessionRequest(key.keyId).toString('hex'));
		assert.notDeepEqual(writes[1], Buffer.from(command));
		assert.ok(logs.includes('Sending encrypted GCM command via Homey BLE for test-curtain'));
		assert.ok(logs.some((message) => message.startsWith('Curtain 4 encrypted command accepted')));
		assert.ok(logs.some((message) => message.includes('2-byte GCM response tag verified')));
		assert.ok(!logs.some((message) => message.includes('Writing unencrypted')));
		assert.ok(!logs.join('\n').includes(key.encryptionKey));
	}
	else
	{
		assert.equal(keyRequests, 0);
		assert.deepEqual(writes, [Buffer.from(command)]);
		assert.ok(logs.includes('Writing unencrypted data to test-curtain'));
		assert.ok(!logs.some((message) => message.includes('Sending encrypted')));
	}
}

async function run()
{
	await testCommand(true);
	await testCommand(false);
	await testCommand(true, true);
	await testCommand(true, false, true);
	process.stdout.write('PASS Curtain BLE command logging at Basic Information\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
