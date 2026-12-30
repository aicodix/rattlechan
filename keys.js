// The station's own signing keys, in secrets/keys.json. Each key has a
// label for the user, the From-Call and From-Name its posts carry, and
// both of its revocations, signed when the key arrives (SPEC.md, Client
// policy: printed so others can send them when the key falls silent or is
// lost). Private keys leave secrets/ only in the secrets archive, or one
// by itself when the user exports it.

import { avatarProblem, shortText, SHORT_TEXT_MAX } from './records.js';
import { smallestText } from './encodings.js';

const hex = (a) => Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));

const CALL = /^[A-Z0-9/-]{1,9}$/;

function checkFields({ label, callSign, name, avatar }) {
	const why = avatar === undefined || avatar === null ? null : avatarProblem(avatar);
	if (why)
		throw new RangeError(`stations ignore this avatar: ${why}`);
	if (label !== undefined && (typeof label !== 'string' || !label.trim()))
		throw new RangeError('a key needs a label');
	if (callSign !== undefined && callSign !== null && callSign !== '' && !CALL.test(callSign))
		throw new RangeError('a call sign is up to 9 of A-Z, 0-9, - and /');
	if (name !== undefined && name !== null && typeof name !== 'string')
		throw new RangeError('a name is text');
	if (name && !shortText(smallestText(name)))
		throw new RangeError(`a name is at most ${SHORT_TEXT_MAX} bytes, in its smallest encoding`);
}

// The key ring of a store, with crypto from loadCrypto(). Keys are plain
// objects: { key (fingerprint hex), label, callSign, name, created,
// revocations: { retired, compromised } (hex), avatar (picture bytes
// within the limits of records.js, or null) }; the avatar is kept as hex; the private key stays
// inside, reachable only through signer() and exported().
export async function openKeys(store, crypto) {
	const load = async () => (await store.getSecret('keys'))?.keys ?? [];
	const save = (keys) => store.putSecret('keys', { keys });
	const visible = (k) => ({ key: k.key, label: k.label, callSign: k.callSign, name: k.name, created: k.created, revocations: { ...k.revocations }, avatar: k.avatar ? fromHex(k.avatar) : null });

	const add = async (priv, { label, callSign = null, name = null, avatar = null, created = Date.now() }) => {
		checkFields({ label, callSign, name, avatar });
		const keys = await load();
		const key = hex(crypto.fingerprint(priv));
		if (keys.some((k) => k.key === key))
			throw new RangeError('this key is already there');
		const r = crypto.revocations(priv);
		const entry = {
			key, label: label.trim(), callSign: callSign || null, name: name || null, created,
			private: hex(priv),
			revocations: { retired: hex(r.retired), compromised: hex(r.compromised) },
			avatar: avatar ? hex(avatar) : null,
		};
		keys.push(entry);
		await save(keys);
		return visible(entry);
	};

	// a private key given as 64 hex characters
	const fromPrivate = async (privHex, fields) => {
		const h = String(privHex).trim().toLowerCase().replace(/\s+/g, '');
		if (!/^[0-9a-f]{64}$/.test(h))
			throw new RangeError('a private key is 64 hex characters');
		return add(fromHex(h), fields);
	};

	return {
		// the keys, oldest first, without their private halves
		list: async () => (await load()).map(visible),

		// a new key from the browser's random numbers
		create: (fields) => add(crypto.newPrivateKey(), fields),

		import: fromPrivate,

		// A key as the text of a file for importFile(), JSON with the private
		// key, label, call sign, name and avatar, bytes in hex: whoever has
		// it signs as this key. The revocations are made again from it.
		exported: async (key) => {
			const k = (await load()).find((x) => x.key === key);
			if (!k)
				throw new RangeError('no such key');
			return `${JSON.stringify({ private: k.private, label: k.label, callSign: k.callSign, name: k.name, avatar: k.avatar ?? null }, null, '\t')}\n`;
		},

		// the text of such a file, or of one with the 64 hex characters
		// alone, which takes label
		importFile: async (text, label) => {
			if (!text.trim().startsWith('{'))
				return fromPrivate(text, { label });
			let f;
			try {
				f = JSON.parse(text);
			} catch {
				throw new RangeError('not a key file');
			}
			if (f.avatar && !/^([0-9a-f]{2})+$/.test(f.avatar))
				throw new RangeError('not a key file');
			return fromPrivate(f.private, { label: f.label || label, callSign: f.callSign, name: f.name, avatar: f.avatar ? fromHex(f.avatar) : null });
		},

		// change label, call sign, name or avatar (null removes it)
		update: async (key, fields) => {
			checkFields(fields);
			const keys = await load();
			const k = keys.find((x) => x.key === key);
			if (!k)
				throw new RangeError('no such key');
			if (fields.label !== undefined)
				k.label = fields.label.trim();
			if (fields.callSign !== undefined)
				k.callSign = fields.callSign || null;
			if (fields.name !== undefined)
				k.name = fields.name || null;
			if (fields.avatar !== undefined)
				k.avatar = fields.avatar ? hex(fields.avatar) : null;
			await save(keys);
			return visible(k);
		},

		remove: async (key) => {
			const keys = await load();
			await save(keys.filter((k) => k.key !== key));
			return keys.length !== (await load()).length;
		},

		// A function that signs records (Uint8Arrays) into one Signed record
		// with the key, for sender.compose()
		signer: async (key) => {
			const k = (await load()).find((x) => x.key === key);
			if (!k)
				throw new RangeError('no such key');
			const priv = fromHex(k.private);
			return (...records) => crypto.signRecords(priv, ...records);
		},
	};
}
