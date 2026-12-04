# Playbook: Restart glv.service from inside a glv session

- Audience: an agent (or human) whose own process is hosted by the glv
  server and needs to restart it
- Verified: 2026-12-04 — service restarted cleanly; the driving agent
  was killed by the restart exactly as expected, and the restart still
  went through

## Context

glv runs as systemd **user** units (everything under `systemctl --user`,
nothing needs sudo):

- `glv.service` — `glv serve`, the web UI and server
- `glv-tunnel.service` — SSH reverse tunnel for the web viewer
- `glv-run-<uuid>.scope` — one transient scope per running agent session

An agent session lives in a sibling scope (`app.slice/glv-run-*.scope`),
not inside `glv.service`’s cgroup, and carries no `BindsTo`/`PartOf` tie
to it (check with `systemctl --user show <scope> -p BindsTo -p PartOf`).
In practice the session still dies with the server — the run is hosted
through the web UI — so a restart launched as a plain child process of
the agent can be killed mid-command together with the agent it belongs
to.

The fix: never run `systemctl restart` directly from the agent. Hand the
restart to the systemd user manager as a transient timer + service. The
manager owns the unit, so the agent’s death cannot cancel it, and a
short delay leaves a grace window for a final confirmation message to
reach the user.

## Procedure

### 1. Discover the units and confirm the landscape

``` bash
cat /proc/self/cgroup
systemctl --user list-units --all --no-pager | grep -i glv
systemctl list-unit-files --no-pager | grep -i glv   # expect none
```

Expect the agent’s own cgroup to be
`user@1000.service/app.slice/glv-run-<uuid>.scope` and all glv units to
be user units. If the units turn out to be system units instead, the
same procedure works with system-level `systemd-run`/`systemctl` (plus
the privileges to match).

### 2. Pre-flight: record the service state

``` bash
systemctl --user show glv.service \
  -p ActiveState -p SubState -p MainPID \
  -p ExecMainStartTimestamp -p ExecStart
```

Note the current `MainPID` and start timestamp — they are how you
confirm the restart actually replaced the process later.

### 3. Schedule the restart, detached from the agent

``` bash
systemd-run --user --unit=glv-restart-now \
  --on-active=15 --collect \
  /usr/bin/systemctl --user restart glv.service
```

- `--on-active=15` — fires in 15 seconds. This is the grace window for
  the agent to deliver its final message; 10–20 seconds works well.
- `--collect` — garbage-collects the transient units after they run,
  leaving no debris behind.
- `--unit=glv-restart-now` — a stable, greppable name; re-running the
  playbook while a previous timer is still pending fails loudly instead
  of silently stacking.

### 4. Verify the timer is armed before ending the turn

``` bash
systemctl --user list-timers glv-restart-now.timer --all --no-pager
```

The `NEXT`/`LEFT` columns show the fire time. Once armed, the restart is
out of the agent’s hands entirely.

### 5. Report, then end the turn

Tell the user what is armed and when it fires, then stop. The restart
proceeds regardless of whether the agent survives it.

## Verification (after the restart)

``` bash
systemctl --user show glv.service \
  -p ActiveState -p SubState -p MainPID \
  -p ExecMainStartTimestamp
systemctl --user list-timers glv-restart-now.timer --all --no-pager
```

`ActiveState=active` / `SubState=running` with a **new** `MainPID` and a
fresh `ExecMainStartTimestamp` means success. The transient timer is
gone once it has fired and been collected.

## Caveats

- **Leave `glv-tunnel.service` alone.** It is a separate enabled unit
  and a plain `glv.service` restart does not affect it.
- The restart **will** kill every running glv session, including the
  agent performing it. Schedule it; do not block on it.
- `systemd-run` must be invoked with the same manager level as the
  target (`--user` for user units). Using the wrong level silently
  schedules the restart against the wrong manager and it never fires.
- If `glv.service` has crashed rather than merely running, `restart`
  still works; add `-p ActiveState` checks from step 2 to distinguish
  the two cases before scheduling.
