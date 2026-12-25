#!/usr/bin/env bash
# Starts the packaged app over a fresh XDG tree and requires a healthy answer from its server, then quits it the way a
# user does, through the window, and checks what that leaves: the server gone within the app's grace, server-port as it
# was, the stdin line in server.log, the owner record gone and no process of the tree left. A second copy started as
# soon as the window is asked to close, while the first may still be closing, has to come up on the same port. The caller
# provides the display (xvfb-run). The process that shows the page is killed once, as WebKitGTK ends it when it fails: the
# window has to load the page again, or it could not even be closed. With --bus the caller also provides a session bus (dbus-run-session): a second copy
# started while the first runs is then forwarded to it and exits, one started during the close is opened again by
# the first once its server has stopped, and one that the running copy never answers, as a closing copy may not, starts
# the app itself. Without --bus the app sees no bus, and the data folder lock alone keeps the two copies apart: the
# first copy's server closes as soon as its window is asked to, and a copy started meanwhile waits for it. With
# --server, the server's own command line (the built cli.js) is started by hand over the app's data folder and the app
# launched over it: its server is refused, its window shows that Ancilla is already open and stays, and closing it
# ends the app while the server started by hand keeps serving.
#
# usage: smoke-linux.sh [--bus] [--server <cli.js>] <app> [app arguments...]
set -euo pipefail

bus=false
cli=''
while [ $# -gt 0 ]; do
  case "$1" in
    --bus) bus=true; shift ;;
    --server) cli="${2:-}"; shift 2 ;;
    *) break ;;
  esac
done
cmd=("$@")
[ "${#cmd[@]}" -gt 0 ] || { echo 'usage: smoke-linux.sh [--bus] [--server <cli.js>] <app> [app arguments...]' >&2; exit 2; }
if [ -n "$cli" ] && [ ! -f "$cli" ]; then
  echo "--server needs the built server command line; $cli is not a file." >&2
  exit 2
fi
[ -n "${DISPLAY:-}" ] || { echo 'DISPLAY is not set: run this under xvfb-run.' >&2; exit 2; }
if $bus && [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
  echo '--bus needs a session bus: run this under dbus-run-session.' >&2
  exit 2
fi

work="$(mktemp -d)"
data="$work/data/app.ancilla.desktop"
app=''
launches=0

# Every process of the app, its server and the webview's helpers included, inherits the tree's XDG_DATA_HOME. Another
# user's environ cannot be read; the redirect that fails is silenced before it is tried, or every such pid prints a line.
tree_processes() {
  local pid
  for pid in $(ls /proc | grep -E '^[0-9]+$'); do
    if tr '\0' '\n' 2>/dev/null < "/proc/$pid/environ" | grep -qx "XDG_DATA_HOME=$work/data"; then
      printf '%s %s\n' "$pid" "$(cat "/proc/$pid/comm" 2>/dev/null || true)"
    fi
  done
}

# Requires that one app process is left, $1 saying when. A helper that the app has just started carries the app's name
# until it runs its own program, so a count that is off is taken again for up to five seconds.
expect_one_app() {
  local count _
  for _ in $(seq 1 20); do
    count="$(tree_processes | awk '$2 == "ancilla"' | wc -l)"
    [ "$count" = 1 ] && return 0
    sleep 0.25
  done
  fail "expected one app process $1, found $count"
}

server_log() {
  find "$work" -name server.log -print -quit
}

cleanup() {
  local entry
  while read -r entry; do
    [ -n "$entry" ] && kill "${entry%% *}" 2>/dev/null && kill -CONT "${entry%% *}" 2>/dev/null || true
  done < <(tree_processes)
  if [ -n "${monitor:-}" ]; then kill "$monitor" 2>/dev/null || true; fi
  if [ -n "$app" ]; then kill -- "-$app" 2>/dev/null || true; fi
  if [ -n "${cli_pid:-}" ]; then kill "$cli_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$work/data" "$work/config" "$work/cache"
mkdir -m 700 "$work/runtime"

fail() {
  echo "$*" >&2
  echo '--- app output'
  cat "$work"/app-*.log 2>/dev/null || true
  echo '--- server.log'
  cat "$(server_log)" 2>/dev/null || true
  echo '--- processes of the tree'
  tree_processes
  exit 1
}

# Starts the app in a session of its own over the tree, with no session bus unless the caller gave one: a runtime
# folder of its own has no bus socket, so the app registers its single-instance plugin only under --bus.
launch() {
  launches=$((launches + 1))
  local without=()
  if ! $bus; then without=(-u DBUS_SESSION_BUS_ADDRESS); fi
  env "${without[@]}" XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache" \
    XDG_RUNTIME_DIR="$work/runtime" setsid "$@" > "$work/app-$launches.log" 2>&1 &
  app=$!
}

# A process that exists and is not a zombie waiting for its parent.
alive() {
  local state
  state="$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f1)"
  [ -n "$state" ] && [ "$state" != "Z" ]
}

# Waits up to $2 seconds for the process $1 to be gone, and prints how many it took.
wait_gone() {
  local pid=$1 limit=$2 waited=0
  while alive "$pid"; do
    [ "$waited" -lt $((limit * 4)) ] || return 1
    sleep 0.25
    waited=$((waited + 1))
  done
  echo $((waited / 4))
}

# Prints the version and the instance id of a healthy server on port $1.
health() {
  curl -fsS --max-time 1 "http://127.0.0.1:$1/api/health" -o "$work/health.json" 2>/dev/null \
    && node -e 'const h = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!h.ok || typeof h.instanceId !== "string") process.exit(1); process.stdout.write(`${h.version} ${h.instanceId}\n`);' "$work/health.json"
}

# Waits for server-port and a healthy answer on that port, setting port, version and instance; gives up early when
# the process $1 is gone. server-port is written only once the server has announced itself, so the file alone would
# nearly do, but only an answer proves the server.
wait_healthy() {
  local pid=${1:-} answer _
  for _ in $(seq 1 60); do
    if [ -f "$data/server-port" ]; then
      port="$(cat "$data/server-port")"
      if [[ "$port" =~ ^[0-9]+$ ]] && answer="$(health "$port")"; then
        version="${answer%% *}"
        instance="${answer#* }"
        return 0
      fi
    fi
    if [ -n "$pid" ] && ! alive "$pid"; then return 1; fi
    sleep 2
  done
  return 1
}

# The pid of the tree's server: started by the app with its data folder and the watchdog flag last. A program that the
# server has just started carries its command line until it runs its own, so this looks again for up to five seconds.
server_pid() {
  local found _
  for _ in $(seq 1 20); do
    found="$(pgrep -f -- "--data-dir $data --close-on-stdin-eof$" || true)"
    if [ "$(printf '%s' "$found" | grep -c .)" = 1 ]; then echo "$found"; return 0; fi
    sleep 0.25
  done
  fail "expected one server started with the watchdog flag, found: ${found:-none}"
}

# Asks the app's window to close as a window manager's close button does (WM_DELETE_WINDOW). xdotool's own windowclose
# destroys the X window from outside, which GTK takes for an error and aborts on: a crash, not a quit.
close_window() {
  local id='' _
  for _ in $(seq 1 60); do
    id="$(xdotool search --onlyvisible --name 'Ancilla$' 2>/dev/null | head -n 1 || true)"
    [ -n "$id" ] && break
    sleep 1
  done
  [ -n "$id" ] || fail 'no Ancilla window appeared'
  python3 - "$id" <<'PY'
import sys
from Xlib import X, display, protocol
d = display.Display()
window = d.create_resource_object("window", int(sys.argv[1]))
message = protocol.event.ClientMessage(window=window, client_type=d.intern_atom("WM_PROTOCOLS"), data=(32, [d.intern_atom("WM_DELETE_WINDOW"), X.CurrentTime, 0, 0, 0]))
window.send_event(message)
# Until the X server has read it: it drops what a client that is gone has left unread.
d.sync()
PY
}

# Quits the app through its window and requires what a quit leaves: no server, no app and no owner record.
quit_app() {
  local server _
  server="$(server_pid)"
  close_window
  wait_gone "$server" 25 > /dev/null || fail 'the server outlived the 25 seconds the app gives it'
  for _ in $(seq 1 40); do
    [ -z "$(tree_processes)" ] && break
    sleep 0.25
  done
  [ -z "$(tree_processes | awk '$2 == "node" || $2 == "ancilla"')" ] || fail "the app or its server outlived the quit: $(tree_processes)"
  [ ! -e "$data/ancilla.owner" ] || fail 'ancilla.owner was left behind'
}

launch "${cmd[@]}"
first=$app
wait_healthy "$first" || fail 'The packaged app did not start a healthy server.'
echo "Ancilla $version started on port $port (instance $instance)"
first_instance=$instance
server="$(server_pid)"
cp "$data/server-port" "$work/port-before"

# Prints the process that shows the page of the window.
page_process() {
  tree_processes | awk '$2 ~ /^WebKitWebProc/ { print $1; exit }'
}
for _ in $(seq 1 40); do page="$(page_process)"; [ -n "$page" ] && break; sleep 0.25; done
[ -n "$page" ] || fail 'no process shows the page'
kill -KILL "$page"
wait_gone "$page" 10 > /dev/null || fail 'the process of the page outlived being killed'
for _ in $(seq 1 60); do page="$(page_process)"; [ -n "$page" ] && break; sleep 0.25; done
[ -n "$page" ] || fail 'the window did not load its page again after the process of the page had ended'
grep -q 'loading the page again' "$work/app-$launches.log" || fail 'the app did not notice that the process of the page had ended'
# Closing asks the page, so it has to be there again by then.
sleep 3
wait_healthy "$first" || fail 'the app did not stay healthy when its page had ended'
[ "$instance" = "$first_instance" ] || fail 'the server did not outlive the page'
echo 'a page whose process had ended was loaded again'

if $bus; then
  # A second copy while the first runs is forwarded to the first by the single-instance plugin and exits.
  launch "${cmd[@]}"
  forwarded=$app
  wait_gone "$forwarded" 30 > /dev/null || fail 'a second launch under the session bus did not exit'
  wait "$forwarded" || fail "the forwarded launch exited with status $?"
  wait_healthy "$first" || fail 'the first copy did not stay healthy after the forwarded launch'
  [ "$instance" = "$first_instance" ] || fail 'the forwarded launch replaced the running server'
  cmp -s "$work/port-before" "$data/server-port" || fail 'the forwarded launch rewrote server-port'
  expect_one_app 'after the forwarded launch'
  # The plugin would forward it too, and exit whatever came of the call.
  grep -q 'has taken this launch' "$work/app-$launches.log" || fail 'the second launch reached the plugin: the handover before it did not find the running copy'
  echo 'a second launch was forwarded to the running copy'
fi

# The second copy is started as soon as the window has been asked to close. A close with no Muse host open ends in
# well under a second, so whether the second copy still meets the first is a matter of timing; which case it was is
# said below, and the end state has to be the same.
close_window
launch "${cmd[@]}"
second=$app
if alive "$first"; then echo 'the first copy was still closing when the second was started'; else echo 'the first copy had exited before the second was started'; fi
took="$(wait_gone "$server" 25)" || fail 'the server outlived the 25 seconds the app gives it'
echo "the server exited within $((took + 1)) seconds of the window closing"
wait_gone "$first" 10 > /dev/null || fail 'the app outlived its server by more than ten seconds'
grep -q 'stdin EOF received' "$(server_log)" || fail 'server.log has no stdin EOF line'
cmp -s "$work/port-before" "$data/server-port" || fail 'server-port changed across the quit'

# The copy started during the close comes up on the same port, with a server of its own. Under the bus it may have
# been forwarded to the closing copy, which then opens a fresh one after its stop: that one is not a child of this
# script, so only the port is watched.
watched=$second
if $bus; then watched=''; fi
wait_healthy "$watched" || fail 'the copy started during the close did not come up'
[ "$port" = "$(cat "$work/port-before")" ] || fail "the second copy came up on port $port instead of $(cat "$work/port-before")"
[ "$instance" != "$first_instance" ] || fail 'the second copy answered with the first server'
cmp -s "$work/port-before" "$data/server-port" || fail 'server-port changed across the second launch'
expect_one_app 'after the second launch'
server="$(server_pid)"
echo "a copy started during the close came up on port $port (instance $instance)"

close_window
wait_gone "$server" 25 > /dev/null || fail 'the second server outlived the 25 seconds the app gives it'
# The app exits once its server has stopped; the AppImage runtime then removes what it extracted before it goes.
for _ in $(seq 1 40); do
  [ -z "$(tree_processes)" ] && break
  sleep 0.25
done
left="$(tree_processes)"
[ -z "$(printf '%s' "$left" | awk '$2 == "node" || $2 == "ancilla"')" ] || fail "the app or its server outlived the quit by more than ten seconds: $left"
[ -z "$left" ] || echo "still winding down ten seconds after the quit: $left"
[ "$(grep -c 'stdin EOF received' "$(server_log)")" = 2 ] || fail 'server.log does not show both servers closing on stdin EOF'
cmp -s "$work/port-before" "$data/server-port" || fail 'server-port changed across the second quit'
[ ! -e "$data/ancilla.owner" ] || fail 'ancilla.owner was left behind'

# A window can take a while to go once it is asked to: an AppImage's page has its say first (the installed package's
# page has none). The server has to close when the window is asked to, not when it has gone, or a copy started
# meanwhile finds it live and is refused. The web view's process is frozen across the close, so that the page cannot
# answer, and the second copy has to come up all the same. Without a session bus only: with one, the second launch never
# gets as far as a server.
if ! $bus && [[ "${cmd[0]}" == *.AppImage ]]; then
  launch "${cmd[@]}"
  slow=$app
  wait_healthy "$slow" || fail 'the app did not start again'
  slow_instance=$instance
  server="$(server_pid)"
  # The page asks for its say on the close once it has loaded.
  sleep 5
  expect_one_app 'before its page was frozen'
  pages="$(tree_processes | awk '$2 ~ /^WebKitWebProces/ { print $1 }')"
  [ -n "$pages" ] || fail "no web view process to freeze: $(tree_processes)"
  kill -STOP $pages
  close_window
  launch "${cmd[@]}"
  waiting=$app
  wait_gone "$server" 25 > /dev/null || fail 'the server did not close while its window was still to go'
  wait_healthy "$waiting" || fail 'a copy started while the window was still to go did not come up'
  [ "$port" = "$(cat "$work/port-before")" ] || fail "that copy came up on port $port instead of $(cat "$work/port-before")"
  [ "$instance" != "$slow_instance" ] || fail 'that copy answered with the first server'
  windows="$(xdotool search --onlyvisible --name 'Ancilla$' 2>/dev/null | wc -l || true)"
  [ "$windows" = 2 ] || fail "the first window did not wait for its page, so this round showed nothing: $windows windows"
  # Let go of the page: a window that was waiting for it goes now.
  kill -CONT $pages 2>/dev/null || true
  wait_gone "$slow" 10 > /dev/null || fail 'the first copy outlived its page by more than ten seconds'
  expect_one_app 'after the slow close'
  quit_app
  echo 'a copy started while the window was still to go came up'
fi

# A copy can end with a second launch's call unanswered, as a closing one does when the call comes last, and the launch
# must not end with it. The running copy is frozen, so that the call stays queued at it, and killed once the call is on
# the bus.
if $bus; then
  launch "${cmd[@]}"
  ending=$app
  wait_healthy "$ending" || fail 'the app did not start again'
  ending_instance=$instance
  server="$(server_pid)"
  expect_one_app 'before it was frozen'
  # Under an AppImage the app is a child of the process that was launched.
  frozen="$(tree_processes | awk '$2 == "ancilla" { print $1 }')"
  dbus-monitor --session "type='method_call',member='ExecuteCallback'" > "$work/monitor.log" 2>&1 &
  monitor=$!
  # Once it listens it says so, with lines about its own name.
  for _ in $(seq 1 40); do [ -s "$work/monitor.log" ] && break; sleep 0.25; done
  kill -STOP "$frozen"
  launch "${cmd[@]}"
  later=$app
  for _ in $(seq 1 120); do
    grep -q 'member=ExecuteCallback' "$work/monitor.log" && break
    sleep 0.25
  done
  grep -q 'member=ExecuteCallback' "$work/monitor.log" || fail 'the second launch never called the frozen copy'
  kill "$monitor"
  kill -KILL "$frozen"
  wait_gone "$server" 25 > /dev/null || fail 'the server of the killed copy outlived it by 25 seconds'
  wait_healthy "$later" || fail 'the launch was lost with the copy that ended without answering it'
  [ "$port" = "$(cat "$work/port-before")" ] || fail "the launch that took over came up on port $port instead of $(cat "$work/port-before")"
  [ "$instance" != "$ending_instance" ] || fail 'the launch that took over answered with the server of the killed copy'
  expect_one_app 'after the copy that never answered'
  quit_app
  echo 'a launch was not lost with a copy that ended before it answered'

  # Two launches at once with nothing running, as a double click is, or two launches during a close: the second reaches
  # the first while that one is still starting. A window made for it then would be a second one, or end the app.
  launch "${cmd[@]}"
  sleep 0.05
  launch "${cmd[@]}"
  wait_healthy || fail 'neither of two launches at once came up'
  expect_one_app 'after two launches at once'
  sleep 3
  windows="$(xdotool search --onlyvisible --name 'Ancilla$' 2>/dev/null | wc -l || true)"
  [ "$windows" = 1 ] || fail "two launches at once left $windows windows"
  quit_app
  echo 'two launches at once left one window'
fi

# A server started by hand over the app's data folder, and the app launched over it: the app's own server is
# refused, the window shows that Ancilla is already open and stays (an app that aborts on that page is gone within
# seconds), nothing in the folder is touched, and closing the window ends the app alone. The server started by hand
# runs outside the tree, so the tree's own checks do not count it.
if [ -n "$cli" ]; then
  node "$cli" --data-dir "$data" --port 0 > "$work/cli.log" 2>&1 < /dev/null &
  cli_pid=$!
  cli_port=''
  for _ in $(seq 1 60); do
    cli_port="$(sed -n 's#^ancilla-server listening on http://127\.0\.0\.1:\([0-9]*\)$#\1#p' "$work/cli.log")"
    [ -n "$cli_port" ] && break
    alive "$cli_pid" || fail 'the server started by hand over the data folder exited before it announced itself'
    sleep 1
  done
  [ -n "$cli_port" ] || fail 'the server started by hand never announced itself'
  answer="$(health "$cli_port")" || fail 'the server started by hand does not answer'
  cli_instance="${answer#* }"
  cp "$data/ancilla.owner" "$work/owner-before" || fail 'the server started by hand left no owner record'
  launch "${cmd[@]}"
  refused=$app
  for _ in $(seq 1 60); do
    grep -q 'owns the data folder' "$(server_log)" && break
    alive "$refused" || fail 'the app launched over an owned folder exited before its server was refused'
    sleep 1
  done
  grep -q 'owns the data folder' "$(server_log)" || fail "the app's server was not refused over the owned folder"
  sleep 3
  alive "$refused" || fail 'the app launched over an owned folder did not stay up on its page'
  [ -n "$(xdotool search --onlyvisible --name 'Ancilla$' 2>/dev/null)" ] || fail 'the app launched over an owned folder shows no window'
  cmp -s "$work/owner-before" "$data/ancilla.owner" || fail 'the refused launch touched the owner record'
  cmp -s "$work/port-before" "$data/server-port" || fail 'the refused launch rewrote server-port'
  answer="$(health "$cli_port")" || fail 'the server started by hand stopped answering while the app was refused'
  [ "${answer#* }" = "$cli_instance" ] || fail 'the refused launch replaced the server started by hand'
  [ -z "$(tree_processes | awk '$2 == "node"')" ] || fail "the refused launch left a server of its own: $(tree_processes)"
  close_window
  wait_gone "$refused" 10 > /dev/null || fail 'the app launched over an owned folder outlived its window by more than ten seconds'
  answer="$(health "$cli_port")" || fail 'the server started by hand stopped answering after the app closed'
  [ "${answer#* }" = "$cli_instance" ] || fail 'closing the refused app replaced the server started by hand'
  cmp -s "$work/owner-before" "$data/ancilla.owner" || fail 'closing the refused app touched the owner record'
  kill -TERM "$cli_pid"
  wait "$cli_pid" || fail "the server started by hand exited with status $? on SIGTERM"
  [ ! -e "$data/ancilla.owner" ] || fail 'the server started by hand left its owner record behind'
  echo 'a launch over a folder owned by a server started by hand was refused, and its page stayed up'
fi

# A panic in any copy, whether or not the checks above saw its effect.
! grep -q 'panicked at' "$work"/app-*.log || fail 'an app process panicked'
echo "Ancilla $version quits cleanly and keeps port $port"
