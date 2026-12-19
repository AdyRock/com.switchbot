/* jslint node: true */

'use strict';

const HubDriver = require('../hub_driver');

class HubCameraDriver extends HubDriver
{

	/**
	 * onOAuth2Init is called when the driver is initialized.
	 */
	async onOAuth2Init()
	{
		super.onOAuth2Init();
		this.log('HubPresenceDriver has been initialized');
	}

	async onPairListDevices({ oAuth2Client })
	{
		return this.getHUBDevices(oAuth2Client, ['Pan/Tilt Cam Plus 3K', 'Outdoor Pan/Tilt Cam 3K F0', 'Outdoor PTC 3K'], false, false, this.resolveUntypedCameraType.bind(this));
	}

	async resolveUntypedCameraType(device, oAuth2Client)
	{
		if (this.homey.app.isRateLimited())
		{
			throw new Error(this.homey.app.getRateLimitWarningText());
		}

		try
		{
			const client = this.homey.app.openToken ? this.homey.app.hub : oAuth2Client;
			if (!client)
			{
				throw new Error('No API key or OAuth client available');
			}
			const response = await client.getDeviceData(device.deviceId);
			if (!response || response.statusCode !== 100)
			{
				throw new Error(`Status request failed: ${response ? response.statusCode : 'empty response'}`);
			}
			return response.body && response.body.deviceType;
		}
		catch (err)
		{
			if (this.homey.app.isRateLimited())
			{
				throw err;
			}
			this.homey.app.updateLog(`Could not identify untyped camera candidate ${device.deviceId}: ${err.message}`, 1, 'hub');
			return null;
		}
	}

}

module.exports = HubCameraDriver;
