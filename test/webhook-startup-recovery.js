'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const appModule = { exports: {} };
const Homey = { env: { WEBHOOK_URL: 'https://example.test/webhook' } };
function OAuth2App() {}
function DependencyStub() {}

vm.runInNewContext(source, {
	module: appModule,
	exports: appModule.exports,
	process,
	console,
	setTimeout,
	clearTimeout,
	Buffer,
	__dirname: path.join(__dirname, '..'),
	require: (name) =>
	{
		if (name === 'homey') return Homey;
		if (name === 'homey-oauth2app') return { OAuth2App };
		if (name === 'nodemailer') return {};
		if (name === './lib/hub_interface' || name === './lib/ble_hub_interface' || name === './lib/SwitchBotOAuth2Client') return DependencyStub;
		if (name === 'fs') return fs;
		if (name === 'path') return path;
		if (name === 'tls') return tls;
		throw new Error(`Unexpected dependency: ${name}`);
	},
});

const MyApp = appModule.exports;

async function run()
{
	let setCalls = 0;
	let deleteCalls = 0;
	const client = {
		getWebhook: async () => ({ statusCode: 100, body: { urls: [Homey.env.WEBHOOK_URL] } }),
		deleteWebhook: async () =>
		{
			deleteCalls++;
			return { statusCode: 100 };
		},
		setWebhook: async () =>
		{
			setCalls++;
			return { statusCode: 100 };
		},
	};
	const cloudRegistration = Object.create(MyApp.prototype);
	cloudRegistration.getFirstSavedOAuth2Client = () => client;
	cloudRegistration.homey = { app: { updateLog: () => {} } };
	cloudRegistration.openToken = null;
	cloudRegistration.openSecret = null;

	assert.equal(await cloudRegistration.ensureSwitchBotWebhook(true), true);
	assert.equal(deleteCalls, 1);
	assert.equal(setCalls, 1);
	assert.equal(await cloudRegistration.ensureSwitchBotWebhook(false), true);
	assert.equal(setCalls, 1);

	const duplicateClient = {
		getWebhook: async () => ({ statusCode: 100, body: { urls: [] } }),
		setWebhook: async () => ({ statusCode: 190, message: 'webhook is exist' }),
	};
	cloudRegistration.getFirstSavedOAuth2Client = () => duplicateClient;
	assert.equal(await cloudRegistration.ensureSwitchBotWebhook(false), true);

	let messageHandler;
	const webhook = {
		on: (event, handler) =>
		{
			assert.equal(event, 'message');
			messageHandler = handler;
		},
		unregister: async () => {},
	};
	const timers = [];
	const clearedTimers = [];
	const receiver = Object.create(MyApp.prototype);
	receiver.devicesMACs = ['112233445566'];
	receiver.webhookRetryCount = 0;
	receiver.homeyWebhook = null;
	receiver.homeyWebhookRegTimerID = null;
	receiver.homeyWebhookConfirmTimerID = null;
	receiver.homeyWebhookMessageReceived = false;
	receiver.homeyWebhookSilentRefreshes = 0;
	receiver.updateLog = () => {};
	receiver.processWebhookMessage = async () => {};
	receiver.homey = {
		app: { varToString: JSON.stringify },
		cloud: { createWebhook: async () => webhook },
		setTimeout: (callback, delay) =>
		{
			timers.push({ callback, delay, id: timers.length + 1 });
			return timers.length;
		},
		clearTimeout: (id) => clearedTimers.push(id),
	};

	await receiver.doWebhookReg();
	assert.equal(receiver.homeyWebhookSilentRefreshes, 1);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].delay, 60000);

	await messageHandler({ body: { context: { deviceMac: '112233445566' } } });
	assert.equal(receiver.homeyWebhookMessageReceived, true);
	assert.equal(receiver.homeyWebhookSilentRefreshes, 0);
	assert.deepEqual(clearedTimers, [1]);
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
