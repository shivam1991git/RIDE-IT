// Older versions of this public repository printed one password for every demo
// account. It can never be private again, so only its hash is kept here, to
// recognise and refuse it. Demo accounts get their passwords from backend/.env.
const crypto = require('crypto');

const LEAKED_SHA256 = '2ac4757802ddfa9540f285b04d7ba282b55f206b9a4700c11010ebc410cdb4ab';

const isLeakedPassword = password => crypto.createHash('sha256').update(String(password)).digest('hex') === LEAKED_SHA256;

module.exports = { isLeakedPassword };
