'use strict';

const { createCipheriv, createDecipheriv, timingSafeEqual } = require('crypto');

const SESSION_REQUEST = Buffer.from('570000000f2103', 'hex');
const SESSION_STATUS_OK = [0x01, 0x06, 0x0e];

class SwitchBotEncryptionError extends Error {}

function validateKey(keyId, encryptionKey)
{
	if (!/^[0-9a-f]{2}$/i.test(keyId || ''))
	{
		throw new SwitchBotEncryptionError('Invalid SwitchBot communication key ID');
	}
	if (!/^[0-9a-f]{32}$/i.test(encryptionKey || ''))
	{
		throw new SwitchBotEncryptionError('Invalid SwitchBot communication key');
	}

	return {
		keyId: Number.parseInt(keyId, 16),
		key: Buffer.from(encryptionKey, 'hex'),
	};
}

function buildSessionRequest(keyId)
{
	const { keyId: normalizedKeyId } = validateKey(keyId, '0'.repeat(32));
	return Buffer.concat([SESSION_REQUEST, Buffer.from([normalizedKeyId])]);
}

function parseSessionReply(reply)
{
	if (!Buffer.isBuffer(reply) || (reply[0] !== 0x01) || (reply.length < 20))
	{
		const hex = Buffer.isBuffer(reply) ? reply.toString('hex') : '';
		throw new SwitchBotEncryptionError(`SwitchBot rejected the encryption session${hex ? ` (${hex})` : ''}`);
	}

	const modeByte = reply[2];
	let mode = null;
	if (modeByte === 0)
	{
		mode = 'ctr';
	}
	else if (modeByte === 1)
	{
		mode = 'gcm';
	}
	else
	{
		throw new SwitchBotEncryptionError(`Unsupported SwitchBot encryption mode ${modeByte}`);
	}

	const iv = mode === 'gcm' ? reply.subarray(4, -4) : reply.subarray(4);
	const expectedLength = mode === 'gcm' ? 12 : 16;
	if (iv.length !== expectedLength)
	{
		throw new SwitchBotEncryptionError(`Invalid SwitchBot ${mode.toUpperCase()} IV length ${iv.length}`);
	}

	return { mode, iv: Buffer.from(iv) };
}

function encryptCommand(key, session, command)
{
	if (!Buffer.isBuffer(command) || (command.length < 2) || (command[0] !== 0x57))
	{
		throw new SwitchBotEncryptionError('Invalid SwitchBot BLE command');
	}

	const payload = command.subarray(1);
	if (session.mode === 'gcm')
	{
		const cipher = createCipheriv('aes-128-gcm', key, session.iv);
		const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
		return {
			header: cipher.getAuthTag().subarray(0, 2),
			ciphertext,
		};
	}

	const cipher = createCipheriv('aes-128-ctr', key, session.iv);
	return {
		header: session.iv.subarray(0, 2),
		ciphertext: Buffer.concat([cipher.update(payload), cipher.final()]),
	};
}

function buildEncryptedCommand(keyId, encryptionKey, session, command)
{
	const validated = validateKey(keyId, encryptionKey);
	const encrypted = encryptCommand(validated.key, session, command);
	return Buffer.concat([
		Buffer.from([0x57, validated.keyId]),
		encrypted.header,
		encrypted.ciphertext,
	]);
}

function getResponseStatus(reply)
{
	if (!Buffer.isBuffer(reply) || (reply.length < 1))
	{
		return null;
	}
	return reply[0];
}

function isAcceptedResponse(reply)
{
	return SESSION_STATUS_OK.includes(getResponseStatus(reply));
}

function verifyResponseAuthentication(encryptionKey, session, reply)
{
	const { key } = validateKey('00', encryptionKey);
	if (session.mode !== 'gcm' || !Buffer.isBuffer(session.iv) || session.iv.length !== 12)
	{
		throw new SwitchBotEncryptionError('Response authentication requires a GCM session with a 12-byte IV');
	}
	if (!Buffer.isBuffer(reply) || reply.length < 4)
	{
		throw new SwitchBotEncryptionError('Missing SwitchBot response authentication tag');
	}

	const ciphertext = reply.subarray(4);
	// GCM's payload counter starts at IV || 2. Keep plaintext internal until its tag is checked.
	const counter = Buffer.concat([session.iv, Buffer.from([0, 0, 0, 2])]);
	const decipher = createDecipheriv('aes-128-ctr', key, counter);
	const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	const cipher = createCipheriv('aes-128-gcm', key, session.iv);
	cipher.update(plaintext);
	cipher.final();
	const expectedTag = cipher.getAuthTag().subarray(0, 2);
	if (!timingSafeEqual(expectedTag, reply.subarray(2, 4)))
	{
		throw new SwitchBotEncryptionError('SwitchBot response authentication failed');
	}
}

function advanceSession(session)
{
	if (session.mode !== 'gcm')
	{
		return;
	}

	const next = BigInt(`0x${session.iv.toString('hex')}`) + 1n;
	const hex = next.toString(16).padStart(session.iv.length * 2, '0').slice(-(session.iv.length * 2));
	session.iv = Buffer.from(hex, 'hex');
}

module.exports = {
	advanceSession,
	buildEncryptedCommand,
	buildSessionRequest,
	isAcceptedResponse,
	parseSessionReply,
	validateKey,
	verifyResponseAuthentication,
};
