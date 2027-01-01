// Text and stickers over a picture (SPEC.md, Picture-Text and
// Picture-Sticker): where each line goes, the
// same for the SVG drawn over a picture on the page and for the canvas a
// picture is saved from. A text is { x, y, length, color, direction, turn, text }:
// its place in 1/254 of the room the picture leaves it, 0 at the left or
// top edge, 127 centred and 254 at the right or bottom one, the
// length of its longest line in steps of 1/255 of the width, or of the
// height when its direction is 'down' or 'up' and not 'horizontal', the
// color an index into COLORS. Fonts differ from
// device to device, so the length sets the size, and the text covers the
// same part of the picture everywhere. Laid out, it is turned around its
// centre by turn, in 1/256 of a turn clockwise. A sticker is { x, y, size, color,
// shape, turn, mirrored }: the point it marks in 1/255 of width and height,
// its size in sixteenths of the shorter side minus one, its shape one of
// STICKER_SHAPES in records.js, turned by 1/256 of a turn clockwise.

// The colors of SPEC.md, the same in light and dark as they belong to the
// picture, each with the halo that keeps it readable on any background
export const COLORS = Object.freeze([
	{ name: 'white', fill: '#ffffff', halo: '#000000' },
	{ name: 'black', fill: '#000000', halo: '#ffffff' },
	{ name: 'yellow', fill: '#ffe000', halo: '#000000' },
	{ name: 'orange', fill: '#ff8c00', halo: '#000000' },
	{ name: 'red', fill: '#e01020', halo: '#ffffff' },
	{ name: 'pink', fill: '#ff69b4', halo: '#000000' },
	{ name: 'green', fill: '#20c030', halo: '#000000' },
	{ name: 'blue', fill: '#2060ff', halo: '#ffffff' },
	{ name: 'gray', fill: '#909090', halo: '#000000' },
	{ name: 'brown', fill: '#8b4a20', halo: '#ffffff' },
	{ name: 'purple', fill: '#9030c0', halo: '#ffffff' },
	{ name: 'cyan', fill: '#00d0f0', halo: '#000000' },
	{ name: 'lime', fill: '#a0ff20', halo: '#000000' },
	{ name: 'maroon', fill: '#800020', halo: '#ffffff' },
	{ name: 'navy', fill: '#102070', halo: '#ffffff' },
	{ name: 'peach', fill: '#ffd0a0', halo: '#000000' },
]);

// places of a text go from 0 to this
export const PLACES_MAX = 254;

// the most texts and stickers drawn over one picture
export const TEXTS_MAX = 16;

const FAMILY = 'Arial, Helvetica, system-ui, sans-serif';
// line height, the halo's stroke and where the baseline is below the
// middle of a line, or of a character standing in a column, in font sizes
const LINE = 1.15, HALO = 0.18, BASELINE = 0.35, UPRIGHT_BASELINE = 0.38;
// what counts to a text on every side, so its halo is never cut off at an
// edge, in font sizes too
const MARGIN = 0.1;
const RTL = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

let ruler = null;
// a line in a font of 100 pixels: its width, and what its letters cover
// above and below the baseline and left and right of its middle
function measured(line) {
	ruler ??= document.createElement('canvas').getContext('2d');
	ruler.font = `bold 100px ${FAMILY}`;
	ruler.textAlign = 'center';
	const m = ruler.measureText(line);
	return { width: m.width, above: m.actualBoundingBoxAscent, below: m.actualBoundingBoxDescent, left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight };
}

// Text running down, as SPEC.md has it: these stand upright, one below the
// other, anything else is turned a quarter clockwise. Canvas has no
// vertical text, so it is put together here, for SVG too.
const UPRIGHT = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Yi}\p{Extended_Pictographic}\u3000-\u303F\uFE10-\uFE19\uFE30-\uFE48\uFF01-\uFF60]/u;
// a long vowel mark and wave dashes lie along the line, so they turn;
// digits, # and * count as pictographs only with a keycap
const TURNED = /^[\u30FC\u301C\u3030\uFF5E\uFF0D\uFF1D]/;
// punctuation that has a form of its own in vertical text
const FORMS = new Map([...'，、。：；〖〗…‥—–（）｛｝〔〕【】《》〈〉「」『』［］'].map((c, i) => [c, String.fromCharCode([
	0xFE10, 0xFE11, 0xFE12, 0xFE13, 0xFE14, 0xFE17, 0xFE18, 0xFE19, 0xFE30, 0xFE31, 0xFE32, 0xFE35, 0xFE36, 0xFE37, 0xFE38, 0xFE39, 0xFE3A,
	0xFE3B, 0xFE3C, 0xFE3D, 0xFE3E, 0xFE3F, 0xFE40, 0xFE41, 0xFE42, 0xFE43, 0xFE44, 0xFE47, 0xFE48][i])]));
// these columns go from left to right, all others from right to left
const LEFT_TO_RIGHT = /[\p{Script=Mongolian}\p{Script=Phags_Pa}]/u;
export const columnsFromLeft = (text) => LEFT_TO_RIGHT.test(text);

const graphemes = (line) => globalThis.Intl?.Segmenter ? [...new Intl.Segmenter().segment(line)].map((x) => x.segment) : [...line];

// a column as pieces from the top: upright characters by themselves and
// turned runs of the rest, each with its length in a font of 100 pixels
function column(line, measure) {
	const upright = (c) => UPRIGHT.test(c) && !TURNED.test(c);
	const all = graphemes(line);
	// dashes and dots of other scripts turn with them
	const forms = all.some(upright);
	const out = [];
	for (const g of all) {
		const c = forms ? FORMS.get(g) ?? g : g;
		if (upright(c))
			out.push({ text: c, turned: false });
		else if (out.at(-1)?.turned)
			out.at(-1).text += c;
		else
			out.push({ text: c, turned: true });
	}
	for (const p of out) {
		p.ink = measure(p.text);
		p.length = p.turned ? p.ink.width : 100;
	}
	return out;
}

// the place nearest to having the centre of a box of own pixels
// at v of all
export const nearest = (v, own, all) => all - own < 1 ? PLACES_MAX / 2 : Math.min(PLACES_MAX, Math.max(0, Math.round((v - own / 2) / (all - own) * PLACES_MAX)));

// Where a text goes on a picture of width and height: { x, y (its centre),
// width, height (its box), size (of the font), pieces: [{ text, x, y (the
// point it is centred on), down (from there to its baseline), turned (around
// it, in degrees clockwise) }], rtl, fill, halo, stroke }, or null
// without any ink. It is made smaller when it wouldn't fit into the
// picture, so it is always inside.
export function layout({ width: W, height: H }, t, measure = measured) {
	if (!t.text.trim())
		return null;
	const lines = t.text.replace(/\r\n?/g, '\n').split('\n');
	const vertical = t.direction === 'down' || t.direction === 'up';
	const columns = t.direction === 'down' ? lines.map((l) => column(l, measure)) : null;
	const inks = columns ? null : lines.map((l) => measure(l));
	// what the letters of each line cover along it, [from, to] in a font of
	// 100 pixels from where the line starts, none for one without any
	const spans = columns ? columns.map((c) => {
		let at = 0;
		const ends = [];
		for (const p of c) {
			const middle = at + p.length / 2;
			if (p.text.trim())
				ends.push(...p.turned ? [middle - p.ink.left, middle + p.ink.right] : [middle + 100 * UPRIGHT_BASELINE - p.ink.above, middle + 100 * UPRIGHT_BASELINE + p.ink.below]);
			at += p.length;
		}
		return ends.length ? [Math.min(...ends), Math.max(...ends)] : [0, 0];
	}) : lines.map((l, i) => l.trim() ? [inks[i].width / 2 - inks[i].left, inks[i].width / 2 + inks[i].right] : [0, 0]);
	const lengths = spans.map(([from, to]) => to - from);
	const longest = Math.max(...lengths);
	if (!(longest > 0))
		return null;
	const along = vertical ? H : W;
	// what the letters cover across the lines, in font sizes from the middle
	// of the first line on, in the order of the lines: letters are centred
	// and touch the edges, not the empty room a line has around them
	const fromLeft = t.direction === 'down' && columnsFromLeft(t.text);
	const lying = (m) => [m.above / 100 - BASELINE, m.below / 100 + BASELINE];
	const covers = (i) => {
		const parts = columns ? columns[i].filter((p) => p.text.trim()).map((p) => p.turned ? (fromLeft ? lying(p.ink).reverse() : lying(p.ink)) : [p.ink.right / 100, p.ink.left / 100])
			: lines[i].trim() ? [lying(inks[i])] : [];
		return parts.map(([before, after]) => [i * LINE - before, i * LINE + after]);
	};
	const covered = lines.flatMap((_, i) => covers(i));
	const first = Math.min(...covered.map((c) => c[0])), last = Math.max(...covered.map((c) => c[1]));
	// its box in font sizes, with the margin for its halo, then the one
	// around it once turned, which has to fit into the picture
	const [wide, high] = (vertical ? [last - first, longest / 100] : [longest / 100, last - first]).map((n) => n + 2 * MARGIN);
	const angle = (t.turn ?? 0) * Math.PI / 128, cos = Math.cos(angle), sin = Math.sin(angle);
	const w = Math.abs(wide * cos) + Math.abs(high * sin), h = Math.abs(wide * sin) + Math.abs(high * cos);
	const size = Math.min(Math.max(1, t.length) / 255 * along / longest * 100, W / w, H / h);
	const width = w * size, height = h * size;
	// one that leaves no room is centred
	const at = (v, own, all) => own >= all ? all / 2 : own / 2 + Math.min(v, PLACES_MAX) / PLACES_MAX * (all - own);
	const x = at(t.x, width, W), y = at(t.y, height, H);
	const pieces = [];
	const middle = (i) => (i * LINE - (first + last) / 2) * size;
	// from the middle of what its letters cover to the middle of its width
	const shift = (i) => (inks[i].width - spans[i][0] - spans[i][1]) * size / 200;
	if (columns) {
		const side = fromLeft ? 1 : -1;
		for (const [i, c] of columns.entries()) {
			let at = y - (spans[i][0] + spans[i][1]) * size / 200;
			for (const p of c) {
				const n = p.length * size / 100;
				pieces.push({ text: p.text, x: x + side * middle(i), y: at + n / 2, down: (p.turned ? BASELINE : UPRIGHT_BASELINE) * size, turned: p.turned ? 90 : 0 });
				at += n;
			}
		}
	} else if (vertical) {
		// whole lines turned the other way, whatever they are written in
		for (const [i, text] of lines.entries())
			pieces.push({ text, x: x + middle(i), y: y - shift(i), down: BASELINE * size, turned: -90 });
	} else {
		for (const [i, text] of lines.entries())
			pieces.push({ text, x: x + shift(i), y: y + middle(i), down: BASELINE * size, turned: 0 });
	}
	// all of it around the centre
	const turned = angle ? pieces.map((p) => ({ ...p, x: x + (p.x - x) * cos - (p.y - y) * sin, y: y + (p.x - x) * sin + (p.y - y) * cos, turned: p.turned + t.turn * 360 / 256 })) : pieces;
	const { fill, halo } = COLORS[t.color] ?? COLORS[0];
	return { x, y, width, height, size, fill, halo, stroke: HALO * size, rtl: RTL.test(t.text), pieces: turned };
}

// The shapes of stickers as strokes of a pen, each a list of points it goes
// smoothly through, one unit being the sticker's size: upright, y down, an
// arrow's tip at 0, 0 and its tail below, the others around 0, 0. They are
// uneven on purpose, as if drawn by hand.
const turn = (from, to, r, steps = 14) => Array.from({ length: steps }, (_, i) => {
	const a = from + (to - from) * i / (steps - 1);
	return [Math.cos(a) * r * (0.94 + 0.06 * i / steps), Math.sin(a) * r * (1 - 0.05 * i / steps)];
});
const HEAD = [[[-0.27, 0.32], [-0.12, 0.17], [0, 0]], [[0, 0], [0.1, 0.17], [0.24, 0.36]]];
const DOT = [[-0.01, 0.42], [0.01, 0.43]];
const STAR = [[-0.3, 0.44], [0.01, -0.5], [0.32, 0.42], [-0.48, -0.12], [0.49, -0.15], [-0.3, 0.44]];
// a letter Z around x, y
const zed = (x, y, r) => [[[x - r, y - r], [x + r, y - r * 1.1]], [[x + r, y - r * 1.1], [x - r, y + r]], [[x - r, y + r], [x + r, y + r * 0.95]]];
const SHAPES = {
	sleep: [...zed(-0.41, 0.42, 0.075), ...zed(-0.14, 0.12, 0.125), ...zed(0.28, -0.26, 0.19)],
	arrow: [[[0.05, 1], [-0.03, 0.65], [0.03, 0.3], [0, 0]], ...HEAD],
	bent: [[[0.66, 0.9], [0.3, 0.88], [0.06, 0.6], [0, 0]], ...HEAD],
	loop: [[[0.38, 1], [0.1, 0.86], [0, 0.64], [0.06, 0.46], [0.21, 0.47], [0.23, 0.63], [0.07, 0.71], [-0.1, 0.57], [-0.1, 0.3], [0, 0]], ...HEAD],
	circle: [turn(-1.9, 4.9, 0.5)],
	box: [[[-0.5, -0.46], [0, -0.49], [0.5, -0.47]], [[0.48, -0.5], [0.46, 0], [0.48, 0.5]], [[0.51, 0.47], [0, 0.45], [-0.5, 0.48]], [[-0.47, 0.5], [-0.49, 0], [-0.46, -0.52]]],
	cross: [[[-0.46, -0.48], [-0.04, -0.03], [0.48, 0.45]], [[0.44, -0.5], [0.05, 0.02], [-0.5, 0.46]]],
	tick: [[[-0.46, 0.04], [-0.3, 0.2], [-0.15, 0.43]], [[-0.15, 0.43], [0.1, -0.06], [0.5, -0.46]]],
	crosshair: [turn(-1.9, 4.7, 0.34), [[0.01, -0.5], [-0.01, -0.14]], [[0.5, -0.01], [0.14, 0.01]], [[-0.01, 0.5], [0.01, 0.14]], [[-0.5, 0.01], [-0.14, -0.01]]],
	underline: [[[-0.5, 0], [0, -0.05], [0.5, -0.03], [0.1, 0.05], [-0.34, 0.1], [0.05, 0.09], [0.36, 0.12]]],
	question: [[[-0.22, -0.26], [-0.13, -0.44], [0.07, -0.49], [0.22, -0.33], [0.14, -0.12], [0.01, 0.02], [-0.01, 0.2]], DOT],
	exclamation: [[[0.03, -0.5], [0, -0.15], [-0.01, 0.2]], DOT],
	star: STAR.slice(1).map((p, i) => [STAR[i], p]),
	// four bent lines around the middle, as comics draw a vein
	vein: [[[-0.13, -0.5], [-0.11, -0.2], [-0.2, -0.11], [-0.5, -0.14]], [[0.14, -0.49], [0.12, -0.2], [0.21, -0.12], [0.5, -0.12]], [[0.5, 0.15], [0.2, 0.12], [0.12, 0.2], [0.13, 0.5]], [[-0.5, 0.13], [-0.21, 0.12], [-0.12, 0.21], [-0.14, 0.49]]],
	shake: [[[-0.5, -0.4], [-0.43, -0.2], [-0.5, 0], [-0.43, 0.2], [-0.49, 0.4]], [[-0.33, -0.27], [-0.27, -0.09], [-0.33, 0.09], [-0.28, 0.27]], [[0.5, -0.4], [0.43, -0.2], [0.5, 0], [0.44, 0.2], [0.5, 0.4]], [[0.33, -0.27], [0.27, -0.1], [0.34, 0.09], [0.28, 0.27]]],
	heart: [[[0, 0.47], [-0.34, 0.13], [-0.48, -0.16], [-0.32, -0.42], [-0.09, -0.37], [0, -0.16]], [[0, -0.16], [0.12, -0.39], [0.35, -0.4], [0.48, -0.13], [0.32, 0.16], [0, 0.47]]],
};
// Shapes with an inside, filled with white, or black when they are white
// themselves: closed outlines
// made of strokes that meet, and open strokes drawn on them. The tip of a
// bubble's tail is at 0, 0 and the bubble above it, to its right.
const around = (from, to, rx, ry, steps, out = () => 1) => Array.from({ length: steps }, (_, i) => {
	const a = from + (to - from) * i / (steps - 1);
	return [0.45 + Math.cos(a) * rx * out(i / (steps - 1), i), -0.62 + Math.sin(a) * ry * out(i / (steps - 1), i)];
});
const puff = (x, y, r) => [Array.from({ length: 9 }, (_, i) => [x + Math.cos(i * Math.PI / 4) * r, y + Math.sin(i * Math.PI / 4) * r * 0.85])];
// straight from corner to corner
const corners = (points) => points.slice(1).map((p, i) => [points[i], p]);
const PUFFS = 9;
// how far the spikes reach, uneven as by hand
const SPIKES = [1, 0.86, 0.97, 0.82, 1, 0.9, 0.84];
// rings close enough to leave no hole
const eye = (x, y) => [0.09, 0.058, 0.026].map((r) => Array.from({ length: 9 }, (_, i) => [x + Math.cos(i * Math.PI / 4) * r, y + Math.sin(i * Math.PI / 4) * r * 1.15]));
// a star of four points, its sides bent in
const twinkle = (x, y, rx, ry) => {
	const tips = [[0, -ry], [rx, 0], [0, ry], [-rx, 0], [0, -ry]].map(([u, v]) => [x + u, y + v]);
	return tips.slice(1).map((b, i) => {
		const a = tips[i], u = a[0] + b[0] - 2 * x, v = a[1] + b[1] - 2 * y;
		return [a, [x + u * 0.2, y + v * 0.2], b];
	});
};
const around8 = (x, y, r) => Array.from({ length: 9 }, (_, i) => [x + Math.cos(i * Math.PI / 4) * r, y + Math.sin(i * Math.PI / 4) * r]);
// rings closer than the pen is wide: a solid dot
const dot = (x, y, r) => Array.from({ length: Math.ceil(r / 0.022) }, (_, i) => around8(x, y, r - i * 0.022));
const THUMB = [
	[[[-0.2, -0.02], [-0.07, -0.19], [-0.04, -0.42]], [[-0.04, -0.42], [0.03, -0.5], [0.12, -0.45], [0.14, -0.28], [0.09, -0.1]], [[0.09, -0.1], [0.32, -0.11], [0.42, -0.03], [0.36, 0.05]],
		[[0.36, 0.05], [0.42, 0.13], [0.33, 0.2]], [[0.33, 0.2], [0.38, 0.28], [0.28, 0.34]], [[0.28, 0.34], [0.3, 0.43], [0.18, 0.47]], [[0.18, 0.47], [0, 0.48], [-0.2, 0.41]], [[-0.2, 0.41], [-0.21, 0.2], [-0.2, -0.02]]],
	corners([[-0.42, -0.04], [-0.26, -0.05], [-0.25, 0.44], [-0.41, 0.43], [-0.42, -0.04]]),
];
const FILLED = {
	up: { closed: THUMB },
	down: { closed: THUMB.map((o) => o.map((s) => s.map(([x, y]) => [x, -y]))) },
	bulb: {
		closed: [[[[-0.13, 0.2], [-0.17, 0.07], [-0.32, -0.1], [-0.31, -0.35], [0, -0.5], [0.3, -0.36], [0.33, -0.1], [0.17, 0.08], [0.13, 0.2]], [[0.13, 0.2], [0, 0.22], [-0.13, 0.2]]]],
		open: [[[-0.07, 0.19], [-0.11, -0.08], [-0.04, -0.02], [0, -0.1], [0.04, -0.02], [0.11, -0.09], [0.06, 0.19]], [[-0.13, 0.3], [0.13, 0.28]], [[-0.11, 0.39], [0.11, 0.37]], [[-0.04, 0.47], [0.05, 0.46]]],
	},
	broken: { closed: [
		[[[-0.06, -0.21], [-0.15, -0.37], [-0.34, -0.39], [-0.48, -0.15], [-0.36, 0.13], [-0.06, 0.44]], ...corners([[-0.06, 0.44], [-0.12, 0.25], [0.01, 0.12], [-0.13, -0.03], [-0.06, -0.21]])],
		[[[0.07, 0.46], [0.38, 0.14], [0.49, -0.13], [0.36, -0.4], [0.16, -0.38], [0.07, -0.17]], ...corners([[0.07, -0.17], [0.01, -0.01], [0.14, 0.13], [0.02, 0.27], [0.07, 0.46]])],
	] },
	nose: { closed: [[turn(-1.9, 4.38, 0.48)]], shine: [[[-0.27, -0.1], [-0.2, -0.23], [-0.07, -0.3]]] },
	crown: {
		closed: [corners([[-0.38, 0.4], [-0.44, -0.2], [-0.21, 0.04], [0.01, -0.34], [0.22, 0.03], [0.44, -0.22], [0.39, 0.39], [-0.38, 0.4]]), [around8(-0.44, -0.27, 0.055)], [around8(0.01, -0.42, 0.06)], [around8(0.44, -0.29, 0.055)]],
		open: [[[-0.38, 0.24], [0, 0.27], [0.38, 0.23]]],
	},
	tomb: {
		closed: [[[[-0.33, 0.43], [-0.34, 0], [-0.29, -0.33], [0, -0.5], [0.3, -0.34], [0.34, 0], [0.33, 0.43]], [[0.33, 0.43], [-0.33, 0.43]]]],
		// RIP, and the ground
		open: [[[-0.21, 0.08], [-0.2, -0.17]], [[-0.2, -0.17], [-0.08, -0.15], [-0.09, -0.04], [-0.2, -0.03]], [[-0.15, -0.03], [-0.07, 0.09]], [[0.01, -0.17], [0, 0.08]],
			[[0.1, 0.08], [0.1, -0.17]], [[0.1, -0.17], [0.22, -0.14], [0.21, -0.03], [0.1, -0.02]], [[-0.49, 0.47], [-0.2, 0.43], [0.2, 0.46], [0.49, 0.43]]],
	},
	shades: {
		closed: [
			[[[-0.45, -0.13], [-0.25, -0.15], [-0.05, -0.11]], [[-0.05, -0.11], [-0.06, 0.05], [-0.15, 0.16], [-0.3, 0.17], [-0.42, 0.07], [-0.45, -0.13]]],
			[[[0.06, -0.11], [0.26, -0.15], [0.45, -0.14]], [[0.45, -0.14], [0.43, 0.06], [0.31, 0.18], [0.16, 0.16], [0.07, 0.05], [0.06, -0.11]]],
		],
		open: [[[-0.5, -0.17], [-0.25, -0.16], [0, -0.13], [0.25, -0.17], [0.5, -0.19]]],
		shine: [[[-0.34, 0.03], [-0.25, -0.07]], [[-0.27, 0.07], [-0.17, -0.05]], [[0.17, 0.03], [0.26, -0.07]], [[0.24, 0.07], [0.34, -0.05]]],
	},
	// dots that grow around a ring; it never turns
	loading: { closed: [], open: Array.from({ length: 8 }, (_, i) => dot(Math.cos(i * Math.PI / 4) * 0.38, Math.sin(i * Math.PI / 4) * 0.38, 0.02 + i * 0.011)).flat() },
	trash: {
		closed: [corners([[-0.3, -0.22], [0.3, -0.23], [0.24, 0.49], [-0.23, 0.5], [-0.3, -0.22]]), corners([[-0.38, -0.34], [0.38, -0.36], [0.39, -0.24], [-0.38, -0.23], [-0.38, -0.34]])],
		open: [[[-0.12, -0.35], [-0.1, -0.48], [0.1, -0.49], [0.12, -0.36]], [[-0.14, -0.1], [-0.11, 0.37]], [[0.01, -0.1], [0, 0.38]], [[0.15, -0.11], [0.12, 0.37]]],
	},
	sparkles: { closed: [twinkle(-0.13, 0.08, 0.34, 0.42), twinkle(0.32, -0.28, 0.17, 0.22), twinkle(0.35, 0.3, 0.12, 0.15)] },
	fire: {
		closed: [[[[-0.02, -0.5], [0.02, -0.3], [0.17, -0.13], [0.23, -0.02]], [[0.23, -0.02], [0.27, -0.1], [0.27, -0.2]], [[0.27, -0.2], [0.38, 0.02], [0.37, 0.25], [0.22, 0.45], [0, 0.5], [-0.23, 0.44], [-0.37, 0.23], [-0.34, 0], [-0.24, -0.16]],
			[[-0.24, -0.16], [-0.22, -0.05], [-0.16, 0.01]], [[-0.16, 0.01], [-0.16, -0.16], [-0.09, -0.34], [-0.02, -0.5]]]],
		open: [[[-0.13, 0.42], [-0.16, 0.27], [-0.06, 0.14], [0.01, 0.02], [0.06, 0.14], [0.14, 0.26], [0.12, 0.41]]],
	},
	speech: { closed: [(() => {
		const body = around(2.3, 1.85 + 2 * Math.PI, 0.7, 0.37, 16);
		return [body, [body.at(-1), [0.12, -0.1], [0, 0]], [[0, 0], [-0.01, -0.16], body[0]]];
	})()] },
	thought: { closed: [Array.from({ length: PUFFS }, (_, i) => around(i * 2 * Math.PI / PUFFS, (i + 1) * 2 * Math.PI / PUFFS, 0.54, 0.27, 7, (v) => 1 + 0.32 * Math.sqrt(Math.sin(Math.PI * v)))),
		puff(0.27, -0.17, 0.085), puff(0.12, -0.085, 0.055), puff(0, -0.03, 0.03)] },
	shout: { closed: [(() => {
		const body = around(2.35, 1.95 + 2 * Math.PI, 0.74, 0.375, 29, (_, i) => i % 2 ? SPIKES[(i >> 1) % 7] : 0.7);
		return corners([...body, [0, 0], body[0]]);
	})()] },
	burst: { closed: [corners(Array.from({ length: 27 }, (_, i) => {
		const a = (i % 26) * Math.PI / 13 - Math.PI / 2, r = 0.5 * (i % 2 ? 0.6 : SPIKES[((i % 26) >> 1) % 7]);
		return [Math.cos(a) * r, Math.sin(a) * r];
	}))] },
	skull: {
		closed: [[[[-0.22, 0.22], [-0.41, 0.11], [-0.47, -0.14], [-0.36, -0.39], [0, -0.5], [0.36, -0.38], [0.47, -0.13], [0.42, 0.1], [0.22, 0.22]],
			[[0.22, 0.22], [0.24, 0.35], [0.21, 0.47]], [[0.21, 0.47], [0, 0.5], [-0.21, 0.47]], [[-0.21, 0.47], [-0.23, 0.35], [-0.22, 0.22]]]],
		open: [...eye(-0.19, -0.05), ...eye(0.19, -0.04), [[-0.05, 0.17], [0, 0.08], [0.05, 0.17]], [[-0.07, 0.33], [-0.07, 0.47]], [[0.07, 0.33], [0.07, 0.47]]],
	},
	drop: {
		closed: [[[[0, -0.5], [0.11, -0.22], [0.27, 0.05], [0.31, 0.26], [0.19, 0.44], [0, 0.5], [-0.19, 0.44], [-0.31, 0.26], [-0.27, 0.05], [-0.11, -0.22], [0, -0.5]]]],
		open: [[[-0.16, 0.2], [-0.12, 0.31], [-0.01, 0.36]]],
	},
};
// what glows is white inside, whatever its color
const GLOWS = new Set(['sparkles', 'fire', 'bulb']);
// these are of their own color all over, but for a gleam
const OWN = new Set(['nose', 'shades', 'broken']);
// the bubbles, whose tails point, and what else is written on
export const isBubble = (t) => ['speech', 'thought', 'shout'].includes(t.shape);
const isUnder = (t) => isBubble(t) || t.shape === 'burst';
// those go under everything else, whatever comes first
export const layered = (texts) => [...texts.filter(isUnder), ...texts.filter((t) => !isUnder(t))];

// A flare isn't drawn by a pen, it is light: ellipses that fade out from
// their middle, the widest and faintest first, white where it is hottest.
// Each is [how long and how high, half of it in sizes, turned by degrees,
// how opaque in the middle, how fast it fades, how white from 0 to 1].
// Nothing in it moves.
const LIGHT = [
	// the glow around it and along the beam
	[1.05, 0.66, 0, 0.65, 2.2, 0],
	[1.5, 0.2, 0, 0.75, 1.6, 0],
	// rays, uneven as through a lens
	[0.62, 0.022, 90, 0.9, 1.1, 0.25],
	[0.5, 0.016, 38, 0.75, 1.2, 0.2],
	[0.42, 0.016, 142, 0.75, 1.2, 0.2],
	[0.34, 0.012, 66, 0.6, 1.2, 0.2],
	[0.3, 0.012, 117, 0.6, 1.2, 0.2],
	// the beam, colored, then hot
	[1.5, 0.06, 0, 1, 0.8, 0.1],
	[1.3, 0.03, 0, 1, 1.2, 1],
	// the source
	[0.36, 0.3, 0, 1, 1.8, 0.15],
	[0.26, 0.22, 0, 1, 1.9, 1],
	[0.14, 0.12, 0, 1, 1.5, 1],
];
const FADE_STEPS = 10;
export const isLight = (t) => t.shape === 'flare';
// a flare as the ellipses it is made of: { x, y, box, light: [{ rx, ry,
// turned (degrees), stops: [[how far out from 0 to 1, color, opacity]] }] }
function flare({ width: W, height: H }, m) {
	const side = Math.min(W, H), size = (m.size + 1) / 16 * side;
	const x = m.x / 255 * W, y = m.y / 255 * H, tilt = m.turn * 360 / 256;
	const { fill } = COLORS[m.color] ?? COLORS[0];
	const parts = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16));
	const color = (white) => `#${parts.map((c) => Math.round(c + (255 - c) * white).toString(16).padStart(2, '0')).join('')}`;
	const light = LIGHT.map(([rx, ry, turned, opacity, fade, white]) => ({
		// a thread of light is still to be seen on a small picture
		rx: rx * size, ry: Math.max(ry * size, side / 300), turned: tilt + (m.mirrored ? -turned : turned),
		stops: Array.from({ length: FADE_STEPS + 1 }, (_, i) => [i / FADE_STEPS, color(white), Math.round(opacity * (1 - i / FADE_STEPS) ** fade * 1000) / 1000]),
	}));
	// the box is around what is bright of it
	const a = tilt * Math.PI / 180, w = Math.hypot(1.5 * Math.cos(a), 0.3 * Math.sin(a)) * size, h = Math.hypot(1.5 * Math.sin(a), 0.3 * Math.cos(a)) * size;
	return { x, y, box: { left: x - w, top: y - h, width: 2 * w, height: 2 * h }, light };
}
// flares that follow each other shine together: the glow of all comes
// before the cores, so none dims the one beside it
function lights(size, items, from) {
	const all = [];
	for (let i = from; i < items.length && isLight(items[i]); ++i)
		all.push(flare(size, items[i]));
	return { count: all.length, layers: LIGHT.flatMap((_, l) => all.map((f) => ({ x: f.x, y: f.y, ...f.light[l] }))) };
}

// how far a point strays, in sizes; less where there are small parts
const WOBBLE = 0.025, CALM = 0.01;

// A sticker on a picture: { x, y (its point), box: { left, top, width,
// height } around its strokes, line (the pen's width), path (as SVG and
// Path2D take it), fill,
// halo, inside (the path of what is filled, if anything), filling (its
// color), shine (the path of a gleam on it, in the color of the halo) }. Its
// size is measured by the picture's shorter side, and it may reach beyond an edge. The points stray by a
// number made of the sticker itself, so it looks the same at every station
// and two stickers hardly ever alike. A flare is made of light instead.
export function sticker({ width: W, height: H }, m) {
	if (isLight(m))
		return flare({ width: W, height: H }, m);
	const filled = m.shape in FILLED;
	const side = Math.min(W, H), size = (m.size + 1) / 16 * side;
	const x = m.x / 255 * W, y = m.y / 255 * H, line = Math.min(Math.max((filled ? 0.04 : 0.09) * size, side / 64), side / 16);
	const angle = m.turn * Math.PI / 128, cos = Math.cos(angle), sin = Math.sin(angle);
	// not its size or turn, so it keeps its strokes while those change
	const seed = m.x * 7919 + m.y * 104729;
	// the same point strays the same way in every stroke, so corners meet
	const stray = (px, py, which) => {
		const n = Math.sin(seed % 10007 + px * 127.1 + py * 311.7 + which * 74.7) * 43758.5453;
		return (n - Math.floor(n) - 0.5) * 2 * (filled ? CALM : WOBBLE);
	};
	const onto = ([px, py]) => {
		// what the sticker points at stays where it is
		const still = px === 0 && py === 0;
		const u = (px + (still ? 0 : stray(px, py, 1))) * (m.mirrored ? -1 : 1), v = py + (still ? 0 : stray(px, py, 2));
		return [x + (u * cos - v * sin) * size, y + (u * sin + v * cos) * size];
	};
	const { closed = [], open = [], shine = [] } = filled ? FILLED[m.shape] : { open: SHAPES[m.shape] ?? SHAPES.circle };
	const outlines = [...closed, ...open.map((s) => [s])].map((o) => o.map((s) => s.map(onto)));
	const strokes = outlines.flat();
	const n = (v) => Math.round(v * 100) / 100;
	// a Catmull-Rom spline through the points, as cubic curves
	// drawn last, in the color of the halo
	const gleam = shine.map((s) => s.map(onto));
	const curves = (s) => s.slice(1).map((p, i) => {
		const a = s[i], before = s[i - 1] ?? a, after = s[i + 2] ?? p;
		return `C${n(a[0] + (p[0] - before[0]) / 6)} ${n(a[1] + (p[1] - before[1]) / 6)} ${n(p[0] - (after[0] - a[0]) / 6)} ${n(p[1] - (after[1] - a[1]) / 6)} ${n(p[0])} ${n(p[1])}`;
	}).join('');
	const paths = outlines.map((o, i) => `M${n(o[0][0][0])} ${n(o[0][0][1])}${o.map(curves).join('')}${i < closed.length ? 'Z' : ''}`);
	const path = paths.join('');
	const xs = strokes.flat().map((p) => p[0]), ys = strokes.flat().map((p) => p[1]);
	const left = Math.min(...xs) - line, top = Math.min(...ys) - line;
	const { fill, halo } = COLORS[m.color] ?? COLORS[0];
	return { x, y, box: { left, top, width: Math.max(...xs) + line - left, height: Math.max(...ys) + line - top }, line, path, fill, halo, inside: paths.slice(0, closed.length).join(''), filling: OWN.has(m.shape) ? fill : m.color === 0 && !GLOWS.has(m.shape) ? '#000000' : '#ffffff',
		shine: gleam.map((s) => `M${n(s[0][0])} ${n(s[0][1])}${curves(s)}`).join('') };
}

const SVG = 'http://www.w3.org/2000/svg';
const svg = (name, attrs) => {
	const e = document.createElementNS(SVG, name);
	for (const [k, v] of Object.entries(attrs))
		e.setAttribute(k, v);
	return e;
};

// gradients are found by a name no other on the page may have
let lit = 0;

// the texts as an SVG element to lie over the picture, at any size sharp;
// the picture's own label says what they read. The halos of a text come
// before its letters, so none covers the letter beside it.
export function overlay(size, texts) {
	const root = svg('svg', { viewBox: `0 0 ${size.width} ${size.height}`, 'aria-hidden': 'true' });
	const items = layered(texts.slice(0, TEXTS_MAX));
	for (let i = 0; i < items.length; ++i) {
		const t = items[i];
		if (isLight(t)) {
			const { count, layers } = lights(size, items, i);
			i += count - 1;
			for (const e of layers) {
				const id = `light-${++lit}`;
				const gradient = svg('radialGradient', { id });
				gradient.append(...e.stops.map(([offset, color, opacity]) => svg('stop', { offset, 'stop-color': color, 'stop-opacity': opacity })));
				root.append(gradient, svg('ellipse', { rx: e.rx, ry: e.ry, fill: `url(#${id})`, transform: `translate(${e.x} ${e.y}) rotate(${e.turned})` }));
			}
			continue;
		}
		if (t.shape) {
			const m = sticker(size, t);
			// the halo, the inside over its inner half, then the pen
			for (const [stroke, width, d, fill = 'none'] of [[m.halo, 1.8 * m.line, m.path], ['none', 0, m.inside, m.filling], [m.fill, m.line, m.path], [m.halo, m.line, m.shine]])
				d && root.append(svg('path', { d, fill, stroke, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
			continue;
		}
		const at = layout(size, t);
		if (!at)
			continue;
		const font = { 'text-anchor': 'middle', direction: at.rtl ? 'rtl' : 'ltr', 'font-family': FAMILY, 'font-weight': 'bold', 'font-size': at.size };
		for (const paint of [{ fill: 'none', stroke: at.halo, 'stroke-width': at.stroke, 'stroke-linejoin': 'round' }, { fill: at.fill }]) {
			const group = svg('g', { ...font, ...paint });
			for (const p of at.pieces) {
				const e = svg('text', { y: p.down, transform: `translate(${p.x} ${p.y})${p.turned ? ` rotate(${p.turned})` : ''}` });
				e.textContent = p.text;
				group.append(e);
			}
			root.append(group);
		}
	}
	return root;
}

// the same on a canvas the picture fills
export function draw(ctx, size, texts) {
	ctx.textAlign = 'center';
	ctx.lineJoin = 'round';
	const items = layered(texts.slice(0, TEXTS_MAX));
	for (let i = 0; i < items.length; ++i) {
		const t = items[i];
		if (isLight(t)) {
			const { count, layers } = lights(size, items, i);
			i += count - 1;
			for (const e of layers) {
				ctx.save();
				ctx.translate(e.x, e.y);
				ctx.rotate(e.turned * Math.PI / 180);
				ctx.scale(e.rx, e.ry);
				const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
				for (const [offset, color, opacity] of e.stops)
					gradient.addColorStop(offset, `${color}${Math.round(opacity * 255).toString(16).padStart(2, '0')}`);
				ctx.fillStyle = gradient;
				ctx.beginPath();
				ctx.arc(0, 0, 1, 0, 2 * Math.PI);
				ctx.fill();
				ctx.restore();
			}
			continue;
		}
		if (t.shape) {
			const m = sticker(size, t);
			ctx.lineCap = 'round';
			for (const [stroke, width, d, fill] of [[m.halo, 1.8 * m.line, m.path], ['', 0, m.inside, m.filling], [m.fill, m.line, m.path], [m.halo, m.line, m.shine]]) {
				if (fill) {
					ctx.fillStyle = fill;
					ctx.fill(new Path2D(d));
					continue;
				}
				ctx.strokeStyle = stroke;
				ctx.lineWidth = width;
				ctx.stroke(new Path2D(d));
			}
			continue;
		}
		const at = layout(size, t);
		if (!at)
			continue;
		ctx.font = `bold ${at.size}px ${FAMILY}`;
		ctx.direction = at.rtl ? 'rtl' : 'ltr';
		ctx.fillStyle = at.fill;
		ctx.strokeStyle = at.halo;
		ctx.lineWidth = at.stroke;
		for (const paint of ['strokeText', 'fillText'])
			for (const p of at.pieces) {
				ctx.save();
				ctx.translate(p.x, p.y);
				if (p.turned)
					ctx.rotate(p.turned * Math.PI / 180);
				ctx[paint](p.text, 0, p.down);
				ctx.restore();
			}
	}
}
