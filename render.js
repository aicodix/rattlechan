// Turning parsed records (records.js nodes) and station entries into DOM.
// Received content only ever goes in as text, never as markup.

import { overlay, draw as drawTexts, columnsFromLeft } from './overlay.js';
import { T, decodeText, isText, TEXT_TABLE, audioInfo, avatarCheck, AVATAR_MAX_BYTES, AVATAR_MIN_PIXELS, AVATAR_MAX_PIXELS, AVATAR_MAX_RATIO } from './records.js';
import { blake2s } from './blake2s.js';
import { pictureInfo, small, huge, decodedBytes, FORMATS, warnMax, PHOTO_TYPE, SHOWN_PIXELS, withPhoto } from './pictures.js';
import { voiceWorker, bitrateOf } from './voice.js';
import { photoWorker, isOldPhoto, DECODED_MAX } from './photo.js';
import { t, locale, decimal } from './i18n.js';
import { PING } from './robusto.js';

export const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
export const short = (a) => hex(a.subarray(0, 4));

// el('div.a.b', child, 'text', ...) with classes after the tag name
export function el(spec, ...children) {
	const [tag, ...classes] = spec.split('.');
	const e = document.createElement(tag || 'div');
	if (classes.length)
		e.className = classes.join(' ');
	for (const c of children)
		if (c !== null && c !== undefined && c !== false)
			e.append(c instanceof Node ? c : String(c));
	return e;
}

export const bytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${decimal(n / 1024, 1)} KiB` : n < 1073741824 ? `${decimal(n / 1048576, 1)} MiB` : `${decimal(n / 1073741824, 1)} GiB`;

export { decimal };

export const when = (ms) => new Date(ms).toLocaleString(locale(), {
	year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// a text with elements in its {places}, for append(); what goes in is
// never read for places itself
const parts = (s, nodes) => s.split(/\{(\w+)\}/).map((x, i) => i % 2 ? nodes[x] ?? `{${x}}` : x).filter((x) => x !== '');

// why an avatar is ignored (records.js, avatarCheck), or null if it is
// within the limits
export function avatarWhy(b) {
	const c = avatarCheck(b);
	if (!c)
		return null;
	const size = `${c.width}x${c.height}`;
	return c.limit === 'format' ? t('avatar.not_a_picture')
		: c.limit === 'bytes' ? t('avatar.too_many_bytes', { n: c.bytes, max: AVATAR_MAX_BYTES })
		: c.limit === 'pixels' ? t('avatar.pixels', { size, n: c.width * c.height, min: AVATAR_MIN_PIXELS, max: AVATAR_MAX_PIXELS })
		: t('avatar.ratio', { size, max: AVATAR_MAX_RATIO });
}

// a picture format's name, with whether it moves
const formatName = (info) => info.animated ? t('post.animated_format', { format: FORMATS[info.type] }) : FORMATS[info.type];

// "fingerprint" and a short one, the hex in its own span
const fingerprintParts = (key) => parts(t('relay.fingerprint'), { key: el('span.key', key) });

// a text record as text, or a short hash where this client can't decode it
function text(node, cls = 'text') {
	const s = decodeText(node);
	if (s === null)
		return el('span.hash', `#${short(blake2s(node.body))}`);
	const e = el(`span.${cls}`, s);
	e.dir = 'auto';
	return e;
}

function encodingOf(node) {
	if (node.type === T.TEXT_TABLE)
		return TEXT_TABLE[node.table] ?? `table ${node.table}`;
	return { [T.TEXT_UTF8]: 'UTF-8', [T.TEXT_GB18030]: 'GB 18030', [T.TEXT_SCSU]: 'SCSU' }[node.type] ?? `0x${node.type.toString(16)}`;
}

const fixed = (v, scale, digits) => (v / scale).toFixed(digits);
// a reading for people, as the locale writes it
const reading = (v, scale, digits) => decimal(v / scale, digits);

// What the page knows about keys, set by the app with configure():
//   keyInfo(hex) -> { trusted, own, callSign, name, avatar }, own for the
//     station's own keys, which are always trusted
//   trust(hex, on) is called when the user asks to trust or not
//   reply(id) when the user wants to answer a post
//   setOf(id) -> the decoded fragment set a post arrived in, or null
//   resend(set) when the user wants to send new blocks of that set
//   postAgain(id) whether a post that came in one frame can go out again
//   resendPost(id) when the user wants to send that post again
//   post(hex) -> the signed post of that ID as tree.js has it, or null
//   marked(entry) whether its frame is marked for deleting
//   mark(entry, on) when the user marks or unmarks it
let station = { keyInfo: (key) => ({ key, trusted: false }), trust: () => {}, reply: () => {}, setOf: () => null, resend: () => {}, postAgain: () => false, resendPost: () => {}, post: () => null, marked: () => false, mark: () => {} };
export const configure = (s) => {
	station = s;
};
const trusted = (key) => key !== null && station.keyInfo(key).trusted;

// From prefixes are believed only on posts signed by a trusted key; anyone
// can claim a call sign or name, so otherwise they are marked
function prefix(p, believed) {
	const what = {
		[T.FROM_CALL]: t('chip.from'), [T.FROM_NAME]: t('chip.from'), [T.TO_KEY]: t('chip.to'), [T.TO_CALL]: t('chip.to'),
		[T.TO_NAME]: t('chip.to'), [T.TO_GROUP_NAME]: t('chip.to_group'), [T.TO_GROUP_KEY]: t('chip.to_group'),
	}[p.type];
	let handle;
	if (p.type === T.FROM_CALL || p.type === T.TO_CALL)
		handle = el('span.call', p.handle);
	else if (p.type === T.TO_KEY || p.type === T.TO_GROUP_KEY)
		return recipient(p.handle, what);
	else
		handle = text(p.handle, 'name');
	if (p.type !== T.FROM_CALL && p.type !== T.FROM_NAME || believed)
		return el('span.chip', `${what} `, handle);
	const chip = el('span.chip.unverified', `${what} `, handle, '?');
	chip.title = t('chip.unverified');
	return chip;
}

// A recipient key: its identicon, and what the station learned about it,
// call sign and name, once it is trusted (SPEC.md: names are earned),
// otherwise its short hash; the whole fingerprint on hover
function recipient(keyBytes, what) {
	const key = hex(keyBytes);
	const info = station.keyInfo(key);
	const chip = el('span.chip.recipient', `${what} `, identicon(keyBytes, 16), ' ');
	if (info.trusted && (info.callSign || info.name)) {
		if (info.callSign)
			chip.append(el('span.call', info.callSign));
		if (info.name)
			chip.append(info.callSign ? ' ' : '', nameOf(info.name));
	} else {
		chip.append(...fingerprintParts(short(keyBytes)));
	}
	const status = revokedAs(info);
	if (status)
		chip.append(' ', el(status === 'compromised' ? 'span.bad' : 'span.warn', status === 'compromised' ? t('relay.compromised') : t('relay.retired')));
	chip.title = key.match(/.{4}/g).join(' ');
	return chip;
}

// ------------------------------------------------------------ identicons

// A key's identicon: a mirrored 5x5 grid in one of 8 colours, from its
// fingerprint. The colours are --id-0 .. --id-7 in app.css.
const SVG = 'http://www.w3.org/2000/svg';
export function identiconCells(key) {
	const cells = [];
	for (let i = 0; i < 15; ++i)
		if (key[1 + (i >> 3)] >> (i & 7) & 1) {
			const x = i % 3, y = Math.floor(i / 3);
			cells.push([x, y]);
			if (x < 2)
				cells.push([4 - x, y]);
		}
	return { colour: key[0] % 8, cells };
}

export function identicon(key, size = 32) {
	const { colour, cells } = identiconCells(key);
	const svg = document.createElementNS(SVG, 'svg');
	svg.setAttribute('viewBox', '-0.5 -0.5 6 6');
	svg.setAttribute('width', size);
	svg.setAttribute('height', size);
	svg.setAttribute('class', `identicon id-${colour}`);
	svg.setAttribute('role', 'img');
	svg.setAttribute('aria-label', t('chip.identicon', { key: short(key) }));
	for (const [x, y] of cells) {
		const r = document.createElementNS(SVG, 'rect');
		r.setAttribute('x', x);
		r.setAttribute('y', y);
		r.setAttribute('width', 1);
		r.setAttribute('height', 1);
		svg.append(r);
	}
	return svg;
}

const fromHex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));

// a trusted key's avatar, or its identicon until there is one
export function face(key, size = 32) {
	const info = station.keyInfo(key);
	const icon = identicon(fromHex(key), size);
	if (!info.trusted || !info.avatar)
		return icon;
	return withAvatar(icon, info.avatar);
}

// an avatar (PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO bytes) in place of icon
// once it loads, an animated one still until hovered or touched; icon stays
// if it can't be drawn
export function withAvatar(icon, avatar) {
	const wrap = el('span.face', icon);
	const info = pictureInfo(avatar);
	if (!info)
		return wrap;
	(info.animated ? animated(new Blob([avatar], { type: info.type }), t('chip.avatar'), 'avatar') : drawable(avatar, info).then((blob) => Object.assign(el('img.avatar'), { src: URL.createObjectURL(blob), alt: t('chip.avatar') })))
		.then((pic) => icon.replaceWith(pic))
		.catch(() => {});
	return wrap;
}

// What an img element draws of a picture: its bytes as they are, or for a
// PHOTO, which browsers can't decode, a PNG that photo.js makes of it, of
// at most DECODED_MAX pixels, halved until it has no more.
// Decoded PHOTOs are kept by their bytes, the last DRAWABLES_KEPT of them,
// as the same avatar shows beside every post of its key.
const DRAWABLES_KEPT = 64;
const drawables = new Map();

export function drawable(data, info) {
	if (info.type !== PHOTO_TYPE)
		return Promise.resolve(new Blob([data], { type: info.type }));
	// FNV-1a over the bytes, with their length
	let h = 0x811C9DC5;
	for (const b of data)
		h = Math.imul(h ^ b, 0x01000193);
	const id = `${data.length}:${h >>> 0}`;
	let made = drawables.get(id);
	if (made) {
		drawables.delete(id);
	} else {
		made = photoWorker.drawable(data, DECODED_MAX).then((blob) => {
			if (!blob)
				throw new Error(t('photo.decoder_refuses'));
			return blob;
		});
		made.catch(() => drawables.delete(id));
	}
	drawables.set(id, made);
	while (drawables.size > DRAWABLES_KEPT)
		drawables.delete(drawables.keys().next().value);
	return made;
}

// a name learned from a post is a text record, one from the station's own
// key list a string
function nameOf(name) {
	if (typeof name !== 'string')
		return text(name, 'name');
	const e = el('span.name', name);
	e.dir = 'auto';
	return e;
}

// a key's revocation as it stands: 'compromised', 'retired' or null
const revokedAs = (info) => info.revoked?.compromised != null ? 'compromised' : info.revoked?.retired != null ? 'retired' : null;

// the arrival of the entry being drawn: a retired key's posts are marked
// from its revocation on
let drawing = null;
// whether a post is drawn in a thread, where pictures show right away
let inThread = false;

// who wrote with a key, in one line: call sign and name once trusted or
// own, otherwise the short fingerprint
export function whoOf(key) {
	const info = station.keyInfo(key);
	const name = info.name && (typeof info.name === 'string' ? info.name : decodeText(info.name));
	return (info.trusted || info.own) && (info.callSign || name) ? [info.callSign, name].filter(Boolean).join(' ') : t('relay.fingerprint', { key: key.slice(0, 8) });
}

// what a post (as tree.js has it) says, in one line: its subject or text
export function gist(p) {
	const n = p.node;
	const tx = n.type === T.TOPIC ? n.subject : n.parts.find((x) => isText(x.type)) ?? n.parts.find((x) => isPictured(x.type) && x.text)?.text;
	const s = tx ? decodeText(tx) : null;
	return s === null ? t('post.without_text') : s.replace(/\s+/g, ' ').trim();
}

// all it says, for hovering: a Topic's subject over its text and what is
// written on and beside its pictures, line breaks kept
export function said(p) {
	const n = p.node;
	const tx = n.parts.find((x) => isText(x.type));
	const text = tx ? decodeText(tx) : null;
	const lines = [n.type === T.TOPIC ? decodeText(n.subject) : null, text, ...n.parts.filter((x) => isPictured(x.type) && x.text).map((x) => decodeText(x.text))].filter((x) => x !== null && x.trim());
	return lines.length ? lines.join('\n') : gist(p);
}

// A post named by its ID (bytes or hex), after lead: who wrote it and
// what it says in one line, the whole on hover; a tap goes to it where
// it is drawn in the tab that shows. A post the station doesn't have
// stays its short ID.
export function postRef(id, lead = '') {
	const h = typeof id === 'string' ? id : hex(id);
	const p = station.post(h);
	if (!p)
		return el('span', lead, el('span.key', h.slice(0, 8)));
	const b = el('button.replied', lead, t('reading.last_line', { who: whoOf(p.key), what: gist(p) }));
	b.dir = 'auto';
	b.title = t('reading.last_line', { who: whoOf(p.key), what: said(p) });
	b.onclick = () => {
		const to = [...document.querySelectorAll(`[data-post="${h}"]`)].find((e) => e.offsetParent !== null);
		if (to) {
			to.scrollIntoView({ block: 'center' });
			to.focus({ preventScroll: true });
		}
	};
	return b;
}

// who signed: face, then call sign and name once trusted, the short
// fingerprint otherwise, and the button to trust or stop trusting. A
// compromised key gets no button: trust can't bring it back.
function signer(n) {
	const key = hex(n.key);
	const info = station.keyInfo(key);
	const who = el('span.who');
	if (info.trusted && (info.callSign || info.name)) {
		if (info.callSign)
			who.append(el('span.call', info.callSign));
		if (info.name)
			who.append(info.callSign ? ' ' : '', nameOf(info.name));
		who.append(' ', el('span.key', short(n.key)));
	} else {
		who.append(...fingerprintParts(short(n.key)));
	}
	const status = revokedAs(info);
	const mark = status === 'compromised' ? el('span.bad', t('relay.compromised'))
		: status === 'retired' && drawing !== null && drawing >= info.revoked.retired ? el('span.warn', t('post.retired_key')) : null;
	if (mark)
		who.append(' ', mark);
	if (info.own)
		return [face(key), who, el('span.ok', t('to.your_key'))];
	if (status === 'compromised')
		return [face(key), who];
	if (info.trusted)
		who.append(' ', el('span.ok', t('to.trusted')));
	const button = el('button.small.trust', info.trusted ? t('trust.untrust') : t('trust.trust'));
	button.onclick = () => station.trust(key, !info.trusted);
	return [face(key), who, button];
}

// Asks whether to trust a key, showing its whole fingerprint to compare
// with its owner. Resolves to true or false.
export function confirmTrust(key) {
	const info = station.keyInfo(key);
	const groups = key.match(/.{4}/g);
	const fp = el('p.fingerprint');
	for (let i = 0; i < groups.length; i += 4)
		fp.append(el('span', groups.slice(i, i + 4).join(' ')));
	const says = [];
	if (info.callSign)
		says.push(el('span.call', info.callSign));
	if (info.name)
		says.push(says.length ? ' ' : '', nameOf(info.name));
	const cancel = el('button', t('app.cancel'));
	const ok = el('button.primary', t('trust.trust'));
	const dialog = el('dialog.trust-dialog',
		el('h3', t('trust.title')),
		identicon(fromHex(key), 64),
		fp,
		says.length ? el('p', ...parts(t('trust.says'), { who: el('span', ...says) })) : el('p.dim', t('trust.not_said')),
		info.unkept?.length ? el('p.warn', info.unkept.includes('compromised') ? t('trust.revoked_compromised') : t('trust.revoked_retired')) : null,
		el('p.dim', t('trust.about')),
		el('div.row', cancel, ok));
	document.body.append(dialog);
	return new Promise((resolve) => {
		const done = (answer) => {
			dialog.close();
			dialog.remove();
			resolve(answer);
		};
		cancel.onclick = () => done(false);
		ok.onclick = () => done(true);
		dialog.oncancel = (e) => {
			e.preventDefault();
			done(false);
		};
		dialog.showModal();
	});
}

function position(n) {
	const lat = fixed(n.lat, 1e7, 7), lon = fixed(n.lon, 1e7, 7);
	const a = el('a', `${lat}, ${lon}`);
	a.href = `geo:${lat},${lon}`;
	return el('div.part', '📍 ', a, el('span.dim', ` ${t('post.fix', { when: when(n.time * 1000) })}`));
}

// the first frame of a picture, on a canvas
async function still(blob) {
	const canvas = el('canvas.picture');
	const ctx = canvas.getContext('2d');
	if (typeof ImageDecoder !== 'undefined') {
		try {
			const dec = new ImageDecoder({ data: await blob.arrayBuffer(), type: blob.type });
			const { image } = await dec.decode({ frameIndex: 0 });
			canvas.width = image.displayWidth;
			canvas.height = image.displayHeight;
			ctx.drawImage(image, 0, 0);
			image.close();
			dec.close();
			return canvas;
		} catch {}
	}
	// a freshly decoded image draws its first frame
	const img = new Image();
	img.src = URL.createObjectURL(blob);
	try {
		await img.decode();
		canvas.width = img.naturalWidth;
		canvas.height = img.naturalHeight;
		ctx.drawImage(img, 0, 0);
	} finally {
		URL.revokeObjectURL(img.src);
	}
	return canvas;
}

// play() and stop() of each animated picture on the page
const players = new WeakMap();

// Nothing moves by itself: an animated picture shows its first frame and
// plays only while the mouse is over it, or while a finger is on its
// entry (see entry()), each time from the start
async function animated(blob, label, cls = 'picture') {
	const frame = await still(blob);
	frame.className = cls;
	frame.setAttribute('role', 'img');
	frame.setAttribute('aria-label', t('post.animated_label', { what: label }));
	const wrap = el('span.animated', frame);
	let img = null;
	const play = () => {
		if (img)
			return;
		img = el(`img.${cls}`);
		img.alt = label;
		img.src = URL.createObjectURL(blob);
		frame.replaceWith(img);
	};
	const stop = () => {
		if (!img)
			return;
		img.replaceWith(frame);
		URL.revokeObjectURL(img.src);
		img = null;
	};
	players.set(wrap, { play, stop });
	wrap.addEventListener('pointerenter', (e) => e.pointerType !== 'touch' && play());
	wrap.addEventListener('pointerleave', (e) => e.pointerType !== 'touch' && stop());
	return wrap;
}

// a touch anywhere on an entry plays its animated pictures until the
// finger lifts, so the finger doesn't cover them
export function touchToPlay(box) {
	const all = (what) => {
		for (const a of box.querySelectorAll('.animated'))
			players.get(a)?.[what]();
	};
	box.addEventListener('pointerdown', (e) => e.pointerType === 'touch' && all('play'));
	for (const type of ['pointerup', 'pointercancel', 'pointerleave'])
		box.addEventListener(type, (e) => e.pointerType === 'touch' && all('stop'));
}

// An Audio part by its bytes: Codec2 to save (browsers don't decode it),
// Opus in Ogg also to play, but only when asked for: nothing plays by itself
function audioPart(n, key) {
	const info = audioInfo(n.body);
	if (!info)
		return el('div.part.dim', `🔊 ${t('post.audio_unreadable', { size: bytes(n.body.length) })} `, saveButton(n, key));
	if (info.format === 'codec2')
		return el('div.part', `🔊 ${t('post.codec2', { mode: info.name, size: bytes(info.frames) })} `, saveButton(n, key));
	const play = el('button.small', t('post.play'));
	play.onclick = () => {
		const a = el('audio');
		a.controls = true;
		a.src = URL.createObjectURL(new Blob([n.body], { type: 'audio/ogg; codecs=opus' }));
		a.onerror = () => a.replaceWith(el('span.dim', t('post.cant_play_opus')));
		play.replaceWith(a);
		a.play().catch(() => {});
	};
	return el('div.part', `🔊 ${info.channels === 2 ? t('post.opus_stereo', { size: bytes(n.body.length) }) : t('post.opus', { size: bytes(n.body.length) })} `, play, ' ', saveButton(n, key));
}

// A Voice part: VOICE v2, or v1 in the type before it, decoded (in the voice worker) only when Play is
// pressed and then played as a WAV file, nothing plays by itself; one its decoder refuses
// can still be saved
function voicePart(n, key) {
	const play = el('button.small', t('post.play'));
	const what = el('span', `🎙 ${t('file.voice', { size: bytes(n.body.length) })} `);
	play.onclick = async () => {
		play.disabled = true;
		play.textContent = t('post.decoding');
		let got = null;
		try {
			got = await voiceWorker.decode(n.body, n.type === T.VOICE_V1 ? 1 : 2);
		} catch (err) {
			console.log('voice', err.message);
		}
		if (!got) {
			play.replaceWith(el('span.dim', t('post.voice_undecodable')));
			return;
		}
		what.textContent = `🎙 ${t('post.voice_decoded', { seconds: decimal(got.seconds, 1), bitrate: bitrateOf(n.body.length, got.seconds), size: bytes(n.body.length) })} `;
		const a = el('audio');
		a.controls = true;
		a.src = URL.createObjectURL(new Blob([got.wav], { type: 'audio/wav' }));
		play.replaceWith(a);
		a.play().catch(() => {});
	};
	return el('div.part', what, play, ' ', saveButton(n, key));
}

// A picture part: PNG, JPEG, GIF, WebP, JPEG XL, AVIF or PHOTO by its bytes,
// whatever type it claims. In a thread, one up to a megapixel and 2048
// pixels on a side (small()) under a trusted key's signature is drawn right
// away, scaled to fit; any other only when asked for. An avatar under a
// trusted key's signature is drawn right away anywhere. A drawn picture
// opens at full size when tapped. null if data is no picture.
// texts are those over it, captions those beside it (SPEC.md,
// Picture-Text and Picture-Caption)
function picture(n, data, label, key, { texts = [], captions = [] } = {}) {
	const info = pictureInfo(data);
	if (!info)
		return null;
	// beyond 4096 on a side, or a PHOTO beyond four megapixels, only after a
	// warning, never right away
	const warn = huge(info);
	const shown = label === 'avatar' ? t('chip.avatar') : [t('post.picture'), ...texts.map((x) => x.text).filter(Boolean)].join('\n');
	const what = { what: label === 'avatar' ? shown : t('post.picture'), format: formatName(info), size: `${info.width}x${info.height}`, bytes: bytes(data.length) };
	const b = el(warn ? 'button.small.warn' : 'button.small', warn ? t('post.show_large', what) : t('post.show', what));
	const draw = async () => {
		const memory = { size: `${info.width}x${info.height}`, bytes: bytes(data.length), memory: bytes(decodedBytes(info, data)) };
		if (warn && !await ask(t('post.large_title'), [
			info.animated ? t('post.large_memory_frames', memory) : t('post.large_memory', memory),
			t('post.large_rare', { max: warnMax(info) }),
		], t('post.show_it')))
			return;
		try {
			b.replaceWith(await drawn(data, info, shown, 'picture', true, false, { texts, captions }));
		} catch {
			b.replaceWith(el('span.bad', t('post.cant_show', { what: what.what })));
		}
	};
	b.onclick = draw;
	if (trusted(key) && (label === 'avatar' || (inThread && small(info))))
		queueMicrotask(draw);
	return el('div.part', captioned(b, captions), label === 'avatar' && key ? el('span.dim', ` ${t('post.avatar_for', { key: key.slice(0, 8) })}`) : '', ' ', saveButton(n, key),
		// an animation would lose its movement
		...texts.length && !info.animated && !warn ? [' ', saving(`${t('save.with_text')}${trusted(key) ? '' : '…'}`, key, () => withText(data, info, texts))] : []);
}

// A picture in a post is drawn at least PICTURE_SHOWN pixels on its
// longer side, scaled smoothly, as a PHOTO of a few KiB is often only a
// hundred or so; larger ones are drawn as they are, within the width and
// the height of the class picture.
const PICTURE_SHOWN = 240;

// a picture as an element of class cls, an animated one still until
// played, or playing with plays; with opens, tapping it opens it at full
// size
export async function drawn(data, info, label, cls, opens, plays = false, { texts = [], captions = [] } = {}) {
	const blob = await drawable(data, info);
	let e;
	if (info.animated && !plays) {
		e = await animated(blob, label, cls);
	} else {
		e = el(`img.${cls}`);
		e.alt = label;
		e.src = URL.createObjectURL(blob);
		await e.decode();
	}
	const width = e.naturalWidth || e.width, height = e.naturalHeight || e.height;
	if (cls === 'picture' && width && height && Math.max(width, height) < PICTURE_SHOWN)
		e.style.width = `${Math.round(width * PICTURE_SHOWN / Math.max(width, height))}px`;
	if (opens) {
		e.classList.add('opens');
		e.onclick = () => fullSize(data, info, label, { texts, captions });
	}
	return texts.length ? el('div.overlaid', e, overlay(info, texts)) : e;
}

export const isPictured = (type) => type === T.PICTURE_TEXT || type === T.PICTURE_CAPTION || type === T.PICTURE_STICKER;

// a text running down, its columns as its script has them, or up, which is
// one running down with every letter lying, turned upside down (SPEC.md,
// Picture-Text)
const vertically = (e, { direction, text }) => {
	e.classList.add('vertical', direction);
	e.style.writingMode = direction === 'down' && columnsFromLeft(text) ? 'vertical-lr' : 'vertical-rl';
	return e;
};

// a picture, or the button that shows it, with its captions, { place,
// direction, align, text }, around it
export function captioned(e, captions) {
	if (!captions.length)
		return e;
	const at = (place) => captions.filter((c) => c.place === place).map((c) => {
		const f = el('figcaption', c.text);
		f.dir = 'auto';
		f.dataset.place = place;
		f.classList.add(`at-${c.align ?? 'start'}`);
		return c.direction === 'down' || c.direction === 'up' ? vertically(f, c) : f;
	});
	return el('figure.captioned', ...at('above'), el('div.beside', ...at('left'), e, ...at('right')), ...at('below'));
}

// A post's parts with what belongs to each Picture: the Picture-Texts,
// Picture-Stickers (among the texts) and Picture-Captions after it with
// nothing else between, as [part, { texts, captions }]; one without a Picture stays a part
function withTexts(list) {
	const out = [];
	let over = null;
	for (const p of list) {
		if (p.type === T.PICTURE_STICKER && over) {
			over.texts.push({ x: p.x, y: p.y, size: p.size, color: p.color, shape: p.shape, turn: p.turn, mirrored: p.mirrored });
			continue;
		}
		if (isPictured(p.type) && over) {
			const text = decodeText(p.text) ?? `#${short(blake2s(p.text.body))}`;
			if (p.type === T.PICTURE_TEXT)
				over.texts.push({ x: p.x, y: p.y, length: p.length, color: p.color, direction: p.direction, turn: p.turn, text });
			else
				over.captions.push({ place: p.place, direction: p.direction, align: p.align, text });
			continue;
		}
		const belongs = { texts: [], captions: [] };
		out.push([p, belongs]);
		over = p.type === T.PICTURE && pictureInfo(p.body) ? belongs : null;
	}
	return out;
}

// A picture with its texts drawn in, as a PNG, for where no Picture-Text
// is understood: a small one is enlarged by a whole number, so the letters
// stay readable
const WITH_TEXT_SIDE = 1024;
async function withText(data, info, texts) {
	const image = await createImageBitmap(await drawable(data, info));
	const k = Math.max(1, Math.ceil(WITH_TEXT_SIDE / Math.max(image.width, image.height)));
	const canvas = el('canvas');
	const size = { width: image.width * k, height: image.height * k };
	Object.assign(canvas, size);
	const ctx = canvas.getContext('2d');
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(image, 0, 0, size.width, size.height);
	drawTexts(ctx, size, texts);
	const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
	return { name: `${hex(blake2s(data))}-text.png`, data: new Uint8Array(await blob.arrayBuffer()) };
}

// The picture in a dialog, with a magnifier: Fit, as large as the screen
// allows, at most ZOOM_MAX times, and 1x to 8x its size, scrolling where
// it doesn't fit. A small one opens fitted, a large one at its own size.
// Closed by its button, Escape or a tap beside it; an animated one plays
// at once, as the tap that opened it asked to watch it.
const ZOOMS = [1, 2, 4, 8];
const ZOOM_MAX = 8;

async function fullSize(data, info, label, { texts = [], captions = [] } = {}) {
	const close = el('button.small', t('app.close'));
	const image = await drawn(data, info, label, 'picture-natural', false, true);
	const width = image.naturalWidth || image.width || info.width, height = image.naturalHeight || image.height || info.height;
	const frame = el('div.picture-full', texts.length ? el('div.overlaid', image, overlay(info, texts)) : image);
	const around = captioned(frame, captions);
	// the room the captions leave, once they are laid out
	const taken = (side, places) => [...around.querySelectorAll('figcaption')].filter((c) => places.includes(c.dataset.place)).reduce((n, c) => n + c[side] + 8, 0);
	const fit = () => Math.min(ZOOM_MAX, (innerWidth - 34 - taken('offsetWidth', ['left', 'right'])) / width, Math.max(80, innerHeight - 130 - taken('offsetHeight', ['above', 'below'])) / height);
	let zoom = fit() > 1 ? 'fit' : 1;
	const buttons = [['fit', t('picture.fit')], ...ZOOMS.map((z) => [z, t('picture.zoom', { n: z })])].map(([z, text]) => {
		const b = el('button.small', text);
		b.onclick = () => show(z);
		b.zoom = z;
		return b;
	});
	buttons[0].title = t('picture.fit_title');
	const show = (z) => {
		zoom = z;
		const scale = z === 'fit' ? fit() : z;
		image.style.width = `${Math.max(1, Math.round(width * scale))}px`;
		image.style.height = 'auto';
		for (const b of buttons)
			b.setAttribute('aria-pressed', String(b.zoom === z));
	};
	const dialog = el('dialog.picture-dialog', el('div.row', el('span.dim', `${formatName(info)}, ${info.width}x${info.height}, ${bytes(data.length)}`), close),
		el('div.row.zooms', ...buttons), around);
	document.body.append(dialog);
	const resized = () => zoom === 'fit' && show('fit');
	const done = () => {
		removeEventListener('resize', resized);
		dialog.close();
		dialog.remove();
	};
	addEventListener('resize', resized);
	close.onclick = done;
	dialog.onclick = (e) => e.target === dialog && done();
	dialog.onclose = () => {
		removeEventListener('resize', resized);
		dialog.remove();
	};
	show(zoom);
	dialog.showModal();
	if (captions.length)
		show(zoom);
	close.focus();
}

// ------------------------------------------------------------- saving

// Extensions for the content types a MIME escape may name; anything else
// is saved as .bin, so no content type turns a file into a program by
// its name (SPEC.md, File names only on MIME escape)
const EXTENSIONS = Object.freeze({
	'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv',
	'application/pdf': 'pdf', 'application/json': 'json', 'application/gpx+xml': 'gpx',
	'application/zip': 'zip', 'application/gzip': 'gz',
	'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/jxl': 'jxl', 'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif', [PHOTO_TYPE]: 'photo',
	'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/flac': 'flac',
	'video/mp4': 'mp4', 'video/webm': 'webm',
});

// A media part as a file: { name, data }. Only a MIME escape brings its
// own name; everything else is named by the BLAKE2s-256 of the file, hex,
// with the extension of its type. Pictures and audio are saved as they
// came, a Codec2 file as .c2, Opus in Ogg as .opus and a Voice as .voice.
// A PHOTO and a Voice of v1 are given as they came too; saveButton() makes
// the files of them.
export function fileOf(n) {
	let data, ext;
	switch (n.type) {
	case T.PICTURE:
	case T.AVATAR:
		data = n.body;
		ext = EXTENSIONS[pictureInfo(data)?.type] ?? 'bin';
		break;
	case T.AUDIO:
		data = n.body;
		ext = { codec2: 'c2', opus: 'opus' }[audioInfo(n.body)?.format] ?? 'bin';
		break;
	case T.VOICE_V1:
		// told by its name, as its bytes don't
		data = n.body;
		ext = 'v1.voice';
		break;
	case T.VOICE:
		data = n.body;
		ext = 'voice';
		break;
	case T.MIME:
		if (n.fileName)
			return { name: n.fileName, data: n.content };
		data = n.content;
		ext = EXTENSIONS[n.mime] ?? 'bin';
		break;
	default:
		return null;
	}
	return { name: `${hex(blake2s(data))}.${ext}`, data };
}

// A PHOTO as a file, named name but for its extension, or by its hash:
// with ext photo its bytes, with png a PNG drawn of them that has them in
// it, so whoever picks either in Compose again, or the PNG in Shredpix,
// sends the same ones. One of PHOTO v1 or v2 is coded anew as v3 first, in
// as many bytes, as the old versions go once Rattlechan v1 is released. One
// beyond the warning (huge()) is decoded only up to a megapixel, as nobody
// was asked for the memory; the bytes of one of v3 are whole all the same.
async function photoFile(data, name, ext) {
	const max = huge(pictureInfo(data)) ? SHOWN_PIXELS : DECODED_MAX;
	const refused = () => new Error(t('photo.decoder_refuses'));
	if (isOldPhoto(data)) {
		const image = await photoWorker.decode(data, max);
		if (!image)
			throw refused();
		const size = data.length;
		data = await photoWorker.encode(image, size);
		if (!data)
			throw new Error(t('photo.encoder_refuses', { size: `${image.width}x${image.height}`, n: size }));
	}
	const stem = name.replace(/\.[^.]*$/, '') || hex(blake2s(data));
	if (ext === 'photo')
		return { name: `${stem}.photo`, data };
	const blob = await photoWorker.drawable(data, max);
	if (!blob)
		throw refused();
	return { name: `${stem}.png`, data: withPhoto(new Uint8Array(await blob.arrayBuffer()), data) };
}

// A Voice of VOICE v1 as a file: coded anew as v2, in as many bytes, as v1
// goes once Rattlechan v1 is released, and named by its hash; as it came,
// .v1.voice, when that fails, so it can always be saved
async function voiceFile(n) {
	let data = null;
	try {
		data = await voiceWorker.recode(n.body);
	} catch (err) {
		console.log('voice', err.message);
	}
	return data ? { name: `${hex(blake2s(data))}.voice`, data } : fileOf(n);
}

function download(f) {
	const a = el('a');
	a.href = URL.createObjectURL(new Blob([f.data], { type: 'application/octet-stream' }));
	a.download = f.name;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// A question in a dialog, Cancel first and focused. Resolves to true or
// false.
function ask(title, lines, yes) {
	const cancel = el('button', t('app.cancel'));
	const ok = el('button.danger', yes);
	const dialog = el('dialog.trust-dialog', el('h3', title), ...lines.map((l) => el('p', l)), el('div.row', cancel, ok));
	document.body.append(dialog);
	return new Promise((resolve) => {
		const done = (answer) => {
			dialog.close();
			dialog.remove();
			resolve(answer);
		};
		cancel.onclick = () => done(false);
		ok.onclick = () => done(true);
		dialog.oncancel = (e) => {
			e.preventDefault();
			done(false);
		};
		dialog.showModal();
		cancel.focus();
	});
}

// The buttons that save a part. Galleries can't show a PHOTO, so it has
// two: embedded in a PNG drawn of it, and as its bytes alone; they say
// so when it is of an old version and coded anew, as does the one of a
// Voice of v1.
function saveButton(n, key) {
	if (n.type === T.VOICE_V1)
		return saving(`${t('save.voice_recoded')}${trusted(key) ? '' : '…'}`, key, () => voiceFile(n));
	const f = fileOf(n);
	if (pictureInfo(f.data)?.type !== PHOTO_TYPE)
		return saving(trusted(key) ? t('save.save') : t('save.ask'), key, () => f);
	const old = isOldPhoto(f.data);
	const as = (label, ext) => saving(`${label}${trusted(key) ? '' : '…'}`, key, () => photoFile(f.data, n.fileName ?? '', ext));
	return el('span', as(old ? t('save.png_recoded') : t('save.png'), 'png'), ' ', as(old ? t('save.photo_recoded') : t('save.photo'), 'photo'));
}

// A button saving the file make() gives: right away under a trusted key's
// signature, otherwise only after two questions (SPEC.md, Downloads)
function saving(label, key, make) {
	const sure = trusted(key);
	const b = el('button.small', label);
	b.onclick = async () => {
		if (!sure && !await ask(t('save.stranger_title'), [
			key ? t('save.untrusted_key') : t('save.no_key'),
			t('save.harm'),
		], t('save.continue')))
			return;
		let f;
		b.disabled = true;
		try {
			f = await make();
		} catch {
			b.replaceWith(el('span.bad', t('post.cant_show', { what: t('post.picture') })));
			return;
		}
		b.disabled = false;
		if (!sure && !await ask(t('save.sure_title'), [
			`${f.name}, ${bytes(f.data.length)}`,
			t('save.proves_nothing'),
		], t('save.save_file')))
			return;
		download(f);
	};
	return b;
}

// whether a Revoke counts: not where it is, kept, or waiting for the key
// to be trusted
function revocationNote(n, key) {
	if (!n.effective)
		return ` (${t('revoke.no_effect')})`;
	const info = key ? station.keyInfo(key) : null;
	if (info?.revoked?.[n.reason] != null)
		return el('span.dim', ` (${t('revoke.kept')})`);
	if (info?.unkept?.includes(n.reason))
		return el('span.dim', ` (${t('revoke.counts_once_trusted')})`);
	return '';
}

function leaf(n, key = null, around = {}) {
	switch (n.type) {
	case T.TEXT_UTF8:
	case T.TEXT_GB18030:
	case T.TEXT_TABLE:
	case T.TEXT_SCSU: {
		const e = el('div.part', text(n));
		e.title = encodingOf(n);
		return e;
	}
	case T.POSITION:
		return position(n);
	case T.TEMPERATURE:
		return el('div.part', `🌡 ${reading(n.value, 100, 2)} °C`);
	case T.HUMIDITY:
		return el('div.part', `💧 ${reading(n.value, 100, 2)} %`);
	case T.PRESSURE:
		return el('div.part', `${reading(n.value, 100, 2)} hPa`);
	case T.WIND:
		return el('div.part', `🌬 ${t('post.wind', { direction: reading(n.direction, 100, 2), speed: reading(n.speed, 100, 2) })}`);
	case T.ALTITUDE:
		return el('div.part', `⛰ ${reading(n.value, 1000, 1)} m`);
	case T.VOLTAGE:
		return el('div.part', `🔋 ${reading(n.value, 1000, 3)} V`);
	case T.MENTION:
		return el('div.part', postRef(n.id, '↗ '));
	case T.PICTURE:
		return picture(n, n.body, 'picture', key, around) ?? el('div.part.dim', t('post.picture_unreadable', { size: bytes(n.body.length) }), ' ', saveButton(n, key));
	case T.PICTURE_STICKER:
		// one without its picture marks nothing
		return '';
	case T.PICTURE_TEXT:
	case T.PICTURE_CAPTION:
		return el('div.part', text(n.text));
	case T.AVATAR:
		if (n.ignored)
			return el('div.part.dim', t('post.avatar_ignored', { why: avatarWhy(n.body) ?? n.ignored }));
		return picture(n, n.body, 'avatar', key);
	case T.AUDIO:
		return audioPart(n, key);
	case T.VOICE_V1:
	case T.VOICE:
		return voicePart(n, key);
	case T.MIME:
		// a picture is drawn whatever type it claims, anything else is a file
		return picture(n, n.content, 'picture', key) ?? el('div.part', '📄 ', n.fileName || t('post.unnamed'), el('span.dim', ` ${n.mime}, ${bytes(n.content.length)} `), saveButton(n, key));
	case T.FRAGMENT:
		return el('div.part.dim', t('post.fragment', { i: n.index, n: n.N, k: n.K, root: short(n.root) }), n.verified ? '' : ` (${t('post.unchecked')})`);
	case T.REQUEST_POST:
		return el('div.part.dim', postRef(n.id, `${t('post.asks_for_post')} `));
	case T.REQUEST_ROOT:
		return el('div.part.dim', t('post.asks_for_blocks', { n: n.needed, root: short(n.root) }));
	case T.REVOKE_RETIRED:
	case T.REVOKE_COMPROMISED:
		return el('div.part.warn', n.reason === 'compromised' ? t('revoke.compromised') : t('revoke.retired'), revocationNote(n, key));
	}
	return el('div.part.dim', t('post.unknown_record', { type: `0x${n.type.toString(16).padStart(2, '0')}`, size: bytes(n.body?.length ?? 0) }));
}

function post(n, key) {
	const head = el('div.post-head');
	if (n.type === T.TOPIC)
		head.append(el('strong', text(n.subject, 'subject')));
	else
		head.append(postRef(n.parent, '↩ '));
	const e = el('div.post', head,
		el('div.dim', when(n.timestamp * 1000), n.id ? ` · ${short(n.id)}` : ''),
		...withTexts(n.parts).map(([p, around]) => leaf(p, key, around)));
	// where postRef() finds it
	if (n.id) {
		e.dataset.post = hex(n.id);
		e.tabIndex = -1;
	}
	if (n.id && !n.dropped) {
		const b = el('button.small.reply', t('compose.reply'));
		b.onclick = () => station.reply(n.id);
		const actions = el('div.post-actions', b);
		// in a thread, a post that came in fragments can go out again; the
		// log has the button on its reassembled payload instead
		const set = inThread ? station.setOf(n.id) : null;
		if (set) {
			const again = el('button.small', t('again.title'));
			again.onclick = () => station.resend(set);
			actions.append(again);
		} else if (station.postAgain(n.id)) {
			// one that came in one frame, its Signed record as it is
			const again = el('button.small', t('again.title'));
			again.onclick = () => station.resendPost(n.id);
			actions.append(again);
		}
		e.append(actions);
	}
	return e;
}

const DROPPED = {
	'must-understand': () => t('post.needs_newer'),
	empty: () => t('post.empty_dropped'),
};

// only a verified signature puts a face and a trust button on it
function signed(n) {
	if (n.verified !== true) {
		const state = n.verified === false ? el('span.bad', `✗ ${t('post.signed_bad')}`) : el('span.dim', `? ${t('post.signed_unchecked')}`);
		return el('div.box', el('div.box-head', state, ' ', ...parts(t('post.by_fingerprint'), { key: el('span.key', short(n.key)) })), n.dropped ? null : nodes(n.children));
	}
	return el('div.box', el('div.box-head.signer', el('span.ok', '✓'), ...signer(n)), n.dropped ? null : nodes(n.children, hex(n.key)));
}

// key: the hex key of the innermost verified signature around n, or null
export function node(n, key = null) {
	let e;
	if (n.type === T.SIGNED)
		e = signed(n);
	else if (n.type === T.KEYED)
		e = el('div.box', el('div.box-head', el('span.dim', `🔑 ${t('post.keyed')} `), el('span.key', short(n.tag))), nodes(n.children));
	else if (n.type === T.BUNDLE)
		e = el('div.box', el('div.box-head.dim', t('post.bundle')), nodes(n.children, key));
	else if (n.type === T.TOPIC || n.type === T.REPLY)
		e = post(n, key);
	else
		e = leaf(n, key);
	if (n.prefixes?.length)
		e.prepend(el('div.chips', ...n.prefixes.map((p) => prefix(p, trusted(key)))));
	if (n.dropped) {
		e.classList.add('dropped');
		e.prepend(el('div.bad', DROPPED[n.dropped]?.() ?? n.dropped));
	}
	return e;
}

export const nodes = (list, key = null) => el('div.nodes', ...list.map((n) => node(n, key)));

// A post of the BBS tree (tree.js): its signer, as in the log, then the
// post with its prefixes; a retired key is marked from the post's arrival
export function postBox(p) {
	drawing = p.arrival;
	inThread = true;
	try {
		const box = el('div.box.tree-post', el('div.box-head.signer', el('span.ok', '✓'), ...signer(p.signed)), node(p.node, hex(p.signed.key)));
		touchToPlay(box);
		return box;
	} finally {
		drawing = null;
		inThread = false;
	}
}

// a text record as text, or its short hash if it can't be decoded
export const textOf = (record, cls = 'text') => text(record, cls);

// the head line of an entry or event: time, call sign and the rest
export function head(arrival, callSign, ...rest) {
	return el('div.entry-head', el('span.time', when(arrival)), ' ', el('span.call', callSign ?? '—'), ...rest);
}

// a station entry (station.js): a frame as received
export function entry(e) {
	drawing = e.arrival;
	try {
		return entryBox(e);
	} finally {
		drawing = null;
	}
}

function entryBox(e) {
	const info = [];
	if (e.mode !== null && e.mode !== undefined)
		info.push(t('entry.mode', { mode: e.mode }));
	info.push(e.used !== undefined ? t('entry.used', { used: bytes(e.used), size: bytes(e.size) }) : bytes(e.size));
	if (e.snr)
		info.push(t('entry.snr', { snr: decimal(e.snr.median, 1) }));
	if (e.bitFlips)
		info.push(t('entry.bit_flips', { n: e.bitFlips }));
	const tier = e.tier === 'precious' ? t('station.precious') : t('station.logged');
	const box = el('article.entry', head(e.arrival, e.callSign, el('span.dim', ` ${info.join(' · ')}`),
		e.error ? el('span.badge.bad', t('entry.dropped')) : e.tier ? el('span.badge', e.sent ? `${t('entry.sent')} · ${tier}` : tier) : el('span.badge.dim', t('entry.not_kept'))));
	if (e.error) {
		box.append(el('div.bad', t('entry.malformed', { why: e.error })));
	} else {
		if (!e.nodes.length)
			box.append(el('div.dim', t('hex.empty')));
		box.append(nodes(e.nodes));
	}
	for (const f of e.fragments) {
		if (f.nodes) {
			const again = el('button.small', t('again.title'));
			again.onclick = () => station.resend(f.key);
			box.append(el('div.box', el('div.box-head.ok.row-between', el('span', t('entry.reassembled', { size: bytes(f.used) })), again), nodes(f.nodes)));
		}
		else if (f.error)
			box.append(el('div.bad', t('entry.reassembled_malformed', { why: f.error })));
		else if (f.failed)
			box.append(el('div.bad', t('entry.blocks_failed')));
		else if (f.have)
			box.append(el('div.dim', t('entry.blocks', { have: f.have, n: f.K })));
	}
	box.firstChild.prepend(marking(e));
	touchToPlay(box);
	return box;
}

// the checkbox marking an entry's frame for deleting
function marking(e) {
	const mark = el('input');
	mark.type = 'checkbox';
	mark.checked = station.marked(e);
	mark.setAttribute('aria-label', t('entry.mark'));
	mark.onchange = () => station.mark(e, mark.checked);
	return el('label.mark', mark);
}

// a decoder event that isn't a frame: pings and errors
export function event(ev, arrival) {
	if (ev.type === 'ping') {
		const value = ev.value;
		const what = ev.sent ? (ev.pong ? t('entry.pong_sent') : value === PING.REQUEST ? t('entry.ping_request_sent', { value }) : t('entry.ping_sent', { value })) : value === PING.REQUEST ? t('entry.ping_request', { value }) : value === PING.DISTRESS ? t('entry.ping_distress', { value }) : t('entry.ping', { value });
		return el('article.entry.event', head(arrival, ev.callSign, el(value === PING.DISTRESS ? 'span.bad' : 'span.dim', ` ${what}`)));
	}
	const what = { preamble: () => t('entry.preamble'), 'call sign': () => t('entry.call_sign'), mode: () => t('entry.unknown_mode', { mode: ev.mode }), payload: () => t('entry.payload') }[ev.what]?.() ?? ev.what;
	return el('article.entry.event', head(arrival, ev.callSign, el('span.bad', ` ${what}`)));
}
