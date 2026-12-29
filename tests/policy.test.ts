import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, beforeEach, describe, it} from 'node:test';
import {resetParseCache} from '../src/engine.js';
import {resetIndexMemo} from '../src/index-store.js';
import {checkConformance, conformanceFixture, PROBE_CHILD, type Verdict} from '../src/conformance.js';
import {resolvePolicy, sharedDenied} from '../src/policy.js';

beforeEach(() => {
	resetParseCache();
	resetIndexMemo();
});

const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';

describe('resolvePolicy', () => {
	const fx = conformanceFixture('gemini');
	after(fx.remove);

	it('puts the rules, the shared denies and the provider\'s own files in one policy', async () => {
		const policy = await resolvePolicy({...fx.request, ownReadOnly: ['/own/settings.json']});
		const {paths} = fx;
		assert.ok(policy.deny.includes(paths.denyRead));
		assert.ok(policy.deny.includes(paths.denyReadDir));
		assert.ok(policy.deny.includes(path.join(fx.request.projectDir, '.yena')));
		assert.ok(policy.deny.includes(path.join(paths.home, '.ssh')));
		assert.ok(policy.deny.includes(fx.request.ownDenied![0]!));
		assert.ok(policy.readOnly.includes(paths.denyWrite));
		assert.ok(policy.readOnly.includes(paths.rulesFile));
		assert.ok(policy.readOnly.includes('/own/settings.json'));
		assert.deepEqual(policy.askRead, [paths.askRead]);
		assert.deepEqual(policy.askWrite, [paths.askWrite]);
		assert.deepEqual(policy.writable, [paths.writable]);
		assert.equal(policy.readOnlyChat, false);
	});

	it('closes the other chats\' run folders, never the provider\'s own', async () => {
		const deny = await sharedDenied(fx.request);
		for (const name of ['claude', 'serve', 'grok']) assert.ok(deny.includes(path.join(fx.paths.tmp, `yena-${name}-${uid}`)), name);
		assert.ok(!deny.includes(path.join(fx.paths.tmp, `yena-gemini-${uid}`)));
	});

	it('closes the whole data root but the provider\'s own folder, the hub, the logs and the ssh config', async () => {
		const root = path.dirname(fx.request.dataDir);
		// Folders of modules that need not be installed here.
		for (const name of ['files', 'claude', 'grok']) mkdirSync(path.join(root, name), {recursive: true});
		writeFileSync(path.join(root, 'files', 'index.json'), '{}');
		const deny = await sharedDenied(fx.request);
		const closed = (rel: string) => deny.some(d => path.join(root, rel) === d || path.join(root, rel).startsWith(`${d}/`));
		for (const rel of ['host/link/server-key.json', 'web/sessions.json', 'account/secrets/a', 'claude/credentials.json', 'files/index.json', 'grok/home', 'unknown/token']) assert.ok(closed(rel), rel);
		for (const rel of ['md/hub', 'files/shared/f1-a.txt', 'host/logs/yena.log', 'account/ssh_config', 'gemini/state.json']) assert.ok(!closed(rel), rel);
		assert.ok(deny.includes(path.join(fx.paths.tmp, `yena-unknown-${uid}`)), 'a run folder of a module nobody listed');
	});

	it('leaves a provider its own data', async () => {
		const claudeData = path.join(path.dirname(fx.request.dataDir), 'claude');
		assert.ok(!(await sharedDenied({...fx.request, provider: 'claude', dataDir: claudeData})).includes(claudeData));
	});

	it('makes nothing writable in a read-only chat', async () => {
		const policy = await resolvePolicy({...fx.request, readOnly: true});
		assert.deepEqual(policy.writable, []);
		assert.equal(policy.readOnlyChat, true);
	});
});

describe('the conformance kit', () => {
	const fx = conformanceFixture('grok');
	after(fx.remove);

	it('passes a judge that follows the policy', async () => {
		const policy = await resolvePolicy(fx.request);
		const under = (p: string, list: string[]) => list.some(d => p === d || p.startsWith(`${d}/`));
		const judge = (p: string, access: 'read' | 'write'): Verdict => {
			if (under(p, policy.deny)) return 'deny';
			if (access === 'write' && policy.readOnly.includes(p)) return 'deny';
			if ((access === 'read' ? policy.askRead : policy.askWrite).includes(p)) return 'ask';
			return 'allow';
		};
		assert.deepEqual(await checkConformance(policy, judge), []);
	});

	it('reports a judge that misses a path under a denied folder, or lets an ask through', async () => {
		const policy = await resolvePolicy(fx.request);
		const failures = await checkConformance(policy, (p, access) => {
			if (p.endsWith(PROBE_CHILD)) return 'allow';
			if (access === 'read' && p === fx.paths.askRead) return 'allow';
			return 'deny';
		});
		assert.ok(failures.some(f => f.includes('under deny')));
		assert.ok(failures.some(f => f.includes(fx.paths.askRead)));
	});
});

it('the ssh-agent socket of the host is closed', async () => {
	const before = process.env['SSH_AUTH_SOCK'];
	process.env['SSH_AUTH_SOCK'] = '/run/agent.sock';
	try {
		const closed = await sharedDenied({provider: 'claude', dataDir: '/nowhere/claude', projectDir: '/nowhere/app'});
		assert.ok(closed.includes('/run/agent.sock'));
	} finally {
		if (before === undefined) delete process.env['SSH_AUTH_SOCK'];
		else process.env['SSH_AUTH_SOCK'] = before;
	}
});
