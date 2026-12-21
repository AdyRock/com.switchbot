'use strict';

// Run with: node test/switchbot-ble-encryption.js
const assert = require('assert').strict;
const { createDecipheriv } = require('crypto');
const {
	advanceSession,
	buildEncryptedCommand,
	buildSessionRequest,
	isAcceptedResponse,
	parseSessionReply,
	validateKey,
	verifyResponseAuthentication,
} = require('../lib/switchbot_ble_encryption');

const keyId = '3a';
const encryptionKey = '00112233445566778899aabbccddeeff';
const command = Buffer.from([0x57, 0x0f, 0x45, 0x01, 0x05, 0xff, 0x32]);

assert.equal(buildSessionRequest(keyId).toString('hex'), '570000000f21033a');
assert.throws(() => validateKey('x', encryptionKey), /key ID/);
assert.throws(() => validateKey(keyId, '00'), /communication key/);

const ctrIv = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const ctrReply = Buffer.concat([Buffer.from([0x01, 0x00, 0x00, 0x00]), ctrIv]);
const ctrSession = parseSessionReply(ctrReply);
assert.equal(ctrSession.mode, 'ctr');
const ctrFrame = buildEncryptedCommand(keyId, encryptionKey, ctrSession, command);
assert.equal(ctrFrame.subarray(0, 2).toString('hex'), '573a');
assert.equal(ctrFrame.subarray(2, 4).toString('hex'), ctrIv.subarray(0, 2).toString('hex'));
const ctrDecipher = createDecipheriv('aes-128-ctr', Buffer.from(encryptionKey, 'hex'), ctrIv);
assert.deepEqual(
	Buffer.concat([ctrDecipher.update(ctrFrame.subarray(4)), ctrDecipher.final()]),
	command.subarray(1),
);

const gcmIv = Buffer.from('000102030405060708090a0b', 'hex');
const gcmReply = Buffer.concat([
	Buffer.from([0x01, 0x00, 0x01, 0x00]),
	gcmIv,
	Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]),
]);
const gcmSession = parseSessionReply(gcmReply);
assert.equal(gcmSession.mode, 'gcm');
const gcmFrame = buildEncryptedCommand(keyId, encryptionKey, gcmSession, command);
const gcmDecipher = createDecipheriv('aes-128-gcm', Buffer.from(encryptionKey, 'hex'), gcmIv);
gcmDecipher.setAuthTag(Buffer.alloc(16));
assert.deepEqual(gcmDecipher.update(gcmFrame.subarray(4)), command.subarray(1));
advanceSession(gcmSession);
assert.equal(gcmSession.iv.toString('hex'), '000102030405060708090a0c');

assert.equal(isAcceptedResponse(Buffer.from([0x01, 0xaa, 0xbb, 0xcc])), true);
assert.equal(isAcceptedResponse(Buffer.from([0x06, 0xaa, 0xbb, 0xcc])), true);
assert.equal(isAcceptedResponse(Buffer.from([0x0e, 0xaa, 0xbb, 0xcc])), true);
assert.equal(isAcceptedResponse(Buffer.from([0x07, 0xaa, 0xbb, 0xcc])), false);
assert.throws(() => parseSessionReply(Buffer.from([0x00])), /rejected/);

const vendorKey = '11223344556677889900112233445566';
const vendorSession = { mode: 'gcm', iv: Buffer.from('112233445566778899001122', 'hex') };
const vendorCommand = Buffer.from('571234567890', 'hex');
assert.equal(buildEncryptedCommand('00', vendorKey, vendorSession, vendorCommand).toString('hex'), '57001bc914317ff1d1');
const vendorReply = Buffer.from('01001bc914317ff1d1', 'hex');
verifyResponseAuthentication(vendorKey, vendorSession, vendorReply);
for (const offset of [2, 3, 4, vendorReply.length - 1])
{
	const modified = Buffer.from(vendorReply);
	modified[offset] ^= 1;
	assert.throws(() => verifyResponseAuthentication(vendorKey, vendorSession, modified), /authentication failed/);
}
assert.throws(() => verifyResponseAuthentication(encryptionKey, vendorSession, vendorReply), /authentication failed/);
const wrongIvSession = { mode: 'gcm', iv: Buffer.from(vendorSession.iv) };
advanceSession(wrongIvSession);
assert.throws(() => verifyResponseAuthentication(vendorKey, wrongIvSession, vendorReply), /authentication failed/);
assert.throws(() => verifyResponseAuthentication(vendorKey, vendorSession, Buffer.from([1])), /Missing/);
assert.throws(() => verifyResponseAuthentication(vendorKey, ctrSession, vendorReply), /requires a GCM/);

process.stdout.write('PASS SwitchBot encrypted BLE session framing\n');
