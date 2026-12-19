'use strict';

const https = require('https');
const { URL } = require('url');
const HubDevice = require('../drivers/hub_device');

const MAX_EVENT_IMAGE_BYTES = 5 * 1024 * 1024;
const EVENT_IMAGE_TIMEOUT_MS = 15000;
const EVENT_IMAGE_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

class CameraEventHubDevice extends HubDevice
{

	async processWebhookMessage(message)
	{
		try
		{
			const context = message && message.context;
			if (!context || this.getData().id !== context.deviceMac)
			{
				return;
			}

			const { detectionState, humanEvent, motionEvent } = context;
			const humanMotion = humanEvent && ['motion', 'human'].includes(humanEvent.detectionType);
			const motion = motionEvent && motionEvent.detectionType === 'motion';
			if (detectionState || humanMotion || motion)
			{
				const motionDetected = detectionState ? detectionState === 'DETECTED' : true;
				this.setCapabilityValue('alarm_motion', motionDetected).catch(this.error);
				if (this.motionTimer)
				{
					this.homey.clearTimeout(this.motionTimer);
				}
				this.motionTimer = this.homey.setTimeout(() =>
				{
					this.setCapabilityValue('alarm_motion', false).catch(this.error);
				}, this.getSetting('duration') * 1000);
			}

			const imageEvent = (humanEvent && typeof humanEvent.img === 'string') ? humanEvent : motionEvent;
			if (imageEvent && typeof imageEvent.img === 'string')
			{
				this.updateEventImage(imageEvent.img).catch(this.error);
			}
		}
		catch (err)
		{
			this.homey.app.updateLog(`processWebhookMessage error ${err.message}`, 0, 'hub');
		}
	}

	async updateEventImage(imageUrl)
	{
		let sequence;
		try
		{
			const parsedUrl = new URL(imageUrl);
			if ((parsedUrl.protocol !== 'https:')
				|| !/^(camera-images|kvs-event-shortcut)-[a-z0-9-]+\.s3[.-][a-z0-9-]+\.amazonaws\.com$/.test(parsedUrl.hostname))
			{
				throw new Error('Unsupported event image URL');
			}

			sequence = (this.eventImageSequence || 0) + 1;
			this.eventImageSequence = sequence;
			this.eventImagePending = true;
			let imageData;
			for (let attempt = 0; ; attempt++)
			{
				try
				{
					imageData = await this.downloadEventImage(imageUrl);
					if (sequence !== this.eventImageSequence) return;
					break;
				}
				catch (err)
				{
					if (sequence !== this.eventImageSequence) return;
					if ((err.statusCode !== 404) || (attempt >= EVENT_IMAGE_RETRY_DELAYS_MS.length))
					{
						throw err;
					}
					await new Promise((resolve) => setTimeout(resolve, EVENT_IMAGE_RETRY_DELAYS_MS[attempt]));
					if (sequence !== this.eventImageSequence) return;
				}
			}

			if (!this.eventImage)
			{
				const image = await this.homey.images.createImage();
				if (sequence !== this.eventImageSequence) return;
				this.eventImage = image;
			}
			this.eventImage.setStream((stream) =>
			{
				stream.end(imageData);
			});
			await this.eventImage.update();
			if (sequence !== this.eventImageSequence) return;
			await this.setCameraImage('latest_event', 'Latest event', this.eventImage);
		}
		catch (err)
		{
			if (sequence === undefined || sequence === this.eventImageSequence)
			{
				this.homey.app.updateLog(`Camera event image update error: ${err.message}`, 0, 'hub');
			}
		}
		finally
		{
			if (sequence !== undefined && sequence === this.eventImageSequence)
			{
				this.eventImagePending = false;
			}
		}
	}

	async downloadEventImage(imageUrl)
	{
		return new Promise((resolve, reject) =>
		{
			const request = https.get(imageUrl, (response) =>
			{
				if (response.statusCode !== 200)
				{
					const chunks = [];
					let bytesReceived = 0;
					response.on('data', (chunk) =>
					{
						if (bytesReceived < 4096)
						{
							const boundedChunk = chunk.slice(0, 4096 - bytesReceived);
							chunks.push(boundedChunk);
							bytesReceived += boundedChunk.length;
						}
					});
					response.on('end', () =>
					{
						const body = Buffer.concat(chunks).toString('utf8');
						const codeMatch = body.match(/<Code>([^<]+)<\/Code>/i);
						const errorCode = codeMatch ? ` (${codeMatch[1]})` : '';
						const error = new Error(`Event image request failed with status ${response.statusCode}${errorCode}`);
						error.statusCode = response.statusCode;
						reject(error);
					});
					response.on('error', reject);
					return;
				}

				if (!/^image\//i.test(response.headers['content-type'] || ''))
				{
					response.resume();
					reject(new Error('Event image response is not an image'));
					return;
				}

				const chunks = [];
				let bytesReceived = 0;
				response.on('data', (chunk) =>
				{
					bytesReceived += chunk.length;
					if (bytesReceived > MAX_EVENT_IMAGE_BYTES)
					{
						response.destroy(new Error('Event image exceeds the 5 MB limit'));
						return;
					}
					chunks.push(chunk);
				});
				response.on('end', () =>
				{
					if (bytesReceived === 0)
					{
						reject(new Error('Event image response was empty'));
						return;
					}
					resolve(Buffer.concat(chunks));
				});
				response.on('error', reject);
			});

			request.setTimeout(EVENT_IMAGE_TIMEOUT_MS, () =>
			{
				request.destroy(new Error('Event image request timed out'));
			});
			request.on('error', reject);
		});
	}

}

module.exports = CameraEventHubDevice;
