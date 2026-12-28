/**
 * github-repository.ts: the GitHub `owner/name` an origin remote names, for the
 * default-OFF `githubRepository` capture opt-in.
 *
 * Strict by construction, because the answer leaves the machine. Only a literal
 * github.com or ssh.github.com host is GitHub here: GitHub Enterprise Server, a
 * `*.ghe.com` tenant, GitLab, and an SSH host alias all answer null, since a name
 * the reader cannot verify against GitHub is worse than no name. Userinfo is
 * dropped before anything is kept, so a token embedded in an https remote never
 * rides along. The result is lowercase and must match GITHUB_REPOSITORY_PATTERN,
 * or the answer is null.
 */
import { GITHUB_REPOSITORY_PATTERN } from "@seorak/types";

const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);
const URL_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);

/** `[user@]host:path`, the scp form git accepts for ssh remotes. */
const SCP_REMOTE = /^(?:[^@/:\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/;

/** The `owner/name` a remote names on GitHub, or null for anything else. */
export function githubRepositoryFromOrigin(remote: string): string | null {
  const value = remote.trim();
  let host: string;
  let path: string;
  const scp = value.includes("://") ? null : SCP_REMOTE.exec(value);
  if (scp !== null) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!URL_PROTOCOLS.has(url.protocol)) return null;
    host = url.hostname;
    path = url.pathname;
  }
  if (!GITHUB_HOSTS.has(host.toLowerCase())) return null;
  let repository = path.trim().toLowerCase().replace(/^\/+/, "").replace(/\/+$/, "");
  if (repository.endsWith(".git")) repository = repository.slice(0, -4);
  return GITHUB_REPOSITORY_PATTERN.test(repository) ? repository : null;
}
