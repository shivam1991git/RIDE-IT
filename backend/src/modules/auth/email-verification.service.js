// Emails a link that proves the account owner can read that inbox.
// Booking is never blocked by it: operations sees who has not verified.
const { config } = require('../../config/env');
const { accountModel } = require('../accounts/account.model');
const { sendMail } = require('../notifications/mailer.service');
const { createEmailToken } = require('./auth.service');

const LINK_HOURS = 24;

async function sendVerificationEmail(account, role) {
    const { token, hash, expires } = createEmailToken(LINK_HOURS * 60);
    await accountModel(role).updateOne({ _id: account._id }, { $set: { emailVerifyHash: hash, emailVerifyExpires: expires } });
    // Not awaited: a slow or failing mail server must not delay or fail the sign-up.
    sendMail({
        to: account.email,
        subject: 'Confirm your RIDE-IT email',
        text: `Hi ${account.fullName},\n\nUse this link within ${LINK_HOURS} hours to confirm this is your email:\n${config.appUrl}/verify-email?token=${token}&role=${role}\n\nIf you did not create a RIDE-IT account, you can ignore this email.`,
    }).catch(error => console.error('Verification email failed:', error.message));
}

module.exports = { sendVerificationEmail };
