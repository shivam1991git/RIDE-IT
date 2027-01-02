// Finds accounts that still use the old public demo password and gives them a private one.
// Needs that old password in DEMO_PASSWORD to recognise it.
//   npm run secure-demo                    -> report only, writes nothing
//   npm run secure-demo -- --apply         -> new password for the admins found
//   npm run secure-demo -- --apply --all   -> also customers and chauffeurs
// The new password is read from NEW_PASSWORD (at least 12 characters). It also
// signs these accounts out everywhere.
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { config, assertConfig } = require('../src/config/env');
const { connectDB } = require('../src/config/database');
const { accountModel } = require('../src/modules/accounts/account.model');
const { hashPassword } = require('../src/modules/auth/auth.service');
const { isLeakedPassword } = require('../src/core/leaked-password');

const { DEMO_PASSWORD = '' } = process.env;

const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all');

const usesDemoPassword = ({ password = '' }) => (password.startsWith('$2') ? bcrypt.compare(DEMO_PASSWORD, password) : password === DEMO_PASSWORD);

async function main() {
    assertConfig();
    if (!isLeakedPassword(DEMO_PASSWORD)) throw new Error('Set DEMO_PASSWORD to the old public demo password, so accounts that use it can be found');
    const next = process.env.NEW_PASSWORD || '';
    if (APPLY && (isLeakedPassword(next) || next.length < 12 || next.length > 72 || !/[A-Za-z]/.test(next) || !/\d/.test(next))) {
        throw new Error('Set NEW_PASSWORD: 12 to 72 characters with a letter and a number');
    }
    await connectDB();
    console.log(`${APPLY ? 'APPLYING' : 'REPORT ONLY'} on database "${config.mongoDbName}"\n`);
    for (const role of ['admin', 'driver', 'customer']) {
        const Model = accountModel(role);
        const accounts = await Model.find().select('username password').lean();
        // Every admin is listed, so one that somebody else added is noticed.
        if (role === 'admin') console.log(`admin accounts: ${accounts.map(account => account.username).join(', ') || 'none'}`);
        const found = [];
        for (const account of accounts) if (await usesDemoPassword(account)) found.push(account);
        const change = APPLY && found.length > 0 && (role === 'admin' || ALL);
        if (change) {
            await Model.updateMany({ _id: { $in: found.map(account => account._id) } }, { $set: { password: await hashPassword(next) }, $inc: { tokenVersion: 1 } });
        }
        console.log(`${role}s with the public demo password: ${found.map(account => account.username).join(', ') || 'none'}${change ? '  -> changed' : ''}`);
    }
    if (!APPLY) console.log('\nNothing was written. Set NEW_PASSWORD and add --apply to change them.');
}

main()
    .catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
