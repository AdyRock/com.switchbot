'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { TextDecoder } = require('util');

const html = fs.readFileSync(path.join(__dirname, '../tools/switchbot-log-viewer.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const context = { TextDecoder };
vm.runInNewContext(script.slice(0, script.indexOf('\t\tconst controls =')), context);
const timestamp = '2026-12-26T07:00:00.000Z';
const raw = {
	format: 'switchbot-diagnostic-log',
	version: 1,
	devices: [{ identifier: 'device-1', homeyName: 'Kitchen', driverId: 'presence_hub', aliases: ['device-1', 'Kitchen'] }],
	entries: [
		{ timestamp, message: '[res] OAuth2 device-1:\n  response 200:', detail: '  {"battery":100}', source: 'hub', level: 2, group: { id: 1, label: 'status device-1' } },
		{ timestamp, message: 'BLE data', detail: '', source: 'ble', level: 4 },
		{ timestamp, message: 'ESP32 event', detail: '', source: 'esp32', level: 2 },
	],
};
const data = context.parseLog(JSON.stringify(raw));
const options = { level: 2, source: 'hub', filterType: 'none', filterValue: '', search: '' };
let entries = context.filterEntries(data, options);
assert.equal(entries.length, 1);
assert.ok(!entries[0].message.includes('battery'));
assert.equal(entries[0].group.id, 1);
entries = context.filterEntries(data, { ...options, level: 3, filterType: 'homeyName', filterValue: 'Kitchen' });
assert.equal(entries.length, 1);
assert.ok(entries[0].message.includes('"battery":100'));
entries = context.filterEntries(data, { ...options, source: 'ble', level: 4 });
assert.equal(entries.length, 2);
entries = context.filterEntries(data, { ...options, source: 'ble-homey', level: 4 });
assert.equal(entries.length, 1);
assert.equal(entries[0].source, 'ble');
const report = context.parseLog(JSON.stringify({
	...raw,
	email: 'viewer-test@example.test',
	description: 'A delayed command.\nSecond line.',
	entries: [...raw.entries, { timestamp, message: 'Webhook event', source: 'esp32', level: 1 }],
}));
assert.equal(report.email, 'viewer-test@example.test');
assert.equal(report.description, 'A delayed command.\nSecond line.');
assert.equal(context.filterEntries(report, { ...options, level: 4, source: 'all' }).length, report.entries.length);
assert.ok(!context.filterEntries(report, { ...options, level: 4, source: 'hub' }).some((entry) => entry.level === 1));
assert.ok(!context.filterEntries(report, { ...options, level: 2, source: 'all' }).some((entry) => entry.level === 1));
assert.equal(context.filterEntries(report, { ...options, level: 1, source: 'all' }).length, 1);
assert.equal(data.email, '', 'older diagnostic JSON must remain loadable without report fields');
assert.throws(() => context.parseLog(JSON.stringify({ ...raw, email: {} })), /Invalid diagnostic report/);
assert.throws(() => context.parseLog(JSON.stringify({ ...raw, description: 'x'.repeat(5001) })), /Invalid diagnostic report/);
assert.throws(() => context.parseLog('{}'), /Unsupported/);
assert.throws(() => context.parseLog(JSON.stringify({ ...raw, entries: [{ message: 'invalid' }] })), /Invalid diagnostic entry/);
assert.throws(() => context.parseLog('not a log'), /No dated/);
const multilineRaw = {
	...raw,
	entries: [{ timestamp, message: 'first\nsecond\tthird\r\nfourth', source: 'all', level: 1 }],
};
const validMultiline = JSON.stringify(multilineRaw);
const pastedMultiline = validMultiline.replace('second', '\nsecond').replace('third', '\tthird').replace('fourth', '\r\nfourth');
assert.throws(() => JSON.parse(pastedMultiline), /control character/);
const repaired = context.parseLog(`${pastedMultiline}\nswitchbot-diagnostic-log.json`);
assert.equal(repaired.repaired, true);
assert.equal(repaired.entries[0].message, multilineRaw.entries[0].message);
assert.equal(repaired.entries[0].source, 'all');
assert.equal(context.parseLog(validMultiline).repaired, false);
assert.equal(context.filterEntries(repaired, { ...options, source: 'all', level: 1 }).length, 1);
assert.equal(context.filterEntries(repaired, { ...options, source: 'hub', level: 1 }).length, 0);
const escapedRaw = { ...raw, entries: [{ timestamp, message: 'quote: " slash: \\ line:\nend', source: 'hub', level: 2 }] };
assert.equal(context.parseLog(JSON.stringify(escapedRaw).replace(/\\n/g, '\\\nn')).entries[0].message, escapedRaw.entries[0].message);
const wrappedMetadata = JSON.stringify(multilineRaw).replace('07:00:00', '07:\n00:00').replace('"all"', '"a\r\nll"');
assert.equal(context.parseLog(wrappedMetadata).entries[0].timestamp, timestamp);
assert.equal(context.parseLog(wrappedMetadata).entries[0].source, 'all');
assert.throws(() => context.parseLog(`${validMultiline} unexpected text`), /Unexpected/);
assert.equal(context.isInitialization({ message: 'Device has been initialising' }), true);
assert.equal(context.isInitialization({ message: 'Warning: listener already registered' }), false);

const lines = [
	'OAuth2 status #1 started for device-1',
	'[req] GET https://api.switch-bot.com/v1.1/devices/device-1/status',
	'[res] OAuth2 device-1:\n  response 200:\n  {"battery":100}',
	'OAuth2 status #1 completed for device-1 after 50ms',
	'Unattributed message',
];
const plain = lines.map((message) => `\r\n* ${timestamp}\r\n* ${message}\r\n`).join('');
const legacy = context.parseLog(`Contact: forum-user\n${plain}`);
assert.equal(legacy.exact, false);
assert.equal(legacy.entries.length, 5);
assert.equal(legacy.entries[0].group.id, legacy.entries[2].group.id);
assert.equal(legacy.entries[4].source, 'unknown');
assert.ok(legacy.entries[2].detail.includes('battery'));
assert.ok(!context.filterEntries(legacy, options)[2].message.includes('battery'));

const concurrentLines = [
	'OAuth2 status #1 started for device-1',
	'OAuth2 status #2 started for device-1',
	'[res] OAuth2 device-1:\n  response 200:',
	'OAuth2 status #2 completed for device-1 after 50ms',
	'OAuth2 status #1 completed for device-1 after 100ms',
];
const concurrent = context.parseLog(concurrentLines.map((message) => `\n* ${timestamp}\n* ${message}\n`).join(''));
assert.equal(concurrent.entries[2].group, null, 'ambiguous concurrent responses must not be guessed');
assert.notEqual(concurrent.entries[0].group.id, concurrent.entries[1].group.id);
assert.equal(concurrent.entries[0].group.id, concurrent.entries[4].group.id);
process.stdout.write('PASS standalone structured and legacy log parsing and filtering\n');

async function testFileReading()
{
	const bytes = Buffer.from(JSON.stringify(raw), 'utf8');
	let offset = 0;
	let released = false;
	const reader = {
		read: async () => {
			if (offset >= bytes.length) return { done: true };
			const value = bytes.slice(offset, offset + 7);
			offset += 7;
			return { value, done: false };
		},
		releaseLock: () => { released = true; },
	};
	const file = { size: bytes.length, name: 'log.json', stream: () => ({ getReader: () => reader }) };
	assert.equal(await context.readLogFile(file), bytes.toString('utf8'));
	assert.equal(released, true);
	await assert.rejects(context.readLogFile({ ...file, name: 'log.json.gz' }), /browser cannot open gzip/);
	await assert.rejects(context.readLogFile({ ...file, size: 10 * 1024 * 1024 + 1 }), /10 MiB limit/);
	process.stdout.write('PASS bounded file reading and unsupported gzip guidance\n');
}

testFileReading().catch((error) => {
	process.stderr.write(`${error.stack || error}\n`);
	process.exitCode = 1;
});
