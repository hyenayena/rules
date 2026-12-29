import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../../src/api.js';

export type ProjectAccess = {
	roots: string[];
	docs: string;
	managed: string[];
	writable: string[];
	stages?: Array<{path: string; project: string}>;
};

export type ProjectReader = {
	rulesFile?: (name: string) => string | undefined;
	read(): Promise<ProjectAccess | undefined>;
};

const ENTRY = new URL('../../../project/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../project/yena.json', import.meta.url);

const isReader = (v: unknown): v is ProjectReader => typeof (v as Partial<ProjectReader> | null)?.read === 'function';

export async function loadProjectReader(moduleDataDir: string, log?: Logger): Promise<ProjectReader | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	try {
		const mod = (await import(ENTRY.href)) as {accessReader?: (dataDir: string) => unknown};
		const reader = typeof mod.accessReader === 'function' ? mod.accessReader(moduleDataDir) : undefined;
		if (isReader(reader)) return reader;
		log?.warn('project module gives no list of projects; rules see only the modules');
	} catch (err) {
		log?.warn('project module not loaded; rules see only the modules', {err});
	}
	return undefined;
}
