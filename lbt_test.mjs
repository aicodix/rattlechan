// Tests for lbt.js. Run with: node lbt_test.mjs
// Synthetic audio at 48000 Hz: silence as with the squelch closed, white
// noise as with it open on an idle channel, a voice of harmonics and a
// Rattlechan frame over that noise, measured by the ROBUSTO decoder as the
// worker does.

import { readFile } from 'node:fs/promises';
import { channel, backoff, SILENT, HOLD, WARMUP } from './lbt.js';
import { loadEncoder, loadDecoder } from './robusto.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

const RATE = 48000;
const DECODER = await readFile(new URL('./robusto_decoder_48000.wasm', import.meta.url));
// about as often as the decoder worker reports
const STEP = 8192;
let seed = 1;
const random = () => {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	return (seed >>> 0) / 4294967296;
};
const noise = (n, amplitude) => Float32Array.from({ length: n }, () => (random() * 2 - 1) * amplitude);
const voice = (n, amplitude, from = 0) => Float32Array.from({ length: n }, (_, i) => {
	const t = (from + i) / RATE;
	let s = 0;
	for (let h = 2; h <= 16; ++h)
		s += Math.sin(2 * Math.PI * 150 * h * t) / h;
	return amplitude * s * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
});
const mix = (...parts) => parts.reduce((a, b) => a.map((v, i) => v + (b[i] ?? 0)));

// one station listening: audio in steps, the channel told after each,
// returning what it said at the end of each step
async function listen(ch, audio, start = 0) {
	const D = await loadDecoder(RATE, DECODER);
	const said = [];
	for (let pos = 0; pos + STEP <= audio.length; pos += STEP) {
		D.feed(audio.subarray(pos, pos + STEP));
		const now = start + (pos + STEP) / RATE * 1000;
		ch.hear(now, D.listen(), D.busy());
		said.push({ now, why: ch.why(now) });
	}
	return said;
}
const seconds = (s) => Math.round(s * RATE / STEP) * STEP;

// the decoder's measure: levels and the band over the reference, over a
// window of two symbols, so each takes three symbols to flush the one before
{
	const D = await loadDecoder(RATE, DECODER);
	const symbol = RATE / 300 * 40;
	const take = (samples) => {
		D.feed(samples.subarray(0, 2 * symbol));
		D.listen();
		D.feed(samples.subarray(2 * symbol));
		return D.listen();
	};
	const span = 3 * symbol;
	check('nothing fed, nothing to say', D.listen(), null);
	D.feed(new Float32Array(symbol - 1));
	check('less than a symbol, nothing to say', D.listen(), null);
	const sine = take(Float32Array.from({ length: span }, (_, i) => Math.sin(2 * Math.PI * 1500 * i / RATE)));
	check('a full-scale sine in the band is about 0 dB', Math.abs(sine.level) < 1, true);
	check('a sine in the band is far above the reference', sine.ratio > 30, true);
	const white = take(noise(span, 0.05));
	check('white noise: band and reference alike per Hz', Math.abs(white.ratio) < 3, true);
	check('white noise: flat, about -2.5 dB', Math.abs(white.flatness + 2.5) < 0.5, true);
	check('a sine: far from flat', sine.flatness < -30, true);
	check('silence is below SILENT', take(new Float32Array(span)).level < SILENT, true);
	check('a tone in the reference: the band well below it', take(Float32Array.from({ length: span }, (_, i) => Math.sin(2 * Math.PI * 3200 * i / RATE))).ratio < -20, true);
}

// squelch closed: silence is a free channel once warmed up
{
	const ch = channel();
	check('before hearing anything: not free', ch.free(0), false);
	const said = await listen(ch, new Float32Array(seconds(4)));
	check('listening first', said[0].why, 'listening first');
	check('silence: free after the warm-up', said.at(-1).why, null);
	check('free() agrees', ch.free(said.at(-1).now), true);
}

// squelch open on an idle channel, then a voice, then idle again
{
	const ch = channel();
	const idle = noise(seconds(10), 0.05);
	const talk = mix(noise(seconds(4), 0.05), voice(seconds(4), 0.1));
	const after = noise(seconds(4), 0.05);
	const said = await listen(ch, Float32Array.from([...idle, ...talk, ...after]));
	const at = (s) => said.find((x) => x.now >= s * 1000);
	check('noise alone: free', at(9.5).why, null);
	check('a voice over the noise: busy', at(11).why !== null, true);
	check('busy all through the voice', said.filter((x) => x.now > 10500 && x.now < 14000).every((x) => x.why !== null), true);
	check('busy for a moment after it', at(14 + HOLD / 2000).why !== null, true);
	check('free again after the hold', at(16).why, null);
}

// noise for longer than the baseline: never a signal
{
	const ch = channel();
	const said = await listen(ch, noise(seconds(90), 0.05));
	check('noise alone for a minute and a half: always free after the warm-up', said.filter((x) => x.now > WARMUP + 500).every((x) => x.why === null), true);
}

// a tone and a voice too weak to raise the level or the band over the
// reference enough, but less flat than the noise
{
	const tone = (n, amplitude, from) => Float32Array.from({ length: n }, (_, i) => amplitude * Math.sin(2 * Math.PI * 1000 * (from + i) / RATE));
	for (const [name, signal] of [['a weak tone', tone(seconds(4), 0.01, seconds(10))], ['a weak voice', voice(seconds(4), 0.025, seconds(10))]]) {
		const said = await listen(channel(), Float32Array.from([...noise(seconds(10), 0.05), ...mix(noise(seconds(4), 0.05), signal)]));
		const during = said.filter((x) => x.now > 11000 && x.now < 14000);
		check(`${name} over the noise: busy by its flatness`, during.length > 0 && during.every((x) => x.why !== null), true);
	}
}

// a quiet voice, only in level: still busy over silence
{
	const ch = channel();
	const said = await listen(ch, Float32Array.from([...new Float32Array(seconds(4)), ...voice(seconds(2), 0.01)]));
	check('a quiet voice after silence: busy', said.at(-1).why !== null, true);
}

// a Rattlechan frame over the noise, heard as a signal
{
	const E = await loadEncoder(RATE, await readFile(new URL('./robusto_encoder_48000.wasm', import.meta.url)));
	const frame = E.encode(new Uint8Array(100).fill(0x41), { callSign: 'DL1ABC' });
	const scaled = frame.map((v) => v * 0.3);
	const ch = channel();
	const idle = noise(seconds(6), 0.02);
	const said = await listen(ch, Float32Array.from([...idle, ...mix(noise(scaled.length, 0.02), scaled), ...noise(seconds(3), 0.02)]));
	const during = said.filter((x) => x.now > 6500 && x.now < 6000 + scaled.length / RATE * 1000 - 500);
	check('a Rattlechan frame: busy throughout', during.length > 0 && during.every((x) => x.why !== null), true);
	// the decoder is inside it from the sync, a few symbols in, to its end
	const end = 6000 + scaled.length / RATE * 1000;
	const inside = said.filter((x) => x.now > 7000 && x.now < end);
	check('the decoder says so until its end', inside.length > 0 && inside.every((x) => x.why === 'a Rattlechan frame'), true);
	check('free after it', said.at(-1).why, null);
}

// the decoder inside a frame
{
	const ch = channel();
	await listen(ch, new Float32Array(seconds(3)));
	ch.hear(9000, null, true);
	check('the decoder inside a frame: busy', ch.why(9000), 'a Rattlechan frame');
	check('still busy while it is, however long', ch.why(9000 + 10 * HOLD), 'a Rattlechan frame');
	ch.hear(9000, null, false);
	check('just after it: busy for the hold', ch.free(9000 + HOLD - 1), false);
	check('then free after the hold', ch.free(9000 + HOLD), true);
	check('quiet since the last sign', ch.quietFor(9000 + HOLD), HOLD);
	check('quiet for longer later', ch.quietFor(70000), 61000);
	check('not quiet while busy', ch.quietFor(9000), 0);
	check('not quiet while warming up', channel().quietFor(0), 0);
	check('warm-up holds', WARMUP > 0, true);
}

// backoff: 1 s at least, the longest wait growing, then capped
{
	check('backoff: at least a second', backoff(0, () => 0), 1000);
	check('backoff: 4 s at most at first', backoff(0, () => 1), 4000);
	check('backoff: longer on the next', backoff(1, () => 1), 8000);
	check('backoff: capped at 16 s', backoff(10, () => 1), 16000);
	const many = Array.from({ length: 200 }, () => backoff(0));
	check('backoff: spread out', Math.max(...many) - Math.min(...many) > 2000, true);
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
