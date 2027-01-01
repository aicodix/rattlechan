// Rattlechan v0 records: parser and encoder, as specified in SPEC.md.
// Only needs blake2s.js, scsu.js and pictures.js. Signing and HYDRA stay outside:
// the parser takes an optional verify callback, the encoder takes
// signatures or a sign callback.

import { blake2s } from './blake2s.js';
import { decode as scsuDecode } from './scsu.js';
import { pictureInfo, webpSize } from './pictures.js';

export { webpSize };

// "Rattlechan-v0" followed by a zero byte
export const CONTEXT = Uint8Array.from('Rattlechan-v0\0', (c) => c.charCodeAt(0));

export const T = Object.freeze({
	END: 0x00,
	FROM_CALL: 0x01,
	FROM_NAME: 0x02,
	TO_KEY: 0x03,
	TO_CALL: 0x04,
	TO_NAME: 0x05,
	TO_GROUP_NAME: 0x06,
	TO_GROUP_KEY: 0x07,
	SIGNED: 0x20,
	KEYED: 0x21,
	BUNDLE: 0x22,
	TOPIC: 0x23,
	REPLY: 0x24,
	FRAGMENT: 0x25,
	REQUEST_POST: 0x26,
	REQUEST_ROOT: 0x27,
	REVOKE_RETIRED: 0x28,
	REVOKE_COMPROMISED: 0x29,
	TEMPERATURE: 0x88,
	HUMIDITY: 0x89,
	VOLTAGE: 0x8A,
	PRESSURE: 0x90,
	WIND: 0x91,
	ALTITUDE: 0x92,
	PICTURE_STICKER: 0x98,
	POSITION: 0xA8,
	MENTION: 0xB8,
	TEXT_UTF8: 0x40,
	TEXT_GB18030: 0x41,
	TEXT_TABLE: 0x42,
	TEXT_SCSU: 0x43,
	AUDIO: 0x50,
	PICTURE: 0x51,
	AVATAR: 0x52,
	VOICE_V1: 0x53,
	VOICE: 0x54,
	PICTURE_TEXT: 0x55,
	PICTURE_CAPTION: 0x56,
	MIME: 0xEF,
});

const NAMES = Object.fromEntries(Object.entries(T).map(([k, v]) => [v, k]));

// Text-SCSU holds at most 2^20 bytes (SPEC.md)
export const SCSU_MAX = 1 << 20;

// A Topic's subject and the text of From-Name, To-Name and To-Group-Name
// hold at most 254 bytes, so their length is always the single byte
// (SPEC.md)
export const SHORT_TEXT_MAX = 254;

// HYDRA blocks are at most 8192 bytes
export const FRAGMENT_MAX = 8192;

// CRYPTO signs at most 2^23 bytes: CONTEXT and the records of a Signed record
export const SIGNED_MAX = (1 << 23) - CONTEXT.length;

// Text-Table index byte, new entries are only ever appended
export const TEXT_TABLE = Object.freeze([
	'IBM866', 'ISO-8859-2', 'ISO-8859-3', 'ISO-8859-4',
	'ISO-8859-5', 'ISO-8859-6', 'ISO-8859-7', 'ISO-8859-8',
	'ISO-8859-10', 'ISO-8859-13', 'ISO-8859-14', 'ISO-8859-15',
	'ISO-8859-16', 'KOI8-R', 'KOI8-U', 'macintosh',
	'windows-874', 'windows-1250', 'windows-1251', 'windows-1252',
	'windows-1253', 'windows-1254', 'windows-1255', 'windows-1256',
	'windows-1257', 'windows-1258', 'x-mac-cyrillic', 'Big5',
	'EUC-JP', 'Shift_JIS', 'EUC-KR', 'UTF-16LE',
]);

// Type classes follow from the number alone
export const isPrefix = (t) => t >= 0x01 && t <= 0x1F;
export const isCore = (t) => t >= 0x20 && t <= 0x2F;
export const isOptional = (t) => t >= 0x30 && t <= 0xEF;
export const isMustUnderstand = (t) => t >= 0xF0 && t <= 0xFE;
export const isText = (t) => t >= 0x40 && t <= 0x4F;
const SENSORS = new Set([T.TEMPERATURE, T.HUMIDITY, T.VOLTAGE, T.PRESSURE, T.WIND, T.ALTITUDE]);
export const isSensor = (t) => SENSORS.has(t);

// Optional records of a fixed size carry no length: 0x80..0xBF in eight
// blocks of eight types, each block with one size, so a client skips the
// ones it doesn't know by their type alone
export const FIXED_SIZES = Object.freeze([1, 2, 4, 6, 8, 12, 16, 32]);
export const isFixedSize = (t) => t >= 0x80 && t <= 0xBF;
export const fixedSize = (t) => FIXED_SIZES[(t - 0x80) >> 3];
const isKnown = (t) => t in NAMES || isText(t);

// Malformed data drops the whole frame
export class MalformedError extends Error {
	constructor(message, offset) {
		super(offset === undefined ? message : `${message} at offset ${offset}`);
		this.name = 'MalformedError';
		this.offset = offset;
	}
}

// ---------------------------------------------------------------- bytes

export function concat(...chunks) {
	let n = 0;
	for (const c of chunks)
		n += c.length;
	const out = new Uint8Array(n);
	let pos = 0;
	for (const c of chunks) {
		out.set(c, pos);
		pos += c.length;
	}
	return out;
}

const u16 = (b, p) => b[p] | b[p + 1] << 8;
const i16 = (b, p) => u16(b, p) << 16 >> 16;
const u32 = (b, p) => (b[p] | b[p + 1] << 8 | b[p + 2] << 16 | b[p + 3] << 24) >>> 0;
const i32 = (b, p) => b[p] | b[p + 1] << 8 | b[p + 2] << 16 | b[p + 3] << 24;

function intBytes(n, size, min, max, what) {
	if (!Number.isInteger(n) || n < min || n > max)
		throw new RangeError(`${what} must be an integer in ${min}..${max}`);
	const out = new Uint8Array(size);
	for (let i = 0; i < size; ++i)
		out[i] = n / 2 ** (8 * i) & 255;
	return out;
}
const le16 = (n, what = 'value') => intBytes(n, 2, 0, 0xFFFF, what);
const le32 = (n, what = 'value') => intBytes(n, 4, 0, 0xFFFFFFFF, what);
function sintBytes(n, size, what) {
	const half = 2 ** (8 * size - 1);
	if (!Number.isInteger(n) || n < -half || n >= half)
		throw new RangeError(`${what} must be an integer in ${-half}..${half - 1}`);
	return intBytes(n < 0 ? n + 2 * half : n, size, 0, 2 * half - 1, what);
}
const sle16 = (n, what = 'value') => sintBytes(n, 2, what);
const sle32 = (n, what = 'value') => sintBytes(n, 4, what);

// Uint8Array or a plain array of bytes
function bytesOf(x, size, what) {
	if (Array.isArray(x) && x.every((b) => Number.isInteger(b) && b >= 0 && b < 256))
		x = Uint8Array.from(x);
	if (!(x instanceof Uint8Array) || (size !== undefined && x.length !== size))
		throw new RangeError(`${what} must be a Uint8Array${size === undefined ? '' : ` of ${size} bytes`}`);
	return x;
}

// ---------------------------------------------------------- call signs

// ROBUSTO base-40: 0 = space, 1 = unused, 2 = '-', 3 = '/', 4..13 = digits, 14..39 = A..Z
const ALPHABET = ' \u0000-/0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const MAX_CALL = 40 ** 9;

export function encodeCall(call) {
	if (typeof call !== 'string' || call.length < 1 || call.length > 9)
		throw new RangeError('call sign must be 1..9 characters');
	const s = call.toUpperCase();
	if (s[0] === ' ')
		throw new RangeError('call sign cannot start with a space');
	let v = 0;
	for (const c of s) {
		const d = ALPHABET.indexOf(c);
		if (d < 0 || d === 1)
			throw new RangeError(`invalid call sign character ${JSON.stringify(c)}`);
		v = v * 40 + d;
	}
	return intBytes(v, 6, 0, MAX_CALL - 1, 'call sign');
}

export function decodeCall(bytes, offset) {
	let v = 0;
	for (let i = 5; i >= 0; --i)
		v = v * 256 + bytes[i];
	if (v === 0)
		throw new MalformedError('empty call sign', offset);
	if (v >= MAX_CALL)
		throw new MalformedError('call sign value out of range', offset);
	let s = '';
	for (; v > 0; v = Math.floor(v / 40)) {
		const d = v % 40;
		if (d === 1)
			throw new MalformedError('call sign digit 1', offset);
		s = ALPHABET[d] + s;
	}
	return s;
}

// ------------------------------------------------------------ hashing

// Post ID: signed (signer key given) or unsigned (Keyed)
export function postId(postRecord, signerKey = null) {
	if (signerKey)
		return blake2s(concat(CONTEXT, [0x01], bytesOf(signerKey, 32, 'signer key'), postRecord));
	return blake2s(concat(CONTEXT, [0x00], postRecord));
}

// BLAKE2s-128 in keyed mode, output length 16 set in the parameter block
export function keyedTag(secret, records) {
	bytesOf(secret, 32, 'Keyed secret');
	return blake2s(concat(CONTEXT, [0x02], records), 16, secret);
}

// What a Signed record's signature covers
export const signingMessage = (records) => concat(CONTEXT, records);

export function verifyKeyed(node, secret) {
	const tag = keyedTag(secret, node.inner);
	let diff = 0;
	for (let i = 0; i < 16; ++i)
		diff |= tag[i] ^ node.tag[i];
	return diff === 0;
}

// ---------------------------------------------------------------- text

// Decode a text record to a string, or null if the encoding isn't supported.
// A U+FEFF is text here, not a byte order mark, so it stays: ignoreBOM for
// UTF-8 and UTF-16, the only encodings with one (and only there, since
// Node.js 22 then drops a leading 0xFF in windows-1252)
// here (0x44..0x4F are reserved).
export function decodeText(node) {
	try {
		switch (node.type) {
		case T.TEXT_SCSU:
			return node.string ?? scsuDecode(node.body);
		case T.TEXT_UTF8:
			return new TextDecoder('utf-8', { ignoreBOM: true }).decode(node.body);
		case T.TEXT_GB18030:
			return new TextDecoder('gb18030').decode(node.body);
		case T.TEXT_TABLE: {
			const name = TEXT_TABLE[node.body[0]];
			return name === undefined ? null : new TextDecoder(name, { ignoreBOM: name === 'UTF-16LE' }).decode(node.body.subarray(1));
		}
		}
	} catch {}
	return null;
}

// ------------------------------------------------------------- parsing

function readLength(buf, pos, end) {
	if (pos >= end)
		throw new MalformedError('missing length', pos);
	const b = buf[pos];
	if (b < 255)
		return [b, pos + 1];
	// long form: length = 255 + u24, so it can't encode anything below 255
	if (end - pos < 4)
		throw new MalformedError('truncated long length', pos);
	return [255 + (buf[pos + 1] | buf[pos + 2] << 8 | buf[pos + 3] << 16), pos + 4];
}

// Any record with a length; returns a node without type-specific fields
function readRecord(buf, pos, end) {
	const type = buf[pos];
	const [len, start] = readLength(buf, pos + 1, end);
	if (len > end - start)
		throw new MalformedError('length runs past its container', pos);
	return {
		type,
		name: NAMES[type] ?? (isText(type) ? 'TEXT' : null),
		offset: pos,
		end: start + len,
		raw: buf.subarray(pos, start + len),
		body: buf.subarray(start, start + len),
	};
}

const strictUTF8 = new TextDecoder('utf-8', { fatal: true });

// Fixed-size core records carry no length byte. Their size follows from
// the type, for Request-Root from its header. So do the fixed-size
// optional records, known or not.
const FIXED = new Set([T.REQUEST_POST, T.REQUEST_ROOT, T.REVOKE_RETIRED, T.REVOKE_COMPROMISED]);

function readFixed(buf, pos, end) {
	const type = buf[pos];
	let size = 0;
	if (isFixedSize(type))
		size = fixedSize(type);
	else if (type === T.REQUEST_POST)
		size = 32;
	else if (type === T.REQUEST_ROOT)
		size = end - pos < 3 ? 2 : 2 + (buf[pos + 2] & 0x80 ? 32 : 16);
	if (size > end - pos - 1)
		throw new MalformedError(`${NAMES[type] ?? `type 0x${hex2(type)}`} runs past its container`, pos);
	const stop = pos + 1 + size;
	return {
		type,
		name: NAMES[type] ?? null,
		offset: pos,
		end: stop,
		raw: buf.subarray(pos, stop),
		body: buf.subarray(pos + 1, stop),
	};
}

function checkTextRecord(node, opts) {
	if (node.type === T.TEXT_SCSU) {
		if (node.body.length > SCSU_MAX)
			throw new MalformedError('Text-SCSU longer than SCSU decodes', node.offset);
		node.string = scsuDecode(node.body);
		if (node.string === null)
			throw new MalformedError('invalid SCSU', node.offset);
	}
	if (node.type === T.TEXT_UTF8) {
		try {
			strictUTF8.decode(node.body);
		} catch {
			throw new MalformedError('invalid UTF-8', node.offset);
		}
	}
	if (node.type === T.TEXT_TABLE) {
		if (node.body.length < 1)
			throw new MalformedError('Text-Table without index byte', node.offset);
		node.table = node.body[0];
	}
}

function parsePrefix(buf, pos, end, opts) {
	const type = buf[pos];
	const node = { type, name: NAMES[type] ?? null, offset: pos };
	let next;
	switch (type) {
	case T.FROM_CALL:
	case T.TO_CALL:
		next = pos + 7;
		if (next > end)
			throw new MalformedError('truncated call sign', pos);
		node.handle = decodeCall(buf.subarray(pos + 1, next), pos);
		break;
	case T.TO_KEY:
	case T.TO_GROUP_KEY:
		next = pos + 33;
		if (next > end)
			throw new MalformedError('truncated key', pos);
		node.handle = buf.subarray(pos + 1, next);
		break;
	case T.FROM_NAME:
	case T.TO_NAME:
	case T.TO_GROUP_NAME: {
		if (pos + 1 >= end || !isText(buf[pos + 1]))
			throw new MalformedError('name handle is not a text record', pos);
		const text = readRecord(buf, pos + 1, end);
		if (text.body.length > SHORT_TEXT_MAX)
			throw new MalformedError(`${NAMES[type]} longer than ${SHORT_TEXT_MAX} bytes`, pos);
		checkTextRecord(text, opts);
		node.handle = text;
		next = text.end;
		break;
	}
	default:
		throw new MalformedError(`unknown prefix type 0x${hex2(type)}`, pos);
	}
	node.end = next;
	node.raw = buf.subarray(pos, next);
	return node;
}

const hex2 = (b) => b.toString(16).padStart(2, '0').toUpperCase();

// Value checks shared by bare records and post parts
function checkValue(node, opts) {
	const b = node.body, n = b.length, at = node.offset;
	const bad = (what) => { throw new MalformedError(what, at); };
	switch (node.type) {
	case T.MENTION:
		node.id = b;
		break;
	case T.POSITION:
		node.lat = i32(b, 0);
		node.lon = i32(b, 4);
		if (node.lat < -900000000 || node.lat > 900000000)
			bad('latitude out of range');
		if (node.lon < -1800000000 || node.lon > 1800000000)
			bad('longitude out of range');
		node.time = u32(b, 8);
		break;
	case T.TEMPERATURE:
		node.value = i16(b, 0);
		break;
	case T.HUMIDITY:
		node.value = u16(b, 0);
		if (node.value > 10000)
			bad('Humidity above 100 %');
		break;
	case T.PRESSURE:
		node.value = u32(b, 0);
		break;
	case T.ALTITUDE:
		node.value = i32(b, 0);
		break;
	case T.WIND:
		node.direction = u16(b, 0);
		node.speed = u16(b, 2);
		if (node.direction > 35999)
			bad('wind direction out of range');
		break;
	case T.VOLTAGE:
		node.value = u16(b, 0);
		break;
	case T.AUDIO:
		// a format it can't tell is shown to save, never malformed
		node.audio = audioInfo(b);
		break;
	case T.MIME:
		checkMime(node);
		break;
	case T.PICTURE_TEXT:
	case T.PICTURE_CAPTION: {
		// a few bytes, then a text record to the end
		const over = node.type === T.PICTURE_TEXT;
		const start = over ? 5 : 1, what = over ? 'Picture-Text' : 'Picture-Caption';
		if (n < start + 2 || !isText(b[start]))
			bad(`${what} without a text record`);
		let text;
		try {
			text = readRecord(b, start, n);
			checkTextRecord(text, opts);
		} catch {
			bad(`${what} with a malformed text`);
		}
		if (text.end !== n)
			bad(`${what} with more than a text record`);
		if (over && text.body.length > SHORT_TEXT_MAX)
			bad(`Picture-Text longer than ${SHORT_TEXT_MAX} bytes`);
		Object.assign(node, over ? { x: Math.min(254, b[0]), y: Math.min(254, b[1]), length: b[2], color: b[3] & 15, direction: TEXT_DIRECTIONS[b[3] >> 4 & 3] ?? 'horizontal', turn: b[4], text }
			: { place: CAPTION_PLACES[b[0] & 3], direction: TEXT_DIRECTIONS[b[0] >> 2 & 3] ?? 'horizontal', align: CAPTION_ALIGNS[b[0] >> 4 & 3] ?? 'start', text });
		break;
	}
	case T.PICTURE_STICKER:
		Object.assign(node, { x: b[0], y: b[1], shape: STICKER_SHAPES[b[2]] ?? 'circle', size: b[3] & 15, color: b[4] & 15, mirrored: !!(b[4] & 16), turn: b[5] });
		break;
	case T.AVATAR:
		// outside the limits it is ignored, never malformed
		node.ignored = avatarProblem(b);
		break;
	default:
		if (isText(node.type))
			checkTextRecord(node, opts);
	}
}

// Codec2's modes by the byte its .c2 header stores (CODEC2_MODE)
export const CODEC2_MODES = Object.freeze({ 0: '3200', 1: '2400', 2: '1600', 3: '1400', 4: '1300', 5: '1200', 8: '700C' });

// What an Audio record holds, by its first bytes (SPEC.md, Audio): a Codec2
// file (.c2: magic C0 DE C2, version, mode, flags, then the frames), of any
// version, or Opus in Ogg (a page starting "OggS" whose first packet is the
// OpusHead). null for anything else.
export function audioInfo(b) {
	if (b.length >= 7 && b[0] === 0xC0 && b[1] === 0xDE && b[2] === 0xC2)
		return { format: 'codec2', version: `${b[3]}.${b[4]}`, mode: b[5], name: CODEC2_MODES[b[5]] ?? `mode ${b[5]}`, frames: b.length - 7 };
	if (b.length >= 27 && b[0] === 0x4F && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53 && b[4] === 0) {
		const at = 27 + b[26];
		const head = [0x4F, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64];
		if (b.length >= at + 19 && head.every((c, i) => b[at + i] === c))
			return { format: 'opus', channels: b[at + 9], rate: (b[at + 12] | b[at + 13] << 8 | b[at + 14] << 16 | b[at + 15] << 24) >>> 0 };
	}
	return null;
}

// Avatars are PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO pictures or animations
// of 16K to 256K pixels (128x128 to 512x512), at most 2:1 either way, in at
// most 8 KiB (SPEC.md, Avatar)
export const AVATAR_MAX_BYTES = 8192;
export const AVATAR_MIN_PIXELS = 128 * 128;
export const AVATAR_MAX_PIXELS = 512 * 512;
export const AVATAR_MAX_RATIO = 2;

// which Avatar limit b breaks, or null if it is within them: { limit:
// 'format' }, { limit: 'bytes', bytes }, { limit: 'pixels', width,
// height } or { limit: 'ratio', width, height }, for clients to say in
// their language
export function avatarCheck(b) {
	const size = pictureInfo(b);
	if (!size)
		return { limit: 'format' };
	if (b.length > AVATAR_MAX_BYTES)
		return { limit: 'bytes', bytes: b.length };
	const { width, height } = size;
	if (width * height < AVATAR_MIN_PIXELS || width * height > AVATAR_MAX_PIXELS)
		return { limit: 'pixels', width, height };
	if (Math.max(width, height) > AVATAR_MAX_RATIO * Math.min(width, height))
		return { limit: 'ratio', width, height };
	return null;
}

// why an avatar is ignored, in English, or null if it is within the limits
export function avatarProblem(b) {
	const c = avatarCheck(b);
	if (!c)
		return null;
	const { width: w, height: h } = c;
	return {
		format: () => 'not a PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO picture',
		bytes: () => `${c.bytes} bytes, more than ${AVATAR_MAX_BYTES}`,
		pixels: () => `${w}x${h}, ${w * h} pixels, not from ${AVATAR_MIN_PIXELS} to ${AVATAR_MAX_PIXELS}`,
		ratio: () => `${w}x${h}, more than ${AVATAR_MAX_RATIO}:1`,
	}[c.limit]();
}

const MIME_HALF = /^[a-z0-9!#$&\-^_.+]{1,127}$/;
const FILE_NAME = /^[a-z0-9._-]{0,64}$/;

function checkMime(node) {
	const b = node.body;
	const t = b.indexOf(0);
	if (t < 0)
		throw new MalformedError('MIME type not zero-terminated', node.offset);
	const f = b.indexOf(0, t + 1);
	if (f < 0)
		throw new MalformedError('MIME file name not zero-terminated', node.offset);
	const latin = (s) => String.fromCharCode(...s);
	const type = latin(b.subarray(0, t)), name = latin(b.subarray(t + 1, f));
	const halves = type.split('/');
	if (halves.length !== 2 || !halves.every((h) => MIME_HALF.test(h)))
		throw new MalformedError('invalid MIME type', node.offset);
	if (!FILE_NAME.test(name) || name.startsWith('.') || name.includes('..'))
		throw new MalformedError('invalid MIME file name', node.offset);
	node.mime = type;
	node.fileName = name;
	node.content = b.subarray(f + 1);
}

function parsePost(buf, node, ctx) {
	const isTopic = node.type === T.TOPIC;
	let pos = node.offset + node.raw.length - node.body.length;
	const end = node.end;
	if (end - pos < 4)
		throw new MalformedError('post without timestamp', node.offset);
	node.timestamp = u32(buf, pos);
	pos += 4;
	if (isTopic) {
		if (pos >= end || !isText(buf[pos]))
			throw new MalformedError('Topic without subject', node.offset);
		node.subject = readRecord(buf, pos, end);
		if (node.subject.body.length > SHORT_TEXT_MAX)
			throw new MalformedError(`subject longer than ${SHORT_TEXT_MAX} bytes`, node.offset);
		checkTextRecord(node.subject, ctx.opts);
		pos = node.subject.end;
	} else {
		if (end - pos < 32)
			throw new MalformedError('Reply without parent', node.offset);
		node.parent = buf.subarray(pos, pos + 32);
		pos += 32;
	}
	node.parts = [];
	node.text = null;
	node.mentions = [];
	const seen = new Set(), mentioned = new Set();
	let mustDrop = false;
	while (pos < end) {
		const type = buf[pos];
		if (type === T.END)
			throw new MalformedError('end of payload inside a post', pos);
		if (isPrefix(type))
			throw new MalformedError('prefix inside a post', pos);
		if (type === 0xFF)
			throw new MalformedError('reserved type 0xFF', pos);
		if (isCore(type))
			throw new MalformedError(`core record 0x${hex2(type)} inside a post`, pos);
		const part = isFixedSize(type) ? readFixed(buf, pos, end) : readRecord(buf, pos, end);
		pos = part.end;
		node.parts.push(part);
		if (isMustUnderstand(type)) {
			part.unknown = true;
			mustDrop = true;
			continue;
		}
		if (!isKnown(type)) {
			part.unknown = true;
			continue;
		}
		checkValue(part, ctx.opts);
		if (isText(type)) {
			if (node.text)
				throw new MalformedError('more than one text part', part.offset);
			node.text = part;
		} else if (type === T.MENTION) {
			const key = part.raw.join();
			if (mentioned.has(key))
				throw new MalformedError('same post mentioned twice', part.offset);
			mentioned.add(key);
			node.mentions.push(part.id);
		} else if (type === T.POSITION || isSensor(type)) {
			if (seen.has(type))
				throw new MalformedError(`more than one ${part.name}`, part.offset);
			seen.add(type);
			if (type === T.POSITION)
				node.position = part;
		}
	}
	if (mustDrop)
		node.dropped = 'must-understand';
	else if (!node.parts.length)
		node.dropped = 'empty';
	node.signer = ctx.signer;
	if (ctx.signer)
		node.id = postId(node.raw, ctx.signer);
	else if (ctx.scope === 'keyed')
		node.id = postId(node.raw);
	else
		node.id = null;
}

function parseHeadedContainer(buf, node, ctx, head, scope, signer) {
	if (node.body.length < head)
		throw new MalformedError(`${node.name} too short`, node.offset);
	if (ctx.depth >= ctx.opts.maxDepth)
		throw new MalformedError('records nested too deep', node.offset);
	node.inner = node.body.subarray(head);
	const start = node.end - node.inner.length;
	return parseRecords(buf, start, node.end, {
		...ctx, scope, signer, chain: [], depth: ctx.depth + 1, direct: node.type, top: false,
	});
}

function parseRecord(buf, node, ctx) {
	const type = node.type, n = node.body.length;
	const bad = (what) => { throw new MalformedError(what, node.offset); };

	// prefixes go in front of Topic, Bundle and bare (optional) records, and
	// a Reply takes From prefixes only: it goes where its parent is
	if (type === T.REPLY) {
		if (node.chain.some((p) => p.type !== T.FROM_CALL && p.type !== T.FROM_NAME))
			bad('To prefix applies to a Reply');
	} else if (node.chain.length && !(type === T.TOPIC || type === T.BUNDLE || isOptional(type) || isMustUnderstand(type))) {
		bad(`prefix applies to ${node.name}`);
	}
	// Keyed holds Replies only, besides unknown records
	if (ctx.scope === 'keyed' && type !== T.REPLY && isKnown(type))
		bad(`${node.name} inside Keyed`);

	switch (type) {
	case T.SIGNED: {
		if (n < 96)
			bad('Signed too short');
		if (n - 96 > SIGNED_MAX)
			bad('Signed too large for CRYPTO');
		node.key = node.body.subarray(0, 32);
		node.sig = node.body.subarray(32, 96);
		node.inner = node.body.subarray(96);
		if (ctx.opts.verify) {
			// a bad signature usually means corruption, so the frame goes
			node.verified = !!ctx.opts.verify(node.key, node.sig, signingMessage(node.inner));
			if (!node.verified)
				bad('bad signature');
		} else {
			node.verified = null;
		}
		const r = parseHeadedContainer(buf, node, ctx, 96, 'signed', node.key);
		node.children = r.nodes;
		if (r.mustDrop)
			node.dropped = 'must-understand';
		return;
	}
	case T.KEYED: {
		if (ctx.scope === 'signed')
			bad('Keyed inside Signed');
		if (n < 16)
			bad('Keyed too short');
		node.tag = node.body.subarray(0, 16);
		const r = parseHeadedContainer(buf, node, ctx, 16, 'keyed', null);
		node.children = r.nodes;
		if (r.mustDrop)
			node.dropped = 'must-understand';
		return;
	}
	case T.BUNDLE: {
		if (ctx.depth >= ctx.opts.maxDepth)
			bad('records nested too deep');
		const r = parseRecords(buf, node.end - n, node.end, {
			...ctx, chain: node.chain, depth: ctx.depth + 1, direct: T.BUNDLE, top: false,
		});
		if (node.chain.length && !r.nodes.length)
			bad('prefix applies to an empty Bundle');
		node.children = r.nodes;
		if (r.mustDrop)
			node.dropped = 'must-understand';
		return;
	}
	case T.TOPIC:
	case T.REPLY:
		parsePost(buf, node, ctx);
		return;
	case T.FRAGMENT: {
		if (ctx.scope === 'signed')
			bad('Fragment inside Signed');
		if (ctx.opts.reassembled)
			bad('Fragment inside a reassembled payload');
		if (n < 4)
			bad('Fragment too short');
		if (n > FRAGMENT_MAX)
			bad('Fragment longer than HYDRA blocks can be');
		const h = u32(node.body, 0);
		if (h & 0x40000000)
			bad('Fragment reserved header bit set');
		node.hlen = h >>> 31 ? 32 : 16;
		node.height = (h >>> 26 & 15) + 1;
		node.K = (h >>> 16 & 1023) + 1;
		node.index = h & 0xFFFF;
		node.N = 2 ** node.height;
		if (node.K > node.N)
			bad('Fragment with K > N');
		if (node.index >= node.N)
			bad('Fragment index not below N');
		// HYDRA's payload holds at least one 31-bit value
		if (n < 4 + (node.height + 1) * node.hlen + 4)
			bad('Fragment too short for its proof, root and payload');
		node.root = node.body.subarray(n - node.hlen);
		node.block = node.body;
		if (ctx.opts.verifyBlock) {
			if (!ctx.opts.verifyBlock(node.block))
				bad('Fragment fails HYDRA verification');
			node.verified = true;
		} else {
			node.verified = null;
		}
		return;
	}
	case T.REQUEST_POST:
		node.id = node.body;
		return;
	case T.REQUEST_ROOT: {
		const h = u16(node.body, 0);
		if (h & 0x7C00)
			bad('Request-Root reserved header bits set');
		node.needed = (h & 1023) + 1;
		node.hlen = h >>> 15 ? 32 : 16;
		node.root = node.body.subarray(2);
		return;
	}
	case T.REVOKE_RETIRED:
	case T.REVOKE_COMPROMISED:
		node.reason = type === T.REVOKE_COMPROMISED ? 'compromised' : 'retired';
		// only counts directly inside the Signed record of the key it revokes
		node.effective = ctx.direct === T.SIGNED;
		return;
	}
	if (isCore(type))
		bad(`unknown core type 0x${hex2(type)}`);
	if (isMustUnderstand(type)) {
		node.unknown = true;
		return;
	}
	if (!isKnown(type)) {
		node.unknown = true;
		return;
	}
	// a bare record: logged, only a signed Avatar has an effect
	checkValue(node, ctx.opts);
	node.bare = true;
	if (type === T.AVATAR)
		node.signer = ctx.signer;
}

function parseRecords(buf, pos, end, ctx) {
	const nodes = [];
	let mustDrop = false;
	let pending = [];
	const chainMax = ctx.chain.length ? ctx.chain[ctx.chain.length - 1].type : 0;
	while (pos < end) {
		const type = buf[pos];
		if (type === T.END) {
			if (!ctx.top)
				throw new MalformedError('end of payload inside a record', pos);
			break;
		}
		if (type === 0xFF)
			throw new MalformedError('reserved type 0xFF', pos);
		if (isPrefix(type)) {
			if (ctx.scope === 'keyed')
				throw new MalformedError('prefix inside Keyed', pos);
			const p = parsePrefix(buf, pos, end, ctx.opts);
			const last = pending.length ? pending[pending.length - 1].type : chainMax;
			if (type <= last)
				throw new MalformedError('prefix order violated', pos);
			pending.push(p);
			pos = p.end;
			continue;
		}
		const node = FIXED.has(type) || isFixedSize(type) ? readFixed(buf, pos, end) : readRecord(buf, pos, end);
		node.prefixes = pending;
		node.chain = pending.length ? ctx.chain.concat(pending) : ctx.chain;
		pending = [];
		parseRecord(buf, node, ctx);
		if (node.unknown && isMustUnderstand(node.type)) {
			// at the top level nothing encloses it, so the frame goes
			if (ctx.top)
				throw new MalformedError(`unknown must-understand type 0x${hex2(node.type)}`, node.offset);
			mustDrop = true;
		}
		nodes.push(node);
		pos = node.end;
	}
	if (pending.length)
		throw new MalformedError('prefix with no record after it', pos);
	return { nodes, mustDrop };
}

// Parse a payload into a tree of record nodes. Throws MalformedError when
// the frame has to be dropped. Narrower drops are marked on the node:
// dropped = 'must-understand' | 'empty'.
// Options:
//   verify(key, sig, message) -> boolean, CRYPTO's Ed25519 check; a bad
//     signature drops the frame, without it Signed records are parsed and
//     marked verified = null
//   verifyBlock(block) -> boolean, HYDRA's verify_block; a Fragment that
//     fails it drops the frame, without it Fragments are verified = null
//   reassembled: true for a payload decoded from Fragments, which must not
//     hold Fragments itself
//   maxDepth: limit on nesting of Signed, Keyed and Bundle (default 16)
export function parse(payload, opts = {}) {
	bytesOf(payload, undefined, 'payload');
	const o = { verify: null, verifyBlock: null, reassembled: false, maxDepth: 16, ...opts };
	return parseRecords(payload, 0, payload.length, {
		scope: 'plain', signer: null, chain: [], depth: 0, direct: null, top: true, opts: o,
	}).nodes;
}

// Depth-first walk over all nodes, with the path of enclosing nodes
export function* walk(nodes, path = []) {
	for (const node of nodes) {
		yield [node, path];
		if (node.children)
			yield* walk(node.children, [...path, node]);
	}
}

// ------------------------------------------------------------ encoding

export function encodeLength(n) {
	if (!Number.isInteger(n) || n < 0 || n > 255 + 0xFFFFFF)
		throw new RangeError('record length out of range');
	if (n < 255)
		return Uint8Array.of(n);
	const m = n - 255;
	return Uint8Array.of(0xFF, m & 255, m >> 8 & 255, m >> 16 & 255);
}

// A record with a length; chunks are Uint8Arrays or arrays of bytes
export function record(type, ...chunks) {
	if (!Number.isInteger(type) || type < 0x20 || type > 0xFE || isFixedSize(type))
		throw new RangeError('records with a length have types 0x20..0x7F and 0xC0..0xFE');
	const body = concat(...chunks);
	return concat([type], encodeLength(body.length), body);
}

// Records, then zero padding up to size if given
export function payload(records, size) {
	const out = concat(...records);
	if (size === undefined)
		return out;
	if (out.length > size)
		throw new RangeError(`payload of ${out.length} bytes does not fit ${size}`);
	const padded = new Uint8Array(size);
	padded.set(out);
	return padded;
}

// Text records
const utf8 = new TextEncoder();
export const textUTF8 = (s) => record(T.TEXT_UTF8, utf8.encode(s));
export const textGB18030 = (bytes) => record(T.TEXT_GB18030, bytesOf(bytes, undefined, 'text'));
export const textSCSU = (bytes) => record(T.TEXT_SCSU, bytesOf(bytes, undefined, 'text'));
export function textTable(index, bytes) {
	return record(T.TEXT_TABLE, intBytes(index, 1, 0, 255, 'table index'), bytesOf(bytes, undefined, 'text'));
}

// whether a text record is short enough for a subject or name: its
// length, below 255, is the single byte
export const shortText = (rec) => rec.length >= 2 && rec[1] <= SHORT_TEXT_MAX;

function textHandle(type, text) {
	const rec = typeof text === 'string' ? textUTF8(text) : bytesOf(text, undefined, 'name');
	if (!isText(rec[0]))
		throw new RangeError('a name handle must be a text record');
	if (!shortText(rec))
		throw new RangeError(`a name is at most ${SHORT_TEXT_MAX} bytes`);
	return concat([type], rec);
}

// Prefixes; names take a string (UTF-8) or a text record
export const fromCall = (call) => concat([T.FROM_CALL], encodeCall(call));
export const fromName = (text) => textHandle(T.FROM_NAME, text);
export const toKey = (key) => concat([T.TO_KEY], bytesOf(key, 32, 'key'));
export const toCall = (call) => concat([T.TO_CALL], encodeCall(call));
export const toName = (text) => textHandle(T.TO_NAME, text);
export const toGroupName = (text) => textHandle(T.TO_GROUP_NAME, text);
export const toGroupKey = (key) => concat([T.TO_GROUP_KEY], bytesOf(key, 32, 'key'));

// Core records
export function signed(key, sig, ...records) {
	return record(T.SIGNED, bytesOf(key, 32, 'key'), bytesOf(sig, 64, 'signature'), ...records);
}

// sign(message) -> 64-byte signature, e.g. CRYPTO's Ed25519 with BLAKE2b
export function signWith(sign, key, ...records) {
	const inner = concat(...records);
	return signed(key, sign(signingMessage(inner)), inner);
}

export function keyed(secret, ...records) {
	const inner = concat(...records);
	return record(T.KEYED, keyedTag(secret, inner), inner);
}

export const bundle = (...records) => record(T.BUNDLE, ...records);

export function topic(timestamp, subject, ...parts) {
	const s = typeof subject === 'string' ? textUTF8(subject) : bytesOf(subject, undefined, 'subject');
	if (!isText(s[0]))
		throw new RangeError('a Topic subject must be a text record');
	if (!shortText(s))
		throw new RangeError(`a subject is at most ${SHORT_TEXT_MAX} bytes`);
	return record(T.TOPIC, le32(timestamp, 'timestamp'), s, ...parts);
}

export function reply(timestamp, parent, ...parts) {
	return record(T.REPLY, le32(timestamp, 'timestamp'), bytesOf(parent, 32, 'parent post ID'), ...parts);
}

export const fragment = (block) => record(T.FRAGMENT, bytesOf(block, undefined, 'HYDRA block'));
export const requestPost = (id) => concat([T.REQUEST_POST], bytesOf(id, 32, 'post ID'));

// needed: blocks still needed (1..1024); root: 16 or 32 bytes
export function requestRoot(needed, root) {
	bytesOf(root, undefined, 'root');
	if (root.length !== 16 && root.length !== 32)
		throw new RangeError('HYDRA root must be 16 or 32 bytes');
	if (!Number.isInteger(needed) || needed < 1 || needed > 1024)
		throw new RangeError('blocks needed must be 1..1024');
	return concat([T.REQUEST_ROOT], le16((needed - 1) | (root.length === 32 ? 0x8000 : 0)), root);
}

export function revoke(reason) {
	const type = { retired: T.REVOKE_RETIRED, compromised: T.REVOKE_COMPROMISED }[reason];
	if (type === undefined)
		throw new RangeError('revoke reason must be "retired" or "compromised"');
	return Uint8Array.of(type);
}

// Optional records
// A fixed-size optional record: its type and exactly fixedSize(type) bytes
export function fixed(type, ...chunks) {
	if (!isFixedSize(type))
		throw new RangeError('fixed-size records have types 0x80..0xBF');
	const body = concat(...chunks);
	if (body.length !== fixedSize(type))
		throw new RangeError(`type 0x${hex2(type)} holds ${fixedSize(type)} bytes, not ${body.length}`);
	return concat([type], body);
}

export const mention = (id) => fixed(T.MENTION, bytesOf(id, 32, 'post ID'));

// lat, lon in 1e-7 degrees; time of the fix in Unix seconds (UTC)
export function position({ lat, lon, time }) {
	if (Math.abs(lat) > 900000000 || Math.abs(lon) > 1800000000)
		throw new RangeError('latitude or longitude out of range');
	return fixed(T.POSITION, sle32(lat, 'latitude'), sle32(lon, 'longitude'), le32(time, 'fix time'));
}

export const temperature = (centiCelsius) => fixed(T.TEMPERATURE, sle16(centiCelsius, 'temperature'));
export const humidity = (centiPercent) => fixed(T.HUMIDITY, intBytes(centiPercent, 2, 0, 10000, 'humidity'));
export const pressure = (pascal) => fixed(T.PRESSURE, le32(pascal, 'pressure'));
export const voltage = (millivolt) => fixed(T.VOLTAGE, le16(millivolt, 'voltage'));
// in mm above mean sea level
export const altitude = (millimetre) => fixed(T.ALTITUDE, sle32(millimetre, 'altitude'));

// direction in 0.01 degrees from true north, speed in 0.01 m/s
export const wind = ({ direction, speed }) => fixed(T.WIND, intBytes(direction, 2, 0, 35999, 'wind direction'), le16(speed, 'wind speed'));

export const audio = (bytes) => record(T.AUDIO, bytesOf(bytes, undefined, 'audio'));
export const picture = (bytes) => record(T.PICTURE, bytesOf(bytes, undefined, 'picture'));
// how the lines of a Picture-Text or Picture-Caption run, by its bits
// (SPEC.md): across, downwards or upwards
export const TEXT_DIRECTIONS = Object.freeze(['horizontal', 'down', 'up']);
function directionBits(direction) {
	const d = TEXT_DIRECTIONS.indexOf(direction);
	if (d < 0)
		throw new RangeError(`a direction is ${TEXT_DIRECTIONS.join(', ')}`);
	return d;
}

// where a Picture-Caption goes, by its bits (SPEC.md)
export const CAPTION_PLACES = Object.freeze(['below', 'above', 'left', 'right']);
// where its lines are, in the direction they are read
export const CAPTION_ALIGNS = Object.freeze(['start', 'center', 'end']);
// the shapes of a Picture-Sticker by their number (SPEC.md); others are
// shown as a circle
export const STICKER_SHAPES = Object.freeze(['circle', 'arrow', 'bent', 'loop', 'box', 'cross', 'tick', 'crosshair', 'underline', 'question', 'exclamation', 'star', 'heart', 'speech', 'thought', 'shout', 'burst', 'skull', 'drop', 'vein', 'flare', 'sparkles', 'fire', 'shake',
	'up', 'down', 'bulb', 'broken', 'nose', 'crown', 'tomb', 'loading', 'trash', 'sleep', 'shades']);

// text over the picture before it: its place, 0..254 from the left
// and the top with 127 centred, the length of its longest line in 1/255 of the picture, a
// color 0..15, turn 0..255 in 1/256 of a turn clockwise (SPEC.md,
// Picture-Text); text a
// string (UTF-8) or a text record
export function pictureText({ x, y, length, color = 0, direction = 'horizontal', turn = 0, text }) {
	const rec = typeof text === 'string' ? textUTF8(text) : bytesOf(text, undefined, 'text');
	if (!isText(rec[0]))
		throw new RangeError('a Picture-Text needs a text record');
	if (!shortText(rec))
		throw new RangeError(`a Picture-Text is at most ${SHORT_TEXT_MAX} bytes`);
	return record(T.PICTURE_TEXT, intBytes(x, 1, 0, 254, 'x'), intBytes(y, 1, 0, 254, 'y'), intBytes(length, 1, 0, 255, 'length'), [intBytes(color, 1, 0, 15, 'color')[0] | directionBits(direction) << 4], intBytes(turn, 1, 0, 255, 'turn'), rec);
}

// text beside the picture before it, text a string or a text record
export function pictureCaption({ place = 'below', direction = 'horizontal', align = 'start', text }) {
	const rec = typeof text === 'string' ? textUTF8(text) : bytesOf(text, undefined, 'text');
	if (!isText(rec[0]))
		throw new RangeError('a Picture-Caption needs a text record');
	const at = CAPTION_PLACES.indexOf(place);
	if (at < 0)
		throw new RangeError(`a caption goes ${CAPTION_PLACES.join(', ')}`);
	const line = CAPTION_ALIGNS.indexOf(align);
	if (line < 0)
		throw new RangeError(`a caption is aligned ${CAPTION_ALIGNS.join(', ')}`);
	return record(T.PICTURE_CAPTION, [at | directionBits(direction) << 2 | line << 4], rec);
}

// a point of the picture before it: x and y in 1/255 of its width and
// height, size 0..15, turn 0..255 in 1/256 of a turn clockwise (SPEC.md,
// Picture-Sticker)
export function pictureSticker({ x, y, size = 5, color = 0, shape = 'circle', turn = 0, mirrored = false }) {
	const s = STICKER_SHAPES.indexOf(shape);
	if (s < 0)
		throw new RangeError(`a sticker is ${STICKER_SHAPES.join(', ')}`);
	return fixed(T.PICTURE_STICKER, intBytes(x, 1, 0, 255, 'x'), intBytes(y, 1, 0, 255, 'y'), [s], intBytes(size, 1, 0, 15, 'size'),
		[intBytes(color, 1, 0, 15, 'color')[0] | (mirrored ? 16 : 0)], intBytes(turn, 1, 0, 255, 'turn'));
}
export const avatar = (bytes) => record(T.AVATAR, bytesOf(bytes, undefined, 'avatar'));
// a coded voice of VOICE v2 as its encoder wrote it, or of v1, whose type is
// only there for the voices coded before v2 (SPEC.md, Voice)
export const voice = (bytes, version = 2) => record(version === 1 ? T.VOICE_V1 : T.VOICE, bytesOf(bytes, undefined, 'voice'));

export function mime(type, name, content) {
	const halves = type.split('/');
	if (halves.length !== 2 || !halves.every((h) => MIME_HALF.test(h)))
		throw new RangeError('invalid MIME type');
	if (!FILE_NAME.test(name) || name.startsWith('.') || name.includes('..'))
		throw new RangeError('invalid MIME file name');
	return record(T.MIME, utf8.encode(type), [0], utf8.encode(name), [0], bytesOf(content, undefined, 'content'));
}
