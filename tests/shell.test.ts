import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';
import {rm} from 'node:fs/promises';
import {onlyReads} from '../src/shell.js';

let base = '';
let root = '';
before(async () => {
	base = await realpath(await mkdtemp(path.join(tmpdir(), 'shell-')));
	root = path.join(base, 'app');
	await mkdir(path.join(root, 'src'), {recursive: true});
	await mkdir(path.join(root, 'closed'));
	await mkdir(path.join(root, 'dash'));
	await mkdir(path.join(root, 'out'));
	await writeFile(path.join(root, 'src/a.ts'), 'a');
	await writeFile(path.join(root, 'src/b.ts'), 'b');
	await writeFile(path.join(root, 'closed/.env'), 's');
	await writeFile(path.join(root, 'dash/-ofile'), '');
	await writeFile(path.join(base, 'secret'), 's');
	await symlink(path.join(base, 'secret'), path.join(root, 'link'));
	await symlink(path.join(base, 'secret'), path.join(root, 'out/x.ts'));
});
after(() => rm(base, {recursive: true, force: true}));

const mayRead = (p: string): boolean => (p === root || p.startsWith(`${root}/`)) && !p.endsWith('.env');
const reads = (command: string, cwd: string | undefined = root): Promise<boolean> => onlyReads(command, {...(cwd !== '' && {cwd}), mayRead});

test('lines that only read need no judge', async () => {
	for (const c of [
		"sed -n '80,160p' src/a.ts",
		'cd src 2>/dev/null; sed -n "1,2p;5p" a.ts',
		'cd src && wc -l *.ts && grep -n "^import\\|^function" a.ts b.ts | head -50',
		'find . -path ./node_modules -prune -o -type f -print | head -50; cat src/a.ts src/b.ts; echo ----; ls -la src 2>&1 | tail -n +2',
		"find src \\( -name '*.ts' -o -name '*.tsx' \\) ! -name a.ts",
		'grep -rn --include=*.ts "x" src | grep -v b | cut -c1-200 | sort -u | uniq -c',
		'cat src/a.ts \\\n  src/b.ts',
		"echo 'rm -rf / $(x) > y'",
		"grep -c 'costs $5' src/a.ts",
		'grep "foo$" src/a.ts',
		'diff -u src/a.ts src/b.ts',
		`cat ${'{root}'}/src/a.ts`.replace('{root}', root),
	])
		assert.equal(await reads(c), true, c);
});

test('whatever can write, run or send goes to the judge', async () => {
	for (const c of [
		'', 'rm -rf src', 'cat src/a.ts > b', 'cat src/a.ts >> b', 'cat src/a.ts >/dev/nullx', 'cat src/a.ts 2>err', 'echo x >| b', 'echo x &>b', 'cat < src/a.ts',
		'cat src/a.ts | tee b', 'cat src/a.ts | sh', 'cat src/a.ts & rm b', 'cat src/a.ts |& sh', 'cat src/a.ts\nrm b', 'cat src/a.ts;rm b', 'cat src/a.ts&&rm b', 'ls||rm b',
		'echo $(rm b)', 'echo "$(rm b)"', 'echo `rm b`', 'echo "`rm b`"', 'cat $HOME/x', 'cat "$F"', 'cat "${F}"', "cat $'x'", 'cat <(rm b)', '(rm b)', '{ rm b; }', 'ls {a,b}',
		'sort -o b src/a.ts', 'sort -uo b src/a.ts', 'sort --output=b src/a.ts', 'sort --compress-program=sh src/a.ts', 'sort -T /x src/a.ts', 'uniq src/a.ts b',
		'sed -i s/a/b/ src/a.ts', "sed -n 'w b' src/a.ts", "sed -n '1e rm b' src/a.ts", "sed -n '1p;w b' src/a.ts", "sed -n -e 1p -e 'w b' src/a.ts", "sed 's/a/b/' src/a.ts", "sed '1p' src/a.ts", 'sed -ni 1p src/a.ts',
		'find . -delete', 'find . -exec rm {} +', 'find . -fprint b', 'find . -ok rm', 'find . -name *.ts', 'find -L .',
		'git status', 'git -C src log', "awk 'BEGIN{system(\"rm b\")}'", 'xargs rm', 'env', 'env rm b', 'printenv', 'X=1 cat src/a.ts', 'PATH=. ls', './cat src/a.ts', '/bin/cat src/a.ts',
		'curl https://x', 'node -e 1', 'npm test', 'tail -f src/a.ts', 'for f in a; do rm $f; done', 'cat src/a.ts &&', 'cat "src/a.ts', 'c\\at src/a.ts; r\\m b', '! rm b', 'cat src/a.ts # x',
		'cd dash && sort *', 'cd dash && cat ./*; sort *', 'grep -f src/a.ts src/b.ts', 'grep -R x src', 'wc --files0-from=src/a.ts', 'file -C -m src/a.ts', 'md5sum -c src/a.ts', 'tree -o b',
		'x'.repeat(5000), 'ls;'.repeat(100),
	])
		assert.equal(await reads(c), false, JSON.stringify(c.slice(0, 80)));
});

test('a path the chat may not read goes to the judge, however it is reached', async () => {
	for (const c of [
		`cat ${base}/secret`, 'cat ../secret', 'cat src/../../secret', 'cat ~/x', 'cat link', 'cat out/*', 'cat out/x.ts', 'cat l*', 'cat closed/.env', 'cat closed/.e*', 'cat closed/?env', 'cd closed && cat .*', "cat clo'sed'/.\\env",
		'grep -r x .', 'grep -r x', 'grep -rn x closed', 'grep -rn x out', 'diff closed src', 'diff src src',
		'cat /proc/self/environ', 'cat /dev/tty', 'cd /proc/self && cat environ',
		`cd ${base} && cat secret`, `cd ${base}; cat secret`, 'cd .. && cat secret', 'cd - && cat a', 'cd && cat a',
	])
		assert.equal(await reads(c), false, c);
	const all = (command: string): Promise<boolean> => onlyReads(command, {cwd: root, mayRead: () => true});
	for (const c of ['cat /proc/self/environ', 'cat /dev/sda', 'cd /proc/self; cat environ']) assert.equal(await all(c), false, c);
});

test('a relative path is looked at from every folder the line can be in', async () => {
	const may = (allowed: string[]) => (command: string) => onlyReads(command, {cwd: '/a', mayRead: p => allowed.includes(p)});
	assert.equal(await may(['/b', '/b/f'])('cd /b && cat f'), true);
	for (const c of ['cd /b; cat f', 'cd /b || cat f', 'cat /b/f || cd /b && cat f', 'cd /b && cat f; cat f', 'cd /b && cat f || cat f', 'cat /b/f | cd /b && cat f', 'cd /b | cat f'])
		assert.equal(await may(['/b', '/b/f'])(c), false, c);
	assert.equal(await may(['/b', '/b/f', '/a/f'])('cd /b; cat f'), true);
});

test('with no known folder only absolute paths are understood', async () => {
	const unknown = (command: string) => onlyReads(command, {mayRead});
	assert.equal(await unknown(`cat ${root}/src/a.ts`), true);
	assert.equal(await unknown(`cd ${root} && cat src/a.ts`), true);
	assert.equal(await unknown('cat src/a.ts'), false);
	assert.equal(await unknown(`cd ${root}; cat src/a.ts`), false);
	assert.equal(await unknown('find -name x'), false);
	assert.equal(await unknown('cat *'), false);
	assert.equal(await unknown('ls -la'), false);
});
