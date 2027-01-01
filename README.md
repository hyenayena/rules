# rules

Decides which files an assistant may read, change or export. It reads the `.yenarules` files, keeps an index of the paths they close, and gives every chat provider the same answer to "what may a chat touch".

| | |
|---|---|
| Category | `system` |
| Commands | `rules` |
| Skill | [skills/rules/SKILL.md](skills/rules/SKILL.md), how an assistant uses it |
| Depends on | `core`; optional: `project`, `account`, `claude`, `grok` |
| Data | `<YENA_DATA>/rules/index.json` (0600, folder 0700, paths only) |
| Not exported | everything (`@**`) |
| For other modules | `src/public.ts` |

**More detail:** [docs/chat-policy.md](docs/chat-policy.md), for work on a chat provider: the policy it gets and the tests it must pass.

## Commands

| Command | Assistant | What it does |
|---|---|---|
| `rules index` | safe | Rebuilds the index and lists the rules files with their state |
| `rules add [--file <path> \| --project <name>] <section> <pattern>…` | safe | Appends lines that close more; never a `!` line |
| `rules edit [--file <path> \| --project <name>]` | deny | Opens the file in your editor (`$VISUAL`, `$EDITOR`, `vi`). A missing `.yenarules` is created with its header. Afterwards it reindexes and reports malformed lines |

## The `.yenarules` file

Patterns are gitignore patterns under these sections:

| Section | Effect on the assistant |
|---|---|
| `[deny read]` | Cannot read the path. It is also never exported |
| `[ask read]` | Asks before reading |
| `[deny write]` | Cannot change the path |
| `[ask write]` | Asks before changing |
| `[deny export]` | The module's export list, see below |

The full format is in the md hub: `/data/md/architecture/claude/rules-files.md`.

### `@` lines: paths in a module's data folder

A leading `@` (after an optional `!`) means "relative to this module's data folder".

- It is valid only in the root `.yenarules` of a module repository (the parent folder is `modules` and `yena.json` is there). Anywhere else the line is malformed.
- `@/x` is malformed; `\@x` is a literal `@x`.

### `[deny export]`: what a module does not export

- `@` lines name data files that are not exported; the other lines name code files that are not packed.
- No header: none of the module's data is exported. An empty header: all of it may be.
- Until a module has the header, the old `export.deny` list of its `yena.json` is used. At start such a module gets the header and one `@` line per pattern, if its code folder is writable.
- The filters are registered with the host (`registerRulesProvider`, which only this module may call). Without this module no module data is exported.

### Git worktrees

A project's worktree (`<project>/.yena-worktrees/<name>`, made by `project worktree add`) is judged twice: as the path itself and as the same path of the project. So a rule tied to a folder (`/config/secret`) holds there too. The expansion walks each worktree with the project's rules.

## The index

`src/index-store.ts` rebuilds the index:

- at start;
- when a watched file or folder changes;
- when it is older than 15 s and a chat needs it;
- on `rules index`.

## For other modules

`src/public.ts` is pure and exports the engine, the index reader and `rulesLists`. `claude` imports it through `src/deps/rules.ts`.

The module is optional for the providers: `claude`, `gemini` and `grok` load it at runtime.

| State of `rules` | What a chat and `chat ask` do |
|---|---|
| Not installed | Run with no tools at all (no files, shell, web, console commands or agents) and say so |
| Installed, but too old to answer | Refuse to start |

## Code

| File | What it holds |
|---|---|
| `src/engine.ts` | Parses the files, judges a path (`rulesVerdict`), expands rules into concrete paths |
| `src/index-store.ts` | The index |
| `src/reach.ts` | What is closed to a chat that was given only some folders (`reachOf`) |
| `src/policy.ts` | The chat policy (`resolvePolicy`) |
| `src/conformance.ts` | The conformance kit for providers |
| `src/shell.ts` | Whether a shell line can only read (`onlyReads`) |
| `src/public.ts` | The entry for other modules |
