/* jslint node: true */

'use strict';

const HubDriver = require('../hub_driver');

class VideoDoorBellDriver extends HubDriver
{

	/**
	 * onOAuth2Init is called when the driver is initialized.
	 */
	async onOAuth2Init()
	{
		super.onOAuth2Init();
		this.humanDetectedTrigger = this.homey.flow.getDeviceTriggerCard('video_doorbell_human_detected');
		this.doorbellPressedTrigger = this.homey.flow.getDeviceTriggerCard('video_doorbell_pressed');
		this.log('VideoDoorBellDriver has been initialized');
	}

	async onPairListDevices({ oAuth2Client })
	{
		return this.getHUBDevices(oAuth2Client, 'Video Doorbell', false, false);
	}

}

module.exports = VideoDoorBellDriver;
