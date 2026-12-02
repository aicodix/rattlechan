// Listen Before Talk (SPEC.md, Client policy): whether the channel is free
// before a station transmits, from what its receiver hears.
//
// Two signs of someone on the channel:
// - a Rattlechan frame: the channel is busy while the decoder is inside
//   one, from its sync to the end the mode in its preamble tells, which the
//   decoder reaches a little after the frame ended on the air;
// - anything else (voice, other modes): the power in the modem's band, 2400
//   Hz around 1500 Hz, compared with a reference band just above it, the
//   level in the band, and the band's spectral flatness, each against its
//   quiet baseline, the lowest ratio and level and the highest flatness of
//   the last minute. An idle channel, squelch closed or open on noise, sets
//   the baseline; a signal raises the band over the reference or the level
//   over the noise, and tones and speech make the band less flat than
//   noise, also those too weak to raise the others. A Rattlechan frame is
//   flatter than noise, so only the decoder tells it.
// The ROBUSTO decoder measures all three, every symbol, on the spectrum its
// sync detection takes anyway (robusto.js, listen()); this module only
// decides.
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
// and how far below its baseline the band's flatness (dB) has to fall: white
// noise, about -2.5 dB, fell at most 1 dB below the highest of a minute
export const FLAT_DROP = 2;
// the baseline is the lowest, or for the flatness the highest, of this long
// (ms)
export const BASELINE = 60000;
// the channel is free only this long (ms) after the last sign of a signal
export const HOLD = 1500;
// and after this much listening (ms), so a baseline exists
export const WARMUP = 2000;

// The channel as the receiver hears it. hear(now, { level, ratio,
// flatness }, busy) with each report (the decoder's listen(), or null, and
// busy: the decoder is inside a frame), free(now) whether a station may
// start now, why(now) what keeps it from it, or null, and quietFor(now)
// how long (ms) no sign of a signal came, 0 while busy or warming up.
export function channel() {
	let start = null, lastBusy = -Infinity;
	const seen = [];
	const lowest = (key) => Math.min(...seen.map((x) => x[key]));
	const highest = (key) => Math.max(...seen.map((x) => x[key]));
	let signal = false, inFrame = false;
	return {
		hear(now, m, busy = false) {
			start ??= now;
			signal = false;
			inFrame = busy;
			if (m) {
				while (seen.length && seen[0].now < now - BASELINE)
					seen.shift();
				// against the quiet before it, then part of the baseline
				if (seen.length && m.level > SILENT)
					signal = m.ratio > lowest('ratio') + RATIO_RISE || m.level > lowest('level') + LEVEL_RISE || m.flatness < highest('flatness') - FLAT_DROP;
				seen.push({ now, level: m.level, ratio: m.ratio, flatness: m.flatness });
			}
			if (signal || busy)
				lastBusy = now;
		},
		why(now) {
			if (start === null || now - start < WARMUP)
				return 'listening first';
			if (inFrame)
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
			return now - Math.max(lastBusy, start);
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
