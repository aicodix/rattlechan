// Tests for pictures.js. Run with: node pictures_test.mjs
// The pictures in examples/pictures/ were made with Pillow: a still and a
// moving PNG (APNG), a baseline and a progressive JPEG, a still and a
// moving GIF, and a PNG 2000 pixels wide. The JPEG XL ones were made with
// libjxl 0.7 from them: still.jxl and moving.jxl with cjxl from still.png
// and moving.png, photo.jxl with cjxl from photo.jpg, recompressed without
// loss in a container, and turned.jxl, 40x24 turned a quarter clockwise
// (orientation 6), with libjxl's encoder. The AVIF ones were made with
// libavif 1.0.4: still.avif and turned.avif (turned a quarter
// anticlockwise, irot 1) with avifenc from still.png, grid.avif with
// avifenc from photo.jpg scaled to 128x128, as a grid of four 64x64 cells,
// and moving.avif and photo.avif with Pillow from moving.png and photo.jpg.
// The HEIC ones were made with pillow-heif 1.9.0 (libheif 1.23.7, x265)
// from still.png and photo.jpg: HEVC codes them as 64x64 and 64x48 with a
// clean aperture of 40x30 for still.heic. The PHOTO ones were made with
// PHOTO v3's encoder, all bit planes, from photo.jpg and from photo.jpg in
// gray, the ones named _v1 and _v2 the same with v1's and v2's
// (photo_test.mjs decodes them).

import { readFile } from 'node:fs/promises';
import { pictureInfo, heicInfo, trimmed, withPhoto, photoWithin, formatOf, small, huge, decodedBytes, SHOWN_MAX, SHOWN_PIXELS, WARN_MAX, warnMax, PHOTO_TYPE } from './pictures.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

const file = async (name) => new Uint8Array(await readFile(new URL(name, import.meta.url)));
const info = async (name) => JSON.stringify(pictureInfo(await file(name)));
const want = (type, width, height, animated) => JSON.stringify({ type, width, height, animated });

check('still PNG', await info('examples/pictures/still.png'), want('image/png', 40, 30, false));
check('moving PNG', await info('examples/pictures/moving.png'), want('image/png', 40, 30, true));
check('JPEG', await info('examples/pictures/photo.jpg'), want('image/jpeg', 64, 48, false));
check('progressive JPEG', await info('examples/pictures/progressive.jpg'), want('image/jpeg', 64, 48, false));
check('still GIF', await info('examples/pictures/still.gif'), want('image/gif', 32, 32, false));
check('moving GIF', await info('examples/pictures/moving.gif'), want('image/gif', 32, 32, true));
check('wide PNG', await info('examples/pictures/wide.png'), want('image/png', 2000, 40, false));
check('still WebP', await info('examples/dusk.webp'), want('image/webp', 192, 120, false));
check('moving WebP', JSON.parse(await info('examples/avatars/anna.webp')).animated, true);

// bytes after a WebP's RIFF container, as some tools pad files: still a
// picture, and trimmed off
const dusk = await file('examples/dusk.webp');
const padded = new Uint8Array(dusk.length + 56).fill(0xFF);
padded.set(dusk);
check('padded WebP', JSON.stringify(pictureInfo(padded)), want('image/webp', 192, 120, false));
check('padded WebP trimmed', trimmed(padded).length, dusk.length);
check('WebP cut short', pictureInfo(dusk.subarray(0, dusk.length - 1)), null);
{
	const still = await file('examples/pictures/still.png');
	check('a PNG not trimmed', trimmed(still), still);
}

// JPEG XL, a bare codestream or in a container
check('still JPEG XL', await info('examples/pictures/still.jxl'), want('image/jxl', 40, 30, false));
check('moving JPEG XL', await info('examples/pictures/moving.jxl'), want('image/jxl', 40, 30, true));
check('JPEG recompressed as JPEG XL, in a container', await info('examples/pictures/photo.jxl'), want('image/jxl', 64, 48, false));
check('JPEG XL turned a quarter, shown 24x40', await info('examples/pictures/turned.jxl'), want('image/jxl', 24, 40, false));
check('format of a JPEG XL', formatOf(JSON.parse(await info('examples/pictures/still.jxl'))), 'JPEG XL');
check('format of a moving JPEG XL', formatOf(JSON.parse(await info('examples/pictures/moving.jxl'))), 'animated JPEG XL');
{
	// still.jxl's codestream in containers built here: ISOBMFF boxes, big-endian
	const code = await file('examples/pictures/still.jxl');
	const be = (v) => [v >>> 24, v >> 16 & 255, v >> 8 & 255, v & 255];
	const latin = (s) => [...s].map((c) => c.charCodeAt(0));
	const box = (type, data) => [...be(8 + data.length), ...latin(type), ...data];
	const signature = [0, 0, 0, 12, ...latin('JXL '), 0x0D, 0x0A, 0x87, 0x0A];
	const ftyp = box('ftyp', [...latin('jxl '), 0, 0, 0, 0, ...latin('jxl ')]);
	const container = (...boxes) => Uint8Array.from([...signature, ...ftyp, ...boxes.flat()]);
	const of = (b) => JSON.stringify(pictureInfo(b));
	const still = want('image/jxl', 40, 30, false);
	check('JPEG XL in a jxlc box', of(container(box('jxlc', [...code]))), still);
	check('JPEG XL after other boxes', of(container(box('jxll', [5]), box('Exif', [0, 0, 0, 0, 1, 2]), box('jxlc', [...code]))), still);
	check('JPEG XL split across jxlp boxes, the first of 3 bytes', of(container(box('jxlp', [0, 0, 0, 0, ...code.subarray(0, 3)]), box('jxlp', [0x80, 0, 0, 1, ...code.subarray(3)]))), still);
	check('JPEG XL in a box of 64-bit size', of(container([0, 0, 0, 1, ...latin('jxlc'), 0, 0, 0, 0, ...be(16 + code.length), ...code])), still);
	check('JPEG XL in a box to the end of the file', of(container([0, 0, 0, 0, ...latin('jxlc'), ...code])), still);
	check('a JPEG XL container without a codestream', of(container(box('Exif', [0, 0, 0, 0]))), 'null');
	check('a JPEG XL signature box without ftyp', of(Uint8Array.from([...signature, ...box('jxlc', [...code])])), 'null');
	check('a JPEG XL box shorter than its header', of(container([0, 0, 0, 4, ...latin('jxlc'), ...code])), 'null');
	check('a JPEG XL codestream cut in its size header', pictureInfo(code.subarray(0, 3)), null);
	check('a JPEG XL signature alone', pictureInfo(Uint8Array.of(0xFF, 0x0A)), null);
}
{
	// hand-made JPEG XL headers, bit by bit, least significant first: the
	// size header, then the image metadata, as in ISO/IEC 18181-1, all of
	// them read the same by libjxl 0.7's jxlinfo
	const header = ({ w, h, orientation = 1, intrinsic, preview, animated = false, allDefault = false }) => {
		const bits = [];
		const put = (v, n) => {
			for (let i = 0; i < n; ++i)
				bits.push(Math.floor(v / 2 ** i) & 1);
		};
		const u32 = (v, d) => {
			const i = d.findIndex(([n, o]) => v >= o && v - o < 2 ** n);
			put(i, 2);
			put(v - d[i][1], d[i][0]);
		};
		const ratios = [null, [1, 1], [12, 10], [4, 3], [3, 2], [16, 9], [5, 4], [2, 1]];
		const ratioOf = (x, y) => Math.max(0, ratios.findIndex((r) => r && Math.floor(y * r[0] / r[1]) === x));
		const size = (x, y) => {
			const small = x % 8 === 0 && y % 8 === 0 && x <= 256 && y <= 256;
			const side = (v) => small ? put(v / 8 - 1, 5) : u32(v, [[9, 1], [13, 1], [18, 1], [30, 1]]);
			const ratio = ratioOf(x, y);
			put(small, 1);
			side(y);
			put(ratio, 3);
			if (!ratio)
				side(x);
		};
		put(0x0AFF, 16);
		size(w, h);
		put(allDefault, 1);
		if (!allDefault) {
			put(1, 1);
			put(orientation - 1, 3);
			put(!!intrinsic, 1);
			if (intrinsic)
				size(...intrinsic);
			put(!!preview, 1);
			if (preview) {
				// [x, y], in eighths when both divide by 8
				const div8 = preview[0] % 8 === 0 && preview[1] % 8 === 0;
				const d = div8 ? [[0, 16], [0, 32], [5, 1], [9, 33]] : [[6, 1], [8, 65], [10, 321], [12, 1345]];
				const [x, y] = div8 ? preview.map((v) => v / 8) : preview;
				put(div8, 1);
				u32(y, d);
				const ratio = ratioOf(...preview);
				put(ratio, 3);
				if (!ratio)
					u32(x, d);
			}
			put(animated, 1);
			if (animated) {
				// 100 ticks a second, no loop count, no timecodes
				put(0, 2);
				put(0, 2);
				put(0, 2);
				put(0, 1);
			}
			// 8 bits a sample, 16-bit buffers, no extra channels, XYB, the
			// default colour encoding and tone mapping, no extensions
			put(0, 1);
			put(0, 2);
			put(1, 1);
			put(0, 2);
			put(1, 1);
			put(1, 1);
			put(1, 1);
			put(0, 2);
		}
		// the default transform data
		put(1, 1);
		while (bits.length % 8)
			bits.push(0);
		return Uint8Array.from({ length: bits.length / 8 + 16 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((v, b, j) => v | b << j, 0));
	};
	const of = (o) => JSON.stringify(pictureInfo(header(o)));
	check('JPEG XL, all default', of({ w: 64, h: 48, allDefault: true }), want('image/jxl', 64, 48, false));
	check('JPEG XL, small, 4:3', of({ w: 256, h: 192 }), want('image/jxl', 256, 192, false));
	check('JPEG XL, its own width', of({ w: 33, h: 21 }), want('image/jxl', 33, 21, false));
	check('JPEG XL, 16:9 from its height', of({ w: 1920, h: 1080 }), want('image/jxl', 1920, 1080, false));
	check('JPEG XL, 12:10 rounded down', of({ w: 721, h: 601 }), want('image/jxl', 721, 601, false));
	check('JPEG XL, 13-bit sides', of({ w: 5000, h: 700 }), want('image/jxl', 5000, 700, false));
	check('JPEG XL, 30-bit sides', of({ w: 300000, h: 1 }), want('image/jxl', 300000, 1, false));
	check('JPEG XL, animated', of({ w: 40, h: 30, animated: true }), want('image/jxl', 40, 30, true));
	check('JPEG XL, flipped, not turned', of({ w: 40, h: 30, orientation: 4 }), want('image/jxl', 40, 30, false));
	check('JPEG XL, turned', of({ w: 40, h: 30, orientation: 8, animated: true }), want('image/jxl', 30, 40, true));
	check('JPEG XL, an intrinsic size', of({ w: 300, h: 200, intrinsic: [600, 401], animated: true }), want('image/jxl', 300, 200, true));
	check('JPEG XL, a preview', of({ w: 40, h: 24, preview: [20, 12], animated: true }), want('image/jxl', 40, 24, true));
	check('JPEG XL, a preview in eighths', of({ w: 40, h: 24, preview: [64, 48], animated: true }), want('image/jxl', 40, 24, true));
	check('JPEG XL, a large preview', of({ w: 40, h: 24, preview: [2000, 1501] }), want('image/jxl', 40, 24, false));
	check('JPEG XL, all of them', of({ w: 300, h: 201, orientation: 7, intrinsic: [7, 9], preview: [24, 16], animated: true }), want('image/jxl', 201, 300, true));
	// a bomb: a million pixels a side in a few bytes
	const bomb = pictureInfo(header({ w: 1000000, h: 1000000 }));
	check('a JPEG XL bomb is read from its header', bomb && `${bomb.width}x${bomb.height}`, '1000000x1000000');
	check('a JPEG XL bomb needs a warning', huge(bomb), true);
}

// AVIF, a picture or an image sequence
check('still AVIF', await info('examples/pictures/still.avif'), want('image/avif', 40, 30, false));
check('moving AVIF', await info('examples/pictures/moving.avif'), want('image/avif', 40, 30, true));
check('AVIF from a JPEG', await info('examples/pictures/photo.avif'), want('image/avif', 64, 48, false));
check('AVIF turned a quarter, shown 30x40', await info('examples/pictures/turned.avif'), want('image/avif', 30, 40, false));
check('AVIF grid, the size of the whole, not of a cell', await info('examples/pictures/grid.avif'), want('image/avif', 128, 128, false));
check('format of an AVIF', formatOf(JSON.parse(await info('examples/pictures/still.avif'))), 'AVIF');
check('format of a moving AVIF', formatOf(JSON.parse(await info('examples/pictures/moving.avif'))), 'animated AVIF');

check('PHOTO from a JPEG', await info('examples/pictures/photo.photo'), want(PHOTO_TYPE, 64, 48, false));
check('gray PHOTO', await info('examples/pictures/gray.photo'), want(PHOTO_TYPE, 64, 48, false));
check('PHOTO of v1', await info('examples/pictures/photo_v1.photo'), want(PHOTO_TYPE, 64, 48, false));
check('gray PHOTO of v1', await info('examples/pictures/gray_v1.photo'), want(PHOTO_TYPE, 64, 48, false));
check('PHOTO of v2', await info('examples/pictures/photo_v2.photo'), want(PHOTO_TYPE, 64, 48, false));
check('gray PHOTO of v2', await info('examples/pictures/gray_v2.photo'), want(PHOTO_TYPE, 64, 48, false));
check('format of a PHOTO', formatOf(JSON.parse(await info('examples/pictures/photo.photo'))), 'PHOTO');
// any first bytes of a PHOTO are one, as long as its header is there
const photoBytes = await file('examples/pictures/photo.photo');
check('PHOTO cut after its header', JSON.stringify(pictureInfo(photoBytes.subarray(0, 6))), want(PHOTO_TYPE, 64, 48, false));
check('PHOTO cut inside its header', pictureInfo(photoBytes.subarray(0, 5)), null);
check('a PHOTO is no HEIC', heicInfo(photoBytes), null);
check('trimmed leaves a PHOTO as it is', trimmed(photoBytes), photoBytes);
// a PHOTO kept in the PNG it is saved as
{
	const { crc32 } = await import('node:zlib');
	const still = await file('examples/pictures/still.png');
	const same = (a, b) => a !== null && Buffer.compare(a, b) === 0;
	const saved = withPhoto(still, photoBytes);
	check('a PNG with a PHOTO is still that PNG', JSON.stringify(pictureInfo(saved)), JSON.stringify(pictureInfo(still)));
	check('the PHOTO comes out as it was', same(photoWithin(saved), photoBytes), true);
	check('chunk right after IHDR', Buffer.from(saved.subarray(33, 41)).toString('latin1'), `\0\0${String.fromCharCode(photoBytes.length >> 8, photoBytes.length & 255)}phTO`);
	const end = 41 + photoBytes.length;
	if (crc32)
		check('chunk CRC', Buffer.from(saved).readUInt32BE(end), crc32(saved.subarray(37, end)));
	check('the rest of the PNG untouched', same(saved.subarray(0, 33), still.subarray(0, 33)) && same(saved.subarray(end + 4), still.subarray(33)), true);
	check('trimmed leaves it as it is', trimmed(saved), saved);
	const gray = await file('examples/pictures/gray.photo');
	check('a gray PHOTO comes out too', same(photoWithin(withPhoto(still, gray)), gray), true);
	check('a PNG without one', photoWithin(still), null);
	check('a moving PNG without one', photoWithin(await file('examples/pictures/moving.png')), null);
	check('a moving PNG is not that PHOTO', photoWithin(withPhoto(await file('examples/pictures/moving.png'), photoBytes)), null);
	check('no PNG at all', photoWithin(photoBytes), null);
	const damaged = saved.slice();
	damaged[60] ^= 1;
	check('a damaged one stays out', photoWithin(damaged), null);
	let cut = true;
	for (let n = 0; n < end + 4; ++n)
		cut &&= photoWithin(saved.subarray(0, n)) === null;
	check('a PNG cut short gives none', cut, true);
	// one after the pixels isn't looked for
	const late = Buffer.concat([still.subarray(0, -12), saved.subarray(33, end + 4), still.subarray(-12)]);
	check('one after the pixels stays out', photoWithin(new Uint8Array(late)), null);
	// PHOTO v1 and v2 neither go in nor come out
	for (const v of [1, 2]) {
		const old = await file(`examples/pictures/photo_v${v}.photo`);
		let refused = false;
		try {
			withPhoto(still, old);
		} catch {
			refused = true;
		}
		check(`PHOTO v${v} is not put in`, refused, true);
		const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from('phTO'), old, Buffer.alloc(4)]);
		chunk.writeUInt32BE(old.length);
		if (crc32)
			chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
		check(`PHOTO v${v} doesn't come out`, photoWithin(new Uint8Array(Buffer.concat([still.subarray(0, 33), chunk, still.subarray(33)]))), null);
	}
}
// none of the other formats is taken for a PHOTO
for (const name of ['still.png', 'photo.jpg', 'still.gif', 'still.jxl', 'still.avif', 'photo.heic'])
	check(`${name} is no PHOTO`, pictureInfo(await file(`examples/pictures/${name}`))?.type === PHOTO_TYPE, false);
{
	// AVIF files built here, boxes only: ftyp, then meta with pitm and iprp
	const be = (v, n = 4) => Array.from({ length: n }, (_, i) => Math.floor(v / 256 ** (n - 1 - i)) & 255);
	const latin = (s) => [...s].map((c) => c.charCodeAt(0));
	const box = (type, ...data) => [...be(8 + data.flat().length), ...latin(type), ...data.flat()];
	const full = (type, version, flags, ...data) => box(type, version, ...be(flags, 3), ...data);
	const ftyp = (...brands) => box('ftyp', latin(brands[0]), 0, 0, 0, 0, ...brands.map(latin));
	const ispe = (w, h) => full('ispe', 0, 0, be(w), be(h));
	const irot = (angle) => box('irot', angle);
	// properties, the primary item and which of them it has: [item, [indices]]
	const file = ({ brands = ['avif', 'mif1'], props = [ispe(40, 30)], primary = 1, items = [[1, [1]]], version = 0, wide = 0, pitmVersion = 0, extra = [] }) => {
		const ipma = full('ipma', version, wide, be(items.length), ...items.map(([id, indices]) => [
			...be(id, version ? 4 : 2), indices.length, ...indices.flatMap((i) => wide ? be(0x8000 | i, 2) : [0x80 | i])]));
		const meta = full('meta', 0, 0, full('pitm', pitmVersion, 0, be(primary, pitmVersion ? 4 : 2)), box('iprp', box('ipco', ...props), ipma));
		return Uint8Array.from([...ftyp(...brands), ...meta, ...extra.flat()]);
	};
	const of = (o) => JSON.stringify(pictureInfo(file(o)));
	check('AVIF built here', of({}), want('image/avif', 40, 30, false));
	check('AVIF, a compatible brand avif', of({ brands: ['mif1', 'avif'] }), want('image/avif', 40, 30, false));
	check('AVIF, the primary item not the first', of({ props: [ispe(64, 64), ispe(128, 96)], primary: 7, items: [[2, [1]], [7, [2]], [3, [1]]] }), want('image/avif', 128, 96, false));
	check('AVIF, 32-bit item IDs and 15-bit indices', of({ props: [irot(0), ispe(300, 200)], primary: 70000, items: [[70000, [1, 2]]], version: 1, wide: 1, pitmVersion: 1 }), want('image/avif', 300, 200, false));
	check('AVIF, turned three quarters', of({ props: [ispe(300, 200), irot(3)], items: [[1, [1, 2]]] }), want('image/avif', 200, 300, false));
	check('AVIF, turned half way', of({ props: [ispe(300, 200), irot(2)], items: [[1, [1, 2]]] }), want('image/avif', 300, 200, false));
	check('AVIF, another item turned', of({ props: [ispe(300, 200), irot(1)], items: [[1, [1]], [2, [1, 2]]] }), want('image/avif', 300, 200, false));
	check('AVIF, an image sequence', of({ brands: ['avis', 'avif', 'mif1', 'msf1'], extra: [box('moov', box('mvhd', 0))] }), want('image/avif', 40, 30, true));
	check('AVIF, brand avis without a track', of({ brands: ['avis', 'avif'] }), want('image/avif', 40, 30, false));
	check('AVIF, bytes after it', of({ extra: [[0, 0, 0, 3, 1, 2, 3, 4, 5]] }), want('image/avif', 40, 30, false));
	check('HEIC is no AVIF', of({ brands: ['heic', 'mif1'] }), 'null');
	check('AVIF without a size', of({ props: [irot(1)] }), 'null');
	check('AVIF, its primary item without properties', of({ primary: 2 }), 'null');
	check('AVIF, an index past its properties', of({ items: [[1, [5]]] }), 'null');
	check('AVIF, an empty size', of({ props: [ispe(0, 30)] }), 'null');
	check('AVIF, ftyp alone', pictureInfo(Uint8Array.from(ftyp('avif', 'mif1'))), null);
	check('AVIF cut in its meta box', pictureInfo(file({}).subarray(0, 60)), null);
	// HEIC: the same boxes, its own brands, never a picture
	const heic = (o) => JSON.stringify(heicInfo(file(o)));
	const clap = (wn, wd, hn, hd) => box('clap', be(wn), be(wd), be(hn), be(hd), be(0), be(1), be(0), be(1));
	check('HEIC built here', heic({ brands: ['heic', 'mif1'] }), '{"type":"image/heic","width":40,"height":30}');
	check('HEIC, brand heix', heic({ brands: ['mif1', 'heix'] }), '{"type":"image/heic","width":40,"height":30}');
	check('HEIF of brand mif1 alone', heic({ brands: ['mif1'] }), '{"type":"image/heif","width":40,"height":30}');
	check('HEIC is no picture', of({ brands: ['heic', 'mif1'] }), 'null');
	check('an AVIF is no HEIC', heic({}), 'null');
	check('neither', heic({ brands: ['isom'] }), 'null');
	check('HEIC within its clean aperture', heic({ brands: ['heic'], props: [ispe(64, 64), clap(40, 1, 30, 1)], items: [[1, [1, 2]]] }), '{"type":"image/heic","width":40,"height":30}');
	check('HEIC, a clean aperture in halves', heic({ brands: ['heic'], props: [ispe(64, 64), clap(81, 2, 60, 2)], items: [[1, [1, 2]]] }), '{"type":"image/heic","width":40,"height":30}');
	check('HEIC, cropped then turned', heic({ brands: ['heic'], props: [ispe(64, 64), clap(40, 1, 30, 1), irot(1)], items: [[1, [1, 2, 3]]] }), '{"type":"image/heic","width":30,"height":40}');
	check('HEIC, a clean aperture larger than it, left out', heic({ brands: ['heic'], props: [ispe(64, 64), clap(80, 1, 30, 1)], items: [[1, [1, 2]]] }), '{"type":"image/heic","width":64,"height":64}');
	check('an AVIF leaves its clean aperture out', of({ props: [ispe(64, 64), clap(40, 1, 30, 1)], items: [[1, [1, 2]]] }), want('image/avif', 64, 64, false));
	check('not bytes, no HEIC', heicInfo('ftypheic'), null);
	// a bomb: 50000x50000 in a hundred bytes
	const bomb = pictureInfo(file({ props: [ispe(50000, 50000)] }));
	check('an AVIF bomb is read from its header', bomb && `${bomb.width}x${bomb.height}`, '50000x50000');
	check('an AVIF bomb needs a warning', huge(bomb), true);
}

check('HEIC photo', JSON.stringify(heicInfo(await file('examples/pictures/still.heic'))), '{"type":"image/heic","width":40,"height":30}');
check('HEIC from a JPEG', JSON.stringify(heicInfo(await file('examples/pictures/photo.heic'))), '{"type":"image/heic","width":64,"height":48}');
check('a HEIC photo is no picture', pictureInfo(await file('examples/pictures/still.heic')), null);
check('a PNG is no HEIC', heicInfo(await file('examples/pictures/still.png')), null);

check('format of a still WebP', formatOf(JSON.parse(await info('examples/dusk.webp'))), 'WebP');
check('format of a moving GIF', formatOf(JSON.parse(await info('examples/pictures/moving.gif'))), 'animated GIF');

// by its bytes, never by a name or a claimed type
check('text is no picture', pictureInfo(new TextEncoder().encode('%PDF-1.4 not a picture')), null);
check('empty', pictureInfo(new Uint8Array(0)), null);
check('not bytes', pictureInfo('GIF89a'), null);
const png = await file('examples/pictures/still.png');
check('a PNG cut short', pictureInfo(png.subarray(0, 20)), null);
const zero = png.slice();
zero.fill(0, 16, 24);
check('a PNG without a size', pictureInfo(zero), null);
check('a JPEG cut before its frame header', pictureInfo((await file('examples/pictures/photo.jpg')).subarray(0, 12)), null);

// drawn right away up to SHOWN_MAX on each side and SHOWN_PIXELS in all
check('limit', SHOWN_MAX, 2048);
check('limit of pixels', SHOWN_PIXELS, 1024 * 1024);
check('small', small({ width: 1024, height: 1024 }), true);
check('small and wide', small({ width: 2048, height: 512 }), true);
check('too many pixels', small({ width: 1025, height: 1024 }), false);
check('too wide', small({ width: 2049, height: 10 }), false);
check('too tall', small({ width: 10, height: 2049 }), false);
check('unknown', small(null), false);

// beyond 4096 on either side, a warning first
check('warning limit', WARN_MAX, 4096);
check('4096x4096 drawn without a warning', huge({ width: 4096, height: 4096 }), false);
check('too wide to draw without a warning', huge({ width: 4097, height: 10 }), true);
check('too tall to draw without a warning', huge({ width: 10, height: 4097 }), true);
const photoOf = (width, height) => ({ type: PHOTO_TYPE, width, height });
check('a PHOTO of 4096x4096 needs a warning', huge(photoOf(4096, 4096)), true);
check('a PHOTO of 2048x2048 drawn without a warning', huge(photoOf(2048, 2048)), false);
check('a PHOTO just beyond needs a warning', huge(photoOf(2049, 2048)), true);
check('a PHOTO too wide needs a warning', huge(photoOf(4097, 10)), true);
check('the side a warning names', `${warnMax({ type: 'image/png' })} ${warnMax(photoOf(4096, 4096))}`, '4096 2048');
check('memory of a decoded picture', decodedBytes({ width: 20000, height: 20000 }), 1.6e9);
// a PHOTO is decoded to at most 2^22 pixels, by halves
for (const [name, bytes] of [['photo', 56], ['gray', 17]]) {
	const b = await file(`examples/pictures/${name}.photo`);
	const memory = (width, height) => {
		const c = b.slice();
		new DataView(c.buffer, c.byteOffset).setUint16(2, width - 1, true);
		new DataView(c.buffer, c.byteOffset).setUint16(4, height - 1, true);
		return decodedBytes(pictureInfo(c), c);
	};
	check(`memory of ${name}.photo`, decodedBytes(pictureInfo(b), b), 64 * 48 * bytes);
	check(`memory of ${name}.photo at 2048x2048`, memory(2048, 2048), 2048 * 2048 * bytes);
	check(`memory of ${name}.photo at 8192x4096`, memory(8192, 4096), 2048 * 1024 * bytes);
	check(`memory of ${name}.photo at 4101x3001`, memory(4101, 3001), 2051 * 1501 * bytes);
}
{
	// a bomb: a PNG header claiming 50000x50000 in a few dozen bytes
	const bomb = await file('examples/pictures/still.png');
	new DataView(bomb.buffer, bomb.byteOffset).setUint32(16, 50000);
	new DataView(bomb.buffer, bomb.byteOffset).setUint32(20, 50000);
	const i = pictureInfo(bomb);
	check('a bomb is read from its header', i && `${i.width}x${i.height}`, '50000x50000');
	check('a bomb needs a warning', huge(i), true);
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
