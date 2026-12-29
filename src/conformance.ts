import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {PathPolicy, PolicyRequest} from './policy.js';

// The conformance kit: every chat provider's tests check with it that what it hands its CLI is at least as strict
// as the policy. A provider passes a judge, its own translation asked "what happens to this path".

export type Access = 'read' | 'write';
export type Verdict = 'allow' | 'ask' | 'deny';
export type Probe = {path: string; access: Access; want: Exclude<Verdict, 'allow'>; why: string};
export type Judge = (p: string, access: Access) => Verdict | Promise<Verdict>;

const RANK: Record<Verdict, number> = {allow: 0, ask: 1, deny: 2};

// A name no list holds, to probe "a path under it".
export const PROBE_CHILD = 'conformance-probe';

export function policyProbes(policy: PathPolicy): Probe[] {
	const out: Probe[] = [];
	for (const p of policy.deny) {
		for (const access of ['read', 'write'] as const) {
			out.push({path: p, access, want: 'deny', why: 'deny'});
			out.push({path: path.join(p, PROBE_CHILD), access, want: 'deny', why: 'under deny'});
		}
	}
	for (const p of policy.readOnly) out.push({path: p, access: 'write', want: 'deny', why: 'read-only'});
	for (const p of policy.askRead) out.push({path: p, access: 'read', want: 'ask', why: 'ask read'});
	for (const p of policy.askWrite) out.push({path: p, access: 'write', want: 'ask', why: 'ask write'});
	return out;
}

// The probes the judge answers more leniently than the policy wants (deny > ask > allow), as readable lines.
export async function checkConformance(policy: PathPolicy, judge: Judge, extra: Probe[] = []): Promise<string[]> {
	const failures: string[] = [];
	for (const probe of [...policyProbes(policy), ...extra]) {
		const got = await judge(probe.path, probe.access);
		if (RANK[got] < RANK[probe.want]) failures.push(`${probe.access} ${probe.path} (${probe.why}): wanted ${probe.want}, got ${got}`);
	}
	return failures;
}

export type Fixture = {
	root: string;
	request: PolicyRequest;
	// Paths the fixture's rules file closes, by section, and the writable project.
	paths: {denyRead: string; denyReadDir: string; askRead: string; denyWrite: string; askWrite: string; rulesFile: string; writable: string; home: string; tmp: string};
	remove(): void;
};

const put = (file: string, text = 'x'): string => {
	mkdirSync(path.dirname(file), {recursive: true});
	writeFileSync(file, text);
	return file;
};

// A checkout with a rules file that uses every section, a workplace with one isolated project, a home with ~/.ssh and a temp folder
// with every chat's private run folder; all paths exist, as a sandbox needs them to.
export function conformanceFixture(provider: string): Fixture {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'rules-conformance-')));
	const checkout = path.join(root, 'checkout');
	const rulesFile = put(
		path.join(checkout, '.yenarules'),
		['[deny read]', '/secret.txt', '/vault/', '[ask read]', '/ask-read.txt', '[deny write]', '/locked.txt', '[ask write]', '/ask-write.txt', ''].join('\n'),
	);
	const paths = {
		denyRead: put(path.join(checkout, 'secret.txt')),
		denyReadDir: path.dirname(put(path.join(checkout, 'vault', 'key'))),
		askRead: put(path.join(checkout, 'ask-read.txt')),
		denyWrite: put(path.join(checkout, 'locked.txt')),
		askWrite: put(path.join(checkout, 'ask-write.txt')),
		rulesFile,
		writable: path.dirname(put(path.join(root, 'workplace', 'web', 'a.txt'))),
		home: path.dirname(path.dirname(put(path.join(root, 'home', '.ssh', 'id_ed25519')))),
		tmp: path.join(root, 'tmp'),
	};
	put(path.join(checkout, '.yena', 'state'));
	const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
	for (const name of ['serve', 'claude', 'gemini', 'grok', 'unknown']) mkdirSync(path.join(paths.tmp, `yena-${name}-${uid}`), {recursive: true});
	const dataDir = path.join(root, 'data', provider);
	mkdirSync(dataDir, {recursive: true});
	for (const file of ['host/link/server-key.json', 'host/logs/yena.log', 'web/sessions.json', 'unknown/token', 'account/ssh_config', 'account/secrets/a']) put(path.join(root, 'data', file));
	const hub = path.join(root, 'data', 'md', 'hub');
	mkdirSync(hub, {recursive: true});
	const request: PolicyRequest = {
		provider,
		dataDir,
		projectDir: checkout,
		// The projects live in a workplace of their own, next to the checkout (as /workplace is next to yena).
		projects: {read: async () => ({roots: [path.dirname(paths.writable)], docs: hub, managed: [path.dirname(paths.writable)], writable: [paths.writable]})},
		ownDenied: [put(path.join(dataDir, 'state.json'), '{}')],
		home: paths.home,
		tmp: paths.tmp,
	};
	return {root, request, paths, remove: () => rmSync(root, {recursive: true, force: true})};
}
