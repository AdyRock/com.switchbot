'use strict';

// Run with: node test/oauth-session-separation.js
const assert = require('assert').strict;
const fs = require('fs');
const vm = require('vm');
const api = require('../api');

const source = fs.readFileSync('app.js', 'utf8');
const moduleData = { exports: {} };
class HomeyBase {}
vm.runInNewContext(source, {
	module: moduleData,
	Buffer,
	process: { env: {} },
	require: (name) =>
	{
		if (name === 'homey') return { App: HomeyBase };
		if (name === 'homey-oauth2app') return { OAuth2App: HomeyBase };
		return {};
	},
});
const App = moduleData.exports;

function appWithSessions(sessions)
{
	const app = new App();
	app.getSavedOAuth2Sessions = () => sessions;
	app.getOAuth2Client = ({ sessionId }) =>
	{
		const client = { sessionId };
		app.cachedClient = client;
		return client;
	};
	app.updateLog = () => {};
	return app;
}

const cloudOnly = appWithSessions({ cloud: { configId: 'default' } });
assert.equal(cloudOnly.getFirstSavedOAuth2Client().sessionId, 'cloud');

const bleOnly = appWithSessions({ ble: { configId: 'ble-account' } });
assert.equal(bleOnly.getFirstSavedOAuth2Client(), null);

const mixed = appWithSessions({
	ble: { configId: 'ble-account' },
	cloud: { configId: 'default' },
});
assert.equal(mixed.getFirstSavedOAuth2Client().sessionId, 'cloud');

const invalidFirst = appWithSessions({ invalid: null, cloud: { configId: 'default' } });
assert.equal(invalidFirst.getFirstSavedOAuth2Client().sessionId, 'cloud');

async function run()
{
	for (const sessions of [
		{ cloud: { configId: 'default' } },
		{ ble: { configId: 'ble-account' }, cloud: { configId: 'default' } },
	])
	{
		const app = appWithSessions(sessions);
		app.homey = { settings: { get: () => { throw new Error('BLE settings unavailable'); } } };
		const status = await api.checkOAuthStatus({ homey: { app } });
		assert.equal(status.hasOAuthSession, true, 'HUB status must not read BLE settings');
		await assert.rejects(api.checkBLEOAuthStatus({ homey: { app } }), /BLE settings unavailable/);
	}

	assert.equal((await api.checkOAuthStatus({ homey: { app: bleOnly } })).hasOAuthSession, false);
	assert.equal((await api.checkOAuthStatus({
		homey: { app: appWithSessions({ invalid: null }) },
	})).hasOAuthSession, false);

	const settingsFailure = appWithSessions({});
	settingsFailure.getSavedOAuth2Sessions = () => { throw new Error('Cloud sessions unavailable'); };
	await assert.rejects(api.checkOAuthStatus({ homey: { app: settingsFailure } }), /Cloud sessions unavailable/);

	const standaloneBLE = appWithSessions({});
	standaloneBLE.homey = { settings: { get: () => ({ access_token: 'test-token' }) } };
	assert.equal((await api.checkBLEOAuthStatus({ homey: { app: standaloneBLE } })).hasBLEOAuthSession, true);
	assert.equal((await api.checkOAuthStatus({ homey: { app: standaloneBLE } })).hasOAuthSession, false);

	const devices = { deviceList: [{ deviceId: 'test-device' }] };
	cloudOnly.homey = { app: cloudOnly };
	cloudOnly.cachedFirstOAuth2Client.getDevices = async () => ({ statusCode: 100, body: devices });
	cloudOnly.cachedFirstOAuth2Client.getScenes = async () => [];
	const listResult = await api.getDetect({ homey: { app: cloudOnly } });
	assert.equal(listResult.success, true);
	assert.deepEqual(JSON.parse(listResult.devices), {
		...devices,
		sceneList: [],
	});
	const asyncApp = {
		getSavedOAuth2Sessions: async () => ({ cloud: { configId: 'default' } }),
		getHUBDevices: async () => devices,
		varToString: async (value) => JSON.stringify(value),
	};
	assert.equal((await api.checkOAuthStatus({ homey: { app: asyncApp } })).hasOAuthSession, true);
	assert.equal((await api.getDetect({ homey: { app: asyncApp } })).devices, JSON.stringify(devices));

	cloudOnly.cachedFirstOAuth2Client.getDevices = async () => { throw new Error('HUB request failed'); };
	assert.deepEqual(await api.getDetect({ homey: { app: cloudOnly } }), {
		success: false,
		error: 'HUB request failed',
	});
	const switchBotError = 'Invalid response code: 190 One or more parameter values are not valid. Key: userID';
	cloudOnly.cachedFirstOAuth2Client.getDevices = async () => ({
		statusCode: 190,
		message: 'One or more parameter values are not valid. Key: userID',
	});
	const rejectedList = await api.getDetect({ homey: { app: cloudOnly } });
	assert.deepEqual(JSON.parse(JSON.stringify(rejectedList)), { success: false, error: switchBotError });
	cloudOnly.cachedFirstOAuth2Client.getDevices = async () => undefined;
	assert.match((await api.getDetect({ homey: { app: cloudOnly } })).error, /no HUB device data/);
	bleOnly.homey = { app: bleOnly };
	assert.match((await api.getDetect({ homey: { app: bleOnly } })).error, /No SwitchBot HUB OAuth session/);

	const html = fs.readFileSync('settings/index.html', 'utf8');
	const statusFunctions = html.slice(html.indexOf('\t\tfunction checkOAuthStatus(Homey)'), html.indexOf('\t\tfunction getSelectedText('));
	const uiStates = [];
	const alerts = [];
	const bleStatus = { textContent: '' };
	const context = {
		bleOAuthStatusElement: bleStatus,
		bleAuthLoginElement: null,
		setOAuthUiState: (state) => uiStates.push(state),
		translateSetting: (key, fallback) => fallback,
		console: { error: () => {} },
	};
	vm.createContext(context);
	vm.runInContext(statusFunctions, context);
	for (const bleError of [null, new Error('BLE lookup failed')])
	{
		context.checkOAuthStatus({
			api: (method, path, body, callback) =>
			{
				if (path === '/checkOAuthStatus/') callback(null, { hasOAuthSession: true });
				else if (path === '/checkBLEOAuthStatus/') callback(bleError, { hasBLEOAuthSession: false });
				else assert.fail(`Unexpected status endpoint: ${path}`);
			},
			alert: (message) => alerts.push(message),
		});
	}
	assert.deepEqual(uiStates, [true, true], 'Missing or failed BLE login must not disable HUB UI');
	assert.deepEqual(alerts, []);

	const reopenedApp = appWithSessions({});
	reopenedApp.homey = { settings: { get: (key) => (key === 'bleAccountOAuthToken' ? { access_token: 'persisted-token' } : null) } };
	const reopenedStatus = await api.checkBLEOAuthStatus({ homey: { app: reopenedApp } });
	context.checkBLEOAuthStatus({
		api: (method, endpoint, body, callback) => callback(null, reopenedStatus),
	});
	assert.equal(bleStatus.textContent, 'SwitchBot BLE account authorization is available.', 'Opening settings must display persisted authorization without a new login');

	context.t = context.translateSetting;

	const listHandler = html.slice(html.indexOf("\t\t\tgetDeviceLogElement.addEventListener('click'"), html.indexOf("\t\t\tclearDeviceLogElement.addEventListener('click'"));
	const listElement = { value: '' };
	let clickHandler;
	context.getDeviceLogElement = { addEventListener: (event, handler) => { clickHandler = handler; } };
	context.detectedDevicesElement = listElement;
	context.waitCursor = () => {};
	vm.runInContext(listHandler, context);
	for (const [result, expectedText, shouldAlert] of [
		[listResult, listResult.devices, false],
		[rejectedList, switchBotError, true],
		[undefined, 'No HUB device list received. Check the app log.', true],
	])
	{
		alerts.length = 0;
		context.Homey = {
			api: (method, path, body, callback) => callback(null, JSON.parse(JSON.stringify({ result })).result),
			alert: (message) => alerts.push(message),
		};
		clickHandler();
		assert.equal(listElement.value, expectedText);
		assert.deepEqual(alerts, shouldAlert ? [expectedText] : []);
	}

	const loginHandler = html.slice(html.indexOf('\t\t\tfunction startHubOAuthLogin()'), html.indexOf("\t\t\tglobalAuthLegacyElement.addEventListener('click'"));
	const loginHandlers = [];
	context.globalAuthLoginElement = { addEventListener: (event, handler) => loginHandlers.push(handler) };
	context.hubAuthLoginElement = { addEventListener: (event, handler) => loginHandlers.push(handler) };
	vm.runInContext(loginHandler, context);
	assert.equal(loginHandlers.length, 2);
	assert.equal(loginHandlers[0], loginHandlers[1], 'Visible recovery button must use the HUB login flow');
	context.Homey = {
		api: (method, path, body, callback) =>
		{
			assert.equal(path, '/startOAuth2Flow/');
			callback(null, { success: false });
		},
		alert: () => {},
	};
	loginHandlers[1]();

	delete context.t;
	const timers = [];
	context.setTimeout = (callback) => timers.push(callback);
	for (const statuses of [
		[{ status: 'pending' }, { status: 'authorized' }],
		[{ status: 'pending' }, { status: 'failed', error: 'Scope not permitted' }],
		Array(60).fill({ status: 'pending' }),
	])
	{
		let resultError;
		let completed = false;
		const remainingStatuses = [...statuses];
		context.watchSettingsOAuthFlow({
			api: (method, endpoint, body, callback) =>
			{
				const url = new URL(endpoint, 'http://homey.test');
				assert.equal(method, 'GET');
				assert.equal(url.pathname, '/getSettingsOAuthFlowStatus/');
				assert.equal(url.searchParams.get('flowId'), 'ble-login');
				assert.equal(Object.keys(body).length, 0);
				callback(null, remainingStatuses.shift());
			},
		}, 'ble-login', (err) => { completed = true; resultError = err; });
		if (statuses.length > 1) assert.equal(completed, false, 'Pending login must not report completion');
		while (timers.length) timers.shift()();
		assert.equal(completed, true);
		if (statuses[statuses.length - 1].status === 'authorized') assert.equal(resultError, null);
		else assert.match(resultError.message, statuses.length === 60 ? /five minutes/ : /Scope not permitted/);
	}

	const bleLoginStart = html.indexOf('\t\t\tif (bleAuthLoginElement)');
	const bleLoginEnd = html.indexOf('\t\t\tif (clearAllBLEDevicesElement)', bleLoginStart);
	assert.ok(bleLoginStart >= 0 && bleLoginEnd > bleLoginStart);
	const bleLoginHandler = html.slice(bleLoginStart, bleLoginEnd);
	context.t = context.translateSetting;
	let bleClickHandler;
	context.bleAuthLoginElement = { disabled: false, addEventListener: (event, handler) => { bleClickHandler = handler; } };
	vm.runInContext(bleLoginHandler, context);
	for (const finalStatus of [{ status: 'authorized' }, { status: 'failed', error: 'BLE login rejected' }])
	{
		let statusCallback;
		context.Homey = {
			api: (method, endpoint, body, callback) =>
			{
				if (endpoint === '/startBLEOAuth2Flow/') callback(null, { authUrl: 'https://example.com', flowId: 'ble-login' });
				else statusCallback = callback;
			},
			openURL: () => {},
			alert: () => {},
		};
		bleClickHandler();
		assert.equal(context.bleAuthLoginElement.disabled, true);
		assert.match(bleStatus.textContent, /Waiting/);
		statusCallback(null, finalStatus);
		assert.equal(context.bleAuthLoginElement.disabled, false);
		assert.equal(bleStatus.textContent, finalStatus.error || 'SwitchBot BLE account authorization is available.');
	}

	for (const [configId, hasExistingSession, failExchange, failPersistence] of [
		['default', true, false, false],
		['default', false, false, false],
		['ble-account', true, false, false],
		['default', true, true, false],
		['ble-account', true, false, true],
	])
	{
		const app = appWithSessions(hasExistingSession ? { cloud: { configId: 'default' } } : {});
		let token = { toJSON: () => ({ access_token: 'old-token' }) };
		let saveCount = 0;
		let newCloudClients = 0;
		let newBLEClients = 0;
		let codeHandler;
		const settingsWrites = [];
		const client = {
			getAuthorizationUrl: () => 'https://example.com/authorize',
			getTokenByCode: async () =>
			{
				if (failExchange) throw new Error('Code exchange failed');
				token = { toJSON: () => ({ access_token: 'new-token' }) };
			},
			onGetOAuth2SessionInformation: async () => ({ title: 'SwitchBot account' }),
			getToken: () => token,
			setToken: ({ token: newToken }) => { token = newToken; },
			setTitle: () => {},
			save: () => { saveCount++; },
		};
		app.getOAuth2Client = () => client;
		app.createOAuth2Client = () => { newCloudClients++; return client; };
		app.createBLEAccountOAuthClient = () => { newBLEClients++; return client; };
		app.safeSetSetting = (key, value) => settingsWrites.push({ key, value });
		app.settingsOAuthFlows = {};
		app.homey = {
			setTimeout: () => 0,
			settings: {
				set: async (key, value) =>
				{
					if (failPersistence) throw new Error('Cannot save BLE token');
					settingsWrites.push({ key, value });
				},
			},
			cloud: {
				createOAuth2Callback: async () => ({
					on: (event, handler) =>
					{
						if (event === 'url') handler('https://example.com/login');
						if (event === 'code') codeHandler = handler;
					},
				}),
			},
		};
		const flow = await app.startSettingsOAuthLogin(configId);
		assert.equal((await api.getSettingsOAuthFlowStatus({ homey: { app }, query: { flowId: flow.flowId } })).status, 'pending');
		let pollError;
		let pollStatus;
		let pollRequest;
		context.watchSettingsOAuthFlow({
			api: (method, endpoint, body, callback) =>
			{
				const url = new URL(endpoint, 'http://homey.test');
				pollRequest = api.getSettingsOAuthFlowStatus({
					homey: { app },
					query: Object.fromEntries(url.searchParams),
				}).then((result) =>
				{
					pollStatus = result.status;
					callback(null, result);
				}, (err) =>
				{
					callback(err);
				});
			},
		}, flow.flowId, (err) => { pollError = err; });
		await pollRequest;
		assert.equal(pollStatus, 'pending', 'GET polling must route the attempt ID to the actual status endpoint');
		assert.equal(pollError, undefined);
		timers.length = 0;
		await assert.rejects(api.getSettingsOAuthFlowStatus({ homey: { app }, query: { flowId: '__proto__' } }), /Unknown OAuth login attempt/);
		if (configId === 'default' && hasExistingSession)
		{
			assert.equal(app.settingsOAuthFlows[flow.flowId].sessionId, 'cloud');
			assert.equal(newCloudClients, 0, 'HUB recovery must reuse the selected session');
		}
		else if (configId === 'default')
		{
			assert.equal(newCloudClients, 1, 'First HUB login must still create a session');
		}
		await codeHandler('test-code');
		assert.equal(app.settingsOAuthFlows[flow.flowId].status, failExchange || failPersistence ? 'failed' : 'authorized');
		assert.equal(saveCount, configId === 'default' && !failExchange ? 1 : 0);
		assert.equal(newBLEClients, configId === 'ble-account' ? 1 : 0);
		assert.equal(token.toJSON().access_token, failExchange ? 'old-token' : 'new-token');
		assert.deepEqual(settingsWrites, configId === 'ble-account' && !failPersistence
			? [{ key: 'bleAccountOAuthToken', value: { access_token: 'new-token' } }] : []);
		if (failPersistence) assert.equal(app.bleAccountOAuthClient, undefined, 'Failed persistence must not report usable BLE authorization');
	}

	process.stdout.write('PASS OAuth HUB/BLE endpoints, device retrieval and settings separation\n');
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
