const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

function isValidPasscode(passcode) {
  return typeof passcode === 'string' && /^\d{4,12}$/.test(passcode);
}

function isValidPasscodeRecord(record) {
  return !!record &&
    typeof record.salt === 'string' && /^[a-f0-9]{32}$/.test(record.salt) &&
    typeof record.hash === 'string' && /^[a-f0-9]{128}$/.test(record.hash);
}

async function createPasscodeRecord(passcode) {
  if (!isValidPasscode(passcode)) throw new TypeError('PIN must be 4 to 12 digits.');
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(passcode, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

async function verifyPasscode(passcode, record) {
  if (!isValidPasscode(passcode) || !isValidPasscodeRecord(record)) return false;
  const actual = await scrypt(passcode, Buffer.from(record.salt, 'hex'), 64);
  const expected = Buffer.from(record.hash, 'hex');
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = {
  createPasscodeRecord,
  isValidPasscode,
  isValidPasscodeRecord,
  verifyPasscode
};
