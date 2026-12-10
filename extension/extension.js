// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Szymon Wilczek

import Clutter from "gi://Clutter";
import Cogl from "gi://Cogl";
import GLib from "gi://GLib";
import GObject from "gi://GObject";
import Meta from "gi://Meta";
import Shell from "gi://Shell";
import St from "gi://St";
import Gio from "gi://Gio";
import Cairo from "gi://cairo";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import { parseColor, hslToRgb } from "./utils.js";
import {
  buildDrawSettings,
  calculateCanvasSize,
} from "./modules/style-manager.js";
import { Physics, STEP_MS } from "./modules/physics.js";
import { Glow } from "./modules/glow.js";
import { getAnimation } from "./animations/animations.js";
import { renderHighlight } from "./modules/highlight-renderer.js";
import { initShaders } from "./shaders/shaders.js";
import { Magnifier } from "./modules/magnifier.js";
import { AutoHide } from "./modules/auto-hide.js";
import Indicator from "./modules/indicator.js";
import { Spotlight } from "./modules/spotlight.js";
import { debugLog } from "./debug.js";
import { Arcane } from "./modules/arcane.js";
import { RealmPulse } from "./modules/realm-pulse.js";

export default class HatiExtension extends Extension {
  constructor(metadata) {
    super(metadata);
    this._containerActor = null;
    this._outerRing = null;
    this._innerRing = null;
    this._settings = null;
    this._settingsChangedId = null;
    this._indicator = null;
    // bumped by every enable and disable: an enable whose await outlived a disable, and an async migration
    // that completes after one, see a newer generation and do nothing (merge review r1 item 4)
    this._gen = 0;
  }

  async enable() {
    debugLog("[Arcane] Enabling cursor highlighter...");
    const gen = ++this._gen;

    await initShaders(this.path);
    if (gen !== this._gen) return; // disabled while the shaders loaded

    this._settings = this.getSettings();
    this._migrateFromHati(gen);
    this._interfaceSettings = new Gio.Settings({
      schema_id: "org.gnome.desktop.interface",
    });

    // watch for settings changes
    this._settingsChangedId = this._settings.connect(
      "changed",
      (settings, key) => {
        this._onSettingsChanged(key);
      },
    );

    // watch for system accent changes
    this._interfaceSettingsChangedId = this._interfaceSettings.connect(
      "changed::accent-color",
      () => {
        if (this._settings.get_boolean("use-system-accent")) {
          this._refreshStyle();
        }
      },
    );

    this._syncIndicator();

    // only proceed if enabled
    if (!this._settings.get_boolean("enabled")) {
      return;
    }

    this._createHighlightActor();

    debugLog("[Arcane] Enabled successfully");
  }

  disable() {
    debugLog("[Arcane] Disabling cursor highlighter...");
    this._gen++;

    if (this._indicator) {
      this._indicator.destroy();
      this._indicator = null;
    }

    this._removeHighlightActor();

    // cleanup settings
    if (this._settings) {
      if (this._settingsChangedId) {
        this._settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = null;
      }
      this._settings = null;
    }

    if (this._interfaceSettings) {
      if (this._interfaceSettingsChangedId) {
        this._interfaceSettings.disconnect(this._interfaceSettingsChangedId);
        this._interfaceSettingsChangedId = null;
      }
      this._interfaceSettings = null;
    }

    debugLog("[Arcane] Disabled successfully");
  }

  _createHighlightActor() {
    if (this._outerRing) {
      return; // already created!
    }

    this._rgbEnabled = this._settings.get_boolean("rgb-enabled");
    this._rgbSpeed = this._settings.get_double("rgb-speed");

    this._containerActor = new St.Widget({
      style_class: "hati-container",
      reactive: false,
      can_focus: false,
      layout_manager: new Clutter.BinLayout(),
    });

    this._canvas = new St.DrawingArea({
      style_class: "hati-canvas",
      reactive: false,
      can_focus: false,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._canvas.connect("repaint", (area) => {
      this._drawHighlight(area);
    });

    if (Shell.util_set_hidden_from_pick) {
      Shell.util_set_hidden_from_pick(this._containerActor, true);
      Shell.util_set_hidden_from_pick(this._canvas, true);
    }

    this._containerActor.add_child(this._canvas);

    this._highlightActor = this._canvas;
    this._outerRing = this._canvas;
    this._innerRing = null;

    this._physics = new Physics(this._settings);

    this._glow = new Glow(this._settings);

    this._magnifier = new Magnifier(this._settings, this._physics);
    this._magnifier.init();

    // magnifier activation
    this._stageEventId = global.stage.connect(
      "captured-event",
      (actor, event) => {
        return this._onStageEvent(event);
      },
    );

    this._autoHide = new AutoHide(
      this._settings,
      this._highlightActor,
      this._containerActor,
    );

    this._spotlight = new Spotlight(this._settings);
    this._arcane = new Arcane(this._settings, this._interfaceSettings);
    this._casting = 0; // active screen-cast handles (OBS, portals)
    this._castHandles = new Set(); // { handle, id }: each handle's "stopped" connection, released on teardown
    this._applySubtle();
    this._realmTint = null;
    this._realmPulse = new RealmPulse(this._settings, (rgb) => this._setRealmTint(rgb));

    // recording-friendly: Mutter creates a remote-access handle per screen cast (OBS on Wayland
    // goes through the portal), so this is event-driven and costs nothing when nobody records.
    try {
      this._rac = global.backend.get_remote_access_controller();
      this._racId = this._rac.connect("new-handle", (_c, handle) => this._onCastHandle(handle));
    } catch (e) {
      this._rac = null;
    }
    // the one-key toggle
    try {
      Main.wm.addKeybinding("subtle-toggle-key", this._settings, Meta.KeyBindingFlags.NONE,
        Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => {
          this._settings.set_boolean("recording-subtle", !this._settings.get_boolean("recording-subtle"));
        });
      this._keybound = true;
    } catch (e) {
      this._keybound = false;
    }

    this._refreshStyle();

    global.stage.add_child(this._containerActor);

    // keep unredirect off for as long as the actor exists
    global.compositor.disable_unredirect();
    this._containerActor.connect("destroy", () =>
      global.compositor.enable_unredirect(),
    );

    // start physics, driven by the frame clock of the monitor the highlight
    // is on, so every frame gets a fresh position at any refresh rate
    this._timeline = new Clutter.Timeline({
      actor: this._containerActor,
      duration: 1000,
      repeat_count: -1,
    });
    this._timeline.connect("new-frame", (timeline) => {
      this._tick(timeline.get_delta());
    });
    this._lastPointer = null;

    // timeline pauses while nothing moves
    this._cursorTracker = global.backend.get_cursor_tracker();
    this._cursorMovedId = this._cursorTracker.connect(
      "position-invalidated",
      () => this._wake(),
    );
    this._wake();
  }

  _wake() {
    if (!this._timeline || this._timeline.is_playing()) return;

    if (this._idlePollId) {
      GLib.source_remove(this._idlePollId);
      this._idlePollId = null;
    }
    this._timeline.start();
  }

  _pause() {
    this._timeline.stop();

    // button presses and modifier changes dont move the pointer,
    // and over client windows the stage sees no event for them,
    // so poll for those
    this._idlePollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
      const [x, y, mask] = global.get_pointer();
      const [lastX, lastY, lastMask] = this._lastPointer;
      if (x === lastX && y === lastY && mask === lastMask)
        return GLib.SOURCE_CONTINUE;

      this._idlePollId = null;
      this._wake();
      return GLib.SOURCE_REMOVE;
    });
  }

  _isSettled(pointerX, pointerY, mask) {
    const last = this._lastPointer;
    return (
      last !== null &&
      last[0] === pointerX &&
      last[1] === pointerY &&
      last[2] === mask &&
      this._physics.isSettled(pointerX, pointerY) &&
      !this._clickState.active &&
      !this._rgbLive() &&
      !this._magnifier?.isActive() &&
      (!this._autoHide || this._autoHide.isSettled())
    );
  }

  // Arcane Cursor: an auto-hidden highlight is invisible (opacity 0), so cycling its hue keeps the
  // frame loop running for a change nobody sees. On katana (rgb-enabled, size 200, glow 100) the
  // perpetual hue cycle was the idle cost (2026-09-26: gnome-shell ~55% of a core with the cursor
  // still). The cycle resumes on the next wake, when auto-hide shows the highlight again.
  _rgbLive() {
    const hidden = this._autoHide && this._autoHide.isHidden();
    return !!(this._rgbEnabled && !hidden && this._drawSettings && this._drawSettings.color);
  }

  // One-time, read-only migration: if our own path (/org/gnome/shell/extensions/arcane-cursor/) has
  // never been written, copy JP's upstream Hati values (/org/gnome/shell/extensions/hati/) for every
  // key we share. `dconf dump` runs asynchronously, so enabling never waits on it; the old path is
  // only read.
  // `cancellable` is a test seam: a cancelled one makes the read fail (tools/fixes-checks.sh, check 5)
  _migrateFromHati(gen, cancellable = null) {
    const s = this._settings;
    if (s.get_boolean("migrated-from-hati")) return;
    const keys = s.settings_schema.list_keys();
    if (keys.some((k) => k !== "migrated-from-hati" && s.get_user_value(k) !== null)) {
      s.set_boolean("migrated-from-hati", true); // ours already has values: never overwrite them
      return;
    }
    try {
      const proc = Gio.Subprocess.new(
        ["dconf", "dump", "/org/gnome/shell/extensions/hati/"],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
      );
      proc.communicate_utf8_async(null, cancellable, (p, res) => {
        // disabled meanwhile: nothing is written on ANY completion path, a failed read included, so the next
        // enable migrates (merge review r2 item 1)
        if (gen !== this._gen) return;
        try {
          const [, out] = p.communicate_utf8_finish(res);
          if (keys.some((k) => k !== "migrated-from-hati" && s.get_user_value(k) !== null)) {
            s.set_boolean("migrated-from-hati", true); // values were written while dconf ran: keep them
            return;
          }
          let copied = 0;
          for (const line of (out || "").split("\n")) {
            const m = line.match(/^([a-z0-9-]+)=(.*)$/);
            if (!m || !keys.includes(m[1]) || m[1] === "migrated-from-hati") continue;
            try {
              const type = s.settings_schema.get_key(m[1]).get_value_type();
              s.set_value(m[1], GLib.Variant.parse(type, m[2], null, null));
              copied++;
            } catch (e) {
              // a value that no longer parses for our schema: keep our default
            }
          }
          debugLog(`[Arcane] migrated ${copied} settings from Hati`);
        } catch (e) {
          // dconf unavailable: keep defaults
        }
        s.set_boolean("migrated-from-hati", true);
      });
    } catch (e) {
      s.set_boolean("migrated-from-hati", true);
    }
  }

  _updatePhysicsConstants() {
    if (this._physics) {
      this._physics.updateConstants();
    }
  }

  _removeHighlightActor() {
    if (this._containerActor) {
      if (this._cursorMovedId) {
        this._cursorTracker.disconnect(this._cursorMovedId);
        this._cursorMovedId = null;
        this._cursorTracker = null;
      }

      if (this._idlePollId) {
        GLib.source_remove(this._idlePollId);
        this._idlePollId = null;
      }

      if (this._timeline) {
        this._timeline.stop();
        this._timeline = null;
      }

      // disconnect stage event handler
      if (this._stageEventId) {
        global.stage.disconnect(this._stageEventId);
        this._stageEventId = null;
      }

      global.stage.remove_child(this._containerActor);
      this._containerActor.destroy();
      this._containerActor = null;

      if (this._magnifier) {
        this._magnifier.destroy();
        this._magnifier = null;
      }

      if (this._spotlight) {
        this._spotlight.destroy();
        this._spotlight = null;
      }

      if (this._arcane) {
        this._arcane.destroy();
        this._arcane = null;
      }
      if (this._realmPulse) {
        this._realmPulse.destroy();
        this._realmPulse = null;
      }
      if (this._rac && this._racId) this._rac.disconnect(this._racId);
      for (const c of this._castHandles ?? []) {
        try {
          c.handle.disconnect(c.id);
        } catch (e) {
          // the handle is already gone
        }
      }
      this._castHandles = null;
      this._casting = 0;
      this._rac = null;
      this._racId = 0;
      if (this._keybound) Main.wm.removeKeybinding("subtle-toggle-key");
      this._keybound = false;

      if (this._autoHide) {
        this._autoHide.destroy();
        this._autoHide = null;
      }

      if (this._glow) {
        this._glow = null;
      }

      if (this._physics) {
        this._physics = null;
      }

      this._rgbTint = null;
      this._rgbTintColor = null;
      this._canvas = null;
      this._highlightActor = null;
      this._outerRing = null;
      this._innerRing = null;
      this._clickState = null;
      this._drawSettings = null;
    }
  }

  // magnifier: key event handler
  _onStageEvent(event) {
    if (this._magnifier && this._magnifier.handleKeyEvent(event)) this._wake();
    return Clutter.EVENT_PROPAGATE;
  }

  /**
   * Per-frame update
   * @param {number} deltaMs - Time since the previous frame in ms
   */
  _tick(deltaMs) {
    if (!this._containerActor || !this._highlightActor) return;

    const [pointerX, pointerY, mask] = global.get_pointer();
    const containerWidth = this._containerActor.get_width();
    const containerHeight = this._containerActor.get_height();

    if (this._magnifier) {
      this._magnifier.pollActivation(mask);
    }

    const [curX, curY] = this._physics.update(pointerX, pointerY, deltaMs);

    if (this._magnifier) {
      this._magnifier.update(curX, curY);
    }

    // detect button state from mask
    const leftPressed = (mask & Clutter.ModifierType.BUTTON1_MASK) !== 0;
    const rightPressed = (mask & Clutter.ModifierType.BUTTON3_MASK) !== 0;
    const anyPressed = leftPressed || rightPressed;

    if (this._autoHide) {
      this._autoHide.update(curX, curY, anyPressed, deltaMs);
    }

    if (this._spotlight) {
      this._spotlight.pollActivation(mask);
      this._spotlight.update(curX, curY);
    }

    if (this._arcane) {
      this._arcane.update(pointerX, pointerY, mask, GLib.get_monotonic_time() / 1000);
    }

    if (!this._clickState) {
      this._clickState = {
        active: false,
        button: null, // 'left' / 'right'
        progress: 0.0, // 0.0 to 1.0
        closing: false, // true if releasing button
      };
    }

    // detect button state from mask
    const pressedButton = leftPressed ? "left" : rightPressed ? "right" : null;

    // react to state changes
    if (anyPressed && !this._clickState.active) {
      // START CLICK
      this._clickState.active = true;
      this._clickState.button = pressedButton;
      this._clickState.progress = 0.0;
      this._clickState.closing = false;
      this._canvas.queue_repaint();
    } else if (
      !anyPressed &&
      this._clickState.active &&
      !this._clickState.closing
    ) {
      // RELEASE CLICK
      this._clickState.closing = true;
    }

    // animate progress
    if (this._clickState.active) {
      const speed = (0.15 * deltaMs) / STEP_MS;

      if (!this._clickState.closing) {
        if (this._clickState.progress < 1.0) {
          this._clickState.progress = Math.min(
            1.0,
            this._clickState.progress + speed,
          );
          this._canvas.queue_repaint();
        }
      } else {
        if (this._clickState.progress > 0.0) {
          this._clickState.progress = Math.max(
            0.0,
            this._clickState.progress - speed,
          );
          this._canvas.queue_repaint();
        } else {
          this._clickState.active = false;
          this._clickState.button = null;
        }
      }
    }

    this._containerActor.set_position(
      curX - containerWidth / 2,
      curY - containerHeight / 2,
    );

    if (this._rgbLive()) {
      const now = GLib.get_monotonic_time() / 1000; // ms
      const speed = this._rgbSpeed || 2.0;
      const hue = (now * speed * 0.1) % 360;
      const rgb = hslToRgb(hue, 1.0, 0.5);

      if (this._clickState.active) {
        this._setRgbTint(false);
        this._setDrawColor(rgb.red, rgb.green, rgb.blue);
        this._canvas.queue_repaint();
      } else {
        this._setRgbTint(true);
        this._rgbTintColor.red = rgb.red;
        this._rgbTintColor.green = rgb.green;
        this._rgbTintColor.blue = rgb.blue;
        this._rgbTint.set_tint(this._rgbTintColor);
      }
    }

    const settled = this._isSettled(pointerX, pointerY, mask);
    this._lastPointer = [pointerX, pointerY, mask];
    if (settled) this._pause();
  }

  /**
   * Switch between recoloring the highlight on the GPU and drawing the color
   * into the canvas. With the tint on, the canvas holds a white highlight
   * and only the effect's uniform changes each frame, so the hue animation
   * needs no Cairo redraw.
   * @param {boolean} enabled
   */
  _setRgbTint(enabled) {
    if (enabled === !!this._rgbTint) return;

    if (enabled) {
      this._rgbTintColor = new Cogl.Color({
        red: 255,
        green: 255,
        blue: 255,
        alpha: 255,
      });
      this._rgbTint = new Clutter.ColorizeEffect({ tint: this._rgbTintColor });
      this._canvas.add_effect(this._rgbTint);
      this._setDrawColor(255, 255, 255);
    } else {
      this._canvas.remove_effect(this._rgbTint);
      this._rgbTint = null;
      this._rgbTintColor = null;
    }
    this._canvas.queue_repaint();
  }

  _setDrawColor(red, green, blue) {
    const color = this._drawSettings.color;
    color.red = red;
    color.green = green;
    color.blue = blue;
    color.alpha = 1.0;
  }

  _toggleHighlight() {
    if (this._settings.get_boolean("enabled")) {
      this._createHighlightActor();
    } else {
      this._removeHighlightActor();
    }
  }

  _syncIndicator() {
    const show = this._settings.get_boolean("show-indicator");

    if (show && !this._indicator) {
      this._indicator = new Indicator(this.path, this._settings, () => {
        this.openPreferences();
      });
      Main.panel.addToStatusArea("arcane-cursor", this._indicator);
    } else if (!show && this._indicator) {
      this._indicator.destroy();
      this._indicator = null;
    }
  }

  _onSettingsChanged(key) {
    this._wake();

    if (key === "show-indicator") {
      this._syncIndicator();
      return;
    }

    if (key === "enabled") {
      this._toggleHighlight();
      return;
    }

    if (
      key === "inertia-stiffness" ||
      key === "inertia-smoothness" ||
      key === "inertia-enabled"
    ) {
      this._updatePhysicsConstants();
      return;
    }

    if (key === "glow" || key === "glow-radius" || key === "glow-spread") {
      if (this._glow) {
        this._glow.updateConstants();
      }
    }

    if (key === "rgb-enabled") {
      this._rgbEnabled = this._settings.get_boolean("rgb-enabled");
    }
    if (key === "rgb-speed") {
      this._rgbSpeed = this._settings.get_double("rgb-speed");
    }

    if ((key === "recording-subtle" || key === "recording-auto-subtle") && this._arcane) {
      this._applySubtle();
    }

    this._refreshStyle();
  }

  // A screen cast started: subtle while it runs. Its "stopped" connection is kept so teardown can release it; a
  // handle that outlived a disable must never decrement a later enable's count (merge review r1 item 2).
  _onCastHandle(handle) {
    if (!this._castHandles) return;
    this._casting++;
    this._applySubtle();
    const entry = { handle, id: 0 };
    entry.id = handle.connect("stopped", () => {
      try {
        handle.disconnect(entry.id);
      } catch (e) {
        // already gone
      }
      if (!this._castHandles?.delete(entry)) return;
      this._casting = Math.max(0, this._casting - 1);
      this._applySubtle();
    });
    this._castHandles.add(entry);
  }

  _applySubtle() {
    if (!this._arcane) return;
    const auto = this._settings.get_boolean("recording-auto-subtle") && this._casting > 0;
    this._arcane.setSubtle(this._settings.get_boolean("recording-subtle") || auto);
  }

  // Realm pulse: tint the arcane effects, and the aura itself unless RGB mode owns its colour.
  _setRealmTint(rgb) {
    this._realmTint = rgb;
    if (this._arcane) this._arcane.setTint(rgb);
    if (!this._rgbEnabled) {
      this._refreshStyle();
      if (rgb && this._drawSettings && this._drawSettings.color) {
        this._drawSettings.color.red = rgb[0];
        this._drawSettings.color.green = rgb[1];
        this._drawSettings.color.blue = rgb[2];
        this._canvas?.queue_repaint();
      }
    }
  }

  _refreshStyle() {
    if (!this._highlightActor || !this._containerActor) return;

    this._drawSettings = buildDrawSettings({
      settings: this._settings,
      interfaceSettings: this._interfaceSettings,
      glow: this._glow,
    });

    if (!this._rgbEnabled) this._setRgbTint(false);
    else if (this._rgbTint) this._setDrawColor(255, 255, 255);

    const totalSize = calculateCanvasSize(this._drawSettings.size, this._glow);

    this._containerActor.set_size(totalSize, totalSize);
    this._canvas.set_size(totalSize, totalSize);
    this._canvas.queue_repaint();

    if (!this._autoHide?.isHidden()) this._containerActor.set_opacity(255);
  }

  _drawHighlight(area) {
    renderHighlight(area, {
      drawSettings: this._drawSettings,
      clickState: this._clickState,
      glow: this._glow,
      settings: this._settings,
    });
  }
}
