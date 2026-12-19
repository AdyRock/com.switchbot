'use strict';

function normalizeLockState(value)
{
	const state = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (state === 'lock') return 'locked';
	if (state === 'unlock') return 'unlocked';
	return state;
}

function toDoorOpenState(value)
{
	const state = typeof value === 'string' ? value.trim().toLowerCase() : '';
	if (state === 'open' || state === 'opened') return true;
	if (state === 'close' || state === 'closed') return false;
	return null;
}

module.exports = { normalizeLockState, toDoorOpenState };
