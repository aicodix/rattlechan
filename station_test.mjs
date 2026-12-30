// Tests for station.js. Run with: node station_test.mjs
// Frames go through the station into a store in memory: parsing, signature
// checks, dropping malformed frames, reassembling Fragments and replaying.

import { readFile } from 'node:fs/promises';
import { openStation } from './station.js';
import { memoryBackend, openStore } from './storage.js';
import { loadCrypto } from './crypto.js';
import { loadHydra } from './hydra.js';
import * as R from './records.js';

const hex = (a) => a && Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

const file = (name) => readFile(new URL(`./${name}`, import.meta.url));
const C = await loadCrypto(await file('crypto.wasm'));
const H = await loadHydra(await file('hydra.wasm'));

let clock = 1763380000000;
const store = await openStore(memoryBackend(), { now: () => clock });
const S = await openStation({ store, crypto: C, hydra: H });

// ------------------------------------------------------------ receiving

const key = C.newPrivateKey();
const post = R.topic(1763380000, 'On the air', R.textUTF8('Hello from Rattlechan'));
const frame = R.payload([C.signRecords(key, R.fromCall('DL1ABC'), post)], 200);

let e = await S.receive(frame, { arrival: clock, callSign: 'DL1ABC', mode: 42, snr: 20 });
check('parsed', e.error, undefined);
check('stored', e.name !== null && e.tier, 'logged');
check('extra fields stay', e.snr, 20);
check('size is the whole frame', e.size, 200);
check('used ends before the padding', e.used, 96 + 2 + 7 + post.length);
check('signature verified', e.nodes[0].verified, true);
check('the post inside', R.decodeText(e.nodes[0].children[0].text), 'Hello from Rattlechan');
check('no fragments', e.fragments.length, 0);
check('stored as received', hex(await store.readFrame(e.name)), hex(frame));

// a bad signature usually means corruption: the frame is dropped
const forged = frame.slice();
forged[60] ^= 1;
e = await S.receive(forged, { callSign: 'DL1ABC' });
check('forged: dropped', e.error, 'bad signature at offset 0');
check('forged: not stored', e.name, null);

// malformed frames are dropped and never stored
const before = (await store.frames()).length;
e = await S.receive(Uint8Array.of(0xFF, 1, 2, 3, 4, 5, 6, 7));
check('malformed: error', typeof e.error, 'string');
check('malformed: not stored', e.name, null);
check('malformed: store unchanged', (await store.frames()).length, before);

// a station without CRYPTO leaves signatures unverified
{
	const plain = await openStation({ store: await openStore(memoryBackend()) });
	const p = await plain.receive(frame);
	check('without crypto: unverified', p.nodes[0].verified, null);
}

// ----------------------------------------------------------- fragments

const long = R.payload([C.signRecords(key, R.topic(1763380100, 'A long one', R.textUTF8('x'.repeat(2000))))]);
const enc = H.encode(long, { budget: 300 });
check('needs several blocks', enc.K > 2, true);
const blocks = Array.from({ length: enc.K + 1 }, (_, i) => enc.fragment(i));
let last;
for (let i = 0; i < enc.K; ++i) {
	clock += 1000;
	last = await S.receive(R.payload([blocks[i]]), { callSign: 'DL1ABC' });
	if (i === 0)
		check('first block: waiting', last.fragments[0].have, 1);
	if (i === 0)
		check('waiting sets', S.waiting().length, 1);
}
const done = last.fragments[0];
check('last block: reassembled', done.used, long.length);
check('reassembled: padded to whole blocks', done.size >= long.length, true);
check('reassembled: verified', done.nodes[0].verified, true);
check('reassembled: the post', R.decodeText(done.nodes[0].children[0].subject), 'A long one');
check('nothing waiting', S.waiting().length, 0);

// a set that waited more than a week starts over
{
	const S7 = await openStation({ store: await openStore(memoryBackend()), crypto: C, hydra: H });
	const t = 1763380000000, week = 7 * 24 * 3600 * 1000;
	for (let i = 0; i < enc.K - 1; ++i)
		await S7.receive(R.payload([blocks[i]]), { arrival: t + i });
	const late = await S7.receive(R.payload([blocks[enc.K - 1]]), { arrival: t + week + 1 });
	check('after a week: a new set, not reassembled', [late.fragments[0].have, !!late.fragments[0].nodes].join(), '1,false');
}

// a corrupted block fails verify_block and drops its frame
const bad = R.payload([blocks[enc.K]]);
bad[bad.length - 1] ^= 1;
check('bad block dropped', typeof (await S.receive(bad)).error, 'string');

// sending a decoded set again: new blocks of the same root at indices the
// station holds none of, any of which completes a set short of blocks
{
	const SR = await openStation({ store: await openStore(memoryBackend()), crypto: C, hydra: H });
	let setKey;
	for (let i = 0; i < enc.K; ++i)
		setKey = (await SR.receive(R.payload([blocks[i]]))).fragments[0].key;
	check('resend: an unknown set', await SR.resend('0:0:00', 2), null);
	const r = await SR.resend(setKey, 5);
	check('resend: K, N and the blocks held', [r.K, r.N, r.held].join(), [enc.K, enc.N, enc.K].join());
	check('resend: as many frames as asked', r.frames.length, 5);
	const made = r.frames.map((f) => R.parse(f, { verifyBlock: H.verifyBlock })[0]);
	check('resend: valid blocks', made.every((n) => n.type === R.T.FRAGMENT && n.verified === true), true);
	check('resend: the same root', made.every((n) => hex(n.root) === hex(R.parse(R.payload([blocks[0]]), { verifyBlock: H.verifyBlock })[0].root)), true);
	const indices = made.map((n) => n.index);
	check('resend: new indices, each once', indices.every((i) => i >= enc.K) && new Set(indices).size === indices.length, true);
	const SQ = await openStation({ store: await openStore(memoryBackend()), crypto: C, hydra: H });
	let got;
	for (const f of [...blocks.slice(0, enc.K - 2).map((b) => R.payload([b])), ...r.frames.slice(0, 2)])
		got = (await SQ.receive(f)).fragments[0];
	check('resend: completes a set short of blocks', got.used, long.length);
	await SR.sent(r.frames[0]);
	check('resend: blocks sent count as held', (await SR.resend(setKey, 1)).held, enc.K + 1);
}

// ------------------------------------------------------------ replaying

{
	const again = await openStation({ store, crypto: C, hydra: H });
	const all = await again.replay();
	check('replay: every stored frame', all.length, (await store.frames()).length);
	check('replay: oldest first', all.every((x, i) => !i || all[i - 1].arrival <= x.arrival), true);
	check('replay: preamble kept', all[0].callSign, 'DL1ABC');
	check('replay: mode kept', all[0].mode, 42);
	const rebuilt = all.flatMap((x) => x.fragments).filter((f) => f.nodes);
	check('replay: reassembles again', rebuilt.length === 1 && rebuilt[0].used, long.length);
}

// --------------------------------------------------------------- trust

{
	clock += 60000;
	const st = await openStore(memoryBackend(), { now: () => clock });
	const T1 = await openStation({ store: st, crypto: C, hydra: H });
	const anna = C.newPrivateKey(), annaKey = hex(C.fingerprint(anna));
	const other = C.newPrivateKey();
	const pic = new Uint8Array(await file('examples/avatar.webp'));

	let e = await T1.receive(R.payload([C.signRecords(anna, R.fromCall('DL1ABC'), R.fromName(R.textUTF8('Anna')), post)]));
	check('untrusted: logged', e.tier, 'logged');
	check('learned call sign', T1.keyInfo(annaKey).callSign, 'DL1ABC');
	check('learned name', R.decodeText(T1.keyInfo(annaKey).name), 'Anna');
	check('not trusted yet', T1.keyInfo(annaKey).trusted, false);
	const avatarFrame = await T1.receive(R.payload([C.signRecords(anna, R.avatar(pic))]));
	check('learned avatar', hex(T1.keyInfo(annaKey).avatar), hex(pic));
	// outside the limits an avatar is ignored: not learned, not precious
	const wide = new Uint8Array(await file('examples/pictures/wide.png'));
	const ignored = await T1.receive(R.payload([C.signRecords(anna, R.avatar(wide))]));
	check('ignored avatar: kept as a frame', ignored.error === undefined && ignored.tier, 'logged');
	check('ignored avatar: not learned', hex(T1.keyInfo(annaKey).avatar), hex(pic));
	check('ignored avatar: no avatar key', ignored.facts.avatarKeys.size, 0);
	await st.removeFrame(ignored.name);
	await T1.receive(R.payload([C.signRecords(other, post)]));
	const unsigned = await T1.receive(R.payload([R.fromCall('DL1ABC'), R.textUTF8('bare')]));
	// a forged signature teaches nothing
	const lie = R.payload([C.signRecords(anna, R.fromCall('EVIL'), post)]);
	lie[60] ^= 1;
	await T1.receive(lie);
	check('forged: nothing learned', T1.keyInfo(annaKey).callSign, 'DL1ABC');
	// a key that only replies says who it is too
	const bob = C.newPrivateKey(), bobKey = hex(C.fingerprint(bob));
	await T1.receive(R.payload([C.signRecords(bob, R.fromCall('PA3XYZ'), R.fromName(R.textUTF8('Jan')), R.reply(1763380100, new Uint8Array(32), R.textUTF8('hi')))]));
	check('learned from a Reply: call sign', T1.keyInfo(bobKey).callSign, 'PA3XYZ');
	check('learned from a Reply: name', R.decodeText(T1.keyInfo(bobKey).name), 'Jan');
	check('seen: newest first', T1.seen()[0].key, bobKey);
	check('seen: each key once', new Set(T1.seen().map((k) => k.key)).size, T1.seen().length);
	check('seen: keys of earlier posts too', T1.seen().some((k) => k.key === annaKey), true);

	check('trusting moves two frames', await T1.setTrust(annaKey, true), 2);
	check('trusted', T1.keyInfo(annaKey).trusted, true);
	check('post frame precious', e.tier, 'precious');
	check('avatar frame precious', avatarFrame.tier, 'precious');
	check('unsigned stays logged', unsigned.tier, 'logged');
	check('precious tier holds them', (await st.frames('precious')).length, 2);
	check('trust list stored', (await st.getData('trust')).trusted[0], annaKey);

	// a new post of a trusted key goes straight to precious and renews its avatar
	const before = avatarFrame.name;
	clock += 1000;
	e = await T1.receive(R.payload([C.signRecords(anna, R.reply(1763380200, new Uint8Array(32), R.textUTF8('again')))]));
	check('new post precious', e.tier, 'precious');
	check('avatar renewed', avatarFrame.name !== before && (await st.frames()).some((f) => f.name === avatarFrame.name), true);
	check('renewed avatar still known', T1.keyInfo(annaKey).avatarFrame, avatarFrame.name);

	// another station on the same store sees the trust and the tiers
	const T2 = await openStation({ store: st, crypto: C, hydra: H });
	await T2.replay();
	check('replay: trust kept', T2.isTrusted(annaKey), true);
	check('replay: learned again', T2.keyInfo(annaKey).callSign, 'DL1ABC');
	check('replay: nothing to move', await T2.setTrust(annaKey, true), 0);

	check('distrusting moves three frames down', await T2.setTrust(annaKey, false), 3);
	check('nothing precious left', (await st.frames('precious')).length, 0);
	check('trust list empty', (await st.getData('trust')).trusted.length, 0);

	// fragments move up together once their payload turns out precious
	await T2.setTrust(annaKey, true);
	const big = R.payload([C.signRecords(anna, R.topic(1763380300, 'Long', R.textUTF8('y'.repeat(1500))))]);
	const enc2 = H.encode(big, { budget: 300 });
	const frags = Array.from({ length: enc2.K }, (_, i) => enc2.fragment(i));
	const got = [];
	for (const f of frags)
		got.push(await T2.receive(R.payload([f])));
	check('fragments: first ones waited in logged', got.length > 1 && (await st.frames('precious')).length >= 3 + got.length, true);
	check('fragments: all precious now', got.every((g) => g.tier === 'precious'), true);

	// an import that brings a trust list: replay puts frames where it says
	const st2 = await openStore(memoryBackend());
	for (const f of await st.frames())
		await st2.backend.write(`logged/${f.name}`, await st.readFrame(f.name));
	await st2.putData('trust', { trusted: [annaKey] });
	await st2.reload();
	const T3 = await openStation({ store: st2, crypto: C, hydra: H });
	await T3.replay();
	check('import: precious after replay', (await st2.frames('precious')).length, (await st.frames('precious')).length);
}

// ----------------------------------------------------------- own frames

{
	const st = await openStore(memoryBackend(), { now: () => ++clock });
	const S1 = await openStation({ store: st, crypto: C, hydra: H });
	const mine = R.payload([R.fromCall('DL1ABC'), R.textUTF8('my own')]);
	const e = await S1.sent(mine, { callSign: 'DL1ABC', mode: 64 });
	check('sent: precious', e.tier, 'precious');
	check('sent: marked', e.sent, true);
	check('sent: own list stored', (await st.getData('own')).frames[0], e.hash);
	const other = await S1.receive(R.payload([R.textUTF8('not mine')]));
	check('received: not marked', other.sent, false);
	check('received: logged', other.tier, 'logged');
	const S2 = await openStation({ store: st, crypto: C, hydra: H });
	const again = await S2.replay();
	check('replay: own frame stays precious', again.find((x) => x.sent)?.tier, 'precious');
	check('replay: one own frame', again.filter((x) => x.sent).length, 1);
	await st.removeFrame(e.name);
	const S3 = await openStation({ store: st, crypto: C, hydra: H });
	await S3.replay();
	check('replay: evicted own frames are forgotten', (await st.getData('own')).frames.length, 0);
}

// ------------------------------------------------------ deleting frames

{
	const st = await openStore(memoryBackend());
	const S1 = await openStation({ store: st, crypto: C, hydra: H });
	const k = C.newPrivateKey(), id = hex(C.fingerprint(k));
	const said = (call, t) => R.payload([C.signRecords(k, R.fromCall(call), R.topic(1763380000, t, R.textUTF8(t)))]);
	await S1.setTrust(id, true);
	const one = await S1.receive(said('DL1ABC', 'one'), { arrival: 1000 });
	const two = await S1.receive(said('DL2ABC', 'two'), { arrival: 2000 });
	const list = S1.entries();
	check('remove: there', await S1.remove([two]), 1);
	check('remove: gone from the store', (await st.frames()).map((f) => f.name).join(), one.name);
	check('remove: gone from the entries', S1.entries().length === 1 && S1.entries()[0] === one, true);
	check('remove: a new array, for caches', S1.entries() !== list, true);
	check('remove: call sign from what is left', S1.keyInfo(id).callSign, 'DL1ABC');
	check('remove: twice does nothing', await S1.remove([two]), 0);
	const bad = await S1.receive(Uint8Array.of(0xFF, 1, 2, 3));
	check('remove: a dropped frame', await S1.remove([bad]) && S1.entries().length, 1);

	// own frames are forgotten with their last copy
	const mine = await S1.sent(said('DL1ABC', 'mine'), { arrival: 3000 });
	await S1.remove([mine]);
	check('remove: own frame forgotten', (await st.getData('own')).frames.length, 0);

	// Fragments: a set short of blocks waits again, one with enough left
	// is put together from those
	const enc = H.encode(R.payload([C.signRecords(k, R.topic(1763380200, 'Long', R.textUTF8('y'.repeat(2000))))]), { budget: 300 });
	const now = Date.now(), parts = [];
	for (let i = 0; i < enc.K + 1; ++i)
		parts.push(R.payload([enc.fragment(i)]));
	const got = [];
	for (const [i, p] of parts.entries())
		got.push(await S1.receive(p, { arrival: now + i }));
	const whole = () => S1.entries().filter((x) => x.fragments.some((f) => f.nodes)).length;
	check('remove: set decoded', whole(), 1);
	await S1.remove([got[0]]);
	check('remove: decoded from the blocks left', whole(), 1);
	check('remove: by the last one now', got[enc.K].fragments.some((f) => f.nodes), true);
	check('remove: its frames stay precious', got.slice(1).every((x) => x.tier === 'precious'), true);
	await S1.remove([got[1]]);
	check('remove: too few blocks', whole(), 0);
	check('remove: one block needed', S1.waiting().map((w) => w.needed).join(), '1');
	check('remove: its frames are logged', got.slice(2).every((x) => x.tier === 'logged'), true);
	await S1.receive(parts[0], { arrival: now + 100 });
	check('remove: decoded again once it comes', whole(), 1);

	// several at once, one of them already gone
	await S1.receive(parts[1], { arrival: now + 101 });
	const some = S1.entries().filter((x) => x.fragments.length);
	check('remove: several at once', await S1.remove([got[0], ...some]), some.length);
	check('remove: only the others left', S1.entries().length === 1 && S1.entries()[0] === one, true);
	check('remove: several gone from the store', (await st.frames()).map((f) => f.arrival).join(), '1000');
	check('remove: no set waits', S1.waiting().length, 0);

	// revocations: kept ones stay, ones of keys not trusted go
	await S1.remove([await S1.receive(R.payload([C.revocations(k).retired]), { arrival: 6000 })]);
	check('remove: kept revocation stays', S1.keyInfo(id).revoked.retired, 6000);
	const k2 = C.newPrivateKey(), id2 = hex(C.fingerprint(k2));
	const r2 = await S1.receive(R.payload([C.revocations(k2).retired]), { arrival: 7000 });
	check('remove: revocation seen', S1.keyInfo(id2).unkept.join(), 'retired');
	await S1.remove([r2]);
	check('remove: revocation forgotten', S1.keyInfo(id2).unkept.length, 0);

	const S2 = await openStation({ store: st, crypto: C, hydra: H });
	check('remove: the same after a restart', (await S2.replay()).length, S1.entries().length);
}

// -------------------------------------------------- sending frames again

{
	const st = await openStore(memoryBackend());
	const S1 = await openStation({ store: st, crypto: C, hydra: H });
	const k = C.newPrivateKey();
	const said = (t, size) => R.payload([C.signRecords(k, R.topic(1763380000, t, R.textUTF8(t)))], size);
	const two = await S1.receive(said('two', 300), { arrival: 1000 });
	const one = await S1.receive(said('one'), { arrival: 2000 });
	const twice = await S1.receive(said('two', 400), { arrival: 3000 });
	const bad = await S1.receive(Uint8Array.of(0xFF, 1, 2, 3));
	const gone = await S1.receive(said('gone'), { arrival: 4000 });
	await st.removeFrame(gone.name);
	const hexes = (list) => list.map(hex).join();
	check('again: oldest first, unpadded, each once, only kept ones', hexes(await S1.again([bad, one, gone, twice, two])), hexes([said('two'), said('one')]));
	check('again: nothing', (await S1.again([bad, gone])).length, 0);

	// Fragments: new blocks once decoded, nothing before
	const enc = H.encode(R.payload([C.signRecords(k, R.topic(1763380200, 'Long', R.textUTF8('y'.repeat(2000))))]), { budget: 300 });
	const extra = said('beside');
	const now = Date.now(), got = [];
	for (let i = 0; i < enc.K; ++i) {
		if (i === enc.K - 1) {
			check('again: a set not decoded stays', (await S1.again(got.slice(1))).length, 0);
			check('again: but not what is beside its Fragment', hexes(await S1.again(got)), hex(extra));
		}
		got.push(await S1.receive(R.payload(i ? [enc.fragment(i)] : [enc.fragment(i), extra], 1000), { arrival: now + i }));
	}
	const out = await S1.again(got.slice(0, 2));
	check('again: as many as marked', out.length, 2);
	const dry = await S1.again(got.slice(0, 2), { dry: true });
	check('again: sized alike', out.map((f) => f.length).join(), dry.map((f) => f.length).join());
	check('again: what is beside stays', hex(out[0].subarray(-extra.length)), hex(extra));
	const nodes = out.map((f) => S1.analyze(f).nodes);
	check('again: valid blocks', nodes.every((n) => n[0].verified === true), true);
	check('again: new ones, all different', new Set(nodes.map((n) => n[0].index)).size === 2 && nodes.every((n) => n[0].index >= enc.K), true);
	check('again: of the same root', nodes.every((n) => hex(n[0].root) === hex(got[0].nodes[0].root)), true);
}

// ---------------------------------------------------------- revocations

{
	const st = await openStore(memoryBackend());
	const S1 = await openStation({ store: st, crypto: C, hydra: H });
	const k = C.newPrivateKey(), id = hex(C.fingerprint(k));
	const r = C.revocations(k);
	const said = (t) => R.payload([C.signRecords(k, R.fromCall('DL1ABC'), R.topic(1763380000, t, R.textUTF8(t)))]);
	await S1.setTrust(id, true);
	const before = await S1.receive(said('before'), { arrival: 1000 });
	check('revocation: trusted post precious', before.tier, 'precious');
	check('revocation: facts', before.facts.revocations.length, 0);

	// retired: kept from its arrival, trust stays
	const ret = await S1.receive(R.payload([r.retired]), { arrival: 2000 });
	check('retired: found', ret.facts.revocations.map((x) => x.reason).join(), 'retired');
	check('retired: bytes cut from the padded payload', hex(ret.facts.revocations[0].bytes), hex(r.retired));
	check('retired: kept forever', (await st.revocations()).map((x) => `${x.reason} ${x.arrival}`).join(), 'retired 2000');
	check('retired: status', JSON.stringify(S1.keyInfo(id).revoked), '{"retired":2000,"compromised":null}');
	check('retired: still trusted', S1.keyInfo(id).trusted, true);
	const later = await S1.receive(said('later'), { arrival: 3000 });
	check('retired: later posts stay precious', later.tier, 'precious');

	// a Signed with more than the Revoke isn't a revocation
	const crowded = await S1.receive(R.payload([C.signRecords(k, R.revoke('compromised'), R.textUTF8('x'))]), { arrival: 3600 });
	check('compromised with more: nothing', crowded.facts.revocations.length, 0);
	check('still not compromised', S1.keyInfo(id).revoked.compromised, null);

	// compromised: trust gone, frames from then on logged, earlier stay
	await S1.receive(R.payload([r.compromised]), { arrival: 4000 });
	check('compromised: status', S1.keyInfo(id).revoked.compromised, 4000);
	check('compromised: not trusted', S1.keyInfo(id).trusted, false);
	check('compromised: earlier frames stay precious', [before, later].map((x) => x.tier).join(), 'precious,precious');
	const after = await S1.receive(said('after'), { arrival: 5000 });
	check('compromised: later frames logged', after.tier, 'logged');
	// the same again changes nothing
	await S1.receive(R.payload([r.compromised]), { arrival: 6000 });
	check('compromised: earliest kept', (await st.revocations()).map((x) => `${x.reason} ${x.arrival}`).join(), 'retired 2000,compromised 4000');

	// a new station on the same store knows it all
	const S2 = await openStation({ store: st, crypto: C, hydra: H });
	await S2.replay();
	check('replay: status', JSON.stringify(S2.keyInfo(id).revoked), '{"retired":2000,"compromised":4000}');
	check('replay: tiers', (await st.frames('precious')).length, 2);

	// an untrusted key's revocation is only remembered, until trusted
	const st3 = await openStore(memoryBackend());
	const S3 = await openStation({ store: st3, crypto: C, hydra: H });
	await S3.receive(said('hello'), { arrival: 1000 });
	const e3 = await S3.receive(R.payload([r.compromised]), { arrival: 2000 });
	check('untrusted: logged frame', e3.tier, 'logged');
	check('untrusted: not kept', (await st3.revocations()).length, 0);
	check('untrusted: seen', S3.keyInfo(id).unkept.join(), 'compromised');
	check('untrusted: no status', S3.keyInfo(id).revoked.compromised, null);
	await S3.setTrust(id, true);
	check('trusted later: kept with its arrival', (await st3.revocations()).map((x) => `${x.reason} ${x.arrival}`).join(), 'compromised 2000');
	check('trusted later: compromised', S3.keyInfo(id).trusted, false);
	check('trusted later: earlier post precious', (await st3.frames('precious')).length, 1);

	// own revocations count right away
	const st4 = await openStore(memoryBackend());
	const S4 = await openStation({ store: st4, crypto: C, hydra: H });
	await S4.setTrust(id, true);
	await S4.sent(R.payload([r.retired]), { arrival: 7000 });
	check('sent: retired at once', S4.keyInfo(id).revoked.retired, 7000);

	// repeating kept revocations: the one sent longest ago first, a key's
	// retired one left out once its compromised one is kept
	check('relay: on by default', await S1.relayFill(), true);
	await S1.setRelayFill(false);
	check('relay: turned off', await S1.relayFill(), false);
	const k2 = C.newPrivateKey(), id2 = hex(C.fingerprint(k2));
	await S1.setTrust(id2, true);
	await S1.receive(R.payload([C.revocations(k2).retired]), { arrival: 8000 });
	let list = await S1.relayable();
	check('relay: compromised over retired, never sent ones by arrival', list.map((r) => `${r.key === id ? 'k1' : 'k2'} ${r.reason}`).join(), 'k1 compromised,k2 retired');
	check('relay: the bytes as kept', hex(list[0].bytes), hex(r.compromised));
	await S1.relayed([list[0]], 9000);
	list = await S1.relayable();
	check('relay: the one just sent goes last', list.map((x) => `${x.key === id ? 'k1' : 'k2'} ${x.sent}`).join(), 'k2 0,k1 9000');
	// repeated board Topics: when each last went out, and the switch
	check('topics: none sent yet', Object.keys(await S1.topicsSent()).length, 0);
	await S1.topicsRelayed(['aa', 'bb'], 9000);
	await S1.topicsRelayed(['bb'], 9500);
	const sentAt = await S1.topicsSent();
	check('topics: remembered by ID', `${sentAt.aa} ${sentAt.bb}`, '9000 9500');
	check('topics: revocations untouched', (await S1.relayable()).find((x) => x.sent === 9000) !== undefined, true);
	await S1.topicsRelayed(['cc'], 9000 + 31 * 86400000);
	check('topics: old times forgotten', Object.keys(await S1.topicsSent()).join(), 'cc');
	check('topics: fill on by default', await S1.topicFill(), true);
	await S1.setTopicFill(false);
	check('topics: fill turned off', await S1.topicFill(), false);
	check('topics: revocation fill on its own', await S1.relayFill(), false);
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
