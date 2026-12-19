'use strict';

const CameraStatusHubDevice = require('../../lib/camera_status_hub_device');

class SolarCameraHubDevice extends CameraStatusHubDevice
{

	async onInit()
	{
		await super.onInit();
		this.registerCapabilityListener('motion_enabled', this.enableMotion.bind(this));
		const { id } = this.getData();
		await this.homey.app.registerHomeyWebhook(id);
	}

	async enableMotion(value)
	{
		return this._operateDevice(value ? 'enableMotionDetection' : 'disableMotionDetection');
	}

	async onSettings({ changedKeys })
	{
		if (changedKeys.includes('duration') && this.motionTimer)
		{
			this.homey.clearTimeout(this.motionTimer);
			this.motionTimer = null;
			await this.setCapabilityValue('alarm_motion', false);
		}
	}

	async processWebhookMessage(message)
	{
		const context = message && message.context;
		if (!context || this.getData().id !== context.deviceMac)
		{
			return;
		}

		await super.processWebhookMessage(message);
		try
		{
			await this.updateCameraStatus(context);
		}
		catch (err)
		{
			this.homey.app.updateLog(`Solar camera webhook status error: ${err.message}`, 0, 'hub');
		}
	}

}

module.exports = SolarCameraHubDevice;
