'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const vm = require('vm');

class OAuth2Client
{
	setMaxListeners() {}
}

function fixture(result, httpStatus = 200)
{
	const module = { exports: {} };
	const calls = [];
	vm.runInNewContext(fs.readFileSync('lib\\SwitchBotOAuth2Client.js', 'utf8'), {
		module,
		fetch: async (url, options) =>
		{
			calls.push({ url, options });
			return { status: httpStatus, ok: httpStatus < 400, json: async () => result };
		},
		require: (name) =>
		{
			if (name === 'homey') return {};
			if (name === 'homey-oauth2app') return { OAuth2Client, OAuth2Error: Error, OAuth2Token: OAuth2Client };
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	const SwitchBotOAuth2Client = module.exports;
	const client = new SwitchBotOAuth2Client({});
	client.getToken = () => ({ access_token: 'test-access-token', isRefreshable: () => false });
	return { client, calls };
}

async function run()
{
	const userFailure = fixture({
		statusCode: 190,
		message: 'The AttributeValue for a key attribute cannot contain an empty string value. Key: userID',
		body: { privateData: 'must-not-log' },
	});
	await assert.rejects(userFailure.client.getDeviceCommunicationKey('cf:df:0f:52:8f:4b'), (err) =>
	{
		assert.ok(err.message.includes('(200/190) at account/account/api/v1/user/userinfo'));
		assert.ok(err.message.includes('Key: userID'));
		assert.ok(!err.message.includes('must-not-log'));
		return true;
	});
	assert.equal(userFailure.calls.length, 1, 'a rejected user lookup must not request a device key');

	const keyFailure = fixture({ statusCode: 190, message: 'No key for device' });
	keyFailure.client.accountRegion = 'eu';
	await assert.rejects(keyFailure.client.getDeviceCommunicationKey('cf:df:0f:52:8f:4b'), /at wonderlabs\.eu\/wonder\/keys\/v1\/communicate: No key for device/);
	assert.equal(JSON.parse(keyFailure.calls[0].options.body).device_mac, 'CFDF0F528F4B');

	const echoedToken = fixture({ statusCode: 190, message: 'Rejected test-access-token\r\nPlease login again' });
	await assert.rejects(echoedToken.client.getAccountRegion(), (err) =>
	{
		assert.ok(err.message.includes('Rejected [redacted] Please login again'));
		assert.ok(!err.message.includes('test-access-token'));
		return true;
	});

	const noMessage = fixture({ statusCode: 190 });
	await assert.rejects(noMessage.client.getAccountRegion(), /failed \(200\/190\) at account\/account\/api\/v1\/user\/userinfo$/);

	const success = fixture({ statusCode: 100, body: { communicationKey: { keyId: '3a', key: '11223344556677889900112233445566' } } });
	success.client.accountRegion = 'eu';
	const key = await success.client.getDeviceCommunicationKey('cf:df:0f:52:8f:4b');
	assert.equal(key.keyId, '3a');
	assert.equal(key.encryptionKey, '11223344556677889900112233445566');
	assert.equal(success.calls[0].options.headers.authorization, 'test-access-token');
	process.stdout.write('PASS SwitchBot account API endpoint/error diagnostics and token redaction\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
