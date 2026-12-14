// Tests for photo.js. Run with: node photo_test.mjs
// examples/pictures/photo.photo and gray.photo were made with PHOTO v1's
// encoder, all bit planes, from photo.jpg and from photo.jpg in gray.

import { readFile } from 'node:fs/promises';
import { loadPhoto, photoServer, photoSize, BUDGETS, BUDGET_DEFAULT, PIXELS_MAX, SIDE_MAX } from './photo.js';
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

// PSNR of b against a, over red, green and blue
function psnr(a, b) {
	let sum = 0;
	for (let i = 0; i < a.data.length; ++i)
		if (i % 4 !== 3)
			sum += (a.data[i] - b.data[i]) ** 2;
	return 10 * Math.log10(255 ** 2 / (sum / (a.data.length * 3 / 4)));
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// the examples, made by PHOTO's own encoder
for (const [name, channels] of [['photo', 3], ['gray', 1]]) {
	const bytes = await file(`examples/pictures/${name}.photo`);
	check(`${name}.photo is a PHOTO`, JSON.stringify(pictureInfo(bytes)), JSON.stringify({ type: PHOTO_TYPE, width: 64, height: 48, animated: false }));
	const got = photo.decode(bytes);
	check(`${name}.photo decodes`, got && `${got.width}x${got.height}`, '64x48');
	let gray = true;
	for (let i = 0; i < got.data.length; i += 4)
		gray &&= got.data[i] === got.data[i + 1] && got.data[i] === got.data[i + 2];
	check(`${name}.photo is ${channels === 1 ? 'gray' : 'colour'}`, gray, channels === 1);
	check(`${name}.photo is opaque`, got.data.every((v, i) => i % 4 !== 3 || v === 255), true);
}

// coding a picture: all bit planes come back nearly as they were
const pic = picture(160, 120);
const whole = photo.encode(pic);
check('colour picture starts with F6', whole[0] === 0x46 && whole[1] === 0x36, true);
check('its size in the header', JSON.stringify(pictureInfo(whole)), JSON.stringify({ type: PHOTO_TYPE, width: 160, height: 120, animated: false }));
const back = photo.decode(whole);
check('decodes at its size', `${back.width}x${back.height}`, '160x120');
check('all bit planes are close to the picture', psnr(pic, back) > 40, true);

// a gray picture goes as gray: F5, and fewer bytes
const grayWhole = photo.encode(picture(160, 120, true));
check('gray picture starts with F5', grayWhole[0] === 0x46 && grayWhole[1] === 0x35, true);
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

// what pictures.js takes for a PHOTO: F5 or F6 and a size PHOTO's encoder takes
const header = (letter, number, w, h) => Uint8Array.of(letter, number, (w - 1) & 255, (w - 1) >> 8, (h - 1) & 255, (h - 1) >> 8, 0, 0);
check('F6 640x488', pictureInfo(header(0x46, 0x36, 640, 488))?.width, 640);
check('F5 8x8', pictureInfo(header(0x46, 0x35, 8, 8))?.height, 8);
check('F7 is no PHOTO', pictureInfo(header(0x46, 0x37, 640, 488)), null);
check('G6 is no PHOTO', pictureInfo(header(0x47, 0x36, 640, 488)), null);
check('7 pixels wide is no PHOTO', pictureInfo(header(0x46, 0x36, 7, 488)), null);
check('16385 pixels high is no PHOTO', pictureInfo(header(0x46, 0x36, 8, 16385)), null);
check('more than 2^25 pixels is no PHOTO', pictureInfo(header(0x46, 0x36, 16384, 4096)), null);
check('2^25 pixels is a PHOTO', pictureInfo(header(0x46, 0x36, 8192, 4096))?.width, 8192);
check('text starting F6 is no PHOTO', pictureInfo(new TextEncoder().encode('F6 is a key on the keyboard')), null);
check('cut after two bytes is no PHOTO', pictureInfo(Uint8Array.of(0x46, 0x36)), null);

// the worker's answers
const answer = photoServer(async () => photo);
const coded = await answer({ encode: pic, capacity: 500 });
check('server encodes', coded.bytes?.length, 500);
const decoded = await answer({ decode: coded.bytes, maxPixels: -1 });
check('server decodes', decoded.image && `${decoded.image.width}x${decoded.image.height}`, '160x120');
check('server refuses garbage', (await answer({ decode: Uint8Array.of(1, 2, 3) })).image, null);
check('server answers nothing asked', (await answer({})).failed, 'nothing asked');
const broken = photoServer(async () => {
	throw new Error('no module');
});
check('server reports a module that fails to load', (await broken({ decode: whole })).failed, 'no module');

// what a photo is made of
check('budgets are rising', BUDGETS.every((b, i) => !i || b > BUDGETS[i - 1]), true);
check('default budget is one of them', BUDGETS.includes(BUDGET_DEFAULT), true);
check('12 megapixels', photoSize(4032, 3024).join('x'), '1008x756');
check('wide panorama', photoSize(8000, 1000).join('x'), '1000x125');
check('already small enough', photoSize(640, 480).join('x'), '640x480');
check('one megapixel square', photoSize(1024, 1024).join('x'), '1024x1024');
check('just over a side', photoSize(1025, 100).join('x'), '512x50');
const [w, h] = photoSize(3000, 4000);
check('portrait within the limits', w * h <= PIXELS_MAX && w <= SIDE_MAX && h <= SIDE_MAX, true);

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failed ? 1 : 0);
