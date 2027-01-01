import {type Expansion, expandRules, type RulesScope} from './engine.js';
import {resetParseCache} from './engine.js';
import {resetIndexMemo} from './index-store.js';

export {
	type Expansion,
	type Level,
	type Problem,
	type RulesScope,
	type RulesVerdict,
	type Section,
	entriesInside,
	exportVerdict,
	loadRules,
	parseRules,
	RULES_FILE,
	rulesVerdict,
	SECTIONS,
} from './engine.js';
export {INDEX_MAX_AGE_MS, type RulesIndexReader, type RulesLists, rulesIndex} from './index-store.js';

export function resetRulesCaches(): void {
	resetParseCache();
	resetIndexMemo();
}

export async function rulesLists(scope: RulesScope, opts: {maxAgeMs?: number; force?: boolean} = {}): Promise<Expansion> {
	const [lists, reach] = await Promise.all([scope.index ? scope.index.get(opts) : expandRules(scope), scope.reach?.()]);
	return reach ? {...lists, denyRead: [...lists.denyRead, ...reach.closed()]} : lists;
}

export {type PathPolicy, type PolicyRequest, resolvePolicy, sharedDenied} from './policy.js';
export {type Access, checkConformance, conformanceFixture, type Fixture, type Judge, policyProbes, type Probe, PROBE_CHILD, type Verdict} from './conformance.js';
export {type Reach, reachOf} from './reach.js';
export {onlyReads, type ReadCheck} from './shell.js';
