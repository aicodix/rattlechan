// Tests for overlay.js. Run with: node overlay_test.mjs
// Where text goes on a picture, with a ruler of 50 pixels a character, high
// letters 70 above the baseline, small ones 50, some 20 below it; the
// drawing itself needs a browser.

import { readFile } from 'node:fs/promises';
import { COLORS, layout, sticker, nearest, layered } from './overlay.js';
import { STICKER_SHAPES } from './records.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

const near = (a, b) => Math.abs(a - b) < 1e-6;
const ruler = (line) => {
	const width = [...line].length * 50;
	return { width, above: /[A-Zt]/.test(line) ? 70 : 50, below: /[gpy]/.test(line) ? 20 : 0, left: width / 2, right: width / 2 };
};
// what the letters of a horizontal text cover, from the top and the bottom
const covered = (a, h) => {
	const ink = a.pieces.map((p) => [p.y + p.down - ruler(p.text).above * a.size / 100, p.y + p.down + ruler(p.text).below * a.size / 100]);
	return [Math.min(...ink.map((i) => i[0])), h - Math.max(...ink.map((i) => i[1]))];
};
const size = { width: 510, height: 255 };
const at = (t, s = size) => layout(s, { x: 127, y: 127, length: 100, color: 0, text: 'text', ...t }, ruler);

{
	const a = at({});
	check('its longest line as wide as told', near(a.width, 220), true);
	check('the font size that takes', near(a.size, 100), true);
	check('centred', near(a.x, 255) && near(a.y, 127.5), true);
	check('the same part of a picture of any size', near(at({}, { width: 1020, height: 510 }).width, 440), true);
	const b = at({ text: 'text\nab' });
	check('lines: two', b.pieces.map((l) => l.text).join(), 'text,ab');
	check('lines: the widest sets the size', near(b.width, 220), true);
	check('lines: apart by the line height', near(b.pieces[1].y - b.pieces[0].y, 115), true);
}
{
	const a = at({ text: '!', length: 255 });
	check('never higher than the picture', a.height - 0.2 * a.size <= 255 + 1e-6, true);
	check('without room: centred', near(at({ text: 'texttext', length: 255, x: 0 }).x, 255), true);
	const box = (x, y) => {
		const b = at({ x, y });
		return [b.x - b.width / 2, b.y - b.height / 2, 510 - b.x - b.width / 2, 255 - b.y - b.height / 2].map((v) => Math.round(v));
	};
	check('0 touches the left and top edge', box(0, 0).slice(0, 2).join(), '0,0');
	check('254 touches the right and bottom edge', box(254, 254).slice(2).join(), '0,0');
	check('255 is 254', box(255, 255).join(), box(254, 254).join());
	check('a quarter of the room from the left', Math.abs(box(63.5, 127)[0] - (510 - 220) / 4) <= 1, true);
	for (const n of [0, 1, 50, 127, 200, 254])
		check(`nearest finds ${n}`, nearest(at({ x: n }).x, 220, 510), n);
	check('nearest stays within the picture', [nearest(-50, 200, 510), nearest(900, 200, 510)].join(), '0,254');
	check('nearest without room is centred', nearest(3, 510, 510), 127);
	check('nothing to draw', at({ text: ' \n ' }), null);
	check('a length of 0 still draws', at({ length: 0 }).size > 0, true);
}
// turned: around its centre, the box around it placed, always inside
{
	const a = at({}), q = at({ turn: 64 }), e = at({ turn: 32, x: 0, y: 254 });
	check('turned: a quarter swaps the box', near(q.width, a.height) && near(q.height, a.width), true);
	check('turned: a quarter is 90 degrees', q.pieces[0].turned, 90);
	check('turned: the centre stays', near(q.x, a.x) && near(q.y, a.y), true);
	check('turned: an eighth touches the edges', near(e.x - e.width / 2, 0) && near(e.y + e.height / 2, 255), true);
	check('turned: the same size while it fits', near(e.size, a.size), true);
	const half = at({ text: 'two\nlines', turn: 128 });
	check('turned: half a turn puts the first line below', half.pieces[0].y > half.pieces[1].y, true);
	for (const direction of ['horizontal', 'down', 'up'])
		for (let turn = 0; turn < 256; turn += 21) {
			const b = at({ text: 'a long line\nof text', length: 255, direction, turn, x: 200, y: 20 });
			check(`turned: ${direction} by ${turn} inside`, b.width <= 510 + 1e-6 && b.height <= 255 + 1e-6 && b.x - b.width / 2 > -1e-6 && b.y - b.height / 2 > -1e-6 && b.x + b.width / 2 < 510 + 1e-6 && b.y + b.height / 2 < 255 + 1e-6, true);
		}
}

// letters, not lines, are centred and touch the edges
for (const text of ['TEXT', 'nova', 'gypsy', 'Two\nlines', 'nova\ngypsy', '\nnova\n'])
	for (const y of [0, 127, 254]) {
		const a = at({ text, y, length: 60 });
		const [top, bottom] = covered({ ...a, pieces: a.pieces.filter((p) => p.text) }, 255);
		const margin = 0.1 * a.size;
		check(`${JSON.stringify(text)} at ${y}`, y === 127 ? near(top, bottom) : near(y ? bottom : top, margin), true);
	}
for (const direction of ['down', 'up'])
	for (const x of [0, 127, 254]) {
		const a = at({ text: 'nova\ngypsy', direction, x, length: 60 });
		const ink = a.pieces.map((p) => {
			const m = ruler(p.text), side = p.turned > 0 ? -1 : 1;
			const base = p.x + side * p.down;
			return [base - side * m.above * a.size / 100, base + side * m.below * a.size / 100].sort((u, v) => u - v);
		});
		const left = Math.min(...ink.map((i) => i[0])), right = 510 - Math.max(...ink.map((i) => i[1]));
		check(`${direction} at ${x}`, x === 127 ? near(left, right) : near(x ? right : left, 0.1 * a.size), true);
	}

// along the lines too: a font whose letters keep 10 away from the left and
// 4 from the right of their room
{
	const uneven = (line) => ({ ...ruler(line), left: ruler(line).width / 2 - 10, right: ruler(line).width / 2 - 4 });
	const along = (t) => layout(size, { x: 127, y: 127, length: 60, color: 0, text: 'nova', ...t }, uneven);
	const h = (x) => {
		const a = along({ x }), m = uneven('nova'), p = a.pieces[0];
		return [p.x - m.left * a.size / 100, 510 - p.x - m.right * a.size / 100, 0.1 * a.size];
	};
	check('along: centred', near(h(127)[0], h(127)[1]), true);
	check('along: at the left edge', near(h(0)[0], h(0)[2]), true);
	check('along: at the right edge', near(h(254)[1], h(254)[2]), true);
	for (const [direction, sign] of [['down', 1], ['up', -1]])
		for (const y of [0, 127, 254]) {
			const a = along({ direction, y }), m = uneven('nova'), p = a.pieces[0];
			const [top, bottom] = [p.y - (sign > 0 ? m.left : m.right) * a.size / 100, 255 - p.y - (sign > 0 ? m.right : m.left) * a.size / 100];
			check(`along: ${direction} at ${y}`, y === 127 ? near(top, bottom) : near(y ? bottom : top, 0.1 * a.size), true);
		}
}

// stickers
{
	const m = (t) => sticker(size, { x: 51, y: 102, size: 7, color: 4, shape: 'arrow', turn: 0, mirrored: false, ...t });
	const a = m({});
	const middle = (b) => [b.left + b.width / 2, b.top + b.height / 2];
	check('sticker: its point', near(a.x, 102) && near(a.y, 102), true);
	check('sticker: an arrow ends at its point', a.path.includes(' 102 102M'), true);
	check('sticker: its size by the shorter side', Math.abs(a.box.height - 2 * a.line - 255 / 2) < 255 / 2 * 0.06, true);
	check('sticker: an arrow points up at first', a.box.top < 102 && a.box.top + a.box.height > 102 + 100, true);
	check('sticker: a quarter turn points right', middle(m({ turn: 64 }).box)[0] < 102 - 50, true);
	check('sticker: half a turn points down', middle(m({ turn: 128 }).box)[1] < 102 - 50, true);
	check('sticker: bent to one side, mirrored to the other', middle(m({ shape: 'bent' }).box)[0] > 102 && middle(m({ shape: 'bent', mirrored: true }).box)[0] < 102, true);
	check('sticker: an eighth of a turn', Math.abs(middle(m({ turn: 32 }).box)[0] - 102 + (middle(m({ turn: 32 }).box)[1] - 102)) < 8, true);
	check('sticker: one step turns it a little', m({ turn: 1 }).path !== a.path && Math.abs(middle(m({ turn: 1 }).box)[0] - middle(a.box)[0]) < 4, true);
	check('sticker: the same everywhere', m({}).path, a.path);
	check('sticker: by hand, so another place looks different', m({ shape: 'circle' }).box.width !== m({ shape: 'circle', x: 52 }).box.width, true);
	for (const shape of STICKER_SHAPES) {
		const s = m({ shape });
		check(`sticker: ${shape} is ${shape === 'flare' ? 'light' : 'a path'}`, shape === 'flare' ? s.light.length > 0 : /^M[-\dMCZ. ]+$/.test(s.path), true);
		const [x, y] = middle(s.box);
		if (['speech', 'thought', 'shout'].includes(shape)) {
			check(`sticker: ${shape} is filled and closed`, s.inside === s.path && s.path.endsWith('Z'), true);
			check(`sticker: ${shape} above its point, to the right`, y < 102 - 30 && x > 102 + 30, true);
			check(`sticker: ${shape} ends at its point`, Math.abs(s.box.top + s.box.height - s.line - 102) < 6, true);
			check(`sticker: ${shape} as high as its size`, Math.abs(s.box.height - 2 * s.line - 255 / 2) < 8, true);
			continue;
		}
		const arrow = ['arrow', 'bent', 'loop'].includes(shape);
		check(`sticker: ${shape} ${arrow ? 'below' : 'around'} its point`, arrow ? y > 102 + 30 : Math.abs(x - 102) < 12 && Math.abs(y - 102) < 12, true);
	}
	check('sticker: bubbles go under everything else', layered([{ text: 'a' }, { shape: 'heart' }, { shape: 'speech' }, { shape: 'skull' }, { shape: 'burst' }]).map((t) => t.shape ?? t.text).join(), 'speech,burst,a,heart,skull');
	check('sticker: a skull is filled, its eyes drawn on it', m({ shape: 'skull' }).inside.endsWith('Z') && m({ shape: 'skull' }).path.length > m({ shape: 'skull' }).inside.length, true);
	check('sticker: an arrow has no inside', a.inside, '');
	check('sticker: a red nose is red all over but its gleam', [m({ shape: 'nose' }).filling, m({ shape: 'nose' }).shine.startsWith('M')].join(), '#e01020,true');
	const light = (o) => m({ shape: 'flare', ...o });
	check('flare: white in the middle, its own color around it', [light({ color: 4 }).light.at(-1).stops[0].join(), light({ color: 4 }).light[0].stops[0][1]].join(), '0,#ffffff,1,#e01020');
	check('flare: every part fades to nothing', light({}).light.every((e) => e.stops[0][2] > 0 && e.stops.at(-1)[2] === 0 && e.stops.every((s, i, all) => !i || s[2] <= all[i - 1][2])), true);
	const lying = light({ turn: 0 }).box, standing = light({ turn: 64 }).box;
	check('flare: turned, its box stands', near(lying.width, standing.height) && near(lying.height, standing.width) && lying.width > lying.height, true);
	check('flare: three sizes long', near(light({ size: 15, turn: 0 }).box.width, 3 * 255), true);
	check('sticker: a broken heart is red all over', m({ shape: 'broken' }).filling, m({ shape: 'broken' }).fill);
	check('sticker: black shades are black all over', m({ shape: 'shades', color: 1 }).filling, '#000000');
	check('sticker: a thumb down is one up, upside down', middle(m({ shape: 'up' }).box)[0] > 0 && Math.abs(m({ shape: 'up' }).box.height - m({ shape: 'down' }).box.height) < 6, true);
	check('sticker: white inside, black in a white one unless it glows', [['skull', 2], ['skull', 0], ['fire', 0]].map(([shape, color]) => m({ shape, color }).filling).join(), '#ffffff,#000000,#ffffff');
	check('sticker: an unknown shape is a circle', m({ shape: 'none such' }).path, m({ shape: 'circle' }).path);
}

// vertical: 255 pixels high, so a length of 100 is 100 pixels
{
	const v = (t) => at({ direction: 'down', ...t });
	const a = v({ text: '日本語' });
	check('vertical: as high as told', near(a.height - 0.2 * a.size, 100), true);
	check('vertical: one below the other', a.pieces.map((p) => p.text).join(), '日,本,語');
	check('vertical: upright', a.pieces.some((p) => p.turned), false);
	check('vertical: in one column', a.pieces.every((p) => near(p.x, a.x)), true);
	check('vertical: from the top', a.pieces[0].y < a.pieces[1].y && a.pieces[1].y < a.pieces[2].y, true);
	const two = v({ text: '日本\n語' });
	check('vertical: columns from right to left', two.pieces[0].x > two.pieces[2].x, true);
	const mongol = v({ text: 'ᠮᠣᠩᠭᠣᠯ\nᠪᠢᠴᠢᠭ' });
	check('vertical: Mongolian from left to right', mongol.pieces[0].x < mongol.pieces[1].x, true);
	check('vertical: Mongolian turned, a word in one piece', mongol.pieces.every((p) => p.turned) && mongol.pieces.length === 2, true);
	const latin = v({ text: 'by radio' });
	check('vertical: Latin turned in one piece', latin.pieces.length === 1 && latin.pieces[0].turned, 90);
	const mixed = v({ text: '第12局ー。' });
	check('vertical: mixed', mixed.pieces.map((p) => `${p.text}${p.turned ? '*' : ''}`).join(), '第,12*,局,ー*,\uFE12');
	check('vertical: a dash between Latin letters keeps its form', v({ text: 'a—b…' }).pieces[0].text, 'a—b…');
	check('vertical: never wider than the picture', v({ text: 'a\n'.repeat(9), length: 255 }).width <= 510 + 1e-6, true);
}
// up: everything turned the other way
{
	const u = at({ direction: 'up', text: '日本\nby radio' });
	check('up: whole lines, turned anticlockwise', u.pieces.map((p) => `${p.text} ${p.turned}`).join(), '日本 -90,by radio -90');
	check('up: lines from left to right', u.pieces[0].x < u.pieces[1].x, true);
	check('up: as high as told', near(u.height - 0.2 * u.size, 100), true);
	check('down: Latin turned clockwise', at({ direction: 'down' }).pieces[0].turned, 90);
}
{
	check('left to right', at({}).rtl, false);
	check('right to left', at({ text: '1. שלום' }).rtl, true);
	check('sixteen colors', COLORS.length, 16);
	// WCAG's contrast: the halo is the better of black and white
	const light = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
	for (const c of COLORS)
		check(`${c.name}: its halo`, c.halo, 1.05 / (light(c.fill) + 0.05) > (light(c.fill) + 0.05) / 0.05 ? '#ffffff' : '#000000');
	const spec = await readFile(new URL('SPEC.md', import.meta.url), 'utf8');
	COLORS.forEach((c, i) => check(`SPEC.md has ${c.name}`, spec.includes(`${i} ${c.name} ${c.fill.slice(1).toUpperCase()}`), true));
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
