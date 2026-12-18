# Review checklist

What every code review of this repository checks, whether a person or an AI reviewer does it. The rules live in `AGENTS.md` (section 4, domain invariants) and `.claude/rules/`. The `domain-reviewer` and `security-reviewer` agents apply this list in depth.

## Blockers

- **Domain invariants:** anything that breaks a rule in `AGENTS.md` section 4.
- **Tenant walls:** a query not scoped to its tenant, or an endpoint without a cross-tenant test.
- **Permissions:** an endpoint without a role check, or a sensitive action without its approval and audit entry.
- **API contract:** a breaking change inside a published API version, or a state-changing endpoint that is not safe to retry.
- **Boundaries:** a module importing another module's internals, or business code calling an outside company directly.
- **Secrets and personal data:** a secret in code or config, or real personal data in tests.
- **Scope:** work outside the approved task list or the current phase.

## Should fix

- Rules without tests.
- Settings not listed in `.env.example`.
- A decision made in the change but not recorded in `docs/00-decision-log.md`.
- A comment that no longer matches the code, a bare TODO, commented-out code, or missing TSDoc on an export.
- A commit subject or pull request title that breaks `docs/commit-messages.md` (titles at most 66 characters), or a breaking change without `!` and a `BREAKING CHANGE:` footer.

Formatting and lint style are left to the formatter and linter, not to reviewers.
