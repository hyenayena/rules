import {spawnSync} from 'node:child_process';
import {access, lstat, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Command, CommandContext, Logger, RulesLayout} from '../../../src/api.js';
import {appendRules, type AppendTarget, NEW_FILE_HEADER, NEW_FILE_MODE} from './append.js';
import {commandError, line, printStyled, sanitizeText as sanitize, span, table} from './deps/core.js';
import type {ProjectReader} from './deps/project.js';
import type {Problem} from './engine.js';
import {SECTIONS} from './engine.js';
import type {RulesIndexReader, RulesLists} from './index-store.js';
import {migrateLegacyExports} from './migrate.js';

export type RulesCommandDeps = {
	reader: RulesIndexReader;
	projects: () => ProjectReader | undefined;
	log: Logger;
	layout?: (() => Promise<RulesLayout>) | undefined;
	edit?: (file: string) => boolean;
};

const RULES_FILE = '.yenarules';
const EDIT_USAGE = 'Usage: rules edit [--file <path> | --project <name>]';

function editInTerminal(file: string): boolean {
	const editor = process.env['VISUAL'] || process.env['EDITOR'] || 'vi';
	const r = spawnSync(editor, [file], {stdio: 'inherit', shell: false});
	return !r.error && r.status === 0;
}

const sanitizeText = (text: string, max = 300): string => sanitize(text, max);

const where = (p: Problem): string => `${sanitizeText(p.file)}${p.line === undefined ? '' : ` line ${p.line}`}`;

const warning = (p: Problem): string =>
	`Warning: ${where(p)}: ${sanitizeText(p.problem)}. Everything in its folder is closed to the assistant until you fix it.`;

async function rebuild(deps: RulesCommandDeps): Promise<{lists: RulesLists; ms: number}> {
	const started = Date.now();
	const lists = await deps.reader.get({force: true});
	const ms = Date.now() - started;
	deps.log.info('rules indexed', {
		files: lists.rulesFiles.length,
		problems: lists.problems.length,
		entries: lists.denyRead.length + lists.askRead.length + lists.denyWrite.length + lists.askWrite.length + lists.denyExport.length,
		truncated: lists.truncated,
		persisted: lists.persisted,
		ms,
	});
	return {lists, ms};
}

const truncatedNote = 'The listing hit its size limit, so some paths are missing from the index; the file tools still check every rule live.';

function summary(ctx: CommandContext, lists: RulesLists, ms: number): void {
	const blocks = [
		table(
			SECTIONS.map(s => [s, String({'deny read': lists.denyRead, 'ask read': lists.askRead, 'deny write': lists.denyWrite, 'ask write': lists.askWrite, 'deny export': lists.denyExport}[s].length)]),
			{head: ['Section', 'Paths']},
		),
		line(`Indexed ${lists.rulesFiles.length} files in ${ms} ms${lists.persisted ? '' : ' (the index file could not be written)'}`),
		...(lists.truncated ? [line(span(truncatedNote, {tone: 'warn'}))] : []),
	];
	printStyled(ctx, blocks);
}

async function runIndex(deps: RulesCommandDeps, ctx: CommandContext): Promise<void> {
	const {lists, ms} = await rebuild(deps);
	const bad = new Map(lists.problems.map(p => [p.file, p]));
	const rows = lists.rulesFiles.map(f => {
		const p = bad.get(f);
		return [sanitizeText(f), p === undefined ? 'ok' : span(`malformed: ${p.line === undefined ? '' : `line ${p.line}, `}${sanitizeText(p.problem)}`, {tone: 'warn'})];
	});
	for (const p of lists.problems) {
		if (!lists.rulesFiles.includes(p.file)) rows.push([sanitizeText(p.file), span(`malformed: ${p.line === undefined ? '' : `line ${p.line}, `}${sanitizeText(p.problem)}`, {tone: 'warn'})]);
	}
	if (rows.length > 0) printStyled(ctx, [table(rows, {head: ['Rules file', 'State']})]);
	summary(ctx, lists, ms);
}

function parseAdd(args: string[]): {target: AppendTarget; section: string; patterns: string[]} {
	let target: AppendTarget | undefined;
	const rest: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i] as string;
		if (a === '--file' || a === '--project') {
			const value = args[++i];
			if (value === undefined || target !== undefined) throw commandError('usage', 'Usage: rules add [--file <path> | --project <name>] <section> <pattern>…');
			target = a === '--file' ? {file: value} : {project: value};
		} else {
			rest.push(a);
		}
	}
	const [section, ...patterns] = rest;
	if (section === undefined || patterns.length === 0) throw commandError('usage', 'Usage: rules add [--file <path> | --project <name>] <section> <pattern>…');
	return {target: target ?? {file: process.cwd()}, section, patterns};
}

async function runAdd(deps: RulesCommandDeps, ctx: CommandContext, args: string[]): Promise<void> {
	const req = parseAdd(args);
	const result = await appendRules(req, {projects: deps.projects()});
	deps.log.info('rules added', {target: result.kind, section: result.section, lines: result.lines, created: result.created});
	ctx.print(`Added ${result.lines} line${result.lines === 1 ? '' : 's'} to [${result.section}] in ${sanitizeText(result.file)}${result.created ? ' (new file)' : ''}`);
	const {lists, ms} = await rebuild(deps);
	summary(ctx, lists, ms);
}

async function editTarget(deps: RulesCommandDeps, args: string[]): Promise<string> {
	if (args.length === 0) return path.join(process.cwd(), RULES_FILE);
	const [flag, value, ...extra] = args;
	if (value === undefined || extra.length > 0 || (flag !== '--file' && flag !== '--project')) throw commandError('usage', EDIT_USAGE);
	if (flag === '--project') {
		const file = deps.projects()?.rulesFile?.(value);
		if (file === undefined) throw commandError('invalid', `"${sanitizeText(value, 64)}" is not a project name`);
		return file;
	}
	const given = path.resolve(value);
	return path.basename(given) === RULES_FILE ? given : path.join(given, RULES_FILE);
}

// The human's own way to change or remove rules: the assistant may only append (rules add), so this command is agent "deny".
async function runEdit(deps: RulesCommandDeps, ctx: CommandContext, args: string[]): Promise<void> {
	if (!ctx.suspend && !ctx.dialog) throw commandError('failed', '"rules edit" needs an interface that can hand over the terminal');
	const file = await editTarget(deps, args);
	const exists = await access(file).then(
		() => true,
		() => false,
	);
	if (!exists) await writeFile(file, `${NEW_FILE_HEADER}\n`, {mode: NEW_FILE_MODE, flag: 'wx'});
	let ok: boolean;
	if (ctx.suspend) ok = await ctx.suspend(() => (deps.edit ?? editInTerminal)(file));
	else {
		// From the yena app: the text goes to the user's own editor there and comes back; never through a symlink.
		if ((await lstat(file)).isSymbolicLink()) throw commandError('failed', `${sanitizeText(file)} is a symbolic link; edit it on the server`);
		const edited = await ctx.dialog!.edit(RULES_FILE, await readFile(file, 'utf8'));
		ok = edited !== undefined;
		if (edited !== undefined) await writeFile(file, edited);
	}
	deps.log.info('rules edited', {ok, created: !exists});
	ctx.print(ok ? `Edited ${sanitizeText(file)}` : `The editor did not finish; ${sanitizeText(file)} may be unchanged.`);
	const {lists, ms} = await rebuild(deps);
	for (const p of lists.problems) ctx.print(warning(p));
	summary(ctx, lists, ms);
}

async function startBackground(deps: RulesCommandDeps, ctx: CommandContext): Promise<void> {
	try {
		let {lists} = await rebuild(deps);
		const layout = deps.layout === undefined ? undefined : await deps.layout().catch(err => void deps.log?.warn('modules not listed; old export lists stay', {err}));
		if (layout !== undefined) {
			const migrated = await migrateLegacyExports(layout, deps.log);
			if (migrated.migrated > 0) lists = (await rebuild(deps)).lists;
		}
		for (const p of lists.problems) ctx.print(warning(p));
		if (lists.truncated) ctx.print(truncatedNote);
	} catch (error) {
		deps.log.warn('rules index failed', {err: error});
	}
}

export function createRulesCommand(deps: RulesCommandDeps): Command {
	let started = false;
	return {
		name: 'rules',
		description: 'Check the .yenarules files, add rules to them, or edit them by hand',
		usage: 'rules <subcommand>',
		args: [{name: 'subcommand', description: 'index | add | edit'}],
		autostart: true,
		agent: 'safe',
		subcommands: [
			{
				name: 'index',
				usage: 'rules index',
				description: 'Find and check every rules file and list the paths they close',
				agent: 'safe',
			},
			{
				name: 'add',
				usage: 'rules add [--file <path> | --project <name>] <section> <pattern>…',
				description: 'Add rules that close more to a .yenarules file',
				agent: 'safe',
				args: [
					{name: 'section', description: 'deny read, ask read, deny write, ask write or deny export (quote it or write deny-read)'},
					{name: 'pattern', description: 'The path pattern to add', repeatable: true},
				],
				options: [
					{name: '--file', value: 'path', description: 'The .yenarules file, or the folder that holds it (default: the current folder)'},
					{name: '--project', value: 'name', description: "A project's rules file"},
				],
				notes: [
					'Lines starting with ! are refused: rules add only closes more.',
					'@ is the module\'s data folder and works only in a module\'s root .yenarules.',
					'A file inside a project needs that project isolated.',
				],
			},
			{
				name: 'edit',
				usage: 'rules edit [--file <path> | --project <name>]',
				description: 'Open a rules file in your editor to change or remove rules (only you can run it)',
				agent: 'deny',
				options: [
					{name: '--file', value: 'path', description: 'The .yenarules file, or the folder that holds it (default: the current folder)'},
					{name: '--project', value: 'name', description: "A project's rules file"},
				],
				notes: ['A missing .yenarules file is created with its header first.', 'The index is rebuilt afterwards and malformed lines are reported.'],
			},
		],
		async run(args, ctx) {
			const [sub, ...rest] = args;
			if (sub === undefined) {
				if (!started) {
					started = true;
					if (ctx.headless !== true) void startBackground(deps, ctx);
					return;
				}
				if (ctx.showHelp) ctx.showHelp();
				else ctx.print('rules <subcommand>');
				return;
			}
			started = true;
			if (sub === 'index') {
				if (rest.length > 0) throw commandError('usage', 'Usage: rules index');
				await runIndex(deps, ctx);
			} else if (sub === 'add') {
				await runAdd(deps, ctx, rest);
			} else if (sub === 'edit') {
				await runEdit(deps, ctx, rest);
			} else {
				throw commandError('usage', `Unknown subcommand: ${sanitizeText(sub).slice(0, 64)}. See "rules help"`);
			}
		},
	};
}
