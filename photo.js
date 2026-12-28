// Glue for the PHOTO WebAssembly module (photo.wasm, copied as it is from
// https://github.com/xdsopl/photo, v3): lossy wavelet compression of
// photos into bit planes, the most important first, so any first bytes of
// a coded photo decode, and the encoder stops where its capacity ends: one
// encode fits a photo into a number of bytes exactly. Browsers can't
// decode it, so the page decodes and codes through photoWorker(), in
// photo_worker.js; photoServer() is what the worker runs.
// PHOTO v1 and v2 (photo_v1.wasm and photo_v2.wasm, the same functions) are
// kept only to decode the photos sent before v3; nothing is made with them.
// They go, with isOldPhoto() and what uses it, once Rattlechan v1 is
// released (Open items in CLAUDE.md).

import { instantiate } from './wasm.js';

// the bytes the Compose tab's slider makes a photo of, from BUDGET_MIN to
// BUDGET_MAX, and the ones it starts at
export const BUDGET_MIN = 1 << 10;
export const BUDGET_MAX = 64 << 10;
export const BUDGET_DEFAULT = 16 << 10;
// the slider's positions, 0 to STEPS, logarithmic in bytes
export const STEPS = 1000;
// the most pixels a photo is made of, which bound the time and memory it
// takes, and the most on a side: a larger one is divided by a whole number
// (photoDivisor), so stations draw it in a thread right away (pictures.js,
// SHOWN_PIXELS and SHOWN_MAX); the bytes then say how much of it arrives
export const PIXELS_MAX = 1 << 20;
export const SIDE_MAX = 2048;
// the most pixels of a photo decoded, to show a received one or to make an
// attached one smaller: one of more gives its coarser levels, as decoding
// takes COLOR_BYTES a pixel, gigabytes for the largest PHOTO allows
export const DECODED_MAX = 1 << 22;
// the memory PHOTO v3's decoder takes at least for each pixel it decodes,
// of a photo in colour and of a gray one, as measured (v2's the same, v1's
// up to a fifth more)
const COLOR_BYTES = 56, GRAY_BYTES = 17;
// what PHOTO's encoder takes: 8 to 16384 pixels a side, at most 2^25
const SIDE_MIN = 8, SIDE_LIMIT = 16384, PIXELS_LIMIT = 2 ** 25;

// the version of PHOTO a coded photo is of, by its first letter: F for v1,
// A for v2, B for v3, the one new photos are made with
export const photoVersion = (bytes) => ({ 0x46: 1, 0x41: 2 })[bytes[0]] ?? 3;

// whether it is one of a version only still decoded
export const isOldPhoto = (bytes) => photoVersion(bytes) < 3;

// source as for instantiate() in wasm.js; without one, the module is
// fetched from next to this file
export async function loadPhoto(source) {
	const wasm = await instantiate(source ?? new URL('./photo.wasm', import.meta.url));
	// bytes into the module's memory, freed by the caller
	const copyIn = (bytes) => {
		const p = wasm.malloc(bytes.length);
		if (!p)
			throw new Error('out of memory');
		new Uint8Array(wasm.memory.buffer, p, bytes.length).set(bytes);
		return p;
	};
	// a result out of the module's memory, which it frees
	const copyOut = (p, length) => {
		const out = new Uint8Array(wasm.memory.buffer, p, length).slice();
		wasm.free(p);
		return out;
	};
	return {
		// The coded photo of an image { width, height, data } with RGBA data,
		// as ImageData has it, alpha ignored, as gray when every pixel is,
		// in at most capacity bytes (all of its bit planes without one), or
		// null when the encoder refuses it: a size it doesn't take, or a
		// capacity too small for its header and root image (about 16 bytes)
		encode({ width, height, data }, capacity = 0) {
			if (data.length !== 4 * width * height)
				throw new RangeError('expected RGBA data');
			if (width < SIDE_MIN || height < SIDE_MIN || width > SIDE_LIMIT || height > SIDE_LIMIT || width * height > PIXELS_LIMIT)
				return null;
			let gray = true;
			for (let i = 0; gray && i < data.length; i += 4)
				gray = data[i] === data[i + 1] && data[i] === data[i + 2];
			let pixels = data;
			if (gray) {
				pixels = new Uint8Array(width * height);
				for (let i = 0; i < pixels.length; ++i)
					pixels[i] = data[4 * i];
			}
			const input = copyIn(pixels);
			const output = wasm.encode(input, width, height, gray ? 1 : 4, capacity);
			wasm.free(input);
			return output ? copyOut(output, wasm.result_size()) : null;
		},
		// { width, height, data } with RGBA data of a coded photo, at most
		// maxPixels of it (only its coarser levels) unless negative, or null
		// when the decoder refuses it
		decode(bytes, maxPixels = -1) {
			if (!bytes.length)
				return null;
			const input = copyIn(bytes);
			const output = wasm.decode(input, bytes.length, maxPixels);
			wasm.free(input);
			if (!output)
				return null;
			const width = wasm.result_width(), height = wasm.result_height();
			return { width, height, data: new Uint8ClampedArray(copyOut(output, 4 * width * height).buffer) };
		},
	};
}

// the modules of PHOTO v1 and v2, to decode with
export const loadPhotoV1 = (source) => loadPhoto(source ?? new URL('./photo_v1.wasm', import.meta.url));
export const loadPhotoV2 = (source) => loadPhoto(source ?? new URL('./photo_v2.wasm', import.meta.url));

// The worker's side: answer(request) for
//   { encode: { width, height, data }, capacity } -> { bytes } (null when refused)
//   { decode: bytes, maxPixels }                  -> { image } (null when refused)
// or { failed: message }. Each module is loaded once, when first needed,
// by load() and, for photos of PHOTO v1 and v2, by loadV1() and loadV2().
export function photoServer(load = loadPhoto, loadV1 = loadPhotoV1, loadV2 = loadPhotoV2) {
	const once = (load) => {
		let loaded = null;
		return () => loaded ??= load().catch((err) => {
			loaded = null;
			throw err;
		});
	};
	const module = once(load), modules = { 1: once(loadV1), 2: once(loadV2), 3: module };
	return async (req) => {
		try {
			if (req.encode)
				return { bytes: (await module()).encode(req.encode, req.capacity ?? 0) };
			if (req.decode)
				return { image: (await modules[photoVersion(req.decode)]()).decode(req.decode, req.maxPixels ?? -1) };
			return { failed: 'nothing asked' };
		} catch (err) {
			return { failed: String(err.message ?? err) };
		}
	};
}

// The page's side: one worker (photo_worker.js), started when first asked
// and again after it failed. encode(image, capacity) resolves to the coded
// bytes or null, drawable(bytes, maxPixels) to a PNG Blob of the decoded
// photo, for an img element, or null when the decoder refuses it; both
// reject when the worker fails. The worker makes the PNG where it has
// OffscreenCanvas, the page otherwise.
let worker = null;
const pending = new Map();
let nextId = 0;

function ask(req, transfer = []) {
	if (!worker) {
		worker = new Worker(new URL('./photo_worker.js', import.meta.url), { type: 'module' });
		worker.onmessage = (e) => {
			const p = pending.get(e.data.id);
			pending.delete(e.data.id);
			if (e.data.failed)
				p?.reject(new Error(e.data.failed));
			else
				p?.resolve(e.data);
		};
		worker.onerror = (e) => {
			worker.terminate();
			worker = null;
			for (const p of pending.values())
				p.reject(new Error(e.message || 'photo worker failed'));
			pending.clear();
		};
	}
	const id = ++nextId;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject });
		worker.postMessage({ ...req, id }, transfer);
	});
}

// RGBA pixels as a PNG Blob, on the page
async function pngOf({ width, height, data }) {
	const canvas = Object.assign(document.createElement('canvas'), { width, height });
	canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
	return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

export const photoWorker = Object.freeze({
	encode: async (image, capacity) => (await ask({ encode: image, capacity })).bytes,
	// { width, height, data } with RGBA data, or null when refused
	decode: async (bytes, maxPixels = -1) => (await ask({ decode: bytes, maxPixels, raw: true })).image,
	drawable: async (bytes, maxPixels = -1) => {
		const r = await ask({ decode: bytes, maxPixels });
		return r.png ?? (r.image ? pngOf(r.image) : null);
	},
});

// the smallest whole number to divide width and height by for at most
// PIXELS_MAX pixels and at most SIDE_MAX on a side
export function photoDivisor(width, height) {
	let d = 1;
	while (Math.floor(width / d) * Math.floor(height / d) > PIXELS_MAX || Math.floor(width / d) > SIDE_MAX || Math.floor(height / d) > SIDE_MAX)
		++d;
	return d;
}

// the memory decoding a photo of width by height takes at least, at most
// DECODED_MAX pixels of it: the decoder leaves out finer levels, each
// twice as wide and high, until it has no more
export function photoMemory(width, height, gray) {
	while (width * height > DECODED_MAX) {
		width = Math.ceil(width / 2);
		height = Math.ceil(height / 2);
	}
	return width * height * (gray ? GRAY_BYTES : COLOR_BYTES);
}

// width and height divided by photoDivisor(), as a photo is made of
export function photoSize(width, height) {
	const d = photoDivisor(width, height);
	return [Math.max(1, Math.floor(width / d)), Math.max(1, Math.floor(height / d))];
}

// The averages of the d by d blocks of RGBA data, width pixels wide, put
// into out from index at on; pixels right of the last whole block and rows
// under it are left out. Every pixel counts the same, so nothing aliases
// as when drawn smaller at once, and nothing blurs twice as when halved
// first and then drawn at a size between.
export function averaged(data, width, d, out, at = 0) {
	const w = Math.floor(width / d), h = Math.floor(data.length / (4 * width * d));
	const n = d * d, half = n >> 1;
	for (let y = 0; y < h; ++y) {
		for (let x = 0; x < w; ++x) {
			let r = half, g = half, b = half, a = half;
			for (let j = 0; j < d; ++j) {
				let p = 4 * ((y * d + j) * width + x * d);
				for (let i = 0; i < d; ++i, p += 4) {
					r += data[p];
					g += data[p + 1];
					b += data[p + 2];
					a += data[p + 3];
				}
			}
			out[at++] = r / n | 0;
			out[at++] = g / n | 0;
			out[at++] = b / n | 0;
			out[at++] = a / n | 0;
		}
	}
	return out;
}

// The bytes at a position of the slider, from min to max, logarithmic, so
// each step is the same share more; max at least min
export function budgetAt(position, min, max) {
	const p = Math.min(Math.max(position, 0), STEPS) / STEPS;
	return Math.round(min * Math.pow(max / min, p));
}

// the slider's position nearest to a number of bytes
export function positionOf(bytes, min, max) {
	if (max <= min)
		return STEPS;
	const b = Math.min(Math.max(bytes, min), max);
	return Math.round(STEPS * Math.log(b / min) / Math.log(max / min));
}

// PSNR in dB of RGBA data b against a, over red, green and blue, Infinity
// when they are the same
export function psnr(a, b) {
	let sum = 0;
	for (let i = 0; i < a.length; i += 4) {
		for (let c = 0; c < 3; ++c) {
			const d = a[i + c] - b[i + c];
			sum += d * d;
		}
	}
	return sum ? 10 * Math.log10(255 * 255 * (3 * a.length / 4) / sum) : Infinity;
}
