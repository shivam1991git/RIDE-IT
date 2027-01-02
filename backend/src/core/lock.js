// A short lock kept in MongoDB, for steps that read and then write and must not
// overlap (booking money, one customer's bookings). `_id` is always unique, so
// only one request can hold a key, even with several servers.
const crypto = require('crypto');
const mongoose = require('mongoose');
const { conflict } = require('./http');

const lockSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    owner: { type: String, required: true },
    expiresAt: { type: Date, required: true },
});
const Lock = mongoose.model('locks', lockSchema);

// A crashed server's lock frees itself after this long.
const HOLD_MS = 30 * 1000;
const WAIT_MS = 10 * 1000;
const RETRY_MS = 40;

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

async function acquire(key, owner) {
    const now = Date.now();
    try {
        // Creates the lock or takes over an expired one. If it is held, the
        // upsert tries to insert the same _id and fails as a duplicate.
        await Lock.updateOne({ _id: key, expiresAt: { $lte: new Date(now) } }, { $set: { owner, expiresAt: new Date(now + HOLD_MS) } }, { upsert: true });
        return true;
    } catch (error) {
        if (error.code === 11000) return false;
        throw error;
    }
}

/** Runs `work` while holding `key`. Not re-entrant: never nest the same key. */
async function withLock(key, work) {
    const owner = crypto.randomUUID();
    const giveUpAt = Date.now() + WAIT_MS;
    while (!(await acquire(key, owner))) {
        if (Date.now() > giveUpAt) throw conflict('Another change is still being saved. Please try again in a moment.', 'busy');
        await sleep(RETRY_MS + Math.random() * RETRY_MS);
    }
    try {
        return await work();
    } finally {
        // If this fails the lock expires by itself; the work is already done.
        await Lock.deleteOne({ _id: key, owner }).catch(error => console.error('Could not release lock', key, error.message));
    }
}

/** Holds several keys at once. Always taken in the same order, so two callers cannot block each other. */
async function withLocks(keys, work) {
    const [first, ...rest] = [...new Set(keys)].sort();
    return first ? withLock(first, () => withLocks(rest, work)) : work();
}

const moneyLock = bookingId => `money:${bookingId}`;
const customerLock = userId => `customer:${userId}`;

module.exports = { Lock, withLock, withLocks, moneyLock, customerLock };
