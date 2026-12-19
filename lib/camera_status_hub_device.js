'use strict';

const CameraEventHubDevice = require('./camera_event_hub_device');

class CameraStatusHubDevice extends CameraEventHubDevice
{

	async updateCameraStatus(data)
	{
		if (!data || typeof data !== 'object')
		{
			throw new Error('Camera status response was empty');
		}

		if (data.battery !== undefined && data.battery !== null && this.hasCapability('measure_battery'))
		{
			const battery = this.normalizeBatteryPercentage(data.battery);
			if (battery === null)
			{
				throw new Error('Invalid camera battery level');
			}
			await this.setCapabilityValue('measure_battery', battery);
		}
		if (data.online !== undefined && data.online !== null && this.hasCapability('alarm_generic'))
		{
			if (typeof data.online !== 'boolean')
			{
				throw new Error('Invalid camera online state');
			}
			await this.setCapabilityValue('alarm_generic', !data.online);
		}
		if (!this.eventImagePending && data.latestImage && typeof data.latestImage.imageUrl === 'string' && data.latestImage.imageUrl)
		{
			this.updateEventImage(data.latestImage.imageUrl).catch(this.error);
		}
	}

	async getHubDeviceValues()
	{
		try
		{
			const data = await this._getHubDeviceValues();
			await this.updateCameraStatus(data);
			await this.setAvailable();
			await this.unsetWarning();
		}
		catch (err)
		{
			this.homey.app.updateLog(`Camera status request failed: ${err.message}`, 0, 'hub');
			await this.setWarning(err.message);
		}
	}

	async pollHubDeviceValues()
	{
		await this.getHubDeviceValues();
		return true;
	}

}

module.exports = CameraStatusHubDevice;
