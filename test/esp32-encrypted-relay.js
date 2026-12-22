'use strict';

const assert = require('assert').strict;
const { createCipheriv, createDecipheriv } = require('crypto');
const http = require('http');
const BLEHubInterface = require('../lib/ble_hub_interface');

async function exercise(mode, behavior = 'ok')
{
	const hub = Object.create(BLEHubInterface.prototype);
	const writes = [];
	const logs = [];
	const address = 'aa:bb:cc:dd:ee:ff';
	const key = { keyId: '23', encryptionKey: '11223344556677889900112233445566' };
	const iv = Buffer.from(mode === 'gcm' ? '0123456789abcdef01234567' : '0123456789abcdef0123456789abcdef', 'hex');
	const command = Buffer.from('570f4e01011080', 'hex');
	let state = 'queued';
	let reply = [];
	let id = null;
	hub.homey = { app: { updateLog: (message) => logs.push(message), Delay: async () => {} } };
	hub.BLEHubs = [
		{ mac: 'weak', address: 'weak-ip', lastSeen: Date.now() },
		{ mac: 'strong', address: 'strong-ip', lastSeen: Date.now() },
	];
	hub.GetBLEHubURL = async (path, ip) => ({ address, rssi: ip === 'strong-ip' ? -40 : -80 });
	hub.relayRequest = async (ip, method, path, body) =>
	{
		assert.equal(ip, 'strong-ip', 'must use one hub with the strongest signal');
		if (method === 'GET')
		{
			assert.ok(path.endsWith(id));
			if (behavior === 'bad-status') return { state: 'complete', data: ['invalid'] };
			return { state, data: reply };
		}
		writes.push(JSON.parse(JSON.stringify(body)));
		assert.ok(!JSON.stringify(body).includes(key.encryptionKey), 'communication key must remain on Homey');
		if (body.action === 'start')
		{
			id = body.id;
			assert.match(id, /^[0-9a-f]{32}$/);
			assert.equal(Buffer.from(body.data).toString('hex'), `570000000f2103${key.keyId}`);
			state = 'session_ready';
			reply = Array.from(Buffer.concat([Buffer.from([1, 0, mode === 'gcm' ? 1 : 0, 0]), iv, mode === 'gcm' ? Buffer.alloc(4) : Buffer.alloc(0)]));
		}
		else if (body.action === 'command')
		{
			if (behavior === 'write-failure') throw new Error('network failure after send');
			assert.equal(body.id, id);
			const encrypted = Buffer.from(body.data);
			const counter = mode === 'gcm' ? Buffer.concat([iv, Buffer.from([0, 0, 0, 2])]) : iv;
			const decipher = createDecipheriv('aes-128-ctr', Buffer.from(key.encryptionKey, 'hex'), counter);
			assert.equal(Buffer.concat([decipher.update(encrypted.subarray(4)), decipher.final()]).toString('hex'), command.subarray(1).toString('hex'));
			const cipher = createCipheriv(mode === 'gcm' ? 'aes-128-gcm' : 'aes-128-ctr', Buffer.from(key.encryptionKey, 'hex'), iv);
			const encryptedReply = Buffer.concat([cipher.update(Buffer.from([0, 0])), cipher.final()]);
			const tag = mode === 'gcm' ? cipher.getAuthTag().subarray(0, 2) : iv.subarray(0, 2);
			const payload = Buffer.concat([Buffer.from([behavior === 'rejected' ? 0x0e : 1, 0]), tag, encryptedReply]);
			if (behavior === 'tamper') payload[2] ^= 1;
			reply = Array.from(payload);
			state = 'complete';
		}
		else assert.equal(body.action, 'close');
		return undefined;
	};
	if (behavior === 'tamper') await assert.rejects(hub.sendEncryptedBLEHubCommand(address, command, key, [1, 6]), /authentication failed/);
	else if (behavior === 'rejected') await assert.rejects(hub.sendEncryptedBLEHubCommand(address, command, key, [1, 6]), /rejected/);
	else if (behavior === 'write-failure') await assert.rejects(hub.sendEncryptedBLEHubCommand(address, command, key, [1, 6]), /network failure/);
	else if (behavior === 'bad-status') await assert.rejects(hub.sendEncryptedBLEHubCommand(address, command, key, [1, 6]), /Unexpected ESP32 encrypted relay state/);
	else assert.equal(await hub.sendEncryptedBLEHubCommand(address, command, key, [1, 6]), true);
	assert.equal(writes.filter((write) => write.action === 'command').length, behavior === 'bad-status' ? 0 : 1, 'never retry a physical command');
	assert.equal(writes[writes.length - 1].action, 'close');
	assert.ok(!logs.join('\n').includes(key.encryptionKey));
}

async function run()
{
	await exercise('gcm');
	await exercise('ctr');
	await exercise('gcm', 'tamper');
	await exercise('gcm', 'rejected');
	await exercise('gcm', 'write-failure');
	await exercise('gcm', 'bad-status');
	const hub = Object.create(BLEHubInterface.prototype);
	hub.BLEHubs = [];
	assert.equal(await hub.sendEncryptedBLEHubCommand('aa', [], {}, [1]), false);
	const server = http.createServer((request, response) =>
	{
		const chunks = [];
		request.on('data', (chunk) => chunks.push(chunk));
		request.on('end', () =>
		{
			if (request.method === 'POST')
			{
				assert.equal(request.headers['content-type'], 'application/json');
				assert.equal(JSON.parse(Buffer.concat(chunks).toString()).action, 'start');
				response.end('OK');
			}
			else if (request.url.includes('missing'))
			{
				response.writeHead(404);
				response.end('Not found');
			}
			else
			{
				response.setHeader('content-type', 'application/json');
				response.end('{"state":"session_ready","data":[1]}');
			}
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const originalRequest = http.request;
	http.request = (options, callback) => originalRequest({ ...options, port: server.address().port }, callback);
	try
	{
		await hub.relayRequest('127.0.0.1', 'POST', 'relay', { action: 'start' });
		const status = await hub.relayRequest('127.0.0.1', 'GET', 'relay/status?id=test');
		assert.equal(status.state, 'session_ready');
		await assert.rejects(hub.relayRequest('127.0.0.1', 'GET', 'relay/status?id=missing'), (err) => err.statusCode === 404);
	}
	finally
	{
		http.request = originalRequest;
		await new Promise((resolve) => server.close(resolve));
	}
	process.stdout.write('PASS ESP32 encrypted relay, authentication and no-retry behavior\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
