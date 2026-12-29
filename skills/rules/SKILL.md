---
name: rules
description: Close files or folders to the assistant with .yenarules (deny or ask, for reading or writing) through the rules console command, and explain why a path is refused. Use when the user wants something kept private, protected or asked about, or when a read or write is refused by a rule.
commands: rules
---

# Rules for paths

`.yenarules` files say which paths you may not read or change, or only after a question. They are the user's. You may add
lines that close more; you never open a path, edit a rules file, or look for a way around a refusal.

## Close more
`rules add [--project <name> | --file <folder>] <section> <pattern>…` (console tool `mcp__yena__run_command`)

- `--project <name>`: the project's private rules, not in its repository. `--file <absolute folder>`: the `.yenarules` in
  that folder, which is committed with the code; its project must be isolated. Always name one of the two. Ask the user
  which when it matters who else sees the rule.
- Sections, one word with a dash: `deny-read` (closes writing too), `ask-read`, `deny-write`, `ask-write`, and
  `deny-export` (what an export of a yena module leaves out).
- Patterns are as in `.gitignore`, relative to the folder of the file or to the project: `secrets/`, `*.pem`,
  `/config/prod.yaml`, `**/fixtures/*.json`. No `!`, no `..`.
- A pattern without a slash matches at any depth; a leading `/` ties it to that folder; a trailing `/` means folders only.

Example: `rules add --project web deny-read /config/prod.yaml "*.key"`. Tell the user what you closed: only they can undo it.

## Look
- `rules index` reads the files again and lists them, malformed ones with the line and the problem.
- `project rules <name>` shows a project's private rules.

## When a path is refused
- A deny wins over an ask, and any file on the way down can deny. Tell the user which path and why you need it, and the
  exact change; they make it with `rules edit --project <name>` or `rules edit --file <folder>`.
- A malformed file closes its whole folder until the user fixes it: name the file and the line.
- An `ask write` path is changed with Edit or Write, which ask the user, not from Bash.
