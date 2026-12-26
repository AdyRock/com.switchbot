'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '../settings/index.html'), 'utf8');
const start = html.indexOf('\t\tfunction renderInfoLog(snapshot, force = false)');
const end = html.indexOf('\t\tfunction resizeLogPanel()', start);
assert.ok(start >= 0 && end > start);

class Element
{
	constructor(tag)
	{
		this.tag = tag;
		this.children = [];
		this.events = {};
		this.textContent = '';
		this.value = '';
		this.style = {};
	}

	appendChild(child) { this.children.push(child); }
	replaceChildren() { this.children = []; }
	addEventListener(name, callback) { this.events[name] = callback; }
	contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
}

const info = new Element('textarea');
const grouped = new Element('div');
const groupToggle = new Element('input');
groupToggle.checked = true;
let selection = { isCollapsed: true };
const context = {
	document: { createElement: (tag) => new Element(tag) },
	window: { getSelection: () => selection },
	infoLogElement: info,
	groupedInfoLogElement: grouped,
	groupLogTransactionsElement: groupToggle,
	expandedLogGroups: new Set(),
	currentLogSnapshot: null,
	resizeLogPanel: () => {},
	pendingLogRefresh: false,
	translateSetting: (key, fallback) => fallback,
};
vm.runInNewContext(html.slice(start, end), context);
const binding = html.match(/groupLogTransactionsElement\.addEventListener\('change',[^\n]+/);
assert.ok(binding);
vm.runInNewContext(binding[0], context);
const snapshot = {
	log: 'linear text',
	entries: [
		{ timestamp: 'first', message: '<unsafe>', group: { id: 1, label: 'request' } },
		{ timestamp: 'other', message: 'standalone' },
		{ timestamp: 'last', message: 'response', group: { id: 1, label: 'request' } },
	],
};
context.renderInfoLog(snapshot);
assert.equal(info.hidden, true);
assert.equal(grouped.children.length, 2);
const details = grouped.children[0];
assert.equal(details.tag, 'details');
assert.equal(details.children[0].textContent, 'request');
assert.ok(details.children[1].children[0].textContent.includes('<unsafe>'));
assert.ok(details.children[1].children[0].textContent.startsWith('\n* first\n'));
assert.ok(details.children[1].children[1].textContent.includes('response'));
details.open = true;
details.events.toggle();
context.renderInfoLog(snapshot);
assert.equal(grouped.children[0].open, true);
grouped.children[0].open = false;
grouped.children[0].events.toggle();
context.renderInfoLog(snapshot);
assert.equal(grouped.children[0].open, false);
groupToggle.checked = false;
groupToggle.events.change();
assert.equal(info.hidden, false);
assert.equal(grouped.hidden, true);
assert.equal(info.value, 'linear text');
groupToggle.checked = true;
groupToggle.events.change();
assert.equal(info.hidden, true);
assert.equal(grouped.hidden, false);

const multiline = {
	log: 'multiline',
	entries: [
		{ timestamp: 'now', message: 'BLE Device: example\nServ: data\nManu: data' },
		{ timestamp: 'next', message: 'Presence Hub got: {\n  "battery": 100\n}', group: { id: 2, label: 'status' } },
	],
};
context.renderInfoLog(multiline);
assert.equal(grouped.children[0].tag, 'details');
assert.equal(grouped.children[0].children[0].textContent, '* BLE Device: example');
assert.equal(grouped.children[0].open, false);
assert.ok(grouped.children[0].children[1].textContent.includes('Serv: data'));
assert.ok(grouped.children[0].children[1].textContent.startsWith('\n* now\n'));
assert.equal(grouped.children[1].children[1].children[0].tag, 'details');
grouped.children[0].open = true;
grouped.children[0].events.toggle();
context.renderInfoLog(multiline);
assert.equal(grouped.children[0].open, true);
const selectedNode = grouped.children[0].children[1];
selection = { isCollapsed: false, anchorNode: selectedNode, focusNode: selectedNode };
const newerSnapshot = { log: 'new data', entries: [{ timestamp: 'later', message: 'new entry' }] };
context.renderInfoLog(newerSnapshot);
assert.equal(grouped.children[0].children[1], selectedNode);
assert.equal(context.pendingLogRefresh, true);
selection = { isCollapsed: true };
context.resumeLogRefresh();
assert.ok(grouped.children[0].textContent.includes('new entry'));
assert.equal(context.pendingLogRefresh, false);
groupToggle.checked = false;
context.renderInfoLog(newerSnapshot);
context.document.activeElement = info;
info.selectionStart = 1;
info.selectionEnd = 4;
context.renderInfoLog({ log: 'latest text', entries: [] });
assert.equal(info.value, 'new data');
info.selectionEnd = info.selectionStart;
context.resumeLogRefresh();
assert.equal(info.value, 'latest text');
context.document.activeElement = null;

groupToggle.checked = true;
const initializationSnapshot = {
	log: 'original linear log',
	entries: [
		{ timestamp: 'first', message: '[Driver:S10_water_station] HubVacuumDriver has been initialized' },
		{ timestamp: 'second', message: 'Unrelated request', group: { id: 8, label: 'request' } },
		{ timestamp: 'third', message: 'BLE driver has been initialised.' },
		{ timestamp: 'fourth', message: 'Driver has been initialized', error: true },
		{ timestamp: 'fifth', message: 'Initialized' },
		{ timestamp: 'sixth', message: '****** App has initialised. ******' },
		{ timestamp: 'seventh', message: '[log] [ManagerDrivers] [Driver:presence_hub] PresenceHubDevice has been initialized' },
		{ timestamp: 'eighth', message: 'fetch initial values in 6498 ms' },
		{ timestamp: 'ninth', message: 'Registering Now video stream (undefined)' },
		{ timestamp: 'tenth', message: 'registered Now video stream (undefined)' },
		{ timestamp: 'eleventh', message: 'Warning: Capability listener was already registered.' },
		{ timestamp: 'twelfth', message: 'Polling hub: 1846 API calls today' },
	],
};
context.renderInfoLog(initializationSnapshot);
assert.equal(grouped.children.length, 5);
const initialization = grouped.children[0];
assert.equal(initialization.children[0].textContent, 'Initialization');
assert.equal(initialization.children[1].children.length, 8);
assert.equal(initialization.open, false);
initialization.open = true;
initialization.events.toggle();
context.renderInfoLog(initializationSnapshot);
assert.equal(grouped.children[0].open, true);
assert.equal(initializationSnapshot.entries[0].group, undefined);
groupToggle.checked = false;
context.renderInfoLog(initializationSnapshot);
assert.equal(info.value, 'original linear log');

const resizeStart = html.indexOf('\t\tfunction resizeLogPanel()');
const resizeEnd = html.indexOf('\t\tfunction refreshInfoLog()', resizeStart);
const resizeContext = {
	window: { innerHeight: 600 },
	logViewPanelElement: { style: {}, getClientRects: () => [{}], getBoundingClientRect: () => ({ top: 200 }) },
	infoLogElement: info,
	groupedInfoLogElement: grouped,
};
vm.runInNewContext(html.slice(resizeStart, resizeEnd), resizeContext);
resizeContext.resizeLogPanel();
assert.equal(info.style.height, '340px');
assert.equal(grouped.style.height, '340px');
assert.equal(resizeContext.logViewPanelElement.style.height, '340px');

const modeStart = html.indexOf("\t\t\tmodeESP32Element.addEventListener('change'");
const modeEnd = html.indexOf('\t\t\trefreshESP32HubsElement.addEventListener', modeStart);
assert.ok(modeStart >= 0 && modeEnd > modeStart);
for (const previousTab of ['log', 'esp32Hubs', 'detected'])
{
	let switchedTabs = 0;
	const modeContext = {
		modeESP32Element: new Element('input'),
		Homey: { set: () => {} },
		applyDeviceModeVisibility: () => {},
		currentTabPage: previousTab,
		document: { getElementById: () => ({ click: () => { switchedTabs++; } }) },
	};
	modeContext.modeESP32Element.checked = true;
	vm.runInNewContext(html.slice(modeStart, modeEnd), modeContext);
	modeContext.modeESP32Element.events.change();
	assert.equal(switchedTabs, previousTab === 'detected' ? 1 : 0);
}

const submitStart = html.indexOf('\t\tfunction submitInfoLog(event)');
const submitEnd = html.indexOf("\t\t// a method named 'onHomeyReady'", submitStart);
const requests = [];
const alerts = [];
let closed = false;
let reset = false;
const submitContext = {
	confirmSendLogElement: {},
	cancelSendLogElement: {},
	sendLogFormElement: { reportValidity: () => true, reset: () => { reset = true; } },
	sendLogContactElement: { value: ' @forum-user ' },
	sendLogDescriptionElement: { value: ' Delayed control ' },
	translateSetting: (key, fallback) => fallback,
	closeSendLog: () => { closed = true; },
	homeyInstance: {
		api: (method, url, body, callback) => requests.push({ method, url, body, callback }),
		alert: (message) => alerts.push(message),
	},
};
vm.runInNewContext(html.slice(submitStart, submitEnd), submitContext);
const event = { preventDefault: () => {} };
submitContext.submitInfoLog(event);
assert.equal(requests[0].body.contact, '@forum-user');
assert.equal(requests[0].body.description, 'Delayed control');
submitContext.submitInfoLog(event);
assert.equal(requests.length, 1);
requests[0].callback(new Error('Send failed'));
assert.equal(closed, false);
assert.equal(submitContext.confirmSendLogElement.disabled, false);
submitContext.submitInfoLog(event);
requests[1].callback(null, { message: 'OK' });
assert.equal(closed, true);
assert.equal(reset, true);
assert.ok(alerts.includes('Log sent successfully'));
process.stdout.write('PASS grouped and linear diagnostic views\n');
