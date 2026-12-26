'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const DiagnosticLog = require('../lib/diagnostic_log');
const api = require('../api');

const appModule = { exports: {} };
const sentMail = [];
class Base {}
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), {
	module: appModule,
	Buffer,
	process: { env: {} },
	require: (name) =>
	{
		if (name === 'homey') return { env: {}, manifest: { version: 'test' } };
		if (name === 'homey-oauth2app') return { OAuth2App: Base };
		if (name === './lib/diagnostic_log') return DiagnosticLog;
		if (name === 'zlib') return zlib;
		if (name === 'nodemailer')
		{
			return { createTransport: () => ({
				sendMail: async (mail) => { sentMail.push(mail); return {}; },
			}) };
		}
		return {};
	},
});

async function run()
{
	const App = appModule.exports;
	const app = new App();
	const settings = { logLevel: 2, logSource: 'all', logFilterType: 'none' };
	const consoleErrors = [];
	const consoleLogs = [];
	app.homey = { settings: { get: (name) => settings[name] } };
	app.originalLog = (message) => consoleLogs.push(message);
	app.originalError = (message) => consoleErrors.push(message);
	app.updateLog('disabled');
	app.updateLog('error while disabled', 0);
	assert.equal(app.diagnosticLog, null);
	assert.deepEqual(consoleErrors, ['error while disabled']);

	app.diagnosticLoggingEnabled = true;
	app.diagnosticTransactionSequence = 0;
	app.openToken = 'test-secret-token';
	app.updateLog('Authorization: Bearer test-secret-token', 2, 'hub', false, '  {"power":"on"}');
	app.updateLog('{"authorization":"legacy-secret","access_token":"oauth-secret","url":"https://example.test/a?X-Amz-Signature=signed-secret"}', 3, 'hub');
	app.updateLog('BLE detail', 4, 'ble');
	app.updateLog('ESP32 event', 2, 'esp32');
	let snapshot = app.getDiagnosticLogSnapshot();
	assert.ok(!snapshot.log.includes('test-secret-token'));
	assert.ok(!snapshot.log.includes('"power"'));
	assert.ok(!snapshot.log.includes('BLE detail'));
	settings.logLevel = 4;
	settings.logSource = 'ble';
	snapshot = app.getDiagnosticLogSnapshot();
	assert.ok(snapshot.log.includes('BLE detail'));
	assert.ok(snapshot.log.includes('ESP32 event'));
	assert.ok(!snapshot.log.includes('Authorization'));
	settings.logSource = 'hub';
	settings.logLevel = 3;
	snapshot = app.getDiagnosticLogSnapshot();
	assert.ok(snapshot.log.includes('  {"power":"on"}'));
	assert.ok(!snapshot.log.includes('legacy-secret'));
	assert.ok(!snapshot.log.includes('oauth-secret'));
	assert.ok(!snapshot.log.includes('signed-secret'));
	app.updateLog('webhook information', 1, 'esp32');
	settings.logLevel = 4;
	settings.logSource = 'all';
	app.updateLog('webhook emitted at full', 1, 'esp32');
	assert.ok(consoleLogs.includes('webhook emitted at full'));
	assert.equal(app.getDiagnosticLogSnapshot().entries.length, app.diagnosticLog.getEntries().length);
	assert.ok(app.getDiagnosticLogSnapshot().log.includes('webhook information'));
	settings.logSource = 'hub';
	assert.ok(!app.getDiagnosticLogSnapshot().log.includes('webhook information'));
	settings.logSource = 'all';
	settings.logLevel = 2;
	assert.ok(!app.getDiagnosticLogSnapshot().log.includes('webhook information'));
	settings.logLevel = 0;
	settings.logSource = 'hub';
	settings.logFilterType = 'identifier';
	settings.logFilterValue = 'unknown';
	app.getLogFilterDevices = () => [{ identifier: 'device-1', homeyName: 'test-secret-token', aliases: ['device-1', 'test-secret-token'] }];
	const fullExport = app.getDiagnosticLogSnapshot(true);
	assert.ok(fullExport.log.includes('BLE detail'));
	assert.ok(fullExport.log.includes('ESP32 event'));
	assert.ok(fullExport.log.includes('webhook information'));
	assert.ok(fullExport.log.includes('"power":"on"'));
	assert.ok(!fullExport.log.includes('oauth-secret'));
	const sent = await api.SendInfoLog({ homey: { app }, body: { contact: ' @forum-user ', description: ' Control is delayed. ' } });
	assert.equal(sent.message, 'OK');
	assert.ok(sentMail[0].text.includes('Contact: @forum-user'));
	assert.ok(sentMail[0].text.includes('Control is delayed.'));
	assert.ok(!sentMail[0].text.includes(fullExport.log));
	assert.ok(sentMail[0].text.includes('switchbot-diagnostic-log.json.gz'));
	assert.equal(sentMail[0].cc, undefined);
	assert.equal(sentMail[0].attachments[0].filename, 'switchbot-diagnostic-log.json.gz');
	const attachmentText = zlib.gunzipSync(sentMail[0].attachments[0].content).toString('utf8');
	const attachment = JSON.parse(attachmentText);
	assert.equal(attachment.format, 'switchbot-diagnostic-log');
	assert.equal(attachment.email, '@forum-user');
	assert.equal(attachment.description, 'Control is delayed.');
	assert.deepEqual(attachment.entries, app.diagnosticLog.getEntries());
	assert.equal(attachment.devices[0].homeyName, '***');
	assert.ok(attachment.entries.some((entry) => entry.source === 'ble' && entry.level === 4));
	assert.ok(attachment.entries.some((entry) => entry.detail && entry.detail.includes('"power":"on"')));
	assert.ok(!attachmentText.includes('oauth-secret'));
	await assert.rejects(api.SendInfoLog({ homey: { app }, body: { contact: ' ', description: 'issue' } }), /Provide contact/);
	const { sendLog } = app;
	app.sendLog = async () => ({ message: null, error: new Error('mail failure') });
	await assert.rejects(api.SendInfoLog({ homey: { app }, body: { contact: '@forum-user', description: 'issue' } }), /Unable to send.*mail failure/);
	app.sendLog = async () => ({ message: null, error: new Error('552 message file too big: test-secret-token') });
	await assert.rejects(api.SendInfoLog({ homey: { app }, body: { contact: '@forum-user', description: 'issue' } }), (error) => {
		assert.ok(error.message.includes('552 message file too big'));
		assert.ok(!error.message.includes('test-secret-token'));
		return true;
	});
	app.sendLog = sendLog;
	settings.logFilterType = 'none';
	settings.logLevel = 3;

	const pending = [];
	const first = app.withLogTransaction('first', async () => {
		app.updateLog('first start', 2, 'hub');
		await new Promise((resolve) => pending.push(resolve));
		app.updateLog('first end', 2, 'hub');
	});
	const second = app.withLogTransaction('second', async () => {
		app.updateLog('second start', 2, 'hub');
		await new Promise((resolve) => pending.push(resolve));
		app.updateLog('second end', 2, 'hub');
	});
	pending[1]();
	await second;
	pending[0]();
	await first;
	const entries = app.getDiagnosticLogSnapshot().entries.filter((entry) => entry.group);
	assert.deepEqual(entries.map((entry) => entry.group.label), ['first', 'second', 'second', 'first']);
	assert.notEqual(entries[0].group.id, entries[1].group.id);
	assert.equal(entries[0].group.id, entries[3].group.id);

	app.diagnosticLog = null;
	app.bleRegisteredDevices = new Set(['device']);
	app.getBLERegisteredDevices = () => [];
	app.resumeBLEAdvertisementSubscriptions = async () => {};
	app.homey.ble = { discover: async () => {} };
	app.homey.setTimeout = () => 1;
	settings.logLevel = 2;
	settings.logSource = 'hub';
	await app.onBLEPoll();
	assert.equal(app.getDiagnosticLogSnapshot().log, '');
	settings.logSource = 'ble-homey';
	const pollingLog = app.getDiagnosticLogSnapshot().log;
	for (const message of ['Polling BLE Starting', 'BLE Finished Discovery', 'waiting for devices', 'Polling BLE Finished', 'Next BLE polling interval'])
	{
		assert.ok(pollingLog.includes(message));
	}
	assert.ok(app.diagnosticLog.getEntries().every((entry) => entry.source === 'ble'));
	app.bleDiscovery = true;
	await app.onBLEPoll();
	app.bleRegisteredDevices.clear();
	await app.onBLEPoll();
	settings.logSource = 'hub';
	assert.equal(app.getDiagnosticLogSnapshot().log, '');
	assert.ok(app.diagnosticLog.getEntries().every((entry) => entry.source === 'ble'));

	const buffer = new DiagnosticLog();
	let seed = 1;
	for (let i = 0; i < 1100; i++)
	{
		let data = '';
		for (let j = 0; j < 512; j++)
		{
			seed = (seed * 16807) % 2147483647;
			data += String.fromCharCode(33 + (seed % 90));
		}
		buffer.append({ message: `${i} ${data}` });
	}
	assert.ok(buffer.chunkBytes <= 128 * 1024);
	assert.ok(buffer.pendingBytes < 16 * 1024);
	const bufferedEntries = buffer.getEntries();
	assert.ok(bufferedEntries[bufferedEntries.length - 1].message.startsWith('1099 '));
	assert.ok(!bufferedEntries[0].message.startsWith('0 '));

	app.diagnosticLog = new DiagnosticLog();
	for (let i = 0; i < 20; i++)
	{
		app.updateLog('representative diagnostic detail '.repeat(1500), 4, 'ble');
	}
	const largeExport = app.getDiagnosticLogSnapshot(true);
	const compressedSend = await api.SendInfoLog({ homey: { app }, body: { contact: '@forum-user', description: 'Large log' } });
	assert.equal(compressedSend.message, 'OK');
	const largeMail = sentMail[sentMail.length - 1];
	assert.ok(largeMail.text.length < 1000, 'the email body must not duplicate the full log');
	assert.ok(largeMail.attachments[0].content.length < Buffer.byteLength(largeExport.log) / 10, 'compress repetitive log content substantially');
	const largeAttachment = JSON.parse(zlib.gunzipSync(largeMail.attachments[0].content).toString('utf8'));
	assert.deepEqual(largeAttachment.entries, app.diagnosticLog.getEntries(), 'compression must preserve every captured entry');

	app.diagnosticLoggingEnabled = false;
	app.updateLog('disabled again');
	assert.equal(app.diagnosticLog, null);
	process.stdout.write('PASS bounded diagnostic capture, filtering and concurrent transactions\n');
}

run().catch((err) => {
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
