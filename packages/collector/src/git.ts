/**
 * git.ts — the SINGLE entry point to the collector's git layer.
 *
 * The implementation lives in `git/`, split at the seams the module actually has:
 *
 *   git/runner.ts        the only spawnSync in `git/`; both guarded readers
 *   git/identity.ts      the machine salt, saltedHash, and the ledger-anchored repoId
 *   git/repo-state.ts    gitContext, toplevel, HEAD, branch names, commit counting
 *   git/work-tree.ts     the guarded reads of file content: status, diff, Git LFS
 *   git/numstat.ts       --numstat parsing + the generated-file ignore globs
 *   git/momentum.ts      the NET-change momentum capture and its env resolvers
 *   git/session-delta.ts uncommitted counts + the LOCAL session start cursor
 *   git/history.ts       the commit watcher's walk and its cold-start seed
 *   git/folders.ts       a repository's worktrees, branches, and what was committed where
 *   git/run-commits.ts   which commits a run made, and what they changed
 *   git/line-survival.ts blame-based on-branch survival
 *
 * This file is a re-export FACADE and holds no logic. Nothing outside `git/` may
 * import `git/*` directly — `test/split-module-boundary.test.ts` enforces that, so
 * there is exactly one path to every function here and no second working path.
 *
 * PRIVACY (unchanged by the split, and asserted per module): the git layer reads the
 * working tree but NEVER returns or emits a path, a diff, a commit message, or any
 * code text. Callers receive COUNTS + enums + a salted repo id + a basename-only
 * label. The only strings that leave this machine are `repoLabel` (the last path
 * segment) and the opaque `repoId` hash — never the absolute path, never the origin
 * url, never a branch name, never a raw sha.
 */
export {
  askOnceForEachRepo,
  githubRepositoryOf,
  githubRepositorySteps,
  type LocatedRepo,
  locateFolder,
  locateRepo,
  lookUpRepoIdentity,
  repoIdentity,
  repoIdentityForReading,
  repoIdentityOrCwd,
} from "./git/identity.ts";
export { forgetKeptSaltsForTests, readOrCreateSalt, saltedHash, saltedHasher } from "./salt.ts";
export {
  branchSteps,
  commitsBetween,
  commitsBetweenSteps,
  contextSteps,
  currentBranch,
  defaultBranch,
  gitContext,
  gitContextIfAnswered,
  hasKeptWork,
  headAtSteps,
  headSha,
  headShaAt,
  readHeadAt,
  lacksDiffBase,
  readGitContext,
  repoToplevel,
  type Checkout,
  checkoutOf,
  STATUS_LIMIT_MS,
} from "./git/repo-state.ts";
export {
  type AnyGuard,
  arePointers,
  awaitSteps,
  changedOnDisk,
  contentGuard,
  contentGuardSteps,
  type ChangedPaths,
  changedPaths,
  diffsAsText,
  filteredPaths,
  finishSteps,
  ifGitAnswers,
  ifStepsAnswered,
  type GitSteps,
  hasUnseenChange,
  hiddenFiles,
  isBinaryOnDisk,
  isLfsPointer,
  NUL_BEFORE_RE,
  pathBytes,
  pathText,
  readRegularFile,
  sizeOnDisk,
  stagedDiff,
  textDiffs,
  trackedFiles,
  untrackedFiles,
  watchSteps,
} from "./git/work-tree.ts";
export { resolveNumstatPath } from "./git/numstat.ts";
export {
  buildGitMomentum,
  captureMomentum,
  momentumEnabled,
  momentumIgnoreGlobs,
  momentumWindowDays,
  readGitMomentum,
  type MomentumCounts,
} from "./git/momentum.ts";
export {
  addToStart,
  captureSessionDelta,
  commitsWithEarlier,
  diffShaOnRecord,
  diffsLeftOpen,
  editedWithoutStartIn,
  forgetSessionStartCount,
  forgetSessionStartGit,
  isOfStart,
  isWordOfReceipt,
  noteCheckoutOfEdit,
  type SessionStartGit,
  sessionsIn,
  type OpenCheckout,
  GIT_WAS_SILENT,
  peekSessionStartGit,
  readSessionStartGit,
  type RecordedSessionStart,
  sessionDiffBase,
  sessionsOfCheckout,
  type SessionsOfCheckout,
  type SessionDeltaCounts,
  type UncommittedCounts,
  uncountedElsewhere,
  uncountedIn,
  uncommittedCounts,
  uncommittedSteps,
  writeSessionStartGit,
} from "./git/session-delta.ts";
export {
  changedFiles,
  type CommitFileChange,
  type CommitNode,
  commitsSince,
  type FileChange,
  filesOfMerge,
  listCommits,
  type ObservedCommit,
  readCommits,
  seedLastCommitAt,
} from "./git/history.ts";
export {
  type BranchCommits,
  changeOfBranch,
  changesOf,
  filesInDiff,
  runCommits,
  type RunCommits,
} from "./git/run-commits.ts";
export {
  addedLines,
  type Branch,
  cutOffAt,
  filesOfCommit,
  gitFolders,
  hasNoCommit,
  hasObject,
  type HeadLog,
  type HeadMove,
  isRebasing,
  leftEveryBranch,
  listWorktrees,
  listBranches,
  readHeadLog,
  rootCommit,
  type Worktree,
  worktreesOnDisk,
} from "./git/folders.ts";
export {
  type AttributedBlame,
  blameAttributedLines,
  captureAttributedSurvival,
  captureSurvivalByBranch,
  type LineSurvivalResult,
} from "./git/line-survival.ts";
