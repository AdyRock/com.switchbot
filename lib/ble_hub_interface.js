/* jslint node: true */

'use strict';

const http = require('http');
const dgram = require('dgram');
const { AsyncLocalStorage } = require('async_hooks');
const { randomBytes } = require('crypto');
const {
	buildSessionRequest,
	parseSessionReply,
	buildEncryptedCommand,
	verifyResponseAuthentication,
} = require('./switchbot_ble_encryption');

class BLEHubInterface
{
	static logSourceContext = new AsyncLocalStorage();

	constructor(HomeyInstance, HomeyIP)
	{
		this.homey = HomeyInstance;
		this.enableBLEHub = true;
		this.usingBLEHub = false;
		this.BLEHubs = [];
		this.homeyIP = HomeyIP;

		this.createBLEHubServer();
		return this;
	}

	createBLEHubServer()
	{
		// Create a server to listen for data from ESP32 BLE hub
		const server = dgram.createSocket('udp4');
		server.on('error', (err) =>
		{
			this.homey.app.updateLog(`server error:\n${err.stack}`, 0, 'esp32');
			server.close();
			this.enableBLEHub = false;
		});

		server.on('message', (msg, rinfo) =>
		{
			this.homey.app.updateLog(`server got: ${msg} from ${rinfo.address}:${rinfo.port}`, 2, 'esp32');
			// Make sure we have a hub registered
			if (this.enableBLEHub)
			{
				// Validate the message to confirm it is from a hub
				const msgTxt = msg.toString();
				if ((msgTxt === 'Are you there SwitchBot?') && (rinfo.address === this.homeyIP))
				{
					return;
				}
				if (msgTxt.indexOf('SwitchBot BLE Hub!') === 0)
				{
					let newAddress = false;

					// Get the hubs MAC addredd
					const mac = msgTxt.substring(19, 36);
					let hubEntry = this.BLEHubs.find((entry) => entry.mac === mac);
					if (!hubEntry)
					{
						hubEntry = { mac, address: rinfo.address, numDevices: 0 };
						this.BLEHubs.push(hubEntry);
						newAddress = true;
					}
					else
					{
						hubEntry.address = rinfo.address;
					}

					hubEntry.lastSeen = Date.now();

					this.usingBLEHub = true;

					setImmediate(() => { this.refreshBLEHubCallback(hubEntry, newAddress); });
				}
			}
		});

		server.on('listening', () =>
		{
			const address = server.address();
			this.homey.app.updateLog(`server listening ${address.address}:${address.port}`, 2, 'esp32');
		});

		server.bind(1234, () =>
		{
			server.addMembership('239.1.2.3');
			server.setBroadcast(true);
			this.homey.setTimeout(() => {
				this.homey.app.updateLog('Sending discovery message to SwitchBot BLE Hubs', 2, 'esp32');
				server.send('Are you there SwitchBot?', 1234, '239.1.2.3');
				server.send('Are you there SwitchBot?', 1234, '255.255.255.255');
			}, 5000);
		});
	}

	async getBLEHubDevices()
	{
		try
		{
			const url = 'devices';
			let data = await this.GetBLEHubsURL(url);
			// merge into one array
			data = data.flat();
			// Remove duplicate entries
			data = data.filter((v, i, a) => a.findIndex((t) => (t.address === v.address)) === i);
			return data;
		}
		catch (err)
		{
			this.homey.app.updateLog(err, 0, 'esp32');
		}

		return null;
	}

	async getBLEHubDevice(Address)
	{
		try
		{
			const url = `device?address=${Address}`;
			let data = await this.GetBLEHubsURL(url);
			if (!data || data.length === 0)
			{
				return null;
			}

			// Get object with best rssi value
			data = data.reduce((max, device) => (max.rssi > device.rssi ? max : device));
			return data;
		}
		catch (err)
		{
			this.homey.app.updateLog(err, 0, 'esp32');
		}

		return null;
	}

	async getSettingsSnapshot()
	{
		const hubs = this.BLEHubs.map((hub) => ({ mac: hub.mac, address: hub.address, lastSeen: hub.lastSeen }));
		return Promise.all(hubs.map(async (hub) =>
		{
			const result = {
				...hub,
				available: this.IsBLEHubAvailable(hub.mac),
				stats: null,
				statsError: null,
				devices: null,
				devicesError: null,
			};
			try
			{
				const stats = await this.GetBLEHubURL('stats', hub.address);
				if (!stats || typeof stats !== 'object' || Array.isArray(stats))
				{
					throw new Error('Invalid statistics response');
				}
				result.stats = stats;
			}
			catch (err)
			{
				result.statsError = String(err.message || err);
				this.homey.app.updateLog(`ESP32 ${hub.mac} statistics: ${result.statsError}`, 1, 'esp32');
			}
			try
			{
				const devices = await this.GetBLEHubURL('devices', hub.address);
				if (!Array.isArray(devices) || devices.some((device) => !device || typeof device !== 'object' || Array.isArray(device)))
				{
					throw new Error('Invalid devices response');
				}
				result.devices = devices;
			}
			catch (err)
			{
				result.devicesError = String(err.message || err);
				this.homey.app.updateLog(`ESP32 ${hub.mac} devices: ${result.devicesError}`, 1, 'esp32');
			}
			return result;
		}));
	}

	async sendBLEHubCommand(address, command, bestHub)
	{
		try
		{
			const url = 'device/write';
			// Format the command to ASCII Hex for logging
			const commandHex = command.map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
			this.homey.app.updateLog(`Request to write: ${commandHex} to ${address}`, 2, 'esp32');
			const body = { address, data: command };
			const response = await this.PostBLEHubsURL(url, body, bestHub, true);
			if (response)
			{
				for (let i = 0; i < response.length; i++)
				{
					if (response[i].statusCode && response[i].statusCode === 200)
					{
						return true;
					}
				}

				if (response[0].statusCode && response[0].statusCode !== 410)
				{
					this.homey.app.updateLog(`Invalid response code: ${response[0].statusCode}:\nMessage: ${response[0].message}`, 0, 'esp32');
				}
				return false;
			}

			this.homey.app.updateLog('Invalid response: No data', 0, 'esp32');
		}
		catch (err)
		{
			this.homey.app.updateLog(err.message, 0, 'esp32');
		}

		return false;
	}

	async relayRequest(hubAddress, method, path, body)
	{
		const payload = body ? JSON.stringify(body) : '';
		return new Promise((resolve, reject) =>
		{
			const req = http.request({
				host: hubAddress,
				path: `/api/v1/${path}`,
				method,
				headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
			}, (res) =>
			{
				const chunks = [];
				res.on('data', (chunk) => chunks.push(chunk));
				res.on('error', reject);
				res.on('end', () =>
				{
					const text = Buffer.concat(chunks).toString();
					if (res.statusCode !== 200)
					{
						const err = new Error(`ESP32 encrypted relay HTTP ${res.statusCode}: ${text}`);
						err.statusCode = res.statusCode;
						reject(err);
						return;
					}
					if (method === 'GET')
					{
						try { resolve(JSON.parse(text)); }
						catch (err) { reject(new Error(`Invalid ESP32 relay response: ${err.message}`)); }
					}
					else resolve();
				});
			});
			req.on('error', reject);
			req.setTimeout(5000, () => req.destroy(new Error('ESP32 encrypted relay HTTP timeout')));
			req.end(payload);
		});
	}

	async sendEncryptedBLEHubCommand(address, command, key, acceptedStatuses, preferredHub, usePreferredDirectly = false)
	{
		const startedAt = Date.now();
		const findHub = async (excludedHub) =>
		{
			const candidates = [];
			for (const hub of this.BLEHubs)
			{
				if (hub.mac === excludedHub || !this.IsBLEHubAvailable(hub.mac)) continue;
				try
				{
					const device = await this.GetBLEHubURL(`device?address=${encodeURIComponent(address)}`, hub.address);
					if (device && device.address && device.address.toLowerCase() === address.toLowerCase())
					{
						candidates.push({ hub, rssi: Number.isFinite(device.rssi) ? device.rssi : -999 });
					}
				}
				catch (err)
				{
					this.homey.app.updateLog(`ESP32 ${hub.mac} device lookup failed: ${err.message}`, 2, 'esp32');
				}
			}
			candidates.sort((a, b) => b.rssi - a.rssi || (a.hub.mac === preferredHub ? -1 : 0));
			return candidates.length ? candidates[0].hub : null;
		};
		let direct = usePreferredDirectly && this.IsBLEHubAvailable(preferredHub);
		let hub = direct ? this.BLEHubs.find((entry) => entry.mac === preferredHub) : await findHub();
		if (!hub) return false;
		const id = randomBytes(16).toString('hex');
		const post = (body) => this.relayRequest(hub.address, 'POST', 'relay', body);
		const poll = async (target, timeout) =>
		{
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline)
			{
				const status = await this.relayRequest(hub.address, 'GET', `relay/status?id=${id}`);
				if (!status || typeof status.state !== 'string' || !Array.isArray(status.data))
				{
					throw new Error('Invalid ESP32 encrypted relay status');
				}
				if (status.state.startsWith('error-')) throw new Error(`ESP32 encrypted relay ${status.state}`);
				if (status.state === target)
				{
					if (!status.data.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255))
					{
						throw new Error('Invalid ESP32 encrypted relay reply');
					}
					return Buffer.from(status.data);
				}
				const pendingStates = target === 'session_ready' ? ['queued', 'connecting'] : ['command_pending', 'writing'];
				if (!pendingStates.includes(status.state))
				{
					throw new Error(`Unexpected ESP32 encrypted relay state: ${status.state}`);
				}
				await this.homey.app.Delay(200);
			}
			throw new Error('ESP32 encrypted relay timed out; command may have executed');
		};
		let started = false;
		try
		{
			try
			{
				await post({ id, action: 'start', address, data: Array.from(buildSessionRequest(key.keyId)) });
			}
			catch (err)
			{
				if (err.statusCode === 404)
				{
					this.homey.app.updateLog(`ESP32 ${hub.mac} does not support encrypted relay or no longer sees ${address}`, 2, 'esp32');
					if (!direct) return false;
					hub = await findHub(hub.mac);
					direct = false;
					if (!hub) return false;
					try
					{
						await post({ id, action: 'start', address, data: Array.from(buildSessionRequest(key.keyId)) });
					}
					catch (fallbackError)
					{
						if (fallbackError.statusCode === 404) return false;
						throw fallbackError;
					}
				}
				else throw err;
			}
			started = true;
			const session = parseSessionReply(await poll('session_ready', 30000));
			const frame = buildEncryptedCommand(key.keyId, key.encryptionKey, session, Buffer.from(command));
			this.homey.app.updateLog(`Sending encrypted ${session.mode.toUpperCase()} command via ESP32 ${hub.mac} for ${address} after ${Date.now() - startedAt} ms (${direct ? 'preferred hub' : 'hub lookup'})`, 2, 'esp32');
			await post({ id, action: 'command', data: Array.from(frame) });
			const reply = await poll('complete', 15000);
			if (session.mode === 'gcm') verifyResponseAuthentication(key.encryptionKey, session, reply);
			else if (reply.length < 4) throw new Error('Invalid ESP32 encrypted response');
			if (!acceptedStatuses.includes(reply[0])) throw new Error(`Device rejected ESP32 command (status ${reply[0]})`);
			this.homey.app.updateLog(`ESP32 encrypted command accepted for ${address} (${session.mode === 'gcm' ? '2-byte GCM response tag verified' : 'CTR response status only; no authentication tag'})`, 2, 'esp32');
			return true;
		}
		finally
		{
			if (started)
			{
				try { await post({ id, action: 'close' }); }
				catch (err) { this.homey.app.updateLog(`ESP32 relay cleanup: ${err.message}`, 2, 'esp32'); }
			}
		}
	}

	async refreshBLEHubCallback(HubEntry, isNewAddress)
	{
		try
		{
			const url = 'callback/add';
			const callbackUrl = `http://${this.homeyIP}/api/app/com.switchbot/newData/`;
			this.homey.app.updateLog(`Registering callback: ${callbackUrl}`, 2, 'esp32');
			const body = { uri: callbackUrl };
			const response = await this.PostBLEHubURL(url, body, HubEntry.address);
			if (response)
			{
				if (response.statusCode && response.statusCode !== 200)
				{
					this.homey.app.updateLog(`Invalid response code: ${response.statusCode}:\nMessage: ${response.message}`, 0, 'esp32');
					return false;
				}

				if (isNewAddress)
				{
					const devices = await this.getBLEHubDevices();
					HubEntry.numDevices = devices.length;
					this.newBLEHubData(devices);
				}

				return true;
			}

			this.homey.app.updateLog('Invalid response: No data', 0, 'esp32');
		}
		catch (err)
		{
			this.homey.app.updateLog(err.message, 0, 'esp32');
		}

		return false;
	}

	async GetBLEHubsURL(path)
	{
		const responses = [];

		for (let i = 0; i < this.BLEHubs.length; i++)
		{
			try
			{
				responses.push(await this.GetBLEHubURL(path, this.BLEHubs[i].address));
			}
			catch (err)
			{
				this.BLEHubs.splice(i, 1);
				if (this.BLEHubs.length === 0)
				{
					this.usingBLEHub = false;
				}

				this.homey.app.updateLog(err.message, 0, 'esp32');
			}
		}
		return responses;
	}

	async GetBLEHubURL(path, HubAddress)
	{
		const { app } = this.homey;
		return app.withLogTransaction
			? app.withLogTransaction(`ESP32 GET ${path}`, () => this.getBLEHubURLTransaction(path, HubAddress))
			: this.getBLEHubURLTransaction(path, HubAddress);
	}

	async getBLEHubURLTransaction(path, HubAddress)
	{
		// Send a request to the specified
		this.homey.app.updateLog(`Get from: ${HubAddress} ${path}`, 2, 'esp32');

		return new Promise((resolve, reject) =>
		{
			try
			{
				const httpOptions = {
					host: HubAddress,
					path: `/api/v1/${path}`,
					timeout: 5000,
				};

				let settled = false;
				const safeResolve = (value) =>
				{
					if (!settled)
					{
						settled = true;
						resolve(value);
					}
				};
				const safeReject = (error) =>
				{
					if (!settled)
					{
						settled = true;
						reject(error);
					}
				};

				const req = http.get(httpOptions, (res) =>
				{
					if (res.statusCode === 200)
					{
						const body = [];
						res.on('data', (chunk) =>
						{
							body.push(chunk);
						});
						res.on('end', () =>
						{
							try
							{
								if (body.length === 0)
								{
									safeReject(new Error('No Data Found'));
									return;
								}
								const returnData = JSON.parse(Buffer.concat(body));
								this.homey.app.updateLog(`Get response: ${this.homey.app.varToString(returnData)}`, 3, 'esp32');

								// Makes sure we have an object
								if (returnData && (returnData.message && (returnData.message.indexOf('Error') === 0)))
								{
									safeReject(new Error(`GetBLEHubURL Error Message: ${this.homey.app.varToString(returnData)}`));
									return;
								}

								safeResolve(returnData);
							}
							catch (err)
							{
								safeReject(new Error(`HTTP Error: ${err.message}`));
							}
						});
					}
					else
					{
						let message = '';
						if (res.statusCode === 204)
						{
							message = 'No Data Found';
						}
						else if (res.statusCode === 400)
						{
							message = 'Bad request';
						}
						else if (res.statusCode === 401)
						{
							message = 'Unauthorized';
						}
						else if (res.statusCode === 403)
						{
							message = 'Forbidden';
						}
						else if (res.statusCode === 404)
						{
							message = 'Not Found';
						}
						this.homey.app.updateLog(`HTTPS Error: ${res.statusCode}: ${message}`, 0, 'esp32');
						safeReject(new Error(`HTTP Error: ${message}`));
					}
				}).on('error', (err) =>
				{
					this.homey.app.updateLog(err.message, 0, 'esp32');
					safeReject(new Error(`HTTP Catch: ${err.message}`));
				});

				req.setTimeout(5000, () =>
				{
					req.destroy();
					safeReject(new Error('HTTP Catch: Timeout'));
				});
			}
			catch (err)
			{
				this.homey.app.updateLog(err.message, 0, 'esp32');
				reject(new Error(`HTTP Catch: ${err}`));
			}
		});
	}

	IsBLEHubAvailable(hubMAC)
	{
		const hubIdx = this.BLEHubs.findIndex((hub) => hub.mac === hubMAC);
		if (hubIdx >= 0)
		{
			// Verify if the hub is still available by checking the last seen time is less than 2 minutes ago
			if ((this.BLEHubs[hubIdx].lastSeen === undefined) || ((Date.now() - this.BLEHubs[hubIdx].lastSeen) > 120000))
			{
				return false;
			}

			return true;
		}

		return false;
	}

	async PostBLEHubsURL(path, body, bestHub, JustOneGoodOne = false)
	{
		const responses = [];
		let x = -1;
		if (bestHub)
		{
			// This one first
			x = this.BLEHubs.findIndex((hub) => hub.mac === bestHub);
			if (x >= 0)
			{
				try
				{
					const response = await this.PostBLEHubURL(path, body, this.BLEHubs[x].address);
					if (response.statusCode && response.statusCode === 200)
					{
						responses.push(response);
						return responses;
					}
				}
				catch (err)
				{
					this.BLEHubs.splice(x, 1);
					if (this.BLEHubs.length === 0)
					{
						this.usingBLEHub = false;
					}
					this.homey.app.updateLog(err.message, 0, 'esp32');
				}
			}
		}

		for (let i = 0; i < this.BLEHubs.length; i++)
		{
			if (i === x)
			{
				// Already tried this one
				continue;
			}
			try
			{
				const response = await this.PostBLEHubURL(path, body, this.BLEHubs[i].address);
				responses.push(response);
				if (JustOneGoodOne && (response.statusCode && response.statusCode === 200))
				{
					break;
				}
			}
			catch (err)
			{
				this.BLEHubs.splice(i, 1);
				i--;
				if (this.BLEHubs.length === 0)
				{
					this.usingBLEHub = false;
				}
				this.homey.app.updateLog(err.message, 0, 'esp32');
			}
		}

		if (responses.length === 0)
		{
			responses.push({ statusCode: 410, message: 'No hubs' });
		}
		return responses;
	}

	async PostBLEHubURL(url, body, HubAddress)
	{
		const { app } = this.homey;
		return app.withLogTransaction
			? app.withLogTransaction(`ESP32 POST ${url}`, () => this.postBLEHubURLTransaction(url, body, HubAddress))
			: this.postBLEHubURLTransaction(url, body, HubAddress);
	}

	async postBLEHubURLTransaction(url, body, HubAddress)
	{
		this.homey.app.updateLog(url, 2, 'esp32');
		const bodyText = JSON.stringify(body);
		this.homey.app.updateLog(bodyText, 2, 'esp32');

		let retries = 10;
		while (this.postInProgress && (retries-- > 0))
		{
			const jitter = Math.random() * 50;
			await this.homey.app.Delay(100 + jitter);
		}
		if (this.postInProgress)
		{
			this.homey.app.updateLog('\n*** POST IN PROGRESS ***\n\n', 2, 'esp32');
		}

		return new Promise((resolve, reject) =>
		{
			this.postInProgress = true;

			try
			{
				const httpOptions = {
					host: HubAddress,
					path: `/api/v1/${url}`,
					method: 'POST',
					headers:
					{
						contentType: 'application/json; charset=utf-8',
						'Content-Length': Buffer.byteLength(bodyText),
						connection: 'Close',
					},
				};

				this.homey.app.updateLog(this.homey.app.varToString(httpOptions), 2, 'esp32');

				const req = http.request(httpOptions, (res) =>
				{
					const body = [];
					res.on('data', (chunk) =>
					{
						this.homey.app.updateLog('Post: retrieve data', 2, 'esp32');
						body.push(chunk);
					});
					res.on('end', () =>
					{
						const bodyText = Buffer.concat(body).toString();
						try
						{
							let returnData = '';
							switch (res.headers['content-type'])
							{
								case 'application/json':
									returnData = JSON.parse(bodyText);
									break;
								default:
									returnData = { message: bodyText, statusCode: res.statusCode };
							}
							this.homey.app.updateLog(`Post response: ${this.homey.app.varToString(returnData)}`, 2, 'esp32');
							this.postInProgress = false;
							this.homey.app.updateLog('POST complete', 2, 'esp32');
							resolve(returnData);
						}
						catch (err)
						{
							this.postInProgress = false;
							reject(new Error(`HTTP Catch: Invalid response payload: ${err.message}`));
						}
					});
				}).on('error', (err) =>
				{
					this.homey.app.updateLog(`Error ${err.code}: ${err.message}`, 0, 'esp32');
					this.postInProgress = false;
					reject(new Error(`HTTP Catch: ${err.message}`));
				});

				req.setTimeout(5000, () =>
				{
					req.destroy();
					this.postInProgress = false;
					reject(new Error('HTTP Catch: Timeout'));
				});

				req.write(bodyText);
				req.end();
			}
			catch (err)
			{
				this.homey.app.updateLog(err.message, 0, 'esp32');
				this.postInProgress = false;
				reject(new Error(`HTTP Catch: ${err.message}`));
			}
		});
	}

	async refreshBLEHubDevices()
	{
		const promises = [];
		const seenDevices = new Set();
		const registry = this.homey && this.homey.app && this.homey.app.bleAdvertisementDeviceRegistry;

		if (registry && registry.size > 0)
		{
			for (const registration of registry.values())
			{
				if (!registration || !registration.device || seenDevices.has(registration.device) || typeof registration.device.getDeviceValues !== 'function')
				{
					continue;
				}

				seenDevices.add(registration.device);
				promises.push(registration.device.getDeviceValues());
			}
		}
		else
		{
			const drivers = this.homey.drivers.getDrivers();
			// eslint-disable-next-line no-restricted-syntax
			for (const driver in drivers)
			{
				if (Object.prototype.hasOwnProperty.call(drivers, driver))
				{
					const devices = this.homey.drivers.getDriver(driver).getDevices();
					const numDevices = devices.length;
					for (let i = 0; i < numDevices; i++)
					{
						const device = devices[i];
						if (device && device.getDeviceValues)
						{
							promises.push(device.getDeviceValues());
						}
					}
				}
			}
		}

		// Wait for all the checks to complete
		await Promise.allSettled(promises);
	}

	summarizeBLEHubPayload(body)
	{
		if (!body)
		{
			return 'ESP32 callback received';
		}

		if (Array.isArray(body))
		{
			const summaries = body.slice(0, 3).map((item) =>
			{
				const parts = [];
				if (item)
				{
					for (const key of ['address', 'id', 'pid', 'uuid'])
					{
						if (item[key])
						{
							parts.push(`${key}=${item[key]}`);
						}
					}
				}
				if (item && item.serviceData && typeof item.serviceData === 'object')
				{
					if (item.serviceData.modelName)
					{
						parts.push(`model=${item.serviceData.modelName}`);
					}
					for (const key of ['battery', 'position', 'motion', 'light', 'presence', 'temperature', 'humidity'])
					{
						if (typeof item.serviceData[key] !== 'undefined')
						{
							parts.push(`${key}=${item.serviceData[key]}`);
						}
					}
				}
				return parts.length > 0 ? parts.join(', ') : 'decoded values unavailable';
			});
			return `ESP32 callback payload: ${summaries.join(' | ')}`;
		}

		if (typeof body === 'object')
		{
			return `ESP32 callback payload: ${this.homey.app.varToString(body)}`;
		}

		return `ESP32 callback payload: ${String(body)}`;
	}

	getBLEHubRegisteredDispatches(body)
	{
		if (!body || !this.homey || !this.homey.app || !this.homey.app.bleAdvertisementDeviceRegistry)
		{
			return [];
		}

		const payloadItems = Array.isArray(body) ? body : [body];
		const dispatches = [];
		const seenKeys = new Set();
		const normalize = (value) =>
		{
			if (!value)
			{
				return null;
			}

			if (typeof this.homey.app.normalizeBLEAdvertisementId === 'function')
			{
				return this.homey.app.normalizeBLEAdvertisementId(value);
			}

			return String(value).trim().toLowerCase();
		};

		for (const item of payloadItems)
		{
			if (!item || typeof item !== 'object')
			{
				continue;
			}

			const candidateKeys = [item.address, item.id, item.pid, item.uuid]
				.map((value) => normalize(value))
				.filter(Boolean);

			for (const candidateKey of candidateKeys)
			{
				if (!candidateKey || seenKeys.has(candidateKey))
				{
					continue;
				}

				const registration = this.homey.app.bleAdvertisementDeviceRegistry.get(candidateKey);
				if (!registration || !registration.device || typeof registration.device.syncBLEEvents !== 'function')
				{
					continue;
				}

				seenKeys.add(candidateKey);
				const deviceKey = typeof this.homey.app.getBLEDeviceSubscriptionKey === 'function'
					? this.homey.app.getBLEDeviceSubscriptionKey(registration.device)
					: null;
				if (deviceKey && typeof this.homey.app.getOrCreateBLEAdvertisementDeviceState === 'function')
				{
					const state = this.homey.app.getOrCreateBLEAdvertisementDeviceState(deviceKey, registration.device);
					if (state)
					{
						state.viaBLEHub = true;
						state.localSeenAt = Date.now();
						if (typeof item.rssi === 'number' && Number.isFinite(item.rssi))
						{
							state.lastRSSI = item.rssi;
						}
					}
				}

				dispatches.push({ device: registration.device, payload: item });
			}
		}

		return dispatches;
	}

	async newBLEHubData(body)
	{
//        this.homey.app.log('newData = ', body);

		if (Symbol.iterator in Object(body))
		{
			this.homey.app.updateLog(`[esp32-callback/ble] ${this.summarizeBLEHubPayload(body)}`, 1, 'esp32');
			this.homey.app.updateLog(`[detailed] Received BLE hub payload: ${this.homey.app.varToString(body)}`, 3, 'esp32');

			const registeredDispatches = this.getBLEHubRegisteredDispatches(body);
			if (registeredDispatches.length === 0)
			{
				this.homey.app.updateLog(`[esp32-callback/ble] Ignored unregistered BLE hub payload: ${this.summarizeBLEHubPayload(body)}`, 2, 'esp32');
				return;
			}

			// Keep device-handler logs attributed to ESP32 across asynchronous BLE callbacks.
			await BLEHubInterface.logSourceContext.run('esp32', () => Promise.allSettled(registeredDispatches.map(({ device, payload }) => {
				const processEvents = () => device.syncBLEEvents(Array.isArray(payload) ? payload : [payload]);
				const { app } = this.homey;
				const name = typeof device.getName === 'function' ? device.getName() : 'device';
				return app.withLogTransaction ? app.withLogTransaction(`ESP32 callback ${name}`, processEvents) : processEvents();
			})));
		}
	}

}
module.exports = BLEHubInterface;
