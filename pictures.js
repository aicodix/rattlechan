// Pictures: what a file is, by its first bytes, never by the type a post
// claims for it. PNG, JPEG, GIF, WebP, JPEG XL, AVIF and PHOTO, with their
// size and whether they move, read from their headers without decoding them,
// so a picture too large to draw is known before anything is drawn.

import { photoMemory, DECODED_MAX } from './photo.js';

// The largest picture drawn right away in a thread: each side, and its
// pixels in all, as many as 1024x1024
export const SHOWN_MAX = 2048;
export const SHOWN_PIXELS = 1 << 20;

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const be16 = (b, p) => b[p] << 8 | b[p + 1];
const be32 = (b, p) => (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
const le16 = (b, p) => b[p] | b[p + 1] << 8;

// { type, width, height, animated } or null if b isn't one of the seven or
// its size can't be read
export function pictureInfo(b) {
	if (!(b instanceof Uint8Array))
		return null;
	return png(b) ?? jpeg(b) ?? gif(b) ?? webp(b) ?? jxl(b) ?? avif(b) ?? photo(b);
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

// ISOBMFF boxes (ISO/IEC 14496-12), as JPEG XL's container and AVIF have
// them, from p to end: each its type and its contents, from after its
// header to its end. Its size counts its header; 1 means a 64-bit size
// after the type, 0 a box to the end. A box cut short ends at end; one
// shorter than its header ends the boxes, as bytes after a picture do.
function* boxes(b, p = 0, end = b.length) {
	while (p + 8 <= end) {
		let size = be32(b, p), head = 8;
		if (size === 1) {
			if (p + 16 > end)
				return;
			size = be32(b, p + 8) * 2 ** 32 + be32(b, p + 12);
			head = 16;
		} else if (!size)
			size = end - p;
		if (size < head)
			return;
		yield { type: ascii(b, p + 4, p + 8), from: p + head, to: Math.min(p + size, end) };
		p += size;
	}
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
	for (const { type, from, to } of boxes(b, 12)) {
		if (n >= JXL_HEAD)
			break;
		if (type === 'jxlc')
			return b.subarray(from, to);
		if (type === 'jxlp' && from + 4 <= to) {
			parts.push(b.subarray(from + 4, to));
			n += to - from - 4;
		}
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

// AVIF (AV1 Image File Format, on HEIF, ISO/IEC 23008-12): boxes, the
// first an ftyp box with the brand avif, or avis for an image sequence,
// among its brands. A picture is the primary item (pitm) of the meta box,
// its properties in iprp: ipco holds them, numbered from 1, and ipma says
// which belong to which item. Its size is its image spatial extents
// (ispe), width and height swapped when its rotation (irot) turns it a
// quarter, as browsers show it. A clean aperture (clap) cropping it is
// left out: the whole is what is decoded, and browsers differ on it
// (Chromium applies one only from the top-left corner). An image sequence
// is a track in the moov box: an avis file with one moves. It has a
// primary item too, its first frame, as browsers need one to show it.
function avif(b) {
	const heif = heifOf(b);
	if (!heif?.item || !isAvif(heif.brands))
		return null;
	const { top, brands, item } = heif;
	return { type: 'image/avif', ...turned(item.width, item.height, item.quarter), animated: brands.includes('avis') && !!top.find((x) => x.type === 'moov') };
}

const isAvif = (brands) => brands.includes('avif') || brands.includes('avis');
const turned = (width, height, quarter) => quarter ? { width: height, height: width } : { width, height };

// HEIC, HEIF with HEVC, as iPhones take photos: brand heic or heix (or
// heim, heis, hevc, hevx), or only mif1, and never avif. Its size is read
// as an AVIF's, but within its clean aperture: HEVC codes pictures in
// blocks, so a HEIC often has one, and browsers that decode HEIC apply it.
// It is no picture: few browsers show it, so it never goes on the air as
// one. Where the browser decodes it, the Compose tab and the avatar
// cropper draw it anew as a picture that every browser shows.
// { type, width, height } or null
export function heicInfo(b) {
	const heif = b instanceof Uint8Array && heifOf(b);
	if (!heif?.item || isAvif(heif.brands))
		return null;
	const type = heif.brands.some((x) => HEIC_BRANDS.includes(x)) ? 'image/heic' : heif.brands.includes('mif1') ? 'image/heif' : null;
	if (!type)
		return null;
	const { width, height, clap, quarter } = heif.item;
	const [w, h] = clap ?? [width, height];
	return w && h ? { type, ...turned(w, h, quarter) } : null;
}
const HEIC_BRANDS = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx'];

// A HEIF file's boxes, its brands and its primary item (heifItem()), or
// null if it doesn't start with an ftyp box
function heifOf(b) {
	if (b.length < 16 || ascii(b, 4, 8) !== 'ftyp')
		return null;
	const top = [...boxes(b)];
	const [ftyp] = top;
	// the major brand, a version, then the compatible brands
	const brands = [];
	for (let p = ftyp.from; p + 4 <= ftyp.to; p += 4)
		if (p !== ftyp.from + 4)
			brands.push(ascii(b, p, p + 4));
	const meta = top.find((x) => x.type === 'meta');
	return { top, brands, item: meta ? heifItem(b, meta) : null };
}

// The primary item of a meta box, which is a full box: a version and
// flags first. { width, height, clap, quarter }: its image spatial
// extents, the width and height of its clean aperture, if it has one, and
// whether it is turned a quarter; or null
function heifItem(b, meta) {
	const inside = (box) => [...boxes(b, box.from, box.to)];
	const kids = inside({ from: meta.from + 4, to: meta.to });
	const pitm = kids.find((x) => x.type === 'pitm'), iprp = kids.find((x) => x.type === 'iprp');
	if (!pitm || !iprp || pitm.from + (b[pitm.from] ? 8 : 6) > pitm.to)
		return null;
	const id = b[pitm.from] ? be32(b, pitm.from + 4) : be16(b, pitm.from + 4);
	const props = inside(iprp);
	const ipco = props.find((x) => x.type === 'ipco');
	if (!ipco)
		return null;
	const all = inside(ipco), mine = [];
	// ipma: entries of an item ID (16 bits in version 0, else 32) and its
	// properties, each an index of 7 bits, or of 15 with flag 1, after the
	// bit saying whether it is essential
	for (const ipma of props.filter((x) => x.type === 'ipma')) {
		const version = b[ipma.from], wide = b[ipma.from + 3] & 1;
		let p = ipma.from + 8;
		if (p > ipma.to)
			return null;
		for (let n = be32(b, ipma.from + 4); n > 0 && p < ipma.to; --n) {
			const item = version ? be32(b, p) : be16(b, p);
			p += version ? 4 : 2;
			for (let count = b[p++]; count > 0; --count) {
				const index = wide ? be16(b, p) & 0x7FFF : b[p] & 0x7F;
				p += wide ? 2 : 1;
				if (item === id && index)
					mine.push(all[index - 1]);
			}
			if (p > ipma.to)
				return null;
		}
	}
	// ispe and irot: full boxes; ispe then a width and a height, irot an
	// angle in its low two bits, in quarters anticlockwise; clap: the width
	// and the height, each a numerator and a denominator, then the offsets
	const ispe = mine.find((x) => x?.type === 'ispe'), irot = mine.find((x) => x?.type === 'irot'), clap = mine.find((x) => x?.type === 'clap');
	if (!ispe || ispe.from + 12 > ispe.to)
		return null;
	const width = be32(b, ispe.from + 4), height = be32(b, ispe.from + 8);
	if (!width || !height)
		return null;
	const fraction = (p) => be32(b, p + 4) ? Math.floor(be32(b, p) / be32(b, p + 4)) : 0;
	const aperture = clap && clap.from + 16 <= clap.to ? [fraction(clap.from), fraction(clap.from + 8)] : null;
	return {
		width, height,
		clap: aperture && aperture[0] && aperture[1] && aperture[0] <= width && aperture[1] <= height ? aperture : null,
		quarter: !!(irot && irot.from < irot.to && b[irot.from] & 1),
	};
}

// PHOTO v3 (https://github.com/xdsopl/photo): B5 for gray or B6 for colour,
// or A5 or A6 for the same of PHOTO v2 and F5 or F6 of v1, only still read,
// then its width and height, each minus one as 16 bits little-endian, then
// the coded bit planes, any first bytes of which decode. Its encoder takes
// 8 to 16384 pixels a side and at most 2^25 in all, so bytes that only
// start with these rarely pass. It never moves. Browsers can't decode
// it: photo.js does (photoWorker).
export const PHOTO_TYPE = 'image/x-photo';

function photo(b) {
	if (b.length < 6 || (b[0] !== 0x42 && b[0] !== 0x41 && b[0] !== 0x46) || (b[1] !== 0x35 && b[1] !== 0x36))
		return null;
	const width = le16(b, 2) + 1, height = le16(b, 4) + 1;
	if (width < 8 || height < 8 || width > 16384 || height > 16384 || width * height > 2 ** 25)
		return null;
	return { type: PHOTO_TYPE, width, height, animated: false };
}

// A PHOTO saved as a PNG, so galleries show it, keeps its bytes in a chunk
// of its own right after IHDR, as Assempix writes them too: phTO, by its
// letters ancillary (others ignore it), private, and unsafe to copy, so an
// editor that changes the pixels has to drop it. Only PHOTO v3 goes in or
// comes out: PHOTO v1 and v2 are never kept in a PNG.
const PHOTO_CHUNK = 'phTO';
const PNG_IHDR_END = 33;

// CRC-32 as PNG has it, over a chunk's type and data
function crc32(b) {
	let crc = ~0;
	for (const v of b) {
		crc ^= v;
		for (let i = 0; i < 8; ++i)
			crc = crc >>> 1 ^ (crc & 1 ? 0xEDB88320 : 0);
	}
	return ~crc >>> 0;
}

const isPhotoV3 = (b) => b[0] === 0x42 && photo(b) !== null;

// a PNG file with the bytes of the PHOTO it was drawn from in it
export function withPhoto(file, bytes) {
	if (!png(file) || !isPhotoV3(bytes))
		throw new RangeError('expected a PNG and a PHOTO v3');
	const chunk = new Uint8Array(12 + bytes.length);
	const view = new DataView(chunk.buffer);
	view.setUint32(0, bytes.length);
	for (let i = 0; i < 4; ++i)
		chunk[4 + i] = PHOTO_CHUNK.charCodeAt(i);
	chunk.set(bytes, 8);
	view.setUint32(8 + bytes.length, crc32(chunk.subarray(4, 8 + bytes.length)));
	const out = new Uint8Array(file.length + chunk.length);
	out.set(file.subarray(0, PNG_IHDR_END));
	out.set(chunk, PNG_IHDR_END);
	out.set(file.subarray(PNG_IHDR_END), PNG_IHDR_END + chunk.length);
	return out;
}

// the bytes of the PHOTO a PNG file was drawn from, or null if it has none
// before its pixels, or damaged ones
export function photoWithin(b) {
	const info = png(b);
	if (!info || info.animated)
		return null;
	for (let p = 8; p + 12 <= b.length;) {
		const type = ascii(b, p + 4, p + 8), end = p + 8 + be32(b, p);
		if (type === 'IDAT' || type === 'IEND' || end + 4 > b.length)
			return null;
		if (type === PHOTO_CHUNK) {
			const bytes = b.subarray(p + 8, end);
			return isPhotoV3(bytes) && crc32(b.subarray(p + 4, end)) === be32(b, end) ? bytes.slice() : null;
		}
		p = end + 4;
	}
	return null;
}

// A WebP file without the bytes after its RIFF container, so they never
// go on the air; any other file as it is
export const trimmed = (b) => webpSize(b) ? b.subarray(0, riffLength(b)) : b;

// the name of a picture's format, for people
export const FORMATS = Object.freeze({ 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/gif': 'GIF', 'image/webp': 'WebP', 'image/jxl': 'JPEG XL', 'image/avif': 'AVIF', [PHOTO_TYPE]: 'PHOTO' });
export const formatOf = (info) => `${info.animated ? 'animated ' : ''}${FORMATS[info.type]}`;

// Beyond this on either side a picture is only drawn after a warning: a
// small file can hold a picture that takes gigabytes to decode (a
// decoding bomb, SPEC.md, Client policy)
export const WARN_MAX = 4096;
// A PHOTO needs the warning already beyond DECODED_MAX pixels, as its
// decoder takes far more memory a pixel; such a PHOTO is always beyond
// this on a side
export const PHOTO_WARN_MAX = Math.sqrt(DECODED_MAX);

// the side beyond which a warning calls a picture rare
export const warnMax = (info) => info.type === PHOTO_TYPE ? PHOTO_WARN_MAX : WARN_MAX;

// the memory decoding a picture b takes at least, info its pictureInfo():
// four bytes a pixel, for one frame, or what PHOTO's decoder takes of it
export const decodedBytes = (info, b) => info.type === PHOTO_TYPE ? photoMemory(info.width, info.height, b[1] === 0x35) : info.width * info.height * 4;

// whether drawing a picture needs a warning first
export const huge = (info) => info.width > WARN_MAX || info.height > WARN_MAX
	|| info.type === PHOTO_TYPE && info.width * info.height > DECODED_MAX;

// whether a picture is drawn right away in a thread
export const small = (info) => !!info && info.width <= SHOWN_MAX && info.height <= SHOWN_MAX && info.width * info.height <= SHOWN_PIXELS;
