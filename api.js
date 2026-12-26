/* jslint node: true */

'use strict';

module.exports = {
	async getLog({ homey, query })
	{
		return homey.app.getDiagnosticLogSnapshot().log;
	},
	async getLogEntries({ homey, query })
	{
		return homey.app.getDiagnosticLogSnapshot(Boolean(query && query.fullExport === 'true'));
	},
	async getLogFilterOptions({ homey, query })
	{
		return homey.app.getLogFilterOptions();
	},
	async getDetect({ homey, query })
	{
		try
		{
			const devices = await homey.app.getHUBDevices();
			if (!devices)
			{
				throw new Error('SwitchBot returned no HUB device data');
			}
			const deviceLog = await homey.app.varToString(devices);
			if (typeof deviceLog !== 'string')
			{
				throw new Error('Unable to format the HUB device list');
			}
			homey.app.detectedDevices = deviceLog;
			return { success: true, devices: deviceLog };
		}
		catch (err)
		{
			const message = err.message || String(err);
			homey.app.updateLog(`HUB device list request failed: ${message}`, 0, 'hub');
			homey.app.detectedDevices = message;
			return { success: false, error: message };
		}
	},
	async getBLEStatistics({ homey, query })
	{
		return homey.app.getBLEStatistics();
	},
	async getESP32Hubs({ homey, query })
	{
		if (!homey.app.BLEHub)
		{
			return { enabled: false, hubs: [] };
		}
		return { enabled: homey.app.BLEHub.enableBLEHub, hubs: await homey.app.BLEHub.getSettingsSnapshot() };
	},
	async clearBLEStatistics({ homey, query })
	{
		homey.app.clearBLEStatistics(true);
		return 'OK';
	},
	async getDetectedBLEDevices({ homey, query })
	{
		if (homey.app.isBLEInitialising())
		{
			return { initialising: true, devices: [] };
		}

		return { initialising: false, devices: await homey.app.getDetectedBLEDevices() };
	},
	async getAllDetectedBLEDevices({ homey, query })
	{
		return homey.app.getAllDetectedBLEDevices();
	},
	async getBLEAdvertisementSettings({ homey, query })
	{
		return homey.app.getBLEAdvertisementSettings();
	},
	async clearAllDetectedBLEDevices({ homey, query })
	{
		homey.app.clearAllDetectedBLEDevices();
		return 'OK';
	},
	async GetDriverSupportMatrix({ homey, body })
	{
		return homey.app.getDriverSupportMatrix((body && body.mode) || 'hub');
	},
	async SendUnsupportedDevices({ homey, body })
	{
		return homey.app.sendUnsupportedDevices(body && body.unsupportedDevices);
	},
	async clearLog({ homey, query })
	{
		homey.app.diagnosticLog = null;
		homey.app.scheduleDiagnosticLogUpdate();
		return 'OK';
	},
	async SendDeviceLog({ homey, query })
	{
		return homey.app.sendLog('deviceLog');
	},
	async SendInfoLog({ homey, body })
	{
		const contact = body && typeof body.contact === 'string' ? body.contact.trim() : '';
		const description = body && typeof body.description === 'string' ? body.description.trim() : '';
		if (!contact || !description || contact.length > 500 || description.length > 5000)
		{
			throw new Error('Provide contact information (up to 500 characters) and an issue description (up to 5000 characters).');
		}
		if (!homey.app.getDiagnosticLogSnapshot(true).entries.length)
		{
			throw new Error('No captured diagnostic log to send.');
		}
		const result = await homey.app.sendLog('infoLog', undefined, undefined, undefined, { contact, description });
		if (!result || result.message !== 'OK')
		{
			const error = result && result.error;
			const detail = typeof error === 'string' ? error : (error && error.message);
			const safeDetail = homey.app.redactSensitiveLogData(typeof detail === 'string' ? detail : '');
			throw new Error(`Unable to send the diagnostic log.${safeDetail ? ` ${safeDetail}` : ''} Please try again.`);
		}
		return { message: 'OK' };
	},
	async SendStatusLog({ homey, query })
	{
		return homey.app.sendLog('statusLog');
	},
	async clearStatusLog({ homey, query })
	{
		homey.app.deviceStatusLog = '';
		return 'OK';
	},
	async newData({ homey, body })
	{
		if (homey.app.BLEHub)
		{
			homey.app.BLEHub.newBLEHubData(body);
		}
		return 'OK';
	},
	async requestDeviceStatus({ homey, query })
	{
		const retval = await homey.app.getDeviceStatus(query.deviceId);
		const data = JSON.stringify(retval, null, 2);
		homey.app.deviceStatusLog += data;
		return homey.app.deviceStatusLog;
	},
	async checkOAuthStatus({ homey, query })
	{
		const savedSessions = await homey.app.getSavedOAuth2Sessions();
		const hasSession = Object.values(savedSessions || {}).some((session) => (
			session && session.configId !== 'ble-account'
		));
		return { hasOAuthSession: hasSession };
	},
	async checkBLEOAuthStatus({ homey, query })
	{
		return homey.app.getBLEAccountOAuthStatus();
	},
	async getSettingsOAuthFlowStatus({ homey, query })
	{
		return homey.app.getSettingsOAuthFlowStatus(query.flowId);
	},
	async startOAuth2Flow({ homey, query })
	{
		try
		{
			const { authUrl, flowId } = await homey.app.startSettingsOAuthLogin();
			return {
				authUrl,
				flowId,
				success: true,
			};
		}
		catch (err)
		{
			return {
				success: false,
				error: err.message,
			};
		}
	},
	async startBLEOAuth2Flow({ homey, query })
	{
		try
		{
			const { authUrl, flowId } = await homey.app.startSettingsOAuthLogin('ble-account');
			return {
				authUrl,
				flowId,
				success: true,
			};
		}
		catch (err)
		{
			return {
				success: false,
				error: err.message,
			};
		}
	},
};
