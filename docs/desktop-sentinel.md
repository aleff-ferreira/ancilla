# Desktop mode: the Sentinel

Status: preview, Windows only, off until you switch it on. This is Desktop mode so far: a watcher that reads what Windows
records about Wi-Fi and power, judges it with fixed rules, and keeps a history and an audit, one standing order that keeps
Wi-Fi connected by itself once you have approved it (see "The order"), a way to keep all of that running when the Ancilla window
is closed (see "Keeping it running when the window is closed"), and a note of what happened while you were away (see "Away").
The screens (see "The screens") approve the order and switch the background Sentinel on, through the routes below. There is no
model in it.

## What it reads, and what it never does

A PowerShell 5.1 script (`packages/server/src/sentinel/collector-script.ts`, the same on every Windows 10 and 11) runs as a
child of the server. It is read-only:

- the WLAN-AutoConfig operational log, as events are written (`EventLogWatcher`): 8000 an attempt started, 8001 connected,
  8002 failed, 8003 disconnected, with the numeric reason code, which does not depend on the display language;
- the sleep and resume events (Kernel-Power 42, 107, 506, 507 and Power-Troubleshooter 1);
- a reading of the adapter every 30 s from `netsh wlan show interfaces`: signal quality, RSSI in dBm where this Windows
  reports it, channel, rates, radio type and band. Values are found by their shape, not by their label, so the display language
  does not matter. Names of networks are never read from `netsh` (it garbles some); they come from the event log;
- every 10 s, whether you are at the machine: whether a lock screen is up in your session (a `LogonUI.exe` process in the same
  session) and how long ago the last key or mouse movement was (`GetLastInputInfo`, through ten lines of C# that PowerShell
  compiles in memory, 0.26 s once). Two numbers and a flag; nothing about what you were doing. Where the C# cannot be compiled
  (a locked-down machine) the idle time is left out and the lock screen is still noticed.

It opens no network connection, writes no file of its own (the compiler keeps its temporary files in your temp folder and
removes them), changes no setting, runs with your rights and never asks for more. It ends when the process that started it ends. When Watch is switched on it also reads the event log back, up to 45 days or from the last event it
kept, because Windows keeps that log at about 1 MB and rolls it over.

## Where things are kept

In the data folder, under `sentinel/`: `history.sqlite` (events 90 days, adapter readings one a minute for 14 days, findings
180 days), `audit.jsonl`, `settings.json` and a copy of `collector.ps1`. Nothing is created until something asks about the
Sentinel or Watch is on. Network names are kept as plain text, only on this machine. The background Sentinel adds `instance.lock`
(who runs the Sentinel now), `attach.token` (the secret the app presents to it), `standalone.log` (its own small log, 1 MB then
one older copy) and, only while "keep running when the window is closed" is on, `launch.ps1`, `task.xml` and `registration.json`
(what was registered, so that a move of the install is noticed). The folder is inside your Windows profile, which other standard
users cannot read; the token is not meant to be readable by anyone else.

## Away

The collector's presence readings feed a small state machine (`sentinel/away.ts`). **Locked** (a lock screen in your session) and
**idle** (no key or mouse movement for 10 minutes without a lock screen) are absences, and so is a sleep, from the moment the
machine went to sleep; a wake alone does not end one, because it may be an update. You are **back** when the screen is not locked
and there was input within the last minute (the return is stamped with the time of the last input, and an absence from idleness
begins at the last input, not at the reading); while the lock screen is up, typing the PIN does not end it. With no way to read the
idle time, an unlocked screen on a machine that is awake ends it. The Sentinel **behaves exactly the same while you are away**:
the order, the notices and the retries do not change, because that is when they matter. The absence is only recorded: `away` and
`back` in the audit, and the absence is saved in the history so that a restart, or the hand-over to the background Sentinel, goes on
with it. Switching Watch off during an absence forgets it (`away-forgotten`): nobody saw the rest of it.

When you are back after at least 5 minutes, one finding of kind `away-summary` is written: how long you were away, how many times
the Wi-Fi dropped (and blinked), how many times the order ran its reconnect command, the longest outage, whether a drop is still
open, and the causes (the driver ended the connection, no access point in range, ...), counted from the log and leaving out what
the system does near a sleep and what you do yourself. It has no network name in it. It is a warning when something dropped and
only history when nothing did ("The Wi-Fi stayed connected."). A shorter absence is recorded in the audit and not summarized.

## Keeping it running when the window is closed

The Sentinel is a module, and it runs in one of two places: inside the app's server, which ends with the window, or as a process
of its own, `sentinel.cjs`, one bundled file started with the node that ships with Ancilla (it needs no `node_modules`; a test reads
the compiled files and fails if its imports are anything but node's built-in modules and the Sentinel's own). It is the same code
and the same folder, so settings, order, history and audit carry on across the move. **Only one runs at a time**: a lock file
(`instance.lock`, created exclusively, rewritten every 5 s, stale after 20 s or when its process is gone, taken over by exactly one
of several that find it stale) names the owner. The app takes the lock and runs the Sentinel itself when nobody else has it; when
the standalone one holds it the app attaches to it instead, over HTTP on `127.0.0.1` and a port the standalone process chose
(written in the lock file), with a token from `attach.token` in the request. The standalone server answers only a `Host` of
`127.0.0.1:<port>` or `localhost:<port>` (a web page cannot reach it by a name that points at the loopback address), compares the
token in constant time, answers the same requests the app does, streams "something changed" events (so the screens update as
before) and stops when asked. A standalone process that finds the app's Sentinel running waits, and takes over within 3 s of the
app letting go: that is how the order carries on after the window closes. A process that finds its lock taken over (the machine
slept longer than the lock allows) stops acting at once and waits.

It starts at sign-in only if **you** switch it on and confirm (the **Keep running when the window is closed** switch opens a
dialog that says what will be created, and only the dialog's confirm button sends `POST /api/assistant/desktop/standalone` with
`{"enable": true}`; nothing else does). That registers, for your own account and with your own rights, with no administrator
prompt:

- a **scheduled task** named "Ancilla Sentinel": at your sign-in, no time limit, not stopped on battery, one instance at a time,
  restarted by Windows after a failure (every minute, up to 999 times) and started again every 5 minutes if it is not running. It
  runs `launch.ps1` through PowerShell without a window (a console window would otherwise stay open), and that script starts the node
  of this install on `sentinel.cjs` hidden and waits for it, so that the task is seen running and its exit code is the Sentinel's.
  The script also passes its own process id (`--parent-pid`), and the Sentinel ends cleanly, within 2 s, when that process is gone:
  in the live check the Sentinel the script had started was still running 1.5 s after its task was ended, so ending the script is
  not relied on to end the Sentinel;
- or, where Windows refuses a task to a standard account, a value in **your own Run key**, `HKCU\...\Run\Ancilla Sentinel`, that
  starts the same script at sign-in. Nothing restarts it there if it stops, and the answer says so.

Then the app releases its own Sentinel, starts the standalone one now (so that nobody has to sign out and in) and attaches to it.
`{"enable": false}` stops the standalone Sentinel, removes the task and the Run value and the files it made, and the app runs the
Sentinel itself again. Uninstalling Ancilla removes both too (an installer hook that also stops a running Sentinel, because it
runs from the install folder, and during an update turns the task off while files are replaced, then back on). The registration
runs only these commands, by full path, with an argument list and no shell, and refuses any other: `schtasks /Create /TN ... /XML ...
/F`, `/Delete`, `/Run`, `/End`, `/Query` for that one task, and `reg add`, `delete` and `query` for that one value.

## What counts as a problem

Measured on one real PC over 40 days: 82 disconnects, 45 by the driver, 27 by the person, 10 by policy or a state change; 35
within 90 s of a sleep or a resume; 20 real drops in the middle of a session. Reconnecting on every disconnect would act 82
times for about 13 cases that needed it, so the rules are about intent (`packages/server/src/sentinel/wifi.ts`):

| Seen | Treated as |
| --- | --- |
| A disconnect the person asked for (reason 2 or 3), policy (5, 7), a state change such as the radio switched off (11), or a reason not understood | Not a drop. Never acted on. |
| Any disconnect within 90 s before or after a sleep or a resume | The system's own doing. A sleep has 15 s to follow a disconnect to count; after a suspension the timers wait 20 s for the log's late events before they judge anything. |
| A driver disconnect that recovers within 10 s | A blip: counted, listed in the daily digest, never announced. |
| A driver disconnect that has not recovered after 15 s | A drop (warn), closed when the connection returns. Still not back after 5 minutes, and the machine did not sleep meanwhile, a critical "down" finding says so. |
| 3 real drops in 10 minutes (6 is critical) | Flapping (warn). |
| An attempt connecting for more than 20 s | Stuck (warn). |
| Signal at or under 40% for three readings in a row (clears at 50% for three) | Weak signal (warn), with the RSSI Windows reports, or the dBm it maps the percentage to when it reports none. |
| 3 failed attempts on one profile within 10 minutes | Cannot connect (warn). A network that asks for a login nobody gave it (802.1X) and an attempt the person cancelled are not failures. |

Every threshold is in one table (`RULES`). Names of networks are data: they are compared and shown, never interpreted, and they
are not part of any finding's text or identifier.

## The audit

Every finding raised or closed, every change of a setting and every start or stop is a line in `audit.jsonl` that holds the
hash of the line before it, so an edited, removed or reordered line breaks the chain at that line, and `GET .../audit/verify`
says where. The newest hash is also kept in the history, so a file cut short is noticed. This guards against corruption and
against a bug or a tool rewriting history. It is not a defense against a process running as you with both files in reach.

## The order: keep Wi-Fi connected

You approve the order once, and after that it acts alone: no question at the moment of a drop, no trial period. Nothing runs
unless three things hold: the Sentinel is watching, **Act** is on, and the order on file is the one you approved. It reads
`manifest` in plain words on its card (`GET .../order` returns `summary`): the networks it keeps connected, an optional backup
network, what sets it off, and its limits. The approval is bound to the SHA-256 of that manifest (the same canonical hashing
the connector gate uses, in `packages/server/src/canonical.ts`), so editing any field is a new manifest that waits for its own
approval, and revoking takes the approval back at once. **Dry run** (`dryRun`, off by default) keeps everything the same except
that no command is started: each one is written to the audit as "would have run".

**What sets it off.** A real drop that is still open after the 15 s hold (not a blip, not a disconnect near a sleep or a resume,
not one you made), a connection attempt stuck for over 20 s, or a link that has read "not connected" for 2 minutes with nothing
in the log to explain it (not after your own disconnect, not within 105 s of a resume).

**What it does, and for how long.** It looks at the link first (the health check below). When the Wi-Fi itself has failed, it
reconnects: `netsh wlan connect name=<profile>`, preceded by `netsh wlan disconnect` when an attempt is stuck or the gateway is
silent. It never gives up: the pause after each attempt is 5 s, then 15 s, then 45 s, then 2 minutes for as long as it takes. The
attempts climb a ladder: three reconnects, then restarting the adapter and restarting the Wi-Fi service (both need
administrator rights, which it never asks for, so each is written to the audit as "unavailable: needs the admin helper"), then
a move to the backup network you named ("no fallback configured" when there is none), and round again. Each look, each rung and
each notice is a line in the audit.

**The health check.** One read-only PowerShell run (`probe.ps1`): the present physical Wi-Fi adapter and whether it is up, a ping
to its gateway, and what Windows says about the internet on that connection (`IPv4Connectivity`). A link passes when it is up and
Windows says the internet is reachable, or, when Windows cannot say, the gateway answers. A PC with no Wi-Fi adapter, or with
more than one, gets a notice and no action: it does not guess which to touch.

**When only the internet is out.** A half-dead Wi-Fi link looks like this: connected, the router answers, nothing beyond it does.
A reconnect is what a person would try, so the order does, but only on proof and never fast. The internet counts as down only
when Windows says it is not reachable **and** a plain TCP connection (opened and closed at once, nothing sent) to every address
in the manifest fails. The defaults are `1.1.1.1:443` and `8.8.8.8:443`; the manifest takes two to four public IPv4 addresses
with a port, never a name (a broken DNS must not pass for a broken internet) and never a private or reserved range (it would
answer when the internet does not). If either connects, or Windows says the internet works, nothing is touched. While the order
is armed it makes one such connection every 30 s (a second only when the first fails) and runs PowerShell only once the loss has
lasted 3 minutes. After 3 minutes of continuous loss (counted while awake, from the first failed check, not across a sleep) it
tells you and reconnects: `wlan disconnect`, then `wlan connect name=<profile>`, a few seconds without the local network. It
asks the same proof once more a moment before the command, and it will not reconnect a link that connected while it was
looking. It reconnects again at most every 10 minutes, for as long as the loss lasts, and the person is told again every 30
minutes. A gateway that does not answer is the Wi-Fi's own failure and goes up the ladder above instead. Both times are in the
manifest (`upstreamAfterMs`, `upstreamEveryMs`) with floors of 1 minute and 5 minutes, and a manifest without the `internet`
trigger makes the order only look. A network that blocks those addresses while the internet works (Windows says so) is looked
at once and then left alone until a connection succeeds.

**Telling you.** One notice (critical) when everything it can do has failed or the link has been down 5 minutes, whichever comes
first; another every 30 minutes while it is down, with only the newest left open; and one when the link is back, with how long it
was down. When only the internet is out the notice is a warning ("The internet is down beyond the Wi-Fi link"), raised at the
3-minute mark just before the reconnect, with the same 30-minute repeat. A short outage that was mended before the first full
pass of the ladder produces only a closed line for the digest. None of this pauses the retries, and none of it is a question.

**What it will not do.** Each is a check in code with a test that fails when the check is removed. It never touches a connection
that passes the health check (a working internet included, by Windows' word or by one TCP connection that succeeds), and never
one that connected while it was looking or whose internet came back a moment before the command. It acts only on networks the manifest names
(the command is built from the manifest's own text, never from what an event says, and the runner checks again). The runner
starts `netsh.exe` by its full path, with the arguments as a list and no shell, and accepts exactly two shapes:
`wlan connect name=<profile>` and `wlan disconnect`. A profile name with a quote, a backslash, a control character or outer
spaces is refused. It deletes no profile, resets no network, changes no adapter or power setting, types no credential and
asks for no elevation. When you disconnect the network yourself while it works, it stands aside.

**Measured live** (the PC above, standard user, three cycles): the order saw the drop, waited the 15 s hold, looked (1.4 s for
the probe), ran one `netsh wlan connect` that exited 0 with no prompt, and noted the recovery 22.1 s after the disconnect, each
time. Three things the live run showed: Windows logs a `netsh wlan disconnect` as reason code 2 ("by the user"), so the order
ignores a user-class disconnect for 30 s after its own command; `netsh wlan connect` on a profile that is already connected is
not a no-op (it re-associates: a disconnect with reason 3, a new attempt, a new connection, 0.1 to 3.4 s), which is why the order
never reconnects a link that passes the check; and a PC that reinstalled its Wi-Fi driver lists "Not Present" copies of the card,
which the probe leaves out.

## The screens

Everything starts off, and the screens say so. They are in two places that read and change the same state: the **Desktop** tab of
the Assistant page, and a **Desktop mode** section of Settings that holds only the three switches.

**The switches.** *Watch the Wi-Fi* (the Sentinel reads the Windows log), *Let the approved order act* (Act: the order may run by
itself), and *Keep running when the window is closed* (registers the start at sign-in, see above). The last one takes two steps,
because it changes your Windows sign-in. Turning it on only opens a dialog, the same one in the tab and in Settings, that says in
plain words what will be created: a scheduled task named "Ancilla Sentinel" for your own account, which starts the Sentinel at
sign-in with your own rights and no administrator prompt, and which Windows starts again if it stops; your own Run list instead,
if Windows refuses the task (nothing restarts it there); and that turning the switch off, or uninstalling Ancilla, removes it.
Only the dialog's confirm button sends the call, once. Cancel, Escape and a click outside the dialog send nothing and leave the
switch off (the switch shows what is set up, not what was asked). Turning the switch off only takes the start away, so it acts at
once, with no dialog. The decision is a plain function (`keepRunningControls` in `packages/ui/src/model/desktop.ts`), and a test
reads the compiled screens and fails if anything else builds the call. After the confirmation, starting the background Sentinel
can take up to 20 seconds, so the switch shows progress and the request is not cut off at 10 seconds, and a refusal (not Windows,
no bundle in this install, another process holds the Sentinel, it did not start in time) is shown in the server's own words. On a
computer that is not Windows every switch is off and says why.

**Looking starts nothing.** Any request to the Sentinel except `GET /settings` makes the server open its history, take the lock
and start its heartbeat, on every platform. So the app, at start and whenever the stream comes back, and the Settings section ask
for the saved settings first, and read anything else only when Watch is on; the Settings section never reads the status. Only the
Desktop tab, which a person opens on purpose, and a click on a switch start the Sentinel on a machine that never had Desktop mode
on. If Watch is switched off later, the screens forget what they had seen and drop the digest, and a switch-on starts with a first
reading again.

**The order card.** It reads, in plain words written by the server from the order itself: that you approve once and the order then
acts alone (when the connection drops it reconnects by itself, whether you are at the PC or away, and nothing is asked at that
moment, no password, no administrator rights, no click); the networks it keeps; the optional backup network ("No backup network
configured" when empty); the order's text; the commands it runs, exactly `netsh wlan connect name="..."` for each network named
and `netsh wlan disconnect`, "and nothing else"; its limits; and the fingerprint (the first 12 characters of the pin) that the
approval is for. **Approve, once** sends the pin that was on the card (`POST /order/approve`), and the server refuses it if the
order changed after it was read. The card lists the PC's networks with the connected one marked and ticked by default; ticking
another, adding one by name or typing a backup does not change what is approved: it shows **Save and read the order**, which saves
the edit (`PUT /order`, which keeps the limits and triggers of the saved order) and shows the new text with its new fingerprint,
and only then offers **Approve, once** again. While the picks differ from the saved order the card shows no stale order and no
approval. *Take the approval back* undoes it. A **Rehearse only** switch (dry run, off by default) makes the order do everything
except run its commands. Below the card the tab states what is still missing before the order acts ("approve the order, then
switch Watch on, then switch Act on") and, when armed, "acting by itself".

**The networks to choose from** come from `GET /profiles`: the network this PC is connected to now, and the profile names its
Wi-Fi log mentions (the Sentinel keeps events for 90 days), newest first, as the log wrote them. It runs no command, so the
`netsh` allowlist did not grow. A network the PC has not met in 90 days is added by typing its name; the server checks every
name (1 to 64 characters, no quotes, backslashes or control characters) and refuses the order otherwise.

**Notifications.** While the app is open the Sentinel's events (`{"type": "desktop"}` on the event stream) are read again and
diffed by finding id; what was already there when the app opened is not news, and a finding is said once and again only if it gets
worse. **Critical** findings are raised at once and ask to stay until you act (`requireInteraction` in a browser; the desktop
shell's notification does not offer it). **Warnings** are held for a minute and said together as one notice. **Minor** findings
are never raised: they wait for a **daily digest** at 09:00 by the machine's clock, which is told only when the last day held
something and only while the Sentinel is watching. The summary of an absence is shown once when you are back, and stays on the Desktop
tab until you press *Got it*. One outage gives one critical: while the order is armed, the engine's own "Wi-Fi is down" is
history and the order's notice ("Wi-Fi is down and the order has not fixed it") is the one that is raised; with no armed order the
engine's finding is the critical one. Pressing a notice opens the Desktop tab. These notices need the Ancilla window (or the web
page) to be open: the background Sentinel has no screen of its own, so with the window closed the order carries on and what it
found waits on the Desktop tab.

## The interface

Under `/api/assistant/desktop` (same authentication as the rest of `/api`): `GET` the status (it includes the order),
`GET /settings` (the saved settings and whether this machine can be watched: while no Sentinel is running the host answers it from
the saved file and starts nothing, and any other request starts the Sentinel), `PATCH /settings` with `{"watch": true}`, `{"act": true}` or `{"dryRun": true}`, `GET /findings?open=1`, `GET /digest`,
`GET /history?days=14&offset=-180` (findings per day in a time zone; `offset` is minutes east of UTC), `GET /audit` and
`GET /audit/verify`, and `GET /profiles` (`{"connected": "Home" | null, "known": [{"name": "Home", "lastSeen": ...}]}`: read only,
from the status of the link and the Sentinel's own history, no command is run). The order: `GET /order`, `PUT /order` with `{"profiles": ["Home"], "fallback": "Phone"}` (the rest has
defaults; it saves and returns the pin and the card text, and approves nothing), `POST /order/approve` with `{"pin": "..."}` (the
pin that was shown; any other is refused) and `DELETE /order/approval`. All settings start off. Switching Watch on is refused
off Windows. The status also carries `presence` (`state` unknown, here or away, since when, why, the last reading), and the
findings include `away-summary`. The background Sentinel: `GET /standalone` (whether it can be offered here and why not, whether
a start at sign-in is registered, by a task or the Run key, whether that is for another install than this one, and who runs the
Sentinel now: this app, the standalone process, another process or nobody) and `POST /standalone` with `{"enable": true}` or
`{"enable": false}`. A request that reaches the app while another Ancilla process runs the Sentinel gets a 409 that names it.

## Measured

On the PC the rules were first drawn from (Windows 11 25H2, a Wi-Fi 7 adapter, 24 logical cores), read-only:

- The rules judged the real log of 51 days exactly as it had been counted by hand: 82 disconnects (45 driver, 27 person, 8
  policy, 2 state change), 35 within 90 s of a sleep or a resume, 20 real drops of which 7 were blips, 122 attempts of which 23
  failed (10, 4, 4, 1 and 3 by cause, and 1 cancelled), 4 attempts stuck for more than 20 s.
- Windows reuses one `ConnectionId` for many attempts of a profile, so an outcome is paired with its attempt by profile. Pairing
  by id gave 22 false "stuck" findings on the real log and 4 by profile.
- The collector at rest, sampling every 30 s: 0.17% of one core (0.007% of the CPU), 113 MB working set (93 MB private), 0.8 s
  of CPU to start and read an hour of log back, 11 threads, no process left behind. That is the price of a PowerShell script
  with no new toolchain; a compiled collector would be smaller.
- Reading the log back from the start (51 days, 834 lines) took 3.5 s.
- The standalone Sentinel, the real compiled entry run with the Ancilla node on that PC for a minute with Watch on and Act off: it
  held the lock 0.3 s after it started; the node process takes 42 MB of working set and, with its PowerShell collector and that
  process's console host, the whole thing about 153 MB; 1.3 s of CPU to start (the 45-day log read) and then 0.2 s over the next
  51 s, about 0.4% of one core for node and PowerShell together, presence every 10 s included (the collector alone was 0.17% before
  presence); presence readings reached the app over loopback with the token ("here", not locked, idle times of 0 to 1.6 s while
  the person worked); it stopped cleanly when asked (exit 0, lock released, no process left) and the audit chain verified.
  Presence costs: 0.26 s once to compile the idle stub, 2 ms per `GetLastInputInfo` call, about 8 ms per `LogonUI` lookup.
- The same Sentinel as the single bundled file built the way the desktop script builds it (esbuild, one 135 KB file, 21 inputs, all
  of them in `sentinel/`, `canonical.ts` and `errors.ts`; it requires only node's own modules), run with the Ancilla node from a
  folder with no `node_modules` anywhere above it: it held the lock after 0.4 s, took 35 to 38 MB, showed live presence over
  loopback and stopped cleanly.
- The registration, run once live with the person's yes, as a standard account (not an administrator, no prompt): `schtasks
  /Create` from the generated XML was accepted (so the Run key fallback was not needed and not exercised), `/Run` started the
  Sentinel and it took the lock, and `/Delete` removed the task. Task Scheduler had also accepted the same XML when it was only
  parsed into an in-memory task (a logon trigger for the account, a 5-minute repetition, the account's own token, least privilege, no
  time limit, one instance, restart after failure every minute 999 times). The Sentinel the task had started was still running
  1.5 s after the task was ended and removed, which is why the launch script now passes `--parent-pid`.
- The screens: 59 tests of the words, requests, routing and notifications (plus 3 server tests: the profile list, the settings
  route, and that the host answers the saved settings without starting the Sentinel); 28 deliberate breaks of the compiled code,
  one per behavior (the wifi-down demotion, a first reading that is news, a finding said twice, the sticky flag, the batch, the
  digest hour, an approval offered for an edited order, a stale order shown, a wrong pin, the standalone call built by another
  switch, the dry-run default, the profile filter, a boot read that does not ask whether Watch is on, a digest asked for after Watch
  was switched off, a host that starts the Sentinel to answer the saved settings, a Settings section that reads the status), each
  made a test fail.
- The confirmation of the keep-running switch: 11 more tests (a flip only opens the dialog and sends nothing; the confirm sends
  `enable: true` once, and a second click while the dialog closes sends nothing; Cancel, Escape and a click outside send nothing
  and the switch stays off; flipping off acts at once; the dialog's words; the tab and Settings render the one view that holds
  it), and 27 deliberate breaks of the compiled code (a flip that sends, a confirm that sends nothing, `enable: false` or twice, a
  cancel that sends, an Escape that registers, buttons wired to each other, a dialog that is always open or missing from one
  place, the words about the task name, the restart, the Run list and the uninstall), each made a test fail. In the web demo, with
  its fake client and nothing registered, a headless browser flipped the switch: the dialog opened and the switch stayed off;
  2.6 s after Cancel, and after Escape, the switch was still off with no progress shown (a stray call would have turned it on after
  1.5 s); a confirm closed the dialog, showed the progress line and 2.8 s later the switch was on; flipping it off showed progress
  at once with no dialog. The same dialog opened from the Settings section.

## Limits

- Unless you switch on the background Sentinel it runs inside the Ancilla server and stops when the app does. With it on, it runs
  from sign-in to sign-out: after a reboot nobody is logged in, so nothing of the Sentinel runs until you log in (Windows' own
  auto-connect still works then); a fixed-command watchdog at system level would cover that and needs the administrator helper
  that is not decided. A PC that is asleep, shut down or signed out is not watched.
- Not run live: the lock screen reading (a `LogonUI.exe` in your session is how Windows 10 and 11 show it, but it was not seen here
  because the session never locked the screen; only "not locked" and idle times were read); a machine whose policy refuses a
  logon task to a standard account (here it was accepted, so the Run key fallback has only been tested against a command double);
  what the installer hooks do (they need an installer to run in; the release rehearsal builds one and shows whether the script
  compiles); the start at sign-in after an actual sign-out; and the Sentinel ending with its task after `--parent-pid` was added
  (the real-process test shows it ends within seconds of its launcher; the live check was not repeated).
- A console window can flash at sign-in: the launch script starts the Sentinel hidden, but PowerShell creates its own console
  before it can hide itself. Not observed: the live check started the task by hand, not at a sign-in.
- The order cannot restart the adapter or the Wi-Fi service (administrator rights), cannot fix a weak signal, a dead router or
  a PC that is asleep.
- Not run on the real PC: the Settings switch itself and its confirmation dialog (the live registration above was run by a
  script, not from a click on the switch), and whether a critical notice stays on screen in the desktop shell (the notification
  plugin it uses takes no "stay" flag; a browser does). The screens were checked in the web demo, where the routes are answered
  from made-up networks, and by tests.
- The notices come from the open window: with it closed the order still acts, and the summary and findings wait on the Desktop tab.
- The order was run live on one PC with one Wi-Fi network; a PC with two present Wi-Fi adapters gets a notice and no action.
- The reconnect for a missing internet was not run live: a half-dead link cannot be made without changing a firewall or network
  setting. It is proven on a fake clock (3 minutes, then every 10, the second proof, the guards), and the TCP part was run live,
  read-only, against the two default addresses.
- The health check is about IPv4 (the gateway, `IPv4Connectivity`, IPv4 addresses): a network with no IPv4 at all looks down to it.
  A network behind a captive portal looks like a missing internet (connected, the router answers, nothing beyond it), so do not
  name one in the order: it would be reconnected every 10 minutes. Each reconnect costs the local network a few seconds, and a
  provider outage means one every 10 minutes for as long as it lasts.
- The reason codes are the ones Windows 11 writes. A code the table does not know is never acted on.
- Not measured: Defender or other security software that blocks a PowerShell script; an adapter that is not Wi-Fi.
