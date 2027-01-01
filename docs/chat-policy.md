# The chat policy

One answer to "what may a chat touch", for every chat provider. A provider only translates it into its CLI's enforcement and decides nothing itself. Back to the [README](../README.md).

## `resolvePolicy(request)`

`src/policy.ts` returns a `PathPolicy` with `writable`, `readOnly`, `deny`, `askRead`, `askWrite`, `rulesFiles`, `problems`, `truncated` and `readOnlyChat`. It combines:

- the expanded rules;
- the isolated projects;
- the provider's own files (`ownDenied`, `ownReadOnly`);
- `sharedDenied`, see below;
- `reach`: for a chat that works for another, everything of the projects and the hub that was not opened to it.

### `sharedDenied`: closed whatever the rules files say

- **Everything under the data root**, whatever modules are installed. A new module is closed without a word here. Open are only the md hub, the files chats pass to one another (`files/shared`), yena's logs and the ssh config git reads (`OPEN_DATA` in `src/policy.ts`).
- The secrets of `account`, from its `deniedPathsFor`, also before their files exist. An installed `account` that does not answer stops the chat.
- `<checkout>/.yena`, `<checkout>/.yenapi` and `~/.ssh`.
- Every private run folder in the temp folder, `yena-<name>-<uid>`: the other chats' and the service's, whose socket runs console commands as the user.
- The host's ssh-agent socket (`SSH_AUTH_SOCK`).

The provider's own secrets and run folder are left to the provider.

### `reachOf(read, regions)`: what was not given to the chat

A chat that works for another sees only the folders it was given (`Workspace.read` of `chat`). `reachOf` (`src/reach.ts`) takes those folders and the regions they are in: the project roots and the hub. `closes(path)` judges a path, `closed()` lists the closed paths that are there now, each as high up as it goes. A region is opened only by a folder in it or by itself, never by a folder around it.

- `rulesVerdict` and `rulesLists` use it through `RulesScope.reach`; its verdict has the kind `not-given`.
- `resolvePolicy` puts `closed()` into `deny`. A provider that can only list what it denies (gemini, grok) fixes the list when the chat opens: a project made later is not in it.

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

## Shell lines that only read (`onlyReads`)

`onlyReads(command, {cwd, mayRead})` in `src/shell.ts` lets a provider's auto mode run a shell line without its model check.

| Answer | Meaning |
|---|---|
| `true` | Every command is on a fixed list, its options change and run nothing, and `mayRead` allows every path it names |
| `false` | Not understood in full. It is no refusal: the usual check decides |

- Without `cwd` only absolute paths are understood, or relative ones after `cd /absolute &&`.
- Links are followed, and `mayRead` gets the real path too. `/proc`, `/sys` and `/dev` are never allowed.
- `grep -r` is allowed when `mayRead` allows every file under the folder (at most 500).
- Always `false`: `git` (a repository's config can run programs), `awk`, `jq`, `rg`, `xargs`, loops, variables, substitutions, redirections to a file.
- The provider must still apply its own deny and ask rules first.
