import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {conformanceFixture} from '../src/conformance.js';
import {rulesVerdict} from '../src/engine.js';
import {resolvePolicy} from '../src/policy.js';
import {reachOf, rulesLists} from '../src/public.js';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'reach-')));
const at = (...p: string[]): string => path.join(root, ...p);
for (const d of ['work/app/src', 'work/shop/docs', 'work/shop/src', 'hub/skills', 'hub/projects/app', 'hub/projects/shop', 'yena/src']) mkdirSync(at(d), {recursive: true});
writeFileSync(at('work/shop/key.txt'), 'x');
symlinkSync(at('work/shop'), at('work/app/link'));
after(() => rmSync(root, {recursive: true, force: true}));

const regions = [at('work'), at('hub')];

describe('reachOf', () => {
	it('closes every region but the folders that were opened', () => {
		const r = reachOf([at('work/app'), at('work/shop/docs'), at('hub/skills')], regions);
		for (const open of ['work/app/src/a.ts', 'work/shop/docs/a.md', 'hub/skills/x/SKILL.md', 'yena/src', 'elsewhere']) assert.equal(r.closes(at(open)), false, open);
		for (const shut of ['work', 'work/shop', 'work/shop/src/a.ts', 'work/shop/docs-old', 'work/new', 'hub', 'hub/projects/app/a.md']) assert.equal(r.closes(at(shut)), true, shut);
		assert.deepEqual(r.closed().sort(), [at('hub/projects'), at('work/shop/key.txt'), at('work/shop/src')].sort());
	});

	it('with nothing opened closes the whole regions', () => {
		assert.deepEqual(reachOf([], regions).closed(), regions);
	});

	it('does not open a region by a folder around it', () => {
		const r = reachOf([root, at('hub/skills')], regions);
		assert.equal(r.closes(at('work/shop/src')), true);
		assert.ok(r.closed().includes(at('work')));
		const nested = reachOf([at('work')], [at('work'), at('work/shop')]);
		assert.equal(nested.closes(at('work/app/src')), false);
		assert.equal(nested.closes(at('work/shop/src')), true, 'a region in a region is opened by itself');
		assert.deepEqual(nested.closed(), [at('work/shop')]);
	});

	it('opens a whole region by its own folder, and knows one by a link to it', () => {
		symlinkSync(at('work'), at('alias'));
		assert.equal(reachOf([at('alias')], regions).closes(at('work/shop/src')), false);
		assert.equal(reachOf([], [at('alias')]).closes(at('work/shop/src')), true);
	});
});

describe('a chat that was given only a part', () => {
	const fx = conformanceFixture('gemini');
	after(fx.remove);
	const reach = reachOf([at('work/app')], regions);

	it('has the rest in the deny list of its policy', async () => {
		const {deny} = await resolvePolicy({...fx.request, reach});
		for (const p of [at('work/shop'), at('hub')]) assert.ok(deny.includes(p), p);
		assert.ok(!deny.includes(at('work/app')));
		assert.ok(deny.includes(fx.paths.denyRead), 'the rules stay');
	});

	it('gets no for the rest, in words of its own, and the lists say the same', async () => {
		const scope = {roots: [at('yena')], reach: async () => reach};
		assert.deepEqual(await rulesVerdict(at('work/shop/src'), scope), {read: 'deny', write: 'deny', kind: 'not-given'});
		assert.notEqual((await rulesVerdict(at('work/app/src'), scope)).kind, 'not-given');
		assert.ok((await rulesLists(scope)).denyRead.includes(at('work/shop')));
	});
});
