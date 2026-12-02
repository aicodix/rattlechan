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
// The ROBUSTO decoder measures both, every symbol, on the spectrum its sync
// detection takes anyway (robusto.js, listen()); this module only decides.
// The channel counts as free only after a moment without either. A station
// finding it busy waits a random time, longer each time, so stations
// waiting for the same channel rarely start together.
//
// The thresholds are provisional, set from synthetic audio; recordings
// from real radios will tune them.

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

// The channel as the receiver hears it. hear(now, { level, ratio }, busy)
// with each report (the decoder's listen(), or null, and busy: the decoder
// is inside a frame), frame(now, seconds) when a frame's preamble tells its
// length, free(now) whether a station may start now, why(now) what keeps
// it from it, or null, and quietFor(now) how long (ms) no sign of a signal
// came, 0 while busy or warming up.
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
