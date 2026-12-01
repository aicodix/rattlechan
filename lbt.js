// Listen Before Talk (SPEC.md, Client policy): whether the channel is free
// before a station transmits, from what its receiver hears.
//
// Two signs of someone on the channel:
// - a Rattlechan frame: once the decoder has its preamble, the mode tells
//   how long the frame lasts, so the channel is busy until its end, and
//   while the decoder is inside a frame;
// - anything else (voice, other modes): the power in the modem's band, 2400
//   Hz around 1500 Hz, compared with a reference band just above it, and
//   the level in the band, each against its quiet baseline, the lowest of
//   the last minute. An idle channel, squelch closed or open on noise, sets
//   the baseline; a signal raises the band over the reference or the level
//   over the noise.
// The channel counts as free only after a moment without either. A station
// finding it busy waits a random time, longer each time, so stations
// waiting for the same channel rarely start together.
//
// The thresholds are provisional, set from synthetic audio; recordings
// from real radios will tune them.

export const BAND = [300, 2700];
export const REFERENCE = [2900, 3400];
// below this level in the band (dB of full scale) the channel is silent,
// as with the squelch closed
export const SILENT = -60;
// how far above its baseline the band's share over the reference (dB) or
// its level (dB) has to rise to count as a signal
export const RATIO_RISE = 6;
export const LEVEL_RISE = 10;
// the baseline is the lowest of this long (ms)
export const BASELINE = 60000;
// the channel is free only this long (ms) after the last sign of a signal
export const HOLD = 1500;
// and after this much listening (ms), so a baseline exists
export const WARMUP = 2000;

const SIZE = 1024;

// the twiddle factors e^(-2πik/SIZE) for k below SIZE/2, made once
const COS = Float64Array.from({ length: SIZE / 2 }, (_, k) => Math.cos(-2 * Math.PI * k / SIZE));
const SIN = Float64Array.from({ length: SIZE / 2 }, (_, k) => Math.sin(-2 * Math.PI * k / SIZE));

// in place, radix 2; re and im of length SIZE
function fft(re, im) {
	const n = SIZE;
	for (let i = 1, j = 0; i < n; ++i) {
		let bit = n >> 1;
		for (; j & bit; bit >>= 1)
			j ^= bit;
		j ^= bit;
		if (i < j) {
			[re[i], re[j]] = [re[j], re[i]];
			[im[i], im[j]] = [im[j], im[i]];
		}
	}
	for (let len = 2; len <= n; len <<= 1) {
		const half = len >> 1, step = n / len;
		for (let i = 0; i < n; i += len) {
			for (let k = 0; k < half; ++k) {
				const c = COS[k * step], s = SIN[k * step];
				const a = i + k, b = a + half;
				const xr = re[b] * c - im[b] * s;
				const xi = re[b] * s + im[b] * c;
				re[b] = re[a] - xr;
				im[b] = im[a] - xi;
				re[a] += xr;
				im[a] += xi;
			}
		}
	}
}

const dB = (p) => 10 * Math.log10(p + 1e-20);

// Measures samples at rate as they come: feed(samples) any number of
// times, then take() gives { level, ratio } in dB for what was fed since
// the last take (level: the power in the band relative to a full-scale
// sine in it; ratio: the band's power per Hz over the reference's), or
// null if not a block's worth came.
export function analyzer(rate) {
	const window = Float32Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
	const bins = ([lo, hi]) => [Math.ceil(lo * SIZE / rate), Math.floor(hi * SIZE / rate)];
	const band = bins(BAND), ref = bins(REFERENCE);
	// a full-scale sine through the window puts (SIZE / 4)^2 in its bin
	// and as much in the bins beside it
	const full = 1.5 * (SIZE / 4) ** 2;
	const re = new Float32Array(SIZE), im = new Float32Array(SIZE);
	const buf = new Float32Array(SIZE);
	let fill = 0, inBand = 0, inRef = 0, blocks = 0;
	const block = () => {
		for (let i = 0; i < SIZE; ++i) {
			re[i] = buf[i] * window[i];
			im[i] = 0;
		}
		fft(re, im);
		const power = ([lo, hi]) => {
			let p = 0;
			for (let k = lo; k <= hi; ++k)
				p += re[k] * re[k] + im[k] * im[k];
			return p;
		};
		inBand += power(band);
		inRef += power(ref);
		++blocks;
	};
	return {
		feed(samples) {
			for (let i = 0; i < samples.length; ++i) {
				buf[fill++] = samples[i];
				if (fill === SIZE) {
					block();
					fill = 0;
				}
			}
		},
		take() {
			if (!blocks)
				return null;
			const width = ([lo, hi]) => hi - lo + 1;
			const out = { level: dB(inBand / blocks / full), ratio: dB(inBand / width(band)) - dB(inRef / width(ref)) };
			inBand = inRef = blocks = 0;
			return out;
		},
	};
}

// The channel as the receiver hears it. hear(now, { level, ratio }, busy)
// with each report (busy: the decoder is inside a frame), frame(now,
// seconds) when a frame's preamble tells its length, free(now) whether a
// station may start now, why(now) what keeps it from it, or null, and
// quietFor(now) how long (ms) no sign of a signal came, 0 while busy or
// warming up.
export function channel() {
	let start = null, lastBusy = -Infinity, frameEnd = -Infinity;
	const seen = [];
	const lowest = (key) => Math.min(...seen.map((x) => x[key]));
	let signal = false;
	return {
		hear(now, m, busy = false) {
			start ??= now;
			signal = false;
			if (m) {
				while (seen.length && seen[0].now < now - BASELINE)
					seen.shift();
				// against the quiet before it, then part of the baseline
				if (seen.length && m.level > SILENT)
					signal = m.ratio > lowest('ratio') + RATIO_RISE || m.level > lowest('level') + LEVEL_RISE;
				seen.push({ now, level: m.level, ratio: m.ratio });
			}
			if (signal || busy)
				lastBusy = now;
		},
		frame(now, seconds) {
			frameEnd = Math.max(frameEnd, now + seconds * 1000);
			lastBusy = Math.max(lastBusy, now);
		},
		why(now) {
			if (start === null || now - start < WARMUP)
				return 'listening first';
			if (now < frameEnd)
				return 'a Rattlechan frame';
			if (now - lastBusy < HOLD)
				return signal ? 'a signal' : 'a signal just now';
			return null;
		},
		free(now) {
			return this.why(now) === null;
		},
		quietFor(now) {
			if (this.why(now) !== null)
				return 0;
			return now - Math.max(lastBusy, frameEnd, start);
		},
	};
}

// how long to wait (ms) before looking again, after attempt checks found
// the channel busy (0 for the first): 1 s and up to 4 s at random, the
// longest wait doubling with each attempt up to 16 s
export function backoff(attempt, random = Math.random) {
	const longest = Math.min(4000 * 2 ** attempt, 16000);
	return 1000 + random() * (longest - 1000);
}
