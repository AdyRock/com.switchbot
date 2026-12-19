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
vm.runInNewContext(cameraBaseSource, {
	module: cameraBaseModule,
	Buffer,
	setTimeout: (callback) =>
	{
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

function loadDevice(relativePath)
{
	const source = fs.readFileSync(path.join(__dirname, relativePath), 'utf8');
	const deviceModule = { exports: {} };
	vm.runInNewContext(source, {
		module: deviceModule,
		require: (name) =>
		{
			if (name === '../../lib/camera_event_hub_device') return cameraBaseModule.exports;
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
	let imageAttempts = 0;
	httpsGet = (url, callback) =>
	{
		motionEvent.calls.requestedImageUrl = url;
		imageAttempts++;
		const request = new EventEmitter();
		request.setTimeout = () => {};
		request.destroy = (err) => request.emit('error', err);

		const response = new EventEmitter();
		response.statusCode = (imageAttempts === 1) ? 404 : 200;
		response.headers = { 'content-type': (imageAttempts === 1) ? 'application/xml' : 'image/jpeg' };
		response.resume = () => {};
		response.destroy = (err) => response.emit('error', err);
		callback(response);
		process.nextTick(() =>
		{
			response.emit('data', Buffer.from((imageAttempts === 1)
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
	assert.equal(motionEvent.calls.requestedImageUrl, 'https://camera-images-eu-prod.s3.eu-central-1.amazonaws.com/doorbell-event.jpg');
	assert.equal(imageAttempts, 2);
	assert.equal(motionEvent.calls.imageUpdated, true);
	assert.equal(motionEvent.calls.cameraImage.id, 'latest_event');
	assert.equal(motionEvent.calls.cameraImage.title, 'Latest event');
	assert.equal(motionEvent.calls.cameraImage.image, image);
	let servedImage;
	motionEvent.calls.imageStream({ end: (data) => { servedImage = data; } });
	assert.equal(servedImage.toString(), 'fake image');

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
	assert.equal(motionEvent.calls.values.alarm_generic, true);
	assert.equal(motionEvent.calls.doorbellTimer.delay, 10000);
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
	assert.equal(imageAttempts, 3);

	await motionEvent.device.updateEventImage('https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg');
	assert.equal(motionEvent.calls.requestedImageUrl, 'https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com/event.jpg');
	assert.equal(imageAttempts, 4);

	await motionEvent.device.updateEventImage('https://kvs-event-shortcut-eu-prod.s3.eu-central-1.amazonaws.com.example.com/event.jpg');
	assert.equal(imageAttempts, 4);
	assert.match(motionEvent.calls.logs.pop(), /Unsupported event image URL/);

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
		finishImage();
		await processing;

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
