// Tests for photo.js. Run with: node photo_test.mjs
// examples/pictures/photo.photo and gray.photo were made with PHOTO v3's
// encoder, all bit planes, from photo.jpg and from photo.jpg in gray,
// photo_v1.photo and gray_v1.photo the same with v1's, photo_v2.photo and
// gray_v2.photo with v2's.

import { readFile } from 'node:fs/promises';
import { loadPhoto, loadPhotoV1, loadPhotoV2, photoVersion, isOldPhoto, photoServer, photoSize, photoDivisor, averaged, budgetAt, positionOf, psnr as psnrOf, BUDGET_MIN, BUDGET_MAX, BUDGET_DEFAULT, STEPS, PIXELS_MAX, SIDE_MAX, DECODED_MAX } from './photo.js';
import { pictureInfo, PHOTO_TYPE } from './pictures.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

const file = async (name) => new Uint8Array(await readFile(new URL(name, import.meta.url)));
const photo = await loadPhoto(await file('photo.wasm'));
const photoV1 = await loadPhotoV1(await file('photo_v1.wasm'));
const photoV2 = await loadPhotoV2(await file('photo_v2.wasm'));
const versions = { 1: photoV1, 2: photoV2, 3: photo };

// a smooth colour picture with some detail, as RGBA
function picture(width, height, gray = false) {
	const data = new Uint8ClampedArray(4 * width * height);
	for (let y = 0; y < height; ++y) {
		for (let x = 0; x < width; ++x) {
			const i = 4 * (width * y + x);
			const v = 128 + 100 * Math.sin(x / 7) * Math.cos(y / 5);
			data[i] = v;
			data[i + 1] = gray ? v : 255 * x / width;
			data[i + 2] = gray ? v : 255 * y / height;
			data[i + 3] = 255;
		}
	}
	return { width, height, data };
}

// PSNR of image b against image a
const psnr = (a, b) => psnrOf(a.data, b.data);

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// the examples, made by PHOTO's own encoder
for (const [name, channels, version] of [['photo', 3, 3], ['gray', 1, 3], ['photo_v1', 3, 1], ['gray_v1', 1, 1], ['photo_v2', 3, 2], ['gray_v2', 1, 2]]) {
	const bytes = await file(`examples/pictures/${name}.photo`);
	check(`${name}.photo is a PHOTO`, JSON.stringify(pictureInfo(bytes)), JSON.stringify({ type: PHOTO_TYPE, width: 64, height: 48, animated: false }));
	check(`${name}.photo is of v${version}`, photoVersion(bytes), version);
	check(`${name}.photo is ${version < 3 ? 'an old' : 'no old'} one`, isOldPhoto(bytes), version < 3);
	for (const other of [1, 2, 3].filter((v) => v !== version))
		check(`${name}.photo is refused by v${other}`, versions[other].decode(bytes), null);
	const got = versions[version].decode(bytes);
	check(`${name}.photo decodes`, got && `${got.width}x${got.height}`, '64x48');
	let gray = true;
	for (let i = 0; i < got.data.length; i += 4)
		gray &&= got.data[i] === got.data[i + 1] && got.data[i] === got.data[i + 2];
	check(`${name}.photo is ${channels === 1 ? 'gray' : 'colour'}`, gray, channels === 1);
	check(`${name}.photo is opaque`, got.data.every((v, i) => i % 4 !== 3 || v === 255), true);
}

// all versions code the same picture
for (const name of ['photo', 'gray']) {
	const now = photo.decode(await file(`examples/pictures/${name}.photo`));
	for (const v of [1, 2])
		check(`${name}.photo looks the same in v${v}`, psnr(now, versions[v].decode(await file(`examples/pictures/${name}_v${v}.photo`))) > 45, true);
}

// coding a picture: all bit planes come back nearly as they were
const pic = picture(160, 120);
const whole = photo.encode(pic);
check('colour picture starts with B6', whole[0] === 0x42 && whole[1] === 0x36, true);
check('its size in the header', JSON.stringify(pictureInfo(whole)), JSON.stringify({ type: PHOTO_TYPE, width: 160, height: 120, animated: false }));
const back = photo.decode(whole);
check('decodes at its size', `${back.width}x${back.height}`, '160x120');
check('all bit planes are close to the picture', psnr(pic, back) > 40, true);

// a gray picture goes as gray: B5, and fewer bytes
const grayWhole = photo.encode(picture(160, 120, true));
check('gray picture starts with B5', grayWhole[0] === 0x42 && grayWhole[1] === 0x35, true);
check('gray picture takes fewer bytes', grayWhole.length < whole.length, true);

// a capacity is met exactly, and fewer bytes are what a smaller capacity
// makes: any first bytes decode
for (const capacity of [64, 300, 1000, 2048]) {
	const cut = photo.encode(pic, capacity);
	check(`capacity ${capacity} is met exactly`, cut?.length, capacity);
	check(`capacity ${capacity} is the first bytes of all of them`, same(cut, whole.subarray(0, capacity)), true);
	check(`capacity ${capacity} decodes`, !!photo.decode(cut), true);
}
// from 600 bytes on, this one arrives at its whole size
check('more bytes, better picture', psnr(pic, photo.decode(photo.encode(pic, 2048))) > psnr(pic, photo.decode(photo.encode(pic, 600))), true);

// with few bytes, only the coarser levels arrive, and it decodes smaller
const few = photo.decode(photo.encode(pic, 40));
check('a few bytes decode smaller', few.width < 160 && few.height < 120, true);

// maxPixels decodes only the coarser levels
const preview = photo.decode(whole, 4800);
check('maxPixels decodes smaller', preview.width * preview.height <= 4800 && preview.width < 160, true);
{
	// a small photo whose header claims 8192x4096
	const bomb = whole.slice();
	new DataView(bomb.buffer).setUint16(2, 8191, true);
	new DataView(bomb.buffer).setUint16(4, 4095, true);
	const shown = photo.decode(bomb, DECODED_MAX);
	check('a bomb is decoded at most to DECODED_MAX', shown && shown.width * shown.height <= DECODED_MAX && shown.width <= 2048, true);
}
check('maxPixels 1 gives the root image', photo.decode(whole, 1).width <= 2, true);

// refusals
check('too small a capacity', photo.encode(pic, 8), null);
check('too small a picture', photo.encode(picture(7, 7)), null);
check('nothing to decode', photo.decode(new Uint8Array(0)), null);
check('not a photo', photo.decode(new TextEncoder().encode('not a photo at all')), null);
check('only a header', photo.decode(whole.subarray(0, 6)), null);
let threw = false;
try {
	photo.encode({ width: 10, height: 10, data: new Uint8ClampedArray(10) });
} catch {
	threw = true;
}
check('pixels not RGBA', threw, true);

// what pictures.js takes for a PHOTO: B5 or B6, or A5 or A6 of v2, or F5 or F6 of v1, and a size PHOTO's encoder takes
const header = (letter, number, w, h) => Uint8Array.of(letter, number, (w - 1) & 255, (w - 1) >> 8, (h - 1) & 255, (h - 1) >> 8, 0, 0);
check('B6 640x488', pictureInfo(header(0x42, 0x36, 640, 488))?.width, 640);
check('B5 8x8', pictureInfo(header(0x42, 0x35, 8, 8))?.height, 8);
check('B7 is no PHOTO', pictureInfo(header(0x42, 0x37, 640, 488)), null);
check('C6 is no PHOTO', pictureInfo(header(0x43, 0x36, 640, 488)), null);
check('7 pixels wide is no PHOTO', pictureInfo(header(0x42, 0x36, 7, 488)), null);
check('16385 pixels high is no PHOTO', pictureInfo(header(0x42, 0x36, 8, 16385)), null);
check('more than 2^25 pixels is no PHOTO', pictureInfo(header(0x42, 0x36, 16384, 4096)), null);
check('2^25 pixels is a PHOTO', pictureInfo(header(0x42, 0x36, 8192, 4096))?.width, 8192);
check('text starting B6 is no PHOTO', pictureInfo(new TextEncoder().encode('B6 is a key on the keyboard')), null);
check('cut after two bytes is no PHOTO', pictureInfo(Uint8Array.of(0x42, 0x36)), null);
check('F6 of v1', pictureInfo(header(0x46, 0x36, 640, 488))?.width, 640);
check('F5 of v1', pictureInfo(header(0x46, 0x35, 8, 8))?.height, 8);
check('A6 of v2', pictureInfo(header(0x41, 0x36, 640, 488))?.width, 640);
check('A5 of v2', pictureInfo(header(0x41, 0x35, 8, 8))?.height, 8);
check('A7 is no PHOTO', pictureInfo(header(0x41, 0x37, 640, 488)), null);
check('F7 is no PHOTO', pictureInfo(header(0x46, 0x37, 640, 488)), null);

// the worker's answers
const loaded = { 1: 0, 2: 0 };
const answer = photoServer(async () => photo, async () => (++loaded[1], photoV1), async () => (++loaded[2], photoV2));
const coded = await answer({ encode: pic, capacity: 500 });
check('server encodes', coded.bytes?.length, 500);
const decoded = await answer({ decode: coded.bytes, maxPixels: -1 });
check('server decodes', decoded.image && `${decoded.image.width}x${decoded.image.height}`, '160x120');
check('server encodes as v3', photoVersion(coded.bytes), 3);
check('server leaves v1 and v2 unloaded until needed', loaded[1] + loaded[2], 0);
for (const v of [1, 2]) {
	const old = await file(`examples/pictures/photo_v${v}.photo`);
	for (let i = 0; i < 2; ++i)
		check(`server decodes a photo of v${v}`, same((await answer({ decode: old })).image.data, versions[v].decode(old).data), true);
	check(`server loads v${v} once`, loaded[v], 1);
}
check('server refuses garbage', (await answer({ decode: Uint8Array.of(1, 2, 3) })).image, null);
check('server answers nothing asked', (await answer({})).failed, 'nothing asked');
const broken = photoServer(async () => {
	throw new Error('no module');
});
check('server reports a module that fails to load', (await broken({ decode: whole })).failed, 'no module');

// what a photo is made of
check('default budget within the slider', BUDGET_MIN <= BUDGET_DEFAULT && BUDGET_DEFAULT <= BUDGET_MAX, true);
check('slider starts at the least', budgetAt(0, BUDGET_MIN, BUDGET_MAX), BUDGET_MIN);
check('slider ends at the most', budgetAt(STEPS, BUDGET_MIN, BUDGET_MAX), BUDGET_MAX);
check('slider halfway is the geometric mean', budgetAt(STEPS / 2, BUDGET_MIN, BUDGET_MAX), 8192);
check('slider clamps below', budgetAt(-5, BUDGET_MIN, BUDGET_MAX), BUDGET_MIN);
check('slider clamps above', budgetAt(STEPS + 5, BUDGET_MIN, BUDGET_MAX), BUDGET_MAX);
check('slider rises', [...Array(STEPS)].every((_, i) => budgetAt(i + 1, BUDGET_MIN, BUDGET_MAX) >= budgetAt(i, BUDGET_MIN, BUDGET_MAX)), true);
check('position of the default, within half a step', Math.abs(Math.log(budgetAt(positionOf(BUDGET_DEFAULT, BUDGET_MIN, BUDGET_MAX), BUDGET_MIN, BUDGET_MAX) / BUDGET_DEFAULT)) <= Math.log(BUDGET_MAX / BUDGET_MIN) / STEPS / 2, true);
check('position of too many bytes', positionOf(1 << 20, BUDGET_MIN, BUDGET_MAX), STEPS);
check('position of too few bytes', positionOf(10, BUDGET_MIN, BUDGET_MAX), 0);
check('position on a slider of one value', positionOf(500, 500, 500), STEPS);
check('slider of one value', budgetAt(300, 500, 500), 500);
check('PSNR of the same', psnrOf(Uint8Array.of(1, 2, 3, 0), Uint8Array.of(1, 2, 3, 9)), Infinity);
check('PSNR ignores alpha, one off in one channel of one pixel', psnrOf(Uint8Array.of(0, 0, 0, 0), Uint8Array.of(1, 0, 0, 255)).toFixed(3), (10 * Math.log10(3 * 255 * 255)).toFixed(3));
check('12 megapixels', photoSize(4032, 3024).join('x'), '1008x756');
check('wide panorama', photoSize(8000, 1000).join('x'), '2000x250');
check('already small enough', photoSize(640, 480).join('x'), '640x480');
check('one megapixel square', photoSize(1024, 1024).join('x'), '1024x1024');
check('24 megapixels', photoSize(6000, 4000).join('x'), '1200x800');
check('divided by five', photoDivisor(6000, 4000), 5);
check('nothing to divide', photoDivisor(640, 480), 1);
check('not a multiple', photoSize(4127, 3097).join('x'), '1031x774');
check('largest side', photoSize(2048, 512).join('x'), '2048x512');
check('just over a side', photoSize(2049, 100).join('x'), '1024x50');
const [w, h] = photoSize(3000, 4000);
check('portrait within the limits', w * h <= PIXELS_MAX && w <= SIDE_MAX && h <= SIDE_MAX, true);
// blocks of 2 by 2 of a picture 5 wide and 3 high: one column and one row left over
const gradient = Uint8Array.from({ length: 4 * 5 * 3 }, (_, i) => i % 4 === 3 ? 255 : 10 * (i >> 2) + i % 4);
check('averages of whole blocks', averaged(gradient, 5, 2, new Uint8ClampedArray(8)).join(), '30,31,32,255,50,51,52,255');
check('averages by one are the same', averaged(gradient, 5, 1, new Uint8ClampedArray(60)).join(), gradient.join());
check('averages put further on', averaged(gradient, 5, 2, new Uint8ClampedArray(12), 4).join(), '0,0,0,0,30,31,32,255,50,51,52,255');
check('averages rounded', averaged(Uint8Array.of(0, 0, 0, 255, 1, 0, 0, 255, 1, 1, 0, 255, 0, 0, 0, 255), 2, 2, new Uint8ClampedArray(4)).join(), '1,0,0,255');

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failed ? 1 : 0);
