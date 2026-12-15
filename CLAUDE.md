@AGENTS.md

## Claude Code notes

- `AGENTS.md` above is the shared source of truth. Record durable project facts there and every decision in `docs/00-decision-log.md`, not only in personal memory, so other agents and teammates see them.
- Guardrails live in `.claude/settings.json`. Deny rules hold in every permission mode. If a rule or hook blocks you, fix the content or ask the user. Never work around a guardrail, and never edit `.claude/settings.json`, `.claude/hooks/`, `.claude/agents/`, `.claude/skills/` or `.githooks/` without the user's explicit approval.
- The language hook checks every Write and Edit. It cannot see text written through Bash, so never use shell redirection or heredocs to put non-English text into the repository.
- Sub-agents do not see the conversation. Brief them as described in `AGENTS.md` section 7.
- Personal overrides go in `.claude/settings.local.json`, which git ignores.
