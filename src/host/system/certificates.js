'use strict';

// 纯 Node.js X.509v3 自签 CA 与本地服务器证书生成器（零 openssl CLI 依赖，macOS/Windows 通用）。

const crypto = require('node:crypto');

const OID_SHA256_RSA = [1, 2, 840, 113549, 1, 1, 11];
const OID_CN = [2, 5, 4, 3];
const OID_O = [2, 5, 4, 10];
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19];
const OID_KEY_USAGE = [2, 5, 29, 15];
const OID_EXT_KEY_USAGE = [2, 5, 29, 37];
const OID_SERVER_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 1];
const OID_SAN = [2, 5, 29, 17];
const OID_CRL_NUMBER = [2, 5, 29, 20];
const OID_CRL_DP = [2, 5, 29, 31];
const OID_SKI = [2, 5, 29, 14];
const OID_AKI = [2, 5, 29, 35];

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

const seq = (...items) => derTag(0x30, items);
const set = (...items) => derTag(0x31, items);
const octet = (buf) => derTag(0x04, buf);
const bitString = (buf, unusedBits = 0) => derTag(0x03, [Buffer.from([unusedBits]), buf]);
const bool = (val) => derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
const explicit = (n, inner) => derTag(0xa0 | n, inner);
const implicit = (n, buf) => derTag(0x80 | n, buf);
const derNull = () => Buffer.from([0x05, 0x00]);
const utf8 = (s) => derTag(0x0c, Buffer.from(s, 'utf8'));

function integer(input) {
  let buf = Buffer.isBuffer(input) ? input : Buffer.from([input]);
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i += 1;
  buf = buf.subarray(i);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function oid(parts) {
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const tmp = [val & 0x7f];
    while ((val >>>= 7) > 0) tmp.unshift((val & 0x7f) | 0x80);
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const base = pad(date.getUTCMonth() + 1) + pad(date.getUTCDate())
    + pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + 'Z';
  if (y >= 1950 && y <= 2049) return derTag(0x17, Buffer.from(String(y).slice(2) + base, 'ascii'));
  return derTag(0x18, Buffer.from(String(y) + base, 'ascii'));
}

function nameSeq({cn, o}) {
  const rdns = [];
  if (cn) rdns.push(set(seq(oid(OID_CN), utf8(cn))));
  if (o) rdns.push(set(seq(oid(OID_O), utf8(o))));
  return seq(...rdns);
}

function ext(extOid, critical, valueDer) {
  return critical
    ? seq(oid(extOid), bool(true), octet(valueDer))
    : seq(oid(extOid), octet(valueDer));
}

function keyUsageBits(bits) {
  // ASN.1 BIT STRING: bit 0 is MSB (0x80).
  let byte = 0;
  for (const bit of bits) byte |= (0x80 >> bit);
  let unused = 0;
  while (unused < 7 && (byte & (1 << unused)) === 0) unused += 1;
  return bitString(Buffer.from([byte]), unused);
}

function sanExt(dnsNames, ipAddrs) {
  const items = [];
  for (const host of dnsNames) items.push(implicit(2, Buffer.from(host, 'ascii')));
  for (const ip of ipAddrs) {
    if (ip === '::1') {
      const v6 = Buffer.alloc(16);
      v6[15] = 1;
      items.push(implicit(7, v6));
    } else {
      const parts = ip.split('.').map(Number);
      if (parts.length === 4) items.push(implicit(7, Buffer.from(parts)));
    }
  }
  return ext(OID_SAN, false, seq(...items));
}

function crlDpExt(crlUrls) {
  const points = crlUrls.map((url) => seq(explicit(0, explicit(0, implicit(6, Buffer.from(url, 'ascii'))))));
  return ext(OID_CRL_DP, false, seq(...points));
}

function certHasCrlUrl(certPem, url) {
  if (!url) return true;
  try {
    return new crypto.X509Certificate(certPem).raw.includes(Buffer.from(url, 'ascii'));
  } catch { return false; }
}

function readTlv(buf, offset) {
  const tag = buf[offset];
  let len = buf[offset + 1];
  let valueStart = offset + 2;
  if (len & 0x80) {
    const count = len & 0x7f;
    len = 0;
    for (let i = 0; i < count; i += 1) len = (len << 8) | buf[valueStart + i];
    valueStart += count;
  }
  const end = valueStart + len;
  return {tag, raw: buf.subarray(offset, end), value: buf.subarray(valueStart, end), valueStart, end};
}

function derElements(buf) {
  const outer = readTlv(buf, 0);
  const items = [];
  let pos = outer.valueStart;
  while (pos < outer.end) {
    const child = readTlv(buf, pos);
    items.push(child);
    pos = child.end;
  }
  return items;
}

function spkiHash(publicKeyDer) {
  // RFC 5280 §4.2.1.2 Method 1: SHA-1 of subjectPublicKey BIT STRING value (excluding unused-bits byte).
  const keyBits = derElements(publicKeyDer)[1].value.subarray(1);
  return crypto.createHash('sha1').update(keyBits).digest();
}

function extractSubjectDer(x509) {
  const tbs = derElements(x509.raw)[0];
  const fields = derElements(tbs.raw);
  const subjectIndex = fields[0].tag === 0xa0 ? 5 : 4;
  return fields[subjectIndex].raw;
}

function toPem(label, der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return '-----BEGIN ' + label + '-----\n' + b64 + '\n-----END ' + label + '-----\n';
}

function signCertificate({subject, issuer, issuerDer, publicKeyDer, issuerPrivateKey, days, extensions}) {
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const now = new Date(Date.now() - 5 * 60 * 1000);
  const until = new Date(Date.now() + days * 24 * 3600 * 1000);
  const sigAlg = seq(oid(OID_SHA256_RSA), derNull());
  const tbs = seq(
    explicit(0, integer(2)), // v3
    integer(serial),
    sigAlg,
    issuerDer || nameSeq(issuer),
    seq(derTime(now), derTime(until)),
    nameSeq(subject),
    publicKeyDer,
    explicit(3, seq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, issuerPrivateKey);
  return toPem('CERTIFICATE', seq(tbs, sigAlg, bitString(signature, 0)));
}

function generateLocalCA({cn = 'dj-music-bridge-local-ca', o = 'local', days = 3650} = {}) {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
  const pubDer = publicKey.export({type: 'spki', format: 'der'});
  const ski = spkiHash(pubDer);
  const certPem = signCertificate({
    subject: {cn, o},
    issuer: {cn, o},
    publicKeyDer: pubDer,
    issuerPrivateKey: privateKey,
    days,
    extensions: [
      ext(OID_BASIC_CONSTRAINTS, true, seq(bool(true))),
      ext(OID_KEY_USAGE, true, keyUsageBits([5, 6])), // keyCertSign, cRLSign
      ext(OID_SKI, false, octet(ski)),
    ],
  });
  const keyPem = privateKey.export({type: 'pkcs8', format: 'pem'});
  return {certPem, keyPem};
}

function generateServerCert({
  caCertPem,
  caKeyPem,
  cn = 'localhost',
  o = 'local',
  dnsNames = ['localhost'],
  ipAddrs = ['127.0.0.1', '::1'],
  crlUrls = [],
  days = 397,
} = {}) {
  const caCert = new crypto.X509Certificate(caCertPem);
  const caPubDer = caCert.publicKey.export({type: 'spki', format: 'der'});
  const caKey = crypto.createPrivateKey(caKeyPem);
  const {publicKey, privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
  const pubDer = publicKey.export({type: 'spki', format: 'der'});
  const ski = spkiHash(pubDer);
  const aki = spkiHash(caPubDer);
  const urls = Array.isArray(crlUrls) ? crlUrls.filter((u) => typeof u === 'string' && u.trim()) : [];
  const extensions = [
    ext(OID_BASIC_CONSTRAINTS, false, seq()),
    ext(OID_KEY_USAGE, true, keyUsageBits([0, 2])), // digitalSignature, keyEncipherment
    ext(OID_EXT_KEY_USAGE, false, seq(oid(OID_SERVER_AUTH))),
    sanExt(dnsNames, ipAddrs),
    ...(urls.length ? [crlDpExt(urls)] : []),
    ext(OID_SKI, false, octet(ski)),
    ext(OID_AKI, false, seq(implicit(0, aki))),
  ];
  const certPem = signCertificate({
    subject: {cn, o},
    issuerDer: extractSubjectDer(caCert),
    publicKeyDer: pubDer,
    issuerPrivateKey: caKey,
    days,
    extensions,
  });
  const keyPem = privateKey.export({type: 'pkcs8', format: 'pem'});
  return {certPem, keyPem};
}

function generateCRL({caCertPem, caKeyPem, days = 3650, crlNumber = 1} = {}) {
  const caCert = new crypto.X509Certificate(caCertPem);
  const caPubDer = caCert.publicKey.export({type: 'spki', format: 'der'});
  const caKey = crypto.createPrivateKey(caKeyPem);
  const aki = spkiHash(caPubDer);
  const now = new Date(Date.now() - 5 * 60 * 1000);
  const nextUpdate = new Date(Date.now() + days * 24 * 3600 * 1000);
  const sigAlg = seq(oid(OID_SHA256_RSA), derNull());
  const tbs = seq(
    integer(1), // X.509 CRL v2
    sigAlg,
    extractSubjectDer(caCert),
    derTime(now),
    derTime(nextUpdate),
    explicit(0, seq(
      ext(OID_AKI, false, seq(implicit(0, aki))),
      ext(OID_CRL_NUMBER, false, integer(crlNumber)),
    )),
  );
  const signature = crypto.sign('sha256', tbs, caKey);
  const crlDer = seq(tbs, sigAlg, bitString(signature, 0));
  return {crlDer, crlPem: toPem('X509 CRL', crlDer)};
}

module.exports = {generateLocalCA, generateServerCert, generateCRL, certHasCrlUrl};
