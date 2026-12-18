#!/usr/bin/env python3
"""Repository guardrails (see AGENTS.md sections 2 and 9).

Settings are at the top of the file: ENGLISH_ONLY, FORBIDDEN_RANGES, LOCALE_PATH,
COMMIT_TYPES, MAX_SUBJECT_LENGTH, MAX_PR_TITLE_LENGTH and
NON_IMPERATIVE_OPENERS.

Rules enforced:
  1. Everything in the repository is written in English (when ENGLISH_ONLY is
     True). Text in FORBIDDEN_RANGES is blocked everywhere except localization
     resource files, which may hold the product's translated UI strings.
  2. Secret files (.env, private keys, secrets/) are never committed.
  3. Commit subjects follow "<type>(<module>)[!]: <description>": at most
     MAX_SUBJECT_LENGTH characters, the description starting with a lowercase
     letter and not with a non-imperative word such as "added" or "fixes".
     A subject with "!" needs a "BREAKING CHANGE:" footer in the body.
     Pull request titles follow the same rule, at most MAX_PR_TITLE_LENGTH
     characters. See docs/commit-messages.md.

Modes:
  claude-hook        Claude Code PreToolUse hook. Reads the tool call as JSON
                     on stdin. Exit code 2 blocks the call and sends the reason
                     to Claude.
  pre-commit         Git pre-commit hook. Checks staged file names and contents.
  commit-msg FILE    Git commit-msg hook. Checks the whole commit message as
                     written, "#" lines included: git keeps them under -m and
                     -F, so skipping them would hide text from the check.
  pr-title FILE      CI check of a pull request title (one line in FILE); CI
                     runs the base branch's copy of this file.

Uses only the Python standard library.
"""

import json
import os
import re
import subprocess
import sys

# Set to False to turn off the English-only check (secret files and the commit
# format are still checked).
ENGLISH_ONLY = True

# Scripts that are blocked outside localization files. Add the scripts your team
# might type by accident (for example Cyrillic 0x0400-0x04FF, CJK 0x4E00-0x9FFF).
# Built from code points so this file itself stays plain ASCII.
FORBIDDEN_RANGES = (
    (0x0600, 0x06FF),  # Arabic
    (0x0750, 0x077F),  # Arabic Supplement
    (0x08A0, 0x08FF),  # Arabic Extended-A
    (0xFB50, 0xFDFF),  # Arabic Presentation Forms-A
    (0xFE70, 0xFEFC),  # Arabic Presentation Forms-B (stops before U+FEFF, the byte order mark)
    (0x0900, 0x097F),  # Devanagari
)
FORBIDDEN_SCRIPT = re.compile(
    "[" + "".join(f"{chr(low)}-{chr(high)}" for low, high in FORBIDDEN_RANGES) + "]"
)

# Commit subjects follow "<type>(<module>)[!]: <description>" (Conventional Commits).
# Keep in sync with AGENTS.md section 6 and docs/commit-messages.md.
COMMIT_TYPES = ("feat", "fix", "docs", "refactor", "test", "chore", "ci", "build", "perf", "style", "revert")
COMMIT_SUBJECT = re.compile(
    r"^(" + "|".join(COMMIT_TYPES) + r")\([a-z0-9]+(-[a-z0-9]+)*\)(?P<breaking>!?): (?P<description>\S.*)$"
)
# Subjects git writes itself: merges, reverts, and fixups that a rebase folds away.
GIT_MADE_SUBJECT = re.compile(r'^(Merge |Revert "|fixup! |squash! |amend! )')
# A pull request title becomes a commit on main as written, so only the title
# GitHub writes for a revert pull request is exempt.
GIT_MADE_PR_TITLE = re.compile(r'^Revert "')
# 72 keeps the subject whole in "git log --oneline", GitHub and email patches.
MAX_SUBJECT_LENGTH = 72
# A squash merge appends " (#NN)" to the title; 66 leaves room for six characters.
MAX_PR_TITLE_LENGTH = 66
# A small deny-list, not a grammar check: the most common non-imperative openers.
NON_IMPERATIVE_OPENERS = ("added", "adds", "fixed", "fixes", "updated", "updates")
# A subject with "!" must explain what breaks in a footer (Conventional Commits).
BREAKING_FOOTER = re.compile(r"^BREAKING[ -]CHANGE: \S", re.MULTILINE)

# Localization resource files may contain other languages. Keep in sync with
# AGENTS.md section 2. Only locales/ folders and translation data files; code
# files (.ts, .js, .py) stay under the English-only check. Change the language
# code (ur) to the ones your product ships.
LOCALE_PATH = re.compile(
    r"(^|/)locales?/"
    r"|(^|[/._-])ur([-_]pk)?\.(json|ya?ml|po|pot|arb|xliff|xlf|properties|strings|xml)$",
    re.IGNORECASE,
)

# Files that look like secrets. ".env.example" is allowed.
# This check is by file name only: a key pasted into a source file is not seen.
# Add a content scanner (gitleaks, or GitHub push protection) as the real backstop.
SECRET_PATH = re.compile(
    r"(^|/)\.env(\.(?!example$)[^/]+)?$"
    r"|\.(pem|key|p12|pfx|ppk|keystore|jks)$"
    r"|(^|/)(id_rsa|id_ecdsa|id_ed25519|id_dsa)$"
    r"|(^|/)(\.pypirc|\.netrc|\.pgpass|credentials\.json)$"
    r"|(^|/)service-account[^/]*\.json$"
    r"|(^|/)secrets/",
    re.IGNORECASE,
)

# Package manager settings files are often committed safely (for example pnpm
# options in .npmrc), so they are blocked only when they hold a credential.
CREDENTIAL_SETTINGS_PATH = re.compile(r"(^|/)\.(npmrc|yarnrc\.yml)$", re.IGNORECASE)
CREDENTIAL_SETTING = re.compile(r"_auth(Token)?\s*[=:]|_password\s*[=:]|npmAuthToken\s*:", re.IGNORECASE)

RULE = (
    "Repository rule: everything written to this repository must be in English "
    "(code, comments, docs, file names, commit messages). Other languages are allowed only "
    "in localization resource files such as locales/. See AGENTS.md section 2."
)


def first_violation(text):
    """Return (line number, line excerpt) of the first non-English script, or None."""
    if not ENGLISH_ONLY:
        return None
    for number, line in enumerate(text.splitlines(), 1):
        if FORBIDDEN_SCRIPT.search(line):
            return number, line.strip()[:120]
    return None


def repo_relative(path):
    """Path relative to the project root, with forward slashes."""
    root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    try:
        relative = os.path.relpath(os.path.abspath(path), root)
    except ValueError:  # Different drive on Windows.
        return path
    return relative.replace(os.sep, "/")


def claude_hook():
    try:
        call = json.load(sys.stdin)
    except json.JSONDecodeError:
        return 0  # Never break a tool call because of unexpected input.

    tool = call.get("tool_name", "")
    args = call.get("tool_input") or {}
    if tool == "Write":
        texts = [args.get("content", "")]
    elif tool == "Edit":
        texts = [args.get("new_string", "")]
    elif tool == "MultiEdit":
        texts = [edit.get("new_string", "") for edit in args.get("edits", [])]
    elif tool == "NotebookEdit":
        texts = [args.get("new_source", "")]
    else:
        return 0

    path = repo_relative(args.get("file_path") or args.get("notebook_path") or "")
    if path == ".." or path.startswith("../"):
        return 0  # Outside the repository: not governed by this rule.

    problems = []
    if ENGLISH_ONLY and FORBIDDEN_SCRIPT.search(path):
        problems.append("the file name contains non-English script")
    if not LOCALE_PATH.search(path):
        for text in texts:
            hit = first_violation(text or "")
            if hit:
                problems.append(f"non-English script in the new text, line {hit[0]}: {hit[1]}")
                break

    if problems:
        print(f"Blocked write to {path}: " + "; ".join(problems) + ".\n" + RULE, file=sys.stderr)
        return 2
    return 0


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout


def pre_commit():
    staged = git("diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z")
    problems = []
    language_problem = False
    for name in filter(None, staged.decode("utf-8", "replace").split("\0")):
        if SECRET_PATH.search(name):
            problems.append(f"{name}: looks like a secret file; secrets must never be committed")
            continue
        if ENGLISH_ONLY and FORBIDDEN_SCRIPT.search(name):
            problems.append(f"{name}: file name contains non-English script")
            language_problem = True
        if LOCALE_PATH.search(name):
            continue
        content = git("show", f":{name}")
        if CREDENTIAL_SETTINGS_PATH.search(name) and CREDENTIAL_SETTING.search(content.decode("utf-8", "replace")):
            problems.append(f"{name}: holds a registry credential; keep tokens in an environment variable instead")
            continue
        if b"\0" in content or content.startswith(b"%PDF-"):
            continue  # Binary file such as .docx, .png or .pdf: not checked.
        hit = first_violation(content.decode("utf-8", "replace"))
        if hit:
            problems.append(f"{name}:{hit[0]}: {hit[1]}")
            language_problem = True

    if problems:
        print("Commit blocked by repository guardrails:", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        if language_problem:
            print(RULE, file=sys.stderr)
        return 1
    return 0


def subject_problem(subject, body="", max_length=MAX_SUBJECT_LENGTH, needs_footer=True, git_made=GIT_MADE_SUBJECT):
    """Why a commit message breaks the commit convention (AGENTS.md section 6), or None.

    needs_footer is False for a pull request title: the merging agent writes the
    BREAKING CHANGE footer into the squash commit body. git_made lists the
    subjects git writes itself, which skip the other checks.
    """
    if git_made.match(subject):
        return None
    match = COMMIT_SUBJECT.match(subject)
    if not match:
        return (
            f'"{subject}" is not "<type>(<module>)[!]: <description>", '
            'for example "feat(accounts): suspend accounts (M1-4)"'
        )
    if len(subject) > max_length:
        return f"the subject is {len(subject)} characters; keep it to {max_length}"
    description = match.group("description")
    if not description[0].islower() or not description[0].isascii():
        return f'the description "{description}" must start with a lowercase letter'
    first_word = re.split(r"[^A-Za-z]", description, maxsplit=1)[0].lower()
    if first_word in NON_IMPERATIVE_OPENERS:
        return f'write the description in the imperative mood ("add", not "{first_word}")'
    if needs_footer and match.group("breaking") and not BREAKING_FOOTER.search(body):
        return 'the subject has "!", so the body needs a "BREAKING CHANGE: <what breaks>" footer'
    return None


def commit_msg(message_file):
    # Nothing is skipped: no "#" lines and no "git commit -v" scissors line, since
    # under -m and -F git keeps both, so skipping them would hide text from the check.
    with open(message_file, encoding="utf-8", errors="replace") as handle:
        lines = handle.read().splitlines()
    hit = first_violation("\n".join(lines))
    if hit:
        print(f"Commit blocked: the commit message must be in English (line {hit[0]}: {hit[1]}).", file=sys.stderr)
        print(RULE, file=sys.stderr)
        return 1
    start = next((index for index, line in enumerate(lines) if line.strip()), len(lines))
    subject = lines[start].rstrip() if start < len(lines) else ""
    return report_subject("Commit", subject_problem(subject, "\n".join(lines[start + 1 :])))


def pr_title(title_file):
    with open(title_file, encoding="utf-8", errors="replace") as handle:
        lines = handle.read().splitlines()
    hit = first_violation("\n".join(lines))
    if hit:
        print(f"Pull request title blocked: it must be in English ({hit[1]}).", file=sys.stderr)
        print(RULE, file=sys.stderr)
        return 1
    if len(lines) != 1:
        return report_subject("Pull request title", "the title must be exactly one line")
    problem = subject_problem(
        lines[0], max_length=MAX_PR_TITLE_LENGTH, needs_footer=False, git_made=GIT_MADE_PR_TITLE
    )
    return report_subject("Pull request title", problem)


def report_subject(what, problem):
    if not problem:
        return 0
    print(f"{what} blocked: {problem}.", file=sys.stderr)
    print(f"Types: {', '.join(COMMIT_TYPES)}. See docs/commit-messages.md.", file=sys.stderr)
    return 1


def main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    if mode == "claude-hook":
        return claude_hook()
    if mode == "pre-commit":
        return pre_commit()
    if mode == "commit-msg" and len(argv) > 2:
        return commit_msg(argv[2])
    if mode == "pr-title" and len(argv) > 2:
        return pr_title(argv[2])
    print(__doc__, file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv))
