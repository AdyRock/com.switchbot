'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const EventEmitter = require('events');
const url = require('url');
const { Buffer } = require('buffer');

const cameraBaseSource = fs.readFileSync(path.join(__dirname, '../lib/camera_event_hub_device.js'), 'utf8');
const cameraBaseModule = { exports: {} };
let httpsGet;
const retryDelays = [];
vm.runInNewContext(cameraBaseSource, {
	module: cameraBaseModule,
	Buffer,
	setTimeout: (callback, delay) =>
	{
		retryDelays.push(delay);
		process.nextTick(callback);
		return 0;
	},
	require: (name) =>
	{
		if (name === '../drivers/hub_device') return class {};
		if (name === 'url') return url;
		if (name === 'https')
		{
			return {
				get: (url, callback) => httpsGet(url, callback),
			};
		}
		throw new Error(`Unexpected dependency: ${name}`);
	},
});
const cameraStatusModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/camera_status_hub_device.js'), 'utf8'), {
	module: cameraStatusModule,
	require: (name) =>
	{
		if (name === './camera_event_hub_device') return cameraBaseModule.exports;
		throw new Error(`Unexpected dependency: ${name}`);
	},
});

function loadDevice(relativePath)
{
	const source = fs.readFileSync(path.join(__dirname, relativePath), 'utf8');
	const deviceModule = { exports: {} };
	vm.runInNewContext(source, {
		module: deviceModule,
		require: (name) =>
		{
			if (name === '../../lib/camera_event_hub_device') return cameraBaseModule.exports;
			if (name === '../../lib/camera_status_hub_device') return cameraStatusModule.exports;
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	return deviceModule.exports;
}

const VideoDoorBellDevice = loadDevice('../drivers/video_doorbell/device.js');
const CameraHubDevice = loadDevice('../drivers/camera_hub/device.js');
const CameraPlusHubDevice = loadDevice('../drivers/camera_plus_hub/device.js');

function fixture(status, DeviceClass = VideoDoorBellDevice)
{
	const device = new DeviceClass();
	const calls = { values: {}, warnings: [], logs: [] };
	device._getHubDeviceValues = async () => status;
	device.setAvailable = async () => {};
	device.setCapabilityValue = async (capability, value) =>
	{
		calls.values[capability] = value;
	};
	device.unsetWarning = async () => {};
	device.setWarning = async (warning) =>
	{
		calls.warnings.push(warning);
	};
	device.error = (err) => { throw err; };
	device.homey = {
		app: {
			updateLog: (message) => calls.logs.push(message),
			varToString: (value) => JSON.stringify(value),
		},
	};
	return { device, calls };
}

async function run()
{
	const withBattery = fixture({ battery: 84 });
	await withBattery.device.getHubDeviceValues();
	assert.equal(withBattery.calls.values.measure_battery, 84);
	assert.equal(withBattery.calls.warnings.length, 0);

	const emptyBattery = fixture({ battery: 0 });
	await emptyBattery.device.getHubDeviceValues();
	assert.equal(emptyBattery.calls.values.measure_battery, 0);

	const withoutBattery = fixture({});
	await withoutBattery.device.getHubDeviceValues();
	assert.equal(Object.prototype.hasOwnProperty.call(withoutBattery.calls.values, 'measure_battery'), false);
	assert.equal(withoutBattery.calls.warnings.length, 0);

	const motionEvent = fixture({});
	let imageUpdate;
	const updateEventImage = motionEvent.device.updateEventImage.bind(motionEvent.device);
	motionEvent.device.updateEventImage = (imageUrl) =>
	{
		imageUpdate = updateEventImage(imageUrl);
		return imageUpdate;
	};
	let imageAttempts = 0;
	httpsGet = (url, callback) =>
	{
		motionEvent.calls.requestedImageUrl = url;
		imageAttempts++;
		const request = new EventEmitter();
		request.setTimeout = () => {};
		request.destroy = (err) => request.emit('error', err);

		const response = new EventEmitter();
		response.statusCode = (imageAttempts <= 4) ? 404 : 200;
		response.headers = { 'content-type': (imageAttempts <= 4) ? 'application/xml' : 'image/jpeg' };
		response.resume = () => {};
		response.destroy = (err) => response.emit('error', err);
		callback(response);
		process.nextTick(() =>
		{
			response.emit('data', Buffer.from((imageAttempts <= 4)
				? '<Error><Code>NoSuchKey</Code></Error>'
				: 'fake image'));
			response.emit('end');
		});
		return request;
	};
	motionEvent.device.getData = () => ({ id: 'B0E9FE7FE1F0' });
	motionEvent.device.getSetting = () => 10;
	const image = {
		setStream: (callback) => { motionEvent.calls.imageStream = callback; },
		update: async () => { motionEvent.calls.imageUpdated = true; },
	};
	motionEvent.device.homey.images = {
		createImage: async () => image,
	};
	motionEvent.device.setCameraImage = async (id, title, receivedImage) =>
	{
		motionEvent.calls.cameraImage = { id, title, image: receivedImage };
	};
	motionEvent.device.homey.setTimeout = (callback, delay) =>
	{
		motionEvent.calls.motionTimer = { callback, delay };
		return motionEvent.calls.motionTimer;
	};
	motionEvent.device.homey.clearTimeout = () => {};
	await motionEvent.device.processWebhookMessage({
		eventType: 'changeReport',
		context: {
			deviceMac: 'B0E9FE7FE1F0',
			humanEvent: {
				detectionType: 'motion',
				img: 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/doorbell-event.jpg',
			},
		},
	});
	assert.equal(motionEvent.calls.values.alarm_motion, true);
	assert.equal(motionEvent.calls.motionTimer.delay, 10000);
	await imageUpdate;
	assert.equal(motionEvent.calls.requestedImageUrl, 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/doorbell-event.jpg');
	assert.equal(imageAttempts, 5);
	assert.deepEqual(retryDelays, [1000, 2000, 4000, 8000]);
	assert.equal(motionEvent.calls.imageUpdated, true);
	assert.equal(motionEvent.calls.cameraImage.id, 'latest_event');
	assert.equal(motionEvent.calls.cameraImage.title, 'Latest event');
	assert.equal(motionEvent.calls.cameraImage.image, image);
	let servedImage;
	motionEvent.calls.imageStream({ end: (data) => { servedImage = data; } });
	assert.equal(servedImage.toString(), 'fake image');

	let finishDoorbellImage;
	motionEvent.device.updateEventImage = () => new Promise((resolve) => { finishDoorbellImage = resolve; });
	await motionEvent.device.processWebhookMessage({
		context: {
			deviceMac: 'B0E9FE7FE1F0',
			motionEvent: { detectionType: 'motion', img: 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg' },
		},
	});
	assert.equal(motionEvent.calls.values.alarm_motion, true);
	finishDoorbellImage();
	motionEvent.device.updateEventImage = (imageUrl) =>
	{
		imageUpdate = updateEventImage(imageUrl);
		return imageUpdate;
	};

	motionEvent.device.getSetting = () => 10;
	motionEvent.device.homey.setTimeout = (callback, delay) =>
	{
		motionEvent.calls.doorbellTimer = { callback, delay };
		return motionEvent.calls.doorbellTimer;
	};
	motionEvent.device.homey.clearTimeout = () => {};
	await motionEvent.device.processWebhookMessage({
		context: {
			deviceMac: 'B0E9FE7FE1F0',
			ringEvent: {
				detectionType: 'ring',
				img: 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/doorbell-ring.jpg',
			},
		},
	});
	await imageUpdate;
	assert.equal(motionEvent.calls.values.alarm_generic, true);
	assert.equal(motionEvent.calls.doorbellTimer.delay, 5000);
	motionEvent.calls.doorbellTimer.callback();
	assert.equal(motionEvent.calls.values.alarm_generic, false);

	await motionEvent.device.processWebhookMessage({
		context: {
			deviceMac: 'B0E9FE7FE1F0',
			press: true,
		},
	});
	assert.equal(motionEvent.calls.values.alarm_generic, true);
	motionEvent.calls.doorbellTimer.callback();
	assert.equal(motionEvent.calls.values.alarm_generic, false);
	assert.equal(imageAttempts, 6);

	await motionEvent.device.updateEventImage('https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg');
	assert.equal(motionEvent.calls.requestedImageUrl, 'https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg');
	assert.equal(imageAttempts, 7);

	await motionEvent.device.updateEventImage('https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com.example.com/event.jpg');
	assert.equal(imageAttempts, 7);
	assert.match(motionEvent.calls.logs.pop(), /Unsupported event image URL/);

	const missingImage = fixture({});
	let missingAttempts = 0;
	missingImage.device.downloadEventImage = async () =>
	{
		missingAttempts++;
		const error = new Error('not found');
		error.statusCode = 404;
		throw error;
	};
	retryDelays.length = 0;
	await missingImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/missing.jpg');
	assert.equal(missingAttempts, 7);
	assert.deepEqual(retryDelays, [1000, 2000, 4000, 8000, 15000, 30000]);
	assert.match(missingImage.calls.logs.pop(), /not found/);

	const unavailableImage = fixture({});
	let failedAttempts = 0;
	unavailableImage.device.downloadEventImage = async () =>
	{
		failedAttempts++;
		const error = new Error('access denied');
		error.statusCode = 403;
		throw error;
	};
	await unavailableImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/denied.jpg');
	assert.equal(failedAttempts, 1);
	assert.match(unavailableImage.calls.logs.pop(), /access denied/);

	const newerImage = fixture({});
	let finishOldDownload;
	newerImage.device.downloadEventImage = (imageUrl) => (imageUrl.includes('old.jpg')
		? new Promise((resolve) => { finishOldDownload = resolve; })
		: Promise.resolve(Buffer.from('new')));
	newerImage.device.homey.images = {
		createImage: async () => ({
			setStream: (callback) => { newerImage.calls.imageStream = callback; },
			update: async () => {},
		}),
	};
	newerImage.device.setCameraImage = async () => {};
	const oldUpdate = newerImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/old.jpg');
	await newerImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/new.jpg');
	finishOldDownload(Buffer.from('old'));
	await oldUpdate;
	let latestImage;
	newerImage.calls.imageStream({ end: (data) => { latestImage = data; } });
	assert.equal(latestImage.toString(), 'new');

	const supersededImage = fixture({});
	let oldAttempts = 0;
	supersededImage.device.downloadEventImage = async (imageUrl) =>
	{
		if (!imageUrl.includes('old.jpg')) return Buffer.from('new');
		oldAttempts++;
		const error = new Error('not found');
		error.statusCode = 404;
		throw error;
	};
	supersededImage.device.homey.images = {
		createImage: async () => ({ setStream: () => {}, update: async () => {} }),
	};
	supersededImage.device.setCameraImage = async () => {};
	const supersededUpdate = supersededImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/old.jpg');
	await supersededImage.device.updateEventImage('https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/new.jpg');
	await supersededUpdate;
	assert.equal(oldAttempts, 1);
	assert.equal(supersededImage.calls.logs.length, 0);

	const doorbell = fixture({});
	const timers = [];
	const clearedTimers = [];
	let humanTriggers = 0;
	let doorbellTriggers = 0;
	function HubDriver() {}
	HubDriver.prototype.onOAuth2Init = () => {};
	const driverModule = { exports: {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../drivers/video_doorbell/driver.js'), 'utf8'), {
		module: driverModule,
		require: (name) =>
		{
			if (name === '../hub_driver') return HubDriver;
			throw new Error(`Unexpected dependency: ${name}`);
		},
	});
	const VideoDoorbellDriver = driverModule.exports;
	const driver = new VideoDoorbellDriver();
	driver.log = () => {};
	driver.homey = {
		flow: {
			getDeviceTriggerCard: (id) =>
			{
				assert.ok(['video_doorbell_human_detected', 'video_doorbell_pressed'].includes(id));
				return {
					trigger: async (device) =>
					{
						assert.equal(device, doorbell.device);
						if (id === 'video_doorbell_human_detected')
						{
							assert.equal(doorbell.calls.values.alarm_human, true);
							humanTriggers++;
						}
						else
						{
							assert.equal(doorbell.calls.values.alarm_generic, true);
							doorbellTriggers++;
						}
					},
				};
			},
		},
	};
	await driver.onOAuth2Init();
	doorbell.device.getData = () => ({ id: 'doorbell-id' });
	doorbell.device.getSetting = () => 10;
	doorbell.device.updateEventImage = async (imageUrl) => { doorbell.calls.imageUrl = imageUrl; };
	doorbell.device.driver = driver;
	doorbell.device.homey.setTimeout = (callback, delay) =>
	{
		const timer = { callback, delay };
		timers.push(timer);
		return timer;
	};
	doorbell.device.homey.clearTimeout = (timer) => { clearedTimers.push(timer); };
	const humanContext = {
		deviceMac: 'doorbell-id',
		battery: 97,
		humanEvent: { detectionType: 'human', img: 'https://example.com/human.jpg' },
	};
	await doorbell.device.processWebhookMessage({ context: humanContext });
	assert.equal(doorbell.calls.values.alarm_human, true);
	assert.equal(doorbell.calls.values.alarm_motion, undefined);
	assert.equal(doorbell.calls.values.measure_battery, 97);
	assert.equal(doorbell.calls.imageUrl, humanContext.humanEvent.img);
	assert.equal(humanTriggers, 1);
	assert.equal(timers[0].delay, 10000);

	await doorbell.device.processWebhookMessage({ context: humanContext });
	assert.equal(humanTriggers, 2);
	assert.equal(clearedTimers[0], timers[0]);
	timers[1].callback();
	assert.equal(doorbell.calls.values.alarm_human, false);

	const doorbellMotion = {
		deviceMac: 'doorbell-id',
		motionEvent: { detectionType: 'motion', img: 'https://example.com/motion.jpg' },
	};
	await doorbell.device.processWebhookMessage({ context: doorbellMotion });
	assert.equal(doorbell.calls.values.alarm_motion, true);
	assert.equal(doorbell.calls.values.alarm_human, false);
	assert.equal(doorbell.calls.imageUrl, doorbellMotion.motionEvent.img);
	assert.equal(humanTriggers, 2);
	timers[2].callback();
	assert.equal(doorbell.calls.values.alarm_motion, false);

	await doorbell.device.processWebhookMessage({ context: { deviceMac: 'doorbell-id', detectionState: 'DETECTED' } });
	assert.equal(doorbell.calls.values.alarm_motion, true);
	await doorbell.device.processWebhookMessage({ context: { deviceMac: 'doorbell-id', detectionState: 'NOT_DETECTED' } });
	assert.equal(doorbell.calls.values.alarm_motion, false);
	await doorbell.device.processWebhookMessage({ context: { ...humanContext, deviceMac: 'other-id' } });
	assert.equal(humanTriggers, 2);
	await doorbell.device.processWebhookMessage({ context: { deviceMac: 'doorbell-id', humanEvent: { detectionType: 'other' } } });
	assert.equal(humanTriggers, 2);

	await doorbell.device.processWebhookMessage({
		context: { deviceMac: 'doorbell-id', ringEvent: { detectionType: 'ring' } },
	});
	assert.equal(doorbellTriggers, 1);
	await doorbell.device.processWebhookMessage({
		context: { deviceMac: 'doorbell-id', press: true },
	});
	assert.equal(doorbellTriggers, 2);

	await doorbell.device.processWebhookMessage({
		context: { ...humanContext, motionEvent: doorbellMotion.motionEvent },
	});
	assert.equal(doorbell.calls.values.alarm_motion, true);
	assert.equal(doorbell.calls.values.alarm_human, true);
	assert.equal(humanTriggers, 3);
	const { humanTimer } = doorbell.device;
	await doorbell.device.onSettings({ changedKeys: ['duration'] });
	assert.ok(clearedTimers.includes(humanTimer));
	assert.equal(doorbell.calls.values.alarm_human, false);

	const existingDoorbell = fixture({});
	cameraBaseModule.exports.prototype.onInit = async () => {};
	const capabilities = new Set(['motion_enabled']);
	existingDoorbell.device.hasCapability = (capability) => capabilities.has(capability);
	existingDoorbell.device.addCapability = async (capability) => { capabilities.add(capability); };
	existingDoorbell.device.registerCapabilityListener = () => {};
	existingDoorbell.device.getData = () => ({ id: 'doorbell-id' });
	existingDoorbell.device.homey.app.registerHomeyWebhook = async () => {};
	existingDoorbell.device.registerVideoStream = async () => {};
	existingDoorbell.device.log = () => {};
	await existingDoorbell.device.onInit();
	assert.ok(capabilities.has('alarm_human'));
	assert.equal(existingDoorbell.calls.values.alarm_human, false);

	for (const DeviceClass of [CameraHubDevice, CameraPlusHubDevice])
	{
		const camera = fixture({}, DeviceClass);
		camera.device.getData = () => ({ id: 'camera-id' });
		camera.device.getSetting = () => 10;
		camera.device.updateEventImage = async (imageUrl) => { camera.calls.imageUrl = imageUrl; };
		camera.device.homey.setTimeout = (callback, delay) => ({ callback, delay });
		camera.device.homey.clearTimeout = () => {};
		const context = {
			deviceMac: 'camera-id',
			humanEvent: {
				detectionType: 'human',
				img: 'https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg',
			},
		};
		await camera.device.processWebhookMessage({ context });
		assert.equal(camera.calls.values.alarm_motion, true);
		assert.equal(camera.calls.imageUrl, context.humanEvent.img);
		assert.equal(camera.device.motionTimer.delay, 10000);
		camera.device.motionTimer.callback();
		assert.equal(camera.calls.values.alarm_motion, false);

		let finishImage;
		camera.device.updateEventImage = () => new Promise((resolve) => { finishImage = resolve; });
		const processing = camera.device.processWebhookMessage({ context });
		assert.equal(camera.calls.values.alarm_motion, true);
		await processing;
		finishImage();

		camera.device.updateEventImage = async (imageUrl) => { camera.calls.imageUrl = imageUrl; };
		camera.calls.values.alarm_motion = false;
		const motionContext = {
			deviceMac: 'camera-id',
			deviceType: 'WoCamKvs5mp',
			motionEvent: {
				detectionType: 'motion',
				img: 'https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/motion.jpg',
				startTimestamp: 1796164890,
			},
		};
		await camera.device.processWebhookMessage({ context: motionContext });
		assert.equal(camera.calls.values.alarm_motion, true);
		assert.equal(camera.calls.imageUrl, motionContext.motionEvent.img);
		assert.equal(camera.device.motionTimer.delay, 10000);
		camera.device.motionTimer.callback();
		assert.equal(camera.calls.values.alarm_motion, false);

		await camera.device.processWebhookMessage({ context: { deviceMac: 'camera-id', detectionState: 'DETECTED' } });
		assert.equal(camera.calls.values.alarm_motion, true);
		const activeTimer = camera.device.motionTimer;
		await camera.device.processWebhookMessage({ context: { deviceMac: 'camera-id', humanEvent: { detectionType: 'other' } } });
		assert.equal(camera.calls.values.alarm_motion, true);
		assert.equal(camera.device.motionTimer, activeTimer);
		await camera.device.processWebhookMessage({ context: { deviceMac: 'camera-id', detectionState: 'NOT_DETECTED' } });
		assert.equal(camera.calls.values.alarm_motion, false);
		camera.calls.imageUrl = null;
		await camera.device.processWebhookMessage({ context: { ...context, deviceMac: 'other-id' } });
		assert.equal(camera.calls.values.alarm_motion, false);
		assert.equal(camera.calls.imageUrl, null);
	}
}

run().catch((err) =>
{
	process.stderr.write(`${err.stack || err}\n`);
	process.exitCode = 1;
});
