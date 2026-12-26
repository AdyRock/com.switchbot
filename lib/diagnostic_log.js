'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const zlib = require('zlib');

const CHUNK_BYTES = 16 * 1024;
const MAX_COMPRESSED_BYTES = 128 * 1024;
const MAX_ENTRY_CHARS = 60000;

class DiagnosticLog
{
	constructor()
	{
		this.chunks = [];
		this.chunkBytes = 0;
		this.pending = [];
		this.pendingBytes = 0;
	}

	append(entry)
	{
		const safeEntry = { ...entry };
		if (safeEntry.message.length > MAX_ENTRY_CHARS)
		{
			safeEntry.message = `${safeEntry.message.slice(0, MAX_ENTRY_CHARS)}\n[Entry truncated]`;
		}
		if (safeEntry.detail && safeEntry.detail.length > MAX_ENTRY_CHARS)
		{
			safeEntry.detail = `${safeEntry.detail.slice(0, MAX_ENTRY_CHARS)}\n[Detail truncated]`;
		}
		const line = `${JSON.stringify(safeEntry)}\n`;
		const bytes = Buffer.byteLength(line);
		if (this.pendingBytes && this.pendingBytes + bytes > CHUNK_BYTES)
		{
			this.flush();
		}
		this.pending.push(line);
		this.pendingBytes += bytes;
		if (this.pendingBytes >= CHUNK_BYTES)
		{
			this.flush();
		}
	}

	flush()
	{
		if (!this.pendingBytes)
		{
			return;
		}
		let chunk = zlib.gzipSync(this.pending.join(''));
		if (chunk.length > MAX_COMPRESSED_BYTES)
		{
			const entry = JSON.parse(this.pending[0]);
			entry.message = '[Entry omitted: exceeds diagnostic log capacity]';
			entry.detail = '';
			chunk = zlib.gzipSync(`${JSON.stringify(entry)}\n`);
		}
		this.pending = [];
		this.pendingBytes = 0;
		this.chunks.push(chunk);
		this.chunkBytes += chunk.length;
		while (this.chunkBytes > MAX_COMPRESSED_BYTES)
		{
			this.chunkBytes -= this.chunks.shift().length;
		}
	}

	getEntries()
	{
		const entries = [];
		for (const chunk of this.chunks)
		{
			const lines = zlib.gunzipSync(chunk).toString('utf8').split('\n');
			for (const line of lines)
			{
				if (line) entries.push(JSON.parse(line));
			}
		}
		for (const line of this.pending)
		{
			entries.push(JSON.parse(line));
		}
		return entries;
	}
}

DiagnosticLog.transactionContext = new AsyncLocalStorage();

module.exports = DiagnosticLog;
