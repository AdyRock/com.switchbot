'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');
const { URL } = require('url');

function load(relativePath, dependencies)
{
	const loaded = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, relativePath), 'utf8'), {
		module: loaded,
		process,
		Buffer,
		setTimeout,
		require: (name) =>
		{
			if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name];
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return loaded.exports;
}

function BaseDevice() {}
BaseDevice.prototype.onInit = async () => {};
function OAuth2Driver() {}
const HubDriver = load('../drivers/hub_driver.js', { 'homey-oauth2app': { OAuth2Driver } });
const CameraDriver = load('../drivers/camera_plus_hub/driver.js', { '../hub_driver': HubDriver });
const CameraEventDevice = load('../lib/camera_event_hub_device.js', {
	'../drivers/hub_device': BaseDevice,
	https,
	url: { URL },
});
const CameraStatusDevice = load('../lib/camera_status_hub_device.js', { './camera_event_hub_device': CameraEventDevice });
const SolarDevice = load('../drivers/solar_camera_hub/device.js', { '../../lib/camera_status_hub_device': CameraStatusDevice });
const VisionDevice = load('../drivers/vision_doorbell_hub/device.js', { '../../lib/camera_status_hub_device': CameraStatusDevice });
const PlusDevice = load('../drivers/camera_plus_hub/device.js', { '../../lib/camera_status_hub_device': CameraStatusDevice });

function fixture(Device, status, capabilities)
{
	const device = new Device();
	const values = {};
	const logs = [];
	const warnings = [];
	const timers = [];
	device.getData = () => ({ id: 'camera-id' });
	device.getSetting = () => 10;
	device.hasCapability = (capability) => capabilities.includes(capability);
	device.normalizeBatteryPercentage = (value) => (typeof value === 'number' && value >= 0 && value <= 100 ? value : null);
	device.setCapabilityValue = async (capability, value) => { values[capability] = value; };
	device._getHubDeviceValues = async () => status;
	device.setAvailable = async () => {};
	device.setWarning = async (message) => { warnings.push(message); };
	device.unsetWarning = async () => {};
	device.updateEventImage = async (imageUrl) => { values.imageUrl = imageUrl; };
	device.error = (err) => { throw err; };
	device.homey = {
		app: { updateLog: (message) => logs.push(message) },
		setTimeout: (callback, delay) =>
		{
			const timer = { callback, delay };
			timers.push(timer);
			return timer;
		},
		clearTimeout: () => {},
	};
	return { device, values, logs, warnings, timers };
}

async function checkPairing(useOAuth)
{
	const calls = [];
	const logs = [];
	const candidateStatus = {
		untypedCamera: { statusCode: 100, body: { deviceType: 'Outdoor PTC 3K' } },
		untypedMonitor: { statusCode: 100, body: {} },
		untypedOther: { statusCode: 100, body: { deviceType: 'Smart Lock' } },
	};
	const client = {
		getDeviceData: async (id) =>
		{
			calls.push(id);
			return candidateStatus[id];
		},
	};
	const data = {
		statusCode: 100,
		body: {
			deviceList: [
				{ deviceId: 'plus', deviceName: 'Plus', deviceType: 'Pan/Tilt Cam Plus 3K' },
				{ deviceId: 'outdoor', deviceName: 'Outdoor', deviceType: 'Outdoor PTC 3K' },
				{ deviceId: 'oldOutdoor', deviceName: 'Old Outdoor', deviceType: 'Outdoor Pan/Tilt Cam 3K F0' },
				{ deviceId: 'untypedCamera', deviceName: 'Untyped camera' },
				{ deviceId: 'untypedMonitor', deviceName: 'Monitor' },
				{ deviceId: 'untypedOther', deviceName: 'Other' },
			],
		},
	};
	client.getDevices = async () => data;
	const driver = new CameraDriver();
	driver.homey = {
		app: {
			openToken: useOAuth ? '' : 'token',
			hub: client,
			getHUBDevices: async () => data,
			isRateLimited: () => false,
			updateLog: (message) => logs.push(message),
			varToString: JSON.stringify,
		},
	};
	const result = await driver.onPairListDevices({ oAuth2Client: useOAuth ? client : null });
	assert.deepEqual(Array.from(result, (item) => item.data.id), ['plus', 'outdoor', 'oldOutdoor', 'untypedCamera']);
	assert.equal(result[3].data.type, 'Outdoor PTC 3K');
	assert.deepEqual(calls, ['untypedCamera', 'untypedMonitor', 'untypedOther']);

	client.getDeviceData = async () => { throw new Error('device offline'); };
	const failed = await driver.resolveUntypedCameraType({ deviceId: 'offline' }, useOAuth ? client : null);
	assert.equal(failed, null);
	assert.ok(logs.some((message) => message.includes('device offline')));
	driver.homey.app.isRateLimited = () => true;
	driver.homey.app.getRateLimitWarningText = () => 'rate limited';
	await assert.rejects(() => driver.resolveUntypedCameraType({ deviceId: 'offline' }, client), /rate limited/);
}

async function run()
{
	await checkPairing(false);
	await checkPairing(true);

	const plus = fixture(PlusDevice, { latestImage: { imageUrl: 'https://example.com/plus.jpg' } }, ['alarm_motion']);
	await plus.device.getHubDeviceValues();
	assert.equal(plus.values.imageUrl, 'https://example.com/plus.jpg');
	assert.equal(plus.warnings.length, 0);
	let finishSnapshot;
	plus.device.updateEventImage = () => new Promise((resolve) => { finishSnapshot = resolve; });
	await plus.device.getHubDeviceValues();
	finishSnapshot();
	plus.device._getHubDeviceValues = async () => ({ latestImage: {} });
	await plus.device.getHubDeviceValues();
	assert.equal(plus.values.imageUrl, 'https://example.com/plus.jpg');
	plus.device._getHubDeviceValues = async () => null;
	await plus.device.getHubDeviceValues();
	assert.match(plus.warnings.pop(), /Camera status response was empty/);

	const pending = fixture(PlusDevice, { latestImage: { imageUrl: 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/old.jpg' } }, ['alarm_motion']);
	let pendingUpdate;
	pending.device.updateEventImage = (imageUrl) =>
	{
		pendingUpdate = CameraEventDevice.prototype.updateEventImage.call(pending.device, imageUrl);
		return pendingUpdate;
	};
	let finishDownload;
	const downloads = [];
	pending.device.downloadEventImage = (imageUrl) =>
	{
		downloads.push(imageUrl);
		return new Promise((resolve) => { finishDownload = resolve; });
	};
	pending.device.homey.images = { createImage: async () => ({ setStream: () => {}, update: async () => {} }) };
	pending.device.setCameraImage = async () => {};
	const eventUpdate = pending.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/new.jpg');
	await pending.device.getHubDeviceValues();
	assert.equal(downloads.length, 1);
	finishDownload(Buffer.from('new'));
	await eventUpdate;
	assert.equal(pending.device.eventImagePending, false);
	await pending.device.getHubDeviceValues();
	assert.equal(downloads.length, 2);
	finishDownload(Buffer.from('old'));
	await pendingUpdate;

	const vision = fixture(VisionDevice, { battery: 0, online: false }, ['measure_battery', 'alarm_generic']);
	await vision.device.getHubDeviceValues();
	assert.equal(vision.values.measure_battery, 0);
	assert.equal(vision.values.alarm_generic, true);
	vision.device._getHubDeviceValues = async () => ({ battery: 80, online: true });
	await vision.device.getHubDeviceValues();
	assert.equal(vision.values.measure_battery, 80);
	assert.equal(vision.values.alarm_generic, false);
	vision.device._getHubDeviceValues = async () => ({ battery: 101, online: true });
	await vision.device.getHubDeviceValues();
	assert.equal(vision.values.measure_battery, 80);
	assert.match(vision.warnings.pop(), /Invalid camera battery/);
	vision.device._getHubDeviceValues = async () => ({ online: 'false' });
	await vision.device.getHubDeviceValues();
	assert.equal(vision.values.alarm_generic, false);
	assert.match(vision.warnings.pop(), /Invalid camera online state/);

	const solar = fixture(SolarDevice, {
		battery: 85,
		online: true,
		latestImage: { imageUrl: 'https://example.com/solar.jpg' },
	}, ['measure_battery', 'alarm_generic', 'alarm_motion', 'motion_enabled']);
	let listener;
	let registeredId;
	solar.device.registerCapabilityListener = (name, callback) =>
	{
		assert.equal(name, 'motion_enabled');
		listener = callback;
	};
	solar.device.homey.app.registerHomeyWebhook = async (id) => { registeredId = id; };
	const commands = [];
	solar.device._operateDevice = async (command) => { commands.push(command); };
	await solar.device.onInit();
	assert.equal(registeredId, 'camera-id');
	assert.deepEqual(commands, []);
	await listener(true);
	await listener(false);
	assert.deepEqual(commands, ['enableMotionDetection', 'disableMotionDetection']);
	solar.device._operateDevice = async () => { throw new Error('command failed'); };
	await assert.rejects(() => listener(true), /command failed/);
	await solar.device.getHubDeviceValues();
	assert.equal(solar.values.measure_battery, 85);
	assert.equal(solar.values.alarm_generic, false);
	assert.equal(solar.values.imageUrl, 'https://example.com/solar.jpg');
	await solar.device.processWebhookMessage({ context: { deviceMac: 'camera-id', battery: 79, detectionState: 'DETECTED' } });
	assert.equal(solar.values.measure_battery, 79);
	assert.equal(solar.values.alarm_motion, true);
	assert.equal(solar.timers[0].delay, 10000);
	await solar.device.processWebhookMessage({ context: { deviceMac: 'camera-id', battery: 78 } });
	assert.equal(solar.values.measure_battery, 78);
	assert.equal(solar.values.alarm_motion, true);
	solar.timers[0].callback();
	assert.equal(solar.values.alarm_motion, false);
	await solar.device.processWebhookMessage({ context: { deviceMac: 'other-id', battery: 1, detectionState: 'DETECTED' } });
	assert.equal(solar.values.measure_battery, 78);
	assert.equal(solar.values.alarm_motion, false);
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
