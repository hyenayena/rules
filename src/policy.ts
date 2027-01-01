import {existsSync, readdirSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ProjectReader} from './deps/project.js';
import type {Problem} from './engine.js';
import type {Reach} from './reach.js';
import {INDEX_MAX_AGE_MS, rulesIndex} from './index-store.js';

// One answer to "what may a chat touch", for every chat provider. A provider only translates it into its own
// enforcement (a hook, a policy file, a sandbox profile); it does not decide what is closed. The conformance kit
// (conformance.ts) checks that translation.

export type PolicyRequest = {
	// The provider's module name: its own secrets and its own private run folder stay its business.
	provider: string;
	// The provider module's data folder.
	dataDir: string;
	// yena's checkout: where chats start and the first root of the rules.
	projectDir: string;
	// The isolated projects: what is writable.
	projects?: Pick<ProjectReader, 'read'>;
	// The provider's own files the model must never read (its state) or change (its config).
	ownDenied?: string[];
	ownReadOnly?: string[];
	// "chat ask" and other read-only chats: nothing is writable.
	readOnly?: boolean;
	// What was opened to this chat of the projects and the knowledge (reachOf); the rest of them is closed to it.
	reach?: Reach;
	// Tests: the home whose ~/.ssh is closed, and the temp folder of the private run folders.
	home?: string;
	tmp?: string;
};

export type PathPolicy = {
	// Folders the chat may write (still subject to readOnly, deny and ask).
	writable: string[];
	// Readable, never writable: deny-write paths, rules files, the provider's config.
	readOnly: string[];
	// Never readable nor writable.
	deny: string[];
	askRead: string[];
	askWrite: string[];
	rulesFiles: string[];
	problems: Problem[];
	truncated: boolean;
	readOnlyChat: boolean;
};

// The data root (`<YENA_DATA>`) is closed to every chat, whatever modules are installed: a new module is closed without
// a word in this list. Open are only the hub, the files chats pass to one another, yena's log lines (metadata only), and the ssh config git reads in a sandbox.
const OPEN_DATA: Readonly<Record<string, readonly string[] | 'all'>> = {md: 'all', host: ['logs'], account: ['ssh_config'], files: ['shared']};

const MODULES = new URL('../../', import.meta.url);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(s => typeof s === 'string' && s !== '');

const namesIn = (dir: string): string[] => {
	try {
		return readdirSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw err;
	}
};

const installedModules = (): string[] => {
	const dir = fileURLToPath(MODULES);
	return namesIn(dir).filter(name => existsSync(path.join(dir, name, 'yena.json')));
};

// The account module's own list holds before its files exist, so an account added while a chat is open is closed too.
async function accountDenied(moduleDataDir: string): Promise<string[]> {
	if (!existsSync(fileURLToPath(new URL('account/yena.json', MODULES)))) return [];
	// quiet: the check below refuses to go on without it
	const mod = (await import(new URL('account/src/public.ts', MODULES).href).catch(() => ({}))) as {deniedPathsFor?: (dir: string) => unknown};
	const paths = mod.deniedPathsFor?.(moduleDataDir);
	if (!isStringList(paths)) throw new Error('The account module does not say where its secrets are (update it: mod install account); the chat cannot guard them');
	return paths;
}

// Everything under the data root but the provider's own folder and what OPEN_DATA opens. Installed modules count before
// they have a folder.
function closedData(dataDir: string): string[] {
	const root = path.dirname(dataDir);
	const own = path.basename(dataDir);
	return [...new Set([...namesIn(root), ...installedModules()])].flatMap(name => {
		const open = OPEN_DATA[name];
		if (name === own || open === 'all') return [];
		const dir = path.join(root, name);
		return open ? namesIn(dir).filter(entry => !open.includes(entry)).map(entry => path.join(dir, entry)) : [dir];
	});
}

// Private run folders in the temp folder (`yena-<name>-<uid>`): the service's sockets and what other chats run in.
function runFolders(provider: string, tmp: string): string[] {
	const suffix = `-${uid()}`;
	const present = namesIn(tmp).filter(name => name.startsWith('yena-') && name.endsWith(suffix));
	return [...new Set([...present, ...['serve', ...installedModules()].map(name => `yena-${name}${suffix}`)])]
		.filter(name => name !== `yena-${provider}${suffix}`)
		.map(name => path.join(tmp, name));
}

const uid = (): string => (typeof process.getuid === 'function' ? String(process.getuid()) : 'user');

// What every chat keeps closed, whatever the rules files say: the data of yena and of its modules, yena's own state in
// the checkout, ssh keys and the private run folders. The provider's own data and run folder are left to it.
export async function sharedDenied(req: Pick<PolicyRequest, 'provider' | 'dataDir' | 'projectDir' | 'home' | 'tmp'>): Promise<string[]> {
	// The host's ssh-agent signs for the user; git in yena goes out through the account module instead.
	const agent = process.env['SSH_AUTH_SOCK'];
	const out = [
		...(await accountDenied(req.dataDir)),
		...closedData(req.dataDir),
		...['.yena', '.yenapi'].map(name => path.join(req.projectDir, name)),
		path.join(req.home ?? homedir(), '.ssh'),
		...runFolders(req.provider, req.tmp ?? tmpdir()),
		...(agent && path.isAbsolute(agent) ? [agent] : []),
	];
	return [...new Set(out.map(p => path.resolve(p)))];
}

export async function resolvePolicy(req: PolicyRequest, opts: {maxAgeMs?: number} = {}): Promise<PathPolicy> {
	const access = await req.projects?.read();
	// The index finds the project module itself (rules' own optional dependency).
	const index = rulesIndex(req.dataDir, {root: req.projectDir});
	const rules = await index.get({maxAgeMs: opts.maxAgeMs ?? INDEX_MAX_AGE_MS});
	const deny = [...(await sharedDenied(req)), ...rules.denyRead, ...(req.ownDenied ?? []), ...(req.reach?.closed() ?? [])];
	const uniq = (list: string[]): string[] => [...new Set(list)];
	return {
		writable: req.readOnly ? [] : uniq(access?.writable ?? []),
		readOnly: uniq([...rules.denyWrite, ...rules.rulesFiles, ...(req.ownReadOnly ?? [])]),
		deny: uniq(deny),
		askRead: uniq(rules.askRead),
		askWrite: uniq(rules.askWrite),
		rulesFiles: [...rules.rulesFiles],
		problems: [...rules.problems],
		truncated: rules.truncated,
		readOnlyChat: req.readOnly === true,
	};
}
