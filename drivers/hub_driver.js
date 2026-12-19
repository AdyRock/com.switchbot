/* jslint node: true */

'use strict';

const { OAuth2Driver } = require('homey-oauth2app');

class HubDriver extends OAuth2Driver
{

	/**
	 * onPair is called when the pairing process starts.
	 * When a legacy API token and secret are configured, skip the OAuth2 login
	 * view and list the devices using the token instead. This keeps pairing
	 * working when the SwitchBot OAuth service is unavailable.
	 */
	onPair(socket)
	{
		const hasLegacyAuth = Boolean(this.homey.app.openToken && this.homey.app.openSecret);
		if (!hasLegacyAuth)
		{
			super.onPair(socket);
			return;
		}

		this.homey.app.updateLog('Pairing with legacy API token/secret; skipping OAuth2 login', 2, 'hub');

		socket.setHandler('showView', async (viewId) =>
		{
			if (viewId === 'login_oauth2')
			{
				// Skip the OAuth2 login view; the legacy token is used instead
				await socket.emit('authorized');
			}
		});

		socket.setHandler('list_devices', async () => this.onPairListDevices({ oAuth2Client: null }));
	}

	async getHUBDevices(oAuth2Client, type, RemoteList = false, requireHub = false, resolveUntypedDeviceType = null)
	{
		let response = null;

		if (process.env.DEBUG === '1')
		{
			const simData = this.homey.settings.get('simData');
			if (simData)
			{
				const bodyJSON = JSON.parse(simData);
				response = { body: bodyJSON, statusCode: 100 };
			}
		}

		if (response === null)
		{
			if (this.homey.app.openToken)
			{
				this.homey.app.updateLog('Getting devices using openToken', 2, 'hub');
				try
				{
					response = await this.homey.app.getHUBDevices();
				}
				catch (err)
				{
					this.homey.app.updateLog(`openToken device fetch failed: ${err.message}`, 0, 'hub');
					if (oAuth2Client)
					{
						this.homey.app.updateLog('Falling back to oAuth2Client for device retrieval', 2, 'hub');
						response = await oAuth2Client.getDevices();
					}
					else
					{
						throw err;
					}
				}

				if (!response && oAuth2Client)
				{
					this.homey.app.updateLog('openToken returned no data, falling back to oAuth2Client', 0, 'hub');
					response = await oAuth2Client.getDevices();
				}
			}
			else
			{
				this.homey.app.updateLog('Getting devices using oAuth2Client', 2, 'hub');
				response = await oAuth2Client.getDevices();
			}
		}

		if (response)
		{
			this.homey.app.updateLog(`Get devices: ${this.homey.app.varToString(response)}`, 2, 'hub');

			if (response.statusCode && response.statusCode !== 100)
			{
				this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${this.homey.app.varToString(response)}`, 0, 'hub');
				throw (new Error(`Invalid response code: ${response.statusCode}`));
			}

			let searchData = response.body;
			if (!searchData)
			{
				this.homey.app.updateLog('Response body is empty, using complete response as searchData', 0, 'hub');
				searchData = response;
			}

			this.homey.app.detectedDevices = this.homey.app.varToString(searchData);

			if (type === '')
			{
				// Called from settings screen so no need to process the data
				return this.homey.app.detectedDevices;
			}

			if (this.homey.app.BLEHub)
			{
				// Running on a Homey Pro
				this.homey.api.realtime('com.switchbot.detectedDevicesUpdated', { devices: this.homey.app.detectedDevices });
			}

			const devices = [];

			if (RemoteList)
			{
				this.homey.app.updateLog('Getting devices from infraredRemoteList', 2, 'hub');
				if (Array.isArray(searchData.infraredRemoteList))
				{
					// Create an array of devices
					for (const device of searchData.infraredRemoteList)
					{
						if ((device.remoteType === type) || (device.remoteType === (`DIY ${type}`)))
						{
							this.homey.app.updateLog('Found device: ', 'hub');
							this.homey.app.updateLog(this.homey.app.varToString(device), 'hub');

							let data = {};
							if (device.remoteType === (`DIY ${type}`))
							{
								data = {
									id: device.deviceId,
									diy: true,
									deviceName: device.deviceName,
									type: device.remoteType,
								};
							}
							else
							{
								data = {
									id: device.deviceId,
									deviceName: device.deviceName,
									type: device.remoteType,
								};
							}

							// Add this device to the table
							devices.push(
								{
									name: device.deviceName,
									data,
								},
							);
						}
					}
				}
			}
			else
				if (Array.isArray(searchData.deviceList))
				{
					// Log the complete list of devices
					this.homey.app.updateLog(`Searching deviceList for: ${type}`, 'hub');

					// Create an array of devices
					for (const device of searchData.deviceList)
					{
						let { deviceType } = device;
						if (!deviceType && resolveUntypedDeviceType && device.deviceId)
						{
							deviceType = await resolveUntypedDeviceType(device, oAuth2Client);
						}
						let found = false;
						if (Array.isArray(type))
						{
							found = (type.findIndex((typeEntry) => typeEntry === deviceType) >= 0);
						}
						else
						{
							found = (deviceType === type);
						}

						if (!found)
						{
							if (type === 'Curtain')
							{
								found = ((!deviceType) && (device.master === true));
							}
						}

						if (found)
						{
							if (((device.master === undefined) || (device.master === true)) && (!requireHub || (deviceType && deviceType.includes('Hub')) || device.hubDeviceId !== ''))
							{
								this.homey.app.updateLog('Found device: ', 'hub');
								this.homey.app.updateLog(this.homey.app.varToString(device), 'hub');

								let data = {};
								data = {
									id: device.deviceId,
									type: deviceType,
									deviceName: device.deviceName,
								};

								// Add this device to the table
								devices.push(
									{
										name: device.deviceName,
										data,
									},
								);
							}
							else
								if (device.master)
								{
									this.homey.app.updateLog(`Device ${device.deviceName} found but it is a sub-device and will be ignored`, 2, 'hub');
								}
								else
								{
									this.homey.app.updateLog(`Device ${device.deviceName} found but a hub id required but not defined so it will be ignored`, 2, 'hub');
								}
						}
					}
				}
				else
				{
					this.homey.app.updateLog(`searchData.deviceList is not an array: ${this.homey.app.varToString(searchData.deviceList)}`, 0, 'hub');
				}
			this.homey.app.updateLog(`Devices found: ${this.homey.app.varToString(devices)}`, 2, 'hub');
			return devices;
		}

		this.homey.app.updateLog('Getting API Key returned NULL', 0, 'hub');
		throw (new Error('HTTPS Error: Nothing returned'));
	}

	async getScenes(oAuth2Client)
	{
		if (!oAuth2Client)
		{
			// Legacy token/secret pairing; the hub interface returns pre-mapped scene devices
			return this.homey.app.hub.getScenes();
		}

		const response = await oAuth2Client.getScenes();
		if (response)
		{
			if (response.statusCode && response.statusCode !== 100)
			{
				this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${this.homey.app.varToString(response)}`, 0, 'hub');
				throw (new Error(`Invalid response code: ${response.statusCode}`));
			}

			let searchData = response.body;
			if (!searchData)
			{
				searchData = response;
			}

			this.homey.app.detectedDevices = this.homey.app.varToString(searchData);
			if (this.homey.app.BLEHub)
			{
				this.homey.api.realtime('com.switchbot.detectedDevicesUpdated', { devices: this.homey.app.detectedDevices });
			}

			const devices = [];

			if (Array.isArray(searchData))
			{
				// Create an array of devices
				for (const device of searchData)
				{
					this.homey.app.updateLog('Found device: ', 'hub');
					this.homey.app.updateLog(this.homey.app.varToString(device), 'hub');

					let data = {};
					data = {
						id: device.sceneId,
					};

					// Add this device to the table
					devices.push(
						{
							name: device.sceneName,
							data,
						},
					);
				}
			}
			return devices;
		}

		this.homey.app.updateLog('Getting API Key returned NULL', 0, 'hub');
		throw (new Error('HTTPS Error: Nothing returned'));
	}

}

module.exports = HubDriver;
