// Worker running the VOICE modules off the main thread (voice.js,
// voiceServer()): messages in are { id, encode, rate, bitrate },
// { id, decode, version } or { id, recode }, answered with the same id; a WAV file is handed over,
// not copied.

import { voiceServer } from './voice.js';

const answer = voiceServer();

onmessage = async (e) => {
	const r = await answer(e.data);
	postMessage({ ...r, id: e.data.id }, r.wav ? [r.wav.buffer] : []);
};
