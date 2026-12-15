// Worker running the PHOTO module off the main thread (photo.js,
// photoServer()): messages in are { id, encode, capacity } or
// { id, decode, maxPixels, raw }, answered with the same id. A decoded
// photo goes back as a PNG Blob where the worker has OffscreenCanvas and
// raw isn't asked, else as its RGBA pixels, handed over, not copied.

import { photoServer } from './photo.js';

const answer = photoServer();

onmessage = async (e) => {
	const r = await answer(e.data);
	if (r.image && !e.data.raw && typeof OffscreenCanvas !== 'undefined') {
		try {
			const { width, height, data } = r.image;
			const canvas = new OffscreenCanvas(width, height);
			canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
			postMessage({ png: await canvas.convertToBlob({ type: 'image/png' }), id: e.data.id });
			return;
		} catch {}
	}
	postMessage({ ...r, id: e.data.id }, r.image ? [r.image.data.buffer] : []);
};
