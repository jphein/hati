#!/usr/bin/env bash
# Lifecycle checks for the merge PR's review findings (jphein/hati#3, xreview round 1), run INSIDE a nested session
# by `FIXES=1 tools/nested-test.sh …` (never against a live session: it needs the nested bus and unsafe mode).
# Each line prints PASS or FAIL with what it read.
#   tools/fixes-checks.sh <uuid>
set -u
UUID=$1
ev() { gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval "$1" 2>&1 | tail -1; }
E="Main.extensionManager.lookup('$UUID').stateObj"
FAILS=0
verdict() { # name, got, want
  if [ "$2" = "$3" ]; then echo "fix $1: PASS ($2)"; else echo "fix $1: FAIL (got $2, want $3)"; FAILS=$((FAILS+1)); fi
}
val() { sed -E "s/^\(true, '\"?([^\"']*)\"?'\)$/\1/" <<<"$1"; }

# 1. a hidden highlight stays hidden through a style refresh and a realm tint (r1 item 1)
ev "$E._autoHide._hide(); 'hidden'" >/dev/null; sleep 0.6
ev "$E._setRealmTint([10,200,30]); $E._refreshStyle(); 'tinted'" >/dev/null; sleep 0.3
verdict "1 hidden-through-tint opacity" "$(val "$(ev "String($E._containerActor.opacity)")")" 0
ev "$E._autoHide._show(); $E._setRealmTint(null); 'shown'" >/dev/null; sleep 0.4

# 2. a screen-cast handle's stopped handler is released on disable (r1 item 2): a fake handle stands in for Mutter's
ev "global._fakeCast = { n: 0, dis: [], connect(sig, cb) { this.cb = cb; return 4242; }, disconnect(id) { this.dis.push(id); } }; $E._onCastHandle(global._fakeCast); String($E._casting)" >/dev/null
ev "Main.extensionManager.disableExtension('$UUID'); 'off'" >/dev/null; sleep 1
verdict "2 cast handler released on disable" "$(val "$(ev "global._fakeCast.dis.join(',')")")" 4242
ev "Main.extensionManager.enableExtension('$UUID'); 'on'" >/dev/null; sleep 2

# 3. enabling through the master toggle reads rgb-enabled (r1 item 3; inherited from upstream)
ev "Main.extensionManager.disableExtension('$UUID'); 'off'" >/dev/null; sleep 1
ev "const s = $E.getSettings(); s.set_boolean('enabled', false); s.set_boolean('rgb-enabled', true); $E._rgbEnabled = undefined; $E._rgbSpeed = undefined; 'set (a fresh instance holds neither)'" >/dev/null
ev "Main.extensionManager.enableExtension('$UUID'); 'on'" >/dev/null; sleep 2
ev "$E._settings.set_boolean('enabled', true); 'toggled'" >/dev/null; sleep 1
verdict "3 rgb read on toggle-enable" "$(val "$(ev "String($E._rgbEnabled)")")" true

# 4. a disable while enable() awaits the shaders leaves nothing behind (r1 item 4)
ev "Main.extensionManager.disableExtension('$UUID'); 'off'" >/dev/null; sleep 1
ev "$E.enable(); $E.disable(); 'raced'" >/dev/null; sleep 2
verdict "4 enable-then-disable leaves no actor" "$(val "$(ev "String(!!$E._containerActor) + '/' + String(!!$E._keybound) + '/' + String(!!$E._indicator)")")" "false/false/false"
ev "Main.extensionManager.enableExtension('$UUID'); 'on'" >/dev/null; sleep 2
verdict "4b re-enabled after the race" "$(val "$(ev "String(!!$E._containerActor)")")" true

# 5. a migration that completes after a disable writes nothing, on every completion path (r2 item 1): the flag is
# reset with every key, and the migration is started under a stale generation (as if a disable came in between)
# the reset settles first (dconf applies it asynchronously; a migration started in the same call still sees the old
# user values and takes its synchronous branch), then the migration runs and must reach its async completion
ev "const s = $E._settings; for (const k of s.settings_schema.list_keys()) s.reset(k); 'reset'" >/dev/null; sleep 2
verdict "5a reset left no user value" "$(val "$(ev "const s = $E._settings; s.settings_schema.list_keys().filter((k) => s.get_user_value(k) !== null).join(',') || 'none'")")" none
ev "const c = new imports.gi.Gio.Cancellable(); c.cancel(); $E._migrateFromHati($E._gen - 1, c); 'stale, and its read fails (cancelled)'" >/dev/null; sleep 3
verdict "5 stale migration writes nothing" "$(val "$(ev "String($E._settings.get_boolean('migrated-from-hati'))")")" false

[ "$FAILS" = 0 ] || { echo "fixes-checks: $FAILS FAIL"; exit 1; }
