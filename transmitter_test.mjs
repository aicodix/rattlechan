// Tests for transmitter.js. Run with: node transmitter_test.mjs
// Plays through a stand-in for the AudioContext, which Node lacks, that
// ends each source at once and keeps what was scheduled.

import { readFile } from 'node:fs/promises';
import { play, playParts, TONE_DEFAULT } from './transmitter.js';
import { loadEncoder } from './robusto.js';
import { chainParts } from './sender.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

class Context {
	constructor(sampleRate) {
		this.sampleRate = sampleRate;
		this.currentTime = 0;
		this.destination = {};
		this.played = [];
	}
	createBuffer(numberOfChannels, length, rate) {
		const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
		return { numberOfChannels, length, rate, channels, copyToChannel: (samples, c) => channels[c].set(samples) };
	}
	createGain() {
		return this.gain = { gain: { value: 1 }, connect: (d) => d, disconnect() {} };
	}
	createBufferSource() {
		const source = {
			connect: (d) => d,
			stop() {},
			start: (when = 0) => {
				this.played.push({ when, buffer: source.buffer });
				setTimeout(() => source.onended?.());
			},
		};
		return source;
	}
}

const join = (arrays) => {
	const out = new Float32Array(arrays.reduce((n, a) => n + a.length, 0));
	arrays.reduce((pos, a) => (out.set(a, pos), pos + a.length), 0);
	return out;
};
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// how far right, behind the gain, is from one unbroken 12 kHz sine of dB
const off = (right, gain, rate, dB) => right.reduce((worst, x, i) =>
	Math.max(worst, Math.abs(x * gain - 10 ** (dB / 20) * Math.sin(2 * Math.PI * (i * 12000 % rate) / rate))), 0);

for (const rate of [44100, 48000]) {
	const E = await loadEncoder(rate, await readFile(new URL(`robusto_encoder_${rate}.wasm`, import.meta.url)));
	const noise = E.noise(3);
	const ping = E.ping(0, 'TEST', 2);

	// without a tone, one channel as ever
	let ctx = new Context(rate);
	check(`${rate} played`, await play(ctx, noise, -20).done, true);
	check(`${rate} one channel`, ctx.played[0].buffer.numberOfChannels, 1);
	check(`${rate} its samples`, same(ctx.played[0].buffer.channels[0], noise), true);
	check(`${rate} output level`, ctx.gain.gain.value, 0.1);

	// with one, the samples on the left and the tone on the right, at its
	// own level whatever the output level is
	for (const [level, tone] of [[-20, TONE_DEFAULT], [0, TONE_DEFAULT], [-40, 0], [-5, -40]])
		for (const [name, samples] of Object.entries({ noise, ping })) {
			ctx = new Context(rate);
			await play(ctx, samples, level, tone).done;
			const { numberOfChannels, channels } = ctx.played[0].buffer;
			const what = `${rate} ${name} at ${level} dB, tone at ${tone} dB`;
			check(`${what}: two channels`, numberOfChannels, 2);
			check(`${what}: left`, same(channels[0], samples), true);
			check(`${what}: right`, off(channels[1], ctx.gain.gain.value, rate, tone) < 1e-5, true);
		}

	// chained frames of different lengths and a pong without its leading
	// noise: one tone, unbroken from the first sample to the last
	const frames = [new Uint8Array(100).fill(1), new Uint8Array(900).fill(2), new Uint8Array(300).fill(3)];
	const parts = [...chainParts(E, frames, { lead: 4 }), E.ping(0, 'TEST').subarray(rate / 300 * 41)];
	for (const tone of [null, TONE_DEFAULT]) {
		ctx = new Context(rate);
		check(`${rate} parts played`, await playParts(ctx, parts, -20, { tone }).done, true);
		const buffers = ctx.played.map((p) => p.buffer);
		check(`${rate} parts`, buffers.length, parts.length);
		check(`${rate} parts' samples`, same(join(buffers.map((b) => b.channels[0])), join(parts)), true);
		if (tone === null)
			check(`${rate} parts of one channel`, buffers.every((b) => b.numberOfChannels === 1), true);
		else
			check(`${rate} one tone over all parts`, off(join(buffers.map((b) => b.channels[1])), ctx.gain.gain.value, rate, tone) < 1e-5, true);
	}
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
