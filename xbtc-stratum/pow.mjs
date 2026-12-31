// pow.mjs — faithful JS port of the gateway's datum_pow.c (XBTC Blake2b header-v2 PoW).
// Verified bit-for-bit against a real mined block (see self-test at bottom).
import { blake2b } from 'blakejs'
import crypto from 'node:crypto'

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest()
// Blake2b-256 (32-byte digest length, matches libsodium crypto_generichash_blake2b outlen=32)
export function blake2b256(input) { return Buffer.from(blake2b(input, undefined, 32)) }

function pkU32le(buf, off, val) { buf[off] = val & 0xff; buf[off + 1] = (val >>> 8) & 0xff; buf[off + 2] = (val >>> 16) & 0xff; buf[off + 3] = (val >>> 24) & 0xff }
function pkU16le(buf, off, val) { buf[off] = val & 0xff; buf[off + 1] = (val >>> 8) & 0xff }
function reverse32(inBuf) { const out = Buffer.alloc(32); for (let i = 0; i < 32; i++) out[i] = inBuf[31 - i]; return out }

// SHA256 tagged hash: sha256( sha256(tag) || sha256(tag) || data )
function sha256Tagged(tag, data) {
  const th = sha256(Buffer.from(tag, 'utf8'))
  const h = crypto.createHash('sha256'); h.update(th); h.update(th); if (data && data.length) h.update(data); return h.digest()
}

const xorKeyIsNull = (xk) => xk.every((b) => b === 0)
function xorKeyHash(xk) { return sha256Tagged('Bitcoin block hash PoW XOR key', xk.subarray(0, 16)) }
function xorKeyMask(xk, clearBits) {
  const mask = Buffer.alloc(32)
  if (xorKeyIsNull(xk)) return mask
  sha256Tagged('Bitcoin block hash PoW XOR mask', xk.subarray(0, 16)).copy(mask)
  const clearBytes = (clearBits / 8) | 0, rem = clearBits % 8
  for (let i = 0; i < clearBytes && i < 32; i++) mask[i] = 0
  if (clearBytes < 32) mask[clearBytes] &= (0xff >> rem)
  return mask
}

// sia_coinb1: 3 zero bytes + commitment(32) + 4 zero bytes = 39 bytes
function siaCoinb1(commitment) { const out = Buffer.alloc(39); commitment.copy(out, 3); return out }
// sia_prevhash: reverse(prevhash) -> tagged sha256 -> zero first 6 bytes
function siaPrevhash(prevhash) { const ordered = reverse32(prevhash); const out = Buffer.from(sha256Tagged('Bitcoin prevblock header, hashed', ordered)); out.fill(0, 0, 6); return out }

// work header (80 bytes): sia_prevhash(32) + nonce(8) + ntime(8) + root(32)
export function buildWorkHeader(prevhash, nonce8, ntime8, root) {
  const work = Buffer.alloc(80)
  siaPrevhash(prevhash).copy(work, 0); nonce8.copy(work, 32); ntime8.copy(work, 40); root.copy(work, 48)
  return work
}

// work header from an ALREADY-sia prevhash (stratum notify prevhash is pre-transformed:
// its first 6 bytes are zero). Do NOT re-apply siaPrevhash here.
export function buildWorkFromSiaPrev(siaPrev32, nonce8, ntime8, root) {
  const work = Buffer.alloc(80)
  siaPrev32.copy(work, 0); nonce8.copy(work, 32); ntime8.copy(work, 40); root.copy(work, 48)
  return work
}

// H1 (119B) tagged -> h1_hash; H2 (96B: h1_hash + zeros + rhs) tagged -> commitment
function headerCommitment({ version, prevhash, height, merkle, timeOnWire, nbits, txcount, flags, clearBits, xorKey, rhs }) {
  const h1 = Buffer.alloc(119); let o = 0
  pkU32le(h1, o, (version | 0x80000000) >>> 0); o += 4
  reverse32(prevhash).copy(h1, o); o += 32
  pkU32le(h1, o, height); o += 4
  merkle.copy(h1, o); o += 32
  pkU32le(h1, o, timeOnWire); o += 4
  h1[o++] = 0
  pkU32le(h1, o, nbits); o += 4
  pkU32le(h1, o, txcount); o += 4
  h1[o++] = flags
  h1[o++] = clearBits
  xorKeyHash(xorKey).copy(h1, o); o += 32
  if (o !== 119) throw new Error('H1 size ' + o)
  const h1hash = sha256Tagged('Bitcoin block header 1', h1)
  const h2 = Buffer.alloc(96); h1hash.copy(h2, 0); rhs.copy(h2, 64)
  return Buffer.from(sha256Tagged('Merge-mining hook', h2))
}

// work root: leaf[52] = 0x00 + sia_coinb1(39) + extranonce(12) -> blake2b256
export function workRoot(commitment, extranonce12) {
  const leaf = Buffer.alloc(52); leaf[0] = 0; siaCoinb1(commitment).copy(leaf, 1); extranonce12.copy(leaf, 40)
  return blake2b256(leaf)
}

// pow hash (little-endian, display order): blake2b256(work[80]) xor mask, reversed
export function powHashLe(work, xorKey, clearBits) {
  const h = blake2b256(work.subarray(0, 80)); const mask = xorKeyMask(xorKey, clearBits); const out = Buffer.alloc(32)
  for (let i = 0; i < 32; i++) out[31 - i] = h[i] ^ mask[i]
  return out
}

// Share difficulty from a work header (Bitcoin pdiff convention; calibrate constant if needed).
const DIFF1 = 0x00000000FFFF0000000000000000000000000000000000000000000000000000n
export function shareDiffFromWork(work, xorKey, clearBits) {
  const le = powHashLe(work, xorKey, clearBits)
  const be = Buffer.alloc(32); for (let i = 0; i < 32; i++) be[i] = le[31 - i]
  const hashInt = BigInt('0x' + be.toString('hex'))
  if (hashInt === 0n) return 0
  return Number(DIFF1) / Number(hashInt)
}

// Compute the block hash (display big-endian hex) from full header fields.
export function computeBlockHash(f) {
  const commitment = headerCommitment(f)
  const root = workRoot(commitment, f.extranonce)
  const work = buildWorkHeader(f.prevhash, f.nonce, f.ntime, root)
  const le = powHashLe(work, f.xorKey, f.clearBits)
  return reverse32(le).toString('hex')  // display (big-endian) block-hash order
}

// Parse a raw 164-byte header-v2 into fields (inverse of datum_blake2b_serialize_block_header)
export function parseHeader(hex) {
  const h = Buffer.from(hex, 'hex')
  const version = (h.readUInt32LE(0) & ~0x80000000) >>> 0
  const prevhash = h.subarray(4, 36)
  const merkle = h.subarray(36, 68)
  const timeOnWire = h.readUInt32LE(68)
  const nbits = h.readUInt32LE(72)
  const nonce = Buffer.from(h.subarray(76, 84))
  const ntime = Buffer.alloc(8); h.copy(ntime, 0, 104, 108); h.copy(ntime, 4, 84, 88) // ntime[0:4]=hdr104, [4:8]=hdr84
  const extranonce = Buffer.from(h.subarray(92, 104))
  const txcount = h.readUInt16LE(108)
  const flags = h[110]; const clearBits = h[111]
  const xorKey = Buffer.from(h.subarray(112, 128))
  const height = h.readUInt32LE(128)
  const rhs = Buffer.from(h.subarray(132, 164))
  return { version, prevhash, merkle, timeOnWire, nbits, nonce, ntime, extranonce, txcount, flags, clearBits, xorKey, height, rhs }
}

// ── self-test against a real mined block (23838) ──
if (process.argv[1] && process.argv[1].endsWith('pow.mjs')) {
  const RAW = '040000a0f36424337a373c042fd3d6c978c1deb09cf5665ef7201ec62e00000000000000e2850ed7f56bcf0e331dc7efd60c34afc24a07ce120188ee6eb159363c78600d6cd0366b8c447319b25ec064b95d5e0d6cd0366b00000000b1ccf00d02000000000000000000000001000000000000000000000000000000000000001e5d00000000000000000000000000000000000000000000000000000000000000000000'
  const EXPECT = '00000000000000203cbbfd80fba21d930b9bcbd85c3a294fe65db978dc0b382c'
  const f = parseHeader(RAW)
  console.log('parsed: height', f.height, 'ver', f.version.toString(16), 'nonce', f.nonce.toString('hex'), 'xorKeyNull', f.xorKey.every(b => b === 0), 'txcount', f.txcount)
  const got = computeBlockHash(f)
  console.log('computed hash:', got)
  console.log('expected hash:', EXPECT)
  console.log(got === EXPECT ? '✅ BIT-PERFECT — PoW port verified against on-chain block' : '❌ MISMATCH')
}
