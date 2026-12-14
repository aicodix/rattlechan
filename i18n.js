// Texts for people, in the language picked. Each language is a module in
// lang/, a flat object from key to text, English the fallback for any key
// a language lacks. A text names what goes into it in braces, {size}, and
// one that depends on a count is an object of plural categories, picked by
// Intl.PluralRules for the count given as n: { one: '…', other: '…' }.
// Changing the language reloads the page, so nothing has to be drawn again.

import en from './lang/en.js';

// the languages there are, by their names in themselves
export const LANGUAGES = {
	de: 'Deutsch',
	en: 'English',
	es: 'Español',
	fr: 'Français',
	id: 'Bahasa Indonesia',
	it: 'Italiano',
	ja: '日本語',
	ko: '한국어',
	pl: 'Polski',
	'pt-BR': 'Português (Brasil)',
	ru: 'Русский',
	th: 'ไทย',
	tr: 'Türkçe',
	uk: 'Українська',
	'zh-CN': '简体中文',
};

// the modules of the other languages, loaded only when picked
const LOADERS = {
	de: () => import('./lang/de.js'),
	es: () => import('./lang/es.js'),
	fr: () => import('./lang/fr.js'),
	id: () => import('./lang/id.js'),
	it: () => import('./lang/it.js'),
	ja: () => import('./lang/ja.js'),
	ko: () => import('./lang/ko.js'),
	pl: () => import('./lang/pl.js'),
	'pt-BR': () => import('./lang/pt-BR.js'),
	ru: () => import('./lang/ru.js'),
	th: () => import('./lang/th.js'),
	tr: () => import('./lang/tr.js'),
	uk: () => import('./lang/uk.js'),
	'zh-CN': () => import('./lang/zh-CN.js'),
};

// right to left, by primary subtag
const RTL = new Set(['ar', 'fa', 'he', 'ur']);

let language = 'en', texts = en, plurals = new Intl.PluralRules('en');

export const current = () => language;

// the locale dates and times are written in: the browser's own while its
// first language is the one picked, so its region's way stays (en-GB, say),
// otherwise the picked language
export const locale = () => {
	const first = globalThis.navigator?.languages?.[0];
	return first && first.split('-')[0].toLowerCase() === language.split('-')[0].toLowerCase() ? undefined : language;
};
export const direction = (code = language) => RTL.has(code.split('-')[0]) ? 'rtl' : 'ltr';

// the language of LANGUAGES that suits wanted best (a list of BCP 47 tags,
// the browser's by default): an exact match first, then one of the same
// primary subtag, the one without a region preferred, else English
export function pick(wanted = globalThis.navigator?.languages ?? []) {
	const codes = Object.keys(LANGUAGES);
	const lower = (s) => s.toLowerCase();
	for (const w of wanted) {
		const exact = codes.find((c) => lower(c) === lower(w));
		if (exact)
			return exact;
		const base = lower(w.split('-')[0]);
		const same = codes.filter((c) => lower(c.split('-')[0]) === base);
		if (same.length)
			return same.find((c) => !c.includes('-')) ?? same[0];
	}
	return 'en';
}

// x with digits decimals as the locale writes it, never grouped, so
// 1024 stays 1024 and 4.9 is 4,9 in German
const formats = new Map();
export function decimal(x, digits) {
	const id = `${locale()}:${digits}`;
	if (!formats.has(id))
		formats.set(id, new Intl.NumberFormat(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }));
	return formats.get(id).format(x);
}

// makes code the language of t(), its texts loaded when not English
export async function setLanguage(code) {
	if (!(code in LANGUAGES))
		code = 'en';
	texts = code === 'en' ? en : (await LOADERS[code]()).default;
	language = code;
	plurals = new Intl.PluralRules(code);
}

// the text of key with the params put in, in the current language
export function t(key, params = {}) {
	let s = texts[key] ?? en[key];
	if (s === undefined)
		return key;
	if (typeof s === 'object')
		s = s[plurals.select(params.n)] ?? s.other ?? (en[key]?.other);
	return s.replace(/\{(\w+)\}/g, (m, name) => name in params ? String(params[name]) : m);
}

// The page's own texts. An element with data-t="key" gets the text of key:
// - with children marked data-slot="name", the text is put round them, in
//   the order its {name} places say, the children themselves kept, so
//   their ids and what the app puts in them stay;
// - with other children, only its first text that isn't blank changes,
//   as in a label holding its input;
// - else all its text.
// An attribute data-t-placeholder="key" sets placeholder, and so for any
// attribute. Works on the DOM and on anything shaped like it (the tests).

const ELEMENT = 1, TEXT = 3;

function* elements(root) {
	for (const n of root.childNodes) {
		if (n.nodeType !== ELEMENT)
			continue;
		yield n;
		yield* elements(n);
	}
}

const slots = (e) => [...e.childNodes].filter((n) => n.nodeType === ELEMENT && n.hasAttribute('data-slot'));
const firstText = (e) => [...e.childNodes].find((n) => n.nodeType === TEXT && n.data.trim());
const squeezed = (s) => s.replace(/\s+/g, ' ').trim();

// the text an element has now, as its key's text would be written
export function sourceOf(e) {
	if (slots(e).length)
		return squeezed([...e.childNodes].map((n) => n.nodeType === TEXT ? n.data : n.nodeType === ELEMENT && n.hasAttribute('data-slot') ? `{${n.getAttribute('data-slot')}}` : '').join(''));
	if ([...e.childNodes].some((n) => n.nodeType === ELEMENT))
		return squeezed(firstText(e)?.data ?? '');
	return squeezed(e.textContent);
}

function place(e, s) {
	const marked = slots(e);
	if (marked.length) {
		const by = new Map(marked.map((n) => [n.getAttribute('data-slot'), n]));
		const parts = s.split(/\{(\w+)\}/).map((p, i) => i % 2 ? by.get(p) ?? `{${p}}` : p).filter((p) => p !== '');
		e.replaceChildren(...parts);
		return;
	}
	if ([...e.childNodes].some((n) => n.nodeType === ELEMENT)) {
		const n = firstText(e);
		if (n)
			n.data = n.data.match(/^\s*/)[0] + s + n.data.match(/\s*$/)[0];
		return;
	}
	e.textContent = s;
}

// puts the current language's texts into root and what is under it
export function translate(root) {
	for (const e of elements(root)) {
		for (const name of e.getAttributeNames())
			if (name.startsWith('data-t-'))
				e.setAttribute(name.slice(7), t(e.getAttribute(name)));
		if (e.hasAttribute('data-t'))
			place(e, t(e.getAttribute('data-t')));
	}
}
