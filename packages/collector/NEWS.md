# What's new in seorak

The release notes of this package. No command prints them. They ship INSIDE the
package, so nothing phones home for them and they work offline.

Format: one `## <version>` heading per release, matching `package.json`, newest
first. Bullets under it are the lines a reader sees. Keep them short, second
person, and about what changed for THEM, not what changed in the code.

## 0.4.0

- Captures Gemini CLI, Antigravity, Cursor, and OpenCode.
- Open local ingest (`POST /v1/ingest`, `seorak emit`, SDKs).
- Adds run verification, collision radar, and 13 MCP tools.
- Adds whole-machine load, footprint/reclaim, and local chat.
- Ships updated dashboard UI and clears MCP/zod advisories.

## 0.3.0

- Current Claude models are priced now, Opus 5 included.
- Tools can find a session they launched by its own id.
- Launched sessions can carry the launcher's name.

## 0.2.0

- One setup command now starts local capture.
- Hooks now follow the version you upgraded to.

## 0.1.1

- Unknown flags on init, start, stop, and session now fail.

## 0.0.0

- The board is a short paragraph now, not a grid of cells.
- /view switches it to a list, or a table of every project.
- up/down focuses one project, left/right changes the window.
- Cost says "at least" when a model has no public price.
