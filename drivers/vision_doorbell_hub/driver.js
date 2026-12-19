'use strict';

const HubDriver = require('../hub_driver');

class VisionDoorbellHubDriver extends HubDriver
{

	async onPairListDevices({ oAuth2Client })
	{
		return this.getHUBDevices(oAuth2Client, 'Vision Doorbell', false, false);
	}

}

module.exports = VisionDoorbellHubDriver;
