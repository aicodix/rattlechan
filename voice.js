// Glue for the VOICE WebAssembly modules (voice_*.wasm, copied as they are
// from https://github.com/xdsopl/voice, v1): a harmonic speech codec for
// store and forward, a few hundred bits per second up to a few thousand.
// The coded voice has no header: the Voice record (SPEC.md) says what its
// bytes are. Any first bytes of it are what an encoder at a lower bitrate
// writes. Each module holds one voice at a time, up to SECONDS_MAX.

import { instantiate } from './wasm.js';

export const RATES = Object.freeze([44100, 48000]);
export const SECONDS_MAX = 60;
// bits per second the Compose tab offers, and the one it starts at
export const BITRATES = Object.freeze([500, 700, 1000, 1400, 2000, 2800, 4000]);
export const BITRATE_DEFAULT = 1000;
// the noise in voiced frames at this share of what was analyzed, as on
// VOICE's page
const NOISE = 0.5;

function checkRate(rate) {
	if (!RATES.includes(rate))
		throw new RangeError(`rate must be one of ${RATES.join(', ')}`);
}

// rate: 44100 or 48000. source as for instantiate() in wasm.js; without
// one, the module is fetched from next to this file.
export async function loadVoice(rate, source) {
	checkRate(rate);
	const wasm = await instantiate(source ?? new URL(`./voice_${rate}.wasm`, import.meta.url));
	wasm.__wasm_call_ctors();
	const audioMax = wasm.audio_max();
	const codedMax = wasm.coded_max();
	return {
		rate,
		// the most samples encode() takes
		samplesMax: audioMax,
		// the coded voice of samples at rate, at most bitrate bits per
		// second, or null when they hold no voice; samples beyond
		// samplesMax are left out
		encode(samples, bitrate = BITRATE_DEFAULT) {
			const length = Math.min(samples.length, audioMax);
			new Float32Array(wasm.memory.buffer, wasm.audio(), length).set(samples.subarray(0, length));
			if (wasm.analyze(length) < 0)
				return null;
			const bytes = wasm.encode(bitrate, 0, NOISE);
			return bytes > 0 ? new Uint8Array(wasm.memory.buffer, wasm.coded(), bytes).slice() : null;
		},
		// the samples at rate of a coded voice, or null when the decoder
		// refuses it (too few bytes, or no voice at all)
		decode(bytes) {
			if (!bytes.length || bytes.length > codedMax)
				return null;
			new Uint8Array(wasm.memory.buffer, wasm.coded(), bytes.length).set(bytes);
			const count = wasm.decode(bytes.length);
			return count < 0 ? null : new Float32Array(wasm.memory.buffer, wasm.synthesis(), count).slice();
		},
	};
}

// the module for rate, loaded once
const loaded = new Map();
export function voiceFor(rate) {
	if (!loaded.has(rate))
		loaded.set(rate, loadVoice(rate).catch((err) => {
			loaded.delete(rate);
			throw err;
		}));
	return loaded.get(rate);
}

// a module to decode with: one already loaded, as each holds tens of MB,
// else the one for 48000
export const anyVoice = () => loaded.values().next().value ?? voiceFor(48000);

// bits per second of a coded voice of length bytes lasting seconds
export const bitrateOf = (length, seconds) => seconds > 0 ? Math.round(length * 8 / seconds) : 0;

// samples at rate as a mono 16-bit WAV file, for an audio element to play
export function wav(samples, rate) {
	const out = new Uint8Array(44 + samples.length * 2);
	const v = new DataView(out.buffer);
	const ascii = (at, s) => [...s].forEach((c, i) => out[at + i] = c.charCodeAt(0));
	ascii(0, 'RIFF');
	v.setUint32(4, 36 + samples.length * 2, true);
	ascii(8, 'WAVEfmt ');
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, rate, true);
	v.setUint32(28, rate * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	ascii(36, 'data');
	v.setUint32(40, samples.length * 2, true);
	for (let i = 0; i < samples.length; ++i)
		v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
	return out;
}
