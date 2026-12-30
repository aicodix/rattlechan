// What a station does with a received frame, without the audio and the
// page: parse it, reassemble Fragments, learn about keys, keep it in the
// store in the right tier, and replay the stored frames at startup. The
// GUI shows the entries this returns.
//
// Malformed frames are dropped, as SPEC.md asks: they get an entry with
// the error, for the log, but are never stored.
//
// Trust (SPEC.md, Client policy): the user trusts keys by hand; the list
// is data/trust.json. A frame is precious when it holds a post or an
// Avatar under a verified signature of a trusted key, directly or in the
// payload its Fragments reassemble to, and the station's own frames (by
// their BLAKE2s hash in data/own.json); everything else is logged. A key's
// call sign, name and avatar are learned from its verified signed posts
// and Avatars, newest arrival first, and only shown once it is trusted.
//
// Revocations (SPEC.md, Client policy): a verified Signed(key, Revoke) of a
// trusted key is kept forever in revocations/, from the arrival of its
// frame, also when the station sent it itself. Revocations of other keys
// stay ordinary frames and take effect, with that arrival, once the user
// trusts the key. A retired key's posts that arrived after are marked; a
// compromised key loses trust, name and avatar on all its posts, and its
// frames arriving after the revocation are no longer precious.

import { parse, walk, payload, MalformedError, T } from './records.js';
import { Reassembler, blockHeader, setKey, randomIndices } from './hydra.js';
import { blake2s } from './blake2s.js';

export const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');

// What a parsed payload says about keys, counting only what is under
// verified signatures:
//   postKeys    every key whose verified signature covers a post
//   avatarKeys  every key an Avatar is for (the innermost signer)
//   avatars     [{ key, bytes }], learned  [{ key, callSign, name }]
//   revocations [{ key, reason, bytes }], each a Signed(key, Revoke) of 99
//               bytes, cut from payload when given
export function facts(nodes, payload = null) {
	const out = { postKeys: new Set(), avatarKeys: new Set(), avatars: [], learned: [], revocations: [] };
	const keysOf = (path) => {
		if (path.some((p) => p.dropped || (p.type === T.SIGNED && p.verified !== true)))
			return null;
		return path.filter((p) => p.type === T.SIGNED).map((p) => p.key);
	};
	const avatar = (node, keys) => {
		// outside the limits an avatar is ignored
		if (!keys.length || node.ignored)
			return;
		const key = hex(keys[keys.length - 1]);
		out.avatarKeys.add(key);
		out.avatars.push({ key, bytes: node.body });
	};
	for (const [node, path] of walk(nodes)) {
		const keys = keysOf(path);
		if (!keys || node.dropped)
			continue;
		if (node.type === T.AVATAR) {
			avatar(node, keys);
		} else if (node.type === T.REVOKE_RETIRED || node.type === T.REVOKE_COMPROMISED) {
			const signed = path[path.length - 1];
			if (node.effective && signed && signed.end - signed.offset === 99)
				out.revocations.push({ key: hex(signed.key), reason: node.reason, bytes: payload && payload.slice(signed.offset, signed.end) });
		} else if (node.type === T.TOPIC || node.type === T.REPLY) {
			for (const k of keys)
				out.postKeys.add(hex(k));
			for (const part of node.parts)
				if (part.type === T.AVATAR)
					avatar(part, keys);
			if (keys.length) {
				const learned = { key: hex(keys[keys.length - 1]), callSign: null, name: null };
				for (const p of node.chain) {
					if (p.type === T.FROM_CALL)
						learned.callSign = p.handle;
					if (p.type === T.FROM_NAME)
						learned.name = p.handle;
				}
				if (learned.callSign || learned.name)
					out.learned.push(learned);
			}
		}
	}
	return out;
}

// crypto and hydra are optional: without them Signed records and
// Fragments are parsed but stay unverified, nothing is reassembled and
// nothing is precious
export async function openStation({ store, crypto = null, hydra = null }) {
	const reassembler = hydra && new Reassembler(hydra);
	const opts = {
		verify: crypto ? crypto.verify : null,
		verifyBlock: hydra ? hydra.verifyBlock : null,
	};
	const trustData = await store.getData('trust') ?? {};
	const trusted = new Set(trustData.trusted ?? []);
	const own = new Set((await store.getData('own'))?.frames ?? []);
	const saveOwn = () => store.putData('own', { frames: [...own].sort() });

	// key hex -> { retired, compromised }: the arrival of each kept
	// revocation, or null
	const revoked = new Map();
	const revokedAt = (key) => revoked.get(key) ?? { retired: null, compromised: null };
	// counts the changes, so callers can tell whether to move frames
	let changes = 0;
	const note = (key, reason, arrival) => {
		const r = { ...revokedAt(key) };
		if (r[reason] !== null && r[reason] <= arrival)
			return;
		r[reason] = arrival;
		revoked.set(key, r);
		++changes;
	};
	for (const r of await store.revocations())
		note(r.key, r.reason, r.arrival);
	// key hex -> [{ reason, bytes, arrival }]: verified revocations of
	// keys not trusted when they came, for when they are
	const unkept = new Map();
	// keep a revocation if its key is trusted, otherwise remember it
	const revocation = async (r, arrival) => {
		if (!r.bytes)
			return;
		if (trusted.has(r.key)) {
			await store.addRevocation(r.bytes, arrival);
			note(r.key, r.reason, arrival);
		} else {
			if (!unkept.has(r.key))
				unkept.set(r.key, []);
			unkept.get(r.key).push({ reason: r.reason, bytes: r.bytes, arrival });
		}
	};
	const revocations = async (e) => {
		for (const f of [e.facts, ...e.fragments.map((x) => x.facts)])
			for (const r of f?.revocations ?? [])
				await revocation(r, e.arrival);
	};
	// trusted and not compromised
	const trustedNow = (key) => trusted.has(key) && revokedAt(key).compromised === null;

	// key hex -> { key, callSign, name, avatar, avatarFrame, arrival }
	const keys = new Map();
	// frame name -> entry; fragment set -> { names, facts of its payload }
	const frames = new Map();
	const sets = new Map();
	let all = [];

	const keyOf = (k) => {
		if (!keys.has(k))
			keys.set(k, { key: k, callSign: null, name: null, avatar: null, avatarFrame: null, avatarArrival: -1 });
		return keys.get(k);
	};

	// { nodes, used } for a payload, or { error, offset }; used is where the
	// records end and the zero padding starts
	const analyze = (bytes, reassembled = false) => {
		try {
			const nodes = parse(bytes, { ...opts, reassembled });
			return { nodes, used: nodes.length ? nodes[nodes.length - 1].end : 0 };
		} catch (e) {
			if (!(e instanceof MalformedError))
				throw e;
			return { error: e.message, offset: e.offset ?? null };
		}
	};

	// hand the frame's verified Fragments to the reassembler, as they
	// arrived; returns what became of each set and the payloads decoded
	// from them, parsed; with only, a Set of set keys, just those sets
	const reassemble = (nodes, arrival, only = null) => {
		const out = [];
		if (!reassembler)
			return out;
		for (const [node] of walk(nodes)) {
			if (node.type !== T.FRAGMENT || node.verified !== true)
				continue;
			if (only && !only.has(setKey(node.block)))
				continue;
			const r = reassembler.add(node.block, arrival);
			if (!r)
				continue;
			if (r.payload) {
				const a = analyze(r.payload, true);
				out.push({ key: r.key, size: r.payload.length, ...a, facts: a.nodes ? facts(a.nodes, r.payload) : null });
			} else {
				out.push(r);
			}
		}
		return out;
	};

	const learn = (e) => {
		for (const f of [e.facts, ...e.fragments.map((f) => f.facts)].filter(Boolean)) {
			for (const l of f.learned) {
				const k = keyOf(l.key);
				if (l.callSign)
					k.callSign = l.callSign;
				if (l.name)
					k.name = l.name;
			}
			for (const a of f.avatars) {
				const k = keyOf(a.key);
				if (e.arrival >= k.avatarArrival) {
					k.avatar = a.bytes;
					k.avatarArrival = e.arrival;
					// a reassembled avatar lives in several frames; the
					// last one is renewed
					k.avatarFrame = e.name;
				}
			}
		}
	};

	// remember a stored frame and the fragment sets it belongs to
	const register = (e) => {
		if (!e.name)
			return;
		frames.set(e.name, e);
		for (const f of e.fragments) {
			if (!sets.has(f.key))
				sets.set(f.key, { names: new Set(), facts: null });
			const s = sets.get(f.key);
			s.names.add(e.name);
			if (f.facts)
				s.facts = f.facts;
		}
	};

	// the keys that make a frame precious, its sets' payloads included
	const keysIn = (e) => {
		const out = new Set();
		const add = (f) => {
			if (f) {
				f.postKeys.forEach((k) => out.add(k));
				f.avatarKeys.forEach((k) => out.add(k));
			}
		};
		add(e.facts);
		for (const s of sets.values())
			if (s.names.has(e.name))
				add(s.facts);
		return out;
	};
	// a compromised key no longer vouches for frames arriving after
	const vouches = (k, arrival) => {
		const c = revokedAt(k).compromised;
		return trusted.has(k) && (c === null || arrival < c);
	};
	const precious = (e) => own.has(e.hash) || [...keysIn(e)].some((k) => vouches(k, e.arrival));

	const rename = (e, name) => {
		frames.delete(e.name);
		for (const s of sets.values())
			if (s.names.delete(e.name))
				s.names.add(name);
		for (const k of keys.values())
			if (k.avatarFrame === e.name)
				k.avatarFrame = name;
		e.name = name;
		frames.set(name, e);
	};

	// move every frame to the tier it belongs in; returns how many moved
	const retier = async () => {
		let moved = 0;
		for (const e of [...frames.values()]) {
			const want = precious(e) ? 'precious' : 'logged';
			if (e.tier === want)
				continue;
			const ok = await (want === 'precious' ? store.promote(e.name) : store.demote(e.name));
			++moved;
			e.tier = ok ? want : null;
			if (!ok)
				frames.delete(e.name);
		}
		// the target tier may have evicted others
		const left = new Set((await store.frames()).map((f) => f.name));
		for (const [name, e] of frames)
			if (!left.has(name)) {
				e.tier = null;
				frames.delete(name);
			}
		return moved;
	};

	const entry = (bytes, meta) => {
		const a = analyze(bytes);
		const hash = hex(blake2s(bytes));
		return {
			...meta,
			hash,
			sent: own.has(hash),
			size: bytes.length,
			...a,
			facts: a.nodes ? facts(a.nodes, bytes) : null,
			fragments: a.nodes ? reassemble(a.nodes, meta.arrival) : [],
		};
	};

	// A frame just received: { arrival, callSign, mode } as the preamble
	// said, plus whatever else the caller wants in the entry (snr,
	// bitFlips). Returns the entry; name is null if it wasn't stored.
	const receive = async (bytes, { arrival = Date.now(), callSign = null, mode = null, ...extra } = {}) => {
		const e = entry(bytes, { ...extra, arrival, callSign, mode, name: null, tier: null });
		all.push(e);
		if (e.error)
			return e;
		// each new post renews the frame of its key's current avatar
		for (const k of e.facts.postKeys) {
			const info = keys.get(k);
			if (info?.avatarFrame && frames.has(info.avatarFrame)) {
				const fresh = await store.touch(info.avatarFrame);
				if (fresh)
					rename(frames.get(info.avatarFrame), fresh);
			}
		}
		const tier = precious({ ...e, name: null }) ? 'precious' : 'logged';
		e.name = await store.addFrame(bytes, { tier, arrival, callSign, mode });
		e.tier = e.name && tier;
		register(e);
		learn(e);
		const before = changes;
		await revocations(e);
		// a reassembled payload may lift the frames of its set, a
		// revocation drop a key's
		if (e.fragments.some((f) => f.facts) || changes !== before)
			await retier();
		return e;
	};

	// A frame this station sent: stored as sent, in the precious tier, and
	// marked as its own so it stays there. Returns the entry.
	const sent = async (bytes, { arrival = Date.now(), callSign = null, mode = null } = {}) => {
		const e = entry(bytes, { arrival, callSign, mode, name: null, tier: null });
		all.push(e);
		if (e.error)
			return e;
		own.add(e.hash);
		e.sent = true;
		await saveOwn();
		e.name = await store.addFrame(bytes, { tier: 'precious', arrival, callSign, mode });
		e.tier = e.name && 'precious';
		register(e);
		learn(e);
		await revocations(e);
		await retier();
		return e;
	};

	// The entries of all stored frames, oldest arrival first, reassembling
	// and learning as they come; frames are then moved to the tier the
	// current trust list puts them in (it may come from an import)
	const replay = async () => {
		for (const f of await store.frames()) {
			const bytes = await store.readFrame(f.name);
			if (!bytes)
				continue;
			const e = entry(bytes, { name: f.name, tier: f.tier, arrival: f.arrival, callSign: f.callSign, mode: f.mode });
			all.push(e);
			register(e);
			learn(e);
			await revocations(e);
		}
		await retier();
		// forget own frames that were evicted
		const kept = new Set(all.map((e) => e.hash));
		if ([...own].some((h) => !kept.has(h))) {
			for (const h of [...own])
				if (!kept.has(h))
					own.delete(h);
			await saveOwn();
		}
		return all;
	};

	// Delete the frames of a list of entries, from the store and from what
	// the station learned: the sets their Fragments belong to are put
	// together again from the blocks left, and the keys' call signs, names
	// and avatars come from the entries left. Kept revocations stay.
	// entries() is a new array after. Returns how many were there.
	const remove = async (list) => {
		const gone = new Set(all.filter((e) => list.includes(e)));
		if (!gone.size)
			return 0;
		const cut = new Set();
		for (const e of gone) {
			if (e.name)
				await store.removeFrame(e.name);
			frames.delete(e.name);
			for (const f of e.fragments)
				cut.add(f.key);
		}
		all = all.filter((e) => !gone.has(e));
		for (const key of cut) {
			reassembler.forget(key);
			sets.delete(key);
		}
		for (const x of all)
			if (x.fragments.some((f) => cut.has(f.key))) {
				x.fragments = [...x.fragments.filter((f) => !cut.has(f.key)), ...reassemble(x.nodes, x.arrival, cut)];
				if (frames.has(x.name))
					register(x);
			}
		keys.clear();
		all.forEach(learn);
		const left = new Set(all.map((e) => e.hash));
		const forgotten = [...gone].filter((e) => !left.has(e.hash) && own.delete(e.hash));
		if (forgotten.length)
			await saveOwn();
		// what they said of keys not trusted yet is forgotten with them
		unkept.clear();
		for (const x of all)
			await revocations(x);
		await retier();
		return gone.size;
	};

	// Trust or stop trusting a key (hex); moves its frames. Returns how
	// many frames moved.
	const setTrust = async (key, on) => {
		if (on)
			trusted.add(key);
		else
			trusted.delete(key);
		const now = await store.getData('trust') ?? {};
		await store.putData('trust', { ...now, trusted: [...trusted].sort() });
		// revocations seen before take effect now, from when they came
		if (on)
			for (const r of unkept.get(key) ?? [])
				await revocation({ key, ...r }, r.arrival);
		unkept.delete(key);
		return retier();
	};

	// What the station knows about a key (hex). trusted is false once it is
	// compromised; revoked has the arrival of each kept revocation, and
	// unkept the reasons of verified revocations seen while it wasn't
	// trusted.
	const keyInfo = (key) => ({
		...(keys.get(key) ?? { key, callSign: null, name: null, avatar: null }),
		trusted: trustedNow(key),
		revoked: revokedAt(key),
		unkept: [...new Set((unkept.get(key) ?? []).map((r) => r.reason))],
	});

	// The kept revocations to repeat (SPEC.md, Revocations: relays repeat
	// the kept ones now and then), the one sent longest ago or never first:
	// [{ key, reason, bytes, arrival, sent }]. A key's retired one is left
	// out once its compromised one is kept, which overrides it.
	// data/relayed.json is read and written one call at a time, so a read
	// never sees half a write
	let relayQueue = Promise.resolve();
	const serial = (fn) => (...args) => {
		const run = relayQueue.then(() => fn(...args));
		relayQueue = run.catch(() => {});
		return run;
	};
	const relayable = serial(async () => {
		const sent = (await store.getData('relayed'))?.sent ?? {};
		const list = await store.revocations();
		const compromised = new Set(list.filter((r) => r.reason === 'compromised').map((r) => r.key));
		const out = [];
		for (const r of list) {
			if (r.reason === 'retired' && compromised.has(r.key))
				continue;
			const bytes = await store.readRevocation(r.name);
			if (bytes)
				out.push({ key: r.key, reason: r.reason, bytes, arrival: r.arrival, sent: sent[`${r.key}_${r.reason}`] ?? 0 });
		}
		return out.sort((a, b) => a.sent - b.sent || a.arrival - b.arrival);
	});
	// remember that these went out at time, in data/relayed.json
	const relayed = serial(async (list, time = Date.now()) => {
		const data = await store.getData('relayed') ?? {};
		const sent = { ...(data.sent ?? {}) };
		for (const r of list)
			sent[`${r.key}_${r.reason}`] = time;
		await store.putData('relayed', { ...data, sent });
	});
	// whether transmissions fill their spare room with kept revocations,
	// on unless turned off
	const relayFill = serial(async () => (await store.getData('relayed'))?.fill !== false);
	const setRelayFill = serial(async (on) => {
		const data = await store.getData('relayed') ?? {};
		await store.putData('relayed', { ...data, fill: !!on });
	});
	// Board Topics repeated for stations that missed them (SPEC.md, Client
	// policy): when each last went out, by post ID (hex), and whether
	// transmissions fill their spare room with them, on unless turned off.
	// A time older than 30 days is forgotten, as such a Topic is no longer
	// repeated anyway.
	const topicsSent = serial(async () => (await store.getData('relayed'))?.topics ?? {});
	const topicsRelayed = serial(async (ids, time = Date.now()) => {
		const data = await store.getData('relayed') ?? {};
		const topics = Object.fromEntries(Object.entries(data.topics ?? {}).filter(([, t]) => t >= time - 30 * 86400000));
		for (const id of ids)
			topics[id] = time;
		await store.putData('relayed', { ...data, topics });
	});
	const topicFill = serial(async () => (await store.getData('relayed'))?.topicFill !== false);
	const setTopicFill = serial(async (on) => {
		const data = await store.getData('relayed') ?? {};
		await store.putData('relayed', { ...data, topicFill: !!on });
	});

	// New blocks of a decoded set, to send it again or on (SPEC.md,
	// Fragments: relays decode, rebuild the tree and send blocks only if
	// the rebuilt root matches): count blocks at random indices this
	// station holds none of, each a frame of its own, so a station still
	// short of blocks completes the set with any of them. Returns { frames,
	// K, N, held } (held: the blocks this station has), or null if the set
	// isn't decoded, its blocks are no longer all kept or the root differs.
	// The blocks are made at once: the next decode replaces HYDRA's tree.
	const resend = async (key, count) => {
		const s = sets.get(key);
		if (!hydra || !s?.facts)
			return null;
		const blocks = new Map();
		for (const name of s.names) {
			const bytes = await store.readFrame(name).catch(() => null);
			const a = bytes && analyze(bytes);
			if (!a?.nodes)
				continue;
			for (const [node] of walk(a.nodes))
				if (node.type === T.FRAGMENT && node.verified === true && setKey(node.block) === key)
					blocks.set(blockHeader(node.block).index, node.block);
		}
		const list = [...blocks.values()];
		const head = list.length ? blockHeader(list[0]) : null;
		if (!head || list.length < head.K || !hydra.decode(list.slice(0, head.K)))
			return null;
		const enc = hydra.regenerate();
		if (!enc)
			return null;
		const indices = randomIndices(enc.N, count, new Set(blocks.keys()));
		return { frames: indices.map((i) => payload([enc.fragment(i)])), K: enc.K, N: enc.N, held: blocks.size };
	};

	// The frames of a list of entries to send again, oldest first, without
	// their zero padding: as they came, but for their Fragments, each of
	// which becomes a new block of its set, as resend() makes them. Left out
	// are entries without a kept frame, a frame the same as one before, and
	// Fragments of a set that can't be sent on, with their frame if nothing
	// else is in it. With dry, only to size them, the Fragments stay the
	// old ones, of the same length, and nothing is decoded.
	const again = async (list, { dry = false } = {}) => {
		const kept = [];
		// fragment set -> how many new blocks it takes
		const counts = new Map();
		const seenBytes = new Set();
		for (const e of all.filter((x) => list.includes(x))) {
			const bytes = e.name && e.used ? await store.readFrame(e.name) : null;
			if (!bytes)
				continue;
			const data = bytes.subarray(0, e.used);
			const same = hex(blake2s(data));
			if (seenBytes.has(same))
				continue;
			seenBytes.add(same);
			const fragments = [...walk(e.nodes)].filter(([n]) => n.type === T.FRAGMENT)
				.map(([n, path]) => ({ start: n.offset, end: n.end, key: n.verified === true ? setKey(n.block) : null, nested: path.length > 0 }));
			for (const f of fragments)
				if (sets.get(f.key)?.facts)
					counts.set(f.key, (counts.get(f.key) ?? 0) + 1);
			kept.push({ data, fragments });
		}
		const blocks = new Map();
		if (!dry)
			for (const [key, count] of counts)
				blocks.set(key, (await resend(key, count))?.frames ?? []);
		const out = [];
		for (const { data, fragments } of kept) {
			const parts = [];
			let pos = 0, whole = true;
			for (const f of fragments) {
				const record = !counts.has(f.key) ? null : dry ? data.subarray(f.start, f.end) : blocks.get(f.key).shift();
				// one inside a Bundle can't be cut out of it
				if (!record && f.nested)
					whole = false;
				parts.push(data.subarray(pos, f.start), record ?? new Uint8Array(0));
				pos = f.end;
			}
			const frame = payload([...parts, data.subarray(pos)]);
			if (whole && frame.length)
				out.push(frame);
		}
		return out;
	};

	// sets of Fragments still waiting for blocks
	const waiting = () => reassembler ? reassembler.missing() : [];

	// every key that signed a post the station holds, newest first
	const seen = () => {
		const out = [];
		for (const e of [...all].reverse())
			for (const f of [e.facts, ...e.fragments.map((x) => x.facts)])
				for (const k of f?.postKeys ?? [])
					if (!out.includes(k))
						out.push(k);
		return out.map(keyInfo);
	};

	return { analyze, receive, sent, remove, replay, waiting, resend, again, entries: () => all, keyInfo, seen, setTrust, isTrusted: (k) => trusted.has(k), relayable, relayed, relayFill, setRelayFill, topicsSent, topicsRelayed, topicFill, setTopicFill };
}
