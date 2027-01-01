// Tests for render.js. Run with: node render_test.mjs
// The DOM parts run in the browser; here only what needs no document.

import { readFile } from 'node:fs/promises';
import { hex, short, bytes, identiconCells, fileOf, configure, whoOf, gist, said } from './render.js';
import * as R from './records.js';
import { blake2s } from './blake2s.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

check('hex', hex(Uint8Array.of(0, 15, 255)), '000fff');
check('short', short(Uint8Array.of(1, 2, 3, 4, 5)), '01020304');
check('bytes', bytes(1023), '1023 B');
check('KiB', bytes(1536), '1.5 KiB');
check('MiB', bytes(3 * 1048576), '3.0 MiB');

// identicons: mirrored, one colour of 8, all from the key
{
	const key = Uint8Array.from({ length: 32 }, (_, i) => i * 73 + 11 & 255);
	const { colour, cells } = identiconCells(key);
	check('identicon colour', colour, key[0] % 8);
	const set = new Set(cells.map(([x, y]) => `${x},${y}`));
	check('identicon mirrored', cells.every(([x, y]) => set.has(`${4 - x},${y}`)), true);
	check('identicon inside 5x5', cells.every(([x, y]) => x >= 0 && x < 5 && y >= 0 && y < 5), true);
	check('identicon same key, same picture', JSON.stringify(identiconCells(key)), JSON.stringify({ colour, cells }));
	const other = key.slice();
	other[1] ^= 1;
	check('identicon other key, other picture', JSON.stringify(identiconCells(other)) !== JSON.stringify({ colour, cells }), true);
	check('identicon all cells', identiconCells(new Uint8Array(32).fill(255)).cells.length, 25);
	check('identicon no cells', identiconCells(new Uint8Array(32)).cells.length, 0);
}

// files to save: only a MIME escape names itself, the rest by their hash
{
	const part = (rec) => R.parse(R.payload([rec]))[0];
	const c2file = Uint8Array.of(0xC0, 0xDE, 0xC2, 1, 0, 8, 0, 1, 2, 3, 4);
	const c2 = fileOf(part(R.audio(c2file)));
	check('Codec2: as it came', hex(c2.data), hex(c2file));
	check('Codec2: named by its hash', c2.name, `${hex(blake2s(c2file))}.c2`);
	const ogg = Uint8Array.from([...'OggS'].map((x) => x.charCodeAt(0)).concat([0, 2, ...new Array(20).fill(0), 1, 19], [...'OpusHead'].map((x) => x.charCodeAt(0)), [1, 1, 0, 0, 0x80, 0xBB, 0, 0, 0, 0, 0]));
	check('Opus: as .opus', fileOf(part(R.audio(ogg))).name, `${hex(blake2s(ogg))}.opus`);
	check('Audio it can\'t tell: .bin', fileOf(part(R.audio(Uint8Array.of(1, 2)))).name, `${hex(blake2s(Uint8Array.of(1, 2)))}.bin`);
	const named = fileOf(part(R.mime('application/pdf', 'log.pdf', Uint8Array.of(37, 80))));
	check('MIME with a name', [named.name, hex(named.data)].join(), 'log.pdf,2550');
	check('MIME without a name', fileOf(part(R.mime('application/pdf', '', Uint8Array.of(37, 80)))).name, `${hex(blake2s(Uint8Array.of(37, 80)))}.pdf`);
	check('MIME of a type without an extension', fileOf(part(R.mime('application/x-msdownload', '', Uint8Array.of(77, 90)))).name.endsWith('.bin'), true);
	const pic = Uint8Array.of(1, 2, 3);
	check('Picture, not a picture', fileOf(part(R.picture(pic))).name, `${hex(blake2s(pic))}.bin`);
	// an Avatar by its bytes: a PNG signature and IHDR of 128x128
	const png = Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 128, 0, 0, 0, 128, 8, 6, 0, 0, 0, 0, 0, 0, 0);
	check('Avatar, a PNG', fileOf(part(R.avatar(png))).name, `${hex(blake2s(png))}.png`);
	check('Picture, a PNG', fileOf(part(R.picture(png))).name, `${hex(blake2s(png))}.png`);
	// a PHOTO as it came, as .photo
	const photo = new Uint8Array(await readFile(new URL('examples/pictures/photo.photo', import.meta.url)));
	const saved = fileOf(part(R.picture(photo)));
	check('Picture, a PHOTO', saved.name, `${hex(blake2s(photo))}.photo`);
	check('Picture, a PHOTO as it came', hex(saved.data) === hex(photo), true);
	check('Avatar, a PHOTO', fileOf(part(R.avatar(photo))).name, `${hex(blake2s(photo))}.photo`);
	// a JPEG XL by its bytes: a codestream of 128x128, its metadata all default
	const jxl = Uint8Array.of(0xFF, 0x0A, 0x5F, 0x02, 0, 0, 0, 0);
	check('Picture, a JPEG XL', fileOf(part(R.picture(jxl))).name, `${hex(blake2s(jxl))}.jxl`);
	check('MIME of image/jxl without a name', fileOf(part(R.mime('image/jxl', '', jxl))).name, `${hex(blake2s(jxl))}.jxl`);
	const avif = new Uint8Array(await readFile(new URL('examples/pictures/still.avif', import.meta.url)));
	check('Picture, an AVIF', fileOf(part(R.picture(avif))).name, `${hex(blake2s(avif))}.avif`);
	check('MIME of image/heic without a name', fileOf(part(R.mime('image/heic', '', Uint8Array.of(1, 2)))).name, `${hex(blake2s(Uint8Array.of(1, 2)))}.heic`);
	check('Avatar, not a picture', fileOf(part(R.avatar(pic))).name, `${hex(blake2s(pic))}.bin`);
	check('not a file', fileOf(part(R.textUTF8('x'))), null);
}

// naming a post: who wrote it and what it says (postRef's text)
{
	const post = (n, key = 'ab'.repeat(32)) => ({ key, node: R.parse(n)[0] });
	const topic = post(R.topic(1, 'Net  tonight', R.textUTF8('Usual time\non 2 m.')));
	const reply = post(R.reply(1, new Uint8Array(32), R.textUTF8('  I will\n be there ')));
	const bare = post(R.reply(1, new Uint8Array(32), R.temperature(2000)));
	const blank = post(R.topic(1, 'Photo', R.textUTF8('   ')));
	check('gist: a Topic is its subject', gist(topic), 'Net tonight');
	check('gist: a Reply its text, in one line', gist(reply), 'I will be there');
	check('gist: no text', gist(bare), 'a post without text');
	check('said: subject over text, line breaks kept', said(topic), 'Net  tonight\nUsual time\non 2 m.');
	check('said: a Reply its text', said(reply), '  I will\n be there ');
	check('said: no text falls back to the gist', said(bare), 'a post without text');
	check('said: blank text left out', said(blank), 'Photo');
	const meme = post(R.reply(1, new Uint8Array(32), R.picture(Uint8Array.of(1)), R.pictureSticker({ x: 1, y: 1 }), R.pictureText({ x: 1, y: 1, length: 9, text: 'on top' })));
	check('gist: no text but on the picture', gist(meme), 'on top');
	check('gist: no text but a caption', gist(post(R.reply(1, new Uint8Array(32), R.picture(Uint8Array.of(1)), R.pictureCaption({ text: 'beside' })))), 'beside');
	const key = 'cd'.repeat(32);
	const info = {};
	configure({ keyInfo: () => info });
	check('whoOf: untrusted is its fingerprint', whoOf(key), 'fingerprint cdcdcdcd');
	Object.assign(info, { trusted: false, callSign: 'DL1ABC', name: 'Anna' });
	check('whoOf: names of an untrusted key not believed', whoOf(key), 'fingerprint cdcdcdcd');
	info.trusted = true;
	check('whoOf: trusted, call sign and name', whoOf(key), 'DL1ABC Anna');
	Object.assign(info, { trusted: false, own: true, callSign: null });
	check('whoOf: own key, its name', whoOf(key), 'Anna');
	Object.assign(info, { name: R.parse(R.payload([R.fromName('Jan'), R.topic(1, 's', R.textUTF8('x'))]))[0].chain[0].handle });
	check('whoOf: a name as a text record', whoOf(key), 'Jan');
}

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
if (failed)
	process.exit(1);
