/* jslint node: true */

'use strict';

const Homey = require('homey');

// const Homey = require('homey');
const { OAuth2Client, OAuth2Error } = require('homey-oauth2app');
const { OAuth2Token } = require('homey-oauth2app');

module.exports = class SwitchBotOAuth2Client extends OAuth2Client
{

	constructor(args)
	{
		super(args);
		// One OAuth session is shared by every paired device, each of which subscribes to lifecycle events.
		this.setMaxListeners(0);
		this._oauthCommandSequence = 0;
		this._oauthStatusSequence = 0;
	}

	// Required: CLIENT_ID and CLIENT_SECRET are inherited from OAuth2Client base class (reads from Homey.env)
	static API_URL = 'https://api.switch-bot.com/v1.1';
	static TOKEN_URL = 'https://account.api.switchbot.net/merchant/v1/oauth/token';
	static AUTHORIZATION_URL = 'https://sp.oauth.switchbot.net/';
	static SCOPES = ['phone', 'openid', 'email', 'profile'];

	// Optional:
	static TOKEN = OAuth2Token; // Default: OAuth2Token
	static REDIRECT_URL = 'https://callback.athom.com/oauth2/callback'; // Default: 'https://callback.athom.com/oauth2/callback'

	// Overload what needs to be overloaded here

	async onHandleNotOK({ statusText })
	{
		throw new OAuth2Error(this.formatRateLimitMessage(statusText));
	}

	async onIsRateLimited({ status, headers })
	{
		const isRateLimited = await super.onIsRateLimited({ status, headers });
		if (isRateLimited && this.homey && this.homey.app && this.homey.app.noteRateLimited)
		{
			this.homey.app.noteRateLimited('OAuth2 request');
		}

		return isRateLimited;
	}

	isTransientNetworkError(err)
	{
		const code = err && (err.code || (err.cause && err.cause.code));
		const message = (err && err.message) ? err.message : String(err);
		return code === 'EAI_AGAIN' || /\bEAI_AGAIN\b/i.test(message);
	}

	async withTransientNetworkRetry(operation, description, maxAttempts = 3)
	{
		for (let attempt = 1; attempt <= maxAttempts; attempt++)
		{
			try
			{
				return await operation();
			}
			catch (err)
			{
				if (!this.isTransientNetworkError(err) || attempt >= maxAttempts)
				{
					throw err;
				}

				const baseDelay = 750 * (2 ** (attempt - 1));
				const retryDelay = baseDelay + Math.floor(Math.random() * 250);
				if (this.homey && this.homey.app && this.homey.app.updateLog)
				{
					this.homey.app.updateLog(`${description} failed with EAI_AGAIN, retrying in ${retryDelay}ms (attempt ${attempt}/${maxAttempts})`, 1, 'hub');
				}
				await new Promise((resolve) => this.homey.setTimeout(resolve, retryDelay));
			}
		}

		return null;
	}

	countApiCall()
	{
		if (this.homey && this.homey.app && this.homey.app.incrementApiCalls)
		{
			this.homey.app.incrementApiCalls();
		}
	}

	formatRateLimitMessage(message)
	{
		const rawMessage = message ? String(message) : 'Unknown error';
		const isRateLimitError = /rate\s*limit|too\s*many\s*requests|\b429\b/i.test(rawMessage);
		if (!isRateLimitError)
		{
			return rawMessage;
		}

		if (/API calls/i.test(rawMessage))
		{
			return rawMessage;
		}

		const apiCalls = (this.homey && this.homey.app) ? this.homey.app.getAPICount() : null;
		if (typeof apiCalls === 'number')
		{
			return `${rawMessage} (${apiCalls} API calls)`;
		}

		return rawMessage;
	}

	async getDevices()
	{
		this.countApiCall();
		return this.get(
			{
				path: '/devices',
			},
		);
	}

	async getScenes()
	{
		this.countApiCall();
		return this.get(
			{
				path: '/scenes',
			},
		);
	}

	async getDeviceData(deviceId)
	{
		this.countApiCall();
		return this.withRequestTiming(
			'status',
			++this._oauthStatusSequence,
			deviceId,
			() => this.get({ path: `/devices/${deviceId}/status` }),
		);
	}

	async setDeviceData(deviceId, data)
	{
		this.countApiCall();
		return this.withRequestTiming(
			'command',
			++this._oauthCommandSequence,
			deviceId,
			() => this.post({ path: `/devices/${deviceId}/commands`, json: data }),
		);
	}

	async withRequestTiming(type, requestId, deviceId, operation)
	{
		const app = this.homey && this.homey.app;
		if (app && app.withLogTransaction)
		{
			return app.withLogTransaction(`OAuth2 ${type} ${deviceId}`, () => this.recordRequestTiming(type, requestId, deviceId, operation));
		}
		return this.recordRequestTiming(type, requestId, deviceId, operation);
	}

	async recordRequestTiming(type, requestId, deviceId, operation)
	{
		const startedAt = Date.now();
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			this.homey.app.updateLog(`OAuth2 ${type} #${requestId} started for ${deviceId}`, 2, 'hub');
		}
		try
		{
			const result = await operation();
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog(`OAuth2 ${type} #${requestId} completed for ${deviceId} after ${Date.now() - startedAt}ms`, 2, 'hub');
			}
			return result;
		}
		catch (err)
		{
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog(`OAuth2 ${type} #${requestId} failed for ${deviceId} after ${Date.now() - startedAt}ms: ${err.message}`, 0, 'hub');
			}
			throw err;
		}
	}

	async startScene(deviceId)
	{
		this.countApiCall();
		return this.post(
			{
				path: `/scenes/${deviceId}/execute`,
			},
		);
	}

	async setWebhook(url)
	{
		this.countApiCall();
		const data = {
			action: 'setupWebhook',
			url,
			deviceList: 'ALL',
		};

		return this.post(
			{
				path: '/webhook/setupWebhook',
				json: data,
			},
		);
	}

	async getWebhook()
	{
		this.countApiCall();
		const data = {
			action: 'queryUrl',
		};

		return this.post(
			{
				path: '/webhook/queryWebhook',
				json: data,
			},
		);
	}

	async deleteWebhook(url)
	{
		this.countApiCall();
		const data = {
			action: 'deleteWebhook',
			url,
		};

		return this.post(
			{
				path: '/webhook/deleteWebhook',
				json: data,
			},
		);
	}

	async requestAccountApi(host, path, json, canRefresh = true)
	{
		const endpoint = `${host}/${path}`;
		const token = this.getToken();
		const accessToken = token && token.access_token;
		if (!accessToken)
		{
			throw new OAuth2Error('Missing SwitchBot account OAuth token');
		}

		const timeoutMs = 15000;
		let controller = null;
		if (typeof AbortController !== 'undefined')
		{
			controller = new AbortController();
		}

		const requestOptions = {
			method: 'POST',
			headers: {
				authorization: accessToken,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(json || {}),
		};
		if (controller)
		{
			requestOptions.signal = controller.signal;
		}

		let timeoutId = null;
		const timeoutPromise = new Promise((_, reject) =>
		{
			const timeoutCallback = () =>
			{
				if (controller)
				{
					controller.abort();
				}
				reject(new OAuth2Error(`SwitchBot account API request timed out after ${timeoutMs}ms at ${endpoint}`));
			};

			if (this.homey && typeof this.homey.setTimeout === 'function')
			{
				timeoutId = this.homey.setTimeout(timeoutCallback, timeoutMs);
			}
			else if (typeof setTimeout === 'function')
			{
				timeoutId = setTimeout(timeoutCallback, timeoutMs);
			}
		});

		let response;
		try
		{
			response = await Promise.race([
				fetch(`https://${host}.api.switchbot.net/${path}`, requestOptions),
				timeoutPromise,
			]);
		}
		finally
		{
			if (timeoutId !== null)
			{
				if (this.homey && typeof this.homey.clearTimeout === 'function')
				{
					this.homey.clearTimeout(timeoutId);
				}
				else if (typeof clearTimeout === 'function')
				{
					clearTimeout(timeoutId);
				}
			}
		}

		if ((response.status === 401) && canRefresh && token.isRefreshable())
		{
			await this.refreshToken();
			return this.requestAccountApi(host, path, json, false);
		}

		let result;
		try
		{
			result = await response.json();
		}
		catch (err)
		{
			throw new OAuth2Error(`SwitchBot account API returned invalid JSON (${response.status}) at ${endpoint}`);
		}

		const statusCode = result && (result.statusCode || result.resultCode);
		if (!response.ok || ![100, 200].includes(statusCode))
		{
			const message = result && typeof result.message === 'string'
				? result.message.split(accessToken).join('[redacted]').replace(/[\r\n]+/g, ' ').slice(0, 600)
				: '';
			throw new OAuth2Error(`SwitchBot account API request failed (${response.status}${statusCode ? `/${statusCode}` : ''}) at ${endpoint}${message ? `: ${message}` : ''}`);
		}

		return result.body || result.data;
	}

	async getAccountRegion()
	{
		if (this.accountRegion)
		{
			return this.accountRegion;
		}

		const userInfo = await this.requestAccountApi('account', 'account/api/v1/user/userinfo', {});
		const region = userInfo && userInfo.botRegion;
		this.accountRegion = ['us', 'eu', 'as'].includes(region) ? region : 'us';
		return this.accountRegion;
	}

	async getDeviceCommunicationKey(address)
	{
		const normalizedAddress = String(address || '').replace(/[:-]/g, '').toUpperCase();
		if (!/^[0-9A-F]{12}$/.test(normalizedAddress))
		{
			throw new OAuth2Error('Invalid BLE device address');
		}

		const region = await this.getAccountRegion();
		const body = await this.requestAccountApi(`wonderlabs.${region}`, 'wonder/keys/v1/communicate', {
			device_mac: normalizedAddress,
			keyType: 'user',
		});
		const key = body && body.communicationKey;
		if (!key || (typeof key.keyId !== 'string') || (typeof key.key !== 'string'))
		{
			throw new OAuth2Error('SwitchBot returned no communication key for this device');
		}

		return {
			keyId: key.keyId,
			encryptionKey: key.key,
		};
	}

	async onBuildRequest({ method, path, json, body, query, headers = {} })
	{
		headers['User-Agent'] = Homey.env.USER_AGENT_HEADER;
		const request = await super.onBuildRequest({ method, path, json, body, query, headers });
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			this.homey.app.updateLog(`[req] ${method} ${request.url}`, 2, 'hub');
		}

		return request;
	}

	async onHandleResponse(args)
	{
		const result = await super.onHandleResponse(args);
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const { response, status, headers } = args;
			const remaining = headers && headers.get ? headers.get('x-ratelimit-remaining') : headers && headers['x-ratelimit-remaining'];
			const deviceMatch = response && response.url && response.url.match(/\/devices\/([^/?#]+)/i);
			const deviceId = deviceMatch ? deviceMatch[1] : result && result.body && result.body.deviceId;
			let message = `[res] OAuth2${deviceId ? ` ${deviceId}` : ''}:\n  response ${status}:`;
			if (remaining !== null && remaining !== undefined)
			{
				message += `\n  x-ratelimit-remaining=${remaining}`;
			}
			const temporaryDiagnosticsActive = this.homey.app.isTemporaryDiagnosticsActive
				&& this.homey.app.isTemporaryDiagnosticsActive();
			const captureFull = this.homey.app.diagnosticLoggingEnabled;
			let detail = '';
			if ((captureFull || (!temporaryDiagnosticsActive && this.homey.settings.get('logLevel') >= 3)) && result !== undefined)
			{
				let resultText;
				try
				{
					resultText = JSON.stringify(result);
				}
				catch (err)
				{
					resultText = String(result);
				}
				detail = `  ${resultText}`;
			}
			if (captureFull)
			{
				this.homey.app.updateLog(message, 2, 'hub', false, detail);
			}
			else
			{
				this.homey.app.updateLog(message + (detail ? `\n${detail}` : ''), 2, 'hub');
			}
		}

		return result;
	}

	async onHandleResult({ result, status, statusText, headers })
	{
		if (this.homey && this.homey.app && this.homey.app.noteApiSuccess)
		{
			const remaining = (headers && headers.get) ? headers.get('x-ratelimit-remaining') : (headers && headers['x-ratelimit-remaining']);
			this.homey.app.noteApiSuccess();
			this.homey.app.noteRateLimitRemaining(remaining);
		}

		return super.onHandleResult({ result, status, statusText, headers });
	}

	async onRefreshToken(...args)
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			this.homey.app.updateLog('OAuth2 refresh_token request started', 2);
		}

		try
		{
			const token = await this.withTransientNetworkRetry(
				() => super.onRefreshToken(...args),
				'OAuth2 refresh_token request',
			);
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog('OAuth2 refresh_token request succeeded', 2);
			}
			return token;
		}
		catch (err)
		{
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog(`OAuth2 refresh_token request failed: ${err.message}`, 0);
			}
			throw err;
		}
	}

	async onHandleRefreshTokenResponse({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const remaining = response && response.headers && response.headers.get ? response.headers.get('x-ratelimit-remaining') : null;
			if (remaining !== null && remaining !== undefined)
			{
				this.homey.app.updateLog(`OAuth2 refresh_token response: x-ratelimit-remaining=${remaining}`, 2);
			}
		}

		return super.onHandleRefreshTokenResponse({ response });
	}

	async onHandleRefreshTokenError({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const status = response ? response.status : 'unknown';
			const statusText = response ? response.statusText : 'unknown';
			this.homey.app.updateLog(`OAuth2 refresh_token HTTP error: ${status} ${statusText}`, 0);
		}

		return super.onHandleRefreshTokenError({ response });
	}

	async onGetTokenByCode({ code })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			this.homey.app.updateLog('OAuth2 authorization_code token request started', 2);
		}

		try
		{
			const token = await this.withTransientNetworkRetry(
				() => super.onGetTokenByCode({ code }),
				'OAuth2 authorization_code token request',
			);
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog('OAuth2 authorization_code token request succeeded', 2);
			}
			return token;
		}
		catch (err)
		{
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog(`OAuth2 authorization_code token request failed: ${err.message}`, 0);
			}
			throw err;
		}
	}

	async onHandleGetTokenByCodeResponse({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const remaining = response && response.headers && response.headers.get ? response.headers.get('x-ratelimit-remaining') : null;
			if (remaining !== null && remaining !== undefined)
			{
				this.homey.app.updateLog(`OAuth2 authorization_code response: x-ratelimit-remaining=${remaining}`, 2);
			}
		}

		return super.onHandleGetTokenByCodeResponse({ response });
	}

	async onHandleGetTokenByCodeError({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const status = response ? response.status : 'unknown';
			const statusText = response ? response.statusText : 'unknown';
			this.homey.app.updateLog(`OAuth2 authorization_code HTTP error: ${status} ${statusText}`, 0);
		}

		return super.onHandleGetTokenByCodeError({ response });
	}

	async onGetTokenByCredentials({ username, password })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			this.homey.app.updateLog('OAuth2 password token request started', 2);
		}

		try
		{
			const token = await this.withTransientNetworkRetry(
				() => super.onGetTokenByCredentials({ username, password }),
				'OAuth2 password token request',
			);
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog('OAuth2 password token request succeeded', 2);
			}
			return token;
		}
		catch (err)
		{
			if (this.homey && this.homey.app && this.homey.app.updateLog)
			{
				this.homey.app.updateLog(`OAuth2 password token request failed: ${err.message}`, 0);
			}
			throw err;
		}
	}

	async onHandleGetTokenByCredentialsResponse({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const remaining = response && response.headers && response.headers.get ? response.headers.get('x-ratelimit-remaining') : null;
			if (remaining !== null && remaining !== undefined)
			{
				this.homey.app.updateLog(`OAuth2 password response: x-ratelimit-remaining=${remaining}`, 2);
			}
		}

		return super.onHandleGetTokenByCredentialsResponse({ response });
	}

	async onHandleGetTokenByCredentialsError({ response })
	{
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const status = response ? response.status : 'unknown';
			const statusText = response ? response.statusText : 'unknown';
			this.homey.app.updateLog(`OAuth2 password HTTP error: ${status} ${statusText}`, 0);
		}

		return super.onHandleGetTokenByCredentialsError({ response });
	}

	debug(...args)
	{
		if (args[0] === '[req]' || args[0] === '[res]')
		{
			return;
		}
		// Route debug calls through app.updateLog to avoid Homey's prefix [log] [MyApp] [dbg] etc.
		if (this.homey && this.homey.app && this.homey.app.updateLog)
		{
			const message = args.map((arg) => {
				if (typeof arg === 'object')
				{
					try
					{
						return JSON.stringify(arg);
					}
					catch (e)
					{
						return String(arg);
					}
				}
				return String(arg);
			}).join(' ');

			this.homey.app.updateLog(message, 3); // level 3 = debug
		}
	}

	async _executeRequest(req, didRefreshToken = false)
	{
		const method = req.method || 'request';
		const path = req.path || '';
		const execute = () => this.withTransientNetworkRetry(
			() => super._executeRequest(req, didRefreshToken),
			`OAuth2 ${method} ${path}`.trim(),
		);
		const app = this.homey && this.homey.app;
		return app && app.withLogTransaction ? app.withLogTransaction(`OAuth2 ${method} ${path}`, execute) : execute();
	}

};
