import {readdirSync, realpathSync} from 'node:fs';
import path from 'node:path';

const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

export type Reach = {
	/** The folders the chat sees only in part: the projects, their stages and the hub. */
	regions: readonly string[];
	/** Inside a region, and not in a folder that is open. Takes a real path. */
	closes(real: string): boolean;
	/**
	 * The closed paths that are there now, each as high up as it goes, for a provider that can only list what it denies.
	 * Links are left out: where they lead is judged by itself.
	 */
	closed(): string[];
};

const realOf = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		// quiet: what is not there stays closed under the name it was given
		return path.resolve(p);
	}
};

/** What is closed to a chat that was given only some folders (`read`) of the regions. */
export function reachOf(read: readonly string[], regionDirs: readonly string[]): Reach {
	const regions = [...new Set(regionDirs.map(realOf))];
	const open = read.map(realOf);
	// An open folder opens only what is in its own region: yena's checkout may hold the projects, or a project the hub.
	const regionOf = (p: string): string | undefined => regions.filter(r => within(p, r)).sort((a, b) => b.length - a.length)[0];
	const isOpen = (p: string, region = regionOf(p)): boolean => region !== undefined && open.some(o => within(p, o) && within(o, region));
	const walk = (dir: string): string[] => {
		if (isOpen(dir)) return [];
		if (!open.some(o => within(o, dir))) return [dir];
		let entries;
		try {
			entries = readdirSync(dir, {withFileTypes: true});
		} catch {
			// quiet: a folder that is not there or cannot be listed shows nothing to the chat either
			return [];
		}
		return entries.filter(e => !e.isSymbolicLink()).flatMap(e => {
			const p = path.join(dir, e.name);
			if (regions.includes(p)) return [];
			return e.isDirectory() ? walk(p) : isOpen(p) ? [] : [p];
		});
	};
	return {
		regions,
		closes: real => {
			const region = regionOf(real);
			return region !== undefined && !isOpen(real, region);
		},
		closed: () => [...new Set(regions.flatMap(walk))],
	};
}
