'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const vm = require('vm');

class OAuth2Client
{
	setMaxListeners() {}

	async post()
	{
		return { statusCode: 100, body: {} };
	}

	async onBuildRequest(request)
	{
		return { url: `https://api.switch-bot.com/v1.1${request.path}`, opts: { method: request.method, headers: request.headers } };
	}

	async onHandleResponse({ response })
	{
		return response.result;
	}

	async onHandleResult({ result })
	{
		return result;
	}
}

function fixture(result, httpStatus = 200, clock = Date, fetchImpl)
{
	const module = { exports: {} };
	const calls = [];
	vm.runInNewContext(fs.readFileSync('lib\\SwitchBotOAuth2Client.js', 'utf8'), {
		module,
		Date: clock,
		fetch: async (url, options) =>
		{
			calls.push({ url, options });
			if (fetchImpl)
			{
				return fetchImpl(url, options);
			}
			return { status: httpStatus, ok: httpStatus < 400, json: async () => result };
		},
		require: (name) =>
		{
			if (name === 'homey') return { env: { USER_AGENT_HEADER: 'test-agent' } };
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

	const timeout = fixture({}, 200, Date, () => new Promise(() => {}));
	let timeoutCallback;
	timeout.client.homey = {
		setTimeout: (callback, delay) =>
		{
			assert.equal(delay, 15000);
			timeoutCallback = callback;
			return 1;
		},
		clearTimeout: () => {},
	};
	const timeoutRequest = timeout.client.getAccountRegion();
	timeoutCallback();
	await assert.rejects(timeoutRequest, /timed out after 15000ms at account\/account\/api\/v1\/user\/userinfo/);

	const success = fixture({ statusCode: 100, body: { communicationKey: { keyId: '3a', key: '11223344556677889900112233445566' } } });
	success.client.accountRegion = 'eu';
	const key = await success.client.getDeviceCommunicationKey('cf:df:0f:52:8f:4b');
	assert.equal(key.keyId, '3a');
	assert.equal(key.encryptionKey, '11223344556677889900112233445566');
	assert.equal(success.calls[0].options.headers.authorization, 'test-access-token');

	const latencyLogs = [];
	success.client.homey = { app: { updateLog: (message) => latencyLogs.push(message) } };
	await success.client.setDeviceData('test-device', { command: 'setPosition', parameter: '0,0,50', commandType: 'command' });
	assert.match(latencyLogs[latencyLogs.length - 1], /^OAuth2 command #1 completed for test-device after \d+ms$/);

	success.client.post = async () =>
	{
		throw new Error('network timeout');
	};
	await assert.rejects(success.client.setDeviceData('test-device', { command: 'setPosition', parameter: '0,0,50', commandType: 'command' }), /network timeout/);
	assert.match(latencyLogs[latencyLogs.length - 1], /^OAuth2 command #2 failed for test-device after \d+ms: network timeout$/);

	let now = 1000;
	const concurrent = fixture({}, 200, { now: () => now }).client;
	const concurrentLogs = [];
	const pending = [];
	concurrent.homey = {
		app: { updateLog: (message) => concurrentLogs.push(message), getAPICount: () => 0 },
		settings: { get: () => 2 },
	};
	concurrent.post = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
	const first = concurrent.setDeviceData('same-device', { command: 'first' });
	now = 1100;
	const second = concurrent.setDeviceData('same-device', { command: 'second' });
	now = 1200;
	pending[1].resolve({ statusCode: 100 });
	await second;
	now = 1500;
	pending[0].resolve({ statusCode: 100 });
	await first;
	assert.deepEqual(concurrentLogs, [
		'OAuth2 command #1 started for same-device',
		'OAuth2 command #2 started for same-device',
		'OAuth2 command #2 completed for same-device after 100ms',
		'OAuth2 command #1 completed for same-device after 500ms',
	]);

	const third = concurrent.setDeviceData('other-device', { command: 'third' });
	now = 1550;
	pending[2].reject(new Error('network timeout'));
	await assert.rejects(third, /network timeout/);
	assert.equal(concurrentLogs[concurrentLogs.length - 1], 'OAuth2 command #3 failed for other-device after 50ms: network timeout');

	const statusLogs = [];
	const statusRequests = [];
	let apiCalls = 0;
	const statusClient = fixture({}, 200, { now: () => now }).client;
	statusClient.homey = {
		app: {
			incrementApiCalls: () => { apiCalls++; },
			updateLog: (message, level, source) => statusLogs.push({ message, level, source }),
		},
	};
	statusClient.get = (request) => new Promise((resolve, reject) => statusRequests.push({ request, resolve, reject }));
	now = 2000;
	const firstStatus = statusClient.getDeviceData('same-device');
	now = 2100;
	const secondStatus = statusClient.getDeviceData('same-device');
	assert.equal(statusRequests[0].request.path, '/devices/same-device/status');
	const response = { statusCode: 100, body: { power: 'on' } };
	now = 2200;
	statusRequests[1].resolve(response);
	assert.equal(await secondStatus, response);
	now = 2500;
	statusRequests[0].resolve(response);
	assert.equal(await firstStatus, response);
	assert.deepEqual(statusLogs, [
		{ message: 'OAuth2 status #1 started for same-device', level: 2, source: 'hub' },
		{ message: 'OAuth2 status #2 started for same-device', level: 2, source: 'hub' },
		{ message: 'OAuth2 status #2 completed for same-device after 100ms', level: 2, source: 'hub' },
		{ message: 'OAuth2 status #1 completed for same-device after 500ms', level: 2, source: 'hub' },
	]);

	const failedStatus = statusClient.getDeviceData('other-device');
	now = 2550;
	statusRequests[2].reject(new Error('network timeout'));
	await assert.rejects(failedStatus, /network timeout/);
	assert.deepEqual(statusLogs[statusLogs.length - 1], {
		message: 'OAuth2 status #3 failed for other-device after 50ms: network timeout',
		level: 0,
		source: 'hub',
	});
	assert.equal(apiCalls, 3);

	const formatClient = fixture().client;
	const formatLogs = [];
	let logLevel = 2;
	let temporaryDiagnosticsActive = false;
	formatClient.homey = {
		app: {
			updateLog: (message, level, source) => formatLogs.push({ message, level, source }),
			isTemporaryDiagnosticsActive: () => temporaryDiagnosticsActive,
		},
		settings: { get: () => logLevel },
	};
	const built = await formatClient.onBuildRequest({ method: 'GET', path: '/devices/device-1/status' });
	assert.equal(built.url, 'https://api.switch-bot.com/v1.1/devices/device-1/status');
	assert.deepEqual(formatLogs.pop(), { message: '[req] GET https://api.switch-bot.com/v1.1/devices/device-1/status', level: 2, source: 'hub' });
	const body = { statusCode: 100, body: { deviceId: 'device-1', power: 'on' }, message: 'success' };
	const responseArgs = {
		response: { url: built.url, result: body },
		status: 200,
		headers: { get: () => '6132' },
	};
	assert.equal(await formatClient.onHandleResponse(responseArgs), body);
	assert.deepEqual(formatLogs.pop(), {
		message: '[res] OAuth2 device-1:\n  response 200:\n  x-ratelimit-remaining=6132',
		level: 2,
		source: 'hub',
	});

	logLevel = 3;
	await formatClient.onHandleResponse(responseArgs);
	assert.deepEqual(formatLogs.pop(), {
		message: `[res] OAuth2 device-1:\n  response 200:\n  x-ratelimit-remaining=6132\n  ${JSON.stringify(body)}`,
		level: 2,
		source: 'hub',
	});
	temporaryDiagnosticsActive = true;
	await formatClient.onHandleResponse(responseArgs);
	assert.equal(formatLogs.pop().message, '[res] OAuth2 device-1:\n  response 200:\n  x-ratelimit-remaining=6132');
	temporaryDiagnosticsActive = false;
	logLevel = 2;
	formatClient.homey.app.diagnosticLoggingEnabled = true;
	let captured;
	const previousUpdateLog = formatClient.homey.app.updateLog;
	formatClient.homey.app.updateLog = (...args) => { captured = args; };
	await formatClient.onHandleResponse(responseArgs);
	assert.equal(captured[0], '[res] OAuth2 device-1:\n  response 200:\n  x-ratelimit-remaining=6132');
	assert.equal(captured[4], `  ${JSON.stringify(body)}`);
	formatClient.homey.app.updateLog = previousUpdateLog;
	formatClient.homey.app.diagnosticLoggingEnabled = false;
	logLevel = 3;
	await formatClient.onHandleResponse({
		response: { result: undefined },
		status: 204,
		headers: {},
	});
	assert.equal(formatLogs.pop().message, '[res] OAuth2:\n  response 204:');

	const pendingResponses = [];
	const firstResponse = formatClient.onHandleResponse({
		response: { url: 'https://api.switch-bot.com/v1.1/devices/device-1/commands', result: new Promise((resolve) => pendingResponses.push(resolve)) },
		status: 200,
		headers: {},
	});
	const secondResponse = formatClient.onHandleResponse({
		response: { url: 'https://api.switch-bot.com/v1.1/devices/device-2/commands', result: new Promise((resolve) => pendingResponses.push(resolve)) },
		status: 200,
		headers: {},
	});
	pendingResponses[1]({ statusCode: 100 });
	await secondResponse;
	pendingResponses[0]({ statusCode: 100 });
	await firstResponse;
	assert.deepEqual(formatLogs.map((entry) => entry.message), [
		'[res] OAuth2 device-2:\n  response 200:\n  {"statusCode":100}',
		'[res] OAuth2 device-1:\n  response 200:\n  {"statusCode":100}',
	]);
	formatLogs.length = 0;
	formatClient.debug('[req]', 'Authorization: Bearer secret');
	formatClient.debug('[res]', { status: 200 });
	assert.equal(formatLogs.length, 0);

	await concurrent.onBuildRequest({ method: 'GET', path: '/first' });
	await concurrent.onBuildRequest({ method: 'GET', path: '/second' });
	await concurrent.onHandleResult({ result: { statusCode: 100 }, status: 200, headers: {} });
	assert.doesNotMatch(concurrentLogs[concurrentLogs.length - 1], /elapsed=/);
	process.stdout.write('PASS SwitchBot account API endpoint/error diagnostics and token redaction\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
