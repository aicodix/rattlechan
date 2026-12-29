// Glue for the VOICE WebAssembly modules (voice_*.wasm, copied as they are
// from https://github.com/xdsopl/voice, v2): a harmonic speech codec for
// store and forward, a few hundred bits per second up to a few thousand.
// The coded voice has no header: the Voice record (SPEC.md) says what its
// bytes are. Any first bytes of it are what an encoder at a lower bitrate
// writes. Each module holds one voice at a time, up to SECONDS_MAX.
// The page codes and decodes through voiceWorker(), in voice_worker.js,
// as a minute takes seconds; voiceServer() is what the worker runs.
// VOICE v1 (voice_v1_48000.wasm, the same functions) is kept only to decode
// the voices sent before v2, which their record tells, to play them or to
// code them anew as v2 when saved; nothing is coded with it. It goes, with loadVoiceV1() and what uses it, once Rattlechan v1 is
// released (Open items in CLAUDE.md).

import { instantiate } from './wasm.js';

export const RATES = Object.freeze([44100, 48000]);
export const SECONDS_MAX = 60;
// bits per second the Compose tab's slider offers, from BITRATE_MIN to
// BITRATE_MAX in steps of a tenth of an octave, as on VOICE's page, and
// the one it starts at; a recording is coded once at BITRATE_MAX and
// peeled to the others
export const BITRATE_MIN = 125;
export const BITRATE_MAX = 4000;
export const BITRATE_STEPS = 50;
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

// the module of VOICE v1, to decode with, at 48000 only, as a voice decodes
// at any rate
export const loadVoiceV1 = (source) => loadVoice(48000, source ?? new URL('./voice_v1_48000.wasm', import.meta.url));

// The worker's side: answer(request) for
//   { encode: samples, rate, bitrate }  -> { bytes } (null without a voice)
//   { decode: bytes, version }          -> { seconds, wav } (null when refused)
//   { recode: bytes }                   -> { bytes } (null when refused)
// or { failed: message }. Each module is loaded once, by load(rate); a
// voice is decoded by one already loaded, as each holds tens of MB, else
// by the one for 48000, and one of version 1 by its own, by loadV1().
// recode takes a voice of version 1 and codes it anew as v2, in at most as
// many bytes.
export function voiceServer(load = loadVoice, loadV1 = loadVoiceV1) {
	const loaded = new Map();
	let v1 = null;
	const voiceV1 = () => v1 ??= loadV1().catch((err) => {
		v1 = null;
		throw err;
	});
	const voiceFor = (rate) => {
		if (!loaded.has(rate))
			loaded.set(rate, load(rate).catch((err) => {
				loaded.delete(rate);
				throw err;
			}));
		return loaded.get(rate);
	};
	return async (req) => {
		try {
			if (req.encode)
				return { bytes: (await voiceFor(req.rate)).encode(req.encode, req.bitrate) };
			if (req.decode) {
				const v = await (req.version === 1 ? voiceV1() : loaded.values().next().value ?? voiceFor(48000));
				const samples = v.decode(req.decode);
				return samples ? { seconds: samples.length / v.rate, wav: wav(samples, v.rate) } : { seconds: 0, wav: null };
			}
			if (req.recode) {
				const samples = (await voiceV1()).decode(req.recode);
				const v = samples && await voiceFor(48000);
				const bytes = v && v.encode(samples, BITRATE_MAX)?.slice(0, req.recode.length);
				return { bytes: bytes && v.decode(bytes) ? bytes : null };
			}
			return { failed: 'nothing asked' };
		} catch (err) {
			return { failed: String(err.message ?? err) };
		}
	};
}

// The page's side: one worker (voice_worker.js), started when first asked
// and again after it failed. encode(samples, rate, bitrate) resolves to the
// coded bytes or null, decode(bytes, version) to { seconds, wav } or
// null, recode(bytes) to a voice of v1 as v2 or null; all reject when the
// worker fails. The samples are copied, so they stay.
let worker = null;
const pending = new Map();
let nextId = 0;

function ask(req, transfer = []) {
	if (!worker) {
		worker = new Worker(new URL('./voice_worker.js', import.meta.url), { type: 'module' });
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
				p.reject(new Error(e.message || 'voice worker failed'));
			pending.clear();
		};
	}
	const id = ++nextId;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject });
		worker.postMessage({ ...req, id }, transfer);
	});
}

export const voiceWorker = Object.freeze({
	encode: async (samples, rate, bitrate) => (await ask({ encode: samples, rate, bitrate })).bytes,
	decode: async (bytes, version = 2) => {
		const r = await ask({ decode: bytes, version });
		return r.wav ? { seconds: r.seconds, wav: r.wav } : null;
	},
	recode: async (bytes) => (await ask({ recode: bytes })).bytes,
});

// bits per second of a coded voice of length bytes lasting seconds
export const bitrateOf = (length, seconds) => seconds > 0 ? Math.round(length * 8 / seconds) : 0;

// the bitrate at a step of the slider, 0 to BITRATE_STEPS
export const bitrateAt = (step) => Math.round(BITRATE_MIN * 2 ** (Math.min(Math.max(step, 0), BITRATE_STEPS) / 10));

// the step of the slider nearest to a bitrate
export const stepOf = (bitrate) => Math.min(Math.max(Math.round(10 * Math.log2(bitrate / BITRATE_MIN)), 0), BITRATE_STEPS);

// A coded voice of length samples at rate peeled to a bitrate: its first
// bytes, as many as an encoder at that bitrate writes over its length, all
// of it when it has fewer, as VOICE's page peels them
export const peel = (coded, bitrate, length, rate) => coded.subarray(0, Math.min(coded.length, Math.max(1, Math.floor(bitrate * length / rate / 8))));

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

// Recorded samples made as loud as they can be: scaled so the loudest,
// all but the loudest thousandth (a click doesn't count), reach target,
// at most by maxGain, never made quieter, and clipped to -1 to 1. The
// receiver's microphone has no automatic gain, which the modem wants, so
// a voice can come in quiet, as on an iPhone. Returns { samples, gain }.
export function louder(samples, target = 0.9, maxGain = 32) {
	if (!samples.length)
		return { samples, gain: 1 };
	const N = 16384;
	const bins = new Uint32Array(N);
	for (const x of samples)
		++bins[Math.min(N - 1, Math.floor(Math.abs(x) * N))];
	let rest = Math.floor(samples.length / 1000), i = N - 1;
	while (i > 0 && rest >= bins[i])
		rest -= bins[i--];
	const peak = (i + 1) / N;
	const gain = Math.min(maxGain, Math.max(1, target / peak));
	const out = new Float32Array(samples.length);
	for (let j = 0; j < samples.length; ++j)
		out[j] = Math.min(1, Math.max(-1, samples[j] * gain));
	return { samples: out, gain };
}
