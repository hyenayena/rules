import {readdir, realpath, stat} from 'node:fs/promises';
import path from 'node:path';

// Auto mode: a shell line that can only read needs no model to judge it. `onlyReads` is true when every command of the
// line is on the list below, with options known to change nothing and run nothing, and the chat may read every path it
// names. It never refuses: anything it does not fully understand is false, and the usual check decides.
//
// Left out on purpose: git (a repository's own config can run programs), awk, jq, rg, xargs, loops, variables and
// substitutions. A recursive grep prints files nobody named, so each file under its folder is looked at first.

const MAX_LENGTH = 4000;
const MAX_COMMANDS = 64;
const MAX_CWDS = 8;
const MAX_FILES = 500;

// `glob` is the word as a pattern (quoted characters escaped), when it has an unquoted * or ?.
type Word = {text: string; glob?: string};
type Op = ';' | '&&' | '||' | '|';
type Step = {words: Word[]; next?: Op};

const QUIET = /^(?:[12]?>>?[ \t]*\/dev\/null|&>[ \t]*\/dev\/null|[12]?>&[12])(?=[\s;|&]|$)/;

function split(src: string): Step[] | undefined {
	const steps: Step[] = [];
	let words: Word[] = [];
	let text: string | undefined;
	let glob = '';
	let globbed = false;
	const add = (c: string, quoted: boolean): void => {
		text = (text ?? '') + c;
		const wild = !quoted && (c === '*' || c === '?');
		if (wild) globbed = true;
		glob += wild ? c : c.replace(/[*?\\]/g, '\\$&');
	};
	const endWord = (): void => {
		if (text !== undefined) words.push({text, ...(globbed && {glob})});
		text = undefined;
		glob = '';
		globbed = false;
	};
	const endStep = (next?: Op): boolean => {
		endWord();
		if (words.length === 0) return next === ';' || next === undefined;
		steps.push({words, ...(next && {next})});
		words = [];
		return true;
	};
	for (let i = 0; i < src.length; i++) {
		const c = src[i]!;
		if (c === "'") {
			const end = src.indexOf("'", i + 1);
			if (end < 0) return undefined;
			text ??= '';
			for (const q of src.slice(i + 1, end)) add(q, true);
			i = end;
		} else if (c === '"') {
			text ??= '';
			for (i++; src[i] !== '"'; i++) {
				const d = src[i];
				if (d === undefined || d === '`') return undefined;
				if (d === '$' && !/["\s|\\]/.test(src[i + 1] ?? '')) return undefined;
				if (d === '\\') {
					const e = src[++i];
					if (e === undefined) return undefined;
					if (e === '\n') continue;
					if (!'$`"\\'.includes(e)) add('\\', true);
					add(e, true);
				} else add(d, true);
			}
		} else if (c === '\\') {
			const e = src[++i];
			if (e === undefined) return undefined;
			if (e !== '\n') add(e, true);
		} else if (c === ' ' || c === '\t') {
			endWord();
		} else if (c === '\n' || c === ';') {
			// An empty command after && or | is an error of the shell's; after ; it is nothing.
			if (!endStep(';')) return undefined;
		} else if (c === '&' || c === '|' || c === '>' || c === '1' || c === '2') {
			const quiet = c === '&' || c === '>' || text === undefined ? QUIET.exec(src.slice(i)) : null;
			if (quiet) {
				endWord();
				i += quiet[0].length - 1;
			} else if (c === '1' || c === '2') add(c, false);
			else {
				const op = c === '>' ? undefined : src.startsWith(c + c, i) ? ((c + c) as Op) : c === '|' && src[i + 1] !== '&' ? '|' : undefined;
				if (op === undefined || !endStep(op) || steps.length === 0) return undefined;
				i += op.length - 1;
			}
		} else if ('$`<(){}[]'.includes(c) || (text === undefined && '~#=!'.includes(c) && !(c === '!' && /^!\s/.test(src.slice(i)) && words.length > 0))) {
			return undefined;
		} else if (c < ' ' || c === '\x7f') {
			return undefined;
		} else add(c, false);
	}
	if (!endStep()) return undefined;
	return steps.length <= MAX_COMMANDS && steps.at(-1)?.next !== '&&' && steps.at(-1)?.next !== '||' && steps.at(-1)?.next !== '|' ? steps : undefined;
}

type Spec = {
	// One-letter options without and with a value, and whole words.
	flags?: string;
	values?: string;
	long?: RegExp;
	// How many of the first words are not paths (a pattern, a script), and what those must look like.
	text?: number;
	script?: RegExp;
	// All words are text, or the most paths it may name (uniq writes to its second one).
	plain?: true;
	max?: number;
	needs?: string;
};

const COUNT = /^-\d+$/;
const HASH: Spec = {};
const LINES = String.raw`(?:\d+|\$)(?:,(?:\+?\d+|\$))?p`;

const PROGRAMS = new Map<string, Spec>(
	Object.entries({
		cat: {flags: 'nAbsetvET'},
		head: {flags: 'qv', values: 'nc', long: COUNT},
		tail: {flags: 'qv', values: 'nc', long: COUNT},
		wc: {flags: 'lcwmL'},
		nl: {values: 'bwsn'},
		cut: {flags: 's', values: 'dfcb', long: /^--complement$/},
		tr: {flags: 'dsc', plain: true},
		uniq: {flags: 'cdui', max: 1},
		sort: {flags: 'rnuhVfbgs', values: 'kt'},
		grep: {flags: 'nivclLowxqshHEFPar', values: 'eABCm', long: /^-\d+$|^--color(?:=(?:never|auto|always))?$|^--(?:include|exclude|exclude-dir)=/, text: 1},
		egrep: {flags: 'nivclLowxqshHa', values: 'eABCm', long: COUNT, text: 1},
		fgrep: {flags: 'nivclLowxqshHa', values: 'eABCm', long: COUNT, text: 1},
		sed: {flags: 'nEr', needs: 'n', text: 1, script: new RegExp(String.raw`^\s*${LINES}(?:\s*;\s*${LINES})*\s*;?\s*$`)},
		ls: {flags: 'laA1hdFtrSRisnpgo', long: /^--color(?:=(?:never|auto|always))?$/},
		stat: {values: 'c'},
		du: {flags: 'shakmc', values: 'd'},
		diff: {flags: 'uqbwBNiys', values: 'U'},
		cmp: {flags: 'sl'},
		file: {flags: 'b'},
		readlink: {flags: 'fe'},
		realpath: {},
		md5sum: HASH,
		sha1sum: HASH,
		sha256sum: HASH,
		sha512sum: HASH,
		basename: {plain: true},
		dirname: {plain: true},
		echo: {flags: 'neE', plain: true, long: /^-/},
		printf: {plain: true},
		pwd: {},
		true: {plain: true},
		which: {flags: 'a', plain: true},
	} satisfies Record<string, Spec>),
);

const FIND_ALONE = new Set(['-print', '-prune', '-empty', '-o', '-or', '-a', '-and', '-not', '!', '(', ')']);
const FIND_VALUE = new Set(['-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth', '-size', '-mtime', '-mmin']);

const recursive = (words: Word[]): boolean => words[0]!.text === 'grep' && words.some(w => /^-[A-Za-z]*r/.test(w.text));

// The paths a command names; undefined when it is not known to only read.
function pathsOf(words: Word[]): Word[] | undefined {
	const [head, ...args] = words;
	if (!head || head.glob !== undefined) return undefined;
	if (head.text === 'find') {
		let i = 0;
		while (i < args.length && !/^[-!(]/.test(args[i]!.text)) i++;
		const starts = args.slice(0, i);
		for (; i < args.length; i++) {
			const a = args[i]!;
			if (a.glob !== undefined) return undefined;
			if (FIND_ALONE.has(a.text)) continue;
			const value = FIND_VALUE.has(a.text) ? args[++i] : undefined;
			if (value === undefined || value.glob !== undefined) return undefined;
		}
		return starts.length > 0 ? starts : [{text: '.'}];
	}
	const spec: Spec | undefined = PROGRAMS.get(head.text);
	if (!spec) return undefined;
	const rest: Word[] = [];
	let pattern = false;
	let needed = spec.needs === undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a.text === '--') {
			rest.push(...args.slice(i + 1));
			break;
		}
		if (!a.text.startsWith('-') || a.text === '-') {
			if (a.text !== '-') rest.push(a);
			continue;
		}
		// An unquoted --include=*.ts stays as it is unless a file has that very name.
		if (a.glob !== undefined && !/^--(?:include|exclude|exclude-dir)=[^/]*$/.test(a.text)) return undefined;
		if (spec.long?.test(a.text)) continue;
		if (a.text.startsWith('--')) return undefined;
		for (let j = 1; j < a.text.length; j++) {
			const f = a.text[j]!;
			if (f === spec.needs) needed = true;
			if (spec.flags?.includes(f)) continue;
			if (!spec.values?.includes(f)) return undefined;
			if (f === 'e') pattern = true;
			if (j === a.text.length - 1) {
				const value = args[++i];
				if (value === undefined || value.glob !== undefined) return undefined;
			}
			break;
		}
	}
	if (!needed) return undefined;
	if (spec.plain) return rest.some(w => w.glob !== undefined) ? undefined : [];
	const text = pattern ? 0 : (spec.text ?? 0);
	const first = rest.slice(0, text);
	if (first.length < text || first.some(w => w.glob !== undefined || (spec.script && !spec.script.test(w.text)))) return undefined;
	const paths = rest.slice(text);
	if (paths.length === 0 && (recursive(words) || head.text === 'ls' || head.text === 'du')) return [{text: '.'}];
	// A pattern may stand for several files.
	if (spec.max !== undefined && (paths.length > spec.max || paths.some(p => p.glob !== undefined))) return undefined;
	return paths;
}

const segment = (glob: string): RegExp =>
	new RegExp(`^${glob.replace(/\\(.)|([*?])|([.+^${'$'}{}()|[\]\\/])/gs, (_, lit: string | undefined, wild: string | undefined, special: string | undefined) => (lit !== undefined ? lit.replace(/\W/g, '\\$&') : wild !== undefined ? (wild === '*' ? '.*' : '.') : `\\${special!}`))}$`, 'is');

// More than the shell would take (names with a leading dot, any letter case), never less.
async function expand(glob: string, cwd: string): Promise<string[] | undefined> {
	let found = [glob.startsWith('/') ? '/' : cwd];
	for (const part of glob.split('/').filter(s => s !== '')) {
		const next: string[] = [];
		const wild = /(?<!\\)(?:\\\\)*[*?]/.test(part);
		for (const dir of found) {
			if (!wild) next.push(path.join(dir, part.replace(/\\(.)/gs, '$1')));
			else {
				const re = segment(part);
				// quiet: no such folder: the pattern matches nothing
				for (const name of await readdir(dir).catch(() => [])) {
					if (!re.test(name)) continue;
					// The command would take such a name for an option.
					if (name.startsWith('-')) return undefined;
					next.push(path.join(dir, name));
				}
			}
			if (next.length > MAX_FILES) return undefined;
		}
		found = next;
	}
	return found;
}

// The real path; for one that does not exist, that of the nearest folder which does.
async function resolved(p: string): Promise<string> {
	try {
		return await realpath(p);
	} catch {
		const up = path.dirname(p);
		return up === p ? p : path.join(await resolved(up), path.basename(p));
	}
}

async function under(dir: string, may: (p: string) => Promise<boolean>): Promise<boolean> {
	// quiet: not a folder: nothing under it
	for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
		const p = path.join(dir, e.name);
		if (!(await may(p)) || (e.isDirectory() && !(await under(p, may)))) return false;
	}
	return true;
}

const holdsFolder = async (paths: string[]): Promise<boolean> => {
	for (const p of paths) if (await stat(p).then(s => s.isDirectory(), () => false)) return true;
	return false;
};

const SYSTEM = /^\/(?:proc|sys|dev)(?:\/|$)/;

export type ReadCheck = {
	/** The folder the line starts in; undefined when that is not known, and then only absolute paths are understood. */
	cwd?: string;
	/** Whether the chat may read this absolute path without asking. */
	mayRead(path: string): boolean | Promise<boolean>;
};

export async function onlyReads(command: string, check: ReadCheck): Promise<boolean> {
	if (command.length > MAX_LENGTH) return false;
	const steps = split(command);
	if (!steps || steps.length === 0) return false;
	const seen = new Set<string>();
	const may = async (p: string): Promise<boolean> => {
		if (seen.has(p)) return true;
		if (seen.size >= MAX_FILES) return false;
		for (const q of new Set([p, await resolved(p)])) if (SYSTEM.test(q) || !(await check.mayRead(q))) return false;
		seen.add(p);
		return true;
	};
	// Every folder the line can be in so far, and those the next command can be in. A cd that fails leaves the old one.
	const unknown = '';
	const all = new Set([check.cwd ?? unknown]);
	let here = new Set(all);
	const absolute = (word: string): string[] | undefined => {
		if (word.split('/').includes('..')) return undefined;
		if (word.startsWith('/')) return [path.normalize(word)];
		return here.has(unknown) ? undefined : [...here].map(dir => path.join(dir, word));
	};
	for (const [i, step] of steps.entries()) {
		const before = steps[i - 1]?.next;
		if (step.words[0]!.text === 'cd') {
			const [, to, ...more] = step.words;
			if (!to || more.length > 0 || to.glob !== undefined || to.text === '' || to.text.startsWith('-') || before === '|' || step.next === '|') return false;
			const targets = absolute(to.text);
			if (!targets) return false;
			for (const t of targets) {
				if (!(await may(t))) return false;
				all.add(t);
			}
			if (all.size > MAX_CWDS) return false;
			here = step.next === '&&' && before !== '||' ? new Set(targets) : new Set(all);
			continue;
		}
		const paths = pathsOf(step.words);
		if (!paths) return false;
		const named: string[] = [];
		for (const word of paths) {
			if (word.text === '') continue;
			const places = absolute(word.text);
			if (!places) return false;
			if (word.glob === undefined) {
				for (const p of places) if (!(await may(p))) return false;
				named.push(...places);
				continue;
			}
			for (const dir of word.text.startsWith('/') ? ['/'] : here) {
				const files = await expand(word.glob, dir);
				if (!files) return false;
				for (const f of files) if (!(await may(f))) return false;
				named.push(...files);
			}
		}
		if (recursive(step.words)) for (const p of named) if (!(await under(p, may))) return false;
		// Of two folders diff prints the files inside them, which nobody named.
		if (step.words[0]!.text === 'diff' && (await holdsFolder(named))) return false;
		if (step.next !== '&&' && step.next !== '|') here = new Set(all);
	}
	return true;
}
