// Transmitting: audio out of the default output, at the AudioContext's own
// rate when ROBUSTO has modules for it (44100 or 48000), otherwise at 48000,
// which the browser then resamples. The transmitter is keyed by VOX, which
// the first frame's leading noise opens, or by a tone on the right channel.

import { RATES, loadEncoder } from './robusto.js';

let own = null;
const encoders = new Map();

// The AudioContext for a transmission, as on the modem's page
// (aicodix/robusto, index.html): the receiver's own while it listens and runs,
// as Safari reconfigures the audio hardware when a microphone starts, which
// stalls a context that already runs, otherwise a new one each time, as
// iOS can break a context in the background that then still claims to run.
// Call it first thing in a click handler, before any await: iOS only lets a
// context start from a user gesture, and the gesture is gone after the first
// await. It never waits: on iOS resume() and close() may never settle.
export function wake(shared = null) {
	if (shared?.state === 'running') {
		quiet();
		return shared;
	}
	quiet();
	own = new AudioContext();
	if (!RATES.includes(own.sampleRate)) {
		own.close().catch(() => {});
		own = new AudioContext({ sampleRate: 48000 });
	}
	own.resume().catch(() => {});
	return own;
}

// closes the context wake() made, if any
export function quiet() {
	own?.close().catch(() => {});
	own = null;
}

// the ROBUSTO encoder for a rate, loaded once
export function encoderFor(rate) {
	if (!encoders.has(rate))
		encoders.set(rate, loadEncoder(rate));
	return encoders.get(rate);
}

// The output level, per device: dB below the modem's full scale
export const LEVEL_DEFAULT = -20;
export const LEVEL_MIN = -40;

// PTT by tone, per device: its level in dB of a full-scale sine, whatever
// the output level is
export const TONE_DEFAULT = -6;
export const TONE_MIN = -40;

// The buffer of samples that go out at level dB. With a tone, samples are
// only on the left channel and the right one has a 12 kHz sine at tone dB
// for as long as they last, its amplitude without what level takes off
// later. Its period in samples is that of 300 Hz, as is the length of
// every symbol and so of every part, so it starts and ends at a zero and
// goes on seamlessly from part to part.
function bufferOf(context, samples, level, tone) {
	const rate = context.sampleRate;
	const buffer = context.createBuffer(tone === null ? 1 : 2, samples.length, rate);
	buffer.copyToChannel(samples, 0);
	if (tone !== null) {
		const period = rate / 300;
		const amplitude = 10 ** ((Math.min(0, tone) - Math.min(0, level)) / 20);
		const sine = Float32Array.from({ length: period }, (_, i) => amplitude * Math.sin(2 * Math.PI * (i * 40 % period) / period));
		buffer.copyToChannel(Float32Array.from(samples, (_, i) => sine[i % period]), 1);
	}
	return buffer;
}

// Play samples at the output's rate, level dB below full scale, keying the
// transmitter by a tone of tone dB unless null. Returns { done, stop() }:
// done resolves to true when everything was played, false when stopped.
export function play(context, samples, level = 0, tone = null) {
	const source = context.createBufferSource();
	source.buffer = bufferOf(context, samples, level, tone);
	const gain = context.createGain();
	gain.gain.value = 10 ** (Math.min(0, level) / 20);
	source.connect(gain).connect(context.destination);
	let stopped = false, ended;
	const done = new Promise((resolve) => {
		ended = resolve;
		source.onended = () => resolve(!stopped);
	});
	source.start();
	return {
		done,
		// resolves done at once: a closed context may never end its sources
		stop: () => {
			stopped = true;
			ended(false);
			try {
				source.stop();
			} catch {}
		},
	};
}

// Play parts, an iterable of sample arrays at the output's rate, back to
// back without a gap, level and tone as for play(). Each part is taken only
// when fewer than two are waiting or those run out within ahead seconds,
// so a long transmission is never held whole. Returns { done, stop() } like play().
export const AHEAD = 12;

export function playParts(context, parts, level = 0, { destination = context.destination, ahead = AHEAD, tone = null } = {}) {
	const gain = context.createGain();
	gain.gain.value = 10 ** (Math.min(0, level) / 20);
	gain.connect(destination);
	const it = parts[Symbol.iterator]();
	const live = new Set();
	// when the next part starts, set once the first is made: making it
	// takes a moment, and a start in the past would play it late
	let next = null;
	let stopped = false, finished = false, over = false, ended;
	const done = new Promise((resolve) => {
		ended = (complete) => {
			if (over)
				return;
			over = true;
			try {
				gain.disconnect();
			} catch {}
			resolve(complete);
		};
	});
	const schedule = () => {
		while (!stopped && !finished && (live.size < 2 || next - context.currentTime < ahead)) {
			const r = it.next();
			if (r.done) {
				finished = true;
				break;
			}
			const source = context.createBufferSource();
			source.buffer = bufferOf(context, r.value, level, tone);
			source.connect(gain);
			source.onended = () => {
				live.delete(source);
				if (stopped) {
					if (!live.size)
						ended(false);
					return;
				}
				schedule();
				if (finished && !live.size)
					ended(true);
			};
			next ??= context.currentTime + 0.05;
			source.start(next);
			next += r.value.length / context.sampleRate;
			live.add(source);
		}
		if (finished && !live.size)
			ended(!stopped);
	};
	schedule();
	return {
		done,
		// resolves done at once: a closed context may never end its sources
		stop: () => {
			if (stopped)
				return;
			stopped = true;
			ended(false);
			for (const source of live) {
				try {
					source.stop();
				} catch {}
			}
		},
	};
}
