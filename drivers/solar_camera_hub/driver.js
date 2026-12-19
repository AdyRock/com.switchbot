'use strict';

const HubDriver = require('../hub_driver');

class SolarCameraHubDriver extends HubDriver
{

	async onPairListDevices({ oAuth2Client })
	{
		return this.getHUBDevices(oAuth2Client, 'Solar Pan/Tilt Cam 2K', false, false);
	}

}

module.exports = SolarCameraHubDriver;
