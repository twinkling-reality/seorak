"""seorak_ingest.py - Zero-dependency Python 3.10+ emitter SDK for Seorak Open
Local Ingest (`POST /v1/ingest`, ADR 010; see `docs/specs/open-local-ingest.md`).

Uses ONLY the Python standard library (`urllib.request`, `urllib.error`,
`urllib.parse`, `json`, `hashlib`, `uuid`, `os`, `pathlib`, `datetime`, `re`,
`dataclasses`, `stat`, `subprocess`, `tempfile`, `typing`). Zero pip dependencies.

Privacy contract:
  - Raw file paths, directories, git remotes, prompts, shell commands, and diffs
    NEVER appear in any returned event dict or HTTP request payload.
  - Local paths passed to `salted_repo_id`, `salted_file_id`, `salted_dir_id`,
    `file_identity`, or `tool_call(file_path=...)` are canonicalized via
    `realpath`, hashed locally with `<SEORAK_DIR>/repo-salt`, and discarded.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
from typing import Any, Literal, Mapping, Sequence
import urllib.error
import urllib.parse
import urllib.request
import uuid

SEORAK_INGEST_SCHEMA_VERSION = 1
SEORAK_INGEST_MAX_EVENTS = 500
SEORAK_INGEST_MAX_BYTES = 524_288
SEORAK_DEFAULT_INGEST_URL = "http://127.0.0.1:4317/v1/ingest"

KNOWN_TOOL_NAMES: tuple[str, ...] = (
    "Task",
    "Bash",
    "BashOutput",
    "KillShell",
    "KillBash",
    "Glob",
    "Grep",
    "Read",
    "Edit",
    "MultiEdit",
    "Write",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "TodoWrite",
    "ExitPlanMode",
    "SlashCommand",
    "ListMcpResources",
    "ReadMcpResource",
    "Shell",
    "ApplyPatch",
)

_KNOWN_TOOL_SET = frozenset(KNOWN_TOOL_NAMES)
_SALTED_HASH_RE = re.compile(r"^[0-9a-f]{64}$")
_TEST_SEGMENT_RE = re.compile(r"(^|/)(__tests__|__mocks__|tests?|specs?)(/|$)")
_TEST_BASENAME_RE = re.compile(r"(\.(test|spec)\.[^.]+|_test\.[^.]+)$")

_GIT_ENV_KEYS_TO_SCRUB = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
)

_EXTENSION_CATEGORY: dict[str, str] = {
    "ts": "source", "tsx": "source", "mts": "source", "cts": "source",
    "js": "source", "jsx": "source", "mjs": "source", "cjs": "source",
    "py": "source", "pyi": "source", "rb": "source", "go": "source", "rs": "source",
    "java": "source", "kt": "source", "kts": "source", "swift": "source",
    "c": "source", "h": "source", "cpp": "source", "hpp": "source", "cc": "source",
    "cxx": "source", "hxx": "source", "hh": "source", "cs": "source", "php": "source",
    "sh": "source", "zsh": "source", "bash": "source", "fish": "source", "lua": "source",
    "vue": "source", "svelte": "source", "astro": "source", "html": "source", "htm": "source",
    "ipynb": "source",
    "css": "styles", "scss": "styles", "sass": "styles", "less": "styles", "styl": "styles",
    "md": "docs", "mdx": "docs", "rst": "docs", "adoc": "docs", "txt": "docs",
    "json": "config", "jsonc": "config", "yaml": "config", "yml": "config", "toml": "config",
    "ini": "config", "plist": "config", "env": "config", "properties": "config",
    "conf": "config", "lock": "config",
    "csv": "data", "tsv": "data", "sql": "data", "jsonl": "data", "ndjson": "data",
    "parquet": "data", "sqlite": "data", "db": "data",
}

_EXTENSION_LANGUAGE: dict[str, str] = {
    "ts": "typescript", "tsx": "typescript", "mts": "typescript", "cts": "typescript",
    "js": "javascript", "jsx": "javascript", "mjs": "javascript", "cjs": "javascript",
    "py": "python", "pyi": "python",
    "rs": "rust",
    "go": "go",
    "java": "java",
    "kt": "kotlin", "kts": "kotlin",
    "swift": "swift",
    "c": "c", "h": "c",
    "cpp": "cpp", "cxx": "cpp", "cc": "cpp", "hpp": "cpp", "hxx": "cpp", "hh": "cpp",
    "cs": "csharp",
    "rb": "ruby",
    "php": "php",
    "sh": "shell", "bash": "shell", "zsh": "shell", "fish": "shell",
    "lua": "lua",
    "html": "html", "htm": "html",
    "css": "css", "scss": "scss", "sass": "sass", "less": "less", "styl": "css",
    "sql": "sql",
    "md": "markdown", "mdx": "markdown",
    "json": "json", "jsonc": "json",
    "yaml": "yaml", "yml": "yaml",
    "toml": "toml",
    "vue": "vue",
    "svelte": "svelte",
}

SessionTurnOutcome = Literal["completed", "failed"]
VerificationCheckKind = Literal["test", "build", "typecheck", "lint"]
RunVerificationStatus = Literal[
    "clean", "stale_verification", "hygiene_warning", "unverified"
]


class SeorakIngestError(Exception):
    """Raised on client-side contract violations or HTTP ingest refusals."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class RepoIdentity:
    repo_id: str
    repo_label: str
    toplevel: str | None = None


@dataclass(frozen=True)
class FlushResult:
    accepted: int
    batches: int


def resolve_seorak_state_dir(state_dir: str | os.PathLike[str] | None = None) -> Path:
    raw = (
        str(state_dir)
        if state_dir is not None
        else os.environ.get("SEORAK_DIR") or os.path.join(os.path.expanduser("~"), ".seorak")
    )
    return Path(os.path.abspath(raw))


def resolve_local_path(target_path: str | os.PathLike[str]) -> str:
    """Resolve symlinks on the deepest existing ancestor (matching macOS `/private/var`)."""
    abs_path = os.path.abspath(os.fspath(target_path))
    cursor = abs_path
    tail: list[str] = []
    while not os.path.exists(cursor):
        parent = os.path.dirname(cursor)
        if parent == cursor:
            break
        tail.insert(0, os.path.basename(cursor))
        cursor = parent
    try:
        base = os.path.realpath(cursor) if os.path.exists(cursor) else cursor
        return os.path.join(base, *tail) if tail else base
    except OSError:
        return abs_path


# Far longer than a salt (64 hex characters); past it the file is not read.
_SALT_FILE_MAX_BYTES = 4_096

# What is taken from either end of a salt: exactly what JavaScript's trim() takes, which is how the
# collector and the TypeScript SDK trim it. Never a bare strip(): that leaves U+FEFF (a byte order
# mark) and takes U+001C to U+001F and U+0085, so one file would give this SDK a different salt.
_SALT_WHITE_SPACE = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)

# The salt each salt path gave this process, read or created: kept for the life of the process.
_KEPT_SALTS: dict[str, str] = {}

# The salt this process uses for a path whose file gave none, until the file gives one.
_OWN_SALTS: dict[str, str] = {}


def _keep_salt(salt_path: str, salt: str) -> str:
    _KEPT_SALTS[salt_path] = salt
    return salt


def _read_salt_file(salt_path: str) -> str | None:
    """The salt in `salt_path` when it is a regular file of at most
    `_SALT_FILE_MAX_BYTES` holding one; None otherwise. Never raises.

    The same reading as the collector's own (`src/git/identity.ts`), so both
    derive the same ids from one file. The file is opened without blocking and
    without making a terminal this process's controlling one, then checked to
    be a regular file on the open descriptor itself, so a FIFO in its place is
    never waited on. A link is opened only when this user owns it and what it
    names is a regular file, and the file it opens must be this user's, as
    fstat on the descriptor answers. A path that is neither a link nor a
    regular file is not opened at all. A salt this user owns that others could
    read is narrowed to owner-only through that same descriptor, never by path.
    Where the platform has no user ids, no file is this user's: no link is
    followed and nothing is narrowed, as where it has no fchmod.
    """
    getuid = getattr(os, "getuid", None)
    fchmod = getattr(os, "fchmod", None)
    uid = getuid() if getuid is not None else -1
    try:
        seen = os.lstat(salt_path)
    except (OSError, ValueError):
        seen = None
    through_link = False
    if seen is not None and stat.S_ISLNK(seen.st_mode):
        if seen.st_uid != uid:
            return None
        try:
            # What the link names, looked at before anything is opened. The fstat after the open still decides.
            if not stat.S_ISREG(os.stat(salt_path).st_mode):
                return None
        except OSError:
            return None
        through_link = True
    elif seen is not None and not stat.S_ISREG(seen.st_mode):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOCTTY", 0)
    if not through_link:
        flags |= getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(salt_path, flags)
    except (OSError, ValueError):
        return None
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            return None
        if through_link and opened.st_uid != uid:
            return None
        if fchmod is not None and opened.st_uid == uid and opened.st_mode & 0o077:
            try:
                fchmod(fd, 0o600)
            except OSError:
                pass  # Left as it is: reading goes on either way.
        # One byte past the bound says it is too long without reading the rest.
        data = os.read(fd, _SALT_FILE_MAX_BYTES + 1)
        if len(data) > _SALT_FILE_MAX_BYTES:
            return None
        return data.decode("utf-8", errors="replace").strip(_SALT_WHITE_SPACE) or None
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass  # Nothing more is read from it.


def _create_salt_in_place(salt_path: str, salt: str) -> str | None:
    """Create the salt file in place with an exclusive create: never one that
    exists, and never through a link. The salt, or None when the name is taken
    or nothing can be written.
    """
    data = salt.encode("utf-8")
    try:
        fd = os.open(salt_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            written = 0
            while written < len(data):
                written += os.write(fd, data[written:])
        finally:
            os.close(fd)
        return salt
    except OSError:
        return None


def _create_salt_file(salt_path: str) -> str | None:
    """Create the salt file whole, as the collector does: every byte is written
    to an owner-only temp file in the same folder and synced, then the temp
    file is hard-linked into place. A reader never sees the salt empty or
    part-written, and the link fails when the name is taken, so the first
    process to link wins and every other reads the winner's value back. Where
    hard links are not supported, or the platform has no call to make one, the
    salt is created in place with an exclusive create instead. Nothing that
    exists is replaced or written through, and the temp file is always removed.

    The salt when this process put it in place; None when another process did
    first, or nothing can be written.
    """
    salt = os.urandom(32).hex()
    data = salt.encode("utf-8")
    folder = os.path.dirname(salt_path)
    try:
        os.makedirs(folder, exist_ok=True)
    except (OSError, ValueError):
        return None
    link = getattr(os, "link", None)
    if link is None:
        return _create_salt_in_place(salt_path, salt)
    temp = os.path.join(folder, f".repo-salt.tmp-{os.getpid()}-{os.urandom(8).hex()}")
    made = False
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        made = True
        try:
            written = 0
            while written < len(data):
                written += os.write(fd, data[written:])
            os.fsync(fd)
        finally:
            os.close(fd)
        link(temp, salt_path)
        return salt
    except FileExistsError:
        if made:
            return None
    except OSError:
        pass
    finally:
        if made:
            try:
                os.unlink(temp)
            except OSError:
                pass  # Gone already, or the folder refuses: nothing more to do.
    # No hard link here, or the temp file could not be written: the exclusive create in place.
    return _create_salt_in_place(salt_path, salt)


def read_or_create_repo_salt(
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
) -> str:
    """Read `<state_dir>/repo-salt`, or create a `0o600` 32-byte hex salt whole
    when the file is absent. An explicit `salt` never touches the file and is
    never kept.

    The file is read and created exactly as the collector reads and creates it
    (see `_read_salt_file` and `_create_salt_file`), and never raises for
    anything about the file. A salt read or created is kept for the life of
    the process and never read again, so a fault later never changes this
    process's ids. When the file gives no salt and none can be created, this
    process uses one salt of its own for that path, reads the file again on
    each call (never creating it), and the first salt the file gives replaces
    its own once and is kept. Ids made from a salt of the process's own do not
    match the collector's.
    """
    if salt is not None:
        cleaned = salt.strip(_SALT_WHITE_SPACE)
        if not cleaned:
            raise SeorakIngestError("explicit salt option must not be empty")
        return cleaned

    salt_path = str(resolve_seorak_state_dir(state_dir) / "repo-salt")
    kept = _KEPT_SALTS.get(salt_path)
    if kept is not None:
        return kept
    own = _OWN_SALTS.get(salt_path)
    if own is not None:
        again = _read_salt_file(salt_path)
        if again is None:
            return own
        _OWN_SALTS.pop(salt_path, None)
        return _keep_salt(salt_path, again)
    existing = _read_salt_file(salt_path)
    if existing is not None:
        return _keep_salt(salt_path, existing)
    created = _create_salt_file(salt_path)
    if created is not None:
        return _keep_salt(salt_path, created)
    # Either another process put its salt in place between our read and our
    # create, or we cannot persist one. Prefer the persisted value if one is
    # now there: every process on this machine then converges on one salt.
    winner = _read_salt_file(salt_path)
    if winner is not None:
        return _keep_salt(salt_path, winner)
    # `setdefault` so two threads that get here together agree on one salt.
    return _OWN_SALTS.setdefault(salt_path, os.urandom(32).hex())


def salted_hash(
    seed: str,
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
) -> str:
    resolved_salt = read_or_create_repo_salt(salt=salt, state_dir=state_dir)
    digest = hashlib.sha256()
    digest.update(resolved_salt.encode("utf-8"))
    digest.update(b"\x00")
    digest.update(seed.encode("utf-8"))
    return digest.hexdigest()


def _run_isolated_git(cwd: str, args: Sequence[str]) -> str | None:
    if not os.path.exists(cwd):
        return None
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        {
            "GIT_OPTIONAL_LOCKS": "0",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_ATTR_NOSYSTEM": "1",
            "GIT_NO_LAZY_FETCH": "1",
            "GIT_ALLOW_PROTOCOL": "none",
            "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_GRAFT_FILE": "/dev/null/grafts",
        }
    )
    try:
        completed = subprocess.run(
            [
                "git",
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.attributesFile=/dev/null",
                *args,
            ],
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip()


def _normalize_origin_url(raw_origin: str) -> str:
    normalized = raw_origin.strip().lower()
    if normalized.endswith(".git"):
        normalized = normalized[:-4]
    if normalized.endswith("/"):
        normalized = normalized[:-1]
    return normalized


def _lookup_ledger_repo_id(
    state_dir: Path,
    root_key: str | None,
    origin: str | None,
    anchor_path: str,
) -> str | None:
    ledger_path = state_dir / "repo-identity.json"
    if not ledger_path.exists():
        return None
    try:
        parsed = json.loads(ledger_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict) or parsed.get("version") != 2:
        return None
    entries = parsed.get("entries")
    if not isinstance(entries, list):
        return None

    def root_conflicts(entry: dict[str, Any]) -> bool:
        entry_root = entry.get("rootKey")
        return (
            root_key is not None
            and isinstance(entry_root, str)
            and entry_root != root_key
        )

    if root_key is not None:
        for item in entries:
            if not isinstance(item, dict):
                continue
            rid = item.get("repoId")
            if isinstance(rid, str) and _SALTED_HASH_RE.match(rid) and item.get("rootKey") == root_key:
                return rid

    if origin is not None:
        for item in entries:
            if not isinstance(item, dict):
                continue
            rid = item.get("repoId")
            origins = item.get("origins")
            if (
                isinstance(rid, str)
                and _SALTED_HASH_RE.match(rid)
                and isinstance(origins, list)
                and origin in origins
                and not root_conflicts(item)
            ):
                return rid

    for item in entries:
        if not isinstance(item, dict):
            continue
        rid = item.get("repoId")
        toplevels = item.get("toplevels")
        if (
            isinstance(rid, str)
            and _SALTED_HASH_RE.match(rid)
            and isinstance(toplevels, list)
            and anchor_path in toplevels
            and not root_conflicts(item)
        ):
            return rid

    return None


def safe_label(path_or_name: str) -> str:
    """Extract a slash-free basename bounded to 255 characters."""
    parts = [seg for seg in re.split(r"[\\/]+", path_or_name) if seg]
    last = parts[-1] if parts else ""
    return last.replace("/", "").replace("\\", "")[:255]


def resolve_repo_identity(
    repo_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
    resolve_git: bool = True,
) -> RepoIdentity:
    resolved_salt = read_or_create_repo_salt(salt=salt, state_dir=state_dir)
    canonical = resolve_local_path(repo_path)

    toplevel: str | None = None
    origin: str | None = None
    root_key: str | None = None

    if resolve_git and os.path.exists(canonical):
        git_top = _run_isolated_git(canonical, ["rev-parse", "--show-toplevel"])
        if git_top:
            toplevel = resolve_local_path(git_top)
            raw_origin = _run_isolated_git(toplevel, ["config", "--get", "remote.origin.url"])
            if raw_origin:
                origin = _normalize_origin_url(raw_origin)
            shallow = _run_isolated_git(toplevel, ["rev-parse", "--is-shallow-repository"])
            if shallow != "true":
                roots_out = _run_isolated_git(toplevel, ["rev-list", "--max-parents=0", "HEAD"])
                if roots_out:
                    roots = sorted(
                        line.strip()
                        for line in roots_out.splitlines()
                        if re.match(r"^[0-9a-f]{7,40}$", line.strip())
                    )
                    if roots:
                        digest = hashlib.sha256()
                        digest.update(resolved_salt.encode("utf-8"))
                        digest.update(b"\x00root:")
                        digest.update(roots[0].encode("utf-8"))
                        root_key = digest.hexdigest()

    anchor_path = toplevel or canonical
    repo_label = safe_label(anchor_path)

    if salt is None:
        resolved_dir = resolve_seorak_state_dir(state_dir)
        matched = _lookup_ledger_repo_id(resolved_dir, root_key, origin, anchor_path)
        if matched is not None:
            return RepoIdentity(repo_id=matched, repo_label=repo_label, toplevel=toplevel)

    seed = origin if origin is not None else anchor_path
    digest = hashlib.sha256()
    digest.update(resolved_salt.encode("utf-8"))
    digest.update(b"\x00")
    digest.update(seed.encode("utf-8"))
    return RepoIdentity(repo_id=digest.hexdigest(), repo_label=repo_label, toplevel=toplevel)


def salted_repo_id(
    repo_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
    resolve_git: bool = True,
) -> str:
    return resolve_repo_identity(
        repo_path, salt=salt, state_dir=state_dir, resolve_git=resolve_git
    ).repo_id


def salted_file_id(
    file_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
) -> str:
    return salted_hash(resolve_local_path(file_path), salt=salt, state_dir=state_dir)


def salted_dir_id(
    dir_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
) -> str:
    return salted_hash(resolve_local_path(dir_path), salt=salt, state_dir=state_dir)


def derive_file_category(file_path: str | os.PathLike[str]) -> str:
    normalized = os.fspath(file_path).replace("\\", "/")
    base = os.path.basename(normalized)
    if _TEST_BASENAME_RE.search(base) or _TEST_SEGMENT_RE.search(normalized):
        return "test"
    dot = base.rfind(".")
    if dot <= 0:
        return "config" if base.startswith(".") else "other"
    ext = base[dot + 1 :].lower()
    return _EXTENSION_CATEGORY.get(ext, "other")


def derive_file_language(file_path: str | os.PathLike[str]) -> str | None:
    base = os.path.basename(os.fspath(file_path).replace("\\", "/"))
    dot = base.rfind(".")
    if dot <= 0:
        return None
    ext = base[dot + 1 :].lower()
    return _EXTENSION_LANGUAGE.get(ext)


def file_identity(
    file_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
    include_labels: bool = False,
) -> dict[str, str]:
    canonical = resolve_local_path(file_path)
    parent = os.path.dirname(canonical)
    result: dict[str, str] = {
        "fileId": salted_hash(canonical, salt=salt, state_dir=state_dir),
        "dirId": salted_hash(parent, salt=salt, state_dir=state_dir),
        "fileCategory": derive_file_category(canonical),
    }
    language = derive_file_language(canonical)
    if language is not None:
        result["fileLanguage"] = language
    if include_labels:
        result["fileLabel"] = safe_label(canonical)
        result["dirLabel"] = safe_label(parent)
    return result


def sanitize_model_id(raw_model: str) -> str:
    """Convert `:` / `/` and non-conformant chars into `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`."""
    replaced = re.sub(r"[:/\\]+", "-", raw_model.strip())
    replaced = re.sub(r"[^A-Za-z0-9._-]+", "-", replaced)
    replaced = re.sub(r"-+", "-", replaced)
    replaced = re.sub(r"^[^A-Za-z0-9]+", "", replaced)
    replaced = re.sub(r"[-._]+$", "", replaced)
    if not replaced:
        return "unknown-model"
    return replaced[:64]


def sanitize_agent_id(raw_agent: str) -> str:
    replaced = re.sub(r"[^A-Za-z0-9._-]+", "-", raw_agent.strip())
    replaced = re.sub(r"^[^A-Za-z0-9]+", "", replaced)
    if not replaced:
        raise SeorakIngestError(f'invalid agent identifier: "{raw_agent}"')
    return replaced[:64]


def sanitize_agent_version(raw_version: str | None = None) -> str:
    if not raw_version:
        return "unknown"
    cleaned = re.sub(r"[^0-9A-Za-z._+-]+", "-", raw_version.strip())
    return cleaned[:64] if cleaned else "unknown"


def sanitize_tool_name(raw_tool_name: str) -> str:
    trimmed = raw_tool_name.strip()
    if trimmed in _KNOWN_TOOL_SET:
        return trimmed
    if re.match(r"^mcp[_:./]", trimmed, flags=re.IGNORECASE) or trimmed.lower() == "mcp":
        return "mcp"
    if trimmed == "Agent":  # what Claude Code calls its launcher of subagents today
        return "Task"
    return "other"


def register_local_repo(
    repo_path: str | os.PathLike[str],
    *,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
    now_iso: str | None = None,
) -> dict[str, Any] | None:
    """Register a local git repository in `<state_dir>/repos.json`."""
    resolved = resolve_repo_identity(repo_path, salt=salt, state_dir=state_dir, resolve_git=True)
    if resolved.toplevel is None:
        return None

    target_dir = resolve_seorak_state_dir(state_dir)
    registry_path = target_dir / "repos.json"
    registry: dict[str, Any] = {}
    try:
        if registry_path.exists():
            loaded = json.loads(registry_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                registry = dict(loaded)
    except (OSError, ValueError):
        registry = {}

    registry[resolved.repo_id] = {
        "toplevel": resolved.toplevel,
        "repoLabel": resolved.repo_label,
        "lastSeenAt": now_iso or _iso_now(),
    }

    target_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="repos.json.", dir=str(target_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(registry, handle)
        os.replace(tmp_name, registry_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise

    return {
        "registered": True,
        "repoId": resolved.repo_id,
        "repoLabel": resolved.repo_label,
        "toplevel": resolved.toplevel,
    }


# ---------------------------------------------------------------------------
# Event Builders
# ---------------------------------------------------------------------------


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _normalize_timestamp(at: str | datetime | None) -> str:
    if at is None:
        return _iso_now()
    if isinstance(at, datetime):
        dt = at if at.tzinfo is not None else at.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    cleaned = at.strip()
    if not cleaned or len(cleaned) > 64:
        raise SeorakIngestError("invalid event timestamp")
    return cleaned


def _default_event_id() -> str:
    # The prefix keeps the event apart from those of an older Seorak, whose usage is left
    # out: under the name of an agent that Seorak reads itself, a bare UUID marks one of them.
    return f"ext-{uuid.uuid4()}"


def _bounded_id(value: str, name: str) -> str:
    trimmed = value.strip()
    if not (1 <= len(trimmed) <= 256):
        raise SeorakIngestError(f"{name} must be 1..256 characters")
    return trimmed


def _salted_digest(value: str, name: str) -> str:
    if not _SALTED_HASH_RE.match(value):
        raise SeorakIngestError(f"{name} must be a 64-character lowercase hex digest")
    return value


def _non_neg_int(value: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise SeorakIngestError(f"{name} must be a non-negative integer")
    return value


def _hour_writes(item: Mapping[str, Any]) -> dict[str, int]:
    """The part of `cacheWriteTokens` that Claude keeps for one hour, if the item names it."""
    if item.get("cacheWrite1hTokens") is None:
        return {}
    hour_writes = _non_neg_int(item["cacheWrite1hTokens"], "models.cacheWrite1hTokens")
    if hour_writes > int(item.get("cacheWriteTokens", 0)):
        raise SeorakIngestError(
            "cacheWrite1hTokens is a part of cacheWriteTokens and cannot be more"
        )
    return {"cacheWrite1hTokens": hour_writes}


def _non_neg_number(value: int | float, name: str) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        raise SeorakIngestError(f"{name} must be a non-negative number")
    return value


def session_start(
    *,
    session_id: str,
    repo_id: str,
    repo_label: str,
    agent: str,
    agent_version: str | None = None,
    capabilities: Mapping[str, Any] | None = None,
    branch_work_type: str | None = None,
    github_repository: str | None = None,
    parent_session_id: str | None = None,
    root_session_id: str | None = None,
    depth: int | None = None,
    started_into_full_machine: bool | None = None,
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    event: dict[str, Any] = {
        "kind": "session.start",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "repoId": _salted_digest(repo_id, "repo_id"),
        "repoLabel": safe_label(repo_label),
        "agent": sanitize_agent_id(agent),
        "agentVersion": sanitize_agent_version(agent_version),
    }
    if capabilities is not None:
        event["capabilities"] = dict(capabilities)
    if branch_work_type is not None:
        event["branchWorkType"] = branch_work_type
    if github_repository is not None:
        event["githubRepository"] = github_repository
    if parent_session_id is not None:
        event["parentSessionId"] = _bounded_id(parent_session_id, "parent_session_id")
    if root_session_id is not None:
        event["rootSessionId"] = _bounded_id(root_session_id, "root_session_id")
    if depth is not None:
        checked_depth = _non_neg_int(depth, "depth")
        if checked_depth > 64:
            raise SeorakIngestError("session.start depth must be in 0..64")
        event["depth"] = checked_depth
    if started_into_full_machine is not None:
        event["startedIntoFullMachine"] = bool(started_into_full_machine)
    return event


def session_prompt(
    *,
    session_id: str,
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    return {
        "kind": "session.prompt",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
    }


def session_turn(
    *,
    session_id: str,
    outcome: SessionTurnOutcome = "completed",
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    if outcome not in ("completed", "failed"):
        raise SeorakIngestError(f'invalid session.turn outcome: "{outcome}"')
    return {
        "kind": "session.turn",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "outcome": outcome,
    }


def tool_call(
    *,
    session_id: str,
    tool_name: str,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    cost_usd: int | float = 0,
    errored: bool | None = None,
    models: Sequence[Mapping[str, Any]] | None = None,
    lines_added: int | None = None,
    lines_removed: int | None = None,
    file_path: str | os.PathLike[str] | None = None,
    include_file_labels: bool = False,
    salt: str | None = None,
    state_dir: str | os.PathLike[str] | None = None,
    file_id: str | None = None,
    dir_id: str | None = None,
    file_category: str | None = None,
    file_label: str | None = None,
    dir_label: str | None = None,
    file_language: str | None = None,
    verification_kind: VerificationCheckKind | None = None,
    verification_passed: bool | None = None,
    also_passed_kinds: Sequence[VerificationCheckKind] | None = None,
    unresolved_kinds: Sequence[VerificationCheckKind] | None = None,
    undo_kind: str | None = None,
    spawned_session_id: str | None = None,
    spawned_session_ids: Sequence[str] | None = None,
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    derived = (
        file_identity(
            file_path,
            salt=salt,
            state_dir=state_dir,
            include_labels=include_file_labels,
        )
        if file_path is not None
        else {}
    )
    resolved_file_id = file_id or derived.get("fileId")
    resolved_dir_id = dir_id or derived.get("dirId")
    resolved_category = file_category or derived.get("fileCategory")
    resolved_language = file_language or derived.get("fileLanguage")
    resolved_file_label = file_label or derived.get("fileLabel")
    resolved_dir_label = dir_label or derived.get("dirLabel")

    event: dict[str, Any] = {
        "kind": "tool.call",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "toolName": sanitize_tool_name(tool_name),
        "inputTokens": _non_neg_int(input_tokens, "input_tokens"),
        "outputTokens": _non_neg_int(output_tokens, "output_tokens"),
        "cacheReadTokens": _non_neg_int(cache_read_tokens, "cache_read_tokens"),
        "cacheWriteTokens": _non_neg_int(cache_write_tokens, "cache_write_tokens"),
        "costUsd": _non_neg_number(cost_usd, "cost_usd"),
    }
    if errored is not None:
        event["errored"] = bool(errored)
    if models:
        event["models"] = [
            {
                "model": sanitize_model_id(str(item["model"])),
                "inputTokens": _non_neg_int(int(item.get("inputTokens", 0)), "models.inputTokens"),
                "outputTokens": _non_neg_int(int(item.get("outputTokens", 0)), "models.outputTokens"),
                "cacheReadTokens": _non_neg_int(
                    int(item.get("cacheReadTokens", 0)), "models.cacheReadTokens"
                ),
                "cacheWriteTokens": _non_neg_int(
                    int(item.get("cacheWriteTokens", 0)), "models.cacheWriteTokens"
                ),
                **_hour_writes(item),
                "costUsd": _non_neg_number(float(item.get("costUsd", 0.0)), "models.costUsd"),
            }
            for item in models
        ]
    if lines_added is not None:
        event["linesAdded"] = _non_neg_int(lines_added, "lines_added")
    if lines_removed is not None:
        event["linesRemoved"] = _non_neg_int(lines_removed, "lines_removed")
    if resolved_file_id is not None:
        event["fileId"] = _salted_digest(resolved_file_id, "file_id")
    if resolved_dir_id is not None:
        event["dirId"] = _salted_digest(resolved_dir_id, "dir_id")
    if resolved_category is not None:
        event["fileCategory"] = resolved_category
    if resolved_file_label is not None:
        event["fileLabel"] = safe_label(resolved_file_label)
    if resolved_dir_label is not None:
        event["dirLabel"] = safe_label(resolved_dir_label)
    if verification_kind is not None:
        event["verificationKind"] = verification_kind
    if verification_passed is not None:
        event["verificationPassed"] = bool(verification_passed)
    if also_passed_kinds:
        event["alsoPassedKinds"] = list(dict.fromkeys(also_passed_kinds))
    if unresolved_kinds:
        event["unresolvedKinds"] = list(dict.fromkeys(unresolved_kinds))
    if resolved_language is not None:
        event["fileLanguage"] = resolved_language
    if undo_kind is not None:
        event["undoKind"] = undo_kind
    sanitized_spawned_ids: list[str] = []
    if spawned_session_ids is not None:
        seen_spawned: set[str] = set()
        for raw_id in spawned_session_ids:
            clean_id = _bounded_id(raw_id, "spawned_session_ids")
            if clean_id not in seen_spawned:
                seen_spawned.add(clean_id)
                sanitized_spawned_ids.append(clean_id)
        if len(sanitized_spawned_ids) > 64:
            raise SeorakIngestError("spawned_session_ids must contain at most 64 entries")
    if spawned_session_id is not None:
        event["spawnedSessionId"] = _bounded_id(spawned_session_id, "spawned_session_id")
    elif sanitized_spawned_ids:
        event["spawnedSessionId"] = sanitized_spawned_ids[0]
    if len(sanitized_spawned_ids) >= 2:
        event["spawnedSessionIds"] = sanitized_spawned_ids
    return event


def session_tokens(
    *,
    session_id: str,
    models: Sequence[Mapping[str, Any]],
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    if not (1 <= len(models) <= 16):
        raise SeorakIngestError("session.tokens models must contain 1..16 entries")
    formatted: list[dict[str, Any]] = []
    for item in models:
        model_raw = str(item["model"])
        input_tok = item.get("inputTokens", item.get("input_tokens", 0))
        output_tok = item.get("outputTokens", item.get("output_tokens", 0))
        cache_read = item.get("cacheReadTokens", item.get("cache_read_tokens", 0))
        cache_write = item.get("cacheWriteTokens", item.get("cache_write_tokens", 0))
        formatted.append(
            {
                "model": sanitize_model_id(model_raw),
                "inputTokens": _non_neg_int(int(input_tok), "inputTokens"),
                "outputTokens": _non_neg_int(int(output_tok), "outputTokens"),
                "cacheReadTokens": _non_neg_int(int(cache_read), "cacheReadTokens"),
                "cacheWriteTokens": _non_neg_int(int(cache_write), "cacheWriteTokens"),
            }
        )
    return {
        "kind": "session.tokens",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "models": formatted,
    }


def session_integrity(
    *,
    session_id: str,
    repo_id: str,
    repo_label: str,
    receipt: Mapping[str, Any],
    rescued_from_session_id: str | None = None,
    rescued_from_agent: str | None = None,
    rescued_files_count: int | None = None,
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    has_session = rescued_from_session_id is not None
    has_agent = rescued_from_agent is not None
    has_count = rescued_files_count is not None
    if has_session != has_agent or has_session != has_count:
        raise SeorakIngestError(
            "rescued_from_session_id, rescued_from_agent, and rescued_files_count must all be set together or all omitted"
        )
    if has_session and rescued_from_session_id == session_id:
        raise SeorakIngestError("session.integrity cannot rescue itself")

    hygiene_in = receipt.get("hygiene") or {}
    verified_kinds: list[str] = []
    for kind in receipt.get("verifiedKinds", []):
        if kind not in verified_kinds:
            verified_kinds.append(str(kind))

    last_passed = receipt.get("lastVerificationPassed")
    event: dict[str, Any] = {
        "kind": "session.integrity",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "repoId": _salted_digest(repo_id, "repo_id"),
        "repoLabel": safe_label(repo_label),
        "receipt": {
            "status": str(receipt["status"]),
            "editCalls": _non_neg_int(int(receipt.get("editCalls", 0)), "editCalls"),
            "verifiedKinds": verified_kinds,
            "verificationRunsTotal": _non_neg_int(
                int(receipt.get("verificationRunsTotal", 0)), "verificationRunsTotal"
            ),
            "verificationRunsPassed": _non_neg_int(
                int(receipt.get("verificationRunsPassed", 0)), "verificationRunsPassed"
            ),
            "lastVerificationPassed": None if last_passed is None else bool(last_passed),
            "unverifiedEditsAfterCheck": _non_neg_int(
                int(receipt.get("unverifiedEditsAfterCheck", 0)),
                "unverifiedEditsAfterCheck",
            ),
            "hygiene": {
                "diffInspected": bool(hygiene_in.get("diffInspected", False)),
                "testFilesDeleted": _non_neg_int(
                    int(hygiene_in.get("testFilesDeleted", 0)), "testFilesDeleted"
                ),
                "testCasesDeleted": _non_neg_int(
                    int(hygiene_in.get("testCasesDeleted", 0)), "testCasesDeleted"
                ),
                "skipsAdded": _non_neg_int(
                    int(hygiene_in.get("skipsAdded", 0)), "skipsAdded"
                ),
                "suppressionsAdded": _non_neg_int(
                    int(hygiene_in.get("suppressionsAdded", 0)), "suppressionsAdded"
                ),
                "editThrashFiles": _non_neg_int(
                    int(hygiene_in.get("editThrashFiles", 0)), "editThrashFiles"
                ),
                "assertionsWeakened": _non_neg_int(
                    int(hygiene_in.get("assertionsWeakened", 0)), "assertionsWeakened"
                ),
                "gateFilesModified": _non_neg_int(
                    int(hygiene_in.get("gateFilesModified", 0)), "gateFilesModified"
                ),
                "emptyCatchesAdded": _non_neg_int(
                    int(hygiene_in.get("emptyCatchesAdded", 0)), "emptyCatchesAdded"
                ),
            },
        },
    }
    if has_session:
        checked_count = _non_neg_int(int(rescued_files_count or 0), "rescued_files_count")
        if checked_count < 1:
            raise SeorakIngestError("rescued_files_count must be >= 1")
        event["rescuedFromSessionId"] = _bounded_id(
            str(rescued_from_session_id), "rescued_from_session_id"
        )
        event["rescuedFromAgent"] = sanitize_agent_id(str(rescued_from_agent))
        event["rescuedFilesCount"] = checked_count
    return event


def session_end(
    *,
    session_id: str,
    reason: str = "other",
    event_id: str | None = None,
    at: str | datetime | None = None,
) -> dict[str, Any]:
    return {
        "kind": "session.end",
        "eventId": _bounded_id(event_id or _default_event_id(), "event_id"),
        "sessionId": _bounded_id(session_id, "session_id"),
        "at": _normalize_timestamp(at),
        "reason": reason,
    }


# ---------------------------------------------------------------------------
# Transport Client (`SeorakIngestClient`)
# ---------------------------------------------------------------------------


def _validate_operator_bearer(raw_token: str | None) -> str | None:
    if raw_token is None:
        return None
    cleaned = re.sub(r"^Bearer\s+", "", raw_token.strip(), flags=re.IGNORECASE)
    if not cleaned:
        return None
    if cleaned.startswith("srkx_") or cleaned.startswith("srmcp_"):
        raise SeorakIngestError(
            "refusing read-scoped integration token (srkx_/srmcp_) on POST /v1/ingest; "
            "use loopback without a token or a self-hosted operator credential"
        )
    return cleaned


def _normalize_ingest_url(raw_url: str | None) -> str:
    candidate = (raw_url or SEORAK_DEFAULT_INGEST_URL).strip()
    parsed = urllib.parse.urlsplit(candidate)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise SeorakIngestError(f'invalid ingest URL: "{candidate}"')
    path = parsed.path if parsed.path not in ("", "/") else "/v1/ingest"
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, path, parsed.query, parsed.fragment))


@dataclass
class SeorakIngestClient:
    """Zero-dependency HTTP batch emitter for Seorak `POST /v1/ingest`."""

    url: str = SEORAK_DEFAULT_INGEST_URL
    bearer_token: str | None = None
    device_id: str = "seorak-sdk-py"
    collector_version: str = "0.3.0"
    max_batch_events: int = SEORAK_INGEST_MAX_EVENTS
    max_batch_bytes: int = SEORAK_INGEST_MAX_BYTES
    timeout_seconds: float = 5.0
    _queue: list[dict[str, Any]] = field(default_factory=list, init=False, repr=False)

    def __post_init__(self) -> None:
        self.url = _normalize_ingest_url(self.url)
        self.bearer_token = _validate_operator_bearer(self.bearer_token)
        self.max_batch_events = min(SEORAK_INGEST_MAX_EVENTS, max(1, int(self.max_batch_events)))
        self.max_batch_bytes = min(
            SEORAK_INGEST_MAX_BYTES, max(1024, int(self.max_batch_bytes))
        )
        self.timeout_seconds = max(0.1, float(self.timeout_seconds))

    @property
    def pending_count(self) -> int:
        return len(self._queue)

    def enqueue(self, events: Mapping[str, Any] | Sequence[Mapping[str, Any]]) -> None:
        if isinstance(events, Mapping):
            self._queue.append(dict(events))
        else:
            self._queue.extend(dict(ev) for ev in events)

    def flush(self) -> FlushResult:
        if not self._queue:
            return FlushResult(accepted=0, batches=0)
        pending = list(self._queue)
        self._queue.clear()
        return self.send(pending)

    def send(self, events: Sequence[Mapping[str, Any]]) -> FlushResult:
        if not events:
            return FlushResult(accepted=0, batches=0)
        payloads = self._partition_batches(events)
        accepted = 0
        for body in payloads:
            accepted += self._post_envelope(body)
        return FlushResult(accepted=accepted, batches=len(payloads))

    def _serialize_envelope(self, events: Sequence[Mapping[str, Any]]) -> bytes:
        envelope = {
            "schemaVersion": SEORAK_INGEST_SCHEMA_VERSION,
            "collectorVersion": self.collector_version,
            "deviceId": self.device_id,
            "events": list(events),
        }
        return json.dumps(envelope, separators=(",", ":")).encode("utf-8")

    def _partition_batches(self, events: Sequence[Mapping[str, Any]]) -> list[bytes]:
        payloads: list[bytes] = []
        current: list[Mapping[str, Any]] = []

        for event in events:
            single = self._serialize_envelope([event])
            if len(single) > self.max_batch_bytes:
                raise SeorakIngestError(
                    f"single event {event.get('eventId', '<unknown>')} exceeds "
                    f"{self.max_batch_bytes}-byte ingest limit"
                )
            if len(current) >= self.max_batch_events:
                payloads.append(self._serialize_envelope(current))
                current = [event]
                continue
            candidate = [*current, event]
            encoded = self._serialize_envelope(candidate)
            if len(encoded) > self.max_batch_bytes:
                payloads.append(self._serialize_envelope(current))
                current = [event]
            else:
                current = candidate

        if current:
            payloads.append(self._serialize_envelope(current))
        return payloads

    def _post_envelope(self, body: bytes) -> int:
        headers: dict[str, str] = {
            "Content-Type": "application/json; charset=utf-8",
        }
        if self.bearer_token is not None:
            headers["Authorization"] = f"Bearer {self.bearer_token}"

        req = urllib.request.Request(
            self.url,
            data=body,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as resp:
                status = resp.status
                raw = resp.read().decode("utf-8")
        except urllib.error.HTTPError as exc:
            err_detail = f"HTTP {exc.code}"
            try:
                err_json = json.loads(exc.read().decode("utf-8"))
                if isinstance(err_json, dict) and isinstance(err_json.get("error"), str):
                    err_detail = err_json["error"]
            except Exception:
                pass
            raise SeorakIngestError(
                f"POST {self.url} failed ({exc.code}): {err_detail}",
                status=exc.code,
            ) from exc
        except (urllib.error.URLError, TimeoutError) as exc:
            reason = getattr(exc, "reason", str(exc))
            raise SeorakIngestError(f"POST {self.url} failed: {reason}") from exc

        if status < 200 or status >= 300:
            raise SeorakIngestError(f"POST {self.url} failed ({status})", status=status)

        try:
            parsed = json.loads(raw)
        except ValueError:
            return 0
        if isinstance(parsed, dict) and isinstance(parsed.get("accepted"), int):
            return int(parsed["accepted"])
        return 0
