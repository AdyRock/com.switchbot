/* jslint node: true */

'use strict';

if (process.env.DEBUG === '1')
{
	// eslint-disable-next-line node/no-unsupported-features/node-builtins, global-require
	require('inspector').open(9224, '0.0.0.0', true);
}

const Homey = require('homey');
const fs = require('fs').promises;
const path = require('path');
const tls = require('tls');
const zlib = require('zlib');
const { OAuth2App } = require('homey-oauth2app');
const nodemailer = require('nodemailer');
const HubInterface = require('./lib/hub_interface');
const BLEHubInterface = require('./lib/ble_hub_interface');
const SwitchBotOAuth2Client = require('./lib/SwitchBotOAuth2Client');
const DiagnosticLog = require('./lib/diagnostic_log');

// The diagnostic mail server presents a long-lived self-signed certificate
// (Synology, valid 2020-04-01 to 2039-12-18), so public CA validation cannot
// succeed. Pin the exact certificate instead of disabling validation: any
// other certificate (e.g. a MITM) is rejected.
const MAIL_SERVER_CERT_FINGERPRINT256 = '33:97:E2:C8:A3:DD:88:D6:39:55:3B:7D:1E:12:BD:3C:78:9C:49:5F:94:00:02:EA:B4:74:13:20:9D:31:05:52';

function createPinnedMailSocket(options, callback)
{
	const socket = tls.connect({
		host: options.host,
		port: options.port,
		servername: options.host,
		rejectUnauthorized: false,
	});
	socket.once('secureConnect', () =>
	{
		const cert = socket.getPeerCertificate();
		if (!cert || cert.fingerprint256 !== MAIL_SERVER_CERT_FINGERPRINT256)
		{
			callback(new Error('Diagnostic mail server certificate mismatch'));
			socket.destroy();
			return;
		}
		callback(null, { connection: socket, secured: true });
	});
	socket.once('error', (err) => callback(err));
	return socket;
}

const MINIMUM_POLL_INTERVAL = 15; // in Seconds
const SECONDS_PER_DAY = 86400;
const DAILY_API_QUOTA = 10000;
const COMMAND_API_OVERHEAD = 500;
const POLLING_DAILY_BUDGET = DAILY_API_QUOTA - COMMAND_API_OVERHEAD;
const RATE_LIMIT_BACKOFF_INITIAL_MS = 5 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60 * 1000;
const RATE_LIMIT_RESUME_JITTER_MS = 30 * 1000;
const DEFAULT_BLE_POLLING_INTERVAL_MINUTES = 0.5;
const MIN_BLE_POLLING_INTERVAL_MINUTES = 0.5;
const MAX_BLE_POLLING_INTERVAL_MINUTES = 15;
const BLE_ADVERTISEMENT_RATE_LIMIT_MS = 5000;
const BLE_ADVERTISEMENT_STALE_POLL_MS = 120000;
// SwitchBot BLE devices don't include service data in every advertisement interval, so a single scan
// window can miss a device that was recognised moments earlier. Keep recently-seen devices visible
// across "Scan Now" calls instead of dropping them the instant one scan misses their service data.
const DETECTED_BLE_DEVICE_STALE_MS = 5 * 60 * 1000;
// An active advertisement monitor stops homey.ble.discover()/find() returning service data for the
// device it covers, which breaks the polling fallback, so subscriptions default to off.
const BLE_ADVERTISEMENT_SUBSCRIPTIONS_DEFAULT = false;
// Background scan for installations with paired BLE devices; pairing can also refresh the cache on demand.
const BLE_DISCOVERY_CACHE_INTERVAL_MS = 60000;
const BLE_DISCOVERY_CACHE_SCAN_MS = 6000;
const BLE_DISCOVERY_CACHE_START_DELAY_MS = 2000;
// The drivers may not be loaded when the first attempt runs, so retry before declaring BLE ready.
const BLE_DISCOVERY_CACHE_RETRY_MS = 3000;
const BLE_DISCOVERY_CACHE_MAX_INITIAL_ATTEMPTS = 10;
const HUB_POLL_MISSING_AUTH_INTERVAL_MS = 60000;
const WEBHOOK_AUTH_MISSING_INTERVAL_MS = 5 * 60 * 1000;
const HOMEY_WEBHOOK_CONFIRM_INTERVAL_MS = 60 * 1000;
const HOMEY_WEBHOOK_CONFIRM_ATTEMPTS = 3;
const TEMPORARY_DIAGNOSTICS_DURATION_MS = 5 * 60 * 1000;
const TEMPORARY_DIAGNOSTICS_COOLDOWN_MS = 15 * 60 * 1000;
// Device types whose official API matrix has no Status, Command, or Webhook support.
// Source: https://github.com/OpenWonderLabs/SwitchBotAPI#device-specifications-and-supported-features-list
const API_LIST_ONLY_DEVICE_TYPES = new Set([
	'Hub',
	'Hub Plus',
	'Hub Mini',
	'Hub Mini2',
	'Pan/Tilt Cam 2K',
	'Pan/Tilt Cam Plus 2K',
	'Remote',
	'remote with screen',
	'Outdoor Spotlight Cam',
	'Outdoor Spotlight Cam 2K',
	'Safety Alarm',
	'Wallet Finder Card',
	'Keypad',
	'Keypad Touch',
	'Keypad Vision',
	'Keypad Vision Pro',
]);
// Maps a BLE advertisement's serviceData.model code to the driver that pairs that device type.
// Source: the type code passed to getBLEDevices() in each drivers/<id>_ble/driver.js
const BLE_MODEL_DRIVER_MAP = {
	H: 'bot_ble',
	u: 'color_bulb_ble',
	d: 'contact_ble',
	c: 'curtains_ble',
	'{': 'curtains_ble',
	'|': 'curtains_ble',
	o: 'lock_ble',
	$: 'lock_pro_ble',
	LockUltra: 'lock_ultra_ble',
	LockUltraMax: 'lock_ultra_max_ble',
	LockVisionPro: 'lock_vision_pro_ble',
	4: 'meter_pro_ble',
	5: 'meter_pro_co2_ble',
	'?': 'plug_eu_ble',
	P: 'presence_ble',
	Presence: 'presence2_ble',
	"'": 'roller_blind_ble',
	T: 'temperature_ble',
	'&': 'water_leak_ble',
	x: 'blind_tilt_ble',
};
const BLE_MODEL_ALIASES = {
	'{': 'c',
	'|': 'c',
};
// BLE device types the app recognises but can never support (no useful status/commands over BLE).
const BLE_NOT_SUPPORTABLE_DEVICE_TYPES = ['WoRemote'];
class MyApp extends OAuth2App
{

	async onShouldDeleteSession({ sessionId, configId = 'default' })
	{
		// Settings OAuth sessions provide account-wide cloud access and are not owned by a device.
		if (typeof sessionId === 'string' && sessionId.startsWith('settings-session-'))
		{
			return false;
		}

		return super.onShouldDeleteSession({ sessionId, configId });
	}

	toPositiveInteger(value, fallback = 1)
	{
		const parsedValue = Number.parseInt(value, 10);
		if (!Number.isFinite(parsedValue) || (parsedValue < 1))
		{
			return fallback;
		}

		return parsedValue;
	}

	getBLEPollingIntervalMinutes()
	{
		const parsedValue = Number(this.homey.settings.get('blePollingIntervalMinutes'));
		const value = Number.isFinite(parsedValue) && (parsedValue >= MIN_BLE_POLLING_INTERVAL_MINUTES)
			? parsedValue
			: DEFAULT_BLE_POLLING_INTERVAL_MINUTES;
		return Math.min(MAX_BLE_POLLING_INTERVAL_MINUTES, Math.max(MIN_BLE_POLLING_INTERVAL_MINUTES, value));
	}

	getBLEPollingIntervalMs()
	{
		return this.getBLEPollingIntervalMinutes() * 60 * 1000;
	}

	rescheduleBLEPolling()
	{
		if (this.bleTimerID !== null)
		{
			this.homey.clearTimeout(this.bleTimerID);
			this.bleTimerID = null;
		}

		if (this.bleRegisteredDevices && (this.bleRegisteredDevices.size > 0))
		{
			this.bleTimerID = this.homey.setTimeout(this.onBLEPoll, this.getBLEPollingIntervalMs());
		}
	}

	installProcessErrorGuards()
	{
		if (this.processErrorGuardsInstalled)
		{
			return;
		}

		this.processErrorGuardsInstalled = true;

		process.on('unhandledRejection', (reason) =>
		{
			const message = this.varToString(reason);
			try
			{
				this.updateLog(`Unhandled rejection captured: ${message}`, 0, 'hub');
			}
			catch (err)
			{
				if (this.originalError)
				{
					this.originalError(`Unhandled rejection captured: ${message}`);
				}
			}
		});

		process.on('uncaughtException', (error) =>
		{
			const message = this.varToString(error);
			try
			{
				this.updateLog(`Uncaught exception captured: ${message}`, 0, 'hub');
			}
			catch (err)
			{
				if (this.originalError)
				{
					this.originalError(`Uncaught exception captured: ${message}`);
				}
			}
		});
	}

	safeSetSetting(key, value)
	{
		try
		{
			const result = this.homey.settings.set(key, value);
			if (result && typeof result.catch === 'function')
			{
				result.catch((err) =>
				{
					this.updateLog(`Failed to persist setting "${key}": ${err.message}`, 0, 'hub');
				});
			}
		}
		catch (err)
		{
			this.updateLog(`Failed to persist setting "${key}": ${err.message}`, 0, 'hub');
		}
	}

	persistApiCalls(immediate = false)
	{
		if (immediate)
		{
			if (this.apiCallsPersistTimer)
			{
				this.homey.clearTimeout(this.apiCallsPersistTimer);
				this.apiCallsPersistTimer = null;
			}

			this.safeSetSetting('apiCalls', this.apiCalls);
			return;
		}

		if (this.apiCallsPersistTimer)
		{
			return;
		}

		this.apiCallsPersistTimer = this.homey.setTimeout(() =>
		{
			this.apiCallsPersistTimer = null;
			this.safeSetSetting('apiCalls', this.apiCalls);
		}, 5000);
	}

	incrementApiCalls(increment = 1)
	{
		const value = Number.parseInt(increment, 10);
		const step = Number.isFinite(value) && (value > 0) ? value : 1;
		this.apiCalls = this.toPositiveInteger(this.apiCalls, 0) + step;
		this.persistApiCalls();
		return this.apiCalls;
	}

	isRateLimitMessage(message)
	{
		return /rate\s*limit|too\s*many\s*requests|\b429\b/i.test(message ? String(message) : '');
	}

	// Called when SwitchBot rejects a request with HTTP 429. Background requests (polling, initial
	// value reads, webhook checks) are paused with an exponential back-off so that a rate-limited
	// account is not kept locked by retries. The state is persisted so app restarts honour it.
	noteRateLimited(source)
	{
		const now = Date.now();
		if (this.rateLimitedUntil > now)
		{
			// Already backing off; failures from requests that were in flight don't extend it
			return;
		}

		this.rateLimitBackoffMs = this.rateLimitBackoffMs
			? Math.min(this.rateLimitBackoffMs * 2, RATE_LIMIT_BACKOFF_MAX_MS)
			: RATE_LIMIT_BACKOFF_INITIAL_MS;
		this.rateLimitedUntil = now + this.rateLimitBackoffMs;
		this.safeSetSetting('rateLimitedUntil', this.rateLimitedUntil);
		this.safeSetSetting('rateLimitBackoffMs', this.rateLimitBackoffMs);

		const remainingText = ((this.apiRemaining !== null) && (this.apiRemaining !== undefined)) ? `, SwitchBot reported ${this.apiRemaining} remaining` : '';
		this.updateLog(`SwitchBot API rate limit reached (${source}; ${this.apiCalls} API calls today from this Homey${remainingText}). `
			+ `The daily quota is shared by everything using this SwitchBot account. Pausing background requests for ${Math.round(this.rateLimitBackoffMs / 60000)} minutes`, 0, 'hub');
		this.updateHubDevicesRateLimitWarning(true);
	}

	getRateLimitWarningText()
	{
		return 'SwitchBot API rate limit reached. Updates are paused and will resume automatically.';
	}

	// Show or clear the rate limit warning on every hub (cloud) device, as they all share the account quota
	updateHubDevicesRateLimitWarning(rateLimited)
	{
		try
		{
			const drivers = this.homey.drivers.getDrivers();
			for (const driver of Object.values(drivers))
			{
				for (const device of Object.values(driver.getDevices()))
				{
					if (rateLimited && (typeof device.setRateLimitWarning === 'function'))
					{
						device.setRateLimitWarning().catch(this.error);
					}
					else if (!rateLimited && (typeof device.clearRateLimitWarning === 'function'))
					{
						device.clearRateLimitWarning().catch(this.error);
					}
				}
			}
		}
		catch (err)
		{
			this.updateLog(`Unable to update rate limit warnings: ${err.message}`, 1, 'hub');
		}
	}

	// Called when SwitchBot accepts a request, which ends any rate limit back-off
	noteApiSuccess()
	{
		if (!this.rateLimitBackoffMs)
		{
			return;
		}

		this.rateLimitBackoffMs = 0;
		this.rateLimitedUntil = 0;
		this.safeSetSetting('rateLimitedUntil', 0);
		this.safeSetSetting('rateLimitBackoffMs', 0);
		this.updateLog('SwitchBot API is accepting requests again; resuming background requests', 0, 'hub');
		this.updateHubDevicesRateLimitWarning(false);
	}

	isRateLimited()
	{
		return this.rateLimitedUntil > Date.now();
	}

	// Milliseconds until background requests may resume, including a random spread so devices don't all resume together
	getRateLimitResumeDelay()
	{
		const remaining = this.rateLimitedUntil - Date.now();
		if (remaining <= 0)
		{
			return 0;
		}

		return remaining + Math.floor(Math.random() * RATE_LIMIT_RESUME_JITTER_MS);
	}

	getRateLimitStatusText()
	{
		return `SwitchBot API rate limited, retrying in ${Math.ceil(Math.max(0, this.rateLimitedUntil - Date.now()) / 60000)} minute(s)`;
	}

	// Record the remaining daily quota reported by SwitchBot (x-ratelimit-remaining header). Unlike the
	// local counter this includes calls made by other integrations and follows SwitchBot's own reset time.
	noteRateLimitRemaining(value)
	{
		if ((value === null) || (value === undefined) || (value === ''))
		{
			return;
		}

		const remaining = Number.parseInt(value, 10);
		if (!Number.isFinite(remaining))
		{
			return;
		}

		this.apiRemaining = remaining;
		if (remaining <= 0)
		{
			this.noteRateLimited('x-ratelimit-remaining is 0');
		}
	}

	formatRateLimitErrorMessage(message)
	{
		const rawMessage = message ? String(message) : 'Unknown error';
		const isRateLimitError = /rate\s*limit|too\s*many\s*requests|\b429\b/i.test(rawMessage);
		if (!isRateLimitError || /API calls/i.test(rawMessage))
		{
			return rawMessage;
		}

		return `${rawMessage} (${this.apiCalls} API calls)`;
	}

	formatMacAddress(value)
	{
		if (!value)
		{
			return value;
		}

		const macText = String(value);
		if (macText.includes(':'))
		{
			return macText;
		}

		const hexText = macText.replace(/[^a-fA-F0-9]/g, '');
		if (hexText.length !== 12)
		{
			return macText;
		}

		return hexText.match(/.{1,2}/g).join(':').toUpperCase();
	}

	getWebhookAuthMode()
	{
		const oAuth2Client = this.getFirstSavedOAuth2Client();
		if (oAuth2Client)
		{
			return 'OAuth2 session';
		}

		if (this.openToken && this.openSecret)
		{
			return 'API token/secret';
		}

		return 'unavailable (no OAuth session and no API token/secret)';
	}

	hasHubAuthAvailable()
	{
		if (this.openToken && this.openSecret)
		{
			return true;
		}

		return Boolean(this.getFirstSavedOAuth2Client());
	}

	hasWebhookEligibleDevices()
	{
		return Array.isArray(this.devicesMACs) && this.devicesMACs.length > 0;
	}

	enableTemporaryDiagnostics()
	{
		const now = Date.now();
		const nextAllowedAt = Number(this.temporaryDiagnosticsNextAllowedAt) || 0;
		if (nextAllowedAt > now)
		{
			const retrySeconds = Math.ceil((nextAllowedAt - now) / 1000);
			throw new Error(`Temporary diagnostics can be enabled again in ${retrySeconds} seconds`);
		}

		this.temporaryDiagnosticsUntil = now + TEMPORARY_DIAGNOSTICS_DURATION_MS;
		this.temporaryDiagnosticsNextAllowedAt = now + TEMPORARY_DIAGNOSTICS_COOLDOWN_MS;
		if (this.homey && this.homey.settings && typeof this.safeSetSetting === 'function')
		{
			this.safeSetSetting('temporaryDiagnosticsNextAllowedAt', this.temporaryDiagnosticsNextAllowedAt);
		}
		this.updateLog('Temporary diagnostics enabled for five minutes (BLE and Hub basic logging)', 0, 'hub');
		return true;
	}

	isTemporaryDiagnosticsActive()
	{
		return (Number(this.temporaryDiagnosticsUntil) || 0) > Date.now();
	}

	normalizeLogMessage(newMessage)
	{
		const message = this.redactSensitiveLogData((typeof newMessage === 'string') ? newMessage : this.varToString(newMessage));
		const peripheralFormatted = message.replace(/(Peripheral Not Found:\s*)([a-fA-F0-9]{12})(\b)/g, (fullText, prefix, id, suffix) => `${prefix}${this.formatMacAddress(id)}${suffix}`);
		return peripheralFormatted.replace(/(No data for\s*)([a-fA-F0-9]{12})(\b)/gi, (fullText, prefix, id, suffix) => `${prefix}${this.formatMacAddress(id)}${suffix}`);
	}

	redactSensitiveLogData(message)
	{
		if (typeof message !== 'string' || message.length === 0)
		{
			return message;
		}

		let sanitized = message;

		// Redact known query/body secret patterns.
		sanitized = sanitized
			.replace(/https:\/\/(?:camera-images|kvs-event-shortcut)-[a-z0-9-]+\.s3[.-][a-z0-9-]+\.amazonaws\.com\/[^\s"\\]*/gi, '[redacted camera image URL]')
			.replace(/https:\/\/[^\s"\\]*[?&]X-Amz-(?:Signature|Credential|Security-Token)=[^\s"\\]*/gi, '[redacted signed URL]')
			.replace(/([?&]client_id=)[^&\s]+/gi, '$1***')
			.replace(/([?&]client_secret=)[^&\s]+/gi, '$1***')
			.replace(/([?&]code=)[^&\s]+/gi, '$1***')
			.replace(/([?&]token=)[^&\s]+/gi, '$1***')
			.replace(/(Authorization\s*:\s*Bearer\s+)[^\s]+/gi, '$1***')
			.replace(/("(?:authorization|access_token|refresh_token|client_secret|openToken|openSecret|sign)"\s*:\s*")[^"]*(")/gi, '$1***$2');

		for (const secret of [this.openToken, this.openSecret])
		{
			if (typeof secret === 'string' && secret.length > 0)
			{
				sanitized = sanitized.split(secret).join('***');
			}
		}

		// Redact env.json values if they accidentally appear in logs.
		const env = Homey && Homey.env ? Homey.env : {};
		const envKeysToRedact = [
			'CLIENT_ID',
			'CLIENT_SECRET',
			'MAIL_HOST',
			'MAIL_USER',
			'MAIL_SECRET',
			'MAIL_RECIPIENT',
			'WEBHOOK_ID',
			'WEBHOOK_SECRET',
			'WEBHOOK_URL',
			'USER_AGENT_HEADER',
		];

		for (const key of envKeysToRedact)
		{
			const value = env[key];
			if (typeof value === 'string' && value.length > 0)
			{
				sanitized = sanitized.split(value).join('***');
			}
		}

		return sanitized;
	}

	/* eslint-disable no-console */
	overrideLoggingMethods()
	{
		// Store original console methods to restore later
		this.originalLog = console.log;
		this.originalError = console.error;
		this.originalWarn = console.warn;
		this.originalInfo = console.info;

		console.log = (message, ...optionalParams) =>
		{
			if (this.handleLogMessage(message, ...optionalParams))
			{
				this.originalLog.apply(console, [message, ...optionalParams]);
			}
		};

		console.error = (message, ...optionalParams) =>
		{
			if (this.handleLogMessage(message, ...optionalParams))
			{
				this.originalError.apply(console, [message, ...optionalParams]);
			}
		};

		console.warn = (message, ...optionalParams) =>
		{
			if (this.handleLogMessage(message, ...optionalParams))
			{
				this.originalWarn.apply(console, [message, ...optionalParams]);
			}
		};

		console.info = (message, ...optionalParams) =>
		{
			if (this.handleLogMessage(message, ...optionalParams))
			{
				this.originalInfo.apply(console, [message, ...optionalParams]);
			}
		};
	}

	restoreLoggingMethods()
	{
		if (this.originalLog)
		{
			console.log = this.originalLog;
			console.error = this.originalError;
			console.warn = this.originalWarn;
			console.info = this.originalInfo;
		}
	}
	/* eslint-enable no-console */

	handleLogMessage(message, ...optionalParams)
	{
		if (!this.diagnosticLoggingEnabled && !this.isTemporaryDiagnosticsActive())
		{
			return true;
		}
		const logMessage = optionalParams
			.map((param) => this.varToString(param))
			.join(' ');
		// if the logMessage contains 'User-Agent' then replace the user-agent value with '***'
		if (logMessage.includes('User-Agent:'))
		{
			const logMessageArray = logMessage.split(' ');
			const userAgentIndex = logMessageArray.findIndex((element) => element === 'User-Agent:');
			if (userAgentIndex !== -1)
			{
				logMessageArray[userAgentIndex + 2] = '***';
			}
			this.updateLog(logMessageArray.join(' '), 2, 'hub');
			return true;
		}

		this.updateLog(this.varToString(logMessage), 2, 'hub');
		return true;
	}

	static OAUTH2_CLIENT = SwitchBotOAuth2Client; // Default: OAuth2Client
	static OAUTH2_DEBUG = false; // Default: false
	static OAUTH2_MULTI_SESSION = false; // Default: false
	static OAUTH2_DRIVERS = [
		'ai_hub',
		'air_con_hub',
		'air_puifier_hub',
		'air_purifier_remote_hub',
		'art_frame_hub',
		'blind_tilt_hub',
		'bot_hub',
		'camera_hub',
		'camera_plus_hub',
		'candle_warmer_lamp_hub',
		'ceiling_light_hub',
		'climate_panel_hub',
		'color_bulb_hub',
		'contact_hub',
		'curtains_hub',
		'custom_remote_hub',
		'dvd',
		'fan_hub',
		'garage_door_opener',
		'hub3',
		'humidifier_hub',
		'humidifier2_hub',
		'light_remote_hub',
		'lock_hub',
		'lock_pro_matter_hub',
		'lock_ultra_hub',
		'lock_vision_pro_hub',
		'meter_pro_CO2_hub',
		'meter_pro_hub',
		'plug_eu_hub',
		'plug_hub',
		'presence_hub',
		'presence2_hub',
		'projector_hub',
		'radiator_themostat',
		'relay_hub',
		'relay2pm_hub',
		'rgbicww_ceiling_light_hub',
		'robot_vacuum_hub',
		'robot_vacuum_K11_hub',
		'robot_vacuum_K20_hub',
		'robot_vacuum_S10_hub',
		'roller_blind_hub',
		'S10_water_station',
		'scene',
		'settop_box_hub',
		'smart_fan_Pro2_hub',
		'smart_fan_hub',
		'smart_fan_new_hub',
		'speaker',
		'strip_light',
		'temperature_hub',
		'tv_hub',
		'video_doorbell',
		'weather_station_hub',
		'water_leak_hub',
	];

	/**
	 * onInit is called when the app is initialized.
	 */
	async onOAuth2Init()
	{
		this.diagnosticLoggingEnabled = this.homey.settings.get('diagnosticLoggingEnabled') === true;
		this.diagnosticLog = null;
		this.diagnosticTransactionSequence = 0;
		this.overrideLoggingMethods();
		this.installProcessErrorGuards();

		this.log('SwitchBot has been initialized');
		this.logLevel = this.homey.settings.get('logLevel');
		if (this.logLevel === null)
		{
			this.logLevel = 0;
			this.safeSetSetting('logLevel', this.logLevel);
		}

		this.deviceStatusLog = '';
		this.openToken = this.homey.settings.get('openToken');
		this.openSecret = this.homey.settings.get('openSecret');
		this.blePolling = false;
		this.bleBusy = false;
		this.devicesMACs = [];
		this.homeyWebhookRegTimerID = null;
		this.homeyWebhookConfirmTimerID = null;
		this.switchBotWebhookTimerID = null;
		this.homeyWebhookMessageReceived = false;
		this.homeyWebhookSilentRefreshes = 0;
		this.refreshSwitchBotWebhookOnNextCheck = true;
		this.temporaryDiagnosticsUntil = 0;
		this.temporaryDiagnosticsNextAllowedAt = this.toPositiveInteger(this.homey.settings.get('temporaryDiagnosticsNextAllowedAt'), 0);
		this.apiCallsPersistTimer = null;
		this.hubAuthMissingLogged = false;
		this.webhookAuthMissingLogged = false;
		this.cachedFirstOAuth2Client = null;
		this.cachedFirstOAuth2SessionId = null;
		this.bleAccountOAuthClient = null;
		this.bleCommunicationKeyCache = new Map();
		const savedOAuthSessions = this.getSavedOAuth2Sessions();
		const bleOAuthSessionIds = Object.keys(savedOAuthSessions || {}).filter((sessionId) => (
			savedOAuthSessions[sessionId] && savedOAuthSessions[sessionId].configId === 'ble-account'
		));
		if (bleOAuthSessionIds.length > 0)
		{
			if (!this.homey.settings.get('bleAccountOAuthToken'))
			{
				const bleSession = savedOAuthSessions[bleOAuthSessionIds[0]];
				if (bleSession && bleSession.token)
				{
					this.safeSetSetting('bleAccountOAuthToken', bleSession.token);
				}
			}
			for (const sessionId of bleOAuthSessionIds)
			{
				delete savedOAuthSessions[sessionId];
			}
			this.safeSetSetting('OAuth2Sessions', savedOAuthSessions);
		}
		const hasOAuth2Session = Boolean(this.getFirstSavedOAuth2Client());
		this.updateLog('Authentication state at startup:\r\n  legacy API:\r\n'
			+ `    token = ${this.openToken ? 'present' : 'not provided'},\r\n`
			+ `    secret = ${this.openSecret ? 'present' : 'not provided'}\r\n`
			+ `  OAuth2:\r\n    session = ${hasOAuth2Session ? 'available' : 'not provided'}.\r\n`
			+ '----------------------------------', 0, 'hub', false);

		if (this.diagnosticLoggingEnabled)
		{
			this.enableOAuth2Debug();
		}
		else
		{
			this.disableOAuth2Debug();
		}

		this.processWebhookMessage.bind(this);

		this.numConnections = this.toPositiveInteger(this.homey.settings.get('numConnections'));
		if (!this.homey.settings.get('numConnections'))
		{
			this.numConnections = 1;
			this.safeSetSetting('numConnections', this.numConnections);
		}

		this.apiCalls = this.homey.settings.get('apiCalls');
		if (!this.apiCalls)
		{
			this.apiCalls = 0;
		}

		this.apiRemaining = null;
		this.rateLimitedUntil = this.toPositiveInteger(this.homey.settings.get('rateLimitedUntil'), 0);
		this.rateLimitBackoffMs = this.toPositiveInteger(this.homey.settings.get('rateLimitBackoffMs'), 0);
		if (this.isRateLimited())
		{
			this.updateLog(`Startup: ${this.getRateLimitStatusText()} (back-off from a previous rate limit response)`, 0, 'hub');
		}

		// Set timer to reset the api counter at midnight
		if (this.apiCountReset)
		{
			this.homey.clearTimeout(this.apiCountReset);
		}
		const nowTime = new Date(Date.now());
		let newTime = new Date(Date.now());
		newTime.setDate(nowTime.getDate() + 1);
		newTime.setHours(0);
		newTime.setMinutes(0);
		newTime -= nowTime;
		this.resetAPICount = this.resetAPICount.bind(this);
		const resestIn = newTime.valueOf();
		this.apiCountReset = this.homey.setTimeout(this.resetAPICount, resestIn);

		if (process.env.DEBUG === '1')
		{
			this.safeSetSetting('debugMode', true);
		}
		else
		{
			this.safeSetSetting('debugMode', false);
		}

		this.hub = new HubInterface(this.homey);

		try
		{
			this.homeyID = await this.homey.cloud.getHomeyId();
		}
		catch (err)
		{
			this.homeyID = 'unknown-homey';
			this.updateLog(`Failed to get Homey ID at startup: ${err.message}`, 0, 'all');
		}

		// Webhook setup starts when a hub/cloud device registers for webhook updates.
		this.updateLog('SwitchBot webhook setup deferred until a hub/cloud device is registered', 1, 'all');

		this.homeyHash = this.homeyID;
		this.homeyHash = this.hashCode(this.homeyHash).toString();

		try
		{
			this.homeyIP = await this.homey.cloud.getLocalAddress();
		}
		catch (err)
		{
			// For cloud debugging only
			this.logLevel = 0;
			this.safeSetSetting('logLevel', this.logLevel);
			this.homeyIP = null;
		}

		// Callback for app settings changed
		this.homey.settings.on('set', async (setting) =>
		{
			try
			{
				this.homey.app.updateLog(`Setting ${setting} has changed.`, 3, 'hub');
				if (setting === 'logLevel')
				{
					this.logLevel = this.homey.settings.get('logLevel');
				}
				else if (setting === 'diagnosticLoggingEnabled')
				{
					this.diagnosticLoggingEnabled = this.homey.settings.get(setting) === true;
					if (this.diagnosticLoggingEnabled)
					{
						this.enableOAuth2Debug();
					}
					else
					{
						this.diagnosticLog = null;
						this.disableOAuth2Debug();
					}
					this.scheduleDiagnosticLogUpdate();
				}
				else if ((setting === 'openToken') || (setting === 'openSecret'))
				{
					const previousTokenPresent = Boolean(this.openToken);
					const previousSecretPresent = Boolean(this.openSecret);
					this.openToken = this.homey.settings.get('openToken');
					this.openSecret = this.homey.settings.get('openSecret');
					const previousTokenStatus = previousTokenPresent ? 'present' : 'missing';
					const previousSecretStatus = previousSecretPresent ? 'present' : 'missing';
					const tokenStatus = this.openToken ? 'present' : 'missing';
					const secretStatus = this.openSecret ? 'present' : 'missing';
					this.updateLog(`Legacy SwitchBot auth setting changed (${setting}): token ${previousTokenStatus} -> ${tokenStatus}, secret ${previousSecretStatus} -> ${secretStatus}; credential values omitted.`, 0, 'hub');
				}
				else if (setting === 'numConnections')
				{
					this.numConnections = this.toPositiveInteger(this.homey.settings.get('numConnections'));
				}
				else if (setting === 'bleAdvertisementsEnabled')
				{
					await this.setBLEAdvertisementsEnabled(this.homey.settings.get('bleAdvertisementsEnabled'));
				}
				else if (setting === 'blePollingIntervalMinutes')
				{
					this.blePollingIntervalMinutes = this.getBLEPollingIntervalMinutes();
					this.safeSetSetting('blePollingIntervalMinutes', this.blePollingIntervalMinutes);
					this.rescheduleBLEPolling();
					this.updateLog(`BLE polling interval changed to ${this.blePollingIntervalMinutes} minute(s).`, 1, 'ble');
				}
			}
			catch (err)
			{
				this.updateLog(`settings.on('set') handler error (${setting}): ${err.message}`, 0, 'hub');
			}
		});

		// Set to true to enable use of my BLE hub (WIP)
		this.BLEHub = null;

		try
		{
			this.homeyIP = await this.homey.cloud.getLocalAddress();
			if (this.homeyIP)
			{
				this.BLEHub = new BLEHubInterface(this.homey, this.homeyIP);
			}
		}
		catch (err)
		{
			// Homey cloud or Bridge so no LAN access
			this.homeyIP = null;
		}

		this.onHubPoll = this.onHubPoll.bind(this);
		this.hubDevices = 0;
		this.timerHubID = null;

		this.onBLEPoll = this.onBLEPoll.bind(this);
		this.bleDevices = 0;
		this.bleTimerID = null;
		this.blePollingIntervalMinutes = this.getBLEPollingIntervalMinutes();
		if (this.homey.settings.get('blePollingIntervalMinutes') !== this.blePollingIntervalMinutes)
		{
			this.safeSetSetting('blePollingIntervalMinutes', this.blePollingIntervalMinutes);
		}
		const hasHomeyFeatureApi = this.homey && (typeof this.homey.hasFeature === 'function');
		this.bleAdvertisementFeatureAvailable = hasHomeyFeatureApi ? this.homey.hasFeature('ble-advertisements') : false;
		const storedAdvertisementSetting = this.homey.settings.get('bleAdvertisementsEnabled');
		this.bleAdvertisementsEnabled = (storedAdvertisementSetting === null || storedAdvertisementSetting === undefined)
			? BLE_ADVERTISEMENT_SUBSCRIPTIONS_DEFAULT
			: Boolean(storedAdvertisementSetting);
		if (this.bleAdvertisementsEnabled && !this.bleAdvertisementFeatureAvailable)
		{
			// Older Homey firmware has no advertisement API, so keep the stored setting honest.
			this.bleAdvertisementsEnabled = false;
			this.safeSetSetting('bleAdvertisementsEnabled', false);
		}
		this.bleAdvertisementSupported = this.bleAdvertisementsEnabled && this.bleAdvertisementFeatureAvailable;
		this.bleAdvertisementSubscriptions = new Map();
		this.bleAdvertisementSubscriptionPending = new Map();
		this.bleAdvertisementDeviceState = new Map();
		this.bleAdvertisementDeviceKeys = new WeakMap();
		this.bleAdvertisementDeviceRegistry = new Map();
		// Lookup used by webhook dispatch; keys are normalized device ids/addresses.
		this.webhookDeviceRegistry = new Map();
		this.bleAdvertisementNextKey = 1;
		this.blePollingFallbackDevices = new Set();
		this.bleRegisteredDevices = new Set();
		this.bleDiscoverUnavailableLogged = false;
		// Running list of every SwitchBot device seen since startup; entries are never removed.
		this.bleDeviceCache = new Map();
		this.detectedBLEDevicesCache = [];
		this.allDetectedBLEDevicesCache = [];
		this.bleDiscoveryCacheTimer = null;
		this.initialBLEDiscoveryDone = false;
		this.initialBLEDiscoveryAttempts = 0;
		this.initialBLEDiscoveryResolve = null;
		this.initialBLEDiscoveryPromise = new Promise((resolve) =>
		{
			this.initialBLEDiscoveryResolve = resolve;
		});
		if (!hasHomeyFeatureApi)
		{
			this.updateLog('Homey runtime has no hasFeature API, using polling fallback', 1, 'ble');
		}
		if (this.bleAdvertisementSupported)
		{
			this.updateLog('BLE advertisement subscriptions enabled', 1, 'ble');
		}
		else if (this.bleAdvertisementFeatureAvailable && !this.bleAdvertisementsEnabled)
		{
			this.updateLog('BLE advertisement subscriptions disabled in settings, using polling only', 1, 'ble');
		}
		else
		{
			this.updateLog('BLE advertisement subscriptions unavailable on this Homey, using polling fallback', 1, 'ble');
		}

		// Webhook registration backoff tracking
		this.webhookRetryCount = 0;

		this.startBLEDiscoveryCache();

		// Track in-progress OAuth flows started from settings
		this.settingsOAuthFlows = {};

		// Register flow cards

		const enableTemporaryDiagnosticsAction = this.homey.flow.getActionCard('enable_temporary_diagnostics');
		enableTemporaryDiagnosticsAction
			.registerRunListener(async () =>
			{
				return this.enableTemporaryDiagnostics();
			});

		const operateAction = this.homey.flow.getActionCard('operate_aircon');
		operateAction
			.registerRunListener(async (args, state) =>
			{
				// this.log('activate_instant_mode');
				return args.device.onCapabilityAll(args);
			});

		const onAction = this.homey.flow.getActionCard('on');
		onAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('turnOn');
			});

		const offAction = this.homey.flow.getActionCard('off');
		offAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('turnOff');
			});

		const muteAction = this.homey.flow.getActionCard('mute');
		muteAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('mute');
			});

		const playAction = this.homey.flow.getActionCard('play');
		playAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('play');
			});

		const startAction = this.homey.flow.getActionCard('start');
		startAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('start');
			});

		const pauseAction = this.homey.flow.getActionCard('pause');
		pauseAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('pause');
			});

		const stopAction = this.homey.flow.getActionCard('stop');
		stopAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('stop');
			});

		const dockAction = this.homey.flow.getActionCard('dock');
		dockAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('dock');
			});

		const prevAction = this.homey.flow.getActionCard('prev');
		prevAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('prev');
			});

		const nextAction = this.homey.flow.getActionCard('next');
		nextAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('next');
			});

		const setChannelAction = this.homey.flow.getActionCard('set_channel');
		setChannelAction
			.registerRunListener(async (args, state) =>
			{
				return args.device._operateDevice('SetChannel', args.channel_number.toString());
			});

		const rewindAction = this.homey.flow.getActionCard('rewind');
		rewindAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('rewind');
			});

		const forwardAction = this.homey.flow.getActionCard('forward');
		forwardAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('forward');
			});

		const startSceneAction = this.homey.flow.getActionCard('start_scene');
		startSceneAction
			.registerRunListener(async (args, state) =>
			{
				// this.log('activate_instant_mode');
				return args.device.onCapabilityStartScene();
			});

		const runSceneAction = this.homey.flow.getActionCard('run_scene');
		runSceneAction.registerRunListener(async (args, state) =>
		{
			await this.runScene(args.scene.data.id);
		});
		runSceneAction.registerArgumentAutocompleteListener('scene', async (query, args) =>
		{
			const results = await this.getScenes();
			if (query === '')
			{
				return results;
			}

			// filter based on the query
			return results.filter((result) =>
			{
				return result.name.toLowerCase().includes(query.toLowerCase());
			});
		});

		const nebulizationModeAction = this.homey.flow.getActionCard('nebulization_mode');
		nebulizationModeAction.registerRunListener(async (args, state) =>
		{
			return args.device.onCapabilityNebulization(args);
		});

		const nebulizationEfficiencyAction = this.homey.flow.getActionCard('nebulization_efficiency');
		nebulizationEfficiencyAction.registerRunListener(async (args, state) =>
		{
			return args.device.onCapabilityNebulization(args);
		});

		const smartFanAction = this.homey.flow.getActionCard('smart_fan_mode');
		smartFanAction.registerRunListener(async (args, state) =>
		{
			return args.device.onCapabilityFanSettings(args);
		});

		const circulatingFanAction = this.homey.flow.getActionCard('circulating_fan_mode');
		circulatingFanAction.registerRunListener(async (args, state) =>
		{
			args.device.setCapabilityValue('smart_fan_mode2', args.fan_mode).catch(this.error);
			return args.device.onCapabilityFanMode(args.fan_mode);
		});

		const setNightLightAction = this.homey.flow.getActionCard('set_night_light');
		setNightLightAction.registerRunListener(async (args, state) =>
		{
			args.device.setCapabilityValue('night_light', args.night_light).catch(this.error);
			return args.device.onCapabilityNightLight(args.night_light);
		});

		const fanSwingAction = this.homey.flow.getActionCard('fan_swing');
		fanSwingAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('swing');
			});

		const fanLowSpeedAction = this.homey.flow.getActionCard('fan_low_speed');
		fanLowSpeedAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('lowSpeed');
			});

		const fanMediumSpeedAction = this.homey.flow.getActionCard('fan_medium_speed');
		fanMediumSpeedAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('middleSpeed');
			});

		const fanHighSpeedAction = this.homey.flow.getActionCard('fan_high_speed');
		fanHighSpeedAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('highSpeed');
			});

		const sendRemoteCommandAction = this.homey.flow.getActionCard('send_custom_remote_command');
		sendRemoteCommandAction.registerRunListener(async (args, state) =>
		{
			return args.device.onCapabilityButtonPressed(args.command.id);
		});
		sendRemoteCommandAction.registerArgumentAutocompleteListener('command', async (query, args) =>
		{
			const results = await args.device.getButtonList();

			// filter based on the query
			return results.filter((result) =>
			{
				return result.name.toLowerCase().includes(query.toLowerCase());
			});
		});

		const customQuoteAction = this.homey.flow.getActionCard('customQuote');
		customQuoteAction.registerRunListener(async (args, state) =>
		{
			if (typeof args.device.onCapabilityCustomQuote === 'function')
			{
				return args.device.onCapabilityCustomQuote(args.custom_text);
			}

			return args.device._operateDevice('customQuote', args.custom_text);
		});

		const cancelCustomAction = this.homey.flow.getActionCard('cancelCustom');
		cancelCustomAction.registerRunListener(async (args, state) =>
		{
			if (typeof args.device.onCapabilityCancelCustom === 'function')
			{
				return args.device.onCapabilityCancelCustom();
			}

			return args.device._operateDevice('cancelCustom', 'default');
		});

		const customPageAction = this.homey.flow.getActionCard('customPage');
		customPageAction.registerRunListener(async (args, state) =>
		{
			if (typeof args.device.onCapabilityCustomPage === 'function')
			{
				return args.device.onCapabilityCustomPage(args.custom_text);
			}

			return args.device._operateDevice('customPage', args.custom_text);
		});

		const brightnessDownAction = this.homey.flow.getActionCard('brightness_down');
		brightnessDownAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('brightnessDown');
			});

		const brightnessUpAction = this.homey.flow.getActionCard('brightness_up');
		brightnessUpAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityCommand('brightnessUp');
			});

		const tiltAction = this.homey.flow.getActionCard('windowcoverings_tilt_set');
		tiltAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityPosition(args.windowcoverings_tilt_set);
			});

		const vaccumPowerAction = this.homey.flow.getActionCard('set_vaccum_power');
		vaccumPowerAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityPowerLevel(parseInt(args.power, 10));
			});

		const humidifierModeAction = this.homey.flow.getActionCard('set_humidifier_mode');
		humidifierModeAction
			.registerRunListener(async (args, state) =>
			{
				args.device.setCapabilityValue('measure_humidity', parseInt(args.humidity, 10));
				args.device.setCapabilityValue('humidifier_mode', args.mode);
				const valueObj = {
					humidifier_mode: parseInt(args.mode, 10),
					target_humidity: parseInt(args.humidity, 10),
				};
				return args.device.onCapabilityMode(valueObj);
			});

		const airPurifierModeAction = this.homey.flow.getActionCard('set_air_purifier_mode');
		airPurifierModeAction
			.registerRunListener(async (args, state) =>
			{
				args.device.setCapabilityValue('fan_level', args.fan_level.toString()).catch(this.error);
				args.device.setCapabilityValue('air_purifier_mode', args.mode.toString()).catch(this.error);
				return args.device.onCapabilityMode({ air_purifier_mode: args.mode, fan_level: args.fan_level });
			});

		const windowCoversAction = this.homey.flow.getActionCard('windowcoverings_custom_set');
		windowCoversAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityPosition(args.percentage, args.speed);
			});

		const vaccumStartAction = this.homey.flow.getActionCard('set_vaccum_start');
		vaccumStartAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.startVacuum(args.action, parseInt(args.fanPower, 10), parseInt(args.waterLevel, 10), parseInt(args.times, 10));
			});

		const lockAction = this.homey.flow.getActionCard('lock');
		lockAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityLock();
			});

		const unlockAction = this.homey.flow.getActionCard('unlock');
		unlockAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityUnlock();
			});

		const deadboltAction = this.homey.flow.getActionCard('deadbolt');
		deadboltAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityDeadbolt();
			});

		const relay1OnAction = this.homey.flow.getActionCard('onoff_relay1_true');
		relay1OnAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOnOff('1', true);
			});

		const relay1OffAction = this.homey.flow.getActionCard('onoff_relay1_false');
		relay1OffAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOnOff('1', false);
			});

		const relay2OnAction = this.homey.flow.getActionCard('onoff_relay2_true');
		relay2OnAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOnOff('2', true);
			});

		const relay2OffAction = this.homey.flow.getActionCard('onoff_relay2_false');
		relay2OffAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOnOff('2', false);
			});

		const colourOnAction = this.homey.flow.getActionCard('onoff_colour_true');
		colourOnAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityColorOnOff(true);
			});

		const colourOffAction = this.homey.flow.getActionCard('onoff_colour_false');
		colourOffAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityColorOnOff(false);
			});

		const dimColourAction = this.homey.flow.getActionCard('set_dim_colour');
		dimColourAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityColorDim(args.brightness);
			});

		const radiatorThermostatModeAction = this.homey.flow.getActionCard('set_radiator_thermostat_mode');
		radiatorThermostatModeAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityRadiatorThermostatMode(args.mode);
			});

		const openCloseOnAction = this.homey.flow.getActionCard('open_close_true');
		openCloseOnAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOpenClose(true);
			});

		const openCloseOffAction = this.homey.flow.getActionCard('open_close_false');
		openCloseOffAction
			.registerRunListener(async (args, state) =>
			{
				return args.device.onCapabilityOpenClose(false);
			});

		/** * CONDITIONS ** */
		this.conditionVaccumStateIs = this.homey.flow.getConditionCard('vaccum_state_is');
		this.conditionVaccumStateIs.registerRunListener((args) =>
		{
			const { device, state } = args;
			const conditionMet = (device.getCapabilityValue('robot_vaccum_state') === state);
			return Promise.resolve(conditionMet);
		});

		this.conditionOnoffColourIsTrue = this.homey.flow.getConditionCard('onoff_colour_is_true');
		this.conditionOnoffColourIsTrue.registerRunListener((args) =>
		{
			const { device } = args;
			const conditionMet = (device.getCapabilityValue('onoff.colour') === true);
			return Promise.resolve(conditionMet);
		});

		const relayConditions = [
			{ id: 'onoff_relay1_is_true', capability: 'onoff.one', value: true },
			{ id: 'onoff_relay1_is_false', capability: 'onoff.one', value: false },
			{ id: 'onoff_relay2_is_true', capability: 'onoff.two', value: true },
			{ id: 'onoff_relay2_is_false', capability: 'onoff.two', value: false },
		];
		for (const condition of relayConditions)
		{
			this.homey.flow.getConditionCard(condition.id).registerRunListener(({ device }) =>
			{
				return Promise.resolve(device.getCapabilityValue(condition.capability) === condition.value);
			});
		}

		// Device Triggers
		this.stateChangedTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_state_changed');
		this.stateChangedToTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_state_changed_to');
		this.stateChangedToTrigger.registerRunListener(async (args, state) =>
		{
			if (state && (args.state === state.state))
			{
				return true;
			}
			return false;
		});

		this.taskChangedTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_task_changed');
		this.taskChangedToTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_task_changed_to');
		this.taskChangedToTrigger.registerRunListener(async (args, state) =>
		{
			if (state && (args.state === state.state))
			{
				return true;
			}
			return false;
		});

		this.vaccumCleaningStartedTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_cleaning_started');
		this.vaccumCleaningStoppedTrigger = this.homey.flow.getDeviceTriggerCard('vaccum_cleaning_stopped');

		this.positionLessThanTrigger = this.homey.flow.getDeviceTriggerCard('position_became_less');
		this.positionLessThanTrigger.registerRunListener(async (args, state) =>
		{
			if ((args.position_threshold > state.position) && (args.position_threshold <= state.lastPosition))
			{
				return true;
			}
			return false;
		});

		this.positionGreaterThanTrigger = this.homey.flow.getDeviceTriggerCard('position_became_greater');
		this.positionGreaterThanTrigger.registerRunListener(async (args, state) =>
		{
			if ((args.position_threshold < state.position) && (args.position_threshold >= state.lastPosition))
			{
				return true;
			}
			return false;
		});

		this.homey.app.updateLog('****** App has initialised. ******', 'hub');
	}

	async triggerPositionLessThan(device, tokens, state)
	{
		this.positionLessThanTrigger.trigger(device, tokens, state).catch(this.error);
	}

	async triggerPositionGreaterThan(device, tokens, state)
	{
		this.positionGreaterThanTrigger.trigger(device, tokens, state).catch(this.error);
	}

	async onUninit()
	{
		if (this.apiCountReset)
		{
			this.homey.clearTimeout(this.apiCountReset);
			this.apiCountReset = null;
		}
		if (this.homeyWebhookRegTimerID)
		{
			this.homey.clearTimeout(this.homeyWebhookRegTimerID);
			this.homeyWebhookRegTimerID = null;
		}
		if (this.homeyWebhookConfirmTimerID)
		{
			this.homey.clearTimeout(this.homeyWebhookConfirmTimerID);
			this.homeyWebhookConfirmTimerID = null;
		}
		if (this.switchBotWebhookTimerID)
		{
			this.homey.clearTimeout(this.switchBotWebhookTimerID);
			this.switchBotWebhookTimerID = null;
		}
		if (this.timerHubID)
		{
			this.homey.clearTimeout(this.timerHubID);
			this.timerHubID = null;
		}
		if (this.bleTimerID)
		{
			this.homey.clearTimeout(this.bleTimerID);
			this.bleTimerID = null;
		}

		if (this.bleDiscoveryCacheTimer)
		{
			this.homey.clearTimeout(this.bleDiscoveryCacheTimer);
			this.bleDiscoveryCacheTimer = null;
		}

		await this.unregisterAllBLEAdvertisementSubscriptions();
		this.persistApiCalls(true);
		this.restoreLoggingMethods();
		await this.deleteSwitchBotWebhook();
	}

	resetAPICount()
	{
		this.apiCalls = 0;
		this.persistApiCalls(true);

		// Set timer to reset the count at midnight
		this.apiCountReset = this.homey.setTimeout(this.resetAPICount, 86400 * 1000);
	}

	getAPICount()
	{
		return this.apiCalls;
	}

	hashCode(s)
	{
		let h = 0;
		for (let i = 0; i < s.length; i++) h = Math.imul(31, h) + s.charCodeAt(i) | 0;
		return h;
	}

	varToString(source)
	{
		try
		{
			if (source === null)
			{
				return 'null';
			}
			if (source === undefined)
			{
				return 'undefined';
			}
			if (source instanceof Error)
			{
				const stack = source.stack ? source.stack.replace(/\n/g, '\n') : '';
				return `${source.message}\n${stack}`;
			}
			if (typeof source === 'object')
			{
				const getCircularReplacer = () =>
				{
					const seen = new WeakSet();
					return (key, value) =>
					{
						if (typeof key === 'string' && key.startsWith('_'))
						{
							return '...';
						}

						if (typeof value === 'object' && value !== null)
						{
							if (seen.has(value))
							{
								return '[Circular]';
							}
							seen.add(value);
						}
						return value;
					};
				};

				return JSON.stringify(source, getCircularReplacer(), 2);
			}
			if (typeof source === 'string')
			{
				return source;
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`VarToString Error: ${err}`, 0, 'hub');
		}

		return source.toString();
	}

	getLogFilterDevices()
	{
		const filterDevices = [];
		const drivers = this.homey && this.homey.drivers ? this.homey.drivers.getDrivers() : {};
		for (const [driverKey, driver] of Object.entries(drivers))
		{
			const devices = driver && typeof driver.getDevices === 'function' ? driver.getDevices() : {};
			for (const device of Object.values(devices))
			{
				const data = device && typeof device.getData === 'function' ? device.getData() : {};
				const homeyName = device && typeof device.getName === 'function' ? device.getName() : '';
				const driverId = String((driver && driver.id) || driverKey || (device && device.driver && device.driver.id) || '').split(':').pop();
				const driverManifest = (device && device.driver && device.driver.manifest) || (driver && driver.manifest) || {};
				const manifestName = driverManifest.name;
				const language = this.homey && this.homey.i18n && typeof this.homey.i18n.getLanguage === 'function'
					? this.homey.i18n.getLanguage()
					: 'en';
				const driverName = typeof manifestName === 'string'
					? manifestName
					: String((manifestName && (manifestName[language] || manifestName[String(language).split('-')[0]] || manifestName.en || Object.values(manifestName)[0])) || driverId);
				const connectivity = Array.isArray(driverManifest.connectivity) ? driverManifest.connectivity : [];
				let logSource = null;
				if (connectivity.includes('ble'))
				{
					logSource = 'ble';
				}
				else if (connectivity.includes('cloud'))
				{
					logSource = 'hub';
				}
				const identifier = data && (data.address || data.id || data.pid) ? String(data.address || data.id || data.pid) : '';
				const switchBotName = String((data && (data.deviceName || data.name)) || homeyName || '');
				const deviceType = String((data && data.type) || driverId || '');

				filterDevices.push({
					identifier,
					switchBotName,
					homeyName: String(homeyName || ''),
					deviceType,
					driverId,
					driverName,
					logSource,
					aliases: [data && data.address, data && data.id, data && data.pid, data && data.type, data && data.deviceName, data && data.name, homeyName, driverId]
						.filter((value) => typeof value === 'string' && value.trim().length > 0)
						.map((value) => value.trim()),
				});
			}
		}

		return filterDevices;
	}

	buildLogFilterOptions(devices)
	{
		const optionFields = ['identifier', 'switchBotName', 'homeyName'];
		const options = {};
		for (const field of optionFields)
		{
			const fieldOptions = new Map();
			for (const device of devices)
			{
				if (device[field] && !fieldOptions.has(device[field]))
				{
					fieldOptions.set(device[field], {
						value: device[field],
						label: device[field],
						driverId: device.driverId,
					});
				}
			}
			options[field] = Array.from(fieldOptions.values())
				.sort((left, right) => left.label.localeCompare(right.label));
		}

		const deviceTypeOptions = new Map();
		for (const device of devices)
		{
			const value = device.driverId || device.deviceType;
			if (value && !deviceTypeOptions.has(value))
			{
				deviceTypeOptions.set(value, {
					value,
					label: device.driverId && device.driverName && device.driverName !== device.driverId
						? `${device.driverName} [${device.driverId}]`
						: (device.driverName || value),
					driverId: device.driverId,
					legacyTypes: [],
				});
			}
			if (value && device.deviceType && device.deviceType !== value)
			{
				const { legacyTypes } = deviceTypeOptions.get(value);
				if (!legacyTypes.includes(device.deviceType))
				{
					legacyTypes.push(device.deviceType);
				}
			}
		}
		options.deviceType = Array.from(deviceTypeOptions.values())
			.sort((left, right) => left.label.localeCompare(right.label));

		return options;
	}

	getLogFilterOptions()
	{
		const devices = this.getLogFilterDevices();
		const manifests = (this.homey.manifest && this.homey.manifest.drivers) || [];
		const drivers = manifests.map((manifest) => ({
			driverId: manifest.id,
			deviceType: manifest.id,
			driverName: this.getDriverDisplayName({ manifest }, manifest.id),
			connectivity: manifest.connectivity || [],
		}));
		const bleOptions = this.buildLogFilterOptions([
			...devices.filter((device) => device.logSource === 'ble'),
			...drivers.filter((driver) => driver.connectivity.includes('ble')),
		]);
		return {
			...this.buildLogFilterOptions([...devices, ...drivers]),
			bySource: {
				ble: bleOptions,
				'ble-homey': bleOptions,
				esp32: bleOptions,
				hub: this.buildLogFilterOptions([
					...devices.filter((device) => device.logSource === 'hub'),
					...drivers.filter((driver) => driver.connectivity.includes('cloud')),
				]),
			},
		};
	}

	getDriverDisplayName(driver, fallbackId)
	{
		const manifest = (driver && driver.manifest) || {};
		const manifestName = manifest.name;
		const language = this.homey.i18n && typeof this.homey.i18n.getLanguage === 'function'
			? this.homey.i18n.getLanguage()
			: 'en';
		return typeof manifestName === 'string'
			? manifestName
			: String((manifestName && (manifestName[language] || manifestName.en || Object.values(manifestName)[0])) || fallbackId);
	}

	// Build a driver-support-shaped result from a live BLE scan, for users without a cloud connection.
	async getBLEDriverSupportMatrix()
	{
		const notSupportableDevices = BLE_NOT_SUPPORTABLE_DEVICE_TYPES.map((deviceType) => ({
			label: deviceType,
			deviceType,
		})).sort((left, right) => left.label.localeCompare(right.label));

		const detectedDevices = await this.getDetectedBLEDevices();
		const recommendations = detectedDevices.map((device) => ({
			label: `${device.modelName} (${device.address})`,
			deviceId: device.address,
			deviceType: device.model,
			isRemote: false,
			isInstalled: device.isInstalled,
			recommendedDriverId: device.matchedDriverId,
			recommendedDriverName: device.matchedDriverName,
			recommendedDriverIcon: device.matchedDriverId ? `/drivers/${device.matchedDriverId}/assets/icon.svg` : '',
			switchBotDevice: device,
		}));

		const totalSupportedInstalled = recommendations.filter((item) => item.recommendedDriverId && item.isInstalled).length;
		const totalSupportedNotInstalled = recommendations.filter((item) => item.recommendedDriverId && !item.isInstalled).length;
		const totalUnsupported = recommendations.filter((item) => !item.recommendedDriverId).length;
		return {
			generatedAt: new Date().toISOString(),
			hasConnectedSession: true,
			totalSwitchBotDevices: recommendations.length,
			totalMatchedDrivers: new Set(recommendations.filter((item) => item.recommendedDriverId).map((item) => item.recommendedDriverId)).size,
			totalSupportedInstalled,
			totalSupportedNotInstalled,
			totalUnsupported,
			totalNotSupportable: notSupportableDevices.length,
			recommendations: recommendations.sort((left, right) => left.label.localeCompare(right.label)),
			notSupportableDevices,
		};
	}

	async getDriverSupportMatrix(mode = 'hub')
	{
		if (mode === 'ble')
		{
			return this.getBLEDriverSupportMatrix();
		}
		const notSupportableDevices = Array.from(API_LIST_ONLY_DEVICE_TYPES, (deviceType) => ({
			label: deviceType,
			deviceType,
		})).sort((left, right) => left.label.localeCompare(right.label));
		const hasConnectedSession = Boolean(this.getFirstSavedOAuth2Client() || (this.openToken && this.openSecret));
		if (!hasConnectedSession)
		{
			return {
				generatedAt: new Date().toISOString(),
				hasConnectedSession: false,
				totalSwitchBotDevices: 0,
				totalMatchedDrivers: 0,
				totalSupportedInstalled: 0,
				totalSupportedNotInstalled: 0,
				totalUnsupported: 0,
				totalNotSupportable: notSupportableDevices.length,
				recommendations: [],
				notSupportableDevices,
			};
		}

		const response = await this.getHUBDevices();
		const accountData = response && response.body ? response.body : response;
		const deviceList = accountData && Array.isArray(accountData.deviceList) ? accountData.deviceList : [];
		const remoteList = accountData && Array.isArray(accountData.infraredRemoteList) ? accountData.infraredRemoteList : [];
		const runtimeDrivers = this.homey.drivers && typeof this.homey.drivers.getDrivers === 'function'
			? this.homey.drivers.getDrivers()
			: {};
		const definitions = [];
		const hasValidHubDeviceId = (hubDeviceId) =>
		{
			if (typeof hubDeviceId !== 'string')
			{
				return false;
			}

			const normalizedHubDeviceId = hubDeviceId.trim();
			return /^[0-9a-f]{12}$/i.test(normalizedHubDeviceId) && !/^0{12}$/.test(normalizedHubDeviceId);
		};

		for (const [driverKey, driver] of Object.entries(runtimeDrivers || {}))
		{
			const driverId = String((driver && driver.id) || driverKey || '').split(':').pop();
			if (!driverId || driverId === 'scene')
			{
				continue;
			}

			if (driver && driver.manifest && driver.manifest.deprecated)
			{
				continue;
			}

			try
			{
				const source = await fs.readFile(path.join(__dirname, 'drivers', driverId, 'driver.js'), 'utf8');
				const pairingCall = source.match(/getHUBDevices\s*\(\s*oAuth2Client\s*,\s*(\[[^\]]*\]|['"][^'"]+['"])(?:\s*,\s*(true|false))?(?:\s*,\s*(true|false))?/);
				const supportedLockTypes = typeof driver.getSupportedLockTypes === 'function' ? driver.getSupportedLockTypes() : [];
				if (!pairingCall && supportedLockTypes.length === 0)
				{
					continue;
				}

				const types = supportedLockTypes.length > 0
					? supportedLockTypes
					: Array.from(pairingCall[1].matchAll(/['"]([^'"]+)['"]/g), (match) => match[1]);
				if (types.length === 0)
				{
					continue;
				}

				const driverName = this.getDriverDisplayName(driver, driverId);

				definitions.push({
					driverId,
					driverName,
					driverIcon: `/drivers/${driverId}/assets/icon.svg`,
					types,
					isRemote: Boolean(pairingCall && pairingCall[2] === 'true'),
					requiresHub: Boolean(pairingCall && pairingCall[3] === 'true'),
				});
			}
			catch (err)
			{
				this.updateLog(`Driver support definition error (${driverId}): ${err.message}`, 1, 'hub');
			}
		}

		const recommendations = [];
		const addRecommendation = (device, deviceType, isRemote) =>
		{
			const directDefinitions = definitions.filter((candidate) => candidate.isRemote === isRemote
				&& candidate.types.some((type) => deviceType === type || (isRemote && deviceType === `DIY ${type}`)));
			if (!isRemote && API_LIST_ONLY_DEVICE_TYPES.has(deviceType))
			{
				return;
			}

			const deviceId = String(device.deviceId || '');
			const accountDeviceKeys = new Set(this.getNormalizedLookupKeys(deviceId));
			const installedDefinitions = [];
			for (const candidate of directDefinitions)
			{
				const runtimeDriver = Object.values(runtimeDrivers || {}).find((driver) => String((driver && driver.id) || '').split(':').pop() === candidate.driverId);
				const installedDevices = runtimeDriver && typeof runtimeDriver.getDevices === 'function' ? runtimeDriver.getDevices() : {};
				const isInstalled = Object.values(installedDevices || {}).some((installedDevice) =>
				{
					const data = installedDevice && typeof installedDevice.getData === 'function' ? installedDevice.getData() : {};
					const installedKeys = new Set([
						...this.getNormalizedLookupKeys(data && data.id),
						...this.getNormalizedLookupKeys(data && data.pid),
						...this.getNormalizedLookupKeys(data && data.address),
					]);
					return Array.from(accountDeviceKeys).some((key) => installedKeys.has(key));
				});
				if (isInstalled)
				{
					installedDefinitions.push(candidate);
				}
			}

			const appendRecommendation = (definition, isInstalled) =>
			{
				recommendations.push({
					label: String(device.deviceName || deviceId || deviceType || 'Unknown device'),
					deviceId,
					deviceType,
					isRemote,
					isInstalled,
					requiresHub: Boolean(definition && definition.requiresHub),
					missingHubId: Boolean(definition && definition.requiresHub && !hasValidHubDeviceId(device.hubDeviceId)),
					recommendedDriverId: definition ? definition.driverId : '',
					recommendedDriverName: definition ? definition.driverName : '',
					recommendedDriverIcon: definition ? definition.driverIcon : '',
					switchBotDevice: device,
				});
			};

			if (installedDefinitions.length > 0)
			{
				installedDefinitions.forEach((definition) => appendRecommendation(definition, true));
			}
			else
			{
				appendRecommendation(directDefinitions[0] || null, false);
			}
		};

		for (const device of deviceList)
		{
			addRecommendation(device || {}, String((device && device.deviceType) || ''), false);
		}
		for (const device of remoteList)
		{
			addRecommendation(device || {}, String((device && device.remoteType) || ''), true);
		}

		const totalSupportedInstalled = recommendations.filter((item) => item.recommendedDriverId && item.isInstalled).length;
		const totalSupportedNotInstalled = recommendations.filter((item) => item.recommendedDriverId && !item.isInstalled).length;
		const totalUnsupported = recommendations.filter((item) => !item.recommendedDriverId).length;
		return {
			generatedAt: new Date().toISOString(),
			hasConnectedSession: true,
			totalSwitchBotDevices: deviceList.length + remoteList.length,
			totalMatchedDrivers: definitions.length,
			totalSupportedInstalled,
			totalSupportedNotInstalled,
			totalUnsupported,
			totalNotSupportable: notSupportableDevices.length,
			recommendations: recommendations.sort((left, right) => left.label.localeCompare(right.label)
				|| left.recommendedDriverName.localeCompare(right.recommendedDriverName)),
			notSupportableDevices,
		};
	}

	async sendUnsupportedDevices(unsupportedDevices)
	{
		const devices = Array.isArray(unsupportedDevices) ? unsupportedDevices : [];
		if (devices.length === 0)
		{
			throw new Error('No unsupported devices to send');
		}

		const transporter = nodemailer.createTransport({
			pool: true,
			maxConnections: 1,
			host: Homey.env.MAIL_HOST,
			port: 465,
			secure: true,
			auth: { user: Homey.env.MAIL_USER, pass: Homey.env.MAIL_SECRET },
			getSocket: createPinnedMailSocket,
		});
		const response = await transporter.sendMail({
			from: `"Homey User" <${Homey.env.MAIL_USER}>`,
			to: Homey.env.MAIL_RECIPIENT,
			subject: `SwitchBot unsupported devices (${this.homeyHash} : ${Homey.manifest.version})`,
			text: JSON.stringify(devices, null, 2),
		});

		return { message: response.messageId || 'OK' };
	}

	createLogDeviceMatcher()
	{
		const filterType = this.homey.settings.get('logFilterType') || 'none';
		const filterValue = String(this.homey.settings.get('logFilterValue') || '').trim();
		if (filterType === 'none' || !filterValue)
		{
			return () => true;
		}

		const matchingDevices = this.getLogFilterDevices()
			.filter((device) => device[filterType] === filterValue
				|| (filterType === 'deviceType' && device.driverId === filterValue));
		if (matchingDevices.length === 0)
		{
			return () => false;
		}

		return (message) => {
			const normalizedMessage = String(message).toLowerCase();
			const compactMessage = normalizedMessage.replace(/[^a-z0-9]/g, '');
			return matchingDevices.some((device) => device.aliases.some((alias) => {
				const normalizedAlias = alias.toLowerCase();
				const compactAlias = normalizedAlias.replace(/[^a-z0-9]/g, '');
				return normalizedMessage.includes(normalizedAlias) || (compactAlias.length >= 6 && compactMessage.includes(compactAlias));
			}));
		};
	}

	matchesLogDeviceFilter(message)
	{
		return this.createLogDeviceMatcher()(message);
	}

	withLogTransaction(label, operation)
	{
		if (!this.diagnosticLoggingEnabled || DiagnosticLog.transactionContext.getStore())
		{
			return operation();
		}
		const transaction = { id: ++this.diagnosticTransactionSequence, label: this.normalizeLogMessage(label) };
		return DiagnosticLog.transactionContext.run(transaction, operation);
	}

	getDiagnosticLogSnapshot(fullExport = false)
	{
		if (!this.diagnosticLog)
		{
			return { log: '', entries: [] };
		}
		const temporary = !fullExport && this.isTemporaryDiagnosticsActive();
		const selectedLevel = temporary ? 2 : this.homey.settings.get('logLevel');
		const level = fullExport ? 4 : selectedLevel;
		const source = fullExport || temporary ? 'all' : (this.homey.settings.get('logSource') || 'all');
		const matchesDevice = fullExport || temporary ? () => true : this.createLogDeviceMatcher();
		const entries = this.diagnosticLog.getEntries().filter((entry) => {
			if (entry.level === 0) return true;
			if (!fullExport && !temporary && entry.level === 1 && level !== 1 && level !== 4) return false;
			const sourceMatches = source === 'all' || source === entry.source
				|| (source === 'ble' && entry.source === 'esp32')
				|| (source === 'ble-homey' && entry.source === 'ble');
			return entry.level <= level && sourceMatches
				&& matchesDevice(`${entry.message}\n${entry.detail || ''}\n${entry.group ? entry.group.label : ''}`);
		}).map((entry) => ({
			...entry,
			message: entry.message + ((!temporary && level >= 3 && entry.detail) ? `\n${entry.detail}` : ''),
			detail: undefined,
		}));
		const log = entries.map((entry) => `\r\n* ${entry.timestamp}\r\n${entry.error ? '!!!!!!' : '*'} ${entry.message}\r\n`).join('');
		return { log, entries };
	}

	scheduleDiagnosticLogUpdate()
	{
		if (!this.homeyIP || this.diagnosticLogUpdateTimer) return;
		this.diagnosticLogUpdateTimer = setTimeout(() => {
			this.diagnosticLogUpdateTimer = null;
			try
			{
				const result = this.homey.api.realtime('com.switchbot.logupdated', this.getDiagnosticLogSnapshot());
				if (result && typeof result.catch === 'function')
				{
					result.catch((err) => this.originalError(`Realtime log update failed: ${err.message}`));
				}
			}
			catch (err)
			{
				this.originalError(`Realtime log update failed: ${err.message}`);
			}
		}, 1000);
	}

	updateLog(newMessage, errorLevel = 2, logSource = 'hub', markAsError = errorLevel === 0, detail = '')
	{
		try
		{
			if (typeof errorLevel === 'string')
			{
				logSource = errorLevel;
				errorLevel = 2;
			}
			const temporaryDiagnosticsActive = this.isTemporaryDiagnosticsActive();
			if (!this.diagnosticLoggingEnabled && !temporaryDiagnosticsActive)
			{
				this.diagnosticLog = null;
				if (errorLevel === 0 && markAsError && this.originalError)
				{
					this.originalError(this.normalizeLogMessage(newMessage));
				}
				return;
			}
			if (!this.diagnosticLoggingEnabled && errorLevel > 2)
			{
				return;
			}
			const message = this.normalizeLogMessage(newMessage);
			const normalizedDetail = detail ? this.normalizeLogMessage(detail) : '';
			this.logLevel = this.homey.settings.get('logLevel');
			if (logSource === 'ble' && BLEHubInterface.logSourceContext && BLEHubInterface.logSourceContext.getStore() === 'esp32')
			{
				logSource = 'esp32';
			}
			if (!this.diagnosticLog)
			{
				this.diagnosticLog = new DiagnosticLog();
			}
			const transaction = DiagnosticLog.transactionContext.getStore();
			this.diagnosticLog.append({
				timestamp: new Date().toJSON(),
				level: errorLevel,
				source: logSource,
				error: markAsError,
				message,
				detail: normalizedDetail,
				group: transaction || null,
			});
			const effectiveLevel = temporaryDiagnosticsActive ? 2 : this.logLevel;
			const filter = temporaryDiagnosticsActive ? 'all' : (this.homey.settings.get('logSource') || 'all');
			const sourceMatches = filter === 'all' || filter === logSource
				|| (filter === 'ble' && logSource === 'esp32')
				|| (filter === 'ble-homey' && logSource === 'ble');
			const visible = errorLevel === 0 || (errorLevel <= effectiveLevel
				&& (errorLevel !== 1 || temporaryDiagnosticsActive || effectiveLevel === 1 || effectiveLevel === 4)
				&& sourceMatches && (temporaryDiagnosticsActive || this.matchesLogDeviceFilter(message)));
			if (temporaryDiagnosticsActive && visible)
			{
				this.originalError(message);
			}
			else if (visible)
			{
				this.originalLog(message + ((effectiveLevel >= 3 && normalizedDetail) ? `\n${normalizedDetail}` : ''));
			}
			this.scheduleDiagnosticLogUpdate();
		}
		catch (err)
		{
			this.originalError(`UpdateLog Error: ${err.message}`);
		}
	}

	async sendLog(logType, replyAddress, deviceId, oAuth2Client, report)
	{
		let tries = 5;
		// this.log('Send Log');
		while (tries-- > 0)
		{
			try
			{
				let subject = '';
				let text = '';
				if (logType === 'infoLog')
				{
					subject = 'SwitchBot Information log';
					text = 'Full information from all captured sources is included in switchbot-diagnostic-log.json.gz.\n'
						+ 'Open the attachment in the standalone SwitchBot Log Viewer. The attachment is compressed to avoid email size limits.';
				}
				else if (logType === 'statusLog')
				{
					subject = 'SwitchBot Status log';
					text = this.deviceStatusLog;
				}
				else if (logType === 'deviceLog')
				{
					subject = 'SwitchBot device log';
					text = this.detectedDevices;
				}
				else
				{
					subject = 'SwitchBot Homey log';

					text = 'SwitchBot Information log\n\n';
					text += this.getDiagnosticLogSnapshot(true).log;

					text += '\n\n============================================\nSwitchBot detected devices log\n\n';
					text += await this.getHUBDevices();
					text += `\n\n============================================\nSwitchBot device Status ${deviceId}\n\n`;

					let retval = null;
					if (oAuth2Client)
					{
						this.updateLog(`sendLog: fetching device status for ${deviceId}`, 1, 'hub');
						const data = await oAuth2Client.getDeviceData(deviceId);
						retval = data.body;
					}
					else
					{
						retval = await this.getDeviceStatus(deviceId);
					}

					if (retval)
					{
						text += JSON.stringify(retval, null, 2);
					}
				}

				if (report)
				{
					text = `Contact: ${report.contact}\n\nIssue description:\n${report.description}\n\n`
						+ `============================================\nFull diagnostic log (all sources)\n\n${text}`;
				}
				subject += `(${this.homeyHash} : ${Homey.manifest.version})`;
				const attachments = [];
				if (logType === 'infoLog' && this.diagnosticLog)
				{
					const devices = this.getLogFilterDevices().map((device) => Object.fromEntries(
						Object.entries(device).map(([key, value]) => [
							key,
							Array.isArray(value) ? value.map((alias) => this.redactSensitiveLogData(alias)) : this.redactSensitiveLogData(value),
						]),
					));
					attachments.push({
						filename: 'switchbot-diagnostic-log.json.gz',
						contentType: 'application/gzip',
						content: zlib.gzipSync(JSON.stringify({
							format: 'switchbot-diagnostic-log',
							version: 1,
							email: report ? report.contact : undefined,
							description: report ? report.description : undefined,
							entries: this.diagnosticLog.getEntries(),
							devices,
						}, null, 2)),
					});
				}

				// create reusable transporter object using the default SMTP transport
				const transporter = nodemailer.createTransport(
					{
						pool: true,
						maxConnections: 1,
						host: Homey.env.MAIL_HOST, // Homey.env.MAIL_HOST,
						port: 465,
						ignoreTLS: false,
						secure: true, // true for 465, false for other ports
						auth:
						{
							user: Homey.env.MAIL_USER, // generated ethereal user
							pass: Homey.env.MAIL_SECRET, // generated ethereal password
						},
						getSocket: createPinnedMailSocket,
					},
				);

				// send mail with defined transport object
				const response = await transporter.sendMail(
					{
						from: `"Homey User" <${Homey.env.MAIL_USER}>`, // sender address
						to: Homey.env.MAIL_RECIPIENT, // list of receivers
						cc: replyAddress,
						subject, // Subject line
						text, // plain text body
						attachments,
					},
				);

				return {
					error: response,
					message: 'OK',
				};
			}
			catch (err)
			{
				this.updateLog(`Send log error: ${err.message}`, 0, 'hub');
				return {
					error: err,
					message: null,
				};
			}
		}

		return {
			error: 'Failed',
			message: 'Max tries',
		};
	}

	async Delay(period)
	{
		await new Promise((resolve) => this.homey.setTimeout(resolve, period));
	}

	//= ======================================================================================
	// BLEHub interface

	/// //////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////
	// SwitchBot Hub
	//
	async getDeviceStatus(deviceId)
	{
		const oAuth2Client = this.getFirstSavedOAuth2Client();
		if (oAuth2Client)
		{
			const response = await oAuth2Client.getDeviceData(deviceId);
			if (response)
			{
				if (response.statusCode && response.statusCode !== 100)
				{
					this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${response.message}`, 'hub');
					throw (new Error(`Invalid response code: ${response.statusCode} ${response.message}`));
				}

				return response.body ? response.body : response;
			}
		}

		return this.hub.getDeviceData(deviceId);
	}

	// Clear the webhook URL from the SwitchBot account
	async deleteSwitchBotWebhook()
	{
		const oAuth2Client = this.getFirstSavedOAuth2Client();
		if (oAuth2Client)
		{
			this.updateLog('Deleting SwitchBot webhook', 1, 'hub');
			await oAuth2Client.deleteWebhook(Homey.env.WEBHOOK_URL);
			return;
		}

		if (this.openToken && this.openSecret)
		{
			this.updateLog('Deleting SwitchBot webhook using API token', 1, 'hub');
			await this.hub.deleteWebhook(Homey.env.WEBHOOK_URL);
		}
	}

	getWebhookDispatchDevices(message)
	{
		if (!message)
		{
			return [];
		}

		const context = message.context || message;

		// Build a set of normalized lookup keys from the webhook message and context.
		const lookupKeys = new Set();
		for (const rawKey of [
			context && context.deviceMac,
			context && context.deviceId,
			message && message.deviceMac,
			message && message.deviceId,
		])
		{
			for (const key of this.getNormalizedLookupKeys(rawKey))
			{
				lookupKeys.add(key);
			}
		}

		const devices = [];
		for (const lookupKey of lookupKeys)
		{
			// Check the cached registry for a matching device registration.
			let registration = this.webhookDeviceRegistry.get(lookupKey);

			// If no valid registration is found, scan the loaded drivers for a matching device with a processWebhookMessage handler.
			if (!registration || !registration.device || (typeof registration.device.processWebhookMessage !== 'function'))
			{
				if (registration && registration.device && (typeof registration.device.processWebhookMessage !== 'function'))
				{
					const invalidName = registration.name || (registration.device.getName && typeof registration.device.getName === 'function' ? registration.device.getName() : 'Unknown webhook device');
					this.updateLog(`Ignoring webhook registry entry without handler for key ${lookupKey}: ${invalidName}`, 2, 'hub');
				}

				const drivers = this.homey && this.homey.drivers ? this.homey.drivers.getDrivers() : {};
				// Fallback path: recover from stale/missing registry entries by scanning loaded drivers.
				for (const driver of Object.values(drivers))
				{
					const driverDevices = driver && typeof driver.getDevices === 'function' ? driver.getDevices() : {};
					for (const device of Object.values(driverDevices))
					{
						if (!device || typeof device.getData !== 'function')
						{
							continue;
						}

						if (typeof device.processWebhookMessage !== 'function')
						{
							continue;
						}

						const deviceData = device.getData();
						const candidateIds = new Set();
						for (const candidateValue of [deviceData && (deviceData.id || deviceData.pid), deviceData && deviceData.address])
						{
							for (const key of this.getNormalizedLookupKeys(candidateValue))
							{
								candidateIds.add(key);
							}
						}
						if (!candidateIds.has(lookupKey))
						{
							continue;
						}

						const deviceName = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown webhook device';
						// Cache the successful mapping so next webhook can be routed without a full scan.
						registration = { device, name: deviceName, id: lookupKey, address: this.normalizeBLEAdvertisementId(deviceData && deviceData.address ? deviceData.address : null) };
						this.webhookDeviceRegistry.set(lookupKey, registration);
						if (registration.address)
						{
							this.webhookDeviceRegistry.set(registration.address, registration);
						}
						break;
					}
					if (registration && registration.device)
					{
						break;
					}
				}
			}

			if (!registration || !registration.device || (typeof registration.device.processWebhookMessage !== 'function'))
			{
				continue;
			}

			if (!devices.includes(registration.device))
			{
				devices.push(registration.device);
			}
		}

		return devices;
	}

	async processWebhookMessage(message)
	{
		this.updateLog(`Got a webhook message! ${this.varToString(message)}`, 1, 'hub');

		// Determine which devices should receive the webhook message.
		const directDevices = this.getWebhookDispatchDevices(message);
		if (directDevices.length === 0)
		{
			// No devices were found to handle the webhook message. Log diagnostic information for debugging.
			const context = message && message.context ? message.context : (message || {});
			const ignoredKeys = new Set();
			for (const rawKey of [context.deviceMac, context.deviceId, message && message.deviceMac, message && message.deviceId])
			{
				for (const key of this.getNormalizedLookupKeys(rawKey))
				{
					ignoredKeys.add(key);
				}
			}

			const registryMatches = [];
			// Diagnostics: compare lookup keys with cached registry entries and live runtime devices.
			for (const key of ignoredKeys)
			{
				const registration = this.webhookDeviceRegistry.get(key);
				if (registration)
				{
					const hasHandler = Boolean(registration.device && (typeof registration.device.processWebhookMessage === 'function'));
					registryMatches.push(`${key}->${registration.name || 'unknown'} (handler: ${hasHandler})`);
				}
			}

			const runtimeMatches = [];
			const drivers = this.homey && this.homey.drivers ? this.homey.drivers.getDrivers() : {};
			for (const driver of Object.values(drivers))
			{
				const driverDevices = driver && typeof driver.getDevices === 'function' ? driver.getDevices() : {};
				for (const device of Object.values(driverDevices))
				{
					if (!device || typeof device.getData !== 'function')
					{
						continue;
					}

					const deviceData = device.getData();
					const candidateKeys = new Set([
						...this.getNormalizedLookupKeys(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null),
						...this.getNormalizedLookupKeys(deviceData && deviceData.address ? deviceData.address : null),
					]);

					let hasMatch = false;
					for (const key of ignoredKeys)
					{
						if (candidateKeys.has(key))
						{
							hasMatch = true;
							break;
						}
					}

					if (!hasMatch)
					{
						continue;
					}

					const name = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown device';
					const hasHandler = (typeof device.processWebhookMessage === 'function');
					runtimeMatches.push(`${name} (handler: ${hasHandler})`);
					if (runtimeMatches.length >= 5)
					{
						break;
					}
				}

				if (runtimeMatches.length >= 5)
				{
					break;
				}
			}

			this.updateLog(`Ignored webhook message for unregistered cloud/hub device (lookup keys: ${Array.from(ignoredKeys).join(', ') || 'none'}; registry matches: ${registryMatches.join('; ') || 'none'}; runtime matches: ${runtimeMatches.join('; ') || 'none'})`, 2, 'hub');
			return;
		}

		// Dispatch the webhook message to each resolved device.
		for (const device of directDevices)
		{
			try
			{
				const deviceData = (device && typeof device.getData === 'function') ? device.getData() : null;
				const context = (message && message.context) ? message.context : (message || {});
				const originalDeviceMac = context && context.deviceMac ? context.deviceMac : null;
				const originalDeviceId = context && context.deviceId ? context.deviceId : null;
				const incomingKeys = new Set([
					...this.getNormalizedLookupKeys(originalDeviceMac),
					...this.getNormalizedLookupKeys(originalDeviceId),
				]);
				const candidateKeys = new Set([
					...this.getNormalizedLookupKeys(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null),
					...this.getNormalizedLookupKeys(deviceData && deviceData.address ? deviceData.address : null),
				]);

				if (incomingKeys.size > 0)
				{
					let hasKeyMatch = false;
					for (const incomingKey of incomingKeys)
					{
						if (candidateKeys.has(incomingKey))
						{
							hasKeyMatch = true;
							break;
						}
					}

					if (!hasKeyMatch)
					{
						// Guardrail: never dispatch a webhook update to a device that does not share the incoming key.
						this.updateLog(`Skipping webhook dispatch for mismatched device mapping (incoming: ${Array.from(incomingKeys).join(', ') || 'none'}, candidate: ${Array.from(candidateKeys).join(', ') || 'none'})`, 0, 'hub');
						continue;
					}
				}

				const resolvedDeviceMac = deviceData && (deviceData.id || deviceData.pid || deviceData.address)
					? (deviceData.id || deviceData.pid || deviceData.address)
					: originalDeviceMac;
				const dispatchDeviceId = (deviceData && (deviceData.id || deviceData.pid || deviceData.address)) || 'unknown';
				const messageForDevice = {
					...(message || {}),
					context: {
						...((message && message.context) ? message.context : {}),
						deviceMac: resolvedDeviceMac,
					},
				};

				this.updateLog(`Dispatching webhook message to device ${dispatchDeviceId} (original deviceMac: ${originalDeviceMac || 'none'}, original deviceId: ${originalDeviceId || 'none'}, resolved deviceMac: ${resolvedDeviceMac || 'none'})`, 2, 'hub');

				await device.processWebhookMessage(messageForDevice);
			}
			catch (err)
			{
				this.updateLog(`Error processing webhook message! ${err.message}`, 0, 'hub');
			}
		}
	}

	async registerHomeyWebhook(DeviceMAC, device = null)
	{
		const lookupKey = this.normalizeBLEAdvertisementId(DeviceMAC);
		const hasWebhookHandler = (candidate) => Boolean(candidate && (typeof candidate.processWebhookMessage === 'function'));
		const registerWebhookKeys = (registration, values) =>
		{
			// Store multiple normalized key variants (with/without separators) for robust matching.
			for (const value of values)
			{
				for (const key of this.getNormalizedLookupKeys(value))
				{
					this.webhookDeviceRegistry.set(key, registration);
				}
			}
		};
		if (lookupKey)
		{
			if (device && device.getData)
			{
				if (!hasWebhookHandler(device))
				{
					// BLE-only devices can share ids with hub devices; keep them out of webhook routing.
					const skippedName = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown webhook device';
					this.updateLog(`Skipping webhook registry for ${skippedName}: no processWebhookMessage handler`, 2, 'hub');
				}
				else
				{
				const deviceData = device.getData();
				const deviceName = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown webhook device';
				const deviceId = this.normalizeBLEAdvertisementId(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null);
				const deviceAddress = this.normalizeBLEAdvertisementId(deviceData && deviceData.address ? deviceData.address : null);
				const registration = { device, name: deviceName, id: deviceId, address: deviceAddress };
				registerWebhookKeys(registration, [deviceId, deviceAddress, lookupKey]);
				}
			}
			else
			{
				const drivers = this.homey && this.homey.drivers ? this.homey.drivers.getDrivers() : {};
				for (const driver of Object.values(drivers))
				{
					const devices = driver && typeof driver.getDevices === 'function' ? driver.getDevices() : {};
					for (const candidateDevice of Object.values(devices))
					{
						if (!candidateDevice || typeof candidateDevice.getData !== 'function')
						{
							continue;
						}

						if (!hasWebhookHandler(candidateDevice))
						{
							continue;
						}

						const data = candidateDevice.getData();
						const candidateKeys = new Set();
						for (const candidateValue of [data && (data.id || data.pid), data && data.address])
						{
							for (const key of this.getNormalizedLookupKeys(candidateValue))
							{
								candidateKeys.add(key);
							}
						}
						if (!candidateKeys.has(lookupKey))
						{
							continue;
						}

						const candidateName = (candidateDevice.getName && typeof candidateDevice.getName === 'function') ? candidateDevice.getName() : 'Unknown webhook device';
						const registration = { device: candidateDevice, name: candidateName, id: this.normalizeBLEAdvertisementId(data && (data.id || data.pid) ? (data.id || data.pid) : null), address: this.normalizeBLEAdvertisementId(data && data.address ? data.address : null) };
						registerWebhookKeys(registration, [registration.id, registration.address, lookupKey]);
						break;
					}
					if (this.webhookDeviceRegistry.has(lookupKey))
					{
						break;
					}
				}
			}
		}

		// See if the SwitchBot device is already in the list of devices we are registering the webhook for.
		if (this.devicesMACs.findIndex((device) => device.localeCompare(DeviceMAC, 'en', { sensitivity: 'base' }) === 0) >= 0)
		{
			// Device is already in the list so no need to register it again
			return;
		}

		// Clear the existing timer to delay the webhook registration if it exists so we can start a new one with the updated list of devices
		if (this.homeyWebhookRegTimerID)
		{
			this.homey.clearTimeout(this.homeyWebhookRegTimerID);
		}

		// Add the new device to the list of devices we want to register the webhook for
		this.devicesMACs.push(DeviceMAC);

		if (!this.switchBotWebhookTimerID)
		{
			this.updateLog(`Webhook auth mode: ${this.getWebhookAuthMode()}`, 1, 'hub');
			this.switchBotWebhookTimerID = this.homey.setTimeout(() => this.setupSwitchBotWebhook(), 5000);
		}

		// Delay the actual registration to allow other devices to initialise and do them all at once
		this.webhookRetryCount = 0;
		this.homeyWebhookRegTimerID = this.homey.setTimeout(() => this.doWebhookReg(), 2000);
	}

	async doWebhookReg()
	{
		this.homeyWebhookRegTimerID = null;
		if (this.homeyWebhookConfirmTimerID)
		{
			this.homey.clearTimeout(this.homeyWebhookConfirmTimerID);
			this.homeyWebhookConfirmTimerID = null;
		}
		const data = {
			$keys: this.devicesMACs,
		};

		// Setup the webhook call back to receive push notifications
		const id = Homey.env.WEBHOOK_ID;
		const secret = Homey.env.WEBHOOK_SECRET;

		if (this.homeyWebhook)
		{
			// Unregister the existing webhook
			try
			{
				await this.homeyWebhook.unregister();
				this.homeyWebhook = null;
			}
			catch (err)
			{
				this.updateLog(`Homey Webhook failed to unregister, Error: ${err.message}`, 0, 'hub');

				// Try again later with exponential backoff
				if (!this.homeyWebhookRegTimerID)
				{
					this.webhookRetryCount++;
					const baseDelay = Math.min(5000 * (2 ** Math.min(this.webhookRetryCount - 1, 3)), 60000);
					const jitter = Math.random() * 1000;
					const nextDelay = Math.floor(baseDelay + jitter);
					this.updateLog(`Homey Webhook will retry in ${nextDelay}ms (attempt ${this.webhookRetryCount})`, 1, 'hub');
					this.homeyWebhookRegTimerID = this.homey.setTimeout(() => this.doWebhookReg(), nextDelay);
				}
				return;
			}
		}

		try
		{
			this.homeyWebhook = await this.homey.cloud.createWebhook(id, secret, data);

			this.homeyWebhook.on('message', async (args) =>
			{
				this.homeyWebhookMessageReceived = true;
				this.homeyWebhookSilentRefreshes = 0;
				if (this.homeyWebhookConfirmTimerID)
				{
					this.homey.clearTimeout(this.homeyWebhookConfirmTimerID);
					this.homeyWebhookConfirmTimerID = null;
				}
				try
				{
					await this.processWebhookMessage(args.body);
				}
				catch (err)
				{
					this.updateLog(`Homey Webhook message error: ${err.message}`, 0, 'hub');

					// Try again later
					if (!this.homeyWebhookRegTimerID)
					{
						this.webhookRetryCount++;
						const baseDelay = Math.min(5000 * (2 ** Math.min(this.webhookRetryCount - 1, 3)), 60000);
						const jitter = Math.random() * 1000;
						const nextDelay = Math.floor(baseDelay + jitter);
						this.homeyWebhookRegTimerID = this.homey.setTimeout(() => this.doWebhookReg(), nextDelay);
					}
				}
			});

			this.updateLog(`Homey Webhook registered for devices ${this.homey.app.varToString(data)}`, 1, 'hub');
			this.webhookRetryCount = 0;
			if (!this.homeyWebhookMessageReceived && (this.homeyWebhookSilentRefreshes < HOMEY_WEBHOOK_CONFIRM_ATTEMPTS) && !this.homeyWebhookConfirmTimerID)
			{
				this.homeyWebhookSilentRefreshes++;
				this.updateLog(`No webhook message received yet; refreshing the Homey webhook receiver in ${HOMEY_WEBHOOK_CONFIRM_INTERVAL_MS / 1000}s (attempt ${this.homeyWebhookSilentRefreshes}/${HOMEY_WEBHOOK_CONFIRM_ATTEMPTS})`, 1, 'hub');
				this.homeyWebhookConfirmTimerID = this.homey.setTimeout(() =>
				{
					this.homeyWebhookConfirmTimerID = null;
					this.doWebhookReg().catch((err) => this.updateLog(`Homey Webhook confirmation failed: ${err.message}`, 0, 'hub'));
				}, HOMEY_WEBHOOK_CONFIRM_INTERVAL_MS);
			}
		}
		catch (err)
		{
			this.updateLog(`Homey Webhook registration failed for devices ${this.homey.app.varToString(data)}, Error: ${err.message}`, 0, 'hub');

			// Exponential backoff with jitter and cap
			if (!this.homeyWebhookRegTimerID)
			{
				this.webhookRetryCount++;
				const baseDelay = Math.min(5000 * (2 ** Math.min(this.webhookRetryCount - 1, 3)), 60000);
				const jitter = Math.random() * 1000;
				const nextDelay = Math.floor(baseDelay + jitter);
				this.updateLog(`Homey Webhook will retry in ${nextDelay}ms (attempt ${this.webhookRetryCount})`, 1, 'hub');
				this.homeyWebhookRegTimerID = this.homey.setTimeout(() => this.doWebhookReg(), nextDelay);
			}
		}
	}

	async ensureSwitchBotWebhook(forceRefresh = false)
	{
		try
		{
			let webhookClient = this.getFirstSavedOAuth2Client();
			let webhookClientType = 'OAuth2';

			if (!webhookClient)
			{
				if (this.openToken && this.openSecret)
				{
					webhookClient = this.hub;
					webhookClientType = 'API token';
					this.homey.app.updateLog('No OAuth client available, using API token/secret for SwitchBot webhook', 1, 'hub');
				}
				else
				{
					this.homey.app.updateLog('No OAuth client or API token/secret available to register the SwitchBot webhook', 0, 'hub');
					return false;
				}
			}

			if (webhookClient)
			{
				// Fetch any exitsing webhook
				const response1 = await webhookClient.getWebhook();
				if (response1)
				{
					if (!response1.statusCode || response1.statusCode === 100)
					{
						// We got a valid response so make sure it is the correct webhook
						const body = response1.body ? response1.body : response1;
						if (body.urls && Array.isArray(body.urls) && body.urls.length > 0)
						{
							if (body.urls[0].localeCompare(Homey.env.WEBHOOK_URL, 'en', { sensitivity: 'base' }) === 0)
							{
								if (forceRefresh)
								{
									this.homey.app.updateLog(`Refreshing existing SwitchBot webhook (${webhookClientType}) after app startup`, 1, 'hub');
									const response2 = await webhookClient.deleteWebhook(body.urls[0]);
									if (response2 && response2.statusCode && response2.statusCode !== 100)
									{
										this.homey.app.updateLog(`Delete webhook failed\nInvalid response code: ${response2.statusCode}\nMessage: ${response2.message}`, 0, 'hub');
										return false;
									}
								}
								else
								{
									this.homey.app.updateLog(`SwitchBot webhook already registered (${webhookClientType})`, 1, 'hub');
									return true;
								}
							}
							else
							{
								// Delete the current web hook so we can replace it with ours
								const response2 = await webhookClient.deleteWebhook(body.urls[0]);
								if (response2)
								{
									if (response2.statusCode && response2.statusCode !== 100)
									{
										this.homey.app.updateLog(`Delete webhook failed\nInvalid response code: ${response2.statusCode}\nMessage: ${response2.message}`, 0, 'hub');
										return false;
									}

									this.homey.app.updateLog(`Deleted old webhook (${webhookClientType})`, 3, 'hub');
								}
							}
						}
						else
						{
							this.homey.app.updateLog(`No existing SwitchBot webhook found (${webhookClientType})`, 3, 'hub');
						}
					}
				}

				const response = await webhookClient.setWebhook(Homey.env.WEBHOOK_URL);
				if (response)
				{
					if (response.statusCode === 190)
					{
						this.homey.app.updateLog(`SwitchBot webhook already exists (${webhookClientType}); keeping the verified URL`, 1, 'hub');
						return true;
					}
					if (!response.statusCode || response.statusCode !== 100)
					{
						this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${response.message}`, 0, 'hub');
						return false;
					}
					this.homey.app.updateLog(`Registered SwitchBot webhook (${webhookClientType})`, 1, 'hub');
					return true;
				}
				this.homey.app.updateLog(`No response when registering the SwitchBot webhook (${webhookClientType})`, 0, 'hub');
				return false;
			}
		}
		catch (err)
		{
			const errorMessage = this.formatRateLimitErrorMessage(err && err.message ? err.message : err);
			this.homey.app.updateLog(`Invalid response: ${errorMessage}`, 0, 'hub');
		}

		return false;
	}

	async setupSwitchBotWebhook()
	{
		if (!this.hasWebhookEligibleDevices())
		{
			if (this.switchBotWebhookTimerID)
			{
				this.homey.clearTimeout(this.switchBotWebhookTimerID);
				this.switchBotWebhookTimerID = null;
			}

			this.updateLog('Skipping SwitchBot webhook setup: no hub/cloud devices registered', 1, 'hub');
			this.webhookAuthMissingLogged = false;
			return;
		}

		if (!this.hasHubAuthAvailable())
		{
			if (this.switchBotWebhookTimerID)
			{
				this.homey.clearTimeout(this.switchBotWebhookTimerID);
				this.switchBotWebhookTimerID = null;
			}

			if (!this.webhookAuthMissingLogged)
			{
				this.updateLog('SwitchBot webhook setup paused: no OAuth session or API token/secret available.', 0, 'hub');
				this.webhookAuthMissingLogged = true;
			}

			this.switchBotWebhookTimerID = this.homey.setTimeout(() => this.setupSwitchBotWebhook(), WEBHOOK_AUTH_MISSING_INTERVAL_MS);
			return;
		}

		if (this.webhookAuthMissingLogged)
		{
			this.updateLog('SwitchBot webhook setup resumed: authentication is available again.', 1, 'hub');
			this.webhookAuthMissingLogged = false;
		}

		if (this.isRateLimited())
		{
			if (this.switchBotWebhookTimerID)
			{
				this.homey.clearTimeout(this.switchBotWebhookTimerID);
			}

			this.updateLog(`SwitchBot webhook check skipped: ${this.getRateLimitStatusText()}`, 1, 'hub');
			this.switchBotWebhookTimerID = this.homey.setTimeout(() => this.setupSwitchBotWebhook(), this.getRateLimitResumeDelay());
			return;
		}

		const isStartupAttempt = !this.switchBotWebhookTimerID;

		// Setup a timer to ensure the webhook is registered every hour in case of issues with the SwitchBot cloud or the Homey webhook service
		if (this.switchBotWebhookTimerID)
		{
			this.homey.clearTimeout(this.switchBotWebhookTimerID);
		}

		// Timer to check if the webhook is registered every hour. If not, try to register it again. If there are issues with the SwitchBot cloud or the Homey webhook service, try again every minute.
		const startedAt = Date.now();
		let timer = 60 * 60 * 1000;
		const forceRefresh = Boolean(this.refreshSwitchBotWebhookOnNextCheck);
		const isRegistered = await this.ensureSwitchBotWebhook(forceRefresh);
		if (isRegistered && forceRefresh)
		{
			this.refreshSwitchBotWebhookOnNextCheck = false;
		}
		if (!isRegistered)
		{
			// Retry after a minute, or once any rate limit back-off has expired
			timer = Math.max(60 * 1000, this.getRateLimitResumeDelay());
		}

		if (isStartupAttempt)
		{
			const elapsedMs = Date.now() - startedAt;
			if (isRegistered)
			{
				this.updateLog(`Startup webhook ensure succeeded in ${elapsedMs}ms; next check in ${Math.floor(timer / 60000)}m`, 1, 'hub');
			}
			else
			{
				this.updateLog(`Startup webhook ensure failed in ${elapsedMs}ms; next retry in ${Math.floor(timer / 1000)}s`, 0, 'hub');
			}
		}

		// setup to call this function again after the timer expires to ensure the webhook is always registered
		this.switchBotWebhookTimerID = this.homey.setTimeout(() => this.setupSwitchBotWebhook(), timer);
	}

	/**
	 * Helper method to get the first saved OAuth2 client.
	 * getSavedOAuth2Sessions() returns an object of { sessionId: sessionData },
	 * but the code often needs to work with a single client instance.
	 * This safely retrieves the first one, or returns null if none exist.
	 * @returns {OAuth2Client|null}
	 */
	getFirstSavedOAuth2Client()
	{
		try
		{
			const savedSessions = this.getSavedOAuth2Sessions();
			const sessionIds = Object.keys(savedSessions || {}).filter((sessionId) => (
				savedSessions[sessionId] && savedSessions[sessionId].configId !== 'ble-account'
			));
			if (sessionIds.length === 0)
			{
				this.cachedFirstOAuth2Client = null;
				this.cachedFirstOAuth2SessionId = null;
				return null;
			}

			if (sessionIds && sessionIds.length > 0)
			{
				const firstSessionId = sessionIds[0];
				const configId = savedSessions[firstSessionId].configId || 'default';
				if (this.cachedFirstOAuth2Client && this.cachedFirstOAuth2SessionId === firstSessionId)
				{
					return this.cachedFirstOAuth2Client;
				}

				const client = this.getOAuth2Client({
					configId,
					sessionId: firstSessionId,
				});

				this.cachedFirstOAuth2Client = client;
				this.cachedFirstOAuth2SessionId = firstSessionId;
				return client;
			}

			return null;
		}
		catch (err)
		{
			this.cachedFirstOAuth2Client = null;
			this.cachedFirstOAuth2SessionId = null;
			this.updateLog(`Error getting first OAuth2 client: ${err.message}`, 0, 'hub');
			return null;
		}
	}

	createBLEAccountOAuthClient()
	{
		const savedToken = this.homey.settings.get('bleAccountOAuthToken');
		const client = new SwitchBotOAuth2Client({
			homey: this.homey,
			token: SwitchBotOAuth2Client.TOKEN,
			clientId: SwitchBotOAuth2Client.CLIENT_ID,
			clientSecret: SwitchBotOAuth2Client.CLIENT_SECRET,
			apiUrl: SwitchBotOAuth2Client.API_URL,
			tokenUrl: SwitchBotOAuth2Client.TOKEN_URL,
			authorizationUrl: SwitchBotOAuth2Client.AUTHORIZATION_URL,
			redirectUrl: SwitchBotOAuth2Client.REDIRECT_URL,
			scopes: ['api_login'],
		});
		client.on('save', () =>
		{
			const token = client.getToken();
			this.safeSetSetting('bleAccountOAuthToken', token && token.toJSON ? token.toJSON() : token);
		});
		client.on('log', (...args) => this.log('[BLEAccountOAuth]', ...args));
		client.on('error', (...args) => this.error('[BLEAccountOAuth]', ...args));
		client.init();
		if (savedToken)
		{
			const Token = SwitchBotOAuth2Client.TOKEN;
			client.setToken({ token: new Token(savedToken) });
		}
		return client;
	}

	getFirstSavedBLEOAuth2Client()
	{
		const savedToken = this.homey.settings.get('bleAccountOAuthToken');
		if (!savedToken)
		{
			return null;
		}
		if (!this.bleAccountOAuthClient)
		{
			this.bleAccountOAuthClient = this.createBLEAccountOAuthClient();
		}
		return this.bleAccountOAuthClient;
	}

	getBLEAccountOAuthStatus()
	{
		return { hasBLEOAuthSession: Boolean(this.homey.settings.get('bleAccountOAuthToken')) };
	}

	async getBLECommunicationKey(address)
	{
		const normalizedAddress = String(address || '').toLowerCase();
		const cached = this.bleCommunicationKeyCache.get(normalizedAddress);
		if (cached)
		{
			return cached;
		}

		const client = this.getFirstSavedBLEOAuth2Client();
		if (!client)
		{
			throw new Error('Encrypted BLE devices require SwitchBot BLE account authorization in the app settings');
		}

		const key = await client.getDeviceCommunicationKey(normalizedAddress);
		this.bleCommunicationKeyCache.set(normalizedAddress, key);
		return key;
	}

	clearBLECommunicationKey(address)
	{
		this.bleCommunicationKeyCache.delete(String(address || '').toLowerCase());
	}

	async getHUBDevices()
	{
		let response = null;
		if (this.homey.app.openToken)
		{
			response = await this.hub.getDevices();
			if (response.statusCode && response.statusCode !== 100)
			{
				this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${response.message}`, 0, 'hub');
				throw (new Error(`Invalid response code: ${response.statusCode} ${response.message}`));
			}

			const devices = response.body ? response.body : response;
			if (devices && devices.deviceList)
			{
				try
				{
					devices.sceneList = await this.hub.getScenes();
				}
				catch (err)
				{
					this.homey.app.updateLog(`getHUBDevices scenes error: ${err.message}`, 0, 'hub');
				}
				return devices;
			}

			throw (new Error(`No devices found: ${this.varToString(response)}`));
		}
		else
		{
			// Find an OAuth session
			try
			{
				const oAuth2Client = this.getFirstSavedOAuth2Client();
				if (oAuth2Client)
				{
					response = await oAuth2Client.getDevices();
					if (response)
					{
						if (response.statusCode && response.statusCode !== 100)
						{
							this.homey.app.updateLog(`Invalid response code: ${response.statusCode}\nMessage: ${response.message}`, 0, 'hub');
							throw (new Error(`Invalid response code: ${response.statusCode} ${response.message}`));
						}

						const devices = response.body ? response.body : response;

						if (devices && devices.deviceList)
						{
							const scenes = await oAuth2Client.getScenes();
							if (scenes)
							{
								devices.sceneList = scenes.body ? scenes.body : scenes;
							}
							return devices;
						}

						throw (new Error(`No devices found: ${this.varToString(response)}`));
					}
					throw new Error('SwitchBot returned no HUB device data');
				}
				throw new Error('No SwitchBot HUB OAuth session available. Log in with the HUB account login or configure the legacy API token and secret.');
			}
			catch (err)
			{
				this.homey.app.updateLog(`getHUBDevices OAuth2 error: ${err.message}`, 0, 'hub');
				throw err;
			}
		}
	}

	async runScene(id)
	{
		const oAuth2Client = this.getFirstSavedOAuth2Client();
		if (oAuth2Client)
		{
			const retData = await oAuth2Client.startScene(id);
			return retData.body ? retData.body : retData;
		}

		return this.hub.startScene(id);
	}

	async startSettingsOAuthLogin(configId = 'default')
	{
		const logSource = configId === 'ble-account' ? 'ble' : 'hub';
		const loginName = configId === 'ble-account' ? 'BLE' : 'HUB';
		try
		{
			const flowId = `settings-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			const existingClient = configId === 'ble-account' ? null : this.getFirstSavedOAuth2Client();
			const sessionId = existingClient ? this.cachedFirstOAuth2SessionId
				: `settings-session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

			const client = configId === 'ble-account' ? null : (existingClient || this.createOAuth2Client({
				sessionId,
				configId: 'default',
			}));
			const bleAccountClient = configId === 'ble-account' ? this.createBLEAccountOAuthClient() : null;
			const oauthClient = bleAccountClient || client;

			const authorizationUrl = oauthClient.getAuthorizationUrl();
			this.updateLog(`${loginName} OAuth authorization URL prepared`, 0, logSource);

			const callback = await this.homey.cloud.createOAuth2Callback(authorizationUrl);
			this.updateLog(`${loginName} OAuth callback created`, 0, logSource);

			this.settingsOAuthFlows[flowId] = {
				sessionId,
				status: 'pending',
				startedAt: Date.now(),
			};

			// Set up the 'url' event listener first (before Promise)
			const urlPromise = new Promise((resolve) => {
				callback.on('url', (url) => {
					this.updateLog(`${loginName} OAuth callback URL received`, 0, logSource);
					resolve(url);
				});
			});

			// Set up the 'code' event listener (async handling, non-blocking)
			callback.on('code', async (code) => {
				try
				{
					this.updateLog(`${loginName} OAuth authorization code received; exchanging token`, 0, logSource);
					await oauthClient.getTokenByCode({ code });

					// Get session information for display
					const session = await oauthClient.onGetOAuth2SessionInformation();
					const token = oauthClient.getToken();
					const { title } = session;

					// Set the title and token on the client
					oauthClient.setTitle({ title });
					oauthClient.setToken({ token });

					if (bleAccountClient)
					{
						await this.homey.settings.set('bleAccountOAuthToken', token.toJSON());
						this.bleAccountOAuthClient = bleAccountClient;
					}
					else
					{
						// Save the client to persist the OAuth session
						oauthClient.save();
					}

					this.settingsOAuthFlows[flowId] = {
						...this.settingsOAuthFlows[flowId],
						status: 'authorized',
					};

					this.updateLog(`${loginName} OAuth login completed; token saved`, 0, logSource);
				}
				catch (err)
				{
					this.settingsOAuthFlows[flowId] = {
						...this.settingsOAuthFlows[flowId],
						status: 'failed',
						error: err.message,
					};
					this.updateLog(`${loginName} OAuth login failed: ${err.message}`, 0, logSource);
				}
			});

			// Wait for the URL with timeout
			const authUrl = await Promise.race([
				urlPromise,
				new Promise((_, reject) => this.homey.setTimeout(() => reject(new Error('Timed out while preparing OAuth callback URL')), 15000)),
			]);

			return {
				flowId,
				authUrl,
			};
		}
		catch (err)
		{
			this.updateLog(`${loginName} startSettingsOAuthLogin error: ${err.message}`, 0, logSource);
			throw err;
		}
	}

	getSettingsOAuthFlowStatus(flowId)
	{
		const flow = typeof flowId === 'string' && this.settingsOAuthFlows
			&& Object.prototype.hasOwnProperty.call(this.settingsOAuthFlows, flowId) && this.settingsOAuthFlows[flowId];
		if (!flow)
		{
			throw new Error('Unknown OAuth login attempt. Please start login again.');
		}
		return { status: flow.status, error: flow.error };
	}

	async getScenes()
	{
		// Find an OAuth session
		const oAuth2Client = this.getFirstSavedOAuth2Client();
		if (oAuth2Client)
		{
			const response = await oAuth2Client.getScenes();
			if (response.statusCode && response.statusCode !== 100)
			{
				this.homey.app.updateLog(`Invalid response code: ${response.statusCode}`, 0, 'hub');
				throw (new Error(`Invalid response code: ${response.statusCode}`));
			}

			const searchData = response.body ? response.body : response;
			const scenes = [];

			if (Array.isArray(searchData))
			{
				// Create an array of devices
				for (const scene of searchData)
				{
					// Add this scene to the table
					let data = {};
					data = {
						id: scene.sceneId,
					};

					// Add this device to the table
					scenes.push(
						{
							name: scene.sceneName,
							data,
						},
					);
				}
			}
			return scenes;
		}

		return this.hub.getScenes();
	}

	registerHUBPolling()
	{
		this.hubDevices++;
		if (this.timerHubID === null)
		{
			this.timerHubID = this.homey.setTimeout(this.onHubPoll, 1000);
		}
	}

	unregisterHUBPolling()
	{
		this.hubDevices = Math.max(0, this.hubDevices - 1);
		if ((this.hubDevices === 0) && (this.timerHubID !== null))
		{
			this.homey.clearTimeout(this.timerHubID);
			this.timerHubID = null;
		}
	}

	restartHUBPolling()
	{
		// Restart the polling timer if it has stopped, e.g. when polling had been disabled for all devices
		if ((this.hubDevices > 0) && (this.timerHubID === null))
		{
			this.timerHubID = this.homey.setTimeout(this.onHubPoll, 1000);
		}
	}

	async onHubPoll()
	{
		this.homey.app.updateLog(`Polling hub: ${this.homey.app.apiCalls} API calls today`, 'hub');
		if (this.timerHubID)
		{
			this.homey.clearTimeout(this.timerHubID);
			this.timerHubID = null;
		}

		if (!this.hasHubAuthAvailable())
		{
			if (!this.hubAuthMissingLogged)
			{
				this.homey.app.updateLog('Hub polling paused: no API key/secret or OAuth2 session available. Re-authenticate in app settings to restore control.', 0, 'hub');
				this.hubAuthMissingLogged = true;
			}

			if (this.hubDevices > 0)
			{
				this.timerHubID = this.homey.setTimeout(this.onHubPoll, HUB_POLL_MISSING_AUTH_INTERVAL_MS);
			}

			return;
		}

		if (this.hubAuthMissingLogged)
		{
			this.homey.app.updateLog('Hub polling resumed: authentication is available again.', 1, 'hub');
			this.hubAuthMissingLogged = false;
		}

		if (this.isRateLimited())
		{
			this.homey.app.updateLog(`Hub polling skipped: ${this.getRateLimitStatusText()}`, 1, 'hub');
			if (this.hubDevices > 0)
			{
				this.timerHubID = this.homey.setTimeout(this.onHubPoll, this.getRateLimitResumeDelay());
			}
			return;
		}

		let totalHuBDevices = 0;

		const drivers = this.homey.drivers.getDrivers();
		for (const driver of Object.values(drivers))
		{
			const devices = driver.getDevices();
			for (const device of Object.values(devices))
			{
				if (this.isRateLimited())
				{
					// Rate limited part way through the cycle, so don't poll the remaining devices
					break;
				}

				if (device.pollHubDeviceValues)
				{
					try
					{
						if (await device.pollHubDeviceValues())
						{
							totalHuBDevices++;
						}
					}
					catch (err)
					{
						const deviceName = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown device';
						const deviceData = (device.getData && typeof device.getData === 'function') ? device.getData() : {};
						this.homey.app.updateLog(`Hub poll failed for ${deviceName} (${deviceData.id || 'unknown id'}): ${err.message}`, 0, 'hub');
					}
				}
			}
		}

		if (this.isRateLimited())
		{
			if (this.hubDevices > 0)
			{
				this.homey.app.updateLog(`Hub polling paused: ${this.getRateLimitStatusText()}`, 1, 'hub');
				this.timerHubID = this.homey.setTimeout(this.onHubPoll, this.getRateLimitResumeDelay());
			}
			return;
		}

		if (totalHuBDevices > 0)
		{
			const minimumIntervalMs = MINIMUM_POLL_INTERVAL * 1000;
			const quotaIntervalMs = Math.ceil((SECONDS_PER_DAY * 1000 * totalHuBDevices * this.numConnections) / POLLING_DAILY_BUDGET);
			const nextInterval = Math.max(minimumIntervalMs, quotaIntervalMs);

			const remainingText = ((this.apiRemaining !== null) && (this.apiRemaining !== undefined)) ? ` (SwitchBot reports ${this.apiRemaining} remaining)` : '';
			this.homey.app.updateLog(`Next HUB polling interval = ${nextInterval / 1000}s for ${totalHuBDevices} active devices across ${this.numConnections} Homey account connection(s): ${this.homey.app.apiCalls} API calls today${remainingText}`, 'hub');
			this.timerHubID = this.homey.setTimeout(this.onHubPoll, nextInterval);
		}
	}

	getBLEDeviceSubscriptionKey(device)
	{
		if (!device)
		{
			return null;
		}

		let key = this.bleAdvertisementDeviceKeys.get(device);
		if (!key)
		{
			key = `ble-device-${this.bleAdvertisementNextKey++}`;
			this.bleAdvertisementDeviceKeys.set(device, key);
		}

		return key;
	}

	getOrCreateBLEAdvertisementDeviceState(deviceKey, device = null)
	{
		if (!deviceKey)
		{
			return null;
		}

		let state = this.bleAdvertisementDeviceState.get(deviceKey);
		if (!state)
		{
			state = {
				device: device || null,
				bleId: null,
				localSeenAt: 0,
				lastRSSI: null,
				payloadFingerprint: null,
				parsedStateFingerprint: null,
				parsedSeenAt: 0,
				noServiceDataCount: 0,
				serviceDataPresentCount: 0,
				advertisementCount: 0,
				pollCount: 0,
				errorCount: 0,
				lastError: null,
				lastErrorAt: 0,
				viaBLEHub: false,
			};
			this.bleAdvertisementDeviceState.set(deviceKey, state);
		}

		if (device)
		{
			state.device = device;
		}

		return state;
	}

	markBLEPollServiceData(device, hasServiceData, rssi = null)
	{
		if (!device)
		{
			return;
		}

		const deviceKey = this.getBLEDeviceSubscriptionKey(device);
		if (!deviceKey)
		{
			return;
		}

		const state = this.getOrCreateBLEAdvertisementDeviceState(deviceKey, device);
		// Count this as an actual poll attempt (as opposed to onBLEPoll deciding to poll but the device skipping it, e.g. when a BLE hub already covers it).
		state.pollCount = Number(state.pollCount || 0) + 1;
		if (typeof rssi === 'number' && Number.isFinite(rssi))
		{
			state.lastRSSI = rssi;
		}

		if (hasServiceData)
		{
			state.serviceDataPresentCount = Number(state.serviceDataPresentCount || 0) + 1;
			state.localSeenAt = Date.now();
		}
		else
		{
			state.noServiceDataCount = Number(state.noServiceDataCount || 0) + 1;
		}
	}

	markBLEDeviceSeenFromPoll(device)
	{
		this.markBLEPollServiceData(device, true);
	}

	// Track a connection/processing failure for a BLE device, excluding plain "no service data" cases.
	recordBLEDeviceError(deviceKey, err)
	{
		const state = deviceKey ? this.bleAdvertisementDeviceState.get(deviceKey) : null;
		if (!state)
		{
			return;
		}

		state.errorCount = Number(state.errorCount || 0) + 1;
		state.lastError = (err && err.message) ? err.message : String(err);
		state.lastErrorAt = Date.now();
	}

	normalizeBLEAdvertisementId(bleId)
	{
		if (!bleId)
		{
			return null;
		}

		return String(bleId).trim().toLowerCase();
	}

	getNormalizedLookupKeys(value)
	{
		const normalized = this.normalizeBLEAdvertisementId(value);
		if (!normalized)
		{
			return [];
		}

		const keys = new Set([normalized]);
		const compactHex = normalized.replace(/[^a-f0-9]/g, '');
		if (compactHex.length === 12)
		{
			keys.add(compactHex);
			keys.add(compactHex.match(/.{1,2}/g).join(':'));
		}

		return Array.from(keys);
	}

	registerBLEDeviceAdvertisement(device)
	{
		if (!device)
		{
			return null;
		}

		const deviceData = (device.getData && typeof device.getData === 'function') ? device.getData() : null;
		const name = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown BLE device';
		const deviceId = this.normalizeBLEAdvertisementId(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null);
		const deviceAddress = this.normalizeBLEAdvertisementId(deviceData && deviceData.address ? deviceData.address : null);
		const deviceBleId = this.normalizeBLEAdvertisementId(deviceData && deviceData.id ? deviceData.id : null);
		const registration = { device, name, address: deviceAddress, id: deviceId, bleId: deviceBleId };
		const keys = new Set([
			...this.getNormalizedLookupKeys(deviceBleId),
			...this.getNormalizedLookupKeys(deviceId),
			...this.getNormalizedLookupKeys(deviceAddress),
		]);

		for (const key of keys)
		{
			this.bleAdvertisementDeviceRegistry.set(key, registration);
		}

		return registration;
	}

	unregisterBLEDeviceAdvertisement(device)
	{
		if (!device)
		{
			return;
		}

		const deviceData = (device.getData && typeof device.getData === 'function') ? device.getData() : null;
		const deviceId = this.normalizeBLEAdvertisementId(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null);
		const deviceAddress = this.normalizeBLEAdvertisementId(deviceData && deviceData.address ? deviceData.address : null);
		const deviceBleId = this.normalizeBLEAdvertisementId(deviceData && deviceData.id ? deviceData.id : null);
		const keys = new Set([
			...this.getNormalizedLookupKeys(deviceBleId),
			...this.getNormalizedLookupKeys(deviceId),
			...this.getNormalizedLookupKeys(deviceAddress),
		]);
		for (const key of keys)
		{
			if (key && this.bleAdvertisementDeviceRegistry.get(key)?.device === device)
			{
				this.bleAdvertisementDeviceRegistry.delete(key);
			}
		}
	}

	bufferLikeToHex(value)
	{
		if (!value)
		{
			return '';
		}

		if (Buffer.isBuffer(value))
		{
			return value.toString('hex');
		}

		if (value instanceof Uint8Array)
		{
			return Buffer.from(value).toString('hex');
		}

		if (Array.isArray(value))
		{
			return Buffer.from(value).toString('hex');
		}

		if (value && value.type === 'Buffer' && Array.isArray(value.data))
		{
			return Buffer.from(value.data).toString('hex');
		}

		return String(value);
	}

	formatBLEAdvertisementSummary(advertisement, fallbackId = '')
	{
		const payload = advertisement && typeof advertisement === 'object' ? advertisement : {};
		const rawAddress = payload.address || payload.id || payload.pid || payload.uuid || fallbackId || 'unknown';
		const compactAddress = String(rawAddress).replace(/[^a-fA-F0-9]/g, '');
		const mac = compactAddress.length === 12
			? (compactAddress.match(/.{1,2}/g) || []).join(':').toUpperCase()
			: String(rawAddress).toUpperCase();
		let serviceEntries = [];

		if (Array.isArray(payload.serviceData))
		{
			serviceEntries = payload.serviceData.map((entry) => ({
				uuid: String((entry && entry.uuid) || '').toLowerCase(),
				data: this.bufferLikeToHex(entry && entry.data),
			}));
		}
		else if (payload.serviceData && typeof payload.serviceData === 'object')
		{
			serviceEntries = Object.entries(payload.serviceData).map(([uuid, data]) => ({
				uuid: String(uuid).toLowerCase(),
				data: this.bufferLikeToHex(data),
			}));
		}

		const manufacturerData = this.bufferLikeToHex(payload.manufacturerData);
		return `MAC: ${mac}, Service: ${JSON.stringify(serviceEntries)}, Manufacturer: ${manufacturerData || 'missing'}`;
	}

	getBLEAdvertisementFingerprint(advertisement)
	{
		if (!advertisement)
		{
			return 'md:|sd:';
		}

		const manufacturerDataHex = this.bufferLikeToHex(advertisement.manufacturerData);
		let serviceDataText = '';

		if (Array.isArray(advertisement.serviceData))
		{
			serviceDataText = advertisement.serviceData
				.map((entry) =>
				{
					const uuid = entry && entry.uuid ? String(entry.uuid).toLowerCase() : '';
					const dataHex = this.bufferLikeToHex(entry && entry.data ? entry.data : '');
					return `${uuid}:${dataHex}`;
				})
				.join('|');
		}
		else if (advertisement.serviceData && typeof advertisement.serviceData === 'object')
		{
			serviceDataText = Object.keys(advertisement.serviceData)
				.sort()
				.map((key) => `${String(key).toLowerCase()}:${this.bufferLikeToHex(advertisement.serviceData[key])}`)
				.join('|');
		}
		else
		{
			serviceDataText = this.bufferLikeToHex(advertisement.serviceData);
		}

		return `md:${manufacturerDataHex}|sd:${serviceDataText}`;
	}

	getBLEUnparsedReason(advertisement)
	{
		if (!advertisement)
		{
			return 'empty-advertisement';
		}

		const hasNoServiceData = !advertisement.serviceData || (Array.isArray(advertisement.serviceData)
			? advertisement.serviceData.length === 0
			: Object.keys(advertisement.serviceData).length === 0);

		if (hasNoServiceData)
		{
			if (advertisement.localName === 'WoHand')
			{
				return 'bot-no-service-data-fallback';
			}

			return 'no-service-data';
		}

		let serviceEntry = null;
		if (Array.isArray(advertisement.serviceData))
		{
			serviceEntry = advertisement.serviceData[0];
		}
		else if (advertisement.serviceData && typeof advertisement.serviceData === 'object')
		{
			const firstEntry = Object.entries(advertisement.serviceData)[0];
			if (firstEntry)
			{
				serviceEntry = { uuid: firstEntry[0], data: firstEntry[1] };
			}
		}

		if (!serviceEntry)
		{
			return 'service-data-not-array';
		}

		const { uuid } = serviceEntry;
		if (typeof uuid !== 'string')
		{
			return 'service-uuid-missing';
		}

		if ((uuid.search('0d00') < 0) && (uuid.search('fd3d') < 0))
		{
			return 'service-uuid-mismatch';
		}

		const rawBuffer = serviceEntry.data;
		let buf = null;
		if (Buffer.isBuffer(rawBuffer))
		{
			buf = rawBuffer;
		}
		else if (rawBuffer instanceof Uint8Array || Array.isArray(rawBuffer))
		{
			buf = Buffer.from(rawBuffer);
		}
		else if (rawBuffer && rawBuffer.type === 'Buffer' && Array.isArray(rawBuffer.data))
		{
			buf = Buffer.from(rawBuffer.data);
		}

		if (!buf || buf.length < 3)
		{
			return 'service-buffer-invalid';
		}

		const model = buf.slice(0, 1).toString('utf8');
		const knownModels = ['H', 'T', 'i', 'c', '{', 's', 'd', 'u', 'w', 'W', 'x', '&', '4', '5', '?', "'", ','];
		if (knownModels.includes(model))
		{
			return 'parser-returned-null';
		}

		if ((buf.length === 7) && (buf[5] === 0xcc) && (buf[6] === 0xc8) && ((buf[4] === 0x00) || (buf[4] === 0x10)))
		{
			if (!advertisement.manufacturerData || !Buffer.isBuffer(advertisement.manufacturerData) || (advertisement.manufacturerData.length < 12))
			{
				return 'presence-mm-manufacturer-invalid';
			}

			return 'presence-mm-parse-failed';
		}

		return `unknown-model:${model}`;
	}

	toStableJSONString(value)
	{
		if (Array.isArray(value))
		{
			return `[${value.map((entry) => this.toStableJSONString(entry)).join(',')}]`;
		}

		if (value && typeof value === 'object')
		{
			const keys = Object.keys(value).sort();
			return `{${keys.map((key) => `${JSON.stringify(key)}:${this.toStableJSONString(value[key])}`).join(',')}}`;
		}

		return JSON.stringify(value);
	}

	stripVolatileParsedFields(parsedEvent)
	{
		if (!parsedEvent || typeof parsedEvent !== 'object')
		{
			return parsedEvent;
		}

		const normalized = {
			...parsedEvent,
			serviceData: parsedEvent.serviceData && typeof parsedEvent.serviceData === 'object'
				? { ...parsedEvent.serviceData }
				: parsedEvent.serviceData,
		};
		delete normalized.rssi;
		delete normalized.id;
		delete normalized.pid;
		delete normalized.uuid;
		delete normalized.address;

		if (!normalized.serviceData || typeof normalized.serviceData !== 'object')
		{
			return normalized;
		}

		const { modelName } = normalized.serviceData;
		const { model } = normalized.serviceData;
		if ((modelName === 'Presence(mm)') || (modelName === 'WoPresence') || (model === 's'))
		{
			delete normalized.serviceData.duration;
			delete normalized.serviceData.seq_number;
		}

		return normalized;
	}

	getBLEParsedStateFingerprint(parsedEvent)
	{
		return this.toStableJSONString(this.stripVolatileParsedFields(parsedEvent));
	}

	registerBLEPollingFallback(deviceKey = null)
	{
		if (deviceKey)
		{
			if (this.blePollingFallbackDevices.has(deviceKey))
			{
				return;
			}

			this.blePollingFallbackDevices.add(deviceKey);
		}

		this.bleDevices++;
		if (this.bleTimerID === null)
		{
			this.bleTimerID = this.homey.setTimeout(this.onBLEPoll, this.getBLEPollingIntervalMs());
		}
	}

	unregisterBLEPollingFallback(deviceKey = null)
	{
		if (deviceKey)
		{
			if (!this.blePollingFallbackDevices.has(deviceKey))
			{
				return;
			}

			this.blePollingFallbackDevices.delete(deviceKey);
		}

		this.bleDevices = Math.max(0, this.bleDevices - 1);
		if ((this.bleDevices === 0) && (this.bleTimerID !== null))
		{
			this.homey.clearTimeout(this.bleTimerID);
			this.bleTimerID = null;
		}
	}

	registerBLEPolling(device)
	{
		const deviceKey = this.getBLEDeviceSubscriptionKey(device);
		if (!deviceKey)
		{
			this.updateLog('BLE polling registration skipped: invalid device', 0, 'ble');
			return;
		}

		if (!this.bleRegisteredDevices.has(deviceKey))
		{
			this.bleRegisteredDevices.add(deviceKey);
		}

		if (this.bleTimerID === null)
		{
			this.bleTimerID = this.homey.setTimeout(this.onBLEPoll, this.getBLEPollingIntervalMs());
		}

		if (!device)
		{
			this.registerBLEPollingFallback(deviceKey);
			return;
		}

		// Always register the device so it is polled by onBLEPoll(), even when
		// this Homey firmware does not support advertisement subscriptions.
		this.registerBLEDeviceAdvertisement(device);

		if (!this.bleAdvertisementSupported)
		{
			this.registerBLEPollingFallback(deviceKey);
			return;
		}

		// Wait for the startup discovery so a monitor is never created before the radio has produced
		// a clean device list.
		this.whenInitialBLEDiscoveryComplete()
			.then(() => this.registerBLEAdvertisementSubscription(device))
			.catch((err) =>
			{
				const name = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown BLE device';
				this.updateLog(`BLE advertisement subscription failed for ${name}: ${err.message}. Using polling fallback.`, 0, 'ble');
				this.registerBLEPollingFallback(deviceKey);
			});
	}

	unregisterBLEPolling(device)
	{
		const deviceKey = this.getBLEDeviceSubscriptionKey(device);
		if (deviceKey)
		{
			this.bleRegisteredDevices.delete(deviceKey);
			const state = this.bleAdvertisementDeviceState.get(deviceKey);
			if (state)
			{
				state.parsedSeenAt = 0;
			}
		}

		if (device)
		{
			// Registered unconditionally in registerBLEPolling(), so always remove it here too.
			this.unregisterBLEDeviceAdvertisement(device);

			if (this.bleAdvertisementSupported)
			{
				this.unregisterBLEAdvertisementSubscription(device)
					.catch((err) =>
					{
						const name = (device.getName && typeof device.getName === 'function') ? device.getName() : 'Unknown BLE device';
						this.updateLog(`BLE advertisement unsubscribe failed for ${name}: ${err.message}`, 0, 'ble');
					});
			}
		}

		this.unregisterBLEPollingFallback(deviceKey);
	}

	async registerBLEAdvertisementSubscription(device)
	{
		if (!this.bleAdvertisementsEnabled)
		{
			throw new Error('BLE advertisement subscriptions are disabled');
		}

		const key = this.getBLEDeviceSubscriptionKey(device);
		if (!key)
		{
			throw new Error('Invalid BLE device registration');
		}

		const state = this.getOrCreateBLEAdvertisementDeviceState(key, device);
		if (state && state.bleId)
		{
			return;
		}

		const deviceData = (device.getData && typeof device.getData === 'function') ? device.getData() : null;
		this.registerBLEDeviceAdvertisement(device);
		const bleId = this.normalizeBLEAdvertisementId(deviceData && deviceData.id ? deviceData.id : null);
		if (!bleId)
		{
			throw new Error('Missing BLE advertisement id');
		}

		const existingSubscription = this.bleAdvertisementSubscriptions.get(bleId);
		if (existingSubscription)
		{
			existingSubscription.devices.set(key, device);
			state.bleId = bleId;
			return;
		}

		const pendingSubscription = this.bleAdvertisementSubscriptionPending.get(bleId);
		if (pendingSubscription)
		{
			await pendingSubscription;

			const subscribed = this.bleAdvertisementSubscriptions.get(bleId);
			if (!subscribed)
			{
				throw new Error(`BLE advertisement subscription for ${bleId} was not created`);
			}

			subscribed.devices.set(key, device);
			state.bleId = bleId;
			return;
		}

		const devices = new Map();
		devices.set(key, device);

		const callback = async (advertisement) =>
		{
			await this.handleBLEAdvertisement(bleId, advertisement);
		};

		const subscribePromise = this.homey.ble.subscribeToAdvertisements(
			bleId,
			{ rateLimitMs: BLE_ADVERTISEMENT_RATE_LIMIT_MS },
			callback,
		)
			.catch(async (err) =>
			{
				const message = (err && err.message) ? err.message : String(err);
				const alreadyExported = /AdvertisementMonitor1.+already exported/i.test(message);
				if (!alreadyExported)
				{
					throw err;
				}

				this.updateLog(`BLE advertisement monitor already exported for ${bleId}, retrying subscription once`, 1, 'ble');

				try
				{
					await this.homey.ble.unsubscribeFromAdvertisements(bleId);
				}
				catch (unsubscribeErr)
				{
					this.updateLog(`BLE advertisement unsubscribe before retry failed for ${bleId}: ${unsubscribeErr.message}`, 2, 'ble');
				}

				await this.homey.ble.subscribeToAdvertisements(
					bleId,
					{ rateLimitMs: BLE_ADVERTISEMENT_RATE_LIMIT_MS },
					callback,
				);
			})
			.then(() =>
			{
				this.bleAdvertisementSubscriptions.set(bleId, { callback, devices });
			});

		this.bleAdvertisementSubscriptionPending.set(bleId, subscribePromise);

		try
		{
			await subscribePromise;
			state.bleId = bleId;
		}
		finally
		{
			this.bleAdvertisementSubscriptionPending.delete(bleId);
		}

		const name = (device.getName && typeof device.getName === 'function') ? device.getName() : bleId;
		this.updateLog(`Subscribed to BLE advertisements for ${name}`, 2, 'ble');
	}

	async unregisterBLEAdvertisementSubscription(device)
	{
		const key = this.getBLEDeviceSubscriptionKey(device);
		if (!key)
		{
			return;
		}

		const state = this.bleAdvertisementDeviceState.get(key);
		const bleId = this.normalizeBLEAdvertisementId(state && state.bleId);
		if (!bleId)
		{
			return;
		}

		const pendingSubscription = this.bleAdvertisementSubscriptionPending.get(bleId);
		if (pendingSubscription)
		{
			await pendingSubscription.catch(() => null);
		}

		if (state)
		{
			state.bleId = null;
			state.payloadFingerprint = null;
			state.parsedStateFingerprint = null;
			state.parsedSeenAt = 0;
			state.localSeenAt = 0;
			state.lastRSSI = null;
			state.noServiceDataCount = 0;
			state.serviceDataPresentCount = 0;
			state.advertisementCount = 0;
			state.pollCount = 0;
		}

		const subscription = this.bleAdvertisementSubscriptions.get(bleId);
		if (!subscription)
		{
			return;
		}

		subscription.devices.delete(key);
		if (subscription.devices.size > 0)
		{
			return;
		}

		await this.homey.ble.unsubscribeFromAdvertisements(bleId);
		this.bleAdvertisementSubscriptions.delete(bleId);
	}

	async unregisterAllBLEAdvertisementSubscriptions()
	{		const pendingSubscriptions = Array.from(this.bleAdvertisementSubscriptionPending.values());
		if (pendingSubscriptions.length > 0)
		{
			await Promise.allSettled(pendingSubscriptions);
		}

		const bleIds = Array.from(this.bleAdvertisementSubscriptions.keys());
		for (const bleId of bleIds)
		{
			try
			{
				await this.homey.ble.unsubscribeFromAdvertisements(bleId);
			}
			catch (err)
			{
				this.updateLog(`Failed to unsubscribe BLE advertisements for ${bleId}: ${err.message}`, 0, 'ble');
			}
		}

		this.bleAdvertisementSubscriptions.clear();
		this.bleAdvertisementSubscriptionPending.clear();
		this.bleAdvertisementDeviceState.clear();
		this.blePollingFallbackDevices.clear();
		this.bleRegisteredDevices.clear();
	}

	isBLEAdvertisementSubscribed(address)
	{
		for (const key of this.getNormalizedLookupKeys(address))
		{
			if (this.bleAdvertisementSubscriptions.has(key))
			{
				return true;
			}
		}

		return false;
	}

	// Switch every registered BLE device between advertisement subscriptions and polling.
	async setBLEAdvertisementsEnabled(enabled)
	{
		const nextEnabled = Boolean(enabled);
		if (nextEnabled && !this.bleAdvertisementFeatureAvailable)
		{
			this.updateLog('BLE advertisement subscriptions requested but unavailable on this Homey, staying on polling', 0, 'ble');
			this.bleAdvertisementsEnabled = false;
			this.bleAdvertisementSupported = false;
			this.safeSetSetting('bleAdvertisementsEnabled', false);
			return;
		}

		if (nextEnabled === this.bleAdvertisementsEnabled)
		{
			return;
		}

		this.bleAdvertisementsEnabled = nextEnabled;
		this.bleAdvertisementSupported = nextEnabled && this.bleAdvertisementFeatureAvailable;

		const devices = this.getBLERegisteredDevices();
		if (nextEnabled)
		{
			for (const [deviceKey, device] of devices)
			{
				try
				{
					await this.registerBLEAdvertisementSubscription(device);
					this.unregisterBLEPollingFallback(deviceKey);
				}
				catch (err)
				{
					const name = (device.getName && typeof device.getName === 'function') ? device.getName() : deviceKey;
					this.updateLog(`BLE advertisement subscription failed for ${name}: ${err.message}. Using polling fallback.`, 0, 'ble');
					this.registerBLEPollingFallback(deviceKey);
				}
			}

			this.updateLog(`BLE advertisement subscriptions enabled for ${devices.size} device(s)`, 1, 'ble');
			return;
		}

		for (const [deviceKey, device] of devices)
		{
			try
			{
				await this.unregisterBLEAdvertisementSubscription(device);
			}
			catch (err)
			{
				const name = (device.getName && typeof device.getName === 'function') ? device.getName() : deviceKey;
				this.updateLog(`BLE advertisement unsubscribe failed for ${name}: ${err.message}`, 0, 'ble');
			}

			this.registerBLEPollingFallback(deviceKey);
		}

		this.updateLog(`BLE advertisement subscriptions disabled, polling ${devices.size} device(s)`, 1, 'ble');
	}

	// Temporarily drop the active advertisement monitors so a raw discover() scan sees full
	// advertisement payloads; a monitored device can be reported without its service data.
	async pauseBLEAdvertisementSubscriptions()
	{
		if (!this.homey.ble || (typeof this.homey.ble.unsubscribeFromAdvertisements !== 'function'))
		{
			return [];
		}

		const pendingSubscriptions = Array.from(this.bleAdvertisementSubscriptionPending.values());
		if (pendingSubscriptions.length > 0)
		{
			await Promise.allSettled(pendingSubscriptions);
		}

		const pausedBleIds = Array.from(this.bleAdvertisementSubscriptions.keys());
		for (const bleId of pausedBleIds)
		{
			try
			{
				await this.homey.ble.unsubscribeFromAdvertisements(bleId);
			}
			catch (err)
			{
				this.updateLog(`Failed to pause BLE advertisement subscription for ${bleId}: ${err.message}`, 1, 'ble');
			}
		}

		if (pausedBleIds.length > 0)
		{
			this.updateLog(`Paused ${pausedBleIds.length} BLE advertisement subscription(s) for scan`, 1, 'ble');
		}

		return pausedBleIds;
	}

	// Re-establish the monitors released by pauseBLEAdvertisementSubscriptions().
	async resumeBLEAdvertisementSubscriptions(pausedBleIds)
	{
		if (!Array.isArray(pausedBleIds) || (pausedBleIds.length === 0)
			|| !this.homey.ble || (typeof this.homey.ble.subscribeToAdvertisements !== 'function'))
		{
			return;
		}

		for (const bleId of pausedBleIds)
		{
			const subscription = this.bleAdvertisementSubscriptions.get(bleId);
			if (!subscription)
			{
				continue;
			}

			try
			{
				await this.homey.ble.subscribeToAdvertisements(
					bleId,
					{ rateLimitMs: BLE_ADVERTISEMENT_RATE_LIMIT_MS },
					subscription.callback,
				);
			}
			catch (err)
			{
				this.updateLog(`Failed to resume BLE advertisement subscription for ${bleId}: ${err.message}`, 0, 'ble');
			}
		}

		this.updateLog(`Resumed ${pausedBleIds.length} BLE advertisement subscription(s) after scan`, 1, 'ble');
	}

	getBLERegisteredDevices()
	{
		const devices = new Map();
		const registrations = this.bleAdvertisementDeviceRegistry.values();
		for (const registration of registrations)
		{
			if (!registration || !registration.device || typeof registration.device.syncBLEEvents !== 'function')
			{
				continue;
			}

			const deviceKey = this.getBLEDeviceSubscriptionKey(registration.device);
			if (deviceKey)
			{
				devices.set(deviceKey, registration.device);
			}
		}

		return devices;
	}

	clearBLEStatistics(preserveLastSeen = true)
	{
		for (const state of this.bleAdvertisementDeviceState.values())
		{
			if (!state)
			{
				continue;
			}

			if (!preserveLastSeen)
			{
				state.localSeenAt = 0;
				state.parsedSeenAt = 0;
			}

			state.noServiceDataCount = 0;
			state.serviceDataPresentCount = 0;
			state.advertisementCount = 0;
			state.pollCount = 0;
			state.lastRSSI = null;
			state.errorCount = 0;
			state.lastError = null;
			state.lastErrorAt = 0;
		}

		return true;
	}

	getBLEStatistics()
	{
		const rows = [];
		for (const [deviceKey, state] of this.bleAdvertisementDeviceState.entries())
		{
			if (!state)
			{
				continue;
			}

			const { device } = state;
			const deviceData = (device && device.getData && typeof device.getData === 'function') ? device.getData() : null;
			const name = (device && device.getName && typeof device.getName === 'function') ? device.getName() : (state.bleId || deviceKey);
			const mac = this.normalizeBLEAdvertisementId(deviceData && deviceData.address ? deviceData.address : null)
				|| this.normalizeBLEAdvertisementId(deviceData && (deviceData.id || deviceData.pid) ? (deviceData.id || deviceData.pid) : null)
				|| state.bleId
				|| '';
			const driverType = String((device && device.driver && (device.driver.id || (device.driver.manifest && device.driver.manifest.id))) || 'unknown');
			const lastSeenAt = Math.max(state.localSeenAt || 0, state.parsedSeenAt || 0);
			rows.push({
				name,
				mac,
				driverType,
				missing: Number(state.noServiceDataCount || 0),
				present: Number(state.serviceDataPresentCount || 0),
				advertisements: Number(state.advertisementCount || 0),
				rssi: (typeof state.lastRSSI === 'number' && Number.isFinite(state.lastRSSI)) ? Math.round(state.lastRSSI) : null,
				lastSeenAt,
				polls: Number(state.pollCount || 0),
				errors: Number(state.errorCount || 0),
				lastError: state.lastError || null,
				lastErrorAt: Number(state.lastErrorAt || 0),
				viaBLEHub: Boolean(state.viaBLEHub),
			});
		}

		rows.sort((a, b) => a.name.localeCompare(b.name));
		return rows;
	}

	// Look up whether a discovered BLE address already belongs to an installed device of the given driver.
	isBLEAddressInstalled(runtimeDrivers, driverId, normalizedAddress)
	{
		if (!driverId || !normalizedAddress)
		{
			return false;
		}

		const runtimeDriver = Object.values(runtimeDrivers || {}).find((driver) => String((driver && driver.id) || '').split(':').pop() === driverId);
		const installedDevices = runtimeDriver && typeof runtimeDriver.getDevices === 'function' ? runtimeDriver.getDevices() : {};
		return Object.values(installedDevices || {}).some((installedDevice) =>
		{
			const data = installedDevice && typeof installedDevice.getData === 'function' ? installedDevice.getData() : {};
			const installedKeys = new Set([
				...this.getNormalizedLookupKeys(data && data.address),
				...this.getNormalizedLookupKeys(data && data.id),
				...this.getNormalizedLookupKeys(data && data.pid),
			]);
			return installedKeys.has(normalizedAddress);
		});
	}

	// Find a paired Homey device by MAC alone, so unparsed advertisements can still be attributed.
	findInstalledBLEDeviceByAddress(runtimeDrivers, normalizedAddress)	{
		if (!normalizedAddress)
		{
			return null;
		}

		for (const driver of Object.values(runtimeDrivers || {}))
		{
			const devices = (driver && typeof driver.getDevices === 'function') ? driver.getDevices() : {};
			for (const device of Object.values(devices || {}))
			{
				const data = (device && typeof device.getData === 'function') ? device.getData() : null;
				if (!data)
				{
					continue;
				}

				const keys = new Set([
					...this.getNormalizedLookupKeys(data.address),
					...this.getNormalizedLookupKeys(data.id),
					...this.getNormalizedLookupKeys(data.pid),
				]);
				if (keys.has(normalizedAddress))
				{
					const driverId = String((driver && driver.id) || '').split(':').pop();
					return {
						name: (device.getName && typeof device.getName === 'function') ? device.getName() : '',
						driverId,
						driverName: this.getDriverDisplayName(driver, driverId),
					};
				}
			}
		}

		return null;
	}

	// Record one discovered BLE advertisement's device info, keyed by MAC address so repeat sightings collapse.
	addDetectedBLEDevice(results, runtimeDrivers, address, serviceData, rssi, viaBLEHub = false)
	{
		const normalizedAddress = this.normalizeBLEAdvertisementId(address);
		if (!normalizedAddress || !serviceData || !serviceData.model)
		{
			return;
		}

		const candidateDriverId = BLE_MODEL_DRIVER_MAP[serviceData.model] || '';
		const candidateDriver = candidateDriverId
			? Object.values(runtimeDrivers || {}).find((driver) => String((driver && driver.id) || '').split(':').pop() === candidateDriverId)
			: null;
		// Deprecated drivers shouldn't be recommended for new devices, matching the HUB driver-support behaviour.
		const isDeprecated = Boolean(candidateDriver && candidateDriver.manifest && candidateDriver.manifest.deprecated);
		const matchedDriverId = isDeprecated ? '' : candidateDriverId;
		const runtimeDriver = isDeprecated ? null : candidateDriver;

		// Later sightings (e.g. from the on-board radio) may arrive without an rssi; don't let that blank out a value we already have.
		const normalizedRssi = (typeof rssi === 'number' && Number.isFinite(rssi)) ? Math.round(rssi) : null;
		const existing = results.get(normalizedAddress);
		const previousRssi = existing ? existing.rssi : null;

		results.set(normalizedAddress, {
			address: normalizedAddress,
			model: String(serviceData.model),
			modelName: String(serviceData.modelName || serviceData.model),
			rssi: normalizedRssi === null ? previousRssi : normalizedRssi,
			matchedDriverId,
			matchedDriverName: runtimeDriver ? this.getDriverDisplayName(runtimeDriver, matchedDriverId) : '',
			isInstalled: this.isBLEAddressInstalled(runtimeDrivers, matchedDriverId, normalizedAddress),
			viaBLEHub: viaBLEHub || Boolean(existing && existing.viaBLEHub),
			lastSeenAt: Date.now(),
		});
	}

	// Build the service-data entries of an advertisement as plain {uuid, hex} pairs for diagnostics.
	getBLEServiceDataSummary(advertisement)
	{
		const serviceData = advertisement && advertisement.serviceData;
		if (Array.isArray(serviceData))
		{
			return serviceData.map((entry) => ({
				uuid: String((entry && entry.uuid) || '').toLowerCase(),
				data: this.bufferLikeToHex(entry && entry.data),
			}));
		}

		if (serviceData && typeof serviceData === 'object')
		{
			return Object.entries(serviceData).map(([uuid, data]) => ({
				uuid: String(uuid).toLowerCase(),
				data: this.bufferLikeToHex(data),
			}));
		}

		return [];
	}

	// Record every advertisement seen during a scan, whether or not it parsed as a supported SwitchBot
	// device, so unsupported/mis-parsed hardware can be diagnosed from the settings page.
	recordAllDetectedBLEDevice(allResults, runtimeDrivers, advertisement, parsedData, reason, subscribedAddresses = null)
	{
		try
		{
			const normalizedAddress = this.normalizeBLEAdvertisementId(advertisement && (advertisement.address || advertisement.id || advertisement.uuid));
			if (!normalizedAddress)
			{
				return;
			}

			const serviceDataEntries = this.getBLEServiceDataSummary(advertisement);
			const manufacturerDataHex = this.bufferLikeToHex(advertisement && advertisement.manufacturerData);
			// SwitchBot's Bluetooth SIG company ID (0x0969) appears as the first two bytes, little-endian.
			const isSwitchBot = manufacturerDataHex.toLowerCase().startsWith('6909');
			const serviceData = parsedData && parsedData.serviceData ? parsedData.serviceData : null;
			const model = serviceData && serviceData.model ? String(serviceData.model) : '';
			const candidateDriverId = model ? (BLE_MODEL_DRIVER_MAP[model] || '') : '';
			const candidateDriver = candidateDriverId
				? Object.values(runtimeDrivers || {}).find((driver) => String((driver && driver.id) || '').split(':').pop() === candidateDriverId)
				: null;
			const rssi = (advertisement && typeof advertisement.rssi === 'number' && Number.isFinite(advertisement.rssi))
				? Math.round(advertisement.rssi)
				: null;

			const existing = allResults.get(normalizedAddress);
			const nowMs = Date.now();
			const hasServiceData = serviceDataEntries.length > 0;
			const existingHadServiceData = Boolean(existing && Array.isArray(existing.serviceData) && existing.serviceData.length > 0);
			// A device alternates between advertisement types, so never let a later service-data-less
			// sighting erase the payload (and reason) captured from a richer one.
			const keepExisting = existingHadServiceData && !hasServiceData;
			const fallback = (key) => (keepExisting ? existing[key] : '');
			const parsedModelName = (serviceData && serviceData.modelName) ? String(serviceData.modelName) : '';
			const driverName = candidateDriver ? this.getDriverDisplayName(candidateDriver, candidateDriverId) : '';
			// Match on MAC alone so devices whose advertisement never parses still show as paired.
			const pairedDevice = this.findInstalledBLEDeviceByAddress(runtimeDrivers, normalizedAddress);

			allResults.set(normalizedAddress, {
				address: normalizedAddress,
				addressType: String((advertisement && advertisement.addressType) || ''),
				localName: String((advertisement && advertisement.localName) || '') || (existing ? existing.localName : ''),
				rssi: (rssi === null && existing) ? existing.rssi : rssi,
				connectable: Boolean(advertisement && advertisement.connectable),
				isSwitchBot: isSwitchBot || Boolean(existing && existing.isSwitchBot),
				manufacturerData: manufacturerDataHex || (existing ? existing.manufacturerData : ''),
				serviceUuids: Array.isArray(advertisement && advertisement.serviceUuids) && advertisement.serviceUuids.length
					? advertisement.serviceUuids.map((uuid) => String(uuid).toLowerCase())
					: ((existing && existing.serviceUuids) || []),
				serviceData: keepExisting ? existing.serviceData : serviceDataEntries,
				model: model || fallback('model'),
				modelName: parsedModelName || fallback('modelName'),
				parsed: Boolean(serviceData) || Boolean(existing && existing.parsed),
				matchedDriverId: candidateDriverId || fallback('matchedDriverId'),
				matchedDriverName: driverName || (pairedDevice ? pairedDevice.driverName : '') || fallback('matchedDriverName'),
				isInstalled: Boolean(pairedDevice),
				pairedName: pairedDevice ? pairedDevice.name : '',
				subscribed: Boolean(subscribedAddresses && subscribedAddresses.has(normalizedAddress)),
				reason: keepExisting ? existing.reason : String(reason || ''),
				seenCount: (existing ? Number(existing.seenCount || 0) : 0) + 1,
				withServiceDataCount: (existing ? Number(existing.withServiceDataCount || 0) : 0) + (hasServiceData ? 1 : 0),
				withoutServiceDataCount: (existing ? Number(existing.withoutServiceDataCount || 0) : 0) + (hasServiceData ? 0 : 1),
				firstSeenAt: existing ? existing.firstSeenAt : nowMs,
				lastSeenAt: nowMs,
			});
		}
		catch (err)
		{
			// Never let diagnostic recording abort the rest of the scan.
			this.updateLog(`recordAllDetectedBLEDevice failed: ${err.message}`, 1, 'ble');
		}
	}

	isRecordAllBLEDevicesEnabled()
	{
		return Boolean(this.homey.settings.get('recordAllBLEDevices'));
	}

	getBLEAdvertisementSettings()
	{
		return {
			enabled: Boolean(this.bleAdvertisementsEnabled),
			featureAvailable: Boolean(this.bleAdvertisementFeatureAvailable),
			activeSubscriptions: this.bleAdvertisementSubscriptions.size,
			pollingIntervalMinutes: this.getBLEPollingIntervalMinutes(),
		};
	}

	isBLEInitialising()
	{
		return !this.initialBLEDiscoveryDone;
	}

	// Resolves once the startup discovery has run, so advertisement monitors are never created
	// before the radio has produced a clean list of nearby devices.
	whenInitialBLEDiscoveryComplete()
	{
		return this.initialBLEDiscoveryPromise || Promise.resolve();
	}

	startBLEDiscoveryCache()
	{
		if (this.bleDiscoveryCacheTimer)
		{
			return;
		}

		this.bleDiscoveryCacheTimer = this.homey.setTimeout(() => this.onBLEDiscoveryCacheTick(), BLE_DISCOVERY_CACHE_START_DELAY_MS);
	}

	async onBLEDiscoveryCacheTick()
	{
		this.bleDiscoveryCacheTimer = null;

		let scanRan = false;
		try
		{
			if (this.bleRegisteredDevices.size > 0)
			{
				scanRan = await this.refreshBLEDeviceCache();
			}
		}
		catch (err)
		{
			this.updateLog(`BLE discovery cache refresh failed: ${err.message}`, 1, 'ble');
		}

		// Drivers may not be loaded yet, or the radio may be busy; keep retrying quickly so the
		// initial cache is never left empty, but give up eventually rather than blocking forever.
		if (!this.initialBLEDiscoveryDone && !scanRan && (this.bleRegisteredDevices.size > 0)
			&& (this.initialBLEDiscoveryAttempts < BLE_DISCOVERY_CACHE_MAX_INITIAL_ATTEMPTS))
		{
			this.initialBLEDiscoveryAttempts++;
			this.updateLog(`BLE discovery cache not ready, retry ${this.initialBLEDiscoveryAttempts}/${BLE_DISCOVERY_CACHE_MAX_INITIAL_ATTEMPTS}`, 2, 'ble');
			this.bleDiscoveryCacheTimer = this.homey.setTimeout(() => this.onBLEDiscoveryCacheTick(), BLE_DISCOVERY_CACHE_RETRY_MS);
			return;
		}

		this.initialBLEDiscoveryDone = true;
		if (this.initialBLEDiscoveryResolve)
		{
			const resolveInitial = this.initialBLEDiscoveryResolve;
			this.initialBLEDiscoveryResolve = null;
			resolveInitial();
		}

		this.bleDiscoveryCacheTimer = this.homey.setTimeout(() => this.onBLEDiscoveryCacheTick(), BLE_DISCOVERY_CACHE_INTERVAL_MS);
	}

	// Let the settings page reflect background radio activity on its Scan button.
	emitBLEScanState(scanning)
	{
		this.homey.api.realtime('com.switchbot.bleScanState', { scanning: Boolean(scanning) })
			.catch((err) => this.updateLog(`BLE scan state update failed: ${err.message}`, 3, 'ble'));
	}

	// Merge a fresh scan into the cache. Devices are only ever added or refreshed, never dropped,
	// so a device that misses a scan window stays available for pairing.
	async refreshBLEDeviceCache()
	{
		if (!this.homey.ble || (typeof this.homey.ble.discover !== 'function'))
		{
			return false;
		}

		const runtimeDrivers = this.homey.drivers && typeof this.homey.drivers.getDrivers === 'function'
			? this.homey.drivers.getDrivers()
			: {};
		const parserDriver = Object.values(runtimeDrivers || {}).find((driver) => typeof driver.parse === 'function');
		if (!parserDriver)
		{
			this.updateLog('BLE discovery cache refresh skipped: no BLE driver loaded yet', 2, 'ble');
			return false;
		}

		let waited = 0;
		while ((this.bleBusy || this.bleDiscovery) && (waited < 10000))
		{
			await this.Delay(250);
			waited += 250;
		}

		if (this.bleBusy || this.bleDiscovery)
		{
			this.updateLog('BLE discovery cache refresh skipped: radio busy', 2, 'ble');
			return false;
		}

		this.bleBusy = true;
		let added = 0;
		let refreshed = 0;
		try
		{
			const advertisements = await this.homey.ble.discover([], BLE_DISCOVERY_CACHE_SCAN_MS);
			for (const advertisement of advertisements || [])
			{
				try
				{
					const deviceData = parserDriver.parse(advertisement);
					if (!deviceData || !deviceData.serviceData || !deviceData.serviceData.model)
					{
						continue;
					}

					const address = this.normalizeBLEAdvertisementId(advertisement.address || deviceData.address);
					if (!address)
					{
						continue;
					}

					if (this.bleDeviceCache.has(address))
					{
						refreshed++;
					}
					else
					{
						added++;
					}

					this.bleDeviceCache.set(address, {
						id: deviceData.id || address.replace(/:/g, ''),
						pid: deviceData.pid || deviceData.id || address.replace(/:/g, ''),
						address,
						model: String(deviceData.serviceData.model),
						modelName: String(deviceData.serviceData.modelName || deviceData.serviceData.model),
						rssi: (typeof advertisement.rssi === 'number' && Number.isFinite(advertisement.rssi)) ? Math.round(advertisement.rssi) : null,
						lastSeenAt: Date.now(),
					});
				}
				catch (parseErr)
				{
					this.updateLog(`BLE discovery cache parse error for ${advertisement && advertisement.address}: ${parseErr.message}`, 3, 'ble');
				}
			}
		}
		finally
		{
			this.bleBusy = false;
		}

		this.updateLog(`BLE discovery cache: ${added} new, ${refreshed} refreshed, ${this.bleDeviceCache.size} total`, 1, 'ble');

		if ((added > 0) || (refreshed > 0))
		{
			this.detectedBLEDevicesCache = this.buildDetectedBLEDeviceRowsFromCache();
			this.homey.api.realtime('com.switchbot.bleDevicesUpdated', { devices: this.detectedBLEDevicesCache })
				.catch((err) => this.updateLog(`BLE devices realtime update failed: ${err.message}`, 2, 'ble'));
		}

		return true;
	}

	getCachedBLEDevices(type = null)
	{
		const rows = Array.from((this.bleDeviceCache || new Map()).values());
		if (!type)
		{
			return rows;
		}

		const canonicalType = BLE_MODEL_ALIASES[type] || type;
		return rows.filter((row) => (BLE_MODEL_ALIASES[row.model] || row.model) === canonicalType);
	}

	// Settings-table rows built purely from the background discovery cache, for when a scan can't run.
	buildDetectedBLEDeviceRowsFromCache()
	{
		const runtimeDrivers = this.homey.drivers && typeof this.homey.drivers.getDrivers === 'function'
			? this.homey.drivers.getDrivers()
			: {};
		const results = new Map();
		for (const cached of (this.bleDeviceCache || new Map()).values())
		{
			this.addDetectedBLEDevice(
				results,
				runtimeDrivers,
				cached.address,
				{ model: cached.model, modelName: cached.modelName },
				cached.rssi,
			);
		}

		// Keep the BLE-hub flag a real scan may have established for these addresses.
		for (const previousRow of this.detectedBLEDevicesCache || [])
		{
			if (previousRow && previousRow.viaBLEHub && results.has(previousRow.address))
			{
				results.get(previousRow.address).viaBLEHub = true;
			}
		}

		return Array.from(results.values())
			.sort((a, b) => a.modelName.localeCompare(b.modelName) || a.address.localeCompare(b.address));
	}

	getAllDetectedBLEDevices()
	{
		return this.allDetectedBLEDevicesCache || [];
	}

	clearAllDetectedBLEDevices()
	{
		this.allDetectedBLEDevicesCache = [];
		return true;
	}

	// Actively scan for nearby SwitchBot BLE advertisements, independent of any cloud account or paired devices.
	async getDetectedBLEDevices(scanDurationMs = 8000)
	{
		// The startup discovery owns the radio first; joining in would only fight it for airtime.
		await this.whenInitialBLEDiscoveryComplete();

		// The radio may be briefly busy with the regular maintenance poll; wait a bit rather than
		// immediately falling back to a stale/empty cache for this user-triggered scan.
		let waited = 0;
		while ((this.bleBusy || this.bleDiscovery) && (waited < 10000))
		{
			await this.Delay(250);
			waited += 250;
		}

		if (this.bleBusy || this.bleDiscovery)
		{
			// Still busy (e.g. pairing scan in progress); return the last known results instead of colliding with it.
			this.updateLog('getDetectedBLEDevices skipped: BLE radio busy, returning cached results', 1, 'ble');
			if (this.detectedBLEDevicesCache && this.detectedBLEDevicesCache.length > 0)
			{
				return this.detectedBLEDevicesCache;
			}

			return this.buildDetectedBLEDeviceRowsFromCache();
		}

		// Give the maintenance poll a moment to release the radio before claiming it, so its in-flight
		// homey.ble.find() calls finish rather than overlapping the first scan pass.
		await this.Delay(250);

		// Claim the radio for the whole scan. Without this, onBLEPoll() runs concurrently and its
		// per-device homey.ble.find() calls replace the cached advertisements of paired BLE devices
		// with service-data-less ones, so those devices never parse during this scan.
		this.bleBusy = true;
		try
		{
			return await this.runDetectedBLEDevicesScan(scanDurationMs);
		}
		finally
		{
			this.bleBusy = false;
		}
	}

	async runDetectedBLEDevicesScan(scanDurationMs)
	{
		const runtimeDrivers = this.homey.drivers && typeof this.homey.drivers.getDrivers === 'function'
			? this.homey.drivers.getDrivers()
			: {};
		const parserDriver = Object.values(runtimeDrivers || {}).find((driver) => typeof driver.parse === 'function');
		const results = new Map();
		const recordAll = this.isRecordAllBLEDevicesEnabled();
		const allResults = new Map();
		if (recordAll)
		{
			// Carry previous sightings forward so counts accumulate across scans.
			for (const cachedRow of this.allDetectedBLEDevicesCache || [])
			{
				if (cachedRow && cachedRow.address)
				{
					allResults.set(cachedRow.address, cachedRow);
				}
			}
		}

		// Seed from the background discovery cache first; it never forgets a device, so the list
		// cannot empty out just because one scan window came back quiet.
		for (const cached of (this.bleDeviceCache || new Map()).values())
		{
			this.addDetectedBLEDevice(
				results,
				runtimeDrivers,
				cached.address,
				{ model: cached.model, modelName: cached.modelName },
				cached.rssi,
			);
		}

		// Then overlay the previous scan's rows, which carry fresher RSSI and BLE-hub flags.
		const nowMs = Date.now();
		for (const cachedRow of this.detectedBLEDevicesCache || [])
		{
			if (cachedRow && cachedRow.address && ((nowMs - (cachedRow.lastSeenAt || 0)) < DETECTED_BLE_DEVICE_STALE_MS))
			{
				results.set(cachedRow.address, cachedRow);
			}
		}

		if (this.BLEHub)
		{
			try
			{
				const hubDevices = await this.BLEHub.getBLEHubDevices();
				for (const deviceData of hubDevices || [])
				{
					this.addDetectedBLEDevice(results, runtimeDrivers, deviceData && deviceData.address, deviceData && deviceData.serviceData, deviceData && deviceData.rssi, true);
				}
			}
			catch (err)
			{
				this.updateLog(`getDetectedBLEDevices BLE Hub scan error: ${err.message}`, 1, 'ble');
			}
		}

		if (parserDriver && this.homey.ble && typeof this.homey.ble.discover === 'function')
		{
			// Snapshot which devices currently have an advertisement monitor, before pausing them,
			// so the recorded rows still show it.
			const subscribedAddresses = new Set();
			for (const bleId of this.bleAdvertisementSubscriptions.keys())
			{
				for (const key of this.getNormalizedLookupKeys(bleId))
				{
					subscribedAddresses.add(key);
				}
			}

			const pausedBleIds = await this.pauseBLEAdvertisementSubscriptions();
			try
			{
			// SwitchBot BLE devices don't include service data in every advertisement interval, so a
			// single discover() call can miss most nearby devices. Split the scan budget into several
			// shorter passes and merge their results to give each device multiple chances to be seen
			// with its service data intact.
			const scanPasses = 3;
			const passDurationMs = Math.max(4000, Math.floor(scanDurationMs / scanPasses));
			for (let pass = 1; pass <= scanPasses; pass++)
			{
				try
				{
					const advertisements = await this.homey.ble.discover([], passDurationMs);
					this.updateLog(`getDetectedBLEDevices pass ${pass}/${scanPasses} returned ${(advertisements || []).length} advertisement(s)`, 1, 'ble');
					this.updateLog(`getDetectedBLEDevices discovered (pass ${pass}/${scanPasses}) ${this.varToString(advertisements)}`, 3, 'ble');
					for (const advertisement of advertisements || [])
					{
						try
						{
							const deviceData = parserDriver.parse(advertisement);
							if (deviceData && deviceData.serviceData)
							{
								this.addDetectedBLEDevice(results, runtimeDrivers, advertisement.address, deviceData.serviceData, advertisement.rssi);
								if (recordAll)
								{
									this.recordAllDetectedBLEDevice(allResults, runtimeDrivers, advertisement, deviceData, 'ok', subscribedAddresses);
								}
							}
							else
							{
								const reason = this.getBLEUnparsedReason(advertisement);
								this.updateLog(`getDetectedBLEDevices rejected ${advertisement && advertisement.address}: ${reason}`, 2, 'ble');
								if (recordAll)
								{
									this.recordAllDetectedBLEDevice(allResults, runtimeDrivers, advertisement, null, reason, subscribedAddresses);
								}
							}
						}
						catch (parseErr)
						{
							this.updateLog(`getDetectedBLEDevices parse error for ${advertisement && advertisement.address}: ${parseErr.message}`, 2, 'ble');
							if (recordAll)
							{
								this.recordAllDetectedBLEDevice(allResults, runtimeDrivers, advertisement, null, `parse-error: ${parseErr.message}`, subscribedAddresses);
							}
						}
					}
				}
				catch (err)
				{
					this.updateLog(`getDetectedBLEDevices scan error (pass ${pass}/${scanPasses}): ${err.message}`, 1, 'ble');
				}
			}
			}
			finally
			{
				await this.resumeBLEAdvertisementSubscriptions(pausedBleIds);
			}
		}

		const rows = Array.from(results.values()).sort((a, b) => a.modelName.localeCompare(b.modelName) || a.address.localeCompare(b.address));
		this.updateLog(`getDetectedBLEDevices found ${rows.length} recognisable device(s)`, 1, 'ble');

		// A quiet scan must never wipe a list we already had; keep the previous rows instead.
		if ((rows.length === 0) && this.detectedBLEDevicesCache && (this.detectedBLEDevicesCache.length > 0))
		{
			this.updateLog('getDetectedBLEDevices found nothing, keeping previous results', 1, 'ble');
			return this.detectedBLEDevicesCache;
		}

		this.detectedBLEDevicesCache = rows;

		if (recordAll)
		{
			this.allDetectedBLEDevicesCache = Array.from(allResults.values())
				.sort((a, b) => a.address.localeCompare(b.address));
			this.updateLog(`getDetectedBLEDevices recorded ${this.allDetectedBLEDevicesCache.length} total advertising device(s)`, 1, 'ble');
		}

		return rows;
	}

	getBLEAdvertisementDispatchDevicesForAdvertisement(bleId, advertisement)
	{
		const lookupKeys = new Set();
		for (const value of [
			advertisement && advertisement.address,
			bleId,
			advertisement && advertisement.id,
			advertisement && advertisement.pid,
			advertisement && advertisement.uuid,
		])
		{
			for (const key of this.getNormalizedLookupKeys(value))
			{
				lookupKeys.add(key);
			}
		}

		if (lookupKeys.size === 0)
		{
			this.updateLog(`[filter] BLE advertisement ignored for unregistered device ${bleId || advertisement?.address || 'unknown'} (address=${advertisement?.address || 'n/a'}, name=${advertisement?.localName || 'n/a'})`, 2, 'ble');
			return [];
		}

		let registration = null;
		let matchedKey = null;
		for (const key of lookupKeys)
		{
			registration = this.bleAdvertisementDeviceRegistry.get(key);
			if (registration)
			{
				matchedKey = key;
				break;
			}
		}
		if (!registration || !registration.device || typeof registration.device.syncBLEEvents !== 'function')
		{
			this.updateLog(`[filter] BLE advertisement ignored for unregistered address ${Array.from(lookupKeys)[0]}`, 2, 'ble');
			return [];
		}

		this.updateLog(`[filter] BLE advertisement matched registered device ${registration.name || registration.device.getName?.() || matchedKey} for ${matchedKey}`, 3, 'ble');
		return [registration.device];
	}

	getBLEAdvertisementWebhookSummary(device, parsedEvent, bleId)
	{
		let deviceName = bleId;
		if (parsedEvent && parsedEvent.address)
		{
			deviceName = parsedEvent.address;
		}
		if (device && device.getName && typeof device.getName === 'function')
		{
			deviceName = device.getName();
		}
		const summaryParts = [];

		if (parsedEvent && parsedEvent.address)
		{
			summaryParts.push(`address=${parsedEvent.address}`);
		}

		if (parsedEvent && typeof parsedEvent.rssi !== 'undefined')
		{
			summaryParts.push(`rssi=${parsedEvent.rssi}`);
		}

		if (parsedEvent && parsedEvent.serviceData && typeof parsedEvent.serviceData === 'object')
		{
			const { serviceData } = parsedEvent;
			if (serviceData.modelName)
			{
				summaryParts.push(`model=${serviceData.modelName}`);
			}

			for (const key of ['battery', 'position', 'motion', 'contact', 'leftOpen', 'light', 'presence', 'temperature', 'humidity', 'light_level', 'trigger_flag', 'buttonPresses', 'entryCount', 'exitCount', 'lastMotion', 'lastContact'])
			{
				if (typeof serviceData[key] !== 'undefined')
				{
					summaryParts.push(`${key}=${serviceData[key]}`);
				}
			}
		}

		if (summaryParts.length === 0)
		{
			return `${deviceName}: decoded values unavailable`;
		}

		return `${deviceName}: ${summaryParts.join(', ')}`;
	}

	isBLEParsedEventForDevice(device, parsedEvent)
	{
		if (!device || !parsedEvent)
		{
			return false;
		}

		const deviceData = (device.getData && typeof device.getData === 'function') ? device.getData() : null;
		if (!deviceData)
		{
			return true;
		}

		const normalize = (value) => String(value || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();

		const eventAddress = normalize(parsedEvent.address);
		const deviceAddress = normalize(deviceData.address);
		if (eventAddress && deviceAddress)
		{
			return eventAddress === deviceAddress;
		}

		const eventId = normalize(parsedEvent.id || parsedEvent.pid || parsedEvent.uuid);
		const deviceId = normalize(deviceData.id || deviceData.pid);
		if (eventId && deviceId)
		{
			return eventId === deviceId;
		}

		return true;
	}

	async handleBLEAdvertisement(bleId, advertisement)
	{
		const devices = this.getBLEAdvertisementDispatchDevicesForAdvertisement(bleId, advertisement);
		if (devices.length === 0)
		{
			return;
		}

		const device = devices[0];
		let deviceKey = null;
		try
		{
			if (!device || !device.syncBLEEvents)
			{
				return;
			}

			deviceKey = this.getBLEDeviceSubscriptionKey(device);
			if (!deviceKey)
			{
				return;
			}

			const state = this.getOrCreateBLEAdvertisementDeviceState(deviceKey, device);
			state.advertisementCount = Number(state.advertisementCount || 0) + 1;
			if (typeof advertisement?.rssi === 'number' && Number.isFinite(advertisement.rssi))
			{
				state.lastRSSI = advertisement.rssi;
				if (device.hasCapability('rssi') && (device.getCapabilityValue('rssi') !== advertisement.rssi))
				{
					await device.setCapabilityValue('rssi', advertisement.rssi);
				}
			}
			const payloadFingerprint = this.getBLEAdvertisementFingerprint(advertisement);
			const previousFingerprint = state.payloadFingerprint;

			const serviceDataIsPresent = !!advertisement
				&& !!advertisement.serviceData
				&& (
					(Array.isArray(advertisement.serviceData) && advertisement.serviceData.length > 0)
					|| (!Array.isArray(advertisement.serviceData)
						&& typeof advertisement.serviceData === 'object'
						&& Object.keys(advertisement.serviceData).length > 0)
				);
			if (serviceDataIsPresent)
			{
				state.serviceDataPresentCount++;
			}

			const reason = this.getBLEUnparsedReason(advertisement);
			if (reason === 'no-service-data')
			{
				state.noServiceDataCount++;
			}

			if (reason === 'no-service-data' || reason === 'service-data-not-array' || reason === 'service-uuid-missing' || reason === 'service-uuid-mismatch' || reason === 'service-buffer-invalid')
			{
				this.updateLog(`[filter] BLE advertisement rejected for ${device.getName?.() || bleId}: ${reason}`, 3, 'ble');
				return;
			}

			const nowMs = Date.now();
			const previousSeenMs = state.localSeenAt || 0;
			state.localSeenAt = nowMs;
			if ((nowMs - previousSeenMs) >= 60000)
			{
				const name = (device.getName && typeof device.getName === 'function') ? device.getName() : bleId;
				this.updateLog(`[local-subscription] BLE advertisement received for ${name} (${bleId})`, 1, 'ble');
			}

			if (previousFingerprint === payloadFingerprint)
			{
				return;
			}

			state.payloadFingerprint = payloadFingerprint;

			let parsedEvent = null;
			if (device.driver && typeof device.driver.parse === 'function')
			{
				parsedEvent = device.driver.parse(advertisement);
			}

			if (parsedEvent)
			{
				if (!this.isBLEParsedEventForDevice(device, parsedEvent))
				{
					return;
				}

				state.parsedSeenAt = Date.now();

				const parsedStateFingerprint = this.getBLEParsedStateFingerprint(parsedEvent);
				const previousParsedStateFingerprint = state.parsedStateFingerprint;
				if (previousParsedStateFingerprint === parsedStateFingerprint)
				{
					return;
				}

				state.parsedStateFingerprint = parsedStateFingerprint;
				await this.withLogTransaction(`BLE advertisement ${bleId}`, async () => {
					this.updateLog(this.formatBLEAdvertisementSummary(advertisement, bleId), 2, 'ble');
					this.updateLog(`[detailed] BLE advertisement payload received for ${bleId}: ${this.varToString(advertisement)}`, 3, 'ble');
					this.updateLog(`[advertisement/ble] ${this.getBLEAdvertisementWebhookSummary(device, parsedEvent, bleId)}`, 1, 'ble');
					this.updateLog(`[detailed] Parsed BLE advertisement for ${bleId}: ${this.varToString(parsedEvent)}`, 3, 'ble');
					await device.syncBLEEvents([parsedEvent]);
				});
			}
			else
			{
				this.updateLog(`[detailed] Unparsed BLE advertisement for ${bleId} (${reason})`, 3, 'ble');
			}
		}
		catch (err)
		{
			const name = (device && device.getName && typeof device.getName === 'function') ? device.getName() : bleId;
			this.updateLog(`BLE advertisement handling failed for ${name}: ${err.message}`, 0, 'ble');
			this.recordBLEDeviceError(deviceKey, err);
		}
	}

	/// ////////////////////////////////////////////////////////////////////////////////////////////////////////////
	// Homey BLE
	//
	async onBLEPoll()
	{
		if (!this.bleBusy && !this.bleDiscovery)
		{
			this.bleBusy = true;
			this.blePolling = true;
			this.updateLog('\r\n------ Polling BLE Starting ------', 2, 'ble');

			const promises = [];
			const nowMs = Date.now();
			let staleFallbackPolls = 0;

			// Work out what needs polling before touching the radio, so the advertisement monitors are
			// only disturbed when there is actually something to poll.
			const devicesToPoll = [];
			const registeredDevices = this.getBLERegisteredDevices();
			for (const [deviceKey, device] of registeredDevices)
			{
				if (!device || !device.getDeviceValues || !this.bleRegisteredDevices.has(deviceKey))
				{
					continue;
				}

				// Ensure the device always has a statistics entry, even if this poll ends up being skipped (e.g. covered by a BLE hub).
				const state = this.getOrCreateBLEAdvertisementDeviceState(deviceKey, device);

				if (this.blePollingFallbackDevices.has(deviceKey) || !this.bleAdvertisementSupported)
				{
					devicesToPoll.push([deviceKey, device, state]);
					continue;
				}

				const lastSeenAt = Math.max(state.localSeenAt || 0, state.parsedSeenAt || 0);
				if (!lastSeenAt || ((nowMs - lastSeenAt) >= BLE_ADVERTISEMENT_STALE_POLL_MS))
				{
					staleFallbackPolls++;
					devicesToPoll.push([deviceKey, device, state]);
				}
			}

			// Active advertisement monitors stop discover()/find() from returning service data for the
			// devices they cover, which breaks the polling fallback. Release them for the poll.
			const pausedBleIds = devicesToPoll.length > 0 ? await this.pauseBLEAdvertisementSubscriptions() : [];
			try
			{
				// Run discovery to fetch new data when available, but continue fallback polling if not.
				if (this.homey.ble && (typeof this.homey.ble.discover === 'function'))
				{
					try
					{
						await this.homey.ble.discover(['cba20d00224d11e69fb80002a5d5c51b'], 2000);
						this.updateLog('BLE Finished Discovery', 2, 'ble');
					}
					catch (discoverErr)
					{
						this.updateLog(`BLE discovery unavailable during poll: ${discoverErr.message}. Continuing fallback polling.`, 1, 'ble');
					}
				}
				else if (!this.bleDiscoverUnavailableLogged)
				{
					this.bleDiscoverUnavailableLogged = true;
					this.updateLog('BLE discovery API unavailable on this Homey, using fallback polling only.', 1, 'ble');
				}

				for (const [deviceKey, device, state] of devicesToPoll)
				{
					promises.push(this.withLogTransaction(`BLE poll ${deviceKey}`, () => device.getDeviceValues()).catch((pollErr) => {
						this.recordBLEDeviceError(deviceKey, pollErr);
						state.pollCount = Number(state.pollCount || 0) + 1;
					}));
				}

				if (staleFallbackPolls > 0)
				{
					this.updateLog(`BLE stale-subscription fallback polling for ${staleFallbackPolls} device(s)`, 1, 'ble');
				}

				this.updateLog('Polling BLE: waiting for devices to update', 2, 'ble');
				await Promise.all(promises);
			}
			catch (err)
			{
				this.updateLog(`BLE Polling Error: ${err.message}`, 2, 'ble');
			}
			finally
			{
				await this.resumeBLEAdvertisementSubscriptions(pausedBleIds);
			}

			this.blePolling = false;
			this.bleBusy = false;
			this.updateLog('------ Polling BLE Finished ------\r\n', 2, 'ble');
		}
		else
		{
			this.updateLog('Polling BLE skipped while discovery in progress\r\n', 2, 'ble');
		}

		if (this.bleRegisteredDevices.size > 0)
		{
			this.updateLog(`Next BLE polling interval = ${this.getBLEPollingIntervalMs()}`, 2, 'ble');
			this.bleTimerID = this.homey.setTimeout(this.onBLEPoll, this.getBLEPollingIntervalMs());
		}
		else
		{
			this.bleTimerID = null;
			this.updateLog('BLE polling stopped: no registered BLE devices', 2, 'ble');
		}
	}

}

module.exports = MyApp;
