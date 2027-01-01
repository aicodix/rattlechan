// The page: tabs, the log of everything received and sent, sending, and
// the station's settings, receiver and storage. The work is done in
// station.js, sender.js, receiver.js and transmitter.js.

import { opfsBackend, memoryBackend, openStore, TIERS } from './storage.js';
import { exportArchive, importArchive } from './archive.js';
import { loadCrypto } from './crypto.js';
import { loadHydra } from './hydra.js';
import { openStation } from './station.js';
import { listen, inputs, decodeRecording } from './receiver.js';
import { sizes, chainParts, chainModes, compose, composeAvatar, bundled, unsent, attachment, fileName, FILES_MAX, FILES_MAX_BYTES, fill, pack, split, pick, secondsFor, airtime, needs, SECONDS_DEFAULT, SNR_DEFAULT, REDUNDANCY_DEFAULT } from './sender.js';
import { wake, quiet, encoderFor, play, playParts, LEVEL_DEFAULT, LEVEL_MIN, TONE_DEFAULT, TONE_MIN } from './transmitter.js';
import { PING } from './robusto.js';
import { encodeCall, decodeText, fromCall, fromName, position as positionRecord, textUTF8, audioInfo, avatarProblem, AVATAR_MAX_BYTES, AVATAR_MIN_PIXELS, AVATAR_MAX_PIXELS, AVATAR_MAX_RATIO, STICKER_SHAPES, signed as signedRecord, payload as framePayload, encodeLength, walk, shortText, isText, pictureText, pictureCaption, pictureSticker, SHORT_TEXT_MAX, T } from './records.js';
import { COLORS, TEXTS_MAX, PLACES_MAX, layout, sticker, nearest, overlay, isBubble, layered } from './overlay.js';
import { smallestText } from './encodings.js';
import { openKeys } from './keys.js';
import { channel as lbtChannel, backoff } from './lbt.js';
import { posts as treePosts, conversations, boards, chat, replyKey, replyKeys, repeatable, REPEAT_DAYS } from './tree.js';
import { pictureInfo, heicInfo, huge, trimmed, photoWithin, FORMATS, PHOTO_TYPE } from './pictures.js';
import * as view from './render.js';
import { running } from './version.js';
import { simd } from './wasm.js';
import { voiceWorker, bitrateOf, bitrateAt, stepOf, peel, louder, BITRATE_MIN, BITRATE_MAX, BITRATE_STEPS, BITRATE_DEFAULT, SECONDS_MAX as VOICE_SECONDS_MAX, RATES as VOICE_RATES } from './voice.js';
import { photoWorker, isOldPhoto, photoSize, photoDivisor, averaged, DECODED_MAX, budgetAt, positionOf, psnr, STEPS as PHOTO_STEPS, BUDGET_MIN as PHOTO_BUDGET_MIN, BUDGET_MAX as PHOTO_BUDGET_MAX, BUDGET_DEFAULT as PHOTO_BUDGET_DEFAULT } from './photo.js';
import { t, setLanguage, pick as pickLanguage, translate, direction, current as currentLanguage, locale, LANGUAGES } from './i18n.js';

const $ = (id) => document.getElementById(id);
const MiB = 1024 * 1024;
// the log shows this many entries; the store keeps more
const SHOWN = 300;

// per-viewer conveniences, which may be unavailable
const remember = (key, value) => {
	try {
		localStorage.setItem(`rattlechan.${key}`, value);
	} catch {}
};
const recall = (key) => {
	try {
		return localStorage.getItem(`rattlechan.${key}`);
	} catch {
		return null;
	}
};

// the device's position for Compose (see takeFix()) and coordinates as
// shown, in degrees, the same in every language
let fix = null;
let fixing = 0;
const degrees = (v) => (v / 1e7).toFixed(7);

// the language picked on this device, else the browser's, put into the
// page before anything else is drawn
await setLanguage(recall('language') || pickLanguage());
document.documentElement.lang = currentLanguage();
document.documentElement.dir = direction();
translate(document.body);

// a text with elements (or strings) in its {places}, as a list for
// append(); what goes in is never read for places itself
const tParts = (key, params) => t(key, 'n' in params ? { n: params.n } : {}).split(/\{(\w+)\}/)
	.map((s, i) => i % 2 ? (s in params ? (params[s] instanceof Node ? params[s] : String(params[s])) : `{${s}}`) : s)
	.filter((s) => s !== '');

// what the Compose tab and the inbox box said last when a post was
// collected, so a later change keeps it true only while it still shows
const notes = { send: null, inbox: null };
const note = (where, id, text) => {
	notes[where] = text;
	$(id).textContent = text;
};

const status = (text, cls = 'dim') => {
	$('status').textContent = text;
	$('status').className = cls;
};

// ---------------------------------------------------------------- tabs

function showTab(name) {
	for (const b of document.querySelectorAll('nav [role=tab]')) {
		const on = b.dataset.tab === name;
		b.setAttribute('aria-selected', on);
		$(b.dataset.tab).hidden = !on;
	}
	remember('tab', name);
	if (name === 'station') {
		refreshStorage();
		showTopics();
	}
	if (name === 'inbox' || name === 'boards')
		showReading();
	if (name === 'outbox')
		showOutbox();
}

for (const b of document.querySelectorAll('nav [role=tab]'))
	b.onclick = () => showTab(b.dataset.tab);

// ------------------------------------------------------------- startup

if ('serviceWorker' in navigator)
	navigator.serviceWorker.register('sw.js').catch(() => {});

let store, station, persistent = false;
// when the storage figures were last shown
let lastStorageRefresh = 0;
try {
	store = await openStore(await opfsBackend());
} catch {
	store = await openStore(memoryBackend());
	status(t('app.no_storage'), 'warn');
}
try {
	persistent = await navigator.storage.persisted();
} catch {}

const [crypto, hydra] = await Promise.all([
	loadCrypto().catch(() => null),
	loadHydra().catch(() => null),
]);
// ----------------------------------------------------------------- log

// the station's own keys by fingerprint, filled by fillKeys()
let ownKeys = new Map();

// what the page knows about a key: an own key says who it is from the key
// list, before any post has
function keyInfo(key) {
	const info = station.keyInfo(key);
	const own = ownKeys.get(key);
	return own ? { ...info, own: true, callSign: own.callSign, name: own.name } : { ...info, own: false };
}

// whether an entry holds a revocation the station acts on
const revokes = (e) => [e.facts, ...(e.fragments ?? []).map((f) => f.facts)].some((f) => f?.revocations.length);

// after a revocation: the key cards, Sign as and the log change
async function revoked() {
	showRelay();
	await fillKeys();
	redraw();
	refreshStorage();
}

// what the log shows, newest last: () => element, so it can be drawn
// again when trust changes what an entry looks like; a frame's has its
// station entry as entry. Only the newest SHOWN are drawn, older ones move
// up as frames are deleted.
let items = [];

function showMore() {
	$('log-more').hidden = items.length <= SHOWN;
	$('log-more').textContent = t('log.only_newest', { n: SHOWN });
}

function add(draw) {
	items.push(draw);
	readingChanged();
	$('log-empty').hidden = true;
	$('entries').prepend(draw());
	if (items.length > SHOWN) {
		$('entries').lastElementChild.remove();
		showMore();
	}
}

const addEntry = (e) => {
	add(Object.assign(() => view.entry(e), { entry: e }));
	$('marked').hidden = false;
};

// the entries whose frames are marked for deleting, all at once behind
// typing DELETE, which starts over when the marks change
const marked = new Set();

function showMarked() {
	const n = marked.size;
	$('marked').hidden = !items.some((draw) => draw.entry);
	$('marked').classList.toggle('some', n > 0);
	$('marked-count').textContent = t('log.marked', { n });
	$('unmark').disabled = $('marked-again').disabled = $('marked-delete').disabled = n === 0;
	$('marked-again').textContent = `${t('again.title')}…`;
	if (!n) {
		$('marked-area').hidden = true;
		$('marked-delete').setAttribute('aria-expanded', 'false');
	}
	$('marked-confirm').value = '';
	$('marked-now').disabled = true;
	$('marked-now').textContent = t('log.delete_now', { n });
}

$('unmark').onclick = () => {
	marked.clear();
	redraw();
	showMarked();
};
$('marked-again').onclick = () => sendMarked([...marked]);
$('marked-delete').onclick = () => {
	const open = $('marked-area').hidden;
	$('marked-area').hidden = !open;
	$('marked-delete').setAttribute('aria-expanded', String(open));
	if (open)
		$('marked-confirm').focus({ preventScroll: true });
};
$('marked-confirm').oninput = () => {
	$('marked-now').disabled = $('marked-confirm').value !== 'DELETE';
};

function redraw() {
	$('entries').replaceChildren(...items.slice(-SHOWN).map((draw) => draw()).reverse());
	$('log-empty').hidden = items.length > 0;
	showMore();
	readingChanged();
}

// ------------------------------------------------------ inbox and boards

// what is open: a board, and a conversation by its root's ID, per tab
const reading = { inbox: { conversation: null }, boards: { board: null, conversation: null } };
// direct conversations whose posts by others the user opened
const strangersShown = new Set();
// the inbox conversation open, and the post the box below it answers
// (null: the newest), and the key picked to answer with, by conversation
const inboxReply = { c: null, target: null, keys: new Map() };
// what was heard of the call signs watched, read once (see heardPing)
let watchHeard = null;

// who this station is, for the inbox: its keys, call signs and names,
// a name both in its smallest encoding and in UTF-8
function myself() {
	const calls = new Set([$('call-sign').value.trim().toUpperCase()].filter(Boolean));
	const names = [];
	for (const k of ownKeys.values()) {
		if (k.callSign)
			calls.add(k.callSign);
		if (k.name)
			names.push(smallestText(k.name), textUTF8(k.name));
	}
	return { keys: new Set(ownKeys.keys()), calls, names };
}

// redrawn when frames arrive or trust changes, if a reading tab is open
let readingPending = false;
function readingChanged() {
	if (readingPending || ($('inbox').hidden && $('boards').hidden))
		return;
	readingPending = true;
	setTimeout(() => {
		readingPending = false;
		showReading();
	}, 200);
}

const INBOX_WHY = {
	key: () => t('inbox.why_key'),
	mine: () => t('inbox.why_mine'),
	call: (c) => t('inbox.why_call', { call: c.root.to.handle }),
	name: () => t('inbox.why_name'),
};

// a post's author in one line: call sign and name once trusted or own,
// otherwise the short fingerprint
const author = (p) => view.el('span.who', view.whoOf(p.key));

// the latest distinct authors of a board, newest first, those with a
// trusted avatar ahead of the others
function recentKeys(conversationList, most = 5) {
	const last = new Map();
	for (const c of conversationList)
		for (const p of c.posts)
			if (!c.hidden.has(p) && !(last.get(p.key) >= p.arrival))
				last.set(p.key, p.arrival);
	const keys = [...last].sort((a, b) => b[1] - a[1]).map(([k]) => k);
	const shown = (k) => {
		const info = station.keyInfo(k);
		return info.trusted && !!info.avatar;
	};
	return [...keys.filter(shown), ...keys.filter((k) => !shown(k))].slice(0, most);
}

function subject(c) {
	const n = c.root.node;
	return n.type === T.TOPIC ? view.textOf(n.subject, 'subject') : view.el('span.dim', `↩ ${t('reading.not_received', { id: c.root.parent.slice(0, 8) })}`);
}

// one conversation in a list; in the inbox with its last post in one line
function conversationRow(c, open, last = false) {
	const shown = c.posts.length - c.hidden.size;
	const why = c.inbox && INBOX_WHY[c.inbox](c);
	const row = view.el('button.row-card', view.face(c.root.key), view.el('span.row-text',
		view.el('strong', subject(c)),
		view.el('span.dim', author(c.root), ` · ${t('reading.posts', { n: shown })}${c.hidden.size ? ` ${t('reading.plus_others', { n: c.hidden.size })}` : ''} · ${view.when(c.last)}`),
		why ? view.el(c.inbox === 'name' || c.inbox === 'call' ? 'span.warn' : 'span.ok', why) : '',
		last ? lastLine(c) : ''));
	row.onclick = open;
	return row;
}

// the last post of a conversation as written, who and what in one line
function lastLine(c) {
	const p = chat(c, strangersShown.has(c.root.id)).at(-1);
	const e = view.el('span.last', t('reading.last_line', { who: ownKeys.has(p.key) ? t('reading.you') : view.whoOf(p.key), what: view.gist(p) }));
	e.dir = 'auto';
	return e;
}

// a conversation as a tree: replies under their parents, by arrival,
// indented a few levels at most; in a direct one, posts by others behind
// a button. As a chat (the inbox), its posts one below the other in the
// order they were written, the station's own on the right, each Reply
// saying what it answers.
function thread(c, back, backLabel, asChat = false) {
	const showAll = strangersShown.has(c.root.id);
	const branch = (p, depth) => {
		if (c.hidden.has(p) && !showAll)
			return null;
		const box = view.el(`div.tree-node.depth-${Math.min(depth, 4)}`, view.postBox(p));
		for (const child of p.children) {
			const e = branch(child, depth + 1);
			if (e)
				box.append(e);
		}
		return box;
	};
	const top = view.el('button.small', `← ${backLabel}`);
	top.onclick = back;
	const posts = chat(c, showAll);
	const again = view.el('button.small', t('again.thread'));
	again.onclick = () => sendThreadAgain(posts);
	// a post alone has its own button
	const out = [view.el('div.thread-bar', top, posts.length > 1 ? again : ''), view.el('h2.thread-subject', subject(c))];
	if (c.place.kind === 'direct')
		out.push(view.el('p.dim', t('reading.direct')));
	if (c.place.kind === 'elsewhere')
		out.push(view.el('p.dim', t('reading.elsewhere')));
	out.push(asChat ? view.el('div.chat', ...posts.map((p) => chatPost(c, p))) : branch(c.root, 0));
	if (c.hidden.size) {
		const b = view.el('button.small', showAll ? t('reading.hide_others', { n: c.hidden.size }) : t('reading.more_others', { n: c.hidden.size }));
		b.onclick = () => {
			if (showAll)
				strangersShown.delete(c.root.id);
			else
				strangersShown.add(c.root.id);
			showReading();
		};
		out.push(view.el('div.row', b));
	}
	return out;
}

// one post of a chat, the station's own on the right
const chatPost = (c, p) => view.el(`div.chat-post${ownKeys.has(p.key) ? '.mine' : ''}`, view.postBox(p));

const boardName = (b) => b.board === 'everyone' ? t('boards.everyone') : b.board === 'elsewhere' ? t('boards.elsewhere') : view.textOf(b.name, 'board-name');

function showReading() {
	if (!station)
		return;
	const list = conversations(station.entries(), myself());
	const byId = (id) => list.find((c) => c.root.id === id);
	// the inbox
	const inbox = list.filter((c) => c.inbox);
	const ic = reading.inbox.conversation && byId(reading.inbox.conversation);
	showInboxReply(ic);
	if (ic) {
		$('inbox-view').replaceChildren(...thread(ic, () => {
			reading.inbox.conversation = null;
			showReading();
		}, t('tab.inbox'), true));
	} else {
		reading.inbox.conversation = null;
		const rows = inbox.length ? view.el('div.rows', ...inbox.map((c) => conversationRow(c, () => {
			reading.inbox.conversation = c.root.id;
			showReading();
			window.scrollTo(0, 0);
		}, true))) : null;
		$('inbox-view').replaceChildren(view.el('h2', t('tab.inbox')), ...rows ? [rows] : [view.el('p.dim', t('inbox.empty'))]);
		// the watched call signs above the conversations, once read
		const drawn = $('inbox-view').lastChild;
		Promise.all([watched(), heardNow()]).then(([list, all]) => {
			const cards = watchCards(list, all);
			if (!cards.length || $('inbox-view').lastChild !== drawn)
				return;
			if (!rows)
				drawn.remove();
			$('inbox-view').firstChild.after(...cards);
		});
	}
	// the boards
	const all = boards(list);
	const board = reading.boards.board && all.find((b) => b.board === reading.boards.board);
	const bc = board && reading.boards.conversation && board.conversations.find((c) => c.root.id === reading.boards.conversation);
	if (bc) {
		$('boards').replaceChildren(...thread(bc, () => {
			reading.boards.conversation = null;
			showReading();
		}, board.board === 'everyone' ? t('boards.everyone') : board.board === 'elsewhere' ? t('boards.elsewhere') : t('boards.board')));
	} else if (board) {
		reading.boards.conversation = null;
		const top = view.el('button.small', `← ${t('tab.boards')}`);
		top.onclick = () => {
			reading.boards.board = null;
			showReading();
		};
		const again = view.el('button.small', t('boards.send_again'));
		const said = view.el('p.dim');
		again.onclick = async () => {
			again.disabled = true;
			said.textContent = await collectBoard(board.board).catch((err) => t('boards.cant_collect', { why: err.message }));
			again.disabled = false;
		};
		$('boards').replaceChildren(view.el('div.thread-bar', top), view.el('h2', boardName(board)),
			board.board === 'elsewhere' ? '' : view.el('div.row', again, view.el('span.dim', t('boards.send_again_about'))), said,
			board.conversations.length ? view.el('div.rows', ...board.conversations.map((c) => conversationRow(c, () => {
				reading.boards.conversation = c.root.id;
				showReading();
				window.scrollTo(0, 0);
			}))) : view.el('p.dim', t('boards.empty')));
	} else {
		reading.boards.board = null;
		$('boards').replaceChildren(view.el('h2', t('tab.boards')), view.el('div.rows', ...all.map((b) => {
			const faces = recentKeys(b.conversations);
			const row = view.el('button.row-card', view.el('span.row-text', view.el('strong', boardName(b)),
				view.el('span.dim', `${t('boards.conversations', { n: b.conversations.length })}${b.last ? ` · ${view.when(b.last)}` : ''}`),
				faces.length ? view.el('span.faces', ...faces.map((k) => view.face(k))) : ''));
			row.onclick = () => {
				reading.boards.board = b.board;
				showReading();
				window.scrollTo(0, 0);
			};
			return row;
		})), view.el('p.dim', t('boards.about')));
	}
}

// a fresh station on the store, its frames in the log
async function restart() {
	station = await openStation({ store, crypto, hydra });
	await findPending();
	watchHeard = null;
	items = [];
	$('entries').replaceChildren();
	$('log-more').hidden = true;
	for (const e of await station.replay())
		addEntry(e);
	$('log-empty').hidden = items.length > 0;
	marked.clear();
	showMarked();
}

// asking before trusting, then moving the key's frames
// posts that came in one frame, by post ID, for Send again (signedOfPost),
// declared here since drawing the log at startup asks already
let signedOf = { all: null, n: -1, map: new Map() };
// the signed posts by ID, as tree.js has them, for naming a post by who
// wrote it and what it says (view.postRef), made again as frames arrive
let postsOf = { all: null, n: -1, map: new Map() };
// the station's own posts waiting in the Outbox, by the ID they will have,
// in its order, as tree.js has posts: so replies to them can be written
// before they went out
let pending = new Map();
async function findPending() {
	const found = new Map();
	for (const p of (await store.getData('outbox'))?.posts ?? []) {
		if (p.again || p.pong)
			continue;
		try {
			const node = unsent(asComposed(p), fromHex(p.key));
			found.set(view.hex(node.id), { id: view.hex(node.id), node, key: p.key, parent: p.parent ?? null, collected: p.collected });
		} catch {}
	}
	pending = found;
}
// a collected post as compose() takes it
function asComposed(p) {
	return {
		kind: p.kind, subject: p.subject, text: p.text, timestamp: p.timestamp,
		parts: (p.parts ?? []).map(fromBase64),
		position: p.position ?? null,
		parent: p.parent && fromHex(p.parent),
		to: p.to?.key ? { key: fromHex(p.to.key) } : p.to,
	};
}
function fromBase64(s) {
	return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function postOf(h) {
	if (!station)
		return null;
	const all = station.entries();
	if (postsOf.all !== all || postsOf.n !== all.length)
		postsOf = { all, n: all.length, map: treePosts(all) };
	return postsOf.map.get(h) ?? pending.get(h) ?? null;
}
view.configure({
	// an own key says who it is from the key list, before any post has
	keyInfo: (key) => keyInfo(key),
	trust: async (key, on) => {
		if (on && !await view.confirmTrust(key))
			return;
		await station.setTrust(key, on);
		showRelay();
		showTopics();
		await fillKeys();
		redraw();
		refreshStorage();
	},
	reply: (id) => {
		// in an inbox conversation, the box below it answers
		const c = inboxReply.c;
		if (!$('inbox').hidden && c?.posts.some((p) => p.id === view.hex(id))) {
			inboxReply.target = view.hex(id);
			showInboxReply(c);
			$('inbox-text').focus();
			return;
		}
		replyInCompose(id);
	},
	setOf: (id) => setOfPost(view.hex(id)),
	resend: (set) => sendAgain(set),
	postAgain: (id) => signedOfPost(view.hex(id)) !== null,
	resendPost: (id) => sendPostAgain(view.hex(id)),
	post: (h) => postOf(h),
	marked: (e) => marked.has(e),
	mark: (e, on) => {
		if (on)
			marked.add(e);
		else
			marked.delete(e);
		showMarked();
	},
});

await restart();

if (!simd)
	status(t('app.no_simd'), 'warn');
else if (!crypto || !hydra)
	status(!crypto ? t('app.no_crypto') : t('app.no_hydra'), 'warn');
else if ($('status').textContent === t('app.starting'))
	status(t('app.frames', { n: items.length }));

// ------------------------------------------------------------- receiving

let receiving = false;
// the channel as this listening hears it, for Listen Before Talk (lbt.js),
// new with each Listen
let chan = lbtChannel();

async function handle(events) {
	const arrival = Date.now();
	for (const ev of events) {
		if (ev.type === 'sync') {
			receiving = true;
			status(t('rx.receiving'), 'ok');
		} else if (ev.type === 'meta') {
			status(t('rx.receiving_from', { call: ev.callSign || '—', mode: ev.mode }), 'ok');
		} else if (ev.type === 'frame') {
			receiving = false;
			try {
				const e = await station.receive(ev.payload, {
					arrival, callSign: ev.callSign || null, mode: ev.mode, snr: ev.snr, bitFlips: ev.bitFlips,
				});
				addEntry(e);
				if (revokes(e))
					await revoked();
				status(t('rx.frame_from', { call: ev.callSign || '—' }));
			} catch (err) {
				const message = err.message;
				add(() => view.el('article.entry', view.head(arrival, ev.callSign), view.el('div.bad', t('rx.not_kept', { why: message }))));
			}
		} else {
			receiving = false;
			add(() => ev.type === 'ping' && ev.value === PING.REQUEST ? pongRequest(ev, arrival) : view.event(ev, arrival));
			if (ev.type === 'ping')
				await heardPing(ev, arrival);
			if (ev.type === 'error')
				status(t('rx.error', { what: ev.what }), 'warn');
		}
	}
	if (events.some((e) => e.type === 'frame') && Date.now() - lastStorageRefresh > 2000)
		refreshStorage();
}

// one report after the other, so frames are stored in the order they came
let queue = Promise.resolve();
const enqueue = (events) => {
	queue = queue.then(() => handle(events)).catch((err) => status(err.message, 'bad'));
	return queue;
};

// delete the marked frames, between reports so the station isn't receiving
// meanwhile
$('marked-now').onclick = () => {
	const list = [...marked];
	$('marked-confirm').value = '';
	$('marked-now').disabled = true;
	queue = queue.then(async () => {
		const n = await station.remove(list);
		items = items.filter((draw) => !list.includes(draw.entry));
		list.forEach((e) => marked.delete(e));
		redraw();
		showMarked();
		showTopics();
		refreshStorage();
		status(t('log.deleted', { n }));
	}).catch((err) => status(t('danger.cant_delete', { why: err.message }), 'bad'));
};

let receiver = null;
// when Record is ready after the receiver started (showRecording), and
// whether the post is locked (lockSend)
const SETTLE_MS = 3000;
let settledAt = 0, settleTimer = 0, sendLocked = false;
let wakeLock = null;

// the clipping warning stays on for 2 seconds instead of blinking
let hotUntil = 0;
// the channel as listen before talk sees it, under the meter, while
// listening; drawn as the meter is, only while it can be seen
function showChannel() {
	const e = $('channel-state');
	e.hidden = !receiver;
	if (!receiver)
		return;
	const why = sending ? 'sending' : chan.why(Date.now());
	const [text, cls] = why === 'sending' ? [t('lbt.sending'), 'dim']
		: why === 'listening first' ? [t('lbt.checking'), 'dim']
		: why === null ? [t('lbt.clear'), 'ok']
		: [t('lbt.busy', { why: busyWhy(why) }), 'warn'];
	e.textContent = text;
	e.className = cls;
}

// what keeps the channel busy, as lbt.js says it, for people
const busyWhy = (why) => ({
	'listening first': t('lbt.listening_first'),
	'a Rattlechan frame': t('lbt.frame'),
	'a signal': t('lbt.signal'),
	'a signal just now': t('lbt.signal_just_now'),
})[why] ?? why;

const level = (peak) => {
	// -60..0 dBFS over the width of the meter
	const db = peak > 0 ? 20 * Math.log10(peak) : -60;
	$('level').style.width = `${Math.max(0, Math.min(100, (db + 60) / 60 * 100))}%`;
	if (peak > 0.9)
		hotUntil = Date.now() + 2000;
	$('level').classList.toggle('hot', Date.now() < hotUntil);
};

// The screen stays on as long as the app is open: a phone stops the
// microphone and the audio once its screen goes dark. The browser drops the
// lock when the page is hidden, so it is taken again when it shows, and iOS
// may drop it while the page is shown, when the microphone prompt appears,
// say, so then it is asked for again a second later, at most every ten
// seconds by itself; a tap asks again too, and so do Listen and the end of
// a transmission. The Station tab says how it stands, so a phone that still
// goes dark shows why: kept on, refused with the browser's reason, let go
// of by the system, or not possible in this browser.
const showScreen = (text, ok = false) => {
	$('screen').textContent = text;
	$('screen').className = ok ? 'dim' : 'warn';
};
let waking = false;
let retried = 0;
async function keepAwake() {
	if (!('wakeLock' in navigator)) {
		showScreen(t('screen.cant'));
		return;
	}
	if (waking || (wakeLock && !wakeLock.released) || document.visibilityState !== 'visible')
		return;
	waking = true;
	try {
		const lock = await navigator.wakeLock.request('screen');
		wakeLock = lock;
		showScreen(t('screen.on'), true);
		lock.addEventListener('release', () => {
			if (wakeLock !== lock)
				return;
			wakeLock = null;
			if (document.visibilityState !== 'visible')
				return;
			showScreen(t('screen.let_go'));
			if (Date.now() - retried >= 10000) {
				retried = Date.now();
				setTimeout(keepAwake, 1000);
			}
		});
	} catch (err) {
		showScreen(t('screen.refused', { why: `${err.name}${err.message ? `: ${err.message}` : ''}` }));
	}
	waking = false;
}
document.addEventListener('visibilitychange', keepAwake);
document.addEventListener('pointerdown', keepAwake, true);
keepAwake();

async function fillInputs(current) {
	const sel = $('input');
	const list = await inputs().catch(() => []);
	sel.replaceChildren(view.el('option', t('station.default_input')));
	sel.firstChild.value = '';
	for (const d of list) {
		if (!d.deviceId || d.deviceId === 'default')
			continue;
		const o = view.el('option', d.label || t('rx.input_n', { n: sel.length }));
		o.value = d.deviceId;
		sel.append(o);
	}
	sel.value = [...sel.options].some((o) => o.value === current) ? current : '';
}

// Listen and Stop are two buttons, as on the modem's page, so it is always
// clear what a tap does, also when the audio hangs. Listen always starts
// over with a new microphone and context, also when already listening:
// iOS can leave a receiver that claims to run but hears nothing after the
// app was in the background, and a microphone asked for while the old one
// is still there doesn't work then. Neither button is ever disabled or
// waits on the audio system, and a start that hangs and settles later,
// after another Listen or a Stop, is stopped right away.
let listening = 0;
let heard = 0;
let listeningText = '';
let silentUntil = 0;

function startListening() {
	stopListening();
	const attempt = listening;
	chan = lbtChannel();
	$('receiver').textContent = t('rx.starting');
	status(t('rx.starting_microphone'));
	listen({
		deviceId: $('input').value || recall('input') || null,
		onEnded: () => {
			if (attempt !== listening)
				return;
			stopListening();
			$('receiver').textContent = t('rx.microphone_ended');
			$('receiver').classList.add('warn');
			status(t('rx.not_listening'), 'warn');
		},
		onReport: (r) => {
			if (attempt !== listening)
				return;
			heard = Date.now();
			// the meter keeps showing the input, but the station
			// doesn't decode itself; nothing to draw while it can't be
			// seen, on another tab or with the app in the background
			if (!$('station').hidden && !document.hidden)
				level(r.peak);
			if (Date.now() < deafUntil) {
				if (!$('station').hidden && !document.hidden)
					showChannel();
				return;
			}
			// the channel, but not while this station sends: its own
			// audio would count
			chan.hear(Date.now(), r.channel, r.busy);
			if (!$('station').hidden && !document.hidden)
				showChannel();
			if (r.events.length) {
				enqueue(r.events);
			} else if (!r.busy && receiving) {
				receiving = false;
				status(t('rx.listening'));
			}
		},
	}).then((r) => {
		if (attempt !== listening) {
			r.stop();
			return;
		}
		receiver = r;
		receiverChanged();
		heard = Date.now();
		// the microphone prompt may have let go of the screen
		keepAwake();
		listeningText = r.label ? t('rx.listening_at_on', { rate: r.rate, input: r.label }) : t('rx.listening_at', { rate: r.rate });
		$('receiver').textContent = listeningText;
		status(t('rx.listening'));
		fillInputs(r.deviceId);
	}, (err) => {
		if (attempt !== listening)
			return;
		$('receiver').textContent = t('rx.cant_listen', { why: err.message });
		$('receiver').classList.add('warn');
		status(t('rx.not_listening'), 'warn');
	});
}

// cuts off a transmission too, as on the modem's page: it may play through
// the receiver's context, and a new microphone stalls any running context
function stopListening() {
	listening += 1;
	sending?.stop();
	wakeWait?.();
	quiet();
	const r = receiver;
	receiver = null;
	r?.stop();
	if (r)
		receiverChanged();
	silentUntil = 0;
	level(0);
	showChannel();
	$('receiver').textContent = t('station.not_listening');
	$('receiver').classList.remove('warn');
	status(t('rx.not_listening'));
}

$('listen').onclick = startListening;
$('stop-listening').onclick = stopListening;

// iOS can leave the microphone silent after the app was in the background,
// without any event: the worker reports at least every fifth of a second,
// so a second without a report means no samples arrive. The warning
// latches for two seconds instead of blinking.
setInterval(() => {
	if (!receiver)
		return;
	const now = Date.now();
	if (now - heard > 1000) {
		silentUntil = now + 2000;
		level(0);
		const h = receiver.health();
		$('receiver').textContent = (h.muted ? t('rx.no_audio_muted', { audio: h.context, microphone: h.track }) : t('rx.no_audio', { audio: h.context, microphone: h.track }));
		$('receiver').classList.add('warn');
		status(t('rx.no_audio_short'), 'warn');
	} else if (silentUntil && now >= silentUntil) {
		silentUntil = 0;
		$('receiver').textContent = listeningText;
		$('receiver').classList.remove('warn');
		status(t('rx.listening'));
	}
}, 500);

$('input').onchange = () => {
	remember('input', $('input').value);
	if (receiver)
		startListening();
};

$('recording').onchange = async () => {
	const file = $('recording').files[0];
	$('recording').value = '';
	if (!file)
		return;
	$('receiver').textContent = t('rx.decoding', { file: file.name });
	try {
		const events = await decodeRecording(new Uint8Array(await file.arrayBuffer()));
		await enqueue(events);
		const n = events.filter((e) => e.type === 'frame').length;
		$('receiver').textContent = t('rx.decoded', { file: file.name, n });
		$('log').scrollIntoView();
	} catch (err) {
		$('receiver').textContent = t('rx.cant_decode', { file: file.name, why: err.message });
	}
};

// ------------------------------------------------------------- storage

async function refreshStorage() {
	// a tap on Station while the store still opens
	if (!store)
		return;
	lastStorageRefresh = Date.now();
	const settings = await store.settings();
	for (const tier of TIERS) {
		$(`used-${tier}`).textContent = view.bytes(await store.usage(tier));
		if (document.activeElement !== $(`budget-${tier}`))
			$(`budget-${tier}`).value = Math.round(settings.budgets[tier] / MiB);
	}
	let est = null;
	try {
		est = await navigator.storage.estimate();
	} catch {}
	try {
		persistent = await navigator.storage.persisted();
	} catch {}
	const p = $('persist');
	p.replaceChildren(
		persistent ? view.el('span.ok', t('storage.persistent')) : view.el('span.warn', t('storage.not_persistent')),
		est ? ` ${t('storage.used', { used: view.bytes(est.usage), quota: view.bytes(est.quota) })}` : '');
	$('install-hint').hidden = persistent;
	$('last-export').textContent = settings.lastExport ? t('storage.last_export', { when: view.when(settings.lastExport) }) : t('storage.never_exported');
}

for (const tier of TIERS)
	$(`budget-${tier}`).onchange = async (e) => {
		const mib = Number(e.target.value);
		if (!Number.isFinite(mib) || mib < 0)
			return refreshStorage();
		const gone = await store.setSettings({ budgets: { [tier]: Math.round(mib * MiB) } });
		$('import-result').textContent = gone.length ? t('storage.evicted', { n: gone.length }) : '';
		refreshStorage();
	};

// A transmission saved as a file: 16-bit mono at FILE_RATE, the rate of a
// video's sound, a quarter second of silence at both ends, at half the
// modem's full scale to leave headroom, as examples/session.mjs makes its
// WAV. Made part by part, each turned to 16 bits as it comes, so a long
// one is never held as floats whole.
const FILE_RATE = 48000;

function wavFile(parts, rate) {
	const silence = new Int16Array(rate / 4);
	const chunks = [silence];
	let samples = 2 * silence.length;
	for (const audio of parts) {
		const pcm = new Int16Array(audio.length);
		for (let i = 0; i < audio.length; ++i)
			pcm[i] = Math.max(-32768, Math.min(32767, Math.round(audio[i] * 0.5 * 32767)));
		chunks.push(pcm);
		samples += pcm.length;
	}
	chunks.push(silence);
	const head = new DataView(new ArrayBuffer(44));
	const ascii = (at, s) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
	ascii(0, 'RIFF');
	head.setUint32(4, 36 + 2 * samples, true);
	ascii(8, 'WAVEfmt ');
	head.setUint32(16, 16, true);
	head.setUint16(20, 1, true);
	head.setUint16(22, 1, true);
	head.setUint32(24, rate, true);
	head.setUint32(28, 2 * rate, true);
	head.setUint16(32, 2, true);
	head.setUint16(34, 16, true);
	ascii(36, 'data');
	head.setUint32(40, 2 * samples, true);
	return new Blob([head, ...chunks], { type: 'audio/wav' });
}

// the local time, for a file's name: 2026-12-23_1405
function fileTime(time) {
	const d = new Date(time);
	const two = (n) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}`;
}

function downloadBlob(blob, name) {
	const a = view.el('a');
	a.href = URL.createObjectURL(blob);
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function download(bytes, name) {
	const a = view.el('a');
	a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }));
	a.download = name;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

$('export').onclick = async () => {
	download(await exportArchive(store.backend), `rattlechan-${stamp()}.tar.gz`);
	await store.setSettings({ lastExport: Date.now() });
	refreshStorage();
};

$('export-secrets').onclick = async () => {
	download(await exportArchive(store.backend, { secrets: true }), `rattlechan-secrets-${stamp()}.tar.gz`);
};

$('import').onchange = async () => {
	const file = $('import').files[0];
	$('import').value = '';
	if (!file)
		return;
	try {
		const r = await importArchive(store.backend, new Uint8Array(await file.arrayBuffer()));
		const gone = await store.reload();
		$('import-result').textContent = gone.length ? t('storage.imported_evicted', { file: file.name, added: r.added.length, kept: r.kept.length, skipped: r.skipped.length, evicted: gone.length }) : t('storage.imported', { file: file.name, added: r.added.length, kept: r.kept.length, skipped: r.skipped.length });
		// rebuild the log from the store
		await restart();
		await trustOwn();
		await fillKeys();
		await showRelay();
		showDrafts();
	} catch (err) {
		$('import-result').textContent = t('storage.cant_import', { file: file.name, why: err.message });
	}
	refreshStorage();
};

// ---------------------------------------------------------- appearance

// System follows the browser; Light or Dark is kept on this device only
const THEME_COLOR = { light: '#f7f6f3', dark: '#1c1b1a' };

function applyTheme(theme) {
	if (theme === 'light' || theme === 'dark')
		document.documentElement.dataset.theme = theme;
	else
		delete document.documentElement.dataset.theme;
	// the browser's bar: both tags follow the pick, or each its own scheme
	for (const meta of document.querySelectorAll('meta[name=theme-color]')) {
		const own = meta.media.includes('dark') ? 'dark' : 'light';
		meta.content = THEME_COLOR[THEME_COLOR[theme] ? theme : own];
	}
}

$('theme').value = document.documentElement.dataset.theme ?? '';
applyTheme($('theme').value);
$('theme').onchange = () => {
	remember('theme', $('theme').value);
	applyTheme($('theme').value);
};

// ------------------------------------------------------------ language

// The language picked on this device, or the browser's best match; a new
// one reloads the page, so everything is drawn in it. Shown once there is
// more than English.
$('language-area').hidden = Object.keys(LANGUAGES).length < 2;
for (const [code, name] of Object.entries(LANGUAGES)) {
	const o = view.el('option', name);
	o.value = code;
	o.lang = code;
	$('language').append(o);
}
$('language').value = recall('language') && recall('language') in LANGUAGES ? recall('language') : '';
$('language').onchange = () => {
	remember('language', $('language').value);
	location.reload();
};

// ---------------------------------------------------------- danger zone

$('delete-confirm').oninput = () => {
	$('delete-all').disabled = $('delete-confirm').value !== 'DELETE';
};

// everything the station keeps, the offline copy of the app and what the
// page remembers, except the appearance and the language, which belong to
// the device
$('delete-all').onclick = async () => {
	$('delete-all').disabled = true;
	$('delete-confirm').value = '';
	try {
		if (receiver)
			await stopListening();
		await queue;
		const n = await store.clear();
		try {
			await caches.delete('rattlechan');
		} catch {}
		try {
			for (const key of Object.keys(localStorage))
				if (key.startsWith('rattlechan.') && key !== 'rattlechan.theme' && key !== 'rattlechan.language')
					localStorage.removeItem(key);
		} catch {}
		await restart();
		await trustOwn();
		await fillKeys();
		await showRelay();
		showDrafts();
		$('import-result').textContent = '';
		$('delete-result').textContent = t('danger.deleted', { n });
		status(t('danger.all_deleted'));
	} catch (err) {
		$('delete-result').textContent = t('danger.cant_delete', { why: err.message });
	}
	refreshStorage();
};

// Chrome offers installing through its own prompt
let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => {
	e.preventDefault();
	installPrompt = e;
	$('install').hidden = false;
});
$('install').onclick = async () => {
	installPrompt?.prompt();
	installPrompt = null;
	$('install').hidden = true;
};

// ----------------------------------------------------------------- sending

// the station's own settings: the preamble's call sign, seconds per frame,
// SNR threshold, extra blocks
const own = async () => {
	const s = (await store.settings()).station ?? {};
	return {
		callSign: s.callSign ?? '',
		seconds: s.seconds ?? SECONDS_DEFAULT,
		snr: s.snr ?? SNR_DEFAULT,
		redundancy: s.redundancy ?? REDUNDANCY_DEFAULT,
	};
};

async function fillOwn() {
	const o = await own();
	$('call-sign').value = o.callSign;
	$('frame-seconds').value = o.seconds;
	$('snr').value = o.snr;
	$('redundancy').value = Math.round(o.redundancy * 100);
	$('watch').value = (await watched()).join(' ');
}

const validCall = (c) => {
	try {
		encodeCall(c);
		return /^[A-Z0-9/-]{1,9}$/.test(c);
	} catch {
		return false;
	}
};

async function saveOwn() {
	const call = $('call-sign').value.trim().toUpperCase();
	$('call-sign').value = call;
	const ok = !call || validCall(call);
	$('call-sign').setCustomValidity(ok ? '' : t('keys.call_rule'));
	$('call-sign').reportValidity();
	const seconds = Math.min(60, Math.max(1, Math.round(Number($('frame-seconds').value) || SECONDS_DEFAULT)));
	const redundancy = Math.min(1, Math.max(0, (Number($('redundancy').value) || 0) / 100));
	const snr = Math.min(30, Math.max(1, Number($('snr').value) || SNR_DEFAULT));
	const old = await own();
	await store.setSettings({ station: { callSign: ok ? call : old.callSign, seconds, snr, redundancy } });
	await fillOwn();
	estimate();
}

for (const id of ['call-sign', 'frame-seconds', 'snr', 'redundancy'])
	$(id).onchange = saveOwn;

// ---------------------------------------------------------- call signs watched

// Call signs whose pings show in the Inbox, such as the repeaters the
// operator looks after: a repeater's own call sign is only ever on its
// pings, as the frames it repeats keep their sender's. What was heard of
// each is in data/heard.json, { [call]: { last, value, distress, first,
// latest } }: the last ping and its value, and the distress signals since
// they were dismissed, the first and the latest. Only watched call signs
// are kept, so it stays small.
async function watched() {
	return (await store.settings()).watch ?? [];
}
async function heardNow() {
	return watchHeard ??= (await store.getData('heard')) ?? {};
}

$('watch').onchange = async () => {
	const words = $('watch').value.toUpperCase().split(/[\s,]+/).filter(Boolean);
	const bad = words.find((w) => !validCall(w));
	$('watch').setCustomValidity(bad ? t('station.watch_rule', { call: bad }) : '');
	$('watch').reportValidity();
	if (bad)
		return;
	await store.setSettings({ watch: [...new Set(words)] });
	await fillOwn();
	showReading();
};

async function heardPing(ev, arrival) {
	if (ev.sent || !ev.callSign || !(await watched()).includes(ev.callSign))
		return;
	const all = await heardNow();
	const h = all[ev.callSign] ?? { distress: 0 };
	h.last = arrival;
	h.value = ev.value;
	if (ev.value === PING.DISTRESS) {
		if (!h.distress)
			h.first = arrival;
		h.distress += 1;
		h.latest = arrival;
	}
	all[ev.callSign] = h;
	await store.putData('heard', all);
	readingChanged();
}

// the cards of the watched call signs heard, those in distress first
function watchCards(list, all) {
	const cards = list.filter((call) => all[call]).map((call) => {
		const h = all[call];
		const out = [view.el('div.key-card-head', view.el('strong', call)),
			view.el('span.dim', t('watch.last', { value: h.value, when: view.when(h.last) }))];
		if (h.distress) {
			const dismiss = view.el('button.small', t('watch.dismiss'));
			dismiss.onclick = async () => {
				const now = await heardNow();
				if (now[call])
					now[call] = { ...now[call], distress: 0, first: undefined, latest: undefined };
				await store.putData('heard', now);
				showReading();
			};
			out.push(view.el('p.warn', t('watch.distress', { n: h.distress, first: view.when(h.first), latest: view.when(h.latest) })),
				view.el('p.dim', t('watch.unsigned')),
				view.el('div.row', dismiss));
		}
		return { distress: h.distress > 0, card: view.el('div.key-card', ...out) };
	});
	return [...cards.filter((c) => c.distress), ...cards.filter((c) => !c.distress)].map((c) => c.card);
}

// ------------------------------------------------------------------ keys

const keys = crypto ? await openKeys(store, crypto) : null;
// hoisted, as findPending() needs it at startup already
function fromHex(h) {
	return Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
}

// keys held here count as trusted, also those an import brought
async function trustOwn() {
	let moved = false;
	for (const k of keys ? await keys.list() : [])
		if (!station.isTrusted(k.key)) {
			await station.setTrust(k.key, true);
			moved = true;
		}
	if (moved)
		redraw();
}

// a call sign field: upper case, and checked
function callField(input) {
	const call = input.value.trim().toUpperCase();
	input.value = call;
	const ok = !call || validCall(call);
	input.setCustomValidity(ok ? '' : t('keys.call_rule'));
	input.reportValidity();
	return ok ? call : null;
}

// The revocations of a key on paper, one page each, in a window of their
// own to print. Everything goes in as text.
function printRevocations(k) {
	const w = window.open('', '_blank');
	if (!w)
		return false;
	const d = w.document;
	d.title = t('print.title', { label: k.label });
	const el = (tag, text, style) => {
		const e = d.createElement(tag);
		if (text)
			e.textContent = text;
		if (style)
			e.style.cssText = style;
		return e;
	};
	const groups = (h, per) => h.match(/.{1,4}/g).reduce((lines, g, i) => {
		if (i % per === 0)
			lines.push([]);
		lines[lines.length - 1].push(g);
		return lines;
	}, []).map((l) => l.join(' ')).join('\n');
	d.body.style.cssText = 'font: 12pt/1.4 system-ui, sans-serif; color: #000; background: #fff; margin: 1.5cm;';
	const notes = {
		retired: t('print.retired_note'),
		compromised: t('print.compromised_note'),
	};
	const heads = {
		retired: t('print.retired_head'),
		compromised: t('print.compromised_head'),
	};
	for (const reason of ['retired', 'compromised']) {
		const page = el('section', null, 'page-break-after: always; break-after: page;');
		page.append(
			el('h1', heads[reason], 'font-size: 18pt;'),
			el('p', notes[reason]),
			el('p', t('print.fingerprint_of', { who: [k.label, k.callSign, k.name].filter(Boolean).join(', ') })),
			el('pre', groups(k.key, 8), 'font: 11pt ui-monospace, monospace;'),
			el('p', t('print.revocation')),
			el('pre', groups(k.revocations[reason], 8), 'display: inline-block; font: 13pt ui-monospace, monospace; border: 1px solid #000; padding: 8pt;'),
			el('p', t('print.keep_safe'), 'font-size: 10pt;'));
		d.body.append(page);
	}
	w.focus();
	w.print();
	return true;
}

function keyCard(k) {
	const field = (label, value, attrs = {}) => {
		const input = view.el('input');
		input.value = value ?? '';
		Object.assign(input, attrs);
		return [view.el('label.field', label, input), input];
	};
	const [labelField, label] = field(t('station.label'), k.label, { dir: 'auto' });
	const [callFieldEl, call] = field('From-Call', k.callSign, { autocapitalize: 'characters', spellcheck: false, maxLength: 9, placeholder: t('station.none') });
	const [nameField, name] = field('From-Name', k.name, { dir: 'auto', placeholder: t('station.none') });
	const save = async () => {
		const c = callField(call);
		try {
			await keys.update(k.key, { label: label.value.trim() || k.label, callSign: c ?? k.callSign, name: name.value.trim() });
		} catch (err) {
			$('new-key-result').textContent = err.message;
		}
		fillKeys();
	};
	label.onchange = call.onchange = name.onchange = save;
	const print = view.el('button.small', t('keys.print'));
	print.onclick = () => {
		if (!printRevocations(k))
			$('new-key-result').textContent = t('keys.print_blocked');
	};
	const confirm = view.el('input');
	confirm.placeholder = 'DELETE';
	confirm.setAttribute('aria-label', t('keys.delete_label'));
	confirm.autocomplete = 'off';
	const removeNow = view.el('button.small.danger', t('keys.remove_key'));
	removeNow.disabled = true;
	confirm.oninput = () => {
		removeNow.disabled = confirm.value !== 'DELETE';
	};
	removeNow.onclick = async () => {
		await keys.remove(k.key);
		fillKeys();
	};
	const removeArea = view.el('div.remove-confirm',
		view.el('p.warn', t('keys.remove_warning')),
		view.el('div.row', confirm, removeNow));
	removeArea.hidden = true;
	const remove = view.el('button.small', t('keys.remove'));
	remove.onclick = () => {
		removeArea.hidden = !removeArea.hidden;
	};
	// the key with its label, call sign, name and avatar in a file, as Add a
	// key opens it
	const exportNow = view.el('button.small.danger', t('keys.export_now'));
	const exportArea = view.el('div.export-confirm',
		view.el('p.warn', t('keys.export_warning')),
		view.el('div.row', exportNow));
	exportArea.hidden = true;
	exportNow.onclick = async () => {
		try {
			downloadBlob(new Blob([await keys.exported(k.key)], { type: 'application/json' }), `rattlechan-private-key-${k.key.slice(0, 8)}.json`);
			exportArea.hidden = true;
		} catch (err) {
			$('new-key-result').textContent = err.message;
		}
	};
	const exportKey = view.el('button.small', t('keys.export'));
	exportKey.onclick = () => {
		exportArea.hidden = !exportArea.hidden;
	};
	// what the station knows of its revocations
	const { revoked } = station.keyInfo(k.key);
	const state = revoked.compromised !== null ? view.el('p.bad', t('keys.compromised_since', { when: view.when(revoked.compromised) }))
		: revoked.retired !== null ? view.el('p.warn', t('keys.retired_since', { when: view.when(revoked.retired) }))
		: view.el('p.ok', t('keys.active'));
	// sending one of its revocations, permanent, so behind typing REVOKE;
	// compromised overrides retired, never the other way round
	const reason = view.el('select');
	reason.setAttribute('aria-label', t('keys.reason'));
	for (const [value, text] of [['retired', t('keys.reason_retired')], ['compromised', t('keys.reason_compromised')]])
		if (revoked[value] === null && revoked.compromised === null) {
			const o = view.el('option', text);
			o.value = value;
			reason.append(o);
		}
	reason.value = 'compromised';
	const word = view.el('input');
	word.placeholder = 'REVOKE';
	word.setAttribute('aria-label', t('keys.revoke_label'));
	word.autocomplete = 'off';
	const revokeNow = view.el('button.small.danger', t('keys.send_revocation'));
	revokeNow.disabled = true;
	word.oninput = () => {
		revokeNow.disabled = word.value !== 'REVOKE';
	};
	const revokeStop = view.el('button.small', t('app.stop'));
	revokeStop.hidden = true;
	const revokeStatus = view.el('p.dim');
	revokeNow.onclick = async () => {
		const ctx = audioOut();
		revokeNow.disabled = true;
		const say = (s) => {
			revokeStatus.textContent = s;
		};
		try {
			const d = { payload: fromHex(k.revocations[reason.value]), o: await own(), raw: true };
			if (await transmit(ctx, d, 'longer', say, revokeStop))
				word.value = '';
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		revokeNow.disabled = word.value !== 'REVOKE';
	};
	const revokeArea = view.el('div.revoke-confirm',
		view.el('p.warn', t('keys.revoke_warning')),
		reason,
		view.el('div.row', word, revokeNow, revokeStop),
		revokeStatus);
	revokeArea.hidden = true;
	// its avatar, sent now and then from here: a still picture cropped
	// (cropAvatar), a HEIC photo too where the browser decodes it, an
	// animation only as it is
	const avatarInfo = view.el('p.dim');
	const file = view.el('input');
	file.type = 'file';
	file.accept = 'image/png,image/jpeg,image/gif,image/webp,image/jxl,image/avif,image/heic,image/heif,.photo';
	file.hidden = true;
	file.onchange = async () => {
		const f = file.files[0];
		file.value = '';
		if (!f)
			return;
		try {
			let bytes = trimmed(new Uint8Array(await f.arrayBuffer()));
			bytes = photoWithin(bytes) ?? bytes;
			const heic = heicInfo(bytes);
			const pic = pictureInfo(bytes) ?? heic;
			if (!pic)
				throw new RangeError(t('keys.not_a_picture'));
			if (heic && !await decodes(bytes, heic.type))
				throw new RangeError(t('keys.cant_read_heic', { format: HEIC_NAME[heic.type] }));
			if (pic.animated && avatarProblem(bytes))
				throw new RangeError(t('keys.animation_ignored', { why: view.avatarWhy(bytes) }));
			if (!pic.animated)
				bytes = await cropAvatar(bytes, pic);
			if (!bytes)
				return;
			await keys.update(k.key, { avatar: bytes });
			fillKeys();
		} catch (err) {
			avatarInfo.textContent = t('keys.file_problem', { file: f.name, why: err.message });
		}
	};
	const choose = view.el('button.small', k.avatar ? t('keys.change_avatar') : t('keys.choose_avatar'));
	choose.onclick = () => file.click();
	const dropAvatar = view.el('button.small', t('keys.remove_avatar'));
	dropAvatar.hidden = !k.avatar;
	dropAvatar.onclick = async () => {
		await keys.update(k.key, { avatar: null });
		fillKeys();
	};
	const sendAvatar = view.el('button.small', t('keys.send_avatar'));
	sendAvatar.hidden = !k.avatar || revoked.retired !== null || revoked.compromised !== null;
	const avatarStop = view.el('button.small', t('app.stop'));
	avatarStop.hidden = true;
	const avatarFinish = view.el('button.small', t('compose.finish'));
	avatarFinish.hidden = true;
	const stepBox = view.el('input');
	stepBox.type = 'checkbox';
	stepBox.checked = oneAtATime();
	stepBox.onchange = () => setOneAtATime(stepBox.checked);
	const stepField = view.el('label.check', stepBox, view.el('span', t('outbox.parked_one_at_a_time')));
	stepField.hidden = sendAvatar.hidden;
	sendAvatar.onclick = async () => {
		const ctx = audioOut();
		sendAvatar.disabled = true;
		const say = (s) => {
			avatarInfo.textContent = s;
		};
		try {
			await transmit(ctx, await avatarDraft(k), 'fragments', say, avatarStop, stepBox.checked ? { next: sendAvatar, finish: avatarFinish } : null);
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		sendAvatar.disabled = false;
	};
	if (k.avatar && !sendAvatar.hidden)
		avatarDraft(k).then(async (d) => {
			const p = plan(await encoderFor(48000), d, 'fragments', true);
			const pic = pictureInfo(k.avatar);
			const what = { size: `${pic.width}x${pic.height}`, format: FORMATS[pic.type], bytes: view.bytes(k.avatar.length), n: p.count, k: p.K, seconds: view.decimal(p.airtime, 1) };
			avatarInfo.textContent = p.count === 1 ? (pic.animated ? t('keys.avatar_animation_one_frame', what) : t('keys.avatar_one_frame', what))
				: pic.animated ? t('keys.avatar_animation_fragments', what) : t('keys.avatar_fragments', what);
		}).catch((err) => {
			avatarInfo.textContent = err.message;
		});
	else if (!k.avatar)
		avatarInfo.textContent = t('keys.no_avatar');
	const revoke = view.el('button.small', t('keys.revoke'));
	revoke.hidden = reason.options.length === 0;
	revoke.onclick = () => {
		revokeArea.hidden = !revokeArea.hidden;
	};
	const icon = view.identicon(fromHex(k.key));
	const card = view.el('article.key-card',
		view.el('div.key-card-head', k.avatar ? view.withAvatar(icon, k.avatar) : icon, view.el('strong', k.label), view.el('span.key', k.key.slice(0, 8))),
		state,
		labelField, callFieldEl, nameField,
		view.el('div.row', choose, dropAvatar, sendAvatar, avatarStop, avatarFinish, file),
		stepField,
		avatarInfo,
		view.el('div.row', print, exportKey, revoke, remove),
		exportArea,
		revokeArea,
		removeArea);
	view.touchToPlay(card);
	return card;
}

// ------------------------------------------------------ kept revocations

// the kept revocations, the next to go out first, and the switch
async function showRelay() {
	if (!station)
		return;
	const list = await station.relayable();
	$('relay-list').replaceChildren(...list.map((r) => {
		const info = keyInfo(r.key);
		const name = info.name && (typeof info.name === 'string' ? info.name : decodeText(info.name));
		const who = [info.callSign, name].filter(Boolean).join(' ') || t('relay.fingerprint', { key: r.key.slice(0, 8) });
		return view.el('div.relay-item', view.identicon(fromHex(r.key), 24),
			view.el('span', view.el('strong', who), ' ', view.el(r.reason === 'compromised' ? 'span.bad' : 'span.warn', r.reason === 'compromised' ? t('relay.compromised') : t('relay.retired')),
				view.el('span.dim', ` ${r.sent ? t('relay.since_sent', { since: view.when(r.arrival), sent: view.when(r.sent) }) : t('relay.since_not_sent', { since: view.when(r.arrival) })}`)));
	}));
	if (!list.length)
		$('relay-list').replaceChildren(view.el('p.dim', t('relay.none')));
	$('relay-send').disabled = !list.length;
	$('relay-fill').checked = await station.relayFill();
}

$('relay-fill').onchange = () => station.setRelayFill($('relay-fill').checked);

// every kept revocation at once: as many per frame as fit, frames chained
$('relay-send').onclick = async () => {
	const ctx = audioOut();
	$('relay-send').disabled = true;
	const say = (s) => {
		$('relay-status').textContent = s;
	};
	try {
		const list = await station.relayable();
		const o = await own();
		if (!ctx)
			throw new Error(t('tx.already_sending'));
		const E = await encoderFor(ctx.sampleRate);
		const p = pack(E, list.map((r) => r.bytes), o);
		await transmit(ctx, { frames: p.frames, o }, 'longer', say, $('relay-stop'));
	} catch (err) {
		say(t('tx.cant_send', { why: err.message }));
	}
	showRelay();
};

// --------------------------------------------------------- board Topics

// The board Topics to repeat (tree.js, repeatable()), each its Signed
// record as it came in its kept frame, so signature and post ID stay:
// [{ ids, bytes, sent }], the one sent longest ago first, then the newest
// activity. A Signed record holding several of them goes once; Topics
// that came in Fragments or whose frame is no longer kept are left out.
// With board, only that board's (tree.js, boards(): its board).
async function repeatTopics(board = null) {
	if (!station || !store)
		return [];
	const trusted = (k) => station.keyInfo(k).trusted || ownKeys.has(k);
	const sent = await station.topicsSent();
	const byRecord = new Map();
	const list = conversations(station.entries(), myself()).filter((c) => board === null || c.place.board === board);
	for (const [rank, p] of repeatable(list, trusted).entries()) {
		const at = signedOfPost(p.id);
		if (!at)
			continue;
		const where = `${at.name}:${at.offset}`;
		const r = byRecord.get(where) ?? { at, ids: [], sent: Infinity, rank };
		r.ids.push(p.id);
		r.sent = Math.min(r.sent, sent[p.id] ?? 0);
		byRecord.set(where, r);
	}
	const out = [];
	for (const r of byRecord.values()) {
		const bytes = await store.readFrame(r.at.name);
		if (bytes)
			out.push({ ids: r.ids, bytes: bytes.slice(r.at.offset, r.at.end), sent: r.sent, rank: r.rank });
	}
	return out.sort((a, b) => a.sent - b.sent || a.rank - b.rank);
}

// how many there are, and the switch
async function showTopics() {
	if (!station)
		return;
	$('topic-fill').checked = await station.topicFill();
	const list = await repeatTopics();
	const n = list.reduce((k, x) => k + x.ids.length, 0);
	const bytes = list.reduce((k, x) => k + x.bytes.length, 0);
	$('topic-info').textContent = n ? t('topics.to_repeat', { n, size: view.bytes(bytes) }) : t('topics.none', { days: REPEAT_DAYS });
}

$('topic-fill').onchange = () => station.setTopicFill($('topic-fill').checked);

// Repeating board Topics by themselves, per device and off unless turned
// on: only while listening (a transmission then plays through the
// receiver's context, no tap needed), with the page shown, a call sign
// set, nothing else going out and the channel quiet (lbt.js) for
// AUTO_QUIET, at most every so many minutes; one frame at the station's
// settings, the Topics sent longest ago first that didn't go out within
// that time.
const AUTO_QUIET = 60000;
const autoOn = () => recall('topicAuto') === '1';
const autoMinutes = () => [10, 30, 60, 120].includes(Number(recall('topicAutoMinutes'))) ? Number(recall('topicAutoMinutes')) : 30;
let autoBusy = false;

async function autoRepeat() {
	const say = (s) => {
		$('topic-auto-status').textContent = s;
	};
	$('topic-auto-every').hidden = !autoOn();
	if (!autoOn() || !station) {
		if ($('topic-stop').hidden)
			say('');
		return;
	}
	if (autoBusy || sending || stepping || waitingToSend)
		return;
	const now = Date.now();
	const every = autoMinutes() * 60000;
	const last = Number(recall('topicAutoLast')) || 0;
	const o = await own();
	if (!o.callSign)
		return say(t('topics.wait_call'));
	if (!receiver)
		return say(t('topics.wait_listen'));
	if (document.hidden)
		return say(t('topics.wait_shown'));
	if (now - last < every)
		return say(t('topics.next_at', { time: new Date(last + every).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) }));
	if (chan.quietFor(now) < AUTO_QUIET)
		return say(t('topics.wait_quiet'));
	autoBusy = true;
	try {
		const list = (await repeatTopics()).filter((x) => x.sent < now - every);
		if (!list.length)
			return say(t('topics.nothing_now'));
		const ctx = audioOut();
		if (!ctx)
			return;
		const E = await encoderFor(ctx.sampleRate);
		const frames = pack(E, list.map((x) => x.bytes), o).frames.slice(0, 1);
		if (!frames.length)
			return say(t('topics.nothing_fits'));
		remember('topicAutoLast', now);
		const done = await transmit(ctx, { frames, o }, 'longer', say, $('topic-stop'));
		say(done ? t('tx.sent_at', { time: new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) }) : t('tx.stopped'));
	} catch (err) {
		say(t('tx.cant_send', { why: err.message }));
	} finally {
		autoBusy = false;
	}
}

$('topic-auto').onchange = () => {
	remember('topicAuto', $('topic-auto').checked ? '1' : '0');
	autoRepeat();
};
$('topic-auto-minutes').onchange = () => {
	remember('topicAutoMinutes', $('topic-auto-minutes').value);
	autoRepeat();
};

// A board's Topics into the Outbox at once, for a station that just tuned
// in, each as it came, beside what else waits there, so Send all packs
// them. Resolves to what to say.
async function collectBoard(board) {
	const list = await repeatTopics(board);
	if (!list.length)
		return t('boards.nothing_again', { days: REPEAT_DAYS });
	const posts = await collected();
	const waits = new Set(posts.filter((p) => p.again).map((p) => p.id));
	const fresh = list.filter((x) => !x.ids.some((id) => waits.has(id)));
	if (fresh.length)
		await setCollected([...posts, ...fresh.map((x) => ({ again: toBase64(x.bytes), id: x.ids[0], collected: Date.now() }))]);
	const n = (l) => l.reduce((k, x) => k + x.ids.length, 0);
	if (!fresh.length)
		return t('boards.wait_already', { n: n(list) });
	const already = n(list) - n(fresh);
	const size = view.bytes(fresh.reduce((k, x) => k + x.bytes.length, 0));
	return already ? t('boards.collected_already', { n: n(fresh), size, already }) : t('boards.collected', { n: n(fresh), size });
}

// an Avatar post of an own key, signed, with its From-Call and From-Name
async function avatarDraft(k) {
	const payload = composeAvatar({ avatar: k.avatar, callSign: k.callSign, name: sendableName(k), sign: await keys.signer(k.key) });
	return { payload, o: await own() };
}

// the key list in Station and the choice in Compose
async function fillKeys() {
	const list = keys ? await keys.list() : [];
	const shown = (m) => JSON.stringify([...m].sort());
	const before = shown(ownKeys);
	ownKeys = new Map(list.map((k) => [k.key, { callSign: k.callSign, name: k.name }]));
	if (shown(ownKeys) !== before)
		redraw();
	$('key-list').replaceChildren(...list.map(keyCard));
	const sel = $('signer');
	const was = sel.value || recall('signer');
	// a revoked key signs nothing new
	const active = list.filter((k) => {
		const r = station.keyInfo(k.key).revoked;
		return r.retired === null && r.compromised === null;
	});
	sel.replaceChildren(...active.map((k) => {
		const o = view.el('option', [k.label, k.callSign, k.name].filter(Boolean).join(' · '));
		o.value = k.key;
		return o;
	}));
	if (active.some((k) => k.key === was))
		sel.value = was;
	$('no-keys').textContent = list.length ? t('compose.all_revoked') : t('compose.no_keys');
	$('no-keys').hidden = active.length > 0;
	$('signer-field').hidden = active.length === 0;
	estimate();
	showOutbox();
}

$('signer').onchange = () => {
	remember('signer', $('signer').value);
	estimate();
};

$('new-key-button').onclick = async () => {
	if (!keys) {
		$('new-key-result').textContent = t('keys.no_crypto');
		return;
	}
	const call = callField($('new-call'));
	if (call === null)
		return;
	const fields = { label: $('new-label').value.trim() || t('station.label_example'), callSign: call, name: $('new-name').value.trim() };
	try {
		const priv = $('new-private').value.trim();
		await keyAdded(priv ? await keys.import(priv, fields) : await keys.create(fields));
	} catch (err) {
		$('new-key-result').textContent = err.message;
	}
};

async function keyAdded(k) {
	for (const id of ['new-label', 'new-call', 'new-name', 'new-private'])
		$(id).value = '';
	$('new-key').open = false;
	$('new-key-result').textContent = t('keys.added', { label: k.label });
	remember('signer', k.key);
	await trustOwn();
	await fillKeys();
}

// a key exported from another station, with all that belongs to it
$('new-key-file').onchange = async () => {
	const f = $('new-key-file').files[0];
	$('new-key-file').value = '';
	if (!f)
		return;
	if (!keys) {
		$('new-key-result').textContent = t('keys.no_crypto');
		return;
	}
	try {
		await keyAdded(await keys.importFile(await f.text(), $('new-label').value.trim() || t('station.label_example')));
	} catch (err) {
		$('new-key-result').textContent = err.message;
	}
};

let kind = 'topic';
let replyTo = null;
// while sending and a moment after, the decoder's reports are ignored, so
// the station doesn't decode its own signal from the microphone; the
// microphone and the decoder keep running
let deafUntil = 0;
let sending = null;
// while fragments go out one at a time, between them too
let stepping = false;

// the AudioContext for a transmission, first thing in a click handler (see
// wake()); null while one goes out, whose audio stays untouched
function audioOut() {
	return sending || waitingToSend ? null : wake(receiver?.context);
}

// Listen Before Talk (lbt.js): before each transmission, wait until the
// channel is free, a random while longer each time it isn't; Send now
// sends at once, Stop gives up. Resolves to true to send, 'unchecked'
// when not listening (nothing to check, so it sends at once), false if
// stopped or listening ended meanwhile.
let waitingToSend = false;
// wakes the wait early (stopListening)
let wakeWait = null;
async function clearToSend(say, stop) {
	if (!receiver)
		return 'unchecked';
	if (chan.free(Date.now()))
		return true;
	const now = view.el('button', t('lbt.send_now'));
	let answer = null, resume = null;
	const before = stop.onclick;
	stop.onclick = () => {
		answer = false;
		resume?.();
	};
	now.onclick = () => {
		answer = true;
		resume?.();
	};
	stop.after(now);
	stop.hidden = false;
	waitingToSend = true;
	// nothing else goes out meanwhile; they come back as after sending
	$('send-button').disabled = true;
	$('outbox-send').disabled = true;
	for (const b of document.querySelectorAll('#parked-spots button.primary'))
		b.disabled = true;
	try {
		for (let attempt = 0; ; ++attempt) {
			const why = chan.why(Date.now());
			if (why === null)
				return true;
			const ms = backoff(attempt);
			say(t('lbt.trying_again', { why: busyWhy(why), seconds: Math.ceil(ms / 1000) }));
			await new Promise((r) => {
				resume = r;
				wakeWait = r;
				setTimeout(r, ms);
			});
			if (answer !== null)
				return answer;
			if (!receiver) {
				say(t('lbt.listening_ended'));
				return false;
			}
		}
	} finally {
		waitingToSend = false;
		wakeWait = null;
		now.remove();
		stop.hidden = true;
		stop.onclick = before;
	}
}

function setKind(k) {
	kind = k;
	if (k !== 'topic')
		$('subject-hint').hidden = true;
	for (const b of document.querySelectorAll('.segmented [role=radio]'))
		b.setAttribute('aria-checked', b.dataset.kind === k);
	$('signing').hidden = k === 'hex';
	$('collect-button').hidden = k === 'hex';
	$('draft-button').hidden = k === 'hex';
	$('photo-field').hidden = k === 'hex';
	$('subject-field').hidden = k !== 'topic';
	$('to-field').hidden = k !== 'topic';
	$('text-field').hidden = k === 'hex';
	$('files-field').hidden = k === 'hex';
	$('hex-hint').hidden = k !== 'hex';
	$('hex-field').hidden = k !== 'hex';
	$('hex-preview').hidden = k !== 'hex';
	$('reply-to').hidden = k !== 'reply' || !replyTo;
	$('reply-hint').hidden = k !== 'reply' || !!replyTo;
	showReplyTo();
	estimate();
}

// the post a reply answers, and whether it hasn't gone out itself
function showReplyTo() {
	if (replyTo)
		$('reply-to').replaceChildren(view.postRef(replyTo, `${t('compose.reply_to')} `),
			pending.has(view.hex(replyTo)) ? view.el('div.warn', t('compose.parent_waits')) : '');
}

function replyInCompose(id) {
	replyTo = id;
	setKind('reply');
	showTab('send');
	$('text').focus();
}

for (const b of document.querySelectorAll('.segmented [role=radio]'))
	b.onclick = () => setKind(b.dataset.kind);

// where a Topic goes: everyone, or a call sign, fingerprint, name or board
const TO = {
	call: () => [t('to.call'), t('to.call_hint'), t('to.call_missing')],
	key: () => [t('to.key'), t('to.key_hint'), t('to.key_missing')],
	name: () => [t('to.name'), t('to.name_hint'), t('to.name_missing')],
	group: () => [t('to.group'), t('to.group_hint'), t('to.group_missing')],
};

// the keys seen in the log, to pick from
function fillKnownKeys() {
	$('known-keys').replaceChildren(...station.seen().map((k) => {
		const info = keyInfo(k.key);
		const name = info.name && (typeof info.name === 'string' ? info.name : decodeText(info.name));
		const revoked = info.revoked.compromised !== null ? 'compromised' : info.revoked.retired !== null ? 'retired' : null;
		const o = view.el('option', [info.own ? t('to.your_key') : info.trusted ? t('to.trusted') : null, revoked === 'compromised' ? t('relay.compromised') : revoked === 'retired' ? t('relay.retired') : null, info.callSign, name, k.key.slice(0, 8)].filter(Boolean).join(' · '));
		o.value = k.key;
		return o;
	}));
}

function setTo() {
	const to = $('to-kind').value;
	$('to-value-field').hidden = !to;
	$('to-hint').hidden = !to;
	if (to) {
		$('to-value-label').textContent = TO[to]()[0];
		$('to-hint').textContent = TO[to]()[1];
	}
	$('to-value').autocapitalize = to === 'call' ? 'characters' : 'off';
	if (to === 'key') {
		fillKnownKeys();
		$('to-value').setAttribute('list', 'known-keys');
	} else {
		$('to-value').removeAttribute('list');
	}
	estimate();
}

$('to-kind').onchange = () => {
	$('to-value').value = '';
	setTo();
	$('to-value').focus();
};
$('to-value').oninput = estimate;

// the address of a Topic as compose() takes it, or { why }
function address() {
	const to = $('to-kind').value;
	const v = $('to-value').value.trim();
	if (!to)
		return { to: null };
	if (!v)
		return { why: TO[to]()[2] };
	if (to === 'call') {
		const call = v.toUpperCase();
		return validCall(call) ? { to: { call } } : { why: t('to.call_rule') };
	}
	if (to === 'key') {
		const h = v.toLowerCase().replace(/\s+/g, '');
		return /^[0-9a-f]{64}$/.test(h) ? { to: { key: fromHex(h) } } : { why: t('to.key_rule') };
	}
	if (!shortText(smallestText(v)))
		return { why: to === 'name' ? t('to.name_too_long', { n: textBytes(v), max: SHORT_TEXT_MAX }) : t('to.group_too_long', { n: textBytes(v), max: SHORT_TEXT_MAX }) };
	return { to: to === 'name' ? { name: v } : { group: v } };
}

// the bytes a subject or name takes in its smallest encoding
function textBytes(s) {
	const r = smallestText(s);
	return r.length - (r[1] < 255 ? 2 : 5);
}

// a key's From-Name, unless it is too long to send (one kept from before
// the limit, or from a secrets archive)
const sendableName = (k) => k.name && shortText(smallestText(k.name)) ? k.name : null;

// A signature's place without signing, for estimates: the same size
const unsigned = (...records) => signedRecord(new Uint8Array(32), new Uint8Array(64), ...records);

// the post as it stands, signed, or { why }; with dry, only as large as
// signed, for estimates
async function draft(dry = false) {
	const o = await own();
	if (kind === 'hex') {
		const h = $('hex').value.replace(/\s+/g, '').toLowerCase();
		if (!h)
			return { why: t('hex.paste') };
		if (!/^[0-9a-f]+$/.test(h))
			return { why: t('hex.only_hex') };
		if (h.length % 2)
			return { why: t('hex.odd') };
		return { payload: fromHex(h), o, raw: true };
	}
	const k = keys && (await keys.list()).find((x) => x.key === $('signer').value);
	if (!k)
		return { why: keys ? $('no-keys').textContent : t('compose.no_crypto') };
	// the choice to include call sign and name, for keys that have them
	// the key's call sign and name, each on its own with what it costs
	const offer = (what, value, bytes) => {
		$(`include-${what}-field`).hidden = !value;
		if (value) {
			$(`include-${what}-what`).textContent = value;
			$(`include-${what}-size`).textContent = view.bytes(bytes(value));
		}
		return !!value && $(`include-${what}`).checked;
	};
	const withCall = offer('call', k.callSign, (c) => fromCall(c).length);
	const withName = offer('name', sendableName(k), (n) => fromName(smallestText(n)).length);
	// and to include its avatar, for keys that have one
	$('include-avatar-field').hidden = !k.avatar;
	if (k.avatar)
		$('include-avatar-size').textContent = view.bytes(k.avatar.length);
	const withAvatar = !!k.avatar && $('include-avatar').checked;
	// and the device's position, once there is a fix
	const position = $('include-position').checked ? fix : null;
	if ($('include-position').checked && !fix)
		return { why: t('compose.position_wait') };
	const text = $('text').value.trim() ? $('text').value : '';
	if (!text && !attachments.length && !position)
		return { why: t('compose.write_something') };
	const bytesAttached = attachments.reduce((n, a) => n + a.bytes.length, 0);
	if (attachments.length > FILES_MAX || bytesAttached > FILES_MAX_BYTES)
		return { why: t('compose.files_max', { n: FILES_MAX, size: view.bytes(FILES_MAX_BYTES) }) };
	if (kind === 'topic' && !$('subject').value.trim())
		return { why: t('compose.needs_subject') };
	if (kind === 'topic' && !shortText(smallestText($('subject').value.trim())))
		return { why: t('compose.subject_too_long', { n: textBytes($('subject').value.trim()), max: SHORT_TEXT_MAX }) };
	if (kind === 'reply' && !replyTo)
		return { why: t('compose.pick_post') };
	const where = kind === 'topic' ? address() : { to: null };
	if (where.why)
		return { why: where.why };
	// a picture's texts and captions right after it (SPEC.md, Picture-Text)
	const parts = attachments.flatMap((a) => [attachment(a.bytes, { type: a.type, name: a.name, voice: a.voice }),
		...(a.texts ?? []).map((x) => x.place === 'sticker' ? pictureSticker(x) : (x.place === 'over' ? pictureText : pictureCaption)({ ...x, text: smallestText(x.text) }))]);
	const post = { kind, subject: kind === 'topic' ? $('subject').value.trim() : '', text, parent: kind === 'reply' ? replyTo : null, to: where.to, timestamp: Math.floor(Date.now() / 1000), parts, position: position && { lat: position.lat, lon: position.lon, time: position.time } };
	const payload = compose({
		...post,
		// the key's call sign and name only when asked for: they cost bytes,
		// and stations remember them from earlier posts
		callSign: withCall ? k.callSign : null, name: withName ? sendableName(k) : null,
		sign: dry ? unsigned : await keys.signer(k.key),
		avatar: withAvatar ? k.avatar : null,
	});
	return { payload, o, post, key: k.key };
}

// A Topic to a board with the subject of a thread already there starts a
// thread of its own, as a different post: Compose says so, with the one
// there to reply to instead. Subjects match ignoring case and the spaces
// around them, board names exactly.
function subjectHint() {
	const hint = $('subject-hint');
	const to = $('to-kind').value;
	const subject = $('subject').value.trim().toLocaleLowerCase();
	hint.hidden = true;
	if (!station || kind !== 'topic' || !subject || (to && to !== 'group'))
		return;
	const board = to ? $('to-value').value.trim() : null;
	if (to && !board)
		return;
	const c = conversations(station.entries(), myself()).find((x) => x.place.kind === 'board'
		&& (board === null ? x.place.board === 'everyone' : x.place.board !== 'everyone' && decodeText(x.place.name) === board)
		&& decodeText(x.root.node.subject)?.trim().toLocaleLowerCase() === subject);
	if (!c)
		return;
	const answer = view.el('button.small', t('compose.reply_there'));
	answer.onclick = () => {
		replyTo = fromHex(c.root.id);
		$('subject').value = '';
		setKind('reply');
		estimate();
		$('text').focus();
	};
	hint.replaceChildren(...tParts('compose.subject_taken', { thread: view.postRef(c.root.id), reply: answer }));
	hint.hidden = false;
}

// what the post would take on the air, updated while typing
let estimating = 0;
async function estimate() {
	if (stepping)
		return;
	// a second after the last change, so typing never waits for it
	const mine = ++estimating;
	await new Promise((r) => setTimeout(r, 1000));
	if (mine !== estimating)
		return;
	subjectHint();
	let d;
	try {
		d = await draft(true);
	} catch (err) {
		d = { why: err.message };
	}
	$('send-button').disabled = !d.payload || !!sending;
	$('collect-button').disabled = !d.payload || !!d.raw || stepping;
	$('hex-preview').replaceChildren();
	if (!d.payload) {
		// nothing to send, so no choice of how
		$('send-choice').hidden = true;
		$('send-info').textContent = d.why;
		return;
	}
	// the modes are the same at both rates, so the estimate uses 48000
	const E = await encoderFor(48000);
	const anon = anonymous(d);
	const describe = (p) => describeMode(E, p);
	if (d.raw) {
		// what stations would make of it, sent all the same
		const a = station.analyze(d.payload);
		$('hex-preview').replaceChildren(a.error ? view.el('div.bad', t('hex.malformed', { why: a.error })) : a.nodes.length ? view.nodes(a.nodes) : view.el('div.dim', t('hex.empty')));
		$('send-choice').hidden = true;
		try {
			const p = plan(E, d, 'longer', true);
			$('send-info').textContent = `${t('plan.one_frame', { size: view.bytes(d.payload.length), seconds: view.decimal(p.airtime, 1), mode: describe(p) })}${anon}`;
		} catch (err) {
			$('send-info').textContent = err.message;
			$('send-button').disabled = true;
		}
		return;
	}
	showPlan(E, d, SEND_UI);
}

const anonymous = (d) => d.o.callSign ? '' : ` ${t('plan.anonymous')}`;
const describeMode = (E, p) => {
	const info = E.modeInfo(p.modes[0]);
	return t('plan.mode', { modulation: info.modulation, rate: info.codeRate, snr: view.decimal(needs(p.modes[0]), Number.isInteger(needs(p.modes[0])) ? 0 : 1) });
};

// where a draft's plan shows: the size and airtime, the choice of how
// when it doesn't fit one frame (its radios by name, their labels and one
// at a time) and the button that sends it
const SEND_UI = { info: 'send-info', choice: 'send-choice', how: 'how', fragments: 'choice-fragments', longer: 'choice-longer', one: 'one-at-a-time', button: 'send-button' };
const OUTBOX_UI = { info: 'outbox-info', choice: 'outbox-choice', how: 'outbox-how', fragments: 'outbox-fragments', longer: 'outbox-longer', one: 'outbox-one-at-a-time', button: 'outbox-send' };

// how a draft would go on the air, in one frame, as Fragments or in one
// longer frame, shown in ui
function showPlan(E, d, ui) {
	const anon = anonymous(d);
	const describe = (p) => describeMode(E, p);
	const fits = pick(E, d.payload.length, d.o) !== null;
	$(ui.choice).hidden = fits;
	$(ui.button).disabled = !!sending;
	if (fits) {
		const p = plan(E, d, 'fragments', true);
		$(ui.info).textContent = `${t('plan.one_frame', { size: view.bytes(d.payload.length), seconds: view.decimal(p.airtime, 1), mode: describe(p) })}${anon}`;
		return;
	}
	$(ui.info).textContent = `${view.bytes(d.payload.length)}.${anon}`;
	const choice = (how, span, label) => {
		const radio = document.querySelector(`input[name=${ui.how}][value=${how}]`);
		try {
			const p = plan(E, d, how, true);
			radio.disabled = false;
			$(span).textContent = label(p);
		} catch (err) {
			radio.disabled = true;
			$(span).textContent = err.message;
		}
	};
	choice('fragments', ui.fragments, (p) => t('plan.fragments', { n: p.count, each: view.decimal(E.modeInfo(p.modes[0]).seconds, 1), k: p.K, seconds: view.decimal(p.airtime, 1), mode: describe(p) }));
	choice('longer', ui.longer, (p) => t('plan.longer', { seconds: view.decimal(p.airtime, 1), mode: describe(p) }));
	const radios = [...document.querySelectorAll(`input[name=${ui.how}]`)];
	if (radios.find((r) => r.checked)?.disabled)
		radios.find((r) => !r.disabled)?.click();
	// one at a time is a way of sending fragments
	$(ui.one).closest('label').hidden = radios.find((r) => r.checked)?.value !== 'fragments';
	$(ui.button).disabled = !!sending || radios.every((r) => r.disabled);
}

// How a draft goes on the air, at the settings or, with how = 'longer', in
// one frame as long as it needs. Returns what split() gives (with dry,
// what sizes() gives), with the number of frames, the seconds and SNR
// used, the modes and the airtime.
function plan(E, d, how, dry = false) {
	const { snr, redundancy } = d.o;
	let seconds = d.o.seconds;
	if (how === 'longer' && pick(E, d.payload.length, { seconds, snr }) === null) {
		seconds = secondsFor(E, d.payload.length, snr);
		if (seconds === null)
			throw new RangeError(t('plan.too_long', { snr: view.decimal(snr, Number.isInteger(snr) ? 0 : 1) }));
	}
	// an estimate only sizes the frames: encoding a large payload takes
	// seconds
	const s = dry ? sizes(d.payload.length, { encoder: E, hydra, seconds, snr, redundancy }) : split(d.payload, { encoder: E, hydra, seconds, snr, redundancy });
	const lengths = s.lengths ?? s.frames.map((f) => f.length);
	const modeOf = new Map();
	for (const n of lengths)
		if (!modeOf.has(n))
			modeOf.set(n, pick(E, n, { seconds, snr }));
	return { ...s, count: lengths.length, seconds, snr, modes: lengths.map((n) => modeOf.get(n)), airtime: airtime(E, lengths, { seconds, snr, lead: leadSymbols() }) };
}

for (const r of document.querySelectorAll('input[name=how]'))
	r.onchange = estimate;
$('one-at-a-time').onchange = () => setOneAtATime($('one-at-a-time').checked);

// typing starts the next post
const typed = () => {
	if (!sending)
		$('send-status').textContent = '';
	estimate();
};
$('include-call').onchange = estimate;
$('include-name').onchange = estimate;
$('include-avatar').onchange = estimate;

// The device's position (GPS, which needs no internet), off at every start,
// so the browser asks for the location only once it is ticked, and then on
// for the posts after until unticked: a fix is taken when it is ticked and
// with Update; that fix goes with every post until the next one, its time
// saying how old it is. Drafts keep the fix they
// were kept with. fix is { lat, lon, time, accuracy }, lat and lon in
// 10⁻⁷ degrees, time in Unix seconds, accuracy in metres (fix and fixing
// are declared at the top, as estimates may come before this runs).
const POSITION_BYTES = positionRecord({ lat: 0, lon: 0, time: 0 }).length;
$('include-position-size').textContent = view.bytes(POSITION_BYTES);
function showFix(say = null) {
	const on = $('include-position').checked;
	$('position-status').hidden = !on;
	$('position-update').disabled = !navigator.geolocation;
	$('position-what').textContent = say ?? (fix ? t('compose.position_fix', { lat: degrees(fix.lat), lon: degrees(fix.lon), accuracy: fix.accuracy === null ? '?' : view.decimal(fix.accuracy, 0), when: view.when(fix.time * 1000) }) : '');
}
function takeFix() {
	if (!navigator.geolocation) {
		showFix(t('compose.position_unsupported'));
		return;
	}
	const mine = ++fixing;
	showFix(t('compose.position_getting'));
	navigator.geolocation.getCurrentPosition((p) => {
		if (mine !== fixing)
			return;
		const clamp = (v, max) => Math.max(-max, Math.min(max, Math.round(v * 1e7)));
		fix = { lat: clamp(p.coords.latitude, 900000000), lon: clamp(p.coords.longitude, 1800000000), time: Math.floor(p.timestamp / 1000), accuracy: Number.isFinite(p.coords.accuracy) ? p.coords.accuracy : null };
		showFix();
		estimate();
	}, (err) => {
		if (mine !== fixing)
			return;
		showFix(t('compose.position_failed', { why: err.code === 1 ? t('compose.position_denied') : err.code === 3 ? t('compose.position_timeout') : t('compose.position_unavailable') }));
		estimate();
	}, { enableHighAccuracy: true, timeout: 60000, maximumAge: 0 });
}
$('include-position').onchange = () => {
	++fixing;
	fix = null;
	if ($('include-position').checked)
		takeFix();
	else
		showFix();
	estimate();
};
$('position-update').onclick = takeFix;
$('subject').oninput = typed;

// Files attached to the post: PNG, JPEG, GIF, WebP, JPEG XL, AVIF and PHOTO files
// go as Pictures, Codec2 (.c2) and Ogg Opus files as Audio, both as they
// are, recorded voices and .voice files as Voice, anything else as a MIME
// escape with its type and a file name the operator can change or clear.
// A HEIC photo becomes a picture where the browser decodes it.
let attachments = [];

// what a HEIC photo is called, by heicInfo()'s type
const HEIC_NAME = { 'image/heic': 'HEIC', 'image/heif': 'HEIF' };

// whether the browser decodes bytes of a type
async function decodes(bytes, type) {
	try {
		(await createImageBitmap(new Blob([bytes], { type }))).close();
		return true;
	} catch {
		return false;
	}
}

function describeFile(a) {
	const size = view.bytes(a.bytes.length);
	if (a.voice)
		return a.seconds ? t('file.voice_seconds', { seconds: view.decimal(a.seconds, 1), bitrate: bitrateOf(a.bytes.length, a.seconds), size }) : t('file.voice', { size });
	const pic = pictureInfo(a.bytes);
	if (pic)
		return [pic.animated ? t('file.picture_animated', { format: FORMATS[pic.type] }) : t('file.picture', { format: FORMATS[pic.type] }), a.heic ? t('file.from_heic', { format: HEIC_NAME[a.heic.type] }) : null,
			`${pic.width}x${pic.height}`, size, huge(pic) ? t('file.huge') : null].filter(Boolean).join(', ');
	if (a.heic)
		return t('file.heic', { format: HEIC_NAME[a.heic.type], size: `${a.heic.width}x${a.heic.height}`, bytes: size });
	const sound = audioInfo(a.bytes);
	if (sound)
		return sound.format === 'codec2' ? t('file.codec2', { mode: sound.name, size }) : sound.channels === 2 ? t('file.opus_stereo', { size }) : t('file.opus', { size });
	return `${a.type || t('file.unknown')}, ${size}`;
}

// A still picture made smaller to save airtime: a PHOTO (photo.js) of a
// budget of bytes. It is made of the picture divided by the smallest whole
// number that gives at most a megapixel and 2048 pixels on a side
// (photoSize), so stations draw it in a thread right away; averaging whole
// blocks of pixels keeps it sharp. The budget then says how much of it
// arrives: the coarser levels first, so a smaller budget gives a blurrier
// picture or one of fewer pixels, never none. Drawn anew on white, so the
// camera's metadata (and any GPS position in it) stays behind. The budget
// last chosen is remembered per device.
const photoBudget = () => {
	const b = Number(recall('photo-budget'));
	return Number.isInteger(b) && b >= PHOTO_BUDGET_MIN && b <= PHOTO_BUDGET_MAX ? b : PHOTO_BUDGET_DEFAULT;
};

const canvasOf = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

// the part of img from x, y of w by h, halved until it has at most budget
// pixels, then drawn on a white canvas of side x side, or width by height
// of the halved part
function halving(img, x, y, w, h, budget, side = null) {
	let src = img;
	while (w * h > budget) {
		const half = canvasOf(Math.max(1, Math.floor(w / 2)), Math.max(1, Math.floor(h / 2)));
		half.getContext('2d').drawImage(src, x, y, w, h, 0, 0, half.width, half.height);
		[src, x, y, w, h] = [half, 0, 0, half.width, half.height];
	}
	const out = canvasOf(side ?? w, side ?? h);
	const ctx = out.getContext('2d');
	ctx.fillStyle = '#fff';
	ctx.fillRect(0, 0, out.width, out.height);
	ctx.drawImage(src, x, y, w, h, 0, 0, out.width, out.height);
	return out;
}

// the most pixels of a picture divided() reads at once
const STRIP_PIXELS = 1 << 20;

// A decoded picture on white as a photo is made of it, { width, height,
// data } with RGBA data: the averages of blocks of photoDivisor() pixels a
// side, the few left over cut off evenly at the edges. Read in strips, so
// the whole of a large picture is never on a canvas, which some browsers
// limit, with a pause after each for the page.
async function divided(img) {
	const d = photoDivisor(img.width, img.height);
	const [width, height] = photoSize(img.width, img.height);
	const data = new Uint8ClampedArray(4 * width * height);
	const w = width * d, left = (img.width - w) >> 1, top = (img.height - height * d) >> 1;
	const rows = Math.min(height, Math.max(1, Math.floor(STRIP_PIXELS / (w * d))));
	const strip = canvasOf(w, rows * d);
	const ctx = strip.getContext('2d', { willReadFrequently: true });
	ctx.fillStyle = '#fff';
	for (let y = 0; y < height; y += rows) {
		const h = Math.min(rows, height - y) * d;
		ctx.fillRect(0, 0, w, h);
		ctx.drawImage(img, left, top + y * d, w, h, 0, 0, w, h);
		averaged(ctx.getImageData(0, 0, w, h).data, w, d, data, 4 * width * y);
		await new Promise((resolve) => setTimeout(resolve));
	}
	return { width, height, data };
}

// a picture of any type decoded for drawing, a PHOTO by photo.js, to at
// most DECODED_MAX pixels
async function bitmapOf(bytes, type) {
	const blob = type === PHOTO_TYPE ? await photoWorker.drawable(bytes, DECODED_MAX) : new Blob([bytes], { type });
	if (!blob)
		throw new Error(t('photo.decoder_refuses'));
	return createImageBitmap(blob);
}

// RGBA pixels, { width, height, data }, as a PHOTO of at most budget bytes
async function photoOf(source, budget) {
	const { width, height } = source;
	const made = await photoWorker.encode(source, budget);
	if (!made)
		throw new Error(t('photo.encoder_refuses', { size: `${width}x${height}`, n: budget }));
	return made;
}

// An attachment's picture as a PHOTO of at most BUDGET_MAX bytes, with
// the pixels it was coded from, { bytes, source }, made once and kept
// with the attachment (not in drafts): any budget is its first bytes, as
// those are what its encoder writes for fewer. A PHOTO of no more pixels
// than a photo is made of is only cut, and what it was coded from is all
// of it decoded; one of PHOTO v1 or v2 is coded anew, as new ones are v3.
function coded(a) {
	a.coded ??= (async () => {
		const pic = pictureInfo(a.original.bytes);
		if (pic?.type === PHOTO_TYPE && photoSized(pic) && !isOldPhoto(a.original.bytes)) {
			const source = await photoWorker.decode(a.original.bytes);
			if (!source)
				throw new Error(t('photo.decoder_refuses'));
			return { bytes: a.original.bytes.slice(0, PHOTO_BUDGET_MAX), source };
		}
		const img = await bitmapOf(a.original.bytes, a.heic?.type ?? pic.type);
		const source = await divided(img).finally(() => img.close());
		return { bytes: await photoOf(source, PHOTO_BUDGET_MAX), source };
	})();
	a.coded.catch(() => a.coded = null);
	return a.coded;
}

// the part of img from x, y of w by h drawn at ow by oh on white, halved
// on the way down while that stays at least as large, for a smooth result
function drawnAt(img, x, y, w, h, ow, oh) {
	let src = img;
	while (Math.floor(w / 2) >= ow && Math.floor(h / 2) >= oh) {
		const half = canvasOf(Math.floor(w / 2), Math.floor(h / 2));
		half.getContext('2d').drawImage(src, x, y, w, h, 0, 0, half.width, half.height);
		[src, x, y, w, h] = [half, 0, 0, half.width, half.height];
	}
	const out = canvasOf(ow, oh);
	const ctx = out.getContext('2d');
	ctx.imageSmoothingQuality = 'high';
	ctx.fillStyle = '#fff';
	ctx.fillRect(0, 0, ow, oh);
	ctx.drawImage(src, x, y, w, h, 0, 0, ow, oh);
	return out;
}

// The sizes an avatar of a w by h part of a picture is tried at: halved
// until it has at most 256K pixels, then halved again while it keeps at
// least 16K; a part of fewer than 16K pixels is drawn larger, up to them
// (SPEC.md, Avatar)
function avatarSizes(w, h) {
	while (w * h > AVATAR_MAX_PIXELS) {
		w = Math.floor(w / 2);
		h = Math.floor(h / 2);
	}
	if (w * h < AVATAR_MIN_PIXELS) {
		const k = Math.sqrt(AVATAR_MIN_PIXELS / (w * h));
		w = Math.ceil(w * k);
		h = Math.ceil(h * k);
	}
	const sizes = [[w, h]];
	while (Math.floor(w / 2) * Math.floor(h / 2) >= AVATAR_MIN_PIXELS)
		sizes.push([w = Math.floor(w / 2), h = Math.floor(h / 2)]);
	return sizes;
}

// An avatar from the w by h part at x, y of a decoded picture, at the
// largest size avatarSizes() gives, as a PHOTO of 8 KiB, which always
// fits, with the pixels it was coded from, { bytes, source }, as coded()
// gives them: any fewer bytes are its first ones
async function avatarOf(img, x, y, w, h) {
	const [ow, oh] = avatarSizes(w, h)[0];
	const out = drawnAt(img, x, y, w, h, ow, oh);
	const source = { width: ow, height: oh, data: out.getContext('2d').getImageData(0, 0, ow, oh).data };
	const made = await photoOf(source, AVATAR_MAX_BYTES);
	const problem = view.avatarWhy(made);
	if (problem)
		throw new RangeError(t('avatar.ignored', { why: problem }));
	return { bytes: made, source };
}

// the fewest bytes the avatar cropper's slider goes down to, an avatar
// being a small picture
const AVATAR_BUDGET_MIN = 100;

// the bytes the avatar cropper's slider starts at: the ones last chosen,
// per device, or all 8 KiB
const avatarBudget = () => {
	const b = Number(recall('avatar-budget'));
	return Number.isInteger(b) && b >= AVATAR_BUDGET_MIN && b <= AVATAR_MAX_BYTES ? b : AVATAR_MAX_BYTES;
};

// how large the cropper shows the avatar it makes, in CSS pixels a side
const AVATAR_PREVIEW = 160;

// the fewest pixels of the picture the cropper's frame keeps on a side
const CROP_MIN_SIDE = 32;
// how close to an edge of the frame, in screen pixels, a drag resizes it
const CROP_GRIP = 24;

// Cropping a still picture for an avatar: the picture drawn to fit the
// screen with a frame over it, the largest centred square first, the rest
// dimmed. Dragging inside the frame (or beside it) moves it, dragging an
// edge or a corner resizes it, its shape held between 2:1 and 1:2; the
// arrow keys move it, with Shift they resize it. Under it, the avatar
// it makes, shown larger than beside a post, and a slider of its bytes,
// from 100 bytes to 8 KiB, logarithmic, the last chosen remembered per
// device, with its PSNR: the part is coded once a moment after the frame
// last changed, and the slider only cuts it. The whole of a picture
// already within the limits goes as it is, unless that is unticked; the
// whole of such a PHOTO is cut (one of PHOTO v1 or v2 coded anew). Resolves to the avatar's bytes, or null
// if cancelled.
async function cropAvatar(bytes, pic) {
	const img = await bitmapOf(bytes, pic.type);
	const W = img.width, H = img.height, S = Math.min(W, H);
	const k = Math.min(1, (Math.min(window.innerWidth, 560) - 50) / W, window.innerHeight * 0.4 / H);
	const preview = canvasOf(Math.max(1, Math.round(W * k)), Math.max(1, Math.round(H * k)));
	const ctx = preview.getContext('2d');
	ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(halving(img, 0, 0, W, H, preview.width * preview.height * 4), 0, 0, preview.width, preview.height);
	const least = Math.min(CROP_MIN_SIDE, S);
	// the frame, in pixels of the picture
	let x = (W - S) / 2, y = (H - S) / 2, w = S, h = S;
	const frame = view.el('div.crop-square', ...['nw', 'ne', 'sw', 'se'].map((c) => view.el(`span.crop-handle.${c}`)));
	frame.tabIndex = 0;
	frame.setAttribute('aria-label', t('crop.frame'));
	const area = view.el('div.crop-area', preview, frame);
	area.style.width = `${preview.width}px`;
	const info = view.el('p.dim.crop-info', ' ');
	const slider = view.el('input');
	Object.assign(slider, { type: 'range', min: 0, max: PHOTO_STEPS, step: 1, disabled: true });
	const value = view.el('span.photo-bytes');
	const quality = view.el('span.dim');
	quality.hidden = true;
	const canvas = view.el('canvas.photo-preview.crop-preview');
	canvas.hidden = true;
	canvas.setAttribute('role', 'img');
	canvas.setAttribute('aria-label', t('size.preview'));
	const original = view.el('input');
	original.type = 'checkbox';
	original.checked = true;
	const originalField = view.el('label.check', original, ` ${t('size.send_original', { format: FORMATS[pic.type], size: view.bytes(bytes.length) })}`);
	originalField.hidden = true;
	const cancel = view.el('button', t('app.cancel'));
	const use = view.el('button.primary', t('crop.use'));
	const dialog = view.el('dialog.picture-dialog.crop-dialog', area,
		view.el('p.dim.crop-hint', t('crop.hint')),
		view.el('div.crop-made', canvas, view.el('div.crop-size',
			view.el('div.row.photo-row', view.el('label.field.inline', `${t('size.label')} `, slider), value),
			quality, originalField)),
		info, view.el('div.row', cancel, use));
	const place = () => {
		Object.assign(frame.style, { left: `${x * k}px`, top: `${y * k}px`, width: `${w * k}px`, height: `${h * k}px` });
	};
	// The frame from edges L, T, R, B, the ones being dragged in drag
	// (l, t, r, b): within the picture, at least least a side, and its
	// shape within 2:1 and 1:2. A shape too long is put right by the
	// dragged edges: shortening the long side when it is the one dragged,
	// otherwise giving the short side back what the drag took (within
	// the picture), and shortening the long side if that isn't enough.
	const settle = (L, T, R, B, drag) => {
		const horizontal = drag.l || drag.r, vertical = drag.t || drag.b;
		L = Math.max(0, L);
		T = Math.max(0, T);
		R = Math.min(W, R);
		B = Math.min(H, B);
		if (R - L < least)
			drag.l ? L = R - least : R = L + least;
		if (B - T < least)
			drag.t ? T = B - least : B = T + least;
		const fix = (long, short, setLong, setShort, longDragged) => {
			if (long() <= AVATAR_MAX_RATIO * short())
				return;
			if (!longDragged)
				setShort(long() / AVATAR_MAX_RATIO);
			if (long() > AVATAR_MAX_RATIO * short())
				setLong(AVATAR_MAX_RATIO * short());
		};
		// the right or left edge, or the bottom or top one, as dragged
		const width = (n) => drag.l ? L = Math.max(0, R - n) : R = Math.min(W, L + n);
		const height = (n) => drag.t ? T = Math.max(0, B - n) : B = Math.min(H, T + n);
		fix(() => R - L, () => B - T, width, height, horizontal);
		fix(() => B - T, () => R - L, height, width, vertical);
		[x, y, w, h] = [L, T, R - L, B - T];
	};
	// moved by dx, dy, kept within the picture
	const moveBy = (dx, dy) => {
		x = Math.min(Math.max(0, x + dx), W - w);
		y = Math.min(Math.max(0, y + dy), H - h);
	};
	// the avatar the frame makes now: the picture as it is, or the PHOTO
	// of the part (avatarOf), coded once per frame, cut to the budget
	const whole = () => Math.round(x) === 0 && Math.round(y) === 0 && Math.round(w) === W && Math.round(h) === H;
	const fits = !avatarProblem(bytes);
	const asItIs = () => whole() && fits && original.checked;
	let made = { at: '', c: null };
	const coding = () => {
		const at = [x, y, w, h].map(Math.round).join();
		if (made.at !== at) {
			const c = whole() && fits && pic.type === PHOTO_TYPE && !isOldPhoto(bytes)
				? photoWorker.decode(bytes).then((source) => {
					if (!source)
						throw new Error(t('photo.decoder_refuses'));
					return { bytes, source };
				})
				: avatarOf(img, ...[x, y, w, h].map(Math.round));
			made = { at, c };
			c.catch(() => made.at === at && (made = { at: '', c: null }));
		}
		return made.c;
	};
	let chosen = avatarBudget();
	const range = (c) => [Math.min(AVATAR_BUDGET_MIN, c.bytes.length), c.bytes.length];
	const budget = (c) => Math.min(chosen, c.bytes.length);
	const make = async () => asItIs() ? bytes : (async (c) => c.bytes.slice(0, budget(c)))(await coding());
	const shown = photoPreview(canvas, quality, AVATAR_PREVIEW);
	let current = null;
	const describe = (b) => {
		const p = pictureInfo(b);
		const what = { part: `${Math.round(w)}x${Math.round(h)}`, size: `${p.width}x${p.height}`, format: FORMATS[p.type], bytes: view.bytes(b.length) };
		info.textContent = b === bytes ? t('crop.as_it_is', what) : t('crop.sent_as', what);
	};
	const label = () => {
		value.textContent = current ? view.bytes(budget(current)) : '';
		slider.setAttribute('aria-valuetext', value.textContent);
	};
	let counted = 0, timer = 0;
	const update = async () => {
		const at = ++counted;
		originalField.hidden = !(whole() && fits);
		try {
			if (asItIs()) {
				current = null;
				slider.disabled = true;
				slider.value = positionOf(chosen, AVATAR_BUDGET_MIN, AVATAR_MAX_BYTES);
				label();
				describe(bytes);
				shown.hide();
				// the picture itself, as it goes
				Object.assign(canvas, { width: W, height: H });
				canvas.getContext('2d').drawImage(img, 0, 0);
				const k = AVATAR_PREVIEW / Math.max(W, H);
				Object.assign(canvas.style, { width: `${Math.round(W * k)}px`, height: `${Math.round(H * k)}px` });
				canvas.hidden = false;
				return;
			}
			const c = await coding();
			if (at !== counted)
				return;
			current = c;
			slider.value = positionOf(budget(c), ...range(c));
			slider.disabled = range(c)[0] === range(c)[1];
			label();
			describe(c.bytes.slice(0, budget(c)));
			shown.show(c, budget(c));
		} catch (err) {
			if (at === counted) {
				info.textContent = err.message;
				shown.hide();
			}
		}
	};
	const estimate = () => {
		clearTimeout(timer);
		timer = setTimeout(update, 300);
	};
	slider.oninput = () => {
		if (!current)
			return;
		chosen = budgetAt(Number(slider.value), ...range(current));
		label();
		describe(current.bytes.slice(0, budget(current)));
		shown.show(current, budget(current));
	};
	slider.onchange = () => current && remember('avatar-budget', budget(current));
	original.onchange = update;
	// a drag: where it started, the frame then, and which edges it holds
	let drag = null;
	area.onpointerdown = (e) => {
		area.setPointerCapture(e.pointerId);
		const r = frame.getBoundingClientRect();
		const near = (a, b) => Math.abs(a - b) <= CROP_GRIP;
		const inside = e.clientX > r.left - CROP_GRIP && e.clientX < r.right + CROP_GRIP && e.clientY > r.top - CROP_GRIP && e.clientY < r.bottom + CROP_GRIP;
		const edges = inside ? { l: near(e.clientX, r.left), r: near(e.clientX, r.right), t: near(e.clientY, r.top), b: near(e.clientY, r.bottom) } : {};
		// a small frame: the edge nearer the pointer
		if (edges.l && edges.r)
			edges[Math.abs(e.clientX - r.left) < Math.abs(e.clientX - r.right) ? 'r' : 'l'] = false;
		if (edges.t && edges.b)
			edges[Math.abs(e.clientY - r.top) < Math.abs(e.clientY - r.bottom) ? 'b' : 't'] = false;
		drag = { at: [e.clientX, e.clientY], was: [x, y, w, h], edges, resize: Object.values(edges).some(Boolean) };
		e.preventDefault();
	};
	area.onpointermove = (e) => {
		if (!drag)
			return;
		const dx = (e.clientX - drag.at[0]) / k, dy = (e.clientY - drag.at[1]) / k;
		const [x0, y0, w0, h0] = drag.was;
		if (drag.resize) {
			const d = drag.edges;
			settle(x0 + (d.l ? dx : 0), y0 + (d.t ? dy : 0), x0 + w0 + (d.r ? dx : 0), y0 + h0 + (d.b ? dy : 0), d);
		} else {
			[x, y] = [x0, y0];
			moveBy(dx, dy);
		}
		place();
	};
	area.onpointerup = area.onpointercancel = () => {
		if (drag)
			estimate();
		drag = null;
	};
	frame.onkeydown = (e) => {
		const step = Math.max(1, Math.round(Math.min(w, h) / 20));
		const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
		if (!moves[e.key])
			return;
		e.preventDefault();
		const [dx, dy] = moves[e.key];
		if (e.shiftKey)
			settle(x, y, x + w + dx, y + h + dy, { r: true, b: true });
		else
			moveBy(dx, dy);
		place();
		estimate();
	};
	document.body.append(dialog);
	dialog.showModal();
	place();
	estimate();
	frame.focus();
	try {
		return await new Promise((resolve) => {
			cancel.onclick = () => resolve(null);
			dialog.oncancel = (e) => {
				e.preventDefault();
				resolve(null);
			};
			use.onclick = async () => {
				use.disabled = true;
				try {
					resolve(await make());
				} catch (err) {
					info.textContent = err.message;
					use.disabled = false;
				}
			};
		});
	} finally {
		clearTimeout(timer);
		dialog.close();
		dialog.remove();
		img.close();
	}
}

// A decoded PHOTO img drawn in canvas, with its PSNR against source, the
// pixels it was coded from, in quality; one of fewer pixels is compared
// drawn as large, and its size said. In box CSS pixels a side, when
// given, it is drawn as large as fits, whatever its pixels; otherwise
// no wider than source.
function drawPreview(canvas, quality, img, source, box = 0) {
	Object.assign(canvas, { width: img.width, height: img.height });
	canvas.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
	if (box) {
		const k = box / Math.max(source.width, source.height);
		Object.assign(canvas.style, { width: `${Math.round(source.width * k)}px`, height: `${Math.round(source.height * k)}px` });
	} else {
		Object.assign(canvas.style, { maxWidth: `${source.width}px`, aspectRatio: `${source.width} / ${source.height}` });
	}
	let data = img.data;
	const same = img.width === source.width && img.height === source.height;
	if (!same) {
		const big = canvasOf(source.width, source.height);
		const ctx = big.getContext('2d');
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(canvas, 0, 0, big.width, big.height);
		data = ctx.getImageData(0, 0, big.width, big.height).data;
	}
	const db = psnr(source.data, data);
	const of = db === Infinity ? t('size.psnr_identical') : t('size.psnr', { db: view.decimal(db, 1) });
	quality.textContent = same ? of : t('size.psnr_smaller', { psnr: of, size: `${img.width}x${img.height}` });
	quality.hidden = false;
	canvas.hidden = false;
}

// The preview of what arrives of a PHOTO cut to a number of bytes, in
// canvas and quality (drawPreview): show(c, n) asks for the first n bytes
// of c, { bytes, source } as coded() gives it, decoded in the worker; while
// one decodes, only the latest asked goes next. hide() hides it and drops
// what was asked.
function photoPreview(canvas, quality, box = 0) {
	let want = null, done = null, busy = false;
	const run = async () => {
		if (busy)
			return;
		busy = true;
		while (want && want !== done) {
			const w = done = want;
			try {
				const img = await photoWorker.decode(w.c.bytes.slice(0, w.n));
				if (!img)
					throw new Error(t('photo.decoder_refuses'));
				if (want)
					drawPreview(canvas, quality, img, w.c.source, box);
			} catch (err) {
				if (want) {
					canvas.hidden = true;
					quality.hidden = false;
					quality.textContent = t('size.cant', { why: err.message });
				}
			}
		}
		busy = false;
	};
	return {
		show(c, n) {
			if (want?.c !== c || want?.n !== n)
				want = { c, n };
			run();
		},
		hide() {
			want = null;
			canvas.hidden = true;
			quality.hidden = true;
		},
	};
}

// The Size of a still picture: a slider of the bytes its PHOTO gets,
// from BUDGET_MIN to all of it or BUDGET_MAX, logarithmic, above a
// preview of what arrives and its PSNR against what was coded, and the
// original as it is, but for a HEIC photo, which never goes as it is.
// The preview follows the slider, decoding the latest position when the
// one before is done; the attachment changes when the slider is let go,
// and what then tells its size and format anew.
function photoPicker(a, what) {
	if (a.voice)
		return null;
	const pic = pictureInfo(a.original.bytes) ?? a.heic;
	if (!pic || pic.animated)
		return null;
	const slider = view.el('input');
	Object.assign(slider, { type: 'range', min: 0, max: PHOTO_STEPS, step: 1, disabled: true });
	const value = view.el('span.photo-bytes');
	const quality = view.el('span.dim');
	const canvas = view.el('canvas.photo-preview');
	canvas.hidden = true;
	canvas.setAttribute('role', 'img');
	canvas.setAttribute('aria-label', t('size.preview'));
	// with its texts, stickers and captions, as stations will see it
	const dressed = a.texts?.length ? dress(canvas, a) : null;
	const box = view.el('div.photo-picker', view.el('div.row.photo-row', view.el('label.field.inline', `${t('size.label')} `, slider), value), dressed?.element ?? canvas, quality);
	let original = null;
	if (!a.heic) {
		original = view.el('input');
		original.type = 'checkbox';
		original.checked = !a.budget;
		box.append(view.el('label.check', original, ` ${t('size.send_original', { format: FORMATS[pic.type], size: view.bytes(a.original.bytes.length) })}`));
	}
	let c = null;
	const range = () => [Math.min(PHOTO_BUDGET_MIN, c.bytes.length), c.bytes.length];
	// the budget the slider is at, or the one chosen while it was never moved
	let chosen = a.budget ?? photoBudget();
	const budget = () => Math.min(chosen, c.bytes.length);
	const asPhoto = () => !original?.checked;
	const label = () => {
		value.textContent = view.bytes(budget());
		slider.setAttribute('aria-valuetext', value.textContent);
	};
	const shown = photoPreview(canvas, quality);
	const preview = () => {
		asPhoto() ? shown.show(c, budget()) : shown.hide();
		dressed?.original(!asPhoto());
	};
	const change = async (b) => {
		if (b)
			remember('photo-budget', b);
		try {
			await resize(a, b);
		} catch (err) {
			$('attach-info').textContent = t('size.cant', { why: err.message });
		}
		what.textContent = describeFile(a);
		estimate();
	};
	slider.oninput = () => {
		chosen = budgetAt(Number(slider.value), ...range());
		label();
		preview();
	};
	slider.onchange = () => change(budget());
	if (original) {
		original.onchange = () => {
			slider.disabled = original.checked || range()[0] === range()[1];
			preview();
			change(original.checked ? null : budget());
		};
		original.disabled = true;
	}
	coded(a).then((got) => {
		c = got;
		slider.value = positionOf(budget(), ...range());
		slider.disabled = !asPhoto() || range()[0] === range()[1];
		if (original)
			original.disabled = false;
		label();
		preview();
	}, (err) => {
		quality.textContent = t('size.cant', { why: err.message });
	});
	return box;
}

// what is read on and around an attached picture, for its label
const textsRead = (a) => a.texts.filter((x) => x.place !== 'sticker').map((x) => x.text).join(', ');

// The preview canvas of an attached picture with what is on and around it,
// drawn as every station draws it: { element, original(on) }, which shows
// the picture as it is in the canvas's place, drawn when first asked.
function dress(canvas, a) {
	const info = pictureInfo(a.bytes);
	const over = a.texts.filter((x) => x.place === 'over' || x.place === 'sticker');
	const captions = a.texts.filter((x) => x.place !== 'over' && x.place !== 'sticker');
	const frame = view.el('div.overlaid', canvas, overlay(info, over));
	const element = view.captioned(frame, captions);
	// no wider than the picture, its captions beside it aside
	const most = `${photoSize(info.width, info.height)[0]}px`;
	frame.style.maxWidth = most;
	if (!captions.some((x) => x.place === 'left' || x.place === 'right'))
		element.style.maxWidth = most;
	const read = textsRead(a);
	if (read)
		canvas.setAttribute('aria-label', `${t('size.preview')}: ${read}`);
	let image = null, wanted = false;
	return {
		element,
		original(on) {
			wanted = on;
			if (on && !image)
				image = view.drawn(a.original.bytes, pictureInfo(a.original.bytes), canvas.getAttribute('aria-label'), 'photo-preview', false).then((e) => {
					canvas.after(e);
					e.hidden = !wanted;
					return e;
				}, () => null);
			else
				image?.then((e) => e && (e.hidden = !wanted));
		},
	};
}

// whether a picture has no more pixels than a photo is made of
const photoSized = (pic) => photoSize(pic.width, pic.height).join('x') === `${pic.width}x${pic.height}`;

// what a file is called once it is a PHOTO
const photoName = (name) => fileName(name.replace(/\.[a-z0-9]+$/, '') + '.photo');

// An attachment as a PHOTO of a budget of bytes, the first bytes of the
// one coded once (coded), or the original with null
async function resize(a, budget) {
	if (!budget) {
		Object.assign(a, a.original, { budget });
		return;
	}
	const { bytes } = await coded(a);
	Object.assign(a, { bytes: bytes.slice(0, budget), type: PHOTO_TYPE, name: a.original.name && photoName(a.original.name), budget });
}

const COLOR_NAMES = { white: () => t('color.white'), black: () => t('color.black'), yellow: () => t('color.yellow'), orange: () => t('color.orange'), red: () => t('color.red'), pink: () => t('color.pink'), green: () => t('color.green'), blue: () => t('color.blue'),
	gray: () => t('color.gray'), brown: () => t('color.brown'), purple: () => t('color.purple'), cyan: () => t('color.cyan'), lime: () => t('color.lime'), maroon: () => t('color.maroon'), navy: () => t('color.navy'), peach: () => t('color.peach') };

const SHAPE_NAMES = {
	circle: () => t('sticker.circle'), arrow: () => t('sticker.arrow'), bent: () => t('sticker.bent'), loop: () => t('sticker.loop'), box: () => t('sticker.box'), cross: () => t('sticker.cross'), tick: () => t('sticker.tick'),
	crosshair: () => t('sticker.crosshair'), underline: () => t('sticker.underline'), question: () => t('sticker.question'), exclamation: () => t('sticker.exclamation'), star: () => t('sticker.star'), heart: () => t('sticker.heart'),
	speech: () => t('sticker.speech'), thought: () => t('sticker.thought'), shout: () => t('sticker.shout'), burst: () => t('sticker.burst'), skull: () => t('sticker.skull'), drop: () => t('sticker.drop'), vein: () => t('sticker.vein'),
	flare: () => t('sticker.flare'), sparkles: () => t('sticker.sparkles'), fire: () => t('sticker.fire'), shake: () => t('sticker.shake'),
	up: () => t('sticker.up'), down: () => t('sticker.down'), bulb: () => t('sticker.bulb'), broken: () => t('sticker.broken'), nose: () => t('sticker.nose'), crown: () => t('sticker.crown'), tomb: () => t('sticker.tomb'), loading: () => t('sticker.loading'), trash: () => t('sticker.trash'), sleep: () => t('sticker.sleep'), shades: () => t('sticker.shades'),
};
const ARROWS = ['arrow', 'bent', 'loop'];
// red, what a new sticker has
const STICKER_COLOR = 4;
const TEXT_PLACES = { over: () => t('texts.over'), above: () => t('texts.above'), below: () => t('texts.below'), left: () => t('texts.left'), right: () => t('texts.right') };

// What is on and around an attached picture, in a dialog: texts over it,
// each colored and as long as its slider says, dragged to its place, which
// catches at the middle (or moved by the arrow keys), captions beside it, both running
// across, down or up, and stickers, shapes drawn by hand at any point, all drawn
// as every station draws them (overlay.js, render.js). Resolves to them in
// order, or null when cancelled: { place: 'over', x, y, length, color,
// direction, turn, text }, { place: 'above' and so on, direction, align, text } or
// { place: 'sticker', x, y, size, color, shape, turn, mirrored }.
async function editTexts(a) {
	const info = pictureInfo(a.bytes);
	const size = { width: info.width, height: info.height };
	// its size on the page, smaller while captions stand at its sides
	const most = Math.min((Math.min(window.innerWidth, 560) - 50) / info.width, window.innerHeight * 0.4 / info.height);
	let k = most;
	const picture = await view.drawn(a.bytes, info, t('post.picture'), 'picture-natural', false);
	const stage = view.el('div.texts-stage', picture);
	const scale = (by) => {
		k = by;
		Object.assign(stage.style, { width: `${Math.max(1, Math.round(info.width * k))}px`, height: `${Math.max(1, Math.round(info.height * k))}px` });
	};
	scale(most);
	stage.tabIndex = 0;
	stage.setAttribute('aria-label', t('texts.place'));
	const mark = view.el('div.texts-mark');
	stage.append(mark);
	// where new ones go: top, bottom, then the middle
	const fresh = () => ({ place: 'over', direction: 'horizontal', turn: 0, align: 'start', x: PLACES_MAX / 2, y: [0, PLACES_MAX][texts.filter((x) => x.place === 'over').length] ?? PLACES_MAX / 2, length: 200, color: 0, text: '' });
	const isSticker = (x) => x.place === 'sticker';
	const blank = (x) => !isSticker(x) && !x.text.trim();
	const texts = [];
	// a caption has no place over the picture until it is moved there
	texts.push(...(a.texts ?? []).map((x) => isSticker(x) ? { ...x } : { ...fresh(), ...x }));
	if (!texts.length)
		texts.push(fresh());
	let now = texts[0];

	const input = view.el('textarea');
	Object.assign(input, { rows: 2, dir: 'auto' });
	const length = view.el('input');
	Object.assign(length, { type: 'range', min: 10, max: 255, step: 1 });
	const choice = (options) => {
		const s = view.el('select');
		for (const [value, name] of options)
			s.append(Object.assign(view.el('option', name), { value }));
		return s;
	};
	const where = choice(Object.entries(TEXT_PLACES).map(([p, name]) => [p, name()]));
	const direction = choice([['horizontal', t('texts.horizontal')], ['down', t('texts.down')], ['up', t('texts.up')]]);
	const align = choice([['start', t('texts.at_start')], ['center', t('texts.at_center')], ['end', t('texts.at_end')]]);
	// each shape as it is drawn, in the color picked
	const sample = (name, color) => overlay({ width: 40, height: 40 }, [{ color, shape: name, turn: 0, mirrored: false,
		...isBubble({ shape: name }) ? { x: 60, y: 210, size: 9 } : ARROWS.includes(name) ? { x: 128, y: 30, size: 11 } : { x: 128, y: 128, size: name === 'flare' ? 4 : 12 } }]);
	let sampled = null;
	const shapes = STICKER_SHAPES.map((name) => {
		const b = view.el('button.shape');
		b.title = SHAPE_NAMES[name]();
		b.setAttribute('aria-label', b.title);
		b.onclick = () => {
			now.shape = name;
			// a bubble is black on white and sunglasses are black until told
			// otherwise
			if ((isBubble(now) || name === 'shades') && now.color === STICKER_COLOR)
				now.color = 1;
			show();
		};
		return b;
	});
	// upright in the middle, half a turn to either side
	const turn = view.el('input');
	Object.assign(turn, { type: 'range', min: -128, max: 128, step: 1 });
	const turnValue = view.el('span.photo-bytes');
	const mirrored = view.el('input');
	mirrored.type = 'checkbox';
	const radius = view.el('input');
	Object.assign(radius, { type: 'range', min: 0, max: 15, step: 1 });
	const swatches = COLORS.map((c, i) => {
		const b = view.el('button.swatch');
		b.style.background = c.fill;
		b.setAttribute('aria-label', COLOR_NAMES[c.name]());
		b.title = COLOR_NAMES[c.name]();
		b.onclick = () => {
			now.color = i;
			show();
		};
		return b;
	});
	const note = view.el('p.warn');
	const add = view.el('button.small', t('texts.add'));
	const addSticker = view.el('button.small', t('sticker.add'));
	const duplicate = view.el('button.small', t('texts.duplicate'));
	const remove = view.el('button.small', t('app.remove'));
	const cancel = view.el('button', t('app.cancel'));
	const done = view.el('button.primary', t('texts.done'));

	const field = (name, e) => view.el('label.field', `${name} `, e);
	const textField = field(t('texts.text'), input);
	const lengthField = field(t('size.label'), length), radiusField = field(t('size.label'), radius);
	const alignField = field(t('texts.align'), align);
	const textHow = view.el('div.texts-how', field(t('texts.where'), where), field(t('texts.direction'), direction), alignField);
	const shapeList = view.el('div.swatches.shapes', ...shapes);
	const turnField = view.el('div.texts-turn', view.el('div.row.photo-row', view.el('label.field.inline', `${t('texts.turn')} `, turn), turnValue));
	const mirroredField = view.el('label.check', mirrored, ` ${t('sticker.mirrored')}`);
	const colors = view.el('div.swatches', ...swatches);
	// the picture with its captions around it
	const around = view.el('div.texts-around');
	let arranged = null;
	const arrange = () => {
		const captions = texts.filter((x) => x.place in TEXT_PLACES && x.place !== 'over' && !blank(x));
		const as = JSON.stringify(captions.map((x) => [x.place, x.direction, x.align, x.text]));
		if (as === arranged)
			return;
		arranged = as;
		around.replaceChildren(view.captioned(stage, captions));
		scale(most);
		const beside = [...around.querySelectorAll('.beside > figcaption')].reduce((n, f) => n + f.offsetWidth + 8, 0);
		if (beside)
			scale(Math.min(most, Math.max(80, around.clientWidth - beside) / info.width));
		// tapping a caption picks it
		for (const place of Object.keys(TEXT_PLACES))
			[...around.querySelectorAll(`figcaption[data-place=${place}]`)].forEach((f, i) => {
				f.onclick = () => pick(captions.filter((x) => x.place === place)[i]);
			});
	};
	// an empty one left behind could never be reached again
	const pick = (x) => {
		if (x === now)
			return;
		if (blank(now))
			texts.splice(texts.indexOf(now), 1);
		now = x;
		show();
	};
	// the box of one on the picture, or null
	const boxOf = (x) => {
		if (isSticker(x)) {
			const m = sticker(size, x);
			return { ...m.box, x: m.x, y: m.y };
		}
		const at = x.place === 'over' && layout(size, x);
		return at ? { left: at.x - at.width / 2, top: at.y - at.height / 2, width: at.width, height: at.height, x: at.x, y: at.y } : null;
	};

	let drawnNow = null;
	const show = () => {
		const over = now.place === 'over', marking = isSticker(now);
		arrange();
		const e = overlay(size, texts.filter((x) => x.place === 'over' || isSticker(x)));
		drawnNow ? drawnNow.replaceWith(e) : picture.after(e);
		drawnNow = e;
		const at = boxOf(now);
		mark.hidden = !at;
		if (at)
			Object.assign(mark.style, { left: `${at.left * k}px`, top: `${at.top * k}px`, width: `${at.width * k}px`, height: `${at.height * k}px` });
		if (marking) {
			radius.value = now.size;
			mirrored.checked = now.mirrored;
			shapes.forEach((b, i) => {
				b.setAttribute('aria-pressed', String(STICKER_SHAPES[i] === now.shape));
				if (sampled !== now.color)
					b.replaceChildren(sample(STICKER_SHAPES[i], now.color));
			});
			sampled = now.color;
		} else {
			if (input.value !== now.text)
				input.value = now.text;
			length.value = now.length;
			where.value = now.place;
			direction.value = now.direction;
			align.value = now.align;
		}
		textField.hidden = textHow.hidden = marking;
		if (over || marking) {
			// both ends are half a turn: it stays at the one it is at
			if ((Number(turn.value) + 256 & 255) !== now.turn)
				turn.value = now.turn > 127 ? now.turn - 256 : now.turn;
			turnValue.textContent = `${Math.round(Number(turn.value) * 360 / 256)}°`;
			turn.setAttribute('aria-valuetext', turnValue.textContent);
		}
		turnField.hidden = !over && !marking;
		mirroredField.hidden = shapeList.hidden = !marking;
		lengthField.hidden = !over;
		colors.hidden = !over && !marking;
		alignField.hidden = over;
		radiusField.hidden = !marking;
		swatches.forEach((b, i) => b.setAttribute('aria-pressed', String(i === now.color)));
		const long = texts.filter((x) => x.place === 'over').map((x) => smallestText(x.text)).find((r) => !shortText(r));
		note.textContent = long ? t('texts.too_long', { max: SHORT_TEXT_MAX }) : '';
		done.disabled = !!long;
		add.disabled = texts.length >= TEXTS_MAX || texts.some(blank);
		addSticker.disabled = texts.length >= TEXTS_MAX && !blank(now);
		duplicate.disabled = texts.length >= TEXTS_MAX || blank(now);
		remove.disabled = texts.length === 1 && blank(now);
	};
	// a text within a few pixels of the middle is in the middle
	const caught = (v, own, all) => Math.abs(v - all / 2) * k < 6 ? PLACES_MAX / 2 : nearest(v, own, all);
	// its centre to a point of the picture
	const place = (x, y) => {
		const at = boxOf(now);
		if (!at)
			return;
		const fine = (v, all) => Math.min(255, Math.max(0, Math.round(v / all * 255)));
		Object.assign(now, isSticker(now) ? { x: fine(x, size.width), y: fine(y, size.height) }
			: { x: caught(x, at.width, size.width), y: caught(y, at.height, size.height) });
		show();
	};
	input.oninput = () => {
		now.text = input.value;
		show();
	};
	length.oninput = () => {
		now.length = Number(length.value);
		show();
	};
	where.onchange = () => {
		now.place = where.value;
		show();
	};
	direction.onchange = () => {
		now.direction = direction.value;
		show();
	};
	align.onchange = () => {
		now.align = align.value;
		show();
	};
	// dragged, it catches at every eighth; the arrow keys take every step
	let turning = false;
	turn.onpointerdown = () => {
		turning = true;
	};
	turn.onpointerup = turn.onpointercancel = () => {
		turning = false;
	};
	turn.oninput = () => {
		const v = Number(turn.value), eighth = Math.round(v / 32) * 32;
		if (turning && Math.abs(v - eighth) <= 3)
			turn.value = eighth;
		now.turn = Number(turn.value) + 256 & 255;
		show();
	};
	mirrored.onchange = () => {
		now.mirrored = mirrored.checked;
		show();
	};
	radius.oninput = () => {
		now.size = Number(radius.value);
		show();
	};
	addSticker.onclick = () => {
		const m = { place: 'sticker', x: 128, y: 128, size: 6, color: STICKER_COLOR, shape: 'arrow', turn: 0, mirrored: false };
		texts.push(m);
		pick(m);
		stage.focus();
	};
	add.onclick = () => {
		now = fresh();
		texts.push(now);
		show();
		input.focus();
	};
	// a sticker's copy stands beside it at the same height, a text's below
	// it: where there is room and no other yet, else on the roomier side;
	// a caption's comes after the others
	duplicate.onclick = () => {
		const at = boxOf(now), copy = { ...now };
		if (at) {
			const marking = isSticker(now);
			const across = Math.min(at.width, size.width / 4), down = marking ? Math.min(at.height, size.height / 4) : at.height;
			const spots = (marking ? [[1, 0], [-1, 0], [0, 1], [0, -1]] : [[0, 1], [0, -1]]).map(([u, v]) => ({ x: at.x + u * across, y: at.y + v * down }));
			const fits = ({ x, y }) => marking ? x >= 0 && x <= size.width && y >= 0 && y <= size.height : y >= at.height / 2 && y <= size.height - at.height / 2;
			const taken = ({ x, y }) => texts.map(boxOf).some((o) => o && Math.hypot(o.x - x, o.y - y) < Math.min(across, down) / 4);
			const to = spots.find((s) => fits(s) && !taken(s)) ?? spots[Number(marking ? at.x > size.width / 2 : at.y > size.height / 2)];
			if (marking)
				Object.assign(copy, { x: Math.round(to.x / size.width * 255), y: Math.round(to.y / size.height * 255) });
			else
				copy.y = nearest(to.y, at.height, size.height);
		}
		texts.push(copy);
		pick(copy);
		stage.focus();
	};
	remove.onclick = () => {
		texts.splice(texts.indexOf(now), 1);
		if (!texts.length)
			texts.push(fresh());
		now = texts.at(-1);
		show();
	};
	let grabbed = null;
	stage.onpointerdown = (e) => {
		const r = stage.getBoundingClientRect();
		const x = (e.clientX - r.left) / k, y = (e.clientY - r.top) / k;
		// the topmost one under the finger, otherwise the one picked before
		const hit = layered(texts).findLast((o) => {
			const at = boxOf(o);
			// a small one is still to be caught by a finger
			const more = at ? Math.max(0, 16 / k - Math.min(at.width, at.height) / 2) : 0;
			return at && x >= at.left - more && x <= at.left + at.width + more && y >= at.top - more && y <= at.top + at.height + more;
		});
		if (hit)
			pick(hit);
		const at = boxOf(now);
		if (!at)
			return;
		grabbed = { px: e.clientX, py: e.clientY, x: at.x, y: at.y };
		stage.setPointerCapture(e.pointerId);
	};
	stage.onpointermove = (e) => {
		if (grabbed)
			place(grabbed.x + (e.clientX - grabbed.px) / k, grabbed.y + (e.clientY - grabbed.py) / k);
	};
	stage.onpointerup = stage.onpointercancel = () => {
		grabbed = null;
	};
	stage.onkeydown = (e) => {
		const step = boxOf(now) && { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
		if (!step)
			return;
		e.preventDefault();
		const most = isSticker(now) ? 255 : PLACES_MAX;
		// by two, never past the middle without stopping there
		const moved = (v, by) => {
			const to = Math.min(most, Math.max(0, v + 2 * by)), middle = PLACES_MAX / 2;
			return !isSticker(now) && (v - middle) * (to - middle) < 0 ? middle : to;
		};
		now.x = moved(now.x, step[0]);
		now.y = moved(now.y, step[1]);
		show();
	};
	const dialog = view.el('dialog.picture-dialog.texts-dialog', around,
		view.el('p.dim', t('texts.about')),
		textField, textHow, shapeList, turnField, mirroredField, lengthField, radiusField, colors,
		note,
		view.el('div.row', add, addSticker, duplicate, remove),
		view.el('div.row', cancel, done));
	document.body.append(dialog);
	show();
	return new Promise((resolve) => {
		let result = null;
		cancel.onclick = () => dialog.close();
		done.onclick = () => {
			result = texts.filter((x) => !blank(x)).map(({ align, x, y, length, color, turn, ...rest }) => rest.place === 'over' ? { ...rest, x, y, length, color, turn }
				: rest.place === 'sticker' ? { ...rest, x, y, color, turn } : { ...rest, align });
			dialog.close();
		};
		dialog.onclose = () => {
			dialog.remove();
			resolve(result);
		};
		dialog.showModal();
		// captions have a width only now
		arranged = null;
		show();
		input.focus();
	});
}

function showAttachments() {
	const total = attachments.reduce((n, a) => n + a.bytes.length, 0);
	$('attachments').replaceChildren(...attachments.map((a) => {
		const remove = view.el('button.small', t('app.remove'));
		remove.onclick = () => {
			attachments = attachments.filter((x) => x !== a);
			showAttachments();
		};
		const what = view.el('span.what', describeFile(a));
		const listen = a.voice ? voiceListen(a) : null;
		const picker = photoPicker(a, what);
		const box = view.el('div.attachment', what, picker ?? '', bitratePicker(a, what, listen) ?? '');
		const buttons = [];
		if (!a.voice && pictureInfo(a.bytes)) {
			// one that moves has no size to pick, so no preview of its own
			if (a.texts?.length && !picker) {
				const shown = view.el('div.part');
				box.append(shown);
				const texts = a.texts.filter((x) => x.place === 'over' || x.place === 'sticker'), captions = a.texts.filter((x) => !texts.includes(x));
				const read = textsRead(a);
				view.drawn(a.bytes, pictureInfo(a.bytes), read ? `${t('size.preview')}: ${read}` : t('size.preview'), 'picture', false, false, { texts })
					.then((e) => shown.append(view.captioned(e, captions)), () => shown.append(typedText('div.picture-texts', textsRead(a))));
			}
			const write = view.el('button.small', t('texts.open'));
			write.onclick = async () => {
				write.disabled = true;
				try {
					const texts = await editTexts(a);
					if (texts) {
						a.texts = texts;
						showAttachments();
					}
				} catch (err) {
					$('attach-info').textContent = t('post.cant_show', { what: t('post.picture') });
				}
				write.disabled = false;
			};
			buttons.push(write);
		}
		// only a MIME escape carries a name, which costs its bytes
		if (!a.voice && !pictureInfo(a.bytes) && !audioInfo(a.bytes)) {
			const input = view.el('input');
			input.value = a.name;
			input.placeholder = t('file.name_none');
			input.autocomplete = 'off';
			input.spellcheck = false;
			input.onchange = () => {
				a.name = fileName(input.value);
				input.value = a.name;
				estimate();
			};
			box.append(view.el('label.field', `${t('file.name')} `, input));
		}
		box.append(view.el('div.row', ...(listen ? [listen.element] : []), ...buttons, remove));
		return box;
	}));
	$('attach-info').textContent = attachments.length ? t('file.count', { count: attachments.length, n: FILES_MAX, size: view.bytes(total), most: view.bytes(FILES_MAX_BYTES) }) : '';
	$('attach').closest('label').hidden = attachments.length >= FILES_MAX;
	showRecording();
	estimate();
}

// Recording a voice through the receiver's microphone, Listen started
// first when it isn't listening: Record and Stop are one button. The
// recording, at most VOICE_SECONDS_MAX, is coded by VOICE at the
// receiver's rate, once at BITRATE_MAX, and attached as a Voice peeled to
// the bitrate last chosen; all of it stays with the attachment (not in
// drafts), so its bitrate can change until it goes.
let recording = null;

const voiceBitrate = () => {
	const b = Number(recall('voice-bitrate'));
	return b >= BITRATE_MIN && b <= BITRATE_MAX ? bitrateAt(stepOf(b)) : BITRATE_DEFAULT;
};

// Record takes the receiver's samples, so it waits for Listen under
// Station, never starting the microphone itself: a context and
// microphone just started stutter, so Record is ready only SETTLE_MS
// after the receiver started, saying why until then. Stop recording is
// always there; a locked post (lockSend) records nothing.

function showRecording() {
	const ready = !!receiver && Date.now() >= settledAt;
	$('record-voice').textContent = recording ? t('voice.stop') : t('compose.record_voice');
	$('record-voice').classList.toggle('primary', !!recording);
	$('record-voice').hidden = !recording && attachments.length >= FILES_MAX;
	$('record-voice').disabled = !recording && (sendLocked || !ready);
	$('record-hint').textContent = recording || ready ? '' : receiver ? t('voice.settling', { listen: t('station.listen') }) : t('voice.listen_first', { listen: t('station.listen'), station: t('tab.station') });
}

// the receiver started or stopped: Record ready SETTLE_MS later, or not
function receiverChanged() {
	clearTimeout(settleTimer);
	settledAt = Date.now() + SETTLE_MS;
	if (receiver)
		settleTimer = setTimeout(showRecording, SETTLE_MS);
	showRecording();
}

$('record-voice').onclick = async () => {
	if (recording) {
		recording.stopped = true;
		return;
	}
	if (attachments.length >= FILES_MAX)
		return;
	const rec = receiver;
	if (!rec || Date.now() < settledAt)
		return;
	if (!VOICE_RATES.includes(rec.rate)) {
		$('record-info').textContent = t('voice.cant_rate', { rate: rec.rate });
		return;
	}
	const r = { stopped: false };
	recording = r;
	showRecording();
	const tape = rec.record();
	await new Promise((resolve) => {
		const tick = setInterval(() => {
			const s = tape.seconds();
			$('record-info').textContent = t('voice.recording', { seconds: view.decimal(s, 1), max: VOICE_SECONDS_MAX });
			if (r.stopped || s >= VOICE_SECONDS_MAX || receiver !== rec) {
				clearInterval(tick);
				resolve();
			}
		}, 100);
	});
	const samples = await tape.stop();
	recording = null;
	showRecording();
	if (samples.length < rec.rate / 4) {
		$('record-info').textContent = t('voice.too_short');
		return;
	}
	$('record-info').textContent = t('voice.coding');
	try {
		const a = { type: '', name: '', voice: 2 };
		await encodeVoice(a, louder(samples.subarray(0, Math.min(samples.length, VOICE_SECONDS_MAX * rec.rate))).samples, rec.rate);
		voiceAt(a, voiceBitrate());
		if (attachments.length >= FILES_MAX)
			throw new Error(t('voice.files_max', { n: FILES_MAX }));
		attachments.push(a);
		$('record-info').textContent = '';
	} catch (err) {
		$('record-info').textContent = t('voice.cant_keep', { why: err.message });
	}
	showAttachments();
};

// samples at rate coded at BITRATE_MAX, in the voice worker, as all of a
async function encodeVoice(a, samples, rate) {
	const full = await voiceWorker.encode(samples, rate, BITRATE_MAX);
	if (!full)
		throw new Error(t('voice.none'));
	Object.assign(a, { full, length: samples.length, rate, seconds: samples.length / rate });
}

// a's voice peeled to a bitrate
function voiceAt(a, bitrate) {
	const bytes = peel(a.full, bitrate, a.length, a.rate).slice();
	Object.assign(a, { bytes, bitrate });
	a.original = { bytes, type: '', name: '' };
}

// The bitrate of a recorded voice, while all of it is at hand: a slider
// from BITRATE_MIN to BITRATE_MAX in tenths of an octave, as on VOICE's
// page, peeling it as it moves, with the bitrate and size beside it and
// what anew, and Listen's player (listen) anew; the bitrate is
// remembered when it is let go
function bitratePicker(a, what, listen) {
	if (!a.voice || !a.full)
		return null;
	const slider = view.el('input');
	Object.assign(slider, { type: 'range', min: 0, max: BITRATE_STEPS, step: 1, value: stepOf(a.bitrate) });
	const value = view.el('span.photo-bytes.voice-bits');
	const label = () => {
		value.textContent = t('voice.bitrate_option', { bitrate: a.bitrate, size: view.bytes(a.bytes.length) });
		slider.setAttribute('aria-valuetext', value.textContent);
	};
	slider.oninput = () => {
		voiceAt(a, bitrateAt(Number(slider.value)));
		label();
		what.textContent = describeFile(a);
		listen?.refresh();
	};
	slider.onchange = () => {
		remember('voice-bitrate', a.bitrate);
		estimate();
	};
	label();
	return view.el('div.row.photo-row', view.el('label.field.inline', `${t('voice.bitrate')} `, slider), value);
}

// Listen plays what stations will hear: the coded voice, decoded, its
// player in place of the button. refresh() decodes it anew after its
// bitrate changed, once a player is there: the latest bitrate once the
// one before is decoded, the player keeping its place and whether it
// plays.
function voiceListen(a) {
	const b = view.el('button.small', t('station.listen'));
	let player = null, url = null, done = null, busy = false;
	const decoded = async (bytes) => {
		const got = await voiceWorker.decode(bytes, a.voice);
		if (!got)
			throw new Error(t('voice.decoder_refuses'));
		return URL.createObjectURL(new Blob([got.wav], { type: 'audio/wav' }));
	};
	const failed = (err) => (player ?? b).replaceWith(view.el('span.dim', t('voice.cant_play', { why: err.message })));
	b.onclick = async () => {
		b.disabled = true;
		try {
			done = a.bytes;
			url = await decoded(a.bytes);
			player = view.el('audio');
			player.controls = true;
			player.src = url;
			b.replaceWith(player);
			player.play().catch(() => {});
			refresh();
		} catch (err) {
			failed(err);
		}
	};
	const refresh = async () => {
		if (!player || busy)
			return;
		busy = true;
		try {
			while (done !== a.bytes) {
				const bytes = done = a.bytes;
				const next = await decoded(bytes);
				const at = player.currentTime, playing = !player.paused && !player.ended;
				URL.revokeObjectURL(url);
				url = next;
				player.src = url;
				player.onloadedmetadata = () => {
					player.onloadedmetadata = null;
					player.currentTime = Math.min(at, player.duration || at);
					if (playing)
						player.play().catch(() => {});
				};
			}
		} catch (err) {
			failed(err);
			player = null;
		}
		busy = false;
	};
	return { element: b, refresh };
}

// A file as an attachment. A still picture larger than the budget last
// chosen (photoBudget), or of more pixels than a photo is made of
// (photoSize), becomes a PHOTO of that budget right away; the Size picker
// brings the original back. A PNG saved from a PHOTO, here or by Assempix,
// is that PHOTO again, its bytes as they were (photoWithin), so no part of
// it is coded anew. A HEIC photo always becomes one, where the
// browser decodes it (heicInfo); elsewhere it stays a file, and
// describeFile() says so. A coded voice can't be told by its bytes: a
// file named .voice that the decoder takes goes as a Voice, one named
// .v1.voice, as those of VOICE v1 are saved, as one of that version.
async function attachFile(f) {
	if (/\.voice$/i.test(f.name)) {
		const bytes = new Uint8Array(await f.arrayBuffer());
		const version = /\.v1\.voice$/i.test(f.name) ? 1 : 2;
		const got = await voiceWorker.decode(bytes, version);
		if (got)
			return { bytes, type: '', name: '', voice: version, seconds: got.seconds };
	}
	const bytes = trimmed(new Uint8Array(await f.arrayBuffer())), photo = photoWithin(bytes);
	const file = photo ? { bytes: photo, type: PHOTO_TYPE, name: photoName(f.name) } : { bytes, type: f.type, name: fileName(f.name) };
	const a = { ...file, original: file, budget: null };
	const pic = pictureInfo(file.bytes);
	const budget = photoBudget();
	if (pic && !pic.animated && (file.bytes.length > budget || !photoSized(pic)))
		await resize(a, budget).catch(() => {});
	const heic = !pic && heicInfo(file.bytes);
	if (heic) {
		a.heic = heic;
		await resize(a, budget).catch(() => {});
	}
	return a;
}

$('attach').onchange = async () => {
	const files = [...$('attach').files];
	for (const f of files) {
		if (attachments.length >= FILES_MAX)
			break;
		try {
			attachments.push(await attachFile(f));
		} catch (err) {
			console.log('attach', f.name, err.message);
		}
	}
	// the same files can be chosen again
	$('attach').value = '';
	showAttachments();
	if (files.length > FILES_MAX)
		$('attach-info').textContent += ` ${t('file.only_first', { n: FILES_MAX })}`;
};
$('text').oninput = typed;
$('hex').oninput = typed;

// Puts a draft on the air: in one frame if it fits the settings, otherwise
// as Fragments or, with how = 'longer', in one longer frame. Logs the
// station's own frames as they went out, tells say() how it goes and shows
// stop while sending. Fragments go out all at once, chained, or with step
// = { next, finish } (two buttons) one at a time, each its own
// transmission with its leading noise, next sending the next and finish
// ending early. Resolves to true once it went out or was finished with
// enough fragments to decode, 'short' if finished with fewer, false if
// stopped. ctx is the AudioContext from audioOut(), taken first thing in
// the click handler; each next of step takes a new one. With file, the
// transmission is saved as a WAV instead, for a video or a recorder: the
// same frames, all at once, without listening first, and it counts as
// sent as it is made.
async function transmit(ctx, d, how, say, stop, step = null, file = false) {
	if (!ctx && !file || sending || stepping || waitingToSend)
		throw new Error(t('tx.already_sending'));
	const E = await encoderFor(file ? FILE_RATE : ctx.sampleRate);
	const callSign = d.o.callSign || 'ANONYMOUS';
	// splitting a large post takes seconds: say so before it starts
	say(t('tx.preparing'));
	await new Promise((r) => setTimeout(r, 50));
	// frames packed by the caller, or the draft's own
	// K null: new blocks of a set sent before, whose receivers need any
	// number of them; longer: frames the seconds don't hold are made longer,
	// each by itself; mixed: frames of all kinds, not one set's fragments
	const s = d.frames ? { frames: d.frames, K: d.K === undefined ? d.frames.length : d.K, seconds: d.o.seconds, snr: d.o.snr } : plan(E, d, how);
	const opts = { seconds: s.seconds, snr: s.snr, longer: !!d.longer, callSign, lead: leadSymbols() };
	const n = s.frames.length;
	// kept revocations in the room the frames leave anyway, then board
	// Topics, each the one sent longest ago first; a raw payload goes as
	// it is
	if (!d.raw && !d.frames) {
		const extras = [
			...await station.relayFill() ? (await station.relayable()).map((r) => r.bytes) : [],
			...await station.topicFill() ? (await repeatTopics()).map((x) => x.bytes) : [],
		];
		if (extras.length)
			s.frames = fill(E, s.frames, extras, opts).frames;
	}
	// the frames as they go out, for the caller to keep (parking)
	d.planned = { frames: s.frames, K: s.K, seconds: s.seconds, snr: s.snr };
	// one transmission: frames chained back to back, each made as it is
	// played, kept once all went out
	// a pong waiting in the Outbox goes right after the last frame
	// what went out: logged and stored as the station's own, revocations
	// and Topics among them counted as sent
	const wentOut = async (frames, modes, arrival, pong) => {
		// a revocation among them counts from then on, and is
		// remembered as sent, however it went out
		let revoking = false;
		const repeated = [];
		// any Topic that went out counts as repeated, however it did
		const topics = [];
		for (const [i, f] of frames.entries()) {
			const e = await station.sent(f, { arrival, callSign: d.o.callSign || null, mode: modes[i] });
			addEntry(e);
			revoking ||= revokes(e);
			for (const facts of [e.facts, ...(e.fragments ?? []).map((x) => x.facts)])
				repeated.push(...(facts?.revocations ?? []));
			for (const nodes of [e.nodes, ...(e.fragments ?? []).map((x) => x.nodes)])
				for (const [n] of nodes ? walk(nodes) : [])
					if (n.type === T.TOPIC && n.id)
						topics.push(view.hex(n.id));
		}
		if (pong) {
			d.pongSent = true;
			add(() => view.event({ type: 'ping', callSign, value: PING.NORMAL, sent: true, pong: true }, arrival));
		}
		if (revoking)
			await revoked();
		if (repeated.length) {
			await station.relayed(repeated);
			showRelay();
		}
		if (topics.length) {
			await station.topicsRelayed(topics);
			showTopics();
		}
	};
	if (file) {
		const frames = s.frames;
		const pong = !!d.pong;
		const modes = chainModes(E, frames, opts);
		const seconds = airtime(E, frames.map((f) => f.length), opts) + (pong ? PONG_SECONDS : 0);
		const arrival = Date.now();
		const parts = pong ? withPong(E, chainParts(E, frames, opts), callSign) : chainParts(E, frames, opts);
		// a call sign like DL1ABC/P is no file name
		const name = `rattlechan_${callSign.replace(/[^A-Za-z0-9-]/g, '-')}_${fileTime(arrival)}.wav`;
		downloadBlob(wavFile(parts, E.rate), name);
		try {
			await wentOut(frames, modes, arrival, pong);
		} finally {
			refreshStorage();
			estimate();
			showOutbox();
		}
		say(t('tx.saved', { name, seconds: view.decimal(seconds, 1) }));
		return true;
	}
	const air = async (frames, what, pong = false) => {
		// the context of a later fragment may run at another rate
		const E = await encoderFor(ctx.sampleRate);
		const c = { modes: chainModes(E, frames, opts), seconds: airtime(E, frames.map((f) => f.length), opts) + (pong ? PONG_SECONDS : 0) };
		const clear = await clearToSend(say, stop);
		if (!clear)
			return false;
		const arrival = Date.now();
		deafUntil = Infinity;
		sending = playParts(ctx, pong ? withPong(E, chainParts(E, frames, opts), callSign) : chainParts(E, frames, opts), outputLevel(), { tone: pttTone() });
		$('send-button').disabled = true;
		$('outbox-send').disabled = true;
		for (const b of document.querySelectorAll('#parked-spots button.primary'))
			b.disabled = true;
		stop.onclick = () => sending?.stop();
		stop.hidden = false;
		say(`${t('tx.sending', { what, seconds: view.decimal(c.seconds, 1) })}${clear === 'unchecked' ? ` ${t('tx.unchecked')}` : ''}`);
		status(t('tx.sending_status'), 'ok');
		try {
			const complete = await sending.done;
			if (!complete)
				return false;
			await wentOut(frames, c.modes, arrival, pong);
			return true;
		} finally {
			sending = null;
			deafUntil = Date.now() + 1500;
			keepAwake();
			stop.hidden = true;
			status(receiver ? t('rx.listening') : t('rx.not_listening'));
			refreshStorage();
		}
	};
	if (!step || n === 1) {
		try {
			const complete = await air(s.frames, n === 1 ? t('tx.what_one_frame') : d.mixed ? t('app.frames', { n }) : t('tx.what_fragments', { n }), !!d.pong);
			say(complete ? t('tx.sent') : t('tx.stopped'));
			return complete;
		} finally {
			estimate();
			showOutbox();
		}
	}
	// one at a time: the operator presses next for each after the first
	const label = step.next.textContent;
	const handler = step.next.onclick;
	stepping = true;
	lockSend(true);
	try {
		for (let i = 0; i < n; ++i) {
			if (i) {
				say(s.K === null ? t('tx.fragment_sent', { i, n }) : i >= s.K ? t('tx.fragment_sent_enough', { i, n }) : t('tx.fragment_sent_needed', { i, n, k: s.K }));
				const go = await new Promise((resolve) => {
					step.next.textContent = t('tx.send_fragment', { i: i + 1, n });
					step.next.disabled = false;
					// each fragment its own context, from its own tap
					step.next.onclick = () => resolve(audioOut());
					step.finish.onclick = () => resolve(null);
					step.finish.hidden = false;
				});
				step.finish.hidden = true;
				if (go)
					ctx = go;
				if (!go) {
					say(s.K !== null && i < s.K ? t('tx.finished_short', { i, n, k: s.K }) : t('tx.finished', { i, n }));
					return s.K === null || i >= s.K ? true : 'short';
				}
			}
			if (!await air([s.frames[i]], t('tx.what_fragment', { i: i + 1, n }), !!d.pong && i === n - 1)) {
				say(t('tx.stopped_at', { i: i + 1, n }));
				return false;
			}
		}
		say(t('tx.sent_all', { n }));
		return true;
	} finally {
		stepping = false;
		step.next.textContent = label;
		step.next.onclick = handler;
		step.finish.hidden = true;
		lockSend(false);
		estimate();
		showOutbox();
	}
}

// ------------------------------------------------------------------ pongs

// A ping 1 asks every station that hears it for a pong, a ping 0 of its own
// call sign (SPEC.md, Pings). Each request in the log has its own Answer
// this pong request, which offers to send the pong now or to collect it
// into the Outbox, where it waits, once however many requests it answers,
// for Send all to send right after the frames. A pong after frames is
// chained to them, without its leading noise symbol.
const PONG_SECONDS = 3 * 41 / 300;
function* withPong(E, parts, callSign) {
	yield* parts;
	yield E.ping(PING.NORMAL, callSign).subarray(E.rate / 300 * 41);
}

// the requests answered, by when they arrived, so a redrawn log keeps it
const pongAnswered = new Map();

function pongRequest(ev, arrival) {
	const entry = view.event(ev, arrival);
	const line = view.el('p.dim');
	const row = view.el('div.row');
	const done = pongAnswered.get(arrival);
	if (done) {
		line.textContent = done;
		entry.append(line);
		return entry;
	}
	const answer = view.el('button.small', t('pong.answer'));
	answer.onclick = () => {
		const now = view.el('button.small.primary', t('pong.send_now'));
		const later = view.el('button.small', t('pong.collect'));
		const stop = view.el('button.small', t('app.stop'));
		stop.hidden = true;
		const say = (s) => {
			line.textContent = s;
		};
		now.onclick = async () => {
			const ctx = audioOut();
			now.disabled = later.disabled = true;
			try {
				if (await sendPong(ctx, say, stop)) {
					pongAnswered.set(arrival, t('pong.answered_sent'));
					row.remove();
				}
			} catch (err) {
				say(t('tx.cant_send', { why: err.message }));
			} finally {
				now.disabled = later.disabled = false;
			}
		};
		later.onclick = async () => {
			try {
				say(await collectPong());
				pongAnswered.set(arrival, line.textContent);
				row.remove();
			} catch (err) {
				say(t('pong.cant_collect', { why: err.message }));
			}
		};
		row.replaceChildren(now, later, stop);
	};
	row.append(answer);
	entry.append(row, line);
	return entry;
}

// the pong into the Outbox, once; says how it went
async function collectPong() {
	if (!(await own()).callSign)
		throw new Error(t('pong.no_call'));
	const posts = await collected();
	if (posts.some((p) => p.pong))
		return t('pong.already_waits');
	await setCollected([...posts, { pong: true, collected: Date.now() }]);
	showOutbox();
	return t('pong.collected');
}

// a pong alone, its own transmission with its leading noise, after waiting
// for a free channel as every transmission does. Resolves to whether it
// went out
const sendPong = (ctx, say, stop) => sendPing(ctx, PING.NORMAL, say, stop, true);

// a ping of the station's call sign, a pong too, sent as sendPong says
async function sendPing(ctx, value, say, stop, pong = false) {
	if (!ctx || sending || stepping || waitingToSend)
		throw new Error(t('tx.already_sending'));
	const callSign = (await own()).callSign;
	if (!callSign)
		throw new Error(pong ? t('pong.no_call') : t('ping.no_call'));
	const E = await encoderFor(ctx.sampleRate);
	const audio = E.ping(value, callSign, leadSymbols());
	const clear = await clearToSend(say, stop);
	if (!clear) {
		say(t('tx.stopped'));
		return false;
	}
	const arrival = Date.now();
	deafUntil = Infinity;
	sending = play(ctx, audio, outputLevel(), pttTone());
	$('send-button').disabled = true;
	$('outbox-send').disabled = true;
	for (const b of document.querySelectorAll('#parked-spots button.primary'))
		b.disabled = true;
	stop.onclick = () => sending?.stop();
	stop.hidden = false;
	const what = pong ? t('tx.what_pong') : value === PING.REQUEST ? t('tx.what_ping_request') : t('tx.what_ping');
	say(`${t('tx.sending', { what, seconds: view.decimal(audio.length / E.rate, 1) })}${clear === 'unchecked' ? ` ${t('tx.unchecked')}` : ''}`);
	status(t('tx.sending_status'), 'ok');
	try {
		const complete = await sending.done;
		if (complete)
			add(() => view.event({ type: 'ping', callSign, value, sent: true, pong }, arrival));
		say(complete ? t('tx.sent') : t('tx.stopped'));
		return complete;
	} finally {
		sending = null;
		deafUntil = Date.now() + 1500;
		keepAwake();
		stop.hidden = true;
		status(receiver ? t('rx.listening') : t('rx.not_listening'));
		estimate();
		showOutbox();
	}
}

// ----------------------------------------------------------- sending again

// the decoded fragment set each post arrived in, by post ID (hex), worked
// out again when the station's entries change
let setsOf = { all: null, n: -1, map: new Map() };
function setOfPost(id) {
	const all = station.entries();
	if (setsOf.all !== all || setsOf.n !== all.length) {
		const map = new Map();
		for (const e of all)
			for (const f of e.fragments)
				if (f.nodes)
					for (const [n] of walk(f.nodes))
						if ((n.type === T.TOPIC || n.type === T.REPLY) && n.id && !map.has(view.hex(n.id)))
							map.set(view.hex(n.id), f.key);
		setsOf = { all, n: all.length, map };
	}
	return setsOf.map.get(id) ?? null;
}

// New blocks of a decoded set, anyone's, as a relay sends them (SPEC.md,
// Fragments): at indices this station holds none of, so a station still
// short of blocks completes the post with any of them, and the same post
// ID and root, so they join sets waiting for them. How many, by default as
// many as the extra blocks setting adds, all at once or one at a time,
// each in a frame of its own, made longer when the station's seconds per
// frame don't hold a block.
async function sendAgain(set) {
	const [p, blen] = set.split(':');
	const params = parseInt(p, 16);
	const K = (params & 1023) + 1, N = 2 ** ((params >> 10 & 15) + 1);
	const frameLength = 1 + encodeLength(Number(blen)).length + Number(blen);
	const o = await own();
	const count = view.el('input');
	Object.assign(count, { type: 'number', min: 1, max: N - 1, step: 1, inputmode: 'numeric', value: Math.max(1, Math.ceil(K * o.redundancy)) });
	const stepBox = view.el('input');
	stepBox.type = 'checkbox';
	stepBox.checked = oneAtATime();
	stepBox.onchange = () => setOneAtATime(stepBox.checked);
	const info = view.el('p.dim');
	const status = view.el('p.dim');
	const send = view.el('button.primary', t('compose.send'));
	const stop = view.el('button', t('app.stop'));
	const finish = view.el('button', t('compose.finish'));
	const close = view.el('button', t('app.close'));
	stop.hidden = finish.hidden = true;
	const dialog = view.el('dialog.trust-dialog',
		view.el('h3', t('again.title')),
		view.el('p', t('again.blocks_about', { k: K })),
		view.el('label.field', `${t('again.new_blocks')} `, count),
		view.el('label.check', stepBox, view.el('span', t('again.one_at_a_time'))),
		info,
		view.el('div.row', send, stop, finish, close),
		status);
	const say = (s) => {
		status.textContent = s;
	};
	const blocks = () => Math.max(1, Math.min(N - 1, Math.floor(Number(count.value)) || 1));
	// the seconds per frame, or the fewest that hold a block
	const seconds = (E) => {
		const s = secondsFor(E, frameLength, o.snr);
		if (s === null)
			throw new Error(t('again.block_too_long', { n: blen, snr: view.decimal(o.snr, Number.isInteger(o.snr) ? 0 : 1) }));
		return Math.max(o.seconds, s);
	};
	const show = async () => {
		try {
			const E = await encoderFor(48000);
			const opts = { seconds: seconds(E), snr: o.snr, lead: leadSymbols() };
			const n = blocks();
			const what = { n, bytes: frameLength, each: opts.seconds, seconds: view.decimal(airtime(E, new Array(n).fill(frameLength), opts), 1) };
			info.textContent = opts.seconds > o.seconds ? t('again.frames_longer', what) : t('again.frames', what);
		} catch (err) {
			info.textContent = err.message;
		}
	};
	count.oninput = show;
	show();
	send.onclick = async () => {
		const ctx = audioOut();
		send.disabled = true;
		try {
			if (!ctx || stepping)
				throw new Error(t('tx.already_sending'));
			const E = await encoderFor(48000);
			say(t('tx.preparing'));
			const r = await station.resend(set, blocks());
			if (!r)
				throw new Error(t('again.blocks_gone'));
			if (!r.frames.length)
				throw new Error(t('again.all_sent'));
			await transmit(ctx, { frames: r.frames, K: null, o: { ...o, seconds: seconds(E) } }, 'fragments', say, stop, stepBox.checked ? { next: send, finish } : null);
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		send.disabled = false;
	};
	// closing ends what this dialog sends, so nothing is left waiting
	const done = () => {
		if (!stop.hidden)
			stop.click();
		if (!finish.hidden)
			finish.click();
		dialog.remove();
	};
	close.onclick = () => dialog.close();
	dialog.onclose = done;
	document.body.append(dialog);
	dialog.showModal();
}

// the Signed record each post that came in one frame arrived in, by post
// ID (hex): { name, offset, end } of the outermost verified one around
// it in a kept frame, worked out again when the station's entries change.
// Posts without one, unsigned or Keyed ones, can't go out again. The
// cache (signedOf) is declared before the log is first drawn.
function signedOfPost(id) {
	const all = station.entries();
	if (signedOf.all !== all || signedOf.n !== all.length) {
		const map = new Map();
		for (const e of all) {
			if (!e.name || !e.nodes)
				continue;
			for (const [n, path] of walk(e.nodes)) {
				if ((n.type !== T.TOPIC && n.type !== T.REPLY) || !n.id || n.dropped || map.has(view.hex(n.id)))
					continue;
				if (path.some((p) => p.dropped || (p.type === T.SIGNED && p.verified !== true)))
					continue;
				const s = path.find((p) => p.type === T.SIGNED);
				if (s)
					map.set(view.hex(n.id), { name: e.name, offset: s.offset, end: s.end });
			}
		}
		signedOf = { all, n: all.length, map };
	}
	return signedOf.map.get(id) ?? null;
}

// A post that came in one frame, anyone's, sent again as relays do: its
// Signed record as it is, so signature and post ID stay, in one frame,
// made longer when the seconds per frame don't hold it, or collected in
// the Outbox to go out with the rest. Other records of its frame stay
// behind.
const sendPostAgain = (id) => recordsAgain(t('again.title'), t('again.post_about'), async () => {
	const at = signedOfPost(id);
	const bytes = at && await store.readFrame(at.name);
	if (!bytes)
		throw new Error(t('again.frame_gone'));
	return [{ ids: [id], bytes: bytes.slice(at.offset, at.end) }];
}, 'longer');

// A whole thread sent again: the outermost Signed record of each post
// shown, oldest first, each once, however it came, in one frame or in
// Fragments all signed records share. One record that came as a set, such
// as a thread written in one Outbox, goes as new blocks of that set
// instead, which join those that stations have.
function sendThreadAgain(posts) {
	const records = [];
	const byRaw = new Map();
	const wanted = new Set(posts.map((p) => p.id));
	for (const e of station.entries())
		for (const { nodes, key = null } of [e, ...e.fragments])
			for (const [n, path] of nodes ? walk(nodes) : []) {
				const id = (n.type === T.TOPIC || n.type === T.REPLY) && n.id && view.hex(n.id);
				const signed = path.find((p) => p.type === T.SIGNED);
				if (!id || !wanted.has(id) || n.dropped || !signed || path.some((p) => p.dropped || p.type === T.KEYED || (p.type === T.SIGNED && p.verified !== true)))
					continue;
				wanted.delete(id);
				if (!byRaw.has(signed)) {
					byRaw.set(signed, { ids: [], bytes: signed.raw.slice(), set: key });
					records.push(byRaw.get(signed));
				}
				byRaw.get(signed).ids.push(id);
			}
	if (records.length === 1 && records[0].set)
		return sendAgain(records[0].set);
	return recordsAgain(t('again.thread'), t('again.thread_about', { n: posts.length }), async () => records, 'fragments');
}

// The dialog sending Signed records again as they are, [{ ids (of their
// posts, hex), bytes }] as load() gives them, or collecting them in the
// Outbox, which closes it
async function recordsAgain(title, about, load, how) {
	const info = view.el('p.dim');
	const said = view.el('p.dim');
	const send = view.el('button.primary', t('compose.send'));
	const collectIt = view.el('button', t('compose.collect'));
	const stop = view.el('button', t('app.stop'));
	const close = view.el('button', t('app.close'));
	stop.hidden = true;
	const dialog = view.el('dialog.trust-dialog',
		view.el('h3', title),
		view.el('p', about),
		info,
		view.el('div.row', send, collectIt, stop, close),
		said);
	const say = (s) => {
		said.textContent = s;
	};
	let records = [], payload = null;
	try {
		records = await load();
		payload = framePayload(records.map((r) => r.bytes));
		const p = plan(await encoderFor(48000), { payload, raw: true, o: await own() }, how, true);
		const what = { n: p.count, size: view.bytes(payload.length), seconds: view.decimal(p.airtime, 1) };
		info.textContent = p.count === 1 ? t('again.one_frame', what) : t('again.marked_info', what);
	} catch (err) {
		info.textContent = t('again.cant', { why: err.message });
		send.disabled = collectIt.disabled = true;
	}
	collectIt.onclick = async () => {
		collectIt.disabled = true;
		try {
			const posts = await collected();
			const waits = new Set(posts.filter((p) => p.again).map((p) => p.again));
			const fresh = records.map((r) => ({ again: toBase64(r.bytes), id: r.ids[0], collected: Date.now() })).filter((x) => !waits.has(x.again));
			if (!fresh.length) {
				say(t('again.waits_already'));
				return;
			}
			// Remove tells them apart by when they were collected
			fresh.forEach((x, i) => {
				x.collected += i;
			});
			await setCollected([...posts, ...fresh]);
			showOutbox();
			dialog.close();
			status(waiting(posts.length + fresh.length), 'ok');
		} catch (err) {
			say(t('boards.cant_collect', { why: err.message }));
		} finally {
			collectIt.disabled = false;
		}
	};
	send.onclick = async () => {
		const ctx = audioOut();
		send.disabled = true;
		try {
			await transmit(ctx, { payload, raw: true, o: await own() }, how, say, stop);
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		send.disabled = false;
	};
	close.onclick = () => dialog.close();
	// closing ends what this dialog sends
	dialog.onclose = () => {
		if (!stop.hidden)
			stop.click();
		dialog.remove();
	};
	document.body.append(dialog);
	dialog.showModal();
}

// The marked frames of the log sent again in one transmission, oldest
// first, as station.again() gives them, each made longer when the seconds
// per frame don't hold it. They stay marked.
async function sendMarked(list) {
	const info = view.el('p.dim');
	const left = view.el('p.warn');
	const status = view.el('p.dim');
	const send = view.el('button.primary', t('compose.send'));
	const stop = view.el('button', t('app.stop'));
	const close = view.el('button', t('app.close'));
	send.disabled = stop.hidden = true;
	const dialog = view.el('dialog.trust-dialog',
		view.el('h3', t('again.title')),
		view.el('p', t('again.marked_about')),
		info, left,
		view.el('div.row', send, stop, close),
		status);
	const say = (s) => {
		status.textContent = s;
	};
	// the frames that go, with the size and airtime of all; one too long
	// for any frame at the SNR threshold stays behind
	const prepare = async (o, dry) => {
		const E = await encoderFor(48000);
		const opts = { seconds: o.seconds, snr: o.snr, longer: true, lead: leadSymbols() };
		const frames = (await station.again(list, { dry })).filter((f) => pick(E, f.length, opts) !== null);
		const n = frames.length, m = list.length - n;
		info.textContent = n ? t('again.marked_info', { n, size: view.bytes(frames.reduce((k, f) => k + f.length, 0)), seconds: view.decimal(airtime(E, frames.map((f) => f.length), opts), 1) }) : '';
		left.textContent = m ? t('again.marked_left', { n: m }) : '';
		return frames;
	};
	let open = true;
	send.onclick = async () => {
		const ctx = audioOut();
		send.disabled = true;
		try {
			if (!ctx || stepping)
				throw new Error(t('tx.already_sending'));
			say(t('tx.preparing'));
			const o = await own();
			// new blocks each time
			const frames = await prepare(o, false);
			if (!frames.length)
				throw new Error(t('again.marked_none'));
			// closed meanwhile
			if (!open)
				return;
			await transmit(ctx, { frames, K: null, longer: true, mixed: true, o }, 'longer', say, stop);
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		send.disabled = false;
	};
	close.onclick = () => dialog.close();
	// closing ends what this dialog sends
	dialog.onclose = () => {
		open = false;
		if (!stop.hidden)
			stop.click();
		dialog.remove();
	};
	document.body.append(dialog);
	dialog.showModal();
	try {
		send.disabled = !(await prepare(await own(), true)).length;
	} catch (err) {
		say(t('tx.cant_send', { why: err.message }));
	}
}

// ---------------------------------------------------------- output level

// dB below the modem's full scale, per device
function outputLevel() {
	const v = Number(recall('outputLevel'));
	return recall('outputLevel') !== null && Number.isFinite(v) ? Math.max(LEVEL_MIN, Math.min(0, v)) : LEVEL_DEFAULT;
}

function showLevel() {
	$('output-level').value = outputLevel();
	$('output-level-value').textContent = `${outputLevel()} dB`;
}
$('output-level').oninput = () => {
	remember('outputLevel', $('output-level').value);
	showLevel();
};
showLevel();

// symbols of leading noise before each transmission, per device
function leadSymbols() {
	const v = Number(recall('lead'));
	return Number.isInteger(v) && v >= 1 && v <= 15 ? v : 1;
}

function showLead() {
	$('lead').value = leadSymbols();
	$('lead-value').textContent = `${view.decimal(leadSymbols() * 41 / 300, 2)} s`;
}
$('lead').oninput = () => {
	remember('lead', $('lead').value);
	showLead();
	estimate();
};
showLead();

// PTT by tone, for an interface that keys the radio by the right channel,
// per device: its level in dB of a full-scale sine, or null while it is off
function toneLevel() {
	const v = Number(recall('pttLevel'));
	return recall('pttLevel') !== null && Number.isFinite(v) ? Math.max(TONE_MIN, Math.min(0, v)) : TONE_DEFAULT;
}
const pttTone = () => recall('pttTone') === 'on' ? toneLevel() : null;

function showTone() {
	$('ptt-tone').checked = pttTone() !== null;
	$('ptt-level-row').hidden = pttTone() === null;
	$('ptt-level').value = toneLevel();
	$('ptt-level-value').textContent = `${toneLevel()} dB`;
}
$('ptt-tone').onchange = () => {
	remember('pttTone', $('ptt-tone').checked ? 'on' : 'off');
	showTone();
};
$('ptt-level').oninput = () => {
	remember('pttLevel', $('ptt-level').value);
	showTone();
};
showTone();

$('test-output').onclick = async () => {
	if (sending || stepping || waitingToSend)
		return;
	const ctx = audioOut();
	$('test-output').disabled = true;
	try {
		// exactly the leading noise before a transmission, at the output
		// level, with the PTT tone if it is on
		const audio = (await encoderFor(ctx.sampleRate)).noise(leadSymbols());
		deafUntil = Infinity;
		sending = play(ctx, audio, outputLevel(), pttTone());
		status(t('tx.sending_status'), 'ok');
		await sending.done;
	} catch (err) {
		status(t('tx.cant_test', { why: err.message }), 'warn');
	} finally {
		sending = null;
		deafUntil = Date.now() + 1500;
		$('test-output').disabled = false;
		if ($('status').textContent === t('tx.sending_status'))
			status(receiver ? t('rx.listening') : t('rx.not_listening'));
	}
};

// Ping under Your station: a normal ping or a pong request of the
// station's call sign, as a transmission of its own
$('ping-button').onclick = async () => {
	const ctx = audioOut();
	const say = (s) => {
		$('ping-status').textContent = s;
	};
	$('ping-button').disabled = true;
	try {
		await sendPing(ctx, Number($('ping-value').value), say, $('ping-stop'));
	} catch (err) {
		say(t('tx.cant_send', { why: err.message }));
	} finally {
		$('ping-button').disabled = false;
	}
};

// the post can't change while its fragments go out one at a time
function lockSend(on) {
	sendLocked = on;
	for (const e of document.querySelectorAll('#send input, #send textarea, #send select, #send .segmented button, #attachments button, #collect-button, #draft-button, #drafts button, #outbox input, #outbox .remove'))
		e.disabled = on;
	showRecording();
}

// fragments one at a time, as the operator last chose
const oneAtATime = () => recall('oneAtATime') === '1';
const setOneAtATime = (on) => {
	remember('oneAtATime', on ? '1' : '0');
	$('one-at-a-time').checked = on;
	$('outbox-one-at-a-time').checked = on;
	$('parked-one-at-a-time').checked = on;
};

// Save as WAV: the post as Send would put it on the air, all at once,
// as a file instead, for a video or a recorder, and sent once it is made
$('save-wav').onclick = async () => {
	$('save-wav').disabled = true;
	const say = (s) => {
		$('send-status').textContent = s;
	};
	try {
		const d = await draft();
		if (!d.payload)
			throw new Error(d.why);
		const how = d.raw ? 'longer' : document.querySelector('input[name=how]:checked')?.value ?? 'fragments';
		if (await transmit(null, d, how, say, $('send-stop'), null, true))
			clearForm();
	} catch (err) {
		say(t('tx.cant_save', { why: err.message }));
		estimate();
	}
};

// Save as WAV and Save all as WAV can whenever Send and Send all can, but
// not while one fragment at a time waits for its next Send
for (const [button, wav] of [['send-button', 'save-wav'], ['outbox-send', 'outbox-save-wav']])
	new MutationObserver(() => {
		$(wav).disabled = $(button).disabled || stepping;
	}).observe($(button), { attributes: true, attributeFilter: ['disabled'] });

$('send-button').onclick = async () => {
	const ctx = audioOut();
	$('send-button').disabled = true;
	const say = (s) => {
		$('send-status').textContent = s;
	};
	try {
		const d = await draft();
		if (!d.payload)
			throw new Error(d.why);
		const how = d.raw ? 'longer' : document.querySelector('input[name=how]:checked')?.value ?? 'fragments';
		const step = how === 'fragments' && oneAtATime() ? { next: $('send-button'), finish: $('send-finish') } : null;
		if (await transmit(ctx, d, how, say, $('send-stop'), step))
			clearForm();
	} catch (err) {
		say(t('tx.cant_send', { why: err.message }));
		estimate();
	}
};

// the form empty again for the next post; with keepTo, a Topic's
// address stays, for the next photo to the same place
function clearForm(keepTo = false) {
	attachments = [];
	showAttachments();
	$('text').value = '';
	$('subject').value = '';
	$('hex').value = '';
	$('include-call').checked = false;
	$('include-name').checked = false;
	$('include-avatar').checked = false;
	if (!keepTo) {
		$('to-kind').value = '';
		$('to-value').value = '';
		setTo();
	}
	replyTo = null;
	setKind(kind === 'reply' ? 'topic' : kind);
}

// ---------------------------------------------------------------- outbox

// Posts collected to go out later, together: each keeps the timestamp of
// when it was collected, so its post ID is known and stays; they are
// signed when sent, one Signed record per key with its call sign, name
// and avatar once in front of them (sender.js, bundled()). Kept in
// data/outbox.json as { posts: [{ key, kind, subject, text, parts, position,
// parent, to, timestamp, collected }] }, parent and a To fingerprint in hex,
// the attached files as their records in base64, position as compose()
// takes it, or null. A post sent again, anyone's,
// waits there too as { again, id, collected }: its Signed record as it
// came, in base64, and its post ID in hex; it goes out as it is, beside
// the bundles of the station's own keys. A pong waits there as { pong,
// collected }, at most one, and goes out after the frames.
const collected = async () => (await store.getData('outbox'))?.posts ?? [];
// attached files as the records they become, in base64
const toBase64 = (b) => {
	let s = '';
	for (let i = 0; i < b.length; i += 32768)
		s += String.fromCharCode(...b.subarray(i, i + 32768));
	return btoa(s);
};
// what the Compose tab says waits in the Outbox
const waiting = (n) => n ? t('outbox.collected', { n }) : '';
const setCollected = async (posts) => {
	await store.putData('outbox', { posts });
	await findPending();
	showReplyTo();
	// a note on the Compose tab about what waits stays true once posts are
	// sent or removed
	if (notes.send !== null && $('send-status').textContent === notes.send)
		note('send', 'send-status', waiting(posts.length));
	inboxWaiting();
};
// whether each key's call sign, name and avatar go along, off again after
// each sent bundle
const outboxWith = new Map();

$('collect-button').onclick = () => collect();

// The post as the form has it into the Outbox, the form cleared but for
// the address with keepTo. Resolves to whether it was collected.
async function collect(keepTo = false) {
	$('collect-button').disabled = true;
	try {
		const d = await draft();
		if (!d.post)
			throw new Error(d.why);
		const p = d.post;
		const to = p.to?.key ? { key: view.hex(p.to.key) } : p.to;
		const posts = [...await collected(), { key: d.key, kind: p.kind, subject: p.subject, text: p.text, parts: p.parts.map(toBase64), position: p.position, parent: p.parent && view.hex(p.parent), to, timestamp: p.timestamp, collected: Date.now() }];
		await setCollected(posts);
		clearForm(keepTo);
		note('send', 'send-status', waiting(posts.length));
		showOutbox();
		return true;
	} catch (err) {
		$('send-status').textContent = t('boards.cant_collect', { why: err.message });
		estimate();
		return false;
	}
}

// Replying below an inbox conversation, for convenience: text only, into
// the Outbox, never sent from here. It answers the newest post, or the
// one whose Reply was tapped, signed by the key picked there, at first the
// one that the conversation was written to, else the one that wrote in it
// last, else the key Compose signs as. More in Compose takes it there.
// the key that answers and the post it answers, or why not
function inboxAnswer(c) {
	const usable = new Set([...$('signer').options].map((o) => o.value));
	const able = replyKeys(c, usable);
	const key = [inboxReply.keys.get(c.root.id), replyKey(c, usable), $('signer').value].find((k) => able.includes(k)) ?? able[0] ?? null;
	const shown = chat(c, strangersShown.has(c.root.id));
	const target = shown.find((p) => p.id === inboxReply.target) ?? shown.at(-1);
	return { key, target, able };
}

function showInboxReply(c) {
	$('inbox-reply').hidden = !c;
	if (c?.root.id !== inboxReply.c?.root.id) {
		inboxReply.target = null;
		$('inbox-text').value = '';
		$('inbox-status').textContent = '';
	}
	inboxReply.c = c;
	if (!c)
		return;
	const { key, target, able } = inboxAnswer(c);
	// made anew only when the keys change, so a menu open stays open
	const options = [...$('signer').options].filter((o) => able.includes(o.value));
	const listed = (list) => list.map((o) => `${o.value} ${o.textContent}`).join('\n');
	const sel = $('inbox-signer');
	if (listed([...sel.options]) !== listed(options))
		sel.replaceChildren(...options.map((o) => o.cloneNode(true)));
	if (key)
		sel.value = key;
	$('inbox-signer-field').hidden = !key;
	const said = [...view.gist(target)];
	const to = tParts('inbox.replying_to', { who: view.el('strong', author(target).textContent), what: said.length > 80 ? `${said.slice(0, 79).join('')}…` : said.join('') });
	if (inboxReply.target && target.id === inboxReply.target) {
		const latest = view.el('button.small', t('inbox.newest_instead'));
		latest.onclick = () => {
			inboxReply.target = null;
			showInboxReply(c);
		};
		to.push(' ', latest);
	}
	$('inbox-reply-to').replaceChildren(...to);
	$('inbox-collect').disabled = !key;
	if (!key)
		$('inbox-status').textContent = t('inbox.no_key');
	else if (notes.inbox === null || $('inbox-status').textContent !== notes.inbox)
		$('inbox-status').textContent = '';
	inboxWaiting();
}

// how many replies to the open conversation wait in the Outbox
function inboxWaiting() {
	const c = inboxReply.c;
	if (!c || !store)
		return;
	const ids = new Set(c.posts.map((p) => p.id));
	let n = 0;
	// replies to those waiting count too
	for (const p of pending.values())
		if (ids.has(p.parent)) {
			ids.add(p.id);
			++n;
		}
	$('inbox-waiting').hidden = !n;
	const go = view.el('button.small', t('tab.outbox'));
	go.onclick = () => showTab('outbox');
	$('inbox-waiting').replaceChildren(...tParts('inbox.waiting', { n, outbox: go }));
}

$('inbox-collect').onclick = async () => {
	const c = inboxReply.c;
	const text = $('inbox-text').value;
	if (!c)
		return;
	if (!text.trim()) {
		$('inbox-status').textContent = t('inbox.write_first');
		return;
	}
	const { key, target } = inboxAnswer(c);
	if (!key)
		return;
	$('inbox-collect').disabled = true;
	try {
		await setCollected([...await collected(), { key, kind: 'reply', subject: '', text, parts: [], parent: target.id, to: null, timestamp: Math.floor(Date.now() / 1000), collected: Date.now() }]);
		$('inbox-text').value = '';
		inboxReply.target = null;
		note('inbox', 'inbox-status', t('inbox.collected'));
		showInboxReply(c);
	} catch (err) {
		$('inbox-status').textContent = t('boards.cant_collect', { why: err.message });
	}
	$('inbox-collect').disabled = false;
};

// the key picked stays for this conversation until the page is reloaded
$('inbox-signer').onchange = () => {
	if (inboxReply.c)
		inboxReply.keys.set(inboxReply.c.root.id, $('inbox-signer').value);
};

$('inbox-text').oninput = () => {
	if (notes.inbox !== null && $('inbox-status').textContent === notes.inbox) {
		$('inbox-status').textContent = '';
		showInboxReply(inboxReply.c);
	}
};

$('inbox-more').onclick = () => {
	const c = inboxReply.c;
	if (!c)
		return;
	const { key, target } = inboxAnswer(c);
	replyTo = fromHex(target.id);
	if (key && [...$('signer').options].some((o) => o.value === key))
		$('signer').value = key;
	$('text').value = $('inbox-text').value;
	$('inbox-text').value = '';
	setKind('reply');
	showTab('send');
	estimate();
	$('text').focus();
};

// Photo: the camera, then straight into the Outbox, one photo one post,
// signed as and sent to what the form says. The subject is what was
// typed, or "Photo 14:32"; the address stays for the next photo. When it
// can't be collected, the photo stays attached, with why.
$('photo').onchange = async () => {
	const f = $('photo').files[0];
	$('photo').value = '';
	if (!f)
		return;
	if (attachments.length >= FILES_MAX) {
		$('send-status').textContent = t('photo.too_many', { n: FILES_MAX });
		return;
	}
	$('send-status').textContent = t('photo.preparing');
	try {
		attachments.push(await attachFile(f));
	} catch (err) {
		$('send-status').textContent = t('photo.cant_add', { why: err.message });
		return;
	}
	showAttachments();
	const auto = kind === 'topic' && !$('subject').value.trim();
	if (auto)
		$('subject').value = t('photo.subject', { time: new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) });
	// a subject of the time goes again if not collected, so a later photo
	// gets its own time
	if (!await collect(true) && auto)
		$('subject').value = '';
};

const TO_SHOWN = { call: () => t('outbox.to_call'), name: () => t('outbox.to_name'), group: () => t('outbox.to_group'), key: () => t('outbox.to_key') };
// typed text, in its own direction
const typedText = (spec, text) => {
	const e = view.el(spec, text);
	e.dir = 'auto';
	return e;
};

// the collected posts by key, each with a Remove button
let showingOutbox = 0;
async function showOutbox() {
	if (!store || $('outbox').hidden)
		return;
	showParked();
	const mine = ++showingOutbox;
	const posts = await collected();
	const list = keys ? await keys.list() : [];
	if (mine !== showingOutbox)
		return;
	const byKey = new Map();
	for (const p of posts)
		if (!p.again && !p.pong)
			byKey.set(p.key, [...byKey.get(p.key) ?? [], p]);
	const again = posts.filter((p) => p.again);
	// the posts that replies waiting here answer
	const answered = new Set(posts.map((p) => p.parent).filter(Boolean));
	const idOf = (p) => [...pending.values()].find((x) => x.key === p.key && x.collected === p.collected)?.id ?? null;
	const pong = posts.find((p) => p.pong);
	$('outbox-empty').hidden = posts.length > 0;
	$('outbox-groups').replaceChildren(...[...byKey].map(([key, mine]) => {
		const k = list.find((x) => x.key === key);
		const r = station.keyInfo(key).revoked;
		const w = outboxWith.get(key) ?? { call: false, name: false, avatar: false };
		outboxWith.set(key, w);
		// the key's call sign, name and avatar, once for all its posts
		const include = (what, shown, bytes) => {
			const box = view.el('input');
			box.type = 'checkbox';
			box.checked = w[what];
			box.disabled = stepping;
			box.onchange = () => {
				w[what] = box.checked;
				outboxEstimate();
			};
			const size = view.bytes(bytes);
			return view.el('label.check', box, ' ', view.el('span', ...what === 'call' ? tParts('compose.include_call', { call: shown, size }) : what === 'name' ? tParts('compose.include_name', { name: shown, size }) : tParts('compose.include_avatar', { size })));
		};
		const icon = view.identicon(fromHex(key));
		const head = view.el('div.key-card-head', k?.avatar ? view.withAvatar(icon, k.avatar) : icon, view.el('strong', k ? k.label : t('outbox.key_gone')), view.el('span.key', key.slice(0, 8)));
		const out = [head];
		if (!k)
			out.push(view.el('p.warn', t('outbox.key_gone_warning')));
		else if (r.retired !== null || r.compromised !== null)
			out.push(view.el('p.warn', t('outbox.key_revoked')));
		else {
			if (k.callSign)
				out.push(include('call', view.el('span.call', k.callSign), fromCall(k.callSign).length));
			if (sendableName(k))
				out.push(include('name', typedText('span', k.name), fromName(smallestText(k.name)).length));
			if (k.avatar)
				out.push(include('avatar', '', k.avatar.length));
		}
		for (const p of mine) {
			const remove = view.el('button.small.remove', t('app.remove'));
			const id = idOf(p);
			// its replies would answer a post nobody ever gets
			const hasReplies = answered.has(id);
			remove.disabled = stepping || hasReplies;
			remove.onclick = async () => {
				if (replyTo && view.hex(replyTo) === id) {
					replyTo = null;
					setKind(kind);
				}
				await setCollected((await collected()).filter((x) => !(x.key === p.key && x.collected === p.collected)));
				showOutbox();
			};
			const answer = view.el('button.small', t('compose.reply'));
			answer.disabled = stepping || !id;
			answer.onclick = () => replyInCompose(fromHex(id));
			const [to, handle] = p.to ? Object.entries(p.to)[0] : [];
			const where = p.kind === 'reply' ? []
				: to ? [`${TO_SHOWN[to]()} `, to === 'key' ? view.el('span.key', handle.slice(0, 8)) : typedText('span', handle), ' · ']
				: [`${t('outbox.to_everyone')} · `];
			const box = view.el('div.outbox-post',
				p.kind === 'topic' ? typedText('strong', p.subject) : view.postRef(p.parent, `↩ ${t('outbox.reply_to')} `),
				view.el('span.dim', ...where, t('outbox.collected_at', { when: view.when(p.collected) })),
				p.text ? typedText('p.outbox-text', p.text.length > 300 ? `${p.text.slice(0, 300)} …` : p.text) : '',
				p.parts?.length ? view.el('span.dim', t('outbox.files', { n: p.parts.filter((x) => !view.isPictured(fromBase64(x.slice(0, 4))[0])).length, size: view.bytes(p.parts.reduce((n, x) => n + fromBase64(x).length, 0)) })) : '',
				p.position ? view.el('span.dim', `📍 ${degrees(p.position.lat)}, ${degrees(p.position.lon)}`) : '',
				hasReplies ? view.el('span.dim', t('outbox.has_replies')) : '',
				view.el('div.row', answer, remove));
			// where postRef() finds it
			if (id) {
				box.dataset.post = id;
				box.tabIndex = -1;
			}
			out.push(box);
		}
		return view.el('div.key-card', ...out);
	}), ...again.length ? [againCard(again)] : [], ...pong ? [pongCard(pong)] : []);
	return outboxEstimate();
}

// the posts sent again, as they came: what each is, whose and when
// collected, each with a Remove button
function againCard(again) {
	const out = [view.el('div.key-card-head', view.el('strong', t('outbox.again_head')))];
	for (const p of again) {
		const a = station.analyze(fromBase64(p.again));
		let post = null, key = null;
		for (const [n, path] of a.nodes ? walk(a.nodes) : [])
			if (!post && (n.type === T.TOPIC || n.type === T.REPLY)) {
				post = n;
				key = path.find((x) => x.type === T.SIGNED)?.key;
			}
		const remove = view.el('button.small.remove', t('app.remove'));
		remove.disabled = stepping;
		remove.onclick = async () => {
			await setCollected((await collected()).filter((x) => !(x.again && x.collected === p.collected)));
			showOutbox();
		};
		out.push(view.el('div.outbox-post',
			post?.type === T.TOPIC ? view.el('strong', view.textOf(post.subject, 'subject')) : view.el('strong', t('compose.reply')),
			view.el('span.dim', ...key ? [...tParts('outbox.by', { key: view.el('span.key', view.hex(key).slice(0, 8)) }), ' · '] : [], `${view.bytes(fromBase64(p.again).length)} · ${t('outbox.collected_at', { when: view.when(p.collected) })}`),
			view.el('div.row', remove)));
	}
	return view.el('div.key-card', ...out);
}

// the pong waiting, with a Remove button
function pongCard(p) {
	const remove = view.el('button.small.remove', t('app.remove'));
	remove.disabled = stepping;
	remove.onclick = async () => {
		await setCollected((await collected()).filter((x) => !x.pong));
		showOutbox();
	};
	return view.el('div.key-card', view.el('div.key-card-head', view.el('strong', t('outbox.pong_head'))),
		view.el('div.outbox-post', view.el('span.dim', `${t('outbox.pong')} · ${t('outbox.collected_at', { when: view.when(p.collected) })}`), view.el('div.row', remove)));
}

// all collected posts in one payload, a Signed record per key, or { why };
// a pong alone gives { pongOnly }, and one after posts sets pong;
// with dry, only as large as signed, for estimates
async function outboxDraft(dry = false) {
	const o = await own();
	const posts = await collected();
	// the empty outbox says so itself
	if (!posts.length)
		return { why: '' };
	const pong = posts.some((p) => p.pong);
	if (pong && !o.callSign)
		return { why: t('pong.no_call') };
	if (pong && posts.length === 1)
		return { pongOnly: true, o, posts };
	const ownPosts = posts.filter((p) => !p.again && !p.pong);
	if (ownPosts.length && !keys)
		return { why: t('compose.no_crypto') };
	const list = ownPosts.length ? await keys.list() : [];
	const byKey = new Map();
	for (const p of ownPosts)
		byKey.set(p.key, [...byKey.get(p.key) ?? [], p]);
	const records = [];
	for (const [key, mine] of byKey) {
		const k = list.find((x) => x.key === key);
		const r = station.keyInfo(key).revoked;
		if (!k || r.retired !== null || r.compromised !== null)
			return { why: t('outbox.remove_unsignable') };
		const w = outboxWith.get(key) ?? {};
		records.push(bundled({
			posts: mine.map(asComposed),
			callSign: w.call ? k.callSign : null,
			name: w.name ? sendableName(k) : null,
			avatar: w.avatar ? k.avatar : null,
			sign: dry ? unsigned : await keys.signer(key),
		}));
	}
	// posts sent again go as they came, after the station's own
	for (const p of posts)
		if (p.again)
			records.push(fromBase64(p.again));
	return { payload: framePayload(records), o, posts, pong };
}

let outboxEstimating = 0;
async function outboxEstimate() {
	if (stepping || !store)
		return;
	const mine = ++outboxEstimating;
	let d;
	try {
		d = await outboxDraft(true);
	} catch (err) {
		d = { why: err.message };
	}
	if (mine !== outboxEstimating)
		return;
	if (d.pongOnly) {
		$('outbox-full').hidden = true;
		$('outbox-choice').hidden = true;
		$('outbox-info').textContent = t('outbox.pong_only', { seconds: view.decimal(leadSymbols() * 41 / 300 + PONG_SECONDS, 1) });
		$('outbox-send').disabled = !!sending;
		return;
	}
	if (!d.payload) {
		$('outbox-send').disabled = true;
		$('outbox-full').hidden = true;
		$('outbox-choice').hidden = true;
		$('outbox-info').textContent = d.why;
		return;
	}
	const n = d.posts.filter((p) => !p.pong).length;
	showPlan(await encoderFor(48000), d, OUTBOX_UI);
	$('outbox-info').prepend(`${t('outbox.posts', { n })}, `);
	if (d.pong)
		$('outbox-info').append(` ${t('outbox.with_pong', { seconds: view.decimal(PONG_SECONDS, 1) })}`);
	// every parking spot taken: Send all waits for one to be deleted
	const full = (await parked()).length >= PARK_SPOTS;
	if (mine !== outboxEstimating)
		return;
	$('outbox-full').hidden = !full;
	$('outbox-full').textContent = full ? t('outbox.full', { n: PARK_SPOTS }) : '';
	if (full)
		$('outbox-send').disabled = true;
}

for (const r of document.querySelectorAll('input[name=outbox-how]'))
	r.onchange = outboxEstimate;
$('outbox-one-at-a-time').onchange = () => setOneAtATime($('outbox-one-at-a-time').checked);

// Send all: once any of it went out in full, its posts and the frames as
// they went out are parked in a free spot, newest first, and leave the
// Outbox, ones collected meanwhile staying. With every spot taken, Send
// all waits for one to be deleted.
$('outbox-send').onclick = () => sendAll(audioOut());
// the same as a WAV, parked as if sent
$('outbox-save-wav').onclick = () => sendAll(null, true);

async function sendAll(ctx, file = false) {
	$('outbox-send').disabled = true;
	$('outbox-save-wav').disabled = true;
	const say = (s) => {
		$('outbox-status').textContent = s;
	};
	try {
		const d = await outboxDraft();
		// a pong alone isn't parked
		if (!d.pongOnly && (await parked()).length >= PARK_SPOTS)
			throw new Error(t('outbox.full_error', { n: PARK_SPOTS }));
		// a pong answers the stations that asked now, never a recording
		if (d.pongOnly && file)
			throw new Error(t('outbox.pong_only_file'));
		if (d.pongOnly) {
			if (await sendPong(ctx, say, $('outbox-stop'))) {
				await setCollected((await collected()).filter((x) => !x.pong));
				showOutbox();
			}
			return;
		}
		if (!d.payload)
			throw new Error(d.why);
		const how = document.querySelector('input[name=outbox-how]:checked')?.value ?? 'fragments';
		const step = !file && how === 'fragments' && oneAtATime() ? { next: $('outbox-send'), finish: $('outbox-finish') } : null;
		// finished with too few fragments to decode counts: they went out
		const done = await transmit(ctx, d, how, say, $('outbox-stop'), step, file);
		if (done === true || done === 'short') {
			const p = d.planned;
			const now = Date.now();
			await setParked([{ posts: d.posts.filter((x) => !x.pong), frames: p.frames.map(toBase64), K: p.K, seconds: p.seconds, snr: p.snr, parked: now, sent: [now] }, ...await parked()]);
			// a pong stays when finishing early left it out
			const sent = new Set(d.posts.filter((x) => !x.pong || d.pongSent).map((x) => `${x.key}_${x.collected}`));
			await setCollected((await collected()).filter((x) => !sent.has(`${x.key}_${x.collected}`)));
			outboxWith.clear();
			say(`${$('outbox-status').textContent} ${t('outbox.parked_below')}`);
			showOutbox();
		}
	} catch (err) {
		say(t(file ? 'tx.cant_save' : 'tx.cant_send', { why: err.message }));
		outboxEstimate();
	}
}

// ---------------------------------------------------------------- parked

// What Send all sent, frozen, in up to PARK_SPOTS spots, newest first, in
// data/parked.json as { parked: [{ posts, frames, K, seconds, snr, parked,
// sent }] }: the posts as the Outbox held them, to show, the frames as
// they went out in base64, with the seconds and SNR they were made for, K
// the fragments needed (or the frame count), when it was parked, which
// tells the spots apart, and when each sending went out. Send all again
// sends the very same frames, nothing signed or split anew, so nothing
// can differ.
const PARK_SPOTS = 5;
const parked = async () => (await store.getData('parked'))?.parked ?? [];
const setParked = (list) => store.putData('parked', { parked: list });
// the spot whose Send all again is busy, which isn't drawn anew meanwhile
let parkedBusy = null;

// what a parked post is, on one line
function postLine(p) {
	if (p.again) {
		const a = station.analyze(fromBase64(p.again));
		let post = null;
		for (const [n] of a.nodes ? walk(a.nodes) : [])
			post ??= n.type === T.TOPIC || n.type === T.REPLY ? n : null;
		return view.el('div.outbox-post', post?.type === T.TOPIC ? view.el('strong', view.textOf(post.subject, 'subject')) : view.el('strong', t('compose.reply')), view.el('span.dim', t('parked.as_it_came')));
	}
	const [to, handle] = p.to ? Object.entries(p.to)[0] : [];
	const where = p.kind === 'reply' ? []
		: to ? [' · ', `${TO_SHOWN[to]()} `, to === 'key' ? view.el('span.key', handle.slice(0, 8)) : typedText('span', handle)]
		: [` · ${t('outbox.to_everyone')}`];
	return view.el('div.outbox-post', p.kind === 'topic' ? typedText('strong', p.subject) : view.postRef(p.parent, `↩ ${t('outbox.reply_to')} `),
		view.el('span.dim', ...tParts('parked.signed_by', { key: view.el('span.key', p.key.slice(0, 8)) }), ...where));
}

// one parked spot: its posts, frames and sendings, Send all again, Delete
async function parkedSpot(p, E) {
	const lengths = p.frames.map((f) => fromBase64(f).length);
	const n = lengths.length;
	const info = view.el('p.dim');
	try {
		const seconds = airtime(E, lengths, { seconds: p.seconds, snr: p.snr, lead: leadSymbols() });
		const frames = n === 1 ? t('tx.what_one_frame') : p.K >= n ? t('tx.what_fragments', { n }) : p.posts.length === 1 ? t('parked.fragments_any_it', { n, k: p.K }) : t('parked.fragments_any_them', { n, k: p.K });
		info.textContent = t('parked.info', { posts: t('outbox.posts', { n: p.posts.length }), frames, seconds: view.decimal(seconds, 1), sent: p.sent.map((w) => view.when(w)).join(', ') });
	} catch (err) {
		info.textContent = err.message;
	}
	const send = view.el('button.primary', t('parked.send_again'));
	const stop = view.el('button', t('app.stop'));
	const finish = view.el('button', t('compose.finish'));
	const remove = view.el('button.remove', t('parked.delete'));
	const yes = view.el('button.danger', t('parked.delete'));
	const no = view.el('button', t('app.cancel'));
	const confirm = view.el('div.remove-confirm', view.el('p.warn', t('parked.delete_confirm')), view.el('div.row', yes, no));
	const status = view.el('p.dim');
	stop.hidden = finish.hidden = confirm.hidden = true;
	send.disabled = !!sending || stepping;
	remove.disabled = stepping;
	remove.onclick = () => {
		confirm.hidden = false;
	};
	no.onclick = () => {
		confirm.hidden = true;
	};
	yes.onclick = async () => {
		await setParked((await parked()).filter((x) => x.parked !== p.parked));
		showOutbox();
	};
	send.onclick = async () => {
		const ctx = audioOut();
		send.disabled = true;
		parkedBusy = p.parked;
		const say = (s) => {
			status.textContent = s;
		};
		try {
			const frames = p.frames.map(fromBase64);
			const step = frames.length > 1 && oneAtATime() ? { next: send, finish } : null;
			const done = await transmit(ctx, { frames, K: p.K, o: { ...await own(), seconds: p.seconds, snr: p.snr } }, 'fragments', say, stop, step);
			if (done === true || done === 'short')
				await setParked((await parked()).map((x) => x.parked === p.parked ? { ...x, sent: [...x.sent, Date.now()] } : x));
		} catch (err) {
			say(t('tx.cant_send', { why: err.message }));
		}
		parkedBusy = null;
		// the status stays with the spot drawn anew
		const said = status.textContent;
		await showParked();
		const again = document.querySelector(`#parked-spots [data-parked="${p.parked}"] p.status`);
		if (again)
			again.textContent = said;
	};
	status.classList.add('status');
	const card = view.el('div.key-card', view.el('div.parked-posts', ...p.posts.map(postLine)), info, view.el('div.row', send, stop, finish, remove), confirm, status);
	card.dataset.parked = p.parked;
	return card;
}

let showingParked = 0;
async function showParked() {
	if (!store || parkedBusy !== null)
		return;
	const mine = ++showingParked;
	const list = await parked();
	const E = await encoderFor(48000);
	const cards = [];
	for (const p of list)
		cards.push(await parkedSpot(p, E));
	if (mine !== showingParked || parkedBusy !== null)
		return;
	$('parked').hidden = !list.length;
	$('parked-step-field').hidden = !list.some((p) => p.frames.length > 1);
	$('parked-spots').replaceChildren(...cards);
}

$('parked-one-at-a-time').onchange = () => setOneAtATime($('parked-one-at-a-time').checked);

// ---------------------------------------------------------------- drafts

// Topics and Replies kept as the form had them, unfinished ones too, to
// go on with later: one line each below the Compose form, tapping one
// fills the form with it, and it stays listed until removed. Kept in
// data/drafts.json as { drafts: [{ kind, signer, include: { call, name,
// avatar }, position, toKind, toValue, subject, text, parent, files, saved }] },
// position the fix the form had while Include my position was ticked, else null,
// parent in hex, each file as { bytes, type, name, budget, original,
// voice, seconds } with the bytes in base64, original, the picture before
// it was made smaller, only when it was, and voice and seconds only for a
// Voice (its samples stay behind, so its bitrate stays as it was), voice
// being the version of VOICE, and true in drafts from before v2, for v1.
const drafts = async () => (await store.getData('drafts'))?.drafts ?? [];
const setDrafts = (list) => store.putData('drafts', { drafts: list });

// the form as a draft, without when it was saved
function formDraft() {
	const file = (a) => ({ bytes: toBase64(a.bytes), type: a.type, name: a.name, budget: a.budget, voice: a.voice, seconds: a.seconds, texts: a.texts,
		original: a.budget ? { bytes: toBase64(a.original.bytes), type: a.original.type, name: a.original.name } : null });
	return {
		kind, signer: $('signer').value,
		include: { call: $('include-call').checked, name: $('include-name').checked, avatar: $('include-avatar').checked },
		position: $('include-position').checked ? fix : null,
		toKind: $('to-kind').value, toValue: $('to-value').value,
		subject: $('subject').value, text: $('text').value,
		parent: replyTo && view.hex(replyTo), files: attachments.map(file),
	};
}

const blank = (f) => !f.subject.trim() && !f.text.trim() && !f.files.length && !f.parent;
// what the form held when a draft filled it, so the same isn't kept twice
let fromDraft = null;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

$('draft-button').onclick = async () => {
	const f = formDraft();
	if (blank(f)) {
		$('send-status').textContent = t('drafts.nothing');
		return;
	}
	$('draft-button').disabled = true;
	try {
		if (!same(f, fromDraft))
			await setDrafts([...await drafts(), { ...f, saved: Date.now() }]);
		fromDraft = null;
		clearForm();
		$('send-status').textContent = t('drafts.kept');
	} catch (err) {
		$('send-status').textContent = t('drafts.cant_keep', { why: err.message });
	} finally {
		$('draft-button').disabled = stepping;
	}
	showDrafts();
};

// The form filled with a draft. What the form held goes to the drafts
// first, unless it is empty or a draft as it was, so nothing is lost.
async function openDraft(d) {
	const f = formDraft();
	if (!blank(f) && !same(f, fromDraft))
		await setDrafts([...await drafts(), { ...f, saved: Date.now() }]);
	const file = (x) => {
		const now = { bytes: fromBase64(x.bytes), type: x.type, name: x.name };
		const original = x.original ? { bytes: fromBase64(x.original.bytes), type: x.original.type, name: x.original.name } : now;
		return { ...now, original, budget: x.budget, voice: x.voice === true ? 1 : x.voice, seconds: x.seconds, texts: x.texts };
	};
	clearForm();
	if ([...$('signer').options].some((o) => o.value === d.signer))
		$('signer').value = d.signer;
	$('include-call').checked = d.include.call;
	$('include-name').checked = d.include.name;
	$('include-avatar').checked = d.include.avatar;
	// a draft's fix goes along again, without asking for a new one
	if (d.position) {
		++fixing;
		fix = d.position;
		$('include-position').checked = true;
		showFix();
	}
	$('to-kind').value = d.toKind;
	setTo();
	$('to-value').value = d.toValue;
	$('subject').value = d.subject;
	$('text').value = d.text;
	attachments = d.files.map(file);
	showAttachments();
	replyTo = d.parent && fromHex(d.parent);
	setKind(d.kind);
	fromDraft = formDraft();
	$('send-status').textContent = t('drafts.opened', { when: view.when(d.saved) });
	showDrafts();
	$('send').scrollIntoView({ block: 'start' });
}

// one line per draft: what it is, its text's start and when it was kept
const shortWhen = (ms) => new Date(ms).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let showingDrafts = 0;
async function showDrafts() {
	if (!store)
		return;
	const mine = ++showingDrafts;
	const list = await drafts();
	if (mine !== showingDrafts)
		return;
	$('drafts-head').hidden = !list.length;
	$('drafts').replaceChildren(...list.map((d) => {
		const what = d.kind === 'topic' ? (d.subject.trim() || t('drafts.no_subject')) : t('compose.reply');
		const start = d.text.trim().replace(/\s+/g, ' ');
		const files = d.files.length ? `${t('drafts.files', { n: d.files.length })} · ` : '';
		const open = view.el('button.draft-line', typedText('strong', what), start ? typedText('span', start) : '', view.el('span.dim', `${files}${shortWhen(d.saved)}`));
		open.onclick = () => openDraft(d);
		const remove = view.el('button.small.remove', t('app.remove'));
		remove.onclick = async () => {
			await setDrafts((await drafts()).filter((x) => x.saved !== d.saved));
			showDrafts();
		};
		for (const b of [open, remove])
			b.disabled = stepping;
		return view.el('div.draft', open, remove);
	}));
}
showDrafts();

// which version runs, from its files, once the app has settled: they come
// through the service worker, the network's when online, so mostly small
// "unchanged" answers, the offline copy otherwise
setTimeout(async () => {
	try {
		$('version').textContent = t('station.version', { version: await running() });
	} catch (err) {
		$('version').textContent = t('station.version_unknown', { why: err.message });
	}
}, 3000);

await fillOwn();
await trustOwn();
await fillKeys();
showRecording();
await showRelay();
showTopics();
$('topic-auto').checked = autoOn();
$('topic-auto-minutes').value = String(autoMinutes());
autoRepeat();
setInterval(autoRepeat, 5000);
$('one-at-a-time').checked = oneAtATime();
$('outbox-one-at-a-time').checked = oneAtATime();
$('parked-one-at-a-time').checked = oneAtATime();
setKind('topic');
// the text encoders are built on first use, which takes a moment: build
// them while nothing else happens, not on the first post's estimate
setTimeout(() => smallestText('Rattlechan'), 3000);

const startTab = recall('tab');
showTab(['inbox', 'boards', 'send', 'outbox', 'station'].includes(startTab) ? startTab : 'inbox');
