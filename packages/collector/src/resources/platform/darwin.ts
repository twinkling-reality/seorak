/**
 * The darwin platform adapter (ADR 011 decision 5). The only module in the
 * ledger that names APFS, lsof, osascript, or Finder preferences.
 *
 * Private bytes come from APFS's private-size attribute, read with
 * getattrlistbulk through JavaScript for Automation (`/usr/bin/osascript`,
 * part of every macOS install), so the ledger needs no native helper and no
 * new dependency. Paths go in argv, resumed walks' states go in on stdin, and
 * a JSON result comes back; one call measures many roots in order; any
 * failure is null, never a guess. Files are never opened: only directory listings and attributes are read, dataless
 * (iCloud evicted) files are counted without being read, and dataless
 * directories are never entered.
 *
 * Each listing also gives every entry's device and file id, and every
 * folder's entry count and mount status, as its volume keeps them. A folder
 * on another device than the root, or that its volume marks a mount point, is
 * never entered, and neither is one whose volume gives no mount status: the
 * device alone may not show a mount, so volumes without mount status never
 * measure complete. A root that is a mount point lists nothing. A listing
 * shorter than its folder's count is unreadable: a listing can stop early
 * with no error (long Hangul names, whose decomposed form outgrows the name
 * limit, stop one at 306 names). Each leaves the item's size unknown. A volume
 * that keeps no count checks nothing.
 *
 * A folder is opened by a path with no link anywhere in it (O_NOFOLLOW_ANY):
 * every root is the privacy guard's resolved path, and every name below it
 * came from a listing that found a folder, so a link in the path was put
 * there since, and the folder is unreadable. That covers a folder moved out
 * of the tree and reached again through a link left in its place above. The
 * device and file id of what was opened (fgetattrlist on the descriptor the
 * listing reads) must also be the ones its listing found, or the folder is
 * unreadable. A kernel that did not know the flag would follow every link
 * without saying so, so each spawn first opens /var, a link on every macOS,
 * the same way: if that opens, no folder of the spawn is listed.
 *
 * Folders macOS guards behind a privacy prompt (Desktop, Documents, Downloads,
 * iCloud Drive, app containers, the Trash, mounted volumes, and the like) are
 * never read, not even when a registered repo lives inside one. The one
 * privacy guard (../privacy.ts) answers for the root before anything is
 * spawned, resolving symlinks so the walk starts from the real folder, and its
 * folded roots are checked again for every directory a walk reaches, so a walk
 * never enters one on its way down, in any case or Unicode form.
 */
import { existsSync, lstatSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { createPrivacyGuard } from "../privacy.ts";
import { CREDENTIAL_NAME_SOURCES, folded, matchKey } from "../protection.ts";
import { runCapture } from "./exec.ts";
import { parseLsofFiles, parseLsofListen } from "./lsof.ts";
import { readProcessTable } from "./ps.ts";
import {
  isWithin,
  type MeasureItem,
  type MeasureOptions,
  type ProcessTableReader,
  type PlatformAdapter,
  type ProcessSnapshot,
  type SnapshotOptions,
  type SyncState,
} from "./types.ts";
import { bareRepositoryShape, checkoutName, hasDeferredFolders, nameTest, resumableWalk, WALK_STATE_VERSION, walkTree, type WalkResult, type WalkState } from "./walker.ts";

export const OSASCRIPT = "/usr/bin/osascript";
export const LSOF = "/usr/sbin/lsof";

/** The most lsof output one process snapshot may hold in memory. */
export const LSOF_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;

/** Time osascript may take to start before the walk's own budget begins. */
const STARTUP_GRACE_MS = 2_000;

/**
 * The most directory entries one ordinary measure spawn lists. A walk the cap
 * stops stops exactly as one the budget stops: unfinished, resumed by the
 * next spawn. A directory holding more entries than this waits for an
 * oversize spawn of its own (MEASURE_SPAWN_DECODE_BYTES). Entries alone do
 * not bound memory: 10,000 names of 255 CJK characters, listed with no cost
 * cap, held 72 MB.
 */
export const MEASURE_SPAWN_ENTRY_CAP = 10_000;

/**
 * What one measure spawn may hold, counted as the bytes of every window it
 * decodes and MEASURE_DECODE_OVERHEAD_BYTES a decode, plus
 * MEASURE_WALK_WEIGHT times what its walks hold:
 * - the walks it carries in, by their stored states' JSON, charged when it
 *   starts, and MEASURE_WALK_ROW_BYTES for each hard-link row in them;
 * - every folder its listings find (each may join a walk), by its path as
 *   the walk's JSON spells it, a control character or a backslash as its
 *   escape, and MEASURE_WALK_FOLDER_BYTES;
 * - every file with more links than one its listings find, by the row it may
 *   start: the row's characters and MEASURE_WALK_ROW_BYTES.
 * A spawn reads its walks in and writes them out as one string of JSON each
 * way. A character above U+007F takes more than a byte wherever that string
 * is kept: two bytes a character for the whole string once one is outside
 * Latin-1, and two or more for the character itself as UTF-8. From the first
 * such character, in what it is sent or in a folder's name, all its walk
 * bytes count twice, those charged before too.
 *
 * What a spawn decodes it keeps until it exits, and its peak memory over an
 * empty spawn's follows those bytes at about 4.7 to 6.0 MB a MB, whatever
 * the names' script; a walk it holds it also reads in, and writes out, at
 * about 8 MB a MB of waiting folders read in alone and about 21 of
 * hard-link rows read in and written out. So this bounds the child's memory
 * where an entry count cannot. A directory whose listing would pass it
 * is dropped whole and waits for an oversize spawn: one walk's waiting
 * directories and nothing else, no entry cap, the same cost cap. A directory
 * that passes it as the first listing of an oversize spawn is unreadable, so
 * its tree is never measured complete.
 *
 * Walks share a spawn only while what they carry stays under half of this,
 * so a spawn always has room to list; the first goes whatever it carries
 * under the whole of it. A walk carrying this much or more is never sent:
 * its waiting directories count as unreadable and it is finished as it
 * stands, so its item's size is unknown and the next measure starts over.
 *
 * The bound, which reruns reproduce: a spawn holds at most about 33 MB over
 * an empty spawn measured beside it. The absolute numbers below are max RSS
 * by /usr/bin/time -l on macOS 26.7.3, in one run of each shape, measured
 * 2026-12-09 after each record came to carry its status change time, owner
 * and access mask (24 bytes more a record, each byte charged as decoded), at
 * load average 7 to 14 from other work on the machine; at that load an empty
 * spawn held 29.6 to 29.7 MB in all 16 runs beside them. They are that run's
 * numbers at that load, and another run reads a few MB higher or lower with
 * its empty spawn. The highest of every shape below, complete or not, was
 * 62.5 MB, 32.9 over the lowest empty spawn of the run (63.0 and 33.4 in the
 * run before those attributes).
 *
 * Those 24 bytes a record put a listing that was just under the cap before
 * just over it now: 14,000 names of 255 ASCII characters in one folder,
 * 8,000 one-file folders of 100-character names at the top, and 3,200 under
 * two folders of 230 "a", each measured complete in the run before, now read
 * unknown (62.2, 42.7 and 33.1 MB). The rows below give this run's outcome.
 *
 * Letter case changes nothing for an ASCII name: no listed ASCII name is
 * copied to fold its case. walker.ts tests `.git`, `HEAD` and `objects` a
 * character at a time and the credential names in place. A name of four or
 * seven characters holding a character above U+007F is folded to test it,
 * and a folder's whole path, whatever its case, when a protected root lies in
 * its walk or holds it; the lister above charges each such fold.
 * 14,000 names of 255 characters read
 * unknown alike with one capital and the rest lower case, all capitals, or all
 * lower case (62.2 to 62.3 MB), and 12,000 with one capital were listed whole
 * at 59.2, as 12,000 in lower case were; 13,000 with a capital and spaces at
 * 58.6; 8,000 folders of 100 characters at the top read unknown in capitals
 * and in lower case alike (42.7). Four-character names in one folder,
 * 2026-12-09 at a one-minute load of 6.3 to 8.8, beside empty spawns of
 * 29.6 to 29.7: with a capital first and in lower case alike, 38,000 were
 * complete at 56.7 MB, 37,000 at 56.2 and 56.1, 34,000 at 54.2, and 39,000
 * to 46,400 read unknown (55.2 to 55.5). Each fold charged by its copies'
 * lengths, with a listing's charging stopped once it passes the cap (the
 * re-check of b7316c93, finding 2, rerun the same day at a load of 8.0 to
 * 10.0, beside empty spawns of 29.7 to 29.8): with e-acute first, 20,000 were
 * complete at 51.5 to 51.7 and 21,000 to 46,000 read unknown (49.3 to 55.5),
 * where lower case ASCII had 38,000 complete at 57.1; names of four code
 * points from the top fifteen by the re-check's measure, which counts a
 * step's copy only when the step changes the string and breaks ties toward
 * the lower code point (U+FB2C, U+FB2D, U+1FB7, U+1FC7, U+1FD3, U+1FE3,
 * U+1FF7, U+1F52, U+1F54, U+1F56, U+1FD2, U+1FD7, U+1FE2, U+1FE7, U+0958), no
 * two folding alike, were complete up to 11,000 (48.8) and read unknown from
 * 12,000 to 50,000 (44.8 to 56.3); the top fifteen by foldCopies give the same
 * outcomes and peaks (that re-check, round 6, R6-N3). Charged at
 * their input's length, 25,000 of those were complete at up to 64.2 (that
 * re-check); charged by their copies but still measuring every name of a
 * listing past the cap, 34,000 read unknown at 64.6. While the walk copied
 * each name in lower case up to three times, which the cost cap did not
 * charge, 14,000 names with a capital held 75.8 to 76.5 MB (the re-check of
 * f36423d8); while it still copied four- and seven-character names, 46,000
 * four-character names with a capital first were complete at up to 64.0 MB
 * (the re-check of 167fa204). A name holding a sharp s or one of the seven
 * ligatures whose case fold is ASCII is copied once more, with each spelled
 * out, to test it against the credential catalog, and that copy is charged
 * too, at its expanded length (the re-check of 344c033c, R5-N2, and the audit
 * of B1, S1; for the sharp s, run 2026-12-09 at a one-minute
 * load of 7.4 to 8.2, beside empty spawns of 29.7 to 30.3): four-character
 * names with ß first were complete up to 18,000 (52.0 MB) and read unknown
 * from 19,000 to 46,000 (50.5 to 55.5), and with ẞ first complete up to 17,000
 * (50.5) and unknown from 18,000 to 30,000 (49.8 to 52.3); names of 124 ß and
 * seven digits (255 bytes) were complete at 4,000 (43.2) and unknown from
 * 6,000 to 14,000 (47.1 to 57.2), and of 81 ẞ and seven digits complete up to
 * 6,000 (49.0) and unknown at 8,000 and 10,000 (50.6, 51.4). Beside them, e-acute
 * first was complete at 20,000 (51.5) and unknown at 21,000 (50.5), and lower
 * case ASCII complete at 38,000 (58.0).
 *
 * One folder past the cap in an oversize spawn, and the entries listed
 * before the stop, counted 2026-12-08 before the three attributes (each
 * record now costs 24 bytes more, so a stop now comes sooner):
 *
 *   names                          entries   max RSS
 *   7 characters                    46,800    56.3 MB
 *   60 characters                   31,200    60.7 MB
 *   240 characters                  14,880    55.8 MB
 *   255 ASCII characters            14,560    63.0 MB
 *   255 e-acute (503 bytes)          8,189    55.9 MB
 *   124 emoji (503 bytes)            8,189    55.7 MB
 *   255 CJK characters (751 bytes)   6,120    56.5 MB
 *
 * In the run after them, one folder of 12,000 names of 255 ASCII characters
 * fit under the cap and was listed whole at 59.2 MB, and 14,000 did not
 * (62.2); 26,000 of 64 characters fit (56.9) and 30,000 did not (57.0); one
 * folder of 50,000 names of 7 characters, 35,000 of 60, 16,000 of 240, 9,000
 * of 255 e-acute or emoji, and 7,000 of 255 CJK characters each read unknown,
 * at 54.9 to 62.5 MB. At 6 MiB, before the attributes, 255 ASCII characters
 * listed 17,472 and held 60 MB (2026-12-08, beside empty spawns of 28.0 to
 * 29.0); 5 MiB is kept.
 *
 * Walked to the end the way the scanner resumes it, the highest max RSS of
 * its spawns. Under three folders of 200-character names (95 for CJK), or
 * two of 230 where it says so, a folder of one-file folders. With 30 ms a
 * spawn the walk is carried whole from spawn to spawn:
 *
 *   folders, and their paths              a spawn   spawns   max RSS   measure
 *   20,000, 614 bytes                      2 s         2     48.3 MB   unknown
 *   2,700, 614 bytes                       2 s         2     32.9 MB   unknown
 *   2,400, 614 bytes                       2 s         3     54.8 MB   complete
 *   2,400, 614 bytes                       30 ms      30     51.9 MB   complete
 *   8,600 at the top, 100-char names       2 s         2     43.8 MB   unknown
 *   8,000 at the top, 100-char names       2 s         2     42.7 MB   unknown
 *   20,000 at the top, 6-char names        2 s         2     47.6 MB   unknown
 *   2,400, ten named outside Latin-1       2 s         2     32.8 MB   unknown
 *   1,200, ten named outside Latin-1       30 ms      15     43.9 MB   complete
 *   4,400, 299 CJK characters              30 ms       2     33.9 MB   unknown
 *   2,300, 299 CJK characters              30 ms      29     51.0 MB   complete
 *   2,500, U+0001 names (3,614 in JSON)    30 ms       2     32.7 MB   unknown
 *   450, U+0001 names                      30 ms       6     45.8 MB   complete
 *   2,500, backslash names (1,214 in JSON) 30 ms       2     32.9 MB   unknown
 *   1,300, backslash names                 30 ms      16     51.0 MB   complete
 *   3,200, two of 230 e-acute (928 bytes)  2 s         2     33.1 MB   unknown
 *   1,650, the same                        2 s         2     32.1 MB   unknown
 *   1,600, the same                        2 s         3     47.6 MB   complete
 *   1,600, the same                        30 ms      20     42.0 MB   complete
 *   1,600, two of 230 U+0085               2 s         3     48.8 MB   complete
 *   1,600, the same                        30 ms      20     42.0 MB   complete
 *   3,200, two of 230 "a" (468 bytes)      2 s         2     33.1 MB   unknown
 *   3,200, the same                        30 ms       2     33.0 MB   unknown
 *
 * Before the three attributes, 8,000 at the top, 20,000 six-character folders
 * at the top, and 3,200 under two of 230 "a" were measured complete (60.3,
 * 59.2 to 61.8, and 60.5 MB at 2 s; 52.7 at 30 ms); each now has a listing
 * past the cap, so its size is unknown. The 20,000 six-character folders
 * once read null in that earlier run. The cause: a spawn whose osascript
 * start takes more than 2 s is killed before its own walk deadline, since
 * runCapture's timer (the budget plus STARTUP_GRACE_MS) starts at the spawn
 * and the walk's deadline (`Date.now() + budget`) at the script's start, so a
 * late start that then needs its whole budget runs out the timer first. A
 * killed spawn's output is dropped and the measure is null, never a wrong
 * size. A start delayed 2.5 s reproduces it (the re-check of 167fa204);
 * counting the script's deadline from the spawn would close that cause. A
 * stall past the timer is a second cause of the same null: a spawn stopped
 * (SIGSTOP) for 2.5 s from 1.7 s in was killed, and heavy memory pressure can
 * hold one up as long. A stopped script checks nothing, so counting its
 * deadline from the spawn would not close this one (re-check of b7316c93,
 * finding 5).
 *
 * Before a character from U+0080 to U+00FF was charged twice, 3,200 folders
 * under the e-acute names were measured complete at 64 MB, and under U+0085
 * names at 60 MB (2026-12-08, beside empty spawns of 28.0 to 29.0).
 *
 * Hard-linked files. A file with more links than one keeps a row in its walk
 * until its last link is seen (walker.ts), and a listing cannot tell which
 * sighting starts a row, so every sighting is charged one: over, never
 * under. Every complete measure below equalled the lstat walker's. The
 * limits that follow end in an unknown size, never a wrong one:
 * - One folder of them lists about half what it lists of plain files:
 *   24,000 seven-character names no longer measure (51.5 MB with every link
 *   inside, 51.6 with a link outside each), nor 28,000 (52.1); before the
 *   three attributes 24,000 measured (53.0 and 56.0), where an oversize spawn
 *   listed 46,800 plain ones before its cap.
 * - A walk holds about 50,000 rows at once, less what its next listing is
 *   charged. A file whose every link is inside the tree needs its row only
 *   from its first link to its last: 80,000 files of two names each, in 32
 *   folders of 5,000 entries, measured complete and exact at 43.6 to 56.6 MB
 *   with the second name in the same folder, the next one, or half the tree
 *   away. In 16 folders of 10,000, first names in eight and second names in
 *   the other eight, they did not (60.0 MB): the walk reached 40,000 rows
 *   with a folder of 10,000 more sightings to charge.
 * - A file with a link outside the tree keeps its row to the end: a link
 *   outside cannot be told from one not yet seen, and a walk is carried
 *   whole from spawn to spawn. So a tree with more than about 50,000 such
 *   files is unknown: 48,000 in 16 folders measured (57.7 MB), 52,000 in 32
 *   did not (59.9 MB), nor 120,000 (62.1 MB).
 */
export const MEASURE_SPAWN_DECODE_BYTES = 5 * 1024 * 1024;

/**
 * What one decode costs beyond its bytes. A walk of 20,000 one-file folders
 * held about 170 bytes of memory a listing beyond what its windows' bytes
 * explain: about 40 bytes of cost, rounded up.
 */
export const MEASURE_DECODE_OVERHEAD_BYTES = 64;

/** What a folder waiting in a walk adds to its JSON beyond its path: its count, device and inode, and the punctuation around them. */
export const MEASURE_WALK_FOLDER_BYTES = 40;

/**
 * What a hard-linked file's row is charged beyond its JSON's characters. A
 * row is held as an array and as an entry of the walker's index besides its
 * text: 60,000 rows, 1.26 MB of JSON, read in and written out held 25.5 to
 * 26.4 MB over an empty spawn, about 21 MB a MB, where 2,400 waiting
 * folders' paths, 1.5 MB read in alone, held 11.5 MB, about 8 a MB. Ten more
 * than a row's 22 characters or so keeps a row's bytes no dearer in memory
 * than a decode's.
 */
export const MEASURE_WALK_ROW_BYTES = 10;

/**
 * What a byte of walk costs against MEASURE_SPAWN_DECODE_BYTES. A walk is
 * held as objects, and read in or written out as JSON several times over:
 * 6,500 waiting folders with 614-byte paths, a 4 MB walk, held 79 to 86 MB in
 * the spawns that made it and carried it with a 1 to 1 charge (measured
 * 2026-12-07 under that charge, which no longer exists, so not rerun), about
 * 13 MB a MB against decoding's 4.7 to 6.0. Three keeps a walk's bytes no
 * dearer in memory than a decode's.
 */
export const MEASURE_WALK_WEIGHT = 3;

/** The longest an oversize spawn may take, whatever the pass has left: its first listing cannot stop partway. */
const OVERSIZE_TIMEOUT_MS = 10_000;

/**
 * getattrlistbulk for one directory, and getattrlist for a walk's root,
 * returning the walker's entries. Attribute layout (FSOPT_PACK_INVAL_ATTRS):
 * length; returned attribute set; name; device; object type; modification
 * time; status change time; owner; access mask; flags; file id; then, for a
 * folder, its entry count and mount status,
 * and for anything else, link count, total size and allocated size (each call
 * packs only its object type's group); then the extended private size and
 * clone id; then the name. The returned set says whether the device, the
 * status change time, the owner, the access mask, the count and the mount
 * status were given; one that was not is null. A record
 * whose fixed part does not end where its name begins, or whose name is
 * empty or runs past the record, is not read: the folder holding it is
 * unreadable.
 *
 * Only the bytes a call filled are decoded to a string. Every string the
 * bridge makes stays alive until osascript exits, and no autorelease pool can
 * be drained from JXA, so what a spawn decodes is what it keeps. Decoding the
 * whole 256 KB buffer cost about 0.5 MB a directory (555 MB for 512 roots in
 * one spawn); the filled bytes, from a 256-byte floor, cost 35 MB for 512
 * roots and 65 MB for a whole 20,000-folder walk. The first window is sized by
 * the records the last listing held, so long names are not decoded again and
 * again in growing windows. MEASURE_SPAWN_DECODE_BYTES bounds a spawn,
 * whatever the machine's speed.
 */
const JXA_LIST_DIR = String.raw`
ObjC.import('Foundation');
ObjC.bindFunction('getattrlistbulk', ['int', ['int', 'void *', 'void *', 'unsigned long', 'unsigned long long']]);
ObjC.bindFunction('getattrlist', ['int', ['char *', 'void *', 'void *', 'unsigned long', 'unsigned int']]);
ObjC.bindFunction('fgetattrlist', ['int', ['int', 'void *', 'void *', 'unsigned long', 'unsigned int']]);
ObjC.bindFunction('open', ['int', ['char *', 'int']]);
ObjC.bindFunction('close', ['int', ['int']]);
var BUFSIZE = 262144;
// Entries this spawn has listed, and the most it may list (set by run).
var LISTED = 0;
var CAP = Infinity;
// What this spawn's decoding has cost, and the most it may cost (set by run).
var COST = 0;
var COST_CAP = Infinity;
// Bytes a record took in the last listing, which sizes the next first window.
var RECORD = 192;
var AL = null;
var BUF = null;
// The device and file id of an open folder: returned set, device, file id.
var IDAL = null;
var IDBUF = null;
// A folder, by a path with no link anywhere in it (O_DIRECTORY, O_NOFOLLOW_ANY, O_CLOEXEC).
var OPEN_FOLDER = 0x100000 | 0x20000000 | 0x1000000;
// Whether this kernel refuses a link in a path opened that way; null until asked.
var REFUSES_LINKS = null;
function le(n) { return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]; }
function setup() {
  if (AL !== null) return;
  // Common: returned set, name, device, object type, modification time, status change time, owner, access mask, flags,
  // file id. Folder: entry count, mount status.
  var common = 0x80000000 | 0x1 | 0x2 | 0x8 | 0x400 | 0x800 | 0x8000 | 0x20000 | 0x40000 | 0x2000000;
  var dir = 0x2 | 0x4;
  var file = 0x1 | 0x2 | 0x4;
  var ext = 0x8 | 0x100;
  var bytes = [5, 0, 0, 0].concat(le(common), le(0), le(dir), le(file), le(ext));
  AL = $.NSMutableData.dataWithData($(String.fromCharCode.apply(null, bytes)).dataUsingEncoding(5));
  BUF = $.NSMutableData.dataWithLength(BUFSIZE);
  var id = [5, 0, 0, 0].concat(le(0x80000000 | 0x2 | 0x2000000), le(0), le(0), le(0), le(0));
  IDAL = $.NSMutableData.dataWithData($(String.fromCharCode.apply(null, id)).dataUsingEncoding(5));
  IDBUF = $.NSMutableData.dataWithLength(64);
}
function u(raw, o, n) { var v = 0; for (var i = n - 1; i >= 0; i--) v = v * 256 + raw.charCodeAt(o + i); return v; }
function decode(length) {
  COST += length + ${MEASURE_DECODE_OVERHEAD_BYTES};
  return $.NSString.alloc.initWithDataEncoding(BUF.subdataWithRange($.NSMakeRange(0, length)), 5).js;
}
function filled(count) {
  // The first count entries the last call wrote, as one string: a window sized by the last records seen, grown if these are longer.
  var want = Math.min(BUFSIZE, Math.max(256, Math.ceil(count * RECORD * 1.125)));
  for (;;) {
    var raw = decode(want);
    var off = 0;
    var seen = 0;
    while (seen < count && off + 4 <= raw.length) {
      var len = u(raw, off, 4);
      if (len < 4) return null;
      off += len;
      seen += 1;
    }
    if (seen === count && off <= raw.length) {
      RECORD = Math.ceil(off / count);
      return raw;
    }
    if (want >= BUFSIZE) return null;
    want = Math.min(BUFSIZE, Math.max(want * 2, off + 1024));
  }
}
function entryAt(raw, off) {
  var end = off + u(raw, off, 4);
  var p = off + 4;
  var retCommon = u(raw, p, 4);
  var retDir = u(raw, p + 8, 4);
  var retFork = u(raw, p + 16, 4);
  p += 20;
  var nameBase = p;
  var nameOff = u(raw, p, 4);
  if (nameOff >= 0x80000000) nameOff -= 0x100000000;
  var nameLen = u(raw, p + 4, 4);
  p += 8;
  var device = (retCommon & 0x2) !== 0 ? u(raw, p, 4) : null; p += 4;
  var objtype = u(raw, p, 4); p += 4;
  var sec = u(raw, p, 8); var nsec = u(raw, p + 8, 8); p += 16;
  var csec = u(raw, p, 8); var cnsec = u(raw, p + 8, 8); p += 16;
  var owner = u(raw, p, 4); p += 4;
  var access = u(raw, p, 4); p += 4;
  var flags = u(raw, p, 4); p += 4;
  var fileid = u(raw, p, 8); p += 8;
  var entryCount = null;
  var mountPoint = null;
  var links = 1;
  var total = 0;
  var alloc = 0;
  if (objtype === 2) {
    entryCount = (retDir & 0x2) !== 0 ? u(raw, p, 4) : null; p += 4;
    mountPoint = (retDir & 0x4) !== 0 ? (u(raw, p, 4) & 0x1) !== 0 : null; p += 4;
  } else {
    links = u(raw, p, 4); p += 4;
    total = u(raw, p, 8); p += 8;
    alloc = u(raw, p, 8); p += 8;
  }
  var priv = u(raw, p, 8); p += 8;
  var clone = u(raw, p, 8); p += 8;
  // The name follows the fixed part directly: anywhere else, this layout is not the one the call wrote.
  if (nameBase + nameOff !== p) return null;
  // A name holds at least one byte and its terminator, inside its own record.
  if (nameLen < 2 || p + nameLen > end) return null;
  var name = null;
  try { name = decodeURIComponent(escape(raw.substr(p, nameLen - 1))); } catch (x) { name = null; }
  var type = objtype === 1 ? 'file' : objtype === 2 ? 'dir' : objtype === 5 ? 'symlink' : 'other';
  return {
    name: name, type: type, inode: fileid, links: links > 0 ? links : 1, size: total, allocated: alloc,
    privateBytes: (retFork & 0x8) !== 0 ? priv : null,
    mtimeMs: sec * 1000 + Math.floor(nsec / 1000000),
    // Each null when the returned set says the volume did not give it.
    ctimeMs: (retCommon & 0x800) !== 0 ? csec * 1000 + Math.floor(cnsec / 1000000) : null,
    uid: (retCommon & 0x8000) !== 0 ? owner : null,
    mode: (retCommon & 0x20000) !== 0 ? access : null,
    dataless: (flags & 0x40000000) !== 0,
    cloneId: (retFork & 0x100) !== 0 ? clone : null,
    device: device,
    entryCount: entryCount,
    mountPoint: mountPoint
  };
}
function sameFolder(fd, want) {
  // The device and file id of the folder this descriptor opened, both marked given, or it is not the one wanted.
  if ($.fgetattrlist(fd, IDAL.mutableBytes, IDBUF.mutableBytes, 64, 0) !== 0) return false;
  COST += 36 + ${MEASURE_DECODE_OVERHEAD_BYTES};
  var raw = $.NSString.alloc.initWithDataEncoding(IDBUF.subdataWithRange($.NSMakeRange(0, 36)), 5).js;
  if (raw === null || raw === undefined || raw.length !== 36) return false;
  if ((u(raw, 4, 4) & (0x2 | 0x2000000)) !== (0x2 | 0x2000000)) return false;
  return u(raw, 24, 4) === want.device && u(raw, 28, 8) === want.inode;
}
function refusesLinks() {
  // /var is a link on every macOS. A kernel that opens it ignores the flag, and would follow any link in any path.
  if (REFUSES_LINKS === null) {
    var fd = $.open('/var', OPEN_FOLDER);
    if (fd >= 0) $.close(fd);
    REFUSES_LINKS = fd < 0;
  }
  return REFUSES_LINKS;
}
function listDir(path, want) {
  setup();
  if (!refusesLinks()) return null;
  // Never through a link, in the folder's own name or above it.
  var fd = $.open(path, OPEN_FOLDER);
  if (fd < 0) return null;
  var out = [];
  try {
    if (want !== null && want !== undefined && !sameFolder(fd, want)) return null;
    for (;;) {
      var n = $.getattrlistbulk(fd, AL.mutableBytes, BUF.mutableBytes, BUFSIZE, 0x20 | 0x8);
      if (n < 0) return null;
      if (n === 0) break;
      LISTED += n;
      var raw = filled(n);
      if (raw === null) return null;
      // Past either cap this spawn can hold no more of the directory: it is dropped whole, to wait for a spawn of its own.
      if (COST > COST_CAP) return 'oversize';
      var off = 0;
      for (var e = 0; e < n; e++) {
        var entry = entryAt(raw, off);
        if (entry === null) return null;
        off += u(raw, off, 4);
        if (entry.name === null) {
          if (entry.type === 'dir') return null;
          entry.name = '?';
        }
        out.push(entry);
      }
      if (out.length > CAP) return 'oversize';
    }
  } finally {
    $.close(fd);
  }
  return out;
}
function statRoot(path) {
  setup();
  var rc = $.getattrlist(path, AL.mutableBytes, BUF.mutableBytes, BUFSIZE, 0x1 | 0x8 | 0x20);
  if (rc !== 0) return null;
  var raw = filled(1);
  return raw === null ? null : entryAt(raw, 0);
}
`;

const JXA_RUN = String.raw`
function within(p, r) { return p === r || p.indexOf(r + '/') === 0; }
// As protection.ts folded folds, so the deny list matches every spelling the guard does.
function fold(p) { return p.normalize('NFC').toUpperCase().toLowerCase().split('\u00df').join('ss').normalize('NFC'); }
// What a string takes in a walk's JSON: its characters as JSON writes them, a control character or a backslash as its escape.
function encoded(s) { return JSON.stringify(s).length - 2; }
// Whether a string holds a character above U+007F: what holds it is then charged two bytes a character.
function wide(s) { return /[^\u0000-\u007f]/.test(s); }
function digits(n) { return String(n).length; }
// What this spawn's walks have been charged at one byte a character, and whether any of them holds a character above U+007F.
var WALKED = 0;
var WIDE = false;
// The spawn reads its walks in and writes them out as one string of JSON each way, kept in two bytes a character once
// any character of it is outside Latin-1, and a character from U+0080 on takes two bytes or more wherever it is kept as
// UTF-8: from the first character above U+007F on every walk byte counts twice, those charged before it too.
function chargeWalk(bytes, isWide) {
  var cost = ${MEASURE_WALK_WEIGHT} * bytes;
  if (isWide && !WIDE) {
    WIDE = true;
    COST += WALKED;
  }
  WALKED += cost;
  COST += WIDE ? 2 * cost : cost;
}
// A fold makes five copies of what it folds, one a step, and the pieces split at a sharp s left after lower case, when one
// is. A copy can be longer than what it folds: U+FB2C is three units from NFC on, and U+0390 three in upper and lower case
// and one again after NFC; over every code point, up to 15 units a unit in all. So each is measured at its own length, which
// makes them once more.
function foldCopies(s) { var a = s.normalize('NFC'); var b = a.toUpperCase(); var c = b.toLowerCase(); var d = c.split('\u00df').join('ss'); return a.length + b.length + c.length + (d.length > c.length ? c.length : 0) + d.length + d.normalize('NFC').length; }
// A string the walk folds as many times as folds says, charged for those folds and the measure's own copies, twice over
// above U+007F.
function chargeFold(s, folds) { COST += (folds + 1) * foldCopies(s) * (wide(s) ? 2 : 1); }
// The name test copies a name holding any of the nine characters whose full case fold is ASCII once, with each spelled out:
// its units, counted without a copy, a unit more for each spelled with two letters and two for each spelled with three, and
// none for any other name.
function spelledCopy(s) { var n = 0; for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); if (c === 0xdf || c === 0x1e9e || c === 0xfb00 || c === 0xfb01 || c === 0xfb02 || c === 0xfb05 || c === 0xfb06) n++; else if (c === 0xfb03 || c === 0xfb04) n += 2; } return n === 0 ? 0 : s.length + n; }
function measureOne(root, resume, deadline, deny, credential, oversize, owner) {
  // The fold keeps every slash and folds what lies between them alone, so a folder in this walk can be in a deny root only
  // if that root lies in the walk or holds it: only then is each folder folded, and the walk's root is folded once to see.
  var near = [];
  if (deny.length > 0) {
    var top = fold(root);
    chargeFold(root, 1);
    for (var d = 0; d < deny.length; d++) if (within(top, deny[d]) || within(deny[d], top)) near.push(deny[d]);
  }
  var lister = function (p, want) {
    if (near.length > 0) {
      var folded = fold(p);
      chargeFold(p, 1);
      for (var i = 0; i < near.length; i++) if (within(folded, near[i])) return null;
    }
    var entries = listDir(p, want);
    if (entries === null || entries === 'oversize') return entries;
    // What a listing adds to the walk this spawn holds and writes out is charged, and the folder dropped whole past the cap:
    // every folder by its path as the walk's JSON spells it, and every file with more links than one by the row it may start.
    var above = p === root ? '' : p.slice(root.length + 1) + '/';
    var aboveLength = encoded(above);
    var aboveWide = wide(above);
    for (var e = 0; e < entries.length; e++) {
      var entry = entries[e];
      // A name above U+007F of a checkout name's length is folded to test it: twice at four characters (.git, HEAD), once at seven (objects).
      if ((entry.name.length === 4 || entry.name.length === 7) && wide(entry.name)) chargeFold(entry.name, entry.name.length === 4 ? 2 : 1);
      // The name test's copy of a name holding one of the nine, two bytes a unit: such a name is above U+007F.
      if (credential !== null) COST += 2 * spelledCopy(entry.name);
      if (entry.type === 'dir') {
        chargeWalk(aboveLength + encoded(entry.name) + ${MEASURE_WALK_FOLDER_BYTES}, aboveWide || wide(entry.name));
      } else if (entry.type === 'file' && entry.links > 1 && !entry.dataless && entry.privateBytes !== null) {
        // [inode, links, seen, bytes], its six brackets and commas, and what holding it costs; seen never has more digits than links.
        chargeWalk(digits(entry.inode) + 2 * digits(entry.links) + digits(Math.min(entry.privateBytes, entry.allocated)) + 6 + ${MEASURE_WALK_ROW_BYTES}, false);
      }
      // What is charged only grows, so a listing past the cap here is past it at the end: stop, so the folds measured for
      // the names after it are never made.
      if (COST > COST_CAP) return 'oversize';
    }
    return COST > COST_CAP ? 'oversize' : entries;
  };
  // A stored walk the walker would not resume starts over, so the root's own facts are read again.
  if (!resumableWalk(resume)) resume = null;
  var top = null;
  if (resume === null) {
    var self = statRoot(root);
    if (self === null) return null;
    if (self.type !== 'dir') lister = function (p) { return p === root ? [self] : null; };
    // Only a folder can be a mount point; one whose volume does not say counts as one.
    top = { device: self.device, entryCount: self.entryCount, inode: self.inode, mountPoint: self.type === 'dir' ? self.mountPoint : false };
  }
  // Past a cap the walk sees its deadline passed, so it stops exactly as the time budget stops it.
  var clock = function () { return spent() ? Infinity : Date.now(); };
  // Folders inside are held to this spawn's owner, as the runner holds them to its own.
  return walkTree(root, lister, deadline, clock, resume, credential, typeof owner === 'number' && owner >= 0 ? owner : null, oversize, top);
}
function spent() { return LISTED >= CAP || COST >= COST_CAP; }
function run(argv) {
  var budget = Number(argv[0]);
  // An oversize spawn lists one walk's waiting directories and nothing else, bounded by the cost cap alone.
  var oversize = argv[1] === 'oversize';
  CAP = oversize ? Infinity : Number(argv[2]);
  COST_CAP = Number(argv[3]);
  var deny = JSON.parse(argv[4]);
  var credential = nameTest(JSON.parse(argv[5]));
  var owner = Number(argv[6]);
  var roots = argv.slice(7);
  var input = $.NSString.alloc.initWithDataEncoding($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, 4).js;
  var resumes = input && input.trim().length > 0 ? JSON.parse(input) : [];
  // The walks this spawn carries are held as long as it runs: they count against what it may hold,
  // by their JSON's length and MEASURE_WALK_ROW_BYTES for every hard-link row in them.
  var rows = 0;
  if (!Array.isArray(resumes)) resumes = [];
  for (var r = 0; r < resumes.length; r++) if (resumes[r] && Array.isArray(resumes[r].multiLinks)) rows += resumes[r].multiLinks.length;
  if (input) chargeWalk(input.length + ${MEASURE_WALK_ROW_BYTES} * rows, wide(input));
  var deadline = Date.now() + budget;
  var out = [];
  for (var k = 0; k < roots.length; k++) {
    if (k > 0 && (Date.now() >= deadline || spent())) break;
    var result = null;
    try { result = measureOne(roots[k], resumes[k] || null, deadline, deny, credential, oversize, owner); } catch (x) { result = null; }
    out.push(result);
  }
  return JSON.stringify(out);
}
`;

/** The whole script: the lister, the shared walker, its bare-repository and resumable tests and the name test, and the entry point. */
export function jxaMeasureScript(): string {
  return `${JXA_LIST_DIR}\n${walkTree.toString()}\n${bareRepositoryShape.toString()}\n${checkoutName.toString()}\n${resumableWalk.toString()}\n${nameTest.toString()}\n${JXA_RUN}`;
}

/**
 * What carrying a stored walk costs a spawn: MEASURE_WALK_WEIGHT times its
 * JSON's length and MEASURE_WALK_ROW_BYTES for each of its hard-link rows,
 * twice over when the JSON holds a character above U+007F. The spawn charges
 * itself the same way for what it is sent.
 */
export function carriedWalkCost(walk: WalkState): number {
  const json = JSON.stringify(walk);
  const rows = Array.isArray(walk.multiLinks) ? walk.multiLinks.length : 0;
  return MEASURE_WALK_WEIGHT * (json.length + MEASURE_WALK_ROW_BYTES * rows) * (/[^\u0000-\u007f]/.test(json) ? 2 : 1);
}

/** Each waiting folder's facts, one per folder: a count, a device and an inode, each a number or null. */
function factsFor(list: unknown, facts: unknown): boolean {
  return (
    Array.isArray(list) &&
    Array.isArray(facts) &&
    facts.length === list.length &&
    facts.every((row) => Array.isArray(row) && row.length === 3 && row.every((value) => value === null || typeof value === "number"))
  );
}

function isWalkResult(value: unknown): value is WalkResult {
  const result = value as { done?: unknown; state?: { v?: unknown; stack?: unknown; stackFacts?: unknown; oversize?: unknown; oversizeFacts?: unknown } } | null;
  return (
    typeof result?.done === "boolean" &&
    result.state?.v === WALK_STATE_VERSION &&
    factsFor(result.state.stack, result.state.stackFacts) &&
    factsFor(result.state.oversize, result.state.oversizeFacts)
  );
}

/**
 * A carried walk too big for any spawn to take in, finished as it stands: its
 * waiting folders count as unreadable, so its item's size is unknown, and it
 * is never sent again.
 */
function finishCarried(state: WalkState): WalkResult {
  return {
    done: true,
    state: { ...state, unreadable: state.unreadable + state.stack.length + state.oversize.length, stack: [], stackFacts: [], oversize: [], oversizeFacts: [] },
  };
}

export { PRIVACY_PROTECTED_HOME } from "../privacy.ts";

export interface DarwinAdapterDeps {
  home?: string;
  osascript?: string;
  lsof?: string;
  readTable?: ProcessTableReader;
  /** Ends each tool the adapter has running, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
  /** Finder's iCloud Desktop and Documents keys: true, false, or null when unreadable. */
  readFinderFlag?: (key: string) => Promise<boolean | null> | boolean | null;
  /** Entries one measure spawn may list; MEASURE_SPAWN_ENTRY_CAP unless a test passes another. */
  entryCap?: number;
  /** What one measure spawn's decoding may cost; MEASURE_SPAWN_DECODE_BYTES unless a test passes another. */
  decodeCap?: number;
}

async function defaultReadFinderFlag(key: string, signal?: AbortSignal): Promise<boolean | null> {
  const result = await runCapture("/usr/bin/defaults", ["read", "com.apple.finder", key], {
    timeoutMs: 2_000,
    maxBytes: 4_096,
    signal,
  });
  if (result === null) return null;
  // A missing key exits 1: the feature was never turned on.
  if (result.status !== 0) return false;
  return result.stdout.trim() === "1";
}

export function createDarwinAdapter(deps: DarwinAdapterDeps = {}): PlatformAdapter {
  const home = normalize(deps.home ?? homedir());
  const osascript = deps.osascript ?? OSASCRIPT;
  const entryCap = deps.entryCap ?? MEASURE_SPAWN_ENTRY_CAP;
  const decodeCap = deps.decodeCap ?? MEASURE_SPAWN_DECODE_BYTES;
  const lsof = deps.lsof ?? LSOF;
  const readFinderFlag = deps.readFinderFlag ?? ((key: string) => defaultReadFinderFlag(key, deps.signal));
  const readTable = deps.readTable ?? readProcessTable;
  const guard = createPrivacyGuard({ platform: "darwin", home });
  const finder = new Map<string, Promise<boolean | null>>();
  const script = jxaMeasureScript();

  // Read once per adapter; a failed read is unknown, not false.
  const finderFlag = (key: string): Promise<boolean | null> => {
    let pending = finder.get(key);
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => readFinderFlag(key))
        .catch(() => null);
      finder.set(key, pending);
    }
    return pending;
  };

  const measureMany = async (
    items: readonly MeasureItem[],
    options: { budgetMs: number },
  ): Promise<Array<WalkResult | null> | null> => {
    // Roots the privacy guard refuses (or cannot resolve) are answered null without a spawn,
    // and a walk carrying more than a spawn may hold is finished without one;
    // the rest are sent as their real paths, so the walk's own per-directory check sees real paths.
    const roots = items.map((item) => guard.resolve(item.path));
    const answered = new Map<number, WalkResult | null>();
    const pending: Array<{ root: string; resume: WalkState | null; carried: number }> = [];
    items.forEach((item, index) => {
      const root = roots[index] ?? null;
      if (root === null) {
        answered.set(index, null);
        return;
      }
      // A stored walk the walker would not resume starts over in the spawn, so it is not carried there.
      const resume = resumableWalk(item.resume) ? item.resume : null;
      const carried = resume === null ? 0 : carriedWalkCost(resume);
      if (resume !== null && carried >= decodeCap) {
        answered.set(index, finishCarried(resume));
        return;
      }
      pending.push({ root, resume, carried });
    });
    // A walk with directories waiting for a spawn of their own goes alone, in an oversize spawn;
    // the walks before it go in an ordinary one while what they carry stays under half the cap,
    // and the answer stops there.
    const oversize = pending.length > 0 && hasDeferredFolders(pending[0]!.resume);
    const sent: typeof pending = [];
    let carried = 0;
    for (const item of pending) {
      if (oversize ? sent.length === 1 : hasDeferredFolders(item.resume)) break;
      if (sent.length > 0 && carried + item.carried >= decodeCap / 2) break;
      sent.push(item);
      carried += item.carried;
    }
    let measured: Array<WalkResult | null> = [];
    if (sent.length > 0) {
      if (!existsSync(osascript)) return null;
      const budgetMs = Math.max(0, Math.floor(options.budgetMs));
      const result = await runCapture(
        osascript,
        [
          "-l",
          "JavaScript",
          "-e",
          script,
          String(budgetMs),
          oversize ? "oversize" : "list",
          String(entryCap),
          String(decodeCap),
          JSON.stringify(guard.roots),
          // The credential catalog's own patterns, never a name or a path from disk.
          JSON.stringify(CREDENTIAL_NAME_SOURCES),
          // The uid folders inside must belong to; -1, never a uid, when this process has none to give.
          String(process.getuid?.() ?? -1),
          ...sent.map((item) => item.root),
        ],
        {
          timeoutMs: (oversize ? Math.max(budgetMs, OVERSIZE_TIMEOUT_MS) : budgetMs) + STARTUP_GRACE_MS,
          input: JSON.stringify(sent.map((item) => item.resume)),
          maxBytes: 64 * 1024 * 1024,
          signal: deps.signal,
        },
      );
      if (result === null || result.status !== 0) return null;
      try {
        const parsed = JSON.parse(result.stdout) as unknown;
        if (!Array.isArray(parsed) || parsed.length > sent.length) return null;
        measured = parsed.map((entry) => (isWalkResult(entry) ? entry : null));
      } catch {
        return null;
      }
    }
    // Rebuild in the caller's order, stopping at the first root the call did not reach.
    const out: Array<WalkResult | null> = [];
    let next = 0;
    for (let index = 0; index < items.length; index += 1) {
      if (answered.has(index)) {
        out.push(answered.get(index)!);
        continue;
      }
      if (next >= measured.length) break;
      out.push(measured[next]!);
      next += 1;
    }
    return out;
  };

  return {
    platform: "darwin",
    bytesBasis: "apfs_private",

    async measureTree(path: string, options: MeasureOptions): Promise<WalkResult | null> {
      const results = await measureMany([{ path, resume: options.resume ?? null }], options);
      return results?.[0] ?? null;
    },

    measureMany,

    async processSnapshot(options: SnapshotOptions): Promise<ProcessSnapshot | null> {
      const takenAtMs = Date.now();
      const table = await readTable(
        options.timeoutMs,
        takenAtMs,
        options.pids,
        options.sessionHosts,
        deps.signal,
      );
      if (table === null) return null;
      const uid = process.getuid?.() ?? -1;
      const args = ["-n", "-P", "-w", "-F0pfn"];
      if (options.pids !== undefined) {
        if (options.pids.length === 0) {
          return { takenAtMs, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
        }
        args.push("-p", options.pids.join(","));
      } else {
        args.push("-u", String(uid));
      }
      // One snapshot a pass; over the cap or the timeout, the answer is unknown.
      const listed = await runCapture(lsof, args, {
        timeoutMs: options.timeoutMs,
        maxBytes: LSOF_SNAPSHOT_MAX_BYTES,
        signal: deps.signal,
      });
      // lsof exits 1 when some requested item had nothing open; its output still stands.
      if (listed === null || (listed.status !== 0 && listed.status !== 1)) return null;
      // Compared folded, as processesUnder compares what is kept.
      const roots = options.underRoots?.map(matchKey);
      const files = parseLsofFiles(
        listed.stdout,
        roots === undefined ? undefined : (name) => roots.some((root) => isWithin(folded(name), root)),
      );
      // A name with more readings than can be listed: no process can be ruled out of anywhere.
      if (files === null) return null;
      const wanted =
        options.pids === undefined ? null : new Set(options.pids);
      return {
        takenAtMs,
        processes: table.filter((row) => (wanted === null ? row.uid === uid : wanted.has(row.pid))),
        cwd: files.cwd,
        cwdAlso: files.cwdAlso,
        text: files.text,
        open: files.open,
      };
    },

    async listeningPorts(options) {
      const args = ["-n", "-P", "-w", "-iTCP", "-sTCP:LISTEN", "-F0pn"];
      if (options.pids !== undefined) {
        if (options.pids.length === 0) return [];
        args.push("-a", "-p", options.pids.join(","));
      } else {
        args.push("-a", "-u", String(process.getuid?.() ?? -1));
      }
      const listed = await runCapture(lsof, args, {
        timeoutMs: options.timeoutMs,
        maxBytes: 8 * 1024 * 1024,
        signal: deps.signal,
      });
      if (listed === null || (listed.status !== 0 && listed.status !== 1)) return null;
      return parseLsofListen(listed.stdout);
    },

    birthTimeMs(path) {
      try {
        const value = lstatSync(path).birthtimeMs;
        return Number.isFinite(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    },

    volumeSpace(path) {
      try {
        const stats = statfsSync(path);
        return {
          totalBytes: Number(stats.blocks) * Number(stats.bsize),
          freeBytes: Number(stats.bavail) * Number(stats.bsize),
        };
      } catch {
        return null;
      }
    },

    async syncState(path): Promise<SyncState> {
      // Compared folded, as the privacy guard compares, against both written and resolved home.
      const target = guard.fold(normalize(path));
      const realHome = guard.resolve(home);
      const homes = realHome !== null && guard.fold(realHome) !== guard.fold(home) ? [home, realHome] : [home];
      const under = (folder: string) => homes.some((base) => isWithin(target, guard.fold(join(base, folder))));
      // iCloud Drive, and the File Provider folders other sync clients mount.
      if (under("Library/Mobile Documents")) return { synced: true };
      if (under("Library/CloudStorage")) return { synced: true };
      for (const [folder, key] of [
        ["Desktop", "FXICloudDriveDesktop"],
        ["Documents", "FXICloudDriveDocuments"],
      ] as const) {
        if (!under(folder)) continue;
        // Unreadable: unknown, which the classifier treats as unverified.
        return { synced: await finderFlag(key) };
      }
      return { synced: false };
    },

    isPrivacyProtected(path) {
      return guard.isProtected(path);
    },
  };
}
