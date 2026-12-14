// Tests for i18n.js. Run with: node i18n_test.mjs
// Checks t(), pick(), the language files against English, and that every
// text index.html marks with a key is that key's English text, on a small
// DOM made from index.html here, as Node has none.

import { readFile } from 'node:fs/promises';
import { t, pick, setLanguage, current, direction, translate, sourceOf, LANGUAGES } from './i18n.js';
import en from './lang/en.js';

let checks = 0, failed = 0;

function check(name, got, want) {
	++checks;
	if (got !== want) {
		++failed;
		console.log('FAIL', name, '\n  got ', got, '\n  want', want);
	}
}

// ---------------------------------------------------------------- a small DOM

class Text {
	constructor(data) {
		this.nodeType = 3;
		this.data = data;
	}
	get textContent() {
		return this.data;
	}
}

class Element {
	constructor(tag, attributes = {}) {
		this.nodeType = 1;
		this.tag = tag;
		this.attributes = { ...attributes };
		this.childNodes = [];
	}
	getAttribute(name) {
		return this.attributes[name] ?? null;
	}
	setAttribute(name, value) {
		this.attributes[name] = String(value);
	}
	hasAttribute(name) {
		return name in this.attributes;
	}
	getAttributeNames() {
		return Object.keys(this.attributes);
	}
	replaceChildren(...nodes) {
		this.childNodes = nodes.map((n) => typeof n === 'string' ? new Text(n) : n);
	}
	append(...nodes) {
		this.childNodes.push(...nodes.map((n) => typeof n === 'string' ? new Text(n) : n));
	}
	get textContent() {
		return this.childNodes.map((n) => n.textContent).join('');
	}
	set textContent(s) {
		this.childNodes = [new Text(s)];
	}
}

const VOID = new Set(['meta', 'link', 'input', 'img', 'br', 'hr', 'source']);
const RAW = new Set(['script', 'style']);
const entities = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);

// index.html is hand-written and closes every element it opens but html,
// so a stack of open elements is enough
function parse(html) {
	const root = new Element('#root');
	const stack = [root];
	const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*>|([^<]+)/gi;
	let m;
	while ((m = re.exec(html))) {
		if (m[4] !== undefined) {
			stack.at(-1).append(new Text(entities(m[4])));
		} else if (m[2]) {
			const attributes = {};
			for (const a of m[3].matchAll(/([^\s=>]+)(?:="([^"]*)")?/g))
				attributes[a[1]] = entities(a[2] ?? '');
			const e = new Element(m[2].toLowerCase(), attributes);
			stack.at(-1).append(e);
			if (RAW.has(e.tag)) {
				const end = html.indexOf(`</${e.tag}>`, re.lastIndex);
				e.append(new Text(html.slice(re.lastIndex, end)));
				re.lastIndex = end + e.tag.length + 3;
			} else if (!VOID.has(e.tag)) {
				stack.push(e);
			}
		} else if (m[1]) {
			const tag = m[1].toLowerCase();
			const at = stack.findLastIndex((e) => e.tag === tag);
			if (at < 1)
				throw new Error(`</${tag}> closes nothing`);
			if (at !== stack.length - 1)
				throw new Error(`</${tag}> leaves ${stack.slice(at + 1).map((e) => e.tag)} open`);
			stack.length = at;
		}
	}
	return root;
}

function* all(e) {
	for (const n of e.childNodes)
		if (n.nodeType === 1) {
			yield n;
			yield* all(n);
		}
}

// ---------------------------------------------------------------- t()

check('a text', t('tab.inbox'), 'Inbox');
check('an unknown key is itself', t('no.such.key'), 'no.such.key');
check('placeholders', t('compose.include_call', { call: 'DL1ABC', size: '7 B' }), 'Include the call sign DL1ABC, 7 B more');
check('a missing placeholder stays', t('compose.include_call', { size: '7 B' }), 'Include the call sign {call}, 7 B more');
check('English', current(), 'en');
check('left to right', direction(), 'ltr');
check('Arabic right to left', direction('ar'), 'rtl');
check('Persian right to left', direction('fa-IR'), 'rtl');

// plurals, with a stand-in language put in for the test
en['test.plural'] = { one: '{n} fragment', other: '{n} fragments' };
check('one', t('test.plural', { n: 1 }), '1 fragment');
check('other', t('test.plural', { n: 5 }), '5 fragments');
check('none is other in English', t('test.plural', { n: 0 }), '0 fragments');
delete en['test.plural'];

// ---------------------------------------------------------------- pick()

check('English when nothing fits', pick(['xx', 'yy-ZZ']), 'en');
check('English for nothing', pick([]), 'en');
check('English by its region too', pick(['en-GB']), 'en');
check('the first that fits', pick(['xx', 'en-US', 'de']), 'en');
await setLanguage('xx');
check('an unknown language is English', current(), 'en');

// ---------------------------------------------------------------- the language files

const english = Object.keys(en);
const params = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const texts = (v) => typeof v === 'object' ? Object.values(v) : [v];
for (const [key, v] of Object.entries(en)) {
	check(`English ${key} is a text`, texts(v).every((s) => typeof s === 'string' && s.length > 0), true);
	if (typeof v === 'object')
		check(`English ${key} has other`, typeof v.other, 'string');
}
for (const code of Object.keys(LANGUAGES).filter((c) => c !== 'en')) {
	const lang = (await import(`./lang/${code}.js`)).default;
	// the plural categories whole counts up to 100000 fall in, which leaves
	// out French and Spanish 'many', only for millions
	const rule = new Intl.PluralRules(code);
	const rules = new Set(Array.from({ length: 100001 }, (_, n) => rule.select(n)));
	for (const key of Object.keys(lang))
		check(`${code} ${key} is an English key`, english.includes(key), true);
	for (const [key, v] of Object.entries(lang)) {
		// a form may leave out n ("one Topic"), but none adds a place
		// English lacks, and together they have all of English's
		const all = (list) => [...new Set(list.flatMap((s) => params(s).split(',').filter(Boolean)))].sort().join(',');
		const want = all(texts(en[key] ?? ''));
		for (const s of texts(v))
			check(`${code} ${key} has no other placeholders`, params(s).split(',').filter(Boolean).every((p) => want.split(',').includes(p)), true);
		check(`${code} ${key} has the same placeholders`, all(texts(v)), want);
		if (typeof v === 'object')
			for (const c of rules)
				check(`${code} ${key} has ${c}`, typeof v[c], 'string');
		check(`${code} ${key} plural as English`, typeof v, typeof en[key]);
	}
	await setLanguage(code);
	check(`${code} can be set`, current(), code);
	check(`${code} picked by its tag`, pick([code]), code);
}
await setLanguage('en');

// ---------------------------------------------------------------- index.html

const html = await readFile(new URL('index.html', import.meta.url), 'utf8');
const page = parse(html);
const used = new Set();
for (const e of all(page)) {
	if (e.hasAttribute('data-t')) {
		const key = e.getAttribute('data-t');
		used.add(key);
		check(`index.html ${key}`, sourceOf(e), en[key]);
	}
	for (const name of e.getAttributeNames().filter((n) => n.startsWith('data-t-'))) {
		const key = e.getAttribute(name);
		used.add(key);
		check(`index.html ${key} as ${name.slice(7)}`, e.getAttribute(name.slice(7)), en[key]);
	}
}
check('index.html marks texts', used.size > 100, true);

// every key the modules ask for is an English one, and every English one
// is asked for
for (const name of ['app.js', 'render.js', 'records.js']) {
	const js = await readFile(new URL(name, import.meta.url), 'utf8');
	for (const m of js.matchAll(/\b(?:t|tParts)\('([^']+)'/g)) {
		used.add(m[1]);
		check(`${name} asks for ${m[1]}`, m[1] in en, true);
	}
}
for (const key of english)
	check(`${key} is used`, used.has(key), true);

// translating to English changes nothing
const before = JSON.stringify(page, (k, v) => k === 'parent' ? undefined : v);
translate(page);
check('English leaves the page as it is', JSON.stringify(page) === before, true);

// slots keep their elements, in the order the text says
const label = new Element('span', { 'data-t': 'compose.include_call' });
const call = new Element('span', { id: 'include-call-what', 'data-slot': 'call' });
const size = new Element('span', { id: 'include-call-size', 'data-slot': 'size' });
label.append('Include the call sign ', call, ', ', size, ' more');
en['compose.include_call'] = '{size} more for {call}';
translate({ childNodes: [label] });
check('slots in a new order', sourceOf(label), '{size} more for {call}');
check('slots are the same elements', label.childNodes[0] === size && label.childNodes[2] === call, true);
// a label keeps its input and only its text changes
const field = new Element('label', { 'data-t': 'compose.subject' });
const input = new Element('input', { id: 'subject' });
field.append('Subject ', input);
en['compose.subject'] = 'Betreff';
en['station.none'] = 'keiner';
input.setAttribute('data-t-placeholder', 'station.none');
translate({ childNodes: [field] });
check('a label keeps its input', field.childNodes[1], input);
check('a label gets its text, the space kept', field.childNodes[0].data, 'Betreff ');
check('an attribute', input.getAttribute('placeholder'), 'keiner');

console.log(failed ? `${failed} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failed ? 1 : 0);
