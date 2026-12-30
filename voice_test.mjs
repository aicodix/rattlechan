// Tests for voice.js. Run with: node voice_test.mjs
// Both modules code a synthetic voice and decode each other's, any first
// bytes are what a lower bitrate gives, the decoder refuses what it can't
// take, VOICE's own example decodes as on its page, and that of v1 by the
// module of v1, the worker's side answers, and a Voice of either goes into a
// post and back as it is.

import { readFile } from 'node:fs/promises';
import { loadVoice, loadVoiceV1, voiceServer, wav, bitrateOf, bitrateAt, stepOf, peel, louder, RATES, BITRATE_MIN, BITRATE_MAX, BITRATE_STEPS, BITRATE_DEFAULT, SECONDS_MAX } from './voice.js';
import { attachment, compose } from './sender.js';
import { fileOf } from './render.js';
import * as R from './records.js';

const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

// a voice of harmonics, its pitch gliding from 110 to 160 Hz, its loudness
// rising and falling twice a second, between two pauses
function speech(rate, seconds = 2) {
	const out = new Float32Array(Math.round(rate * seconds));
	const pause = rate / 4;
	let phase = 0;
	for (let i = pause; i < out.length - pause; ++i) {
		const t = (i - pause) / (out.length - 2 * pause);
		phase += 2 * Math.PI * (110 + 50 * t) / rate;
		const loud = 0.5 - 0.5 * Math.cos(2 * Math.PI * 2 * i / rate);
		let v = 0;
		for (let h = 1; h <= 20; ++h)
			v += Math.sin(h * phase) / h;
		out[i] = 0.1 * loud * v;
	}
	return out;
}

const load = (rate) => readFile(new URL(`./voice_${rate}.wasm`, import.meta.url));
const voices = Object.fromEntries(await Promise.all(RATES.map(async (rate) => [rate, await loadVoice(rate, await load(rate))])));

check('the slider starts at the least', bitrateAt(0), BITRATE_MIN);
{
	const quiet = Float32Array.from({ length: 48000 }, (_, i) => 0.05 * Math.sin(i / 10));
	const { samples: up, gain } = louder(quiet);
	check('a quiet voice made louder', Math.abs(Math.max(...up) - 0.9) < 0.01, true);
	check('by the gain it says', Math.abs(up[1234] - quiet[1234] * gain) < 1e-6, true);
	const clicked = quiet.slice();
	clicked[100] = 1;
	check('a click isn\'t clipped', louder(clicked).samples[100], 1);
	check('it holds the gain back', louder(clicked).gain, 1);
	const beyond = louder(Float32Array.of(0.5, -2));
	check('beyond 1 made quieter, not clipped', Math.abs(beyond.samples[1] + 0.9) < 1e-6 && Math.abs(beyond.samples[0] - 0.225) < 1e-6, true);
	check('silence is raised at most by maxGain', louder(new Float32Array(100).fill(0.001)).gain, 32);
	check('a loud voice is never made quieter', louder(Float32Array.of(1, -1, 0.99, 0.5)).gain, 1);
	check('nothing stays nothing', louder(new Float32Array(0)).samples.length, 0);
	check('digital silence stays', louder(new Float32Array(9)).gain, 1);
}
check('the slider ends at the most', bitrateAt(BITRATE_STEPS), BITRATE_MAX);
check('the default bitrate is a step', bitrateAt(stepOf(BITRATE_DEFAULT)), BITRATE_DEFAULT);
check('steps of a tenth of an octave', [0, 5, 20, 25, 35, 45].map(bitrateAt).join(), '125,177,500,707,1414,2828');
check('the step nearest to 700', stepOf(700), 25);
check('steps clamp', [bitrateAt(-1), bitrateAt(99), stepOf(100), stepOf(99999)].join(), `${BITRATE_MIN},${BITRATE_MAX},0,${BITRATE_STEPS}`);

for (const rate of RATES) {
	const V = voices[rate];
	check(`${rate}: its rate`, V.rate, rate);
	check(`${rate}: up to a minute`, V.samplesMax, rate * SECONDS_MAX);
	const samples = speech(rate);
	const coded = V.encode(samples, 1000);
	check(`${rate}: at most the bitrate`, coded.length <= 1000 * 2 / 8, true);
	check(`${rate}: bitrate of it`, bitrateOf(coded.length, 2) <= 1000, true);
	// the first bytes of a higher bitrate are a lower one
	const more = V.encode(samples, 4000);
	check(`${rate}: peeled`, hex(more.subarray(0, coded.length)), hex(coded));
	for (const step of [0, 7, 16, 23, 38])
		check(`${rate}: peeled to step ${step}`, hex(peel(V.encode(samples, BITRATE_MAX), bitrateAt(step), samples.length, rate)), hex(V.encode(samples, bitrateAt(step))));
	check(`${rate}: peeled above what it has`, peel(coded, 4000, samples.length, rate).length, coded.length);
	for (const other of RATES) {
		const out = voices[other].decode(coded);
		check(`${rate} decoded at ${other}: its length`, Math.abs(out.length / other - 2) < 0.02, true);
		let peak = 0;
		for (const s of out)
			peak = Math.max(peak, Math.abs(s));
		check(`${rate} decoded at ${other}: it sounds`, peak > 0.01 && peak < 1, true);
	}
	// samples beyond a minute are left out
	check(`${rate}: longer than a minute`, Math.abs(V.decode(V.encode(new Float32Array(rate * 61), 500)).length / rate - SECONDS_MAX) < 0.02, true);
	check(`${rate}: nothing`, V.decode(new Uint8Array(0)), null);
	check(`${rate}: too few bytes`, V.decode(coded.subarray(0, 1)), null);
}

// VOICE's example "test one two", coded at 4000 bit/s, as its page decodes it
const example = new Uint8Array(await readFile(new URL('./examples/audio/test.voice', import.meta.url)));
const decoded = voices[48000].decode(example);
check('the example at 48000', decoded.length, 59039);
// the same coded by VOICE v1, which only its own module may decode: v2 takes
// some voices of v1 for its own and makes noise of them
const voiceV1 = await loadVoiceV1(await readFile(new URL('./voice_v1_48000.wasm', import.meta.url)));
const exampleV1 = new Uint8Array(await readFile(new URL('./examples/audio/test_v1.voice', import.meta.url)));
const peak = (samples) => samples.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
check('the example sounds', peak(decoded) > 0.01 && peak(decoded) < 1, true);
check('the example of v1', voiceV1.decode(exampleV1).length, 59039);
check('the example of v1 sounds', peak(voiceV1.decode(exampleV1)) > 0.01 && peak(voiceV1.decode(exampleV1)) < 1, true);
check('the example at 44100', Math.abs(voices[44100].decode(example).length / 44100 - 59039 / 48000) < 0.01, true);
check('the example peeled to 500 bit/s', voices[48000].decode(example.subarray(0, Math.floor(500 * 59039 / 48000 / 8))).length, 59039);
// the same samples from a module used for another voice before
voices[48000].encode(speech(48000, 3), 2000);
const again = voices[48000].decode(example);
check('the example again', again.every((x, i) => x === decoded[i]), true);

// what the worker answers, each module loaded once, decoding by one loaded
{
	const asked = [];
	const answer = voiceServer(async (rate) => {
		asked.push(rate);
		return voices[rate];
	});
	const samples = speech(44100);
	const coded = await answer({ encode: samples, rate: 44100, bitrate: 1000 });
	check('server: encodes', hex(coded.bytes), hex(voices[44100].encode(samples, 1000)));
	const got = await answer({ decode: coded.bytes });
	check('server: decodes by the one loaded', asked.join(), '44100');
	check('server: its length', Math.abs(got.seconds - 2) < 0.02, true);
	check('server: a WAV of it', hex(got.wav), hex(wav(voices[44100].decode(coded.bytes), 44100)));
	check('server: refused', (await answer({ decode: new Uint8Array(1) })).wav, null);
	await answer({ encode: samples, rate: 44100, bitrate: 500 });
	check('server: loaded once', asked.join(), '44100');
	check('server: a rate it lacks', typeof (await answer({ encode: samples, rate: 16000, bitrate: 500 })).failed, 'string');
	const fresh = voiceServer(async (rate) => voices[rate]);
	check('server: decodes at 48000 when none is loaded', (await fresh({ decode: example })).seconds, 59039 / 48000);
	// a voice of v1 by its own module, loaded only when the first one comes
	let loadedV1 = 0;
	const both = voiceServer(async (rate) => voices[rate], async () => (++loadedV1, voiceV1));
	await both({ decode: example, version: 2 });
	check('server: v1 unloaded until needed', loadedV1, 0);
	for (let i = 0; i < 2; ++i)
		check('server: decodes a voice of v1', hex((await both({ decode: exampleV1, version: 1 })).wav), hex(wav(voiceV1.decode(exampleV1), 48000)));
	check('server: v1 loaded once', loadedV1, 1);
	check('server: v2 after v1', hex((await both({ decode: example, version: 2 })).wav), hex(wav(voices[48000].decode(example), 48000)));
	// a voice of v1 coded anew as v2, in as many bytes, to save it
	for (const n of [exampleV1.length, 150, 20]) {
		const old = exampleV1.subarray(0, n);
		const { bytes } = await both({ recode: old });
		check(`server: ${n} bytes of v1 as v2, no larger`, bytes.length > 0 && bytes.length <= n, true);
		const [was, is] = [voiceV1.decode(old), voices[48000].decode(bytes)];
		const rms = (s) => Math.sqrt(s.reduce((sum, x) => sum + x * x, 0) / s.length);
		check(`server: ${n} bytes of v1 as v2, its length`, is.length, was.length);
		check(`server: ${n} bytes of v1 as v2, about as loud`, Math.abs(rms(is) / rms(was) - 1) < 0.25, true);
	}
	check('server: v1 refused, not recoded', (await both({ recode: exampleV1.subarray(0, 1) })).bytes, null);
	check('server: nothing asked', (await fresh({})).failed, 'nothing asked');
}

// a WAV file of the samples
{
	const w = wav(Float32Array.of(0, 0.5, -1, 2), 44100);
	const v = new DataView(w.buffer);
	check('WAV: RIFF', String.fromCharCode(...w.subarray(0, 4)), 'RIFF');
	check('WAV: its length', v.getUint32(4, true), w.length - 8);
	check('WAV: its rate', v.getUint32(24, true), 44100);
	check('WAV: data', v.getUint32(40, true), 8);
	check('WAV: samples, made quieter instead of clipped', [1, 2, 3, 4].map((i) => v.getInt16(42 + i * 2, true)).join(), '0,8192,-16383,32767');
}

// as a post part: a Voice record, never told by its bytes
{
	const part = attachment(example, { voice: 2 });
	check('attached as a Voice', part[0], R.T.VOICE);
	check('without voice, not a Voice', attachment(example)[0], R.T.MIME);
	const parsed = R.parse(compose({ kind: 'message', parts: [part] }));
	check('a Voice in a post', parsed[0].type, R.T.VOICE);
	check('as it was', hex(parsed[0].body), hex(example));
	check('saved as .voice', /^[0-9a-f]+\.voice$/.test(fileOf(parsed[0]).name), true);
	const old = R.parse(compose({ kind: 'message', parts: [attachment(exampleV1, { voice: 1 })] }))[0];
	check('a Voice of v1 in a post', old.type, R.T.VOICE_V1);
	check('of v1 as it was', hex(old.body), hex(exampleV1));
	check('of v1 saved as .v1.voice', /^[0-9a-f]+\.v1\.voice$/.test(fileOf(old).name), true);
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failed ? 1 : 0);
