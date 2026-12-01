/**
 * LEBT DIE SITZUNG NOCH, DER DIESER PROZESS DIENT? -- the one question a plugin MONITOR has to
 * answer for itself, because nothing else will.
 *
 * WHY THIS EXISTS (measured 2026-11-30 on the fleet). A monitor is started by Claude Code with
 * `stdin = /dev/null` (see `collab-listen.js`), and it holds the session's SSE stream
 * (`POST /v1/sessions/:self/events` of the relay). The relay treats every ping on that stream as
 * proof of life: `touchSession` refreshes `last_heartbeat` every 25 s. When the Claude process ends
 * without taking its monitor with it -- a kill, a crash, a closed window -- the ORPHAN keeps the
 * stream open, and its session stays in every list as if it were running. Measured that day:
 * fifteen machines, 306 session rows with a fresh heartbeat and no tool call for over a day; one
 * laptop held thirteen of them in step.
 *
 * WHAT A PROCESS CAN KNOW. Its parent is the process that started it: on POSIX a dead parent
 * reparents the child to init (`process.ppid` becomes 1), and on every platform a dead pid cannot
 * be signalled (`process.kill(pid, 0)` answers ESRCH). Both are read here and nothing else: no
 * names, no screen, no file -- two facts the kernel keeps.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: stop on a MISSING answer. `EPERM` means the process exists but
 * belongs to somebody else (a container, a different user) -- that is alive, not gone.
 */

/**
 * Is this pid a live process?
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process EXISTS, we may just not signal it. Anything else (ESRCH) is gone.
    return e !== null && typeof e === "object" && e.code === "EPERM";
  }
}

/**
 * Has the process that started this one disappeared?
 *
 * @param {number} parentPid   the pid captured when this process started
 * @param {object} [seam]      test seam: `ppid` (default `process.ppid`) and `alive`
 * @returns {boolean}
 */
export function parentGone(parentPid, { ppid = process.ppid, alive = processAlive } = {}) {
  // A process that never had a parent to watch (init, a test's own top level) watches nothing.
  if (!Number.isInteger(parentPid) || parentPid <= 1) return false;
  // RE-PARENTED: on POSIX a child of a dead process is adopted by init. This is the fast answer and
  // it does not depend on a pid being reusable.
  if (ppid !== parentPid) return true;
  return !alive(parentPid);
}
