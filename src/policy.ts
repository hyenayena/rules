import {existsSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ProjectReader} from './deps/project.js';
import type {Problem} from './engine.js';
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

// Modules whose public entry says where their secrets are (`deniedPathsFor(moduleDataDir)`). Installed but silent
// stops the chat: its secrets cannot be guarded.
export const SECRET_OWNERS = ['account', 'claude', 'grok'] as const;

// Private run folders of chats and of the service in the temp folder (`yena-<name>-<uid>`).
export const RUN_FOLDERS = ['claude', 'serve', 'grok', 'gemini'] as const;

const MODULES = new URL('../../', import.meta.url);

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(s => typeof s === 'string' && s !== '');

async function ownerDenied(owner: string, moduleDataDir: string): Promise<string[]> {
	if (!existsSync(fileURLToPath(new URL(`${owner}/yena.json`, MODULES)))) return [];
	const mod = (await import(new URL(`${owner}/src/public.ts`, MODULES).href).catch(() => ({}))) as {deniedPathsFor?: (dir: string) => unknown};
	const paths = mod.deniedPathsFor?.(moduleDataDir);
	if (!isStringList(paths)) throw new Error(`The ${owner} module does not say where its secrets are (update it: mod install ${owner}); the chat cannot guard them`);
	return paths;
}

const uid = (): string => (typeof process.getuid === 'function' ? String(process.getuid()) : 'user');

// What every chat keeps closed, whatever the rules files say: other modules' secrets, yena's own state in the
// checkout, ssh keys and other chats' private run folders. The provider's own secrets and run folder are left to it.
export async function sharedDenied(req: Pick<PolicyRequest, 'provider' | 'dataDir' | 'projectDir' | 'home' | 'tmp'>): Promise<string[]> {
	const out: string[] = [];
	for (const owner of SECRET_OWNERS) if (owner !== req.provider) out.push(...(await ownerDenied(owner, req.dataDir)));
	out.push(path.join(req.projectDir, '.yena'), path.join(req.home ?? homedir(), '.ssh'));
	const tmp = req.tmp ?? tmpdir();
	for (const name of RUN_FOLDERS) if (name !== req.provider) out.push(path.join(tmp, `yena-${name}-${uid()}`));
	return [...new Set(out.map(p => path.resolve(p)))];
}

export async function resolvePolicy(req: PolicyRequest, opts: {maxAgeMs?: number} = {}): Promise<PathPolicy> {
	const access = await req.projects?.read();
	// The index finds the project module itself (rules' own optional dependency).
	const index = rulesIndex(req.dataDir, {root: req.projectDir});
	const rules = await index.get({maxAgeMs: opts.maxAgeMs ?? INDEX_MAX_AGE_MS});
	const deny = [...(await sharedDenied(req)), ...rules.denyRead, ...(req.ownDenied ?? [])];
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
