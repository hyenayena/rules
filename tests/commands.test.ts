import assert from 'node:assert/strict';
import {mkdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {beforeEach, describe, it} from 'node:test';
import type {CommandContext, ModuleDirs, PluginHost, RulesProvider} from '../../../src/api.js';
import {createRulesCommand} from '../src/commands.js';
import {resetParseCache} from '../src/engine.js';
import plugin from '../src/index.js';
import {resetIndexMemo, rulesIndex} from '../src/index-store.js';
import {makeModules, put, quietLog, tempDir} from './helpers.js';

beforeEach(() => {
	resetParseCache();
	resetIndexMemo();
});

function ctxOf(headless = false) {
	const out: string[] = [];
	const ctx = {print: (t: string) => void out.push(t), headless, showHelp: () => void out.push('HELP')} as unknown as CommandContext;
	return {ctx, out};
}

function setup() {
	const root = tempDir('cmd');
	const repo = path.join(root, 'repo');
	mkdirSync(repo, {recursive: true});
	const modules = makeModules(root, ['m']);
	const reader = rulesIndex(path.join(root, 'data', 'rules-mod'), {root: repo});
	reader.setLayoutSource(async () => ({root: repo, modules}));
	return {root, repo, modules, reader};
}

describe('rules command', () => {
	it('is autostarted and safe, with index and add subcommands and the human-only edit', () => {
		const {reader} = setup();
		const cmd = createRulesCommand({reader, projects: () => undefined, log: quietLog});
		assert.equal(cmd.autostart, true);
		assert.equal(cmd.agent, 'safe');
		assert.deepEqual(cmd.subcommands?.map(s => [s.name, s.agent]), [['index', 'safe'], ['add', 'safe'], ['edit', 'deny']]);
	});

	it('rules index lists the files with their state and the section counts', async () => {
		const {repo, reader} = setup();
		put(path.join(repo, '.yenarules'), '[deny read]\n.env\n');
		put(path.join(repo, 'sub', '.yenarules'), '[nope]\n');
		put(path.join(repo, '.env'));
		const {ctx, out} = ctxOf();
		await createRulesCommand({reader, projects: () => undefined, log: quietLog}).run(['index'], ctx);
		const text = out.join('\n');
		assert.match(text, /sub\/\.yenarules.*malformed: line 1, unknown section header/);
		assert.match(text, /deny read\s+2/);
		assert.match(text, /Indexed 2 files in \d+ ms/);
	});

	it('autostart reports only problems, once, without a headless run building', async () => {
		const {repo, reader} = setup();
		put(path.join(repo, '.yenarules'), '[bad]\n');
		const headless = ctxOf(true);
		const cmd = createRulesCommand({reader, projects: () => undefined, log: quietLog});
		await cmd.run([], headless.ctx);
		await new Promise(r => setTimeout(r, 50));
		assert.deepEqual(headless.out, []);
		const live = ctxOf();
		const cmd2 = createRulesCommand({reader, projects: () => undefined, log: quietLog});
		await cmd2.run([], live.ctx);
		await new Promise(r => setTimeout(r, 200));
		assert.equal(live.out.length, 1);
		assert.match(live.out[0] ?? '', /^Warning: .*\.yenarules line 1: unknown section header\. Everything in its folder is closed to the assistant until you fix it\.$/);
		await cmd2.run([], live.ctx);
		assert.equal(live.out.at(-1), 'HELP');
	});

	it('autostart migrates the legacy export lists after the build', async () => {
		const {reader, modules} = setup();
		const [m] = modules as [ModuleDirs];
		const layout = async () => ({modules: [{...m, legacyExport: {deny: ['state.json']}}]});
		const {ctx} = ctxOf();
		await createRulesCommand({reader, projects: () => undefined, log: quietLog, layout}).run([], ctx);
		await new Promise(r => setTimeout(r, 300));
		assert.match(readFileSync(path.join(m.codeDir, '.yenarules'), 'utf8'), /\[deny export\]\n@state\.json\n$/);
	});

	it('rules add reports the change and refuses bad calls with a usage error', async () => {
		const {repo, reader} = setup();
		const projects = {read: async () => ({roots: [path.dirname(repo), path.join(path.dirname(repo), 's')], docs: '', managed: [], writable: [repo]})};
		const cmd = createRulesCommand({reader, projects: () => projects, log: quietLog});
		const {ctx, out} = ctxOf();
		await cmd.run(['add', '--file', repo, 'deny read', '*.pem'], ctx);
		assert.match(out[0] ?? '', /^Added 1 line to \[deny read\] in .*\.yenarules \(new file\)$/);
		assert.equal(readFileSync(path.join(repo, '.yenarules'), 'utf8').endsWith('[deny read]\n*.pem\n'), true);
		await assert.rejects(async () => cmd.run(['add', 'deny read'], ctx), /Usage: rules add/);
		await assert.rejects(async () => cmd.run(['add', '--file', repo, '--project', 'x', 'deny read', 'a'], ctx), /Usage: rules add/);
		await assert.rejects(async () => cmd.run(['nope'], ctx), /Unknown subcommand/);
	});
});

describe('plugin', () => {
	const hostOf = (extra: Partial<PluginHost>, dataDir: string) => ({dataDir, ...extra}) as unknown as PluginHost;

	it('registers the export provider and feeds the layout to the index', async () => {
		const root = tempDir('plug');
		let provider: RulesProvider | undefined;
		const commands = await plugin(
			hostOf(
				{
					registerRulesProvider: p => {
						provider = p;
						return {layout: async () => ({modules: []})};
					},
				},
				path.join(root, 'rules'),
			),
		);
		assert.equal(commands[0]?.name, 'rules');
		assert.equal(typeof provider?.exportFilter, 'function');
	});

	it('works without the host hook, only logging that no provider was registered', async () => {
		const root = tempDir('plug2');
		const warns: string[] = [];
		const log = {...quietLog, warn: (m: string) => void warns.push(m), child: () => log};
		const commands = await plugin(hostOf({log}, path.join(root, 'rules')));
		assert.equal(commands.length, 1);
		assert.deepEqual(warns, ['rules provider unavailable']);
	});
});

describe('rules edit', () => {
	const suspendCtx = () => {
		const out: string[] = [];
		const ctx = {print: (t: string) => void out.push(t), suspend: async <T>(fn: () => T | Promise<T>) => fn()} as unknown as CommandContext;
		return {ctx, out};
	};

	it('opens the rules file in the editor, creating it with the header, then reindexes and reports problems', async () => {
		const {repo, reader} = setup();
		const opened: string[] = [];
		const edit = (file: string) => {
			opened.push(file);
			put(file, '[deny read]\n.env\n[nope]\n');
			return true;
		};
		const {ctx, out} = suspendCtx();
		await createRulesCommand({reader, projects: () => undefined, log: quietLog, edit}).run(['edit', '--file', repo], ctx);
		assert.deepEqual(opened, [path.join(repo, '.yenarules')]);
		const text = out.join('\n');
		assert.match(text, /Edited .*\.yenarules/);
		assert.match(text, /line 3: unknown section header/);
	});

	it('creates a missing file with the header before the editor opens', async () => {
		const {repo, reader} = setup();
		let seen = '';
		const edit = (file: string) => {
			seen = readFileSync(file, 'utf8');
			return false;
		};
		const {ctx, out} = suspendCtx();
		await createRulesCommand({reader, projects: () => undefined, log: quietLog, edit}).run(['edit', '--file', path.join(repo, '.yenarules')], ctx);
		assert.match(seen, /^# Rules for the assistant/);
		assert.match(out.join('\n'), /did not finish/);
	});

	it('from the yena app: the text goes to the user\'s editor through the dialog and is written back; cancel keeps it', async () => {
		const {repo, reader} = setup();
		const sent: string[] = [];
		let answer: string | undefined = '[deny read]\n.env\n';
		const out: string[] = [];
		const ctx = {
			print: (t: string) => void out.push(t),
			dialog: {ask: async () => true, prompt: async () => undefined, edit: async (name: string, text: string) => (sent.push(`${name}:${text}`), answer)},
		} as unknown as CommandContext;
		const cmd = createRulesCommand({reader, projects: () => undefined, log: quietLog});
		await cmd.run(['edit', '--file', repo], ctx);
		assert.match(sent[0]!, /^\.yenarules:# Rules for the assistant/);
		assert.equal(readFileSync(path.join(repo, '.yenarules'), 'utf8'), '[deny read]\n.env\n');
		answer = undefined;
		await cmd.run(['edit', '--file', repo], ctx);
		assert.equal(readFileSync(path.join(repo, '.yenarules'), 'utf8'), '[deny read]\n.env\n');
		assert.match(out.join('\n'), /may be unchanged/);
	});

	it('needs a terminal hand-over and checks its arguments and the project name', async () => {
		const {reader} = setup();
		const cmd = createRulesCommand({reader, projects: () => undefined, log: quietLog, edit: () => true});
		await assert.rejects(Promise.resolve(cmd.run(['edit'], ctxOf().ctx)), /hand over the terminal/);
		await assert.rejects(Promise.resolve(cmd.run(['edit', '--bogus', 'x'], suspendCtx().ctx)), /Usage: rules edit/);
		await assert.rejects(Promise.resolve(cmd.run(['edit', '--project', 'nope'], suspendCtx().ctx)), /not a project name/);
	});
});
