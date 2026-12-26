'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const DiagnosticLog = require('../lib/diagnostic_log');
const BLEHubInterface = require('../lib/ble_hub_interface');
const api = require('../api');

async function testSnapshot()
{
	const hub = Object.create(BLEHubInterface.prototype);
	hub.homey = { app: { updateLog() {} } };
	hub.BLEHubs = [
		{ mac: 'one', address: '192.0.2.1', lastSeen: Date.now() },
		{ mac: 'two', address: '192.0.2.2', lastSeen: 1 },
	];
	const calls = [];
	hub.GetBLEHubURL = async (endpoint, address) => {
		calls.push(`${address} ${endpoint}`);
		if (address === '192.0.2.2' && endpoint === 'stats') throw new Error('HTTP 404');
		if (endpoint === 'stats') return { cpuUsage: 0 };
		return [{ address: 'same-device', rssi: address === '192.0.2.1' ? -40 : -70 }];
	};
	const snapshot = await hub.getSettingsSnapshot();
	assert.equal(snapshot.length, 2);
	assert.equal(snapshot[0].available, true);
	assert.equal(snapshot[1].available, false);
	assert.equal(snapshot[0].devices[0].rssi, -40);
	assert.equal(snapshot[1].devices[0].rssi, -70);
	assert.equal(snapshot[1].statsError, 'HTTP 404');
	assert.equal(snapshot[1].devicesError, null);
	assert.equal(hub.BLEHubs.length, 2);
	assert.ok(calls.indexOf('192.0.2.1 stats') < calls.indexOf('192.0.2.1 devices'));
	assert.ok(calls.indexOf('192.0.2.2 stats') < calls.indexOf('192.0.2.2 devices'));

	hub.GetBLEHubURL = async (endpoint) => (endpoint === 'stats' ? {} : [null]);
	const invalid = await hub.getSettingsSnapshot();
	assert.equal(invalid[0].devices, null);
	assert.match(invalid[0].devicesError, /Invalid devices response/);
	const unavailable = await api.getESP32Hubs({ homey: { app: {} } });
	assert.deepEqual(unavailable, { enabled: false, hubs: [] });
	hub.enableBLEHub = false;
	const disabled = await api.getESP32Hubs({ homey: { app: { BLEHub: hub } } });
	assert.equal(disabled.enabled, false);
	assert.equal(disabled.hubs.length, 2);
}

async function testLogSources()
{
	const source = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
	const appModule = { exports: {} };
	class Base {}
	vm.runInNewContext(source, {
		module: appModule,
		Buffer,
		process: { env: {} },
		require: (name) =>
		{
			if (name === 'homey') return { env: {} };
			if (name === 'homey-oauth2app') return { OAuth2App: Base };
			if (name === './lib/ble_hub_interface') return BLEHubInterface;
			if (name === './lib/diagnostic_log') return DiagnosticLog;
			return {};
		},
	});
	const App = appModule.exports;
	const app = new App();
	let selectedSource = 'ble-homey';
	const lines = [];
	app.homey = { settings: { get: (key) => ({ logLevel: 3, logSource: selectedSource })[key] } };
	app.originalLog = (line) => lines.push(line);
	app.originalError = (error) => assert.fail(error);
	app.diagnosticLoggingEnabled = true;
	app.diagLog = '';
	app.updateLog('Homey advertisement', 2, 'ble');
	app.updateLog('ESP32 announcement', 2, 'esp32');
	app.updateLog('HUB request', 2, 'hub');
	assert.deepEqual(lines, ['Homey advertisement']);

	const hub = Object.create(BLEHubInterface.prototype);
	hub.homey = { app };
	hub.getBLEHubRegisteredDispatches = () => [{
		payload: {},
		device: {
			syncBLEEvents: async () =>
			{
				await Promise.resolve();
				app.updateLog('ESP32 device callback', 2, 'ble');
			},
		},
	}];
	const pending = hub.newBLEHubData([{}]);
	app.updateLog('Concurrent Homey advertisement', 2, 'ble');
	await pending;
	assert.deepEqual(lines, ['Homey advertisement', 'Concurrent Homey advertisement']);

	lines.length = 0;
	selectedSource = 'esp32';
	await hub.newBLEHubData([{}]);
	app.updateLog('Homey advertisement', 2, 'ble');
	assert.ok(lines.some((line) => line === 'ESP32 device callback'));
	assert.ok(lines.some((line) => line.includes('Received BLE hub payload')));
	assert.ok(!lines.includes('Homey advertisement'));

	lines.length = 0;
	selectedSource = 'ble';
	app.updateLog('Homey advertisement', 2, 'ble');
	app.updateLog('ESP32 announcement', 2, 'esp32');
	assert.deepEqual(lines, ['Homey advertisement', 'ESP32 announcement']);
	lines.length = 0;
	selectedSource = 'hub';
	app.updateLog('ESP32 announcement', 2, 'esp32');
	app.updateLog('HUB request', 2, 'hub');
	app.updateLog('ESP32 error', 0, 'esp32');
	assert.deepEqual(lines, ['HUB request', 'ESP32 error']);
}

function extract(html, start, end)
{
	const from = html.indexOf(start);
	const to = html.indexOf(end, from);
	assert.ok(from >= 0 && to > from);
	return html.slice(from, to);
}

function testRendering(html)
{
	const requests = [];
	const view = { innerHTML: '', textContent: '', querySelectorAll: () => [] };
	const button = { disabled: false };
	const context = {
		esp32HubsViewElement: view,
		refreshESP32HubsElement: button,
		currentTabPage: 'esp32Hubs',
		translateSetting: (key, fallback) => fallback,
		homeyInstance: { api: (method, endpoint, body, callback) => requests.push(callback) },
	};
	vm.runInNewContext(extract(html, '\t\tfunction escapeHtml(', '\t\tfunction renderDriverSupportError('), context);
	context.refreshESP32Hubs();
	assert.equal(button.disabled, true);
	context.refreshESP32Hubs();
	assert.equal(requests.length, 1);
	requests[0](null, {
		enabled: true,
		hubs: [{
			mac: '<script>hub</script>',
			address: '192.0.2.1',
			lastSeen: 1,
			available: true,
			stats: { cpuUsage: 0 },
			devices: [{ address: '<bad>', rssi: -40, serviceData: { modelName: '<img>' } }],
		}, {
			mac: 'second',
			address: '192.0.2.2',
			statsError: '<offline>',
			devicesError: 'timeout',
		}],
	});
	assert.equal(button.disabled, false);
	assert.ok(view.innerHTML.includes('&lt;script&gt;hub&lt;/script&gt;'));
	assert.ok(view.innerHTML.includes('&lt;img&gt;'));
	assert.ok(view.innerHTML.includes('&lt;offline&gt;'));
	assert.match(view.innerHTML, /href="http:\/\/192\.0\.2\.1\/" target="_blank" rel="noopener noreferrer"/);
	assert.ok(view.innerHTML.includes('CPU usage (%): 0'));
	assert.ok(!view.innerHTML.includes('<script>'));
	assert.ok(view.innerHTML.includes('timeout'));
	view.querySelectorAll = () => [{ open: true, getAttribute: () => '<script>hub</script>' }];
	context.renderESP32Hubs({ enabled: true, hubs: [{ mac: '<script>hub</script>', stats: {}, devices: [] }] });
	assert.match(view.innerHTML, /data-hub="&lt;script&gt;hub&lt;\/script&gt;" open/);
	context.refreshESP32Hubs();
	context.esp32RequestId++;
	requests[1](null, { enabled: true, hubs: [] });
	assert.ok(view.innerHTML.includes('&lt;script&gt;hub&lt;/script&gt;'));
	context.esp32Refreshing = false;
	context.refreshESP32Hubs();
	requests[2](new Error('connection failed'));
	assert.match(view.textContent, /connection failed/);
	context.renderESP32Hubs({ enabled: true, hubs: [] });
	assert.match(view.innerHTML, /No ESP32 hubs discovered/);
	context.renderESP32Hubs({ enabled: false, hubs: [] });
	assert.match(view.innerHTML, /discovery is unavailable/);
}

function testHubLinks(html)
{
	const view = { innerHTML: '', querySelectorAll: () => [] };
	const opened = [];
	let prevented = false;
	const context = {
		esp32HubsViewElement: view,
		translateSetting: (key, fallback) => fallback,
		homeyInstance: { openURL: (url) => opened.push(url) },
	};
	vm.runInNewContext(extract(html, '\t\tfunction escapeHtml(', '\t\tfunction renderDriverSupportError('), context);
	const link = { href: 'http://192.0.2.1/' };
	context.openESP32HubLink({
		target: { closest: () => link },
		preventDefault: () => { prevented = true; },
	});
	assert.equal(prevented, true);
	assert.deepEqual(opened, ['http://192.0.2.1/']);
	context.openESP32HubLink({
		target: { closest: () => null },
		preventDefault: () => { throw new Error('Unexpected preventDefault'); },
	});
	context.renderESP32Hubs({ enabled: true, hubs: [{ address: '192.0.2.1@evil.example', devices: [] }] });
	assert.match(view.innerHTML, /Invalid IP address/);
	assert.doesNotMatch(view.innerHTML, /<a /);
	assert.equal(context.isValidESP32Address('256.0.0.1'), false);
	assert.equal(context.isValidESP32Address('192.168.01.1'), false);
}

function testUptimeAndDeviceDetails(html)
{
	const view = { innerHTML: '', querySelectorAll: () => [] };
	const context = {
		esp32HubsViewElement: view,
		translateSetting: (key, fallback) => fallback,
	};
	vm.runInNewContext(extract(html, '\t\tfunction escapeHtml(', '\t\tfunction renderDriverSupportError('), context);
	assert.equal(context.formatESP32Uptime(0), '0:00:00');
	assert.equal(context.formatESP32Uptime(59999), '0:00:00');
	assert.equal(context.formatESP32Uptime(60000), '0:00:01');
	assert.equal(context.formatESP32Uptime(((25 * 60) + 3) * 60000), '1:01:03');
	assert.equal(context.formatESP32Uptime((10 * 24 * 60 + 23 * 60 + 59) * 60000), '10:23:59');
	assert.equal(context.formatESP32Uptime(-1), 'Invalid uptime');
	assert.equal(context.formatESP32Uptime(null), 'Invalid uptime');

	const device = { address: 'same-device', rssi: -42, serviceData: { modelName: 'Meter' } };
	const result = {
		enabled: true,
		hubs: [
			{ mac: 'one', stats: { uptimeMs: 90060000 }, devices: [device] },
			{ mac: 'two', stats: {}, devices: [device] },
		],
	};
	context.renderESP32Hubs(result);
	assert.match(view.innerHTML, /Uptime \(days:hrs:min\): 1:01:01/);
	assert.match(view.innerHTML, /<td colspan="3"><details data-device-key=/);
	assert.match(view.innerHTML, /<summary>Reported data<\/summary>/);
	assert.doesNotMatch(view.innerHTML, /data-device-key="[^"]*" open/);
	view.querySelectorAll = (selector) => (selector === 'details[data-device-key]' ? [{
		open: true,
		getAttribute: () => JSON.stringify(['one', 'same-device']),
	}] : []);
	context.renderESP32Hubs(result);
	assert.match(view.innerHTML, /data-device-key="\[&quot;one&quot;,&quot;same-device&quot;\]" open/);
	assert.doesNotMatch(view.innerHTML, /data-device-key="\[&quot;two&quot;,&quot;same-device&quot;\]" open/);
}

function testModeRestoration(html)
{
	const listeners = {};
	const clicks = [];
	const writes = [];
	const radio = (name) => ({
		checked: false,
		addEventListener: (event, callback) => { listeners[name] = callback; },
	});
	const modeHubElement = radio('hub');
	const modeBLEElement = radio('ble');
	const modeESP32Element = radio('esp32');
	const context = {
		modeHubElement,
		modeBLEElement,
		modeESP32Element,
		currentTabPage: 'detected',
		refreshESP32HubsElement: { addEventListener() {} },
		esp32HubsViewElement: { addEventListener() {} },
		openESP32HubLink() {},
		refreshESP32Hubs() {},
		refreshDriverSupport() {},
		applyGlobalAuthWarningVisibility() {},
		applyDeviceModeVisibility() {},
		document: { getElementById: (id) => ({ click: () => clicks.push(id) }) },
		Homey: {
			set: (key, value) => writes.push([key, value]),
			get: (key, callback) => callback(null, 'esp32'),
		},
	};
	vm.runInNewContext(extract(html, "\t\t\tmodeHubElement.addEventListener('change'", '\t\t\trefreshBLEStatistics();'), context);
	assert.equal(modeESP32Element.checked, true);
	assert.equal(clicks[0], 'esp32HubsTab');
	listeners.esp32();
	assert.deepEqual(writes[0], ['deviceMode', 'esp32']);
	assert.equal(clicks[1], 'esp32HubsTab');
}

function testModeVisibility(html)
{
	const clicks = [];
	const tab = (id, modes, active) => {
		const classes = new Set(active ? ['active'] : []);
		return {
			getAttribute: () => modes,
			classList: {
				toggle: (name, enabled) => (enabled ? classes.add(name) : classes.delete(name)),
				contains: (name) => classes.has(name),
			},
			click: () => clicks.push(id),
		};
	};
	const tabs = [
		tab('hub', 'hub', false),
		tab('ble', 'ble', false),
		tab('esp32', 'esp32', false),
		tab('log', 'both', false),
		tab('support', 'hub ble', true),
	];
	const context = { document: { querySelectorAll: () => tabs } };
	vm.runInNewContext(extract(html, '\t\tfunction applyDeviceModeVisibility(', '\t\tfunction updateGlobalAuthWarning('), context);
	context.applyDeviceModeVisibility('ble');
	assert.equal(clicks.length, 0);
	context.applyDeviceModeVisibility('esp32');
	assert.equal(tabs[4].classList.contains('tablinks-mode-hidden'), true);
	assert.deepEqual(clicks, ['esp32']);
	assert.equal(tabs[3].classList.contains('tablinks-mode-hidden'), false);
}

function testAuthWarning(html)
{
	const warning = { style: {} };
	const context = {
		globalAuthWarningElement: warning,
		modeBLEElement: { checked: false },
		modeESP32Element: { checked: true },
	};
	vm.runInNewContext(extract(html, '\t\tvar authWarningTabsExcluded', '\t\t// Show only the tabs relevant'), context);
	context.authCacheReady = true;
	context.applyGlobalAuthWarningVisibility('simulator');
	assert.equal(warning.style.display, 'none');
	context.modeESP32Element.checked = false;
	context.applyGlobalAuthWarningVisibility('simulator');
	assert.equal(warning.style.display, 'block');
}

async function main()
{
	const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
	await testSnapshot();
	await testLogSources();
	testRendering(html);
	testHubLinks(html);
	testUptimeAndDeviceDetails(html);
	testModeRestoration(html);
	testModeVisibility(html);
	testAuthWarning(html);
	// eslint-disable-next-line no-console
	console.log('ESP32 settings tests passed');
}

main().catch((err) => {
	// eslint-disable-next-line no-console
	console.error(err);
	process.exitCode = 1;
});
