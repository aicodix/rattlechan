// Pictures: what a file is, by its first bytes, never by the type a post
// claims for it. PNG, JPEG, GIF, WebP and JPEG XL, with their size and
// whether they move, read from their headers without decoding them, so a
// picture too large to draw is known before anything is drawn.

// The largest picture drawn right away in a thread, each side
export const SHOWN_MAX = 1024;

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const be16 = (b, p) => b[p] << 8 | b[p + 1];
const be32 = (b, p) => (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
const le16 = (b, p) => b[p] | b[p + 1] << 8;

// { type, width, height, animated } or null if b isn't one of the five or
// its size can't be read
export function pictureInfo(b) {
	if (!(b instanceof Uint8Array))
		return null;
	return png(b) ?? jpeg(b) ?? gif(b) ?? webp(b) ?? jxl(b);
}

// a signature, then chunks: length (big-endian), type, data, CRC; IHDR
// first; an acTL chunk before the first IDAT makes it an APNG
function png(b) {
	if (b.length < 33 || be32(b, 0) !== 0x89504E47 || be32(b, 4) !== 0x0D0A1A0A || ascii(b, 12, 16) !== 'IHDR')
		return null;
	const width = be32(b, 16), height = be32(b, 20);
	if (!width || !height)
		return null;
	let animated = false;
	for (let p = 8; p + 8 <= b.length;) {
		const type = ascii(b, p + 4, p + 8);
		if (type === 'acTL')
			animated = true;
		if (type === 'IDAT' || type === 'IEND')
			break;
		p += 12 + be32(b, p);
	}
	return { type: 'image/png', width, height, animated };
}

// SOI, then segments; the frame header (SOF0 to SOF15, not DHT, JPG or
// DAC) has the height and width
function jpeg(b) {
	if (b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8)
		return null;
	for (let p = 2; p + 9 <= b.length;) {
		if (b[p] !== 0xFF)
			return null;
		const marker = b[p + 1];
		// fill bytes, and markers without a length
		if (marker === 0xFF) {
			++p;
			continue;
		}
		if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
			p += 2;
			continue;
		}
		if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
			const height = be16(b, p + 5), width = be16(b, p + 7);
			return width && height ? { type: 'image/jpeg', width, height, animated: false } : null;
		}
		if (marker === 0xD9 || marker === 0xDA)
			return null;
		p += 2 + be16(b, p + 2);
	}
	return null;
}

// header, logical screen (width and height little-endian), the global
// colour table, then blocks: more than one image makes it animated
function gif(b) {
	if (b.length < 13 || !/^GIF8[79]a$/.test(ascii(b, 0, 6)))
		return null;
	const width = le16(b, 6), height = le16(b, 8);
	if (!width || !height)
		return null;
	const table = (flags) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0;
	// sub-blocks up to the empty one
	const skip = (p) => {
		while (p < b.length && b[p])
			p += b[p] + 1;
		return p + 1;
	};
	let images = 0;
	for (let p = 13 + table(b[10]); p < b.length && images < 2;) {
		if (b[p] === 0x21)
			p = skip(p + 2);
		else if (b[p] === 0x2C) {
			++images;
			p = skip(p + 10 + table(b[p + 9]) + 1);
		} else
			break;
	}
	return { type: 'image/gif', width, height, animated: images > 1 };
}

// The length of a RIFF container of type WEBP, its size field plus the
// 8 bytes in front, or null if b doesn't start with one that fits in it.
// Bytes after it are allowed, as after a PNG, JPEG or GIF: browsers
// ignore them, and some tools pad files.
const riffLength = (b) => {
	if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 12) !== 'WEBP')
		return null;
	const n = (b[4] | b[5] << 8 | b[6] << 16 | b[7] << 24) >>> 0;
	return n >= 22 && n + 8 <= b.length ? n + 8 : null;
};

// The width and height of a WebP file, from its VP8X canvas, VP8L or
// VP8 header, or null if it isn't one
export function webpSize(b) {
	if (!(b instanceof Uint8Array) || !riffLength(b))
		return null;
	const latin = (at) => ascii(b, at, at + 4);
	const u24 = (at) => b[at] | b[at + 1] << 8 | b[at + 2] << 16;
	switch (latin(12)) {
	case 'VP8X':
		return { width: u24(24) + 1, height: u24(27) + 1 };
	case 'VP8L': {
		if (b[20] !== 0x2F)
			return null;
		const v = (u24(21) | b[24] << 24) >>> 0;
		return { width: (v & 0x3FFF) + 1, height: (v >>> 14 & 0x3FFF) + 1 };
	}
	case 'VP8 ':
		if (b[23] !== 0x9D || b[24] !== 0x01 || b[25] !== 0x2A)
			return null;
		return { width: (b[26] | b[27] << 8) & 0x3FFF, height: (b[28] | b[29] << 8) & 0x3FFF };
	}
	return null;
}

function webp(b) {
	const size = webpSize(b);
	if (!size)
		return null;
	const animated = b.length > 20 && ascii(b, 12, 16) === 'VP8X' && (b[20] & 0x02) !== 0;
	return { type: 'image/webp', ...size, animated };
}

// JPEG XL (ISO/IEC 18181-1 and -2): a bare codestream, starting FF 0A,
// or one in an ISOBMFF container: its signature box, then an ftyp box of
// brand "jxl ", then other boxes, the codestream in one jxlc box or split
// across jxlp boxes, each of those starting with a 4-byte index.
const JXL_SIGNATURE = [0, 0, 0, 0x0C, 0x4A, 0x58, 0x4C, 0x20, 0x0D, 0x0A, 0x87, 0x0A];
// the codestream's first bytes, more than its size header and image
// metadata up to the animation flag take (at most 23 bytes)
const JXL_HEAD = 64;

// The start of a JPEG XL codestream, or null if b isn't JPEG XL. A box
// cut short gives what it has, so a file cut after its headers is read
// as one cut after the headers of a bare codestream would be.
function jxlCodestream(b) {
	if (b.length >= 2 && b[0] === 0xFF && b[1] === 0x0A)
		return b;
	if (b.length < 24 || JXL_SIGNATURE.some((v, i) => b[i] !== v) || ascii(b, 16, 20) !== 'ftyp' || be32(b, 12) < 12 || ascii(b, 20, 24) !== 'jxl ')
		return null;
	const parts = [];
	let n = 0;
	for (let p = 12; p + 8 <= b.length && n < JXL_HEAD;) {
		// size, type, a 64-bit size after them when the size is 1, to the
		// end of the file when it is 0
		let size = be32(b, p), head = 8;
		const type = ascii(b, p + 4, p + 8);
		if (size === 1) {
			if (p + 16 > b.length)
				break;
			size = be32(b, p + 8) * 2 ** 32 + be32(b, p + 12);
			head = 16;
		} else if (!size)
			size = b.length - p;
		if (size < head)
			return null;
		const end = Math.min(p + size, b.length);
		if (type === 'jxlc')
			return b.subarray(p + head, end);
		if (type === 'jxlp' && p + head + 4 <= end) {
			parts.push(b.subarray(p + head + 4, end));
			n += end - p - head - 4;
		}
		p += size;
	}
	if (!parts.length)
		return null;
	const c = new Uint8Array(Math.min(n, JXL_HEAD));
	for (let i = 0, p = 0; p < c.length; ++i) {
		c.set(parts[i].subarray(0, c.length - p), p);
		p += parts[i].length;
	}
	return c;
}

// x sizes for each ratio of a JPEG XL size header to its y size
const JXL_RATIOS = [null, [1, 1], [12, 10], [4, 3], [3, 2], [16, 9], [5, 4], [2, 1]];

// After FF 0A, bit-packed, least significant bit first: the size header
// (SizeHeader), then the image metadata (ImageMetadata): unless it is all
// default, and with its extra fields, the orientation, an intrinsic size,
// a preview (PreviewHeader) and whether it is animated. Orientations 5 to
// 8 turn the picture a quarter, so it is shown with width and height
// swapped, as decoders give it.
function jxl(b) {
	const c = jxlCodestream(b);
	if (!c || c.length < 2 || c[0] !== 0xFF || c[1] !== 0x0A)
		return null;
	let pos = 16;
	const bits = (n) => {
		if (pos + n > c.length * 8)
			throw new RangeError('cut short');
		let v = 0;
		for (let i = 0; i < n; ++i, ++pos)
			v += (c[pos >> 3] >> (pos & 7) & 1) * 2 ** i;
		return v;
	};
	// a U32: two bits pick one of four [bits, offset]
	const u32 = (d) => {
		const [n, offset] = d[bits(2)];
		return bits(n) + offset;
	};
	const sizeHeader = () => {
		const small = bits(1);
		const side = () => small ? (bits(5) + 1) * 8 : u32([[9, 1], [13, 1], [18, 1], [30, 1]]);
		const height = side();
		const ratio = bits(3);
		const width = ratio ? Math.floor(height * JXL_RATIOS[ratio][0] / JXL_RATIOS[ratio][1]) : side();
		return { width, height };
	};
	const previewHeader = () => {
		const d = bits(1) ? [[0, 16], [0, 32], [5, 1], [9, 33]] : [[6, 1], [8, 65], [10, 321], [12, 1345]];
		u32(d);
		if (!bits(3))
			u32(d);
	};
	try {
		let { width, height } = sizeHeader();
		let animated = false;
		// not all default, with extra fields
		if (!bits(1) && bits(1)) {
			if (bits(3) >= 4)
				[width, height] = [height, width];
			if (bits(1))
				sizeHeader();
			if (bits(1))
				previewHeader();
			animated = bits(1) === 1;
		}
		return { type: 'image/jxl', width, height, animated };
	} catch {
		return null;
	}
}

// A WebP file without the bytes after its RIFF container, so they never
// go on the air; any other file as it is
export const trimmed = (b) => webpSize(b) ? b.subarray(0, riffLength(b)) : b;

// the name of a picture's format, for people
export const FORMATS = Object.freeze({ 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'image/jxl': 'JPEG XL' });
export const formatOf = (info) => `${info.animated ? 'animated ' : ''}${FORMATS[info.type]}`;

// Beyond this on either side a picture is only drawn after a warning: a
// small file can hold a picture that takes gigabytes to decode (a
// decoding bomb, SPEC.md, Client policy)
export const WARN_MAX = 4096;

// the memory a decoded picture takes, four bytes a pixel, for one frame
export const decodedBytes = (info) => info.width * info.height * 4;

// whether drawing a picture needs a warning first
export const huge = (info) => info.width > WARN_MAX || info.height > WARN_MAX;

// whether a picture is drawn right away in a thread
export const small = (info) => !!info && info.width <= SHOWN_MAX && info.height <= SHOWN_MAX;
