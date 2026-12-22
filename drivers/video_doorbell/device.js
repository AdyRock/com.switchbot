/* jslint node: true */

'use strict';

const CameraEventHubDevice = require('../../lib/camera_event_hub_device');

const DOORBELL_PRESSED_DURATION_MS = 5000;

class VideoDoorBellDevice extends CameraEventHubDevice
{

	/**
	 * onInit is called when the device is initialized.
	 */
	async onInit()
	{
		await super.onInit();

		if (!this.hasCapability('alarm_human'))
		{
			await this.addCapability('alarm_human');
		}
		await this.setCapabilityValue('alarm_human', false);

		if (!this.hasCapability('motion_enabled'))
		{
			await this.addCapability('motion_enabled').catch(this.error);
			this.setCapabilityValue('motion_enabled', true).catch(this.error);
			this.enableMotion(true).catch(this.error);
		}
		this.registerCapabilityListener('motion_enabled', this.enableMotion.bind(this));

		const dd = this.getData();
		this.homey.app.registerHomeyWebhook(dd.id).catch(this.error);

		this.video = null;
		this.eventImage = null;
		this.registerVideoStream().catch(this.error);

		this.log('VideoDoorBellDevice has been initialising');
	}

	/**
	 * onAdded is called when the user adds the device, called just after pairing.
	 */
	async onAdded()
	{
		this.log('VideoDoorBellDevice has been added');
		this.setCapabilityValue('motion_enabled', true).catch(this.error);
		this.enableMotion(true).catch(this.error);
	}

	/**
	 * onRenamed is called when the user updates the device's name.
	 * This method can be used this to synchronise the name to the device.
	 * @param {string} name The new name
	 */
	async onRenamed(name)
	{
		this.log('VideoDoorBellDevice was renamed');
	}

	async onSettings({ oldSettings, newSettings, changedKeys })
	{
		if (changedKeys.indexOf('duration') >= 0)
		{
			if (this.motionTimer)
			{
				this.homey.clearTimeout(this.motionTimer);
				this.setCapabilityValue('alarm_motion', false).catch(this.error);
			}
			if (this.humanTimer)
			{
				this.homey.clearTimeout(this.humanTimer);
				this.humanTimer = null;
				this.setCapabilityValue('alarm_human', false).catch(this.error);
			}
		}
		if ((changedKeys.indexOf('ip') >= 0) || (changedKeys.indexOf('username') >= 0) || (changedKeys.indexOf('password') >= 0))
		{
			this.registerVideoStream().catch(this.error);
		}
	}

	async enableMotion(value, opts)
	{
		const command = value ? 'enableMotionDetection' : 'disableMotionDetection';
		return this._operateDevice(command);
	}

	async registerVideoStream()
	{
		try
		{
			const previousVideo = this.video;
			this.video = null;

			if (previousVideo)
			{
				try
				{
					await this.homey.videos.unregisterVideo(previousVideo);
				}
				catch (err)
				{
					this.homey.app.updateLog(`Failed to unregister existing doorbell video stream: ${err.message}`, 0, 'hub');
				}
			}

			if ((typeof this.homey.hasFeature === 'function') && this.homey.hasFeature('camera-streaming'))
			{
				const settings = this.getSettings();
				const data = this.getData();

				if (settings.username && settings.password && settings.ip)
				{
					this.homey.app.updateLog(`Registering Now video stream (${this.name})`, 'hub');
					this.video = await this.homey.videos.createVideoRTSP();
					this.video.registerVideoUrlListener(async () =>
					{
						const url = `rtsp://${settings.username}:${settings.password}@${settings.ip}:554/${data.id}/live1`;
						this.homey.app.updateLog(`Setting Live video stream to ${url}`, 'hub');
						return { url };
					});

					try
					{
						await this.setCameraVideo('live_video', 'Live Video', this.video);
						this.homey.app.updateLog(`registered Now video stream (${this.name})`, 'hub');
					}
					catch (err)
					{
						this.homey.app.updateLog(`Failed to set doorbell video stream: ${err.message}`, 0, 'hub');
					}
				}
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`registerVideoStream error: ${err.message}`, 0, 'hub');
		}
	}

	async getHubDeviceValues()
	{
		try
		{
			const data = await this._getHubDeviceValues();
			if (data)
			{
				this.setAvailable();
				this.homey.app.updateLog(`Video Doorbell Hub got: ${this.homey.app.varToString(data)}`, 3, 'hub');
				if ((typeof data.battery !== 'undefined') && (data.battery !== null))
				{
					this.setCapabilityValue('measure_battery', data.battery).catch(this.error);
				}
			}
			this.unsetWarning().catch(this.error);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Video Doorbell getHubDeviceValues: ${this.homey.app.varToString(err.message)}`, 0, 'hub');
			this.setWarning(err.message).catch(this.error);
		}
	}

	async processWebhookMessage(message)
	{
		try
		{
			const dd = this.getData();
			if (dd.id === message.context.deviceMac)
			{
				// message is for this device
				const { detectionState, humanEvent, motionEvent, ringEvent } = message.context;
				const motionDetectedEvent = (humanEvent && humanEvent.detectionType === 'motion')
					|| (motionEvent && motionEvent.detectionType === 'motion');
				if (detectionState || motionDetectedEvent)
				{
					const motionDetected = detectionState ? detectionState === 'DETECTED' : true;
					this.setCapabilityValue('alarm_motion', motionDetected).catch(this.error);
					if (this.motionTimer)
					{
						this.homey.clearTimeout(this.motionTimer);
					}
					this.motionTimer = this.homey.setTimeout(() =>
					{
						this.setCapabilityValue('alarm_motion', false).catch(this.error);
					}, this.getSetting('duration') * 1000);
				}

				if (humanEvent && humanEvent.detectionType === 'human')
				{
					await this.setCapabilityValue('alarm_human', true);
					if (this.humanTimer)
					{
						this.homey.clearTimeout(this.humanTimer);
					}
					this.humanTimer = this.homey.setTimeout(() =>
					{
						this.humanTimer = null;
						this.setCapabilityValue('alarm_human', false).catch(this.error);
					}, this.getSetting('duration') * 1000);
					this.driver.humanDetectedTrigger.trigger(this).catch(this.error);
				}

				const doorbellPressed = Boolean(message.context.press) || Boolean(message.context.ringEvent);
				if (doorbellPressed)
				{
					this.setCapabilityValue('alarm_generic', true).catch(this.error);
					if (this.driver && this.driver.doorbellPressedTrigger)
					{
						this.driver.doorbellPressedTrigger.trigger(this).catch(this.error);
					}
					if (this.doorbellTimer)
					{
						this.homey.clearTimeout(this.doorbellTimer);
					}
					this.doorbellTimer = this.homey.setTimeout(() =>
					{
						this.setCapabilityValue('alarm_generic', false).catch(this.error);
					}, DOORBELL_PRESSED_DURATION_MS);
				}

				this.setCapabilityValue('measure_battery', message.context.battery).catch(this.error);
				const eventImage = [humanEvent, motionEvent, ringEvent]
					.find((event) => event && typeof event.img === 'string');
				if (eventImage && typeof eventImage.img === 'string')
				{
					this.updateEventImage(eventImage.img).catch(this.error);
				}
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = VideoDoorBellDevice;
