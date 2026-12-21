# Commit messages and signing

How to write commit messages and pull request titles in this repository, and how to sign commits. Owner decision 2026-12-18 (`docs/00-decision-log.md`). The parts marked **enforced** are checked by `.githooks/guardrails.py`: locally by the `commit-msg` hook, and in CI by the `pr-title` job on the title of each pull request (`docs/ci.md`). Pull requests are squash-merged, so branch commits never reach `main`; only the title and the squash body do, and CI does not check branch commits. The hook checks the whole message as written, `#` lines included, because git keeps them under `-m` and `-F`. Tests: `scripts/ci/guardrails.test.js`.

## Subject line

```text
<type>(<module>)[!]: <description> [(<task id>)]
```

- **Type** (enforced): `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `build`, `perf`, `style` or `revert`.
- **Module** (enforced): lowercase words joined by hyphens, for example `db`, `identity`, `repo`.
- **`!`** marks a breaking change; see [Breaking changes](#breaking-changes).
- **Description** (enforced in part): starts with a lowercase letter and is written in the imperative mood, as if completing "This commit will ...": `add`, not `added` or `adds`. The hook rejects the openers `added`, `adds`, `fixed`, `fixes`, `updated` and `updates`; other tenses are a review finding.
- **Task id** (optional): end with the milestone task in parentheses, for example `(M0-8)`.
- **Length** (enforced): the whole subject is at most 72 characters.
- Subjects that git writes itself (`Merge ...`, `Revert "..."`, `fixup!`, `squash!`, `amend!`) are allowed in branch commits. A pull request title may only use `Revert "..."` of these.

Good: `feat(db): add the migration runner (M0-7)`. Rejected: `feat(repo): Added stuff`.

**Pull request titles** follow the same rule, because the title becomes the squash commit subject on `main`. A squash merge appends ` (#NN)`, so a title is at most **66** characters (enforced in CI).

## Body

- Leave one blank line after the subject. Explain **why** the change is needed; the diff already shows what changed.
- Wrap lines at 72 characters.
- End with a `Refs: <task id>` trailer when the change belongs to a milestone task, for example `Refs: M0-7`.

## Squash commit on `main`

The repository allows squash merging only, so the squash commit body is the only commit body that lands on `main`. The merging agent writes it, and it follows the commit rules above: why the change was made, wrapped at 72, the `Refs: <task id>` trailer for a milestone task, and the `BREAKING CHANGE: <what breaks>` footer when the title has `!`. The merge procedure:

1. Write the exact squash message to a file: the subject is the pull request title plus ` (#NN)`, then a blank line, then the body (why, wrapped at 72, `Refs: <task id>`, and `BREAKING CHANGE: <what breaks>` when the title has `!`).
2. Run `python3 .githooks/guardrails.py commit-msg <file>` on it, and stop if it fails.
3. Only then merge with exactly that message: `gh pr merge <NN> --squash --subject "<title> (#NN)" --body "<body>"`. Never let GitHub fill in the message: its default squash body joins the branch commit messages.

## Merging the decision log

- `docs/00-decision-log.md` merges with git's union driver (`.gitattributes`), so when two branches both append rows, git keeps the rows from both sides instead of reporting a conflict.
- After any merge or rebase that touches the log, check it for duplicate rows and for date order, and fix both before pushing.

## Local hook tips

- The hook checks the whole message file, including the diff that `git commit -v` adds below its marker line. Commit `locales/` changes (the only place other languages are allowed) without `-v`, or the hook blocks the commit.
- If git's own `#` help lines in the commit editor are translated into another language, run git in English (`LANG=C git commit`), for the same reason.

## Breaking changes

When an API contract, a database contract or a setting changes in a way that can break other code, add `!` to the subject and a footer that says what breaks:

```text
feat(api)!: rename the tenant header

Clients sent the tenant in two headers; one name is enough.

BREAKING CHANGE: clients must send x-tenant instead of x-tenant-id.
Refs: M1-4
```

**Enforced:** a subject with `!` needs a `BREAKING CHANGE:` footer (`BREAKING-CHANGE:` also counts). The hook does not check the other direction; reviewers do.

## Sign your commits

A signed commit proves it came from the key you added to GitHub; GitHub then shows it as **Verified**. SSH signing reuses an SSH key, so no GPG setup is needed. Git 2.34 or newer.

1. Use an SSH key you already have, or create one: `ssh-keygen -t ed25519 -C "you@example.com"`.
   Protect the key with a passphrase, and load it into `ssh-agent` (`ssh-add ~/.ssh/id_ed25519`; on macOS `ssh-add --apple-use-keychain`) so you type the passphrase once per session, not on every commit.
2. Configure git (add `--global` to use it in every repository):

   ```sh
   git config gpg.format ssh
   git config user.signingkey ~/.ssh/id_ed25519.pub
   git config commit.gpgsign true
   ```

   `user.email` must be an email address that is verified on your GitHub account; otherwise GitHub shows the commit as **Unverified** even with a valid signature.

3. On GitHub: **Settings → SSH and GPG keys → New SSH key**, choose **Key type: Signing Key**, and paste the public key. A key added only as an authentication key does not verify signatures.
4. Check: push a commit and look for **Verified** next to it on GitHub. To verify locally too (`git log --show-signature -1`), tell git which keys to trust, or it reports that no allowed signers file is set:

   ```sh
   echo "$(git config user.email) $(cat ~/.ssh/id_ed25519.pub)" >> ~/.ssh/allowed_signers
   git config --global gpg.ssh.allowedSignersFile ~/.ssh/allowed_signers
   ```

**Not enforced yet.** The hooks do not check signatures. Once branch protection exists, `main` will require verified signatures; branch protection on a private repository needs the paid GitHub plan, which is an owner decision (see `docs/ci.md`, "Required checks on `main`").
