# The chat policy

One answer to "what may a chat touch", for every chat provider. A provider only translates it into its CLI's enforcement and decides nothing itself. Back to the [README](../README.md).

## `resolvePolicy(request)`

`src/policy.ts` returns a `PathPolicy` with `writable`, `readOnly`, `deny`, `askRead`, `askWrite`, `rulesFiles`, `problems`, `truncated` and `readOnlyChat`. It combines:

- the expanded rules;
- the isolated projects;
- the provider's own files (`ownDenied`, `ownReadOnly`);
- `sharedDenied`, see below.

### `sharedDenied`: closed whatever the rules files say

- The secrets of `account`, `claude` and `grok`, from each module's `deniedPathsFor`. A module that is installed but does not answer stops the chat.
- `<checkout>/.yena` and `~/.ssh`.
- The other chats' private run folders, `/tmp/yena-<claude|serve|grok|gemini>-<uid>`.

The provider's own secrets and run folder are left to the provider.

## How each provider enforces it

| Provider | Enforcement |
|---|---|
| `claude` | Hooks, settings and its sandbox |
| `gemini` | The admin policy and bubblewrap |
| `grok` | Its permission rules and sandbox profile |

## The conformance kit

`src/conformance.ts` keeps a provider from silently dropping a path. Every provider's tests run it (`tests/conformance.test.ts`; in claude `tests/rules-conformance.test.ts`), so a new provider, or a change to one, fails when it misses something.

1. `conformanceFixture(provider)` builds a checkout whose `.yenarules` uses every section, a workplace with an isolated project, a home with `~/.ssh`, and every run folder.
2. `checkConformance(policy, judge)` asks the provider's translation (the judge) about every denied path and a path under it, every read-only path and every ask path.
3. It lists what the judge answers more leniently than the policy (deny > ask > allow).
