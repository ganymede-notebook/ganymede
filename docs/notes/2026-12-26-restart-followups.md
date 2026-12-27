## 2026-12-26, follow-ups to restarting in place (#1357)

- **A refused restart fails no run.** The route raised its hold on runs and
  then looked, so a run that began in between failed with "the server is
  restarting" although nothing restarted. `Work::hold_if` now decides under
  the lock `begin` takes and holds only on a yes: a run that arrives
  meanwhile waits and gets the true answer.
- **Launches are held only for a second look.** The first look runs without
  them, so a refusal there fails no launch and leaves a crashed kernel to be
  restarted. A yes holds launches and looks again, because one may have come
  between and `hand_off` needs them held. Each look reads `busy` before and
  after `hand_off`, so neither a launch that starts in between nor a boot that
  ends in between counts as a kernel that would end. The whole decision is one
  function with the kernel manager's methods passed in, so tests can change
  what each read sees.
- **One deadline for all terminals**, five seconds in total, as for language
  servers: waiting for each in turn added up.
- **The new URL is printed** when the kept socket isn't used or the token is
  one the old URL doesn't have. The state file carries only a generated
  token, so a changed `base_url`, one configured token replaced by another,
  or auth turned on (from `token = ""` to a configured token) isn't seen;
  keeping configured tokens out of that file matters
  more. On a restart the write ignores errors, since whoever read the first
  URL may have closed stdout.
