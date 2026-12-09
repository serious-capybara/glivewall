# Build Prompt & Architecture Specification: **gLiveWall** (`glivewall@serious-capybara`)

You are building **gLiveWall**, a lightweight, high-performance GNOME Shell extension that brings live video and photo-slideshow wallpapers to both the **Desktop** and the **Lockscreen** on GNOME Shell **45 through 51**.

**gLiveWall** is the official companion extension built to work seamlessly alongside **gWidgets** (`gwidgets@serious-capybara.com`). Its desktop backdrop must coexist cleanly behind `gWidgets`' desktop widgets without interfering with widget rendering, drag-and-drop, click events, or desktop overview previews.

---

## 1. Extension Identity & Metadata

Create `metadata.json` with:
- **Name:** `gLiveWall`
- **UUID:** `glivewall@serious-capybara`
- **Gettext Domain:** `glivewall@serious-capybara`
- **Settings Schema:** `org.gnome.shell.extensions.glivewall`
- **Supported GNOME Shell Versions:** `["45", "46", "47", "48", "49", "50", "51"]`
- **Session Modes:** `["user", "unlock-dialog"]` (required for lockscreen wallpaper support)
- **Description:** Clearly state that **gLiveWall** is a lightweight desktop and lockscreen live wallpaper extension (video & slideshow) designed as the companion backdrop extension to work seamlessly alongside **gWidgets**.
- **Custom Icon (`icon.svg`):** Create a clean, original SVG icon (`icon.svg` in the project root) tailored to **gLiveWall** (e.g., an Adwaita-inspired rounded display/wallpaper frame with subtle motion/playback wave accents suitable for light and dark backgrounds), and embed it in `README.md` (and optionally reference it in Preferences' About section).

---

## 2. Hard Constraints: GNOME Guidelines, Modularization & File Size

1. **Strict `< 1000` Lines Per File Limit:**
   - **No source file (`.js`, `.css`, `.xml`) may exceed 1000 lines of code.** Aim to keep modules focused and concise (ideally ~100–500 lines each).
   - **Modularize aggressively:** Split responsibilities cleanly into dedicated modules rather than writing monolithic `extension.js` or `prefs.js` files. Suggested layout:
     - `extension.js` — thin `Extension` entry point (`enable` / `disable` lifecycle only)
     - `compatibility.js` — GNOME Shell 45–51 compatibility helpers (e.g., `St.BoxLayout` orientation, `child-added` vs `actor-added`, blur effect `radius` vs `sigma`)
     - `logger.js` — lightweight logging helper
     - `core/mediaDetector.js` — file/folder inspection & video vs. image type detection
     - `core/playlist.js` — sequential, shuffle, random ordering & start-with (`random`, `first-by-name`, `last-played`) state
     - `core/screenshotCache.js` — automatic high-quality video frame extraction & local poster cache
     - `core/powerMonitor.js` — UPower / D-Bus battery & charging state watcher
     - `playback/videoPlayer.js` — resource-efficient video playback engine (loop/pause/next-file, volume, scaling mode)
     - `playback/slideshowPlayer.js` — lightweight image slideshow with preloaded next frame & smooth transitions
     - `playback/wallpaperSurface.js` — unified backdrop surface handling scaling (`stretch`, `fit`, `cover`), blank/error fallback to cached screenshot, and startup poster-first loading
     - `desktop/wallpaperController.js` — desktop `_backgroundGroup` integration & multi-monitor sync
     - `lockscreen/lockscreenController.js` — `Main.screenShield` & `unlock-dialog` integration, password-prompt pause/dim/blur & transition animation
     - `preferences/helpers.js`, `preferences/generalPage.js`, `preferences/mediaPage.js`, `preferences/aboutPage.js`
     - `prefs.js` — Libadwaita Preferences window matching **gWidgets**

2. **Follow Official GNOME Shell Extension Review Guidelines (`gjs.guide`):**
   - **Strict Process Isolation:** Never import `St`, `Clutter`, `Meta`, `Shell`, or `Main` inside `prefs.js` or `preferences/*`. Never import `Gtk`, `Gdk`, or `Adw` inside `extension.js` or runtime Shell modules.
   - **Zero Top-Level Side Effects:** Do not create actors, connect signals, start timers, or query settings at module top level or inside `enable()`-free constructors.
   - **Signal & Resource Cleanup:** Use `connectObject()` / `disconnectObject()` consistently. On `disable()` and `destroy()`, remove every `GLib` timeout/idle source (`GLib.Source.remove`), cancel every `Gio.Cancellable`, terminate any helper subprocesses, release media/GStreamer pipelines, disconnect all `Main.layoutManager` / `Main.panel` / `Main.screenShield` / `Gio.Settings` signals, and `.destroy()` every created `Clutter`/`St` actor.
   - **No Expando Properties on GObjects:** Store per-actor metadata in `WeakMap` or controller records rather than attaching custom properties directly onto `St`/`Clutter` GObject instances.
   - **`unlock-dialog` Session Mode Hygiene:** When active in `unlock-dialog` (lockscreen), only run lockscreen backdrop functionality; never expose user notifications, clipboard, file dialogs, or settings windows while locked, and cleanly tear down/reinitialize when transitioning between `user` and `unlock-dialog` modes.

3. **Maximum Efficiency, Low Memory & Smooth Performance:**
   - **Automatic Video Screenshot Pre-Cache & Boot/Startup Optimization:**
     - Whenever a video source is configured or loaded, automatically capture and cache a high-quality still frame screenshot of the video into `GLib.get_user_cache_dir()/glivewall/` (using a one-shot background frame extractor such as GStreamer / `ffmpeg` / `gst-launch-1.0` with cancellation and size/cache pruning).
     - **Fast Startup / Zero Contention Trick:** On boot, login, or extension enable, **display the cached high-quality screenshot immediately** (instant wallpaper with near-zero CPU/GPU/I/O cost) and **defer heavy video pipeline startup** (via an idle / configurable startup delay) so `gLiveWall` does not compete for CPU/disk/compositor resources with GNOME Shell or **gWidgets** during system startup.
     - Whenever a video fails to play, stalls, or goes blank, seamlessly display this cached screenshot instead of a blank/black background.
   - **Smart Lifecycle & Resource Conservation:**
     - Automatically pause playback and timers when the monitor is off/blanked, when locked (desktop playback pauses while lockscreen handles lockscreen playback), or when running on battery without AC power (when enabled).
     - Dispose unused image textures/pixbufs immediately on slide swap; avoid polling loops (use event-driven signals, D-Bus `PropertiesChanged`, and `Gio.FileMonitor` or clean timers).
     - Handle monitor hotplug, display zoom/scale changes, and landscape/portrait rotation cleanly without leaking actors or spawning duplicate playback pipelines.

---

## 3. Compatibility & Integration with **gWidgets**

Design desktop backdrop placement to work cleanly behind **gWidgets**:
- **Layering in `_backgroundGroup`:** Place `gLiveWall`'s desktop backdrop container inside `Main.layoutManager._backgroundGroup` **above** GNOME's native `Meta.BackgroundActor`s, but **strictly below** any `gWidgets` `.widget-layer` actor (`style_class === 'widget-layer'` or checking `actor.has_style_class_name?.('widget-layer')`).
  - Listen for `child-added` (or `actor-added` on GNOME 45) on `_backgroundGroup` to keep `gLiveWall` positioned below `.widget-layer` while remaining above static background actors, without fighting `gWidgets` in an infinite restack loop.
- **Non-blocking Input:** Set `reactive: false` and `can_focus: false` on all desktop backdrop actors so pointer clicks, drags, right-clicks, and `gWidgets` `Super+W` drag-and-drop gestures pass straight through cleanly.
- **Multi-monitor & Overview:** Size/position per monitor (or primary/all monitors cleanly) and avoid breaking GNOME Overview clones or workspace animations (`WorkspaceAnimation`).

---

## 4. Preferences Window Design (Matching **gWidgets**)

Build `prefs.js` using **GTK 4 + Libadwaita (`Adw`)** with the exact same visual layout and polish as **gWidgets**:
- **Window:** Default size `940 × 680`, title `gLiveWall`.
- **Top-level Container:** `Adw.ToastOverlay` -> `Adw.NavigationSplitView` (`min_sidebar_width: 240`, `max_sidebar_width: 290`) with an `Adw.Breakpoint` for `max-width: 640sp` setting `collapsed: true`.
- **Left Sidebar (`Adw.NavigationPage`):** `Adw.ToolbarView` with `Adw.HeaderBar` (`show_end_title_buttons: false`) and a `Gtk.ScrolledWindow` (`hscrollbar_policy: NEVER`, `vexpand: true`) containing a `Gtk.ListBox` (`SINGLE` selection, `css_classes: ['navigation-sidebar']`). Each sidebar row is a horizontal `Gtk.Box` (`spacing: 12`, `8px` margins) with a `16px` `Gtk.Image` and an ellipsized left-aligned `Gtk.Label`.
- **Right Content Area (`Adw.NavigationPage`):** `Adw.ToolbarView` with `Adw.HeaderBar` (`show_start_title_buttons: false`) and a `Gtk.Stack` (`CROSSFADE`, `150ms` transition duration) holding the 4 pages.
- **All Titles & Descriptions:** Every `Adw.PreferencesGroup` and every control row must have clear, natural wording and a concise short subtitle/description explaining what it does.

### Exact 4 Sidebar Tabs (in Order)

1. **`General`** (`preferences-system-symbolic`)
2. **`Desktop`** (`preferences-desktop-wallpaper-symbolic` / `video-display-symbolic`)
3. **`Lockscreen`** (`changes-prevent-symbolic` / `system-lock-screen-symbolic`)
4. **`About`** (`dialog-information-symbolic`)

---

## 5. Detailed Settings Specification Per Tab

### Tab 1: **General**
Include well-organized general groups with clear titles and short descriptions:
- **Wallpaper Activation** (`Adw.PreferencesGroup`):
  - **Enable desktop live wallpaper** (`Adw.SwitchRow`) — Toggle live video or slideshow playback on the desktop background.
  - **Enable lockscreen live wallpaper** (`Adw.SwitchRow`) — Toggle live video or slideshow playback on the lockscreen.
- **Performance & Startup** (`Adw.PreferencesGroup`):
  - **Startup video delay (ms)** (`Adw.SpinRow`, e.g., `0–5000 ms`, default ~`1200 ms`) — Show the cached high-quality screenshot immediately on boot or reload and wait before starting video decoding so `gLiveWall` does not compete with GNOME Shell or `gWidgets`.
  - **Pre-cache video screenshots automatically** (`Adw.SwitchRow`, default `true`) — Generate high-quality fallback/startup frames automatically whenever a video source is chosen.
  - **Clear screenshot cache** (`Adw.ActionRow` with Clear action button & toast feedback) — Remove cached preview frames to free disk space.
- **Maintenance** (`Adw.PreferencesGroup`):
  - **Reset all settings** (`Adw.ActionRow` / confirmation action) — Restore default `gLiveWall` configuration.

---

### Tab 2: **Desktop**
Organize cleanly into named groups with appropriate titles and short descriptions:

1. **Wallpaper Source** (`Adw.PreferencesGroup` — e.g. title: **Source**, description: *Choose a video, image, or folder and configure how it scales and plays.*)
   - **Source** (`Adw.ActionRow` with clear **Select File** and **Select Folder** buttons, plus a **Clear** button and subtitle showing the chosen path + auto-detected type badge/text such as `Video`, `Video Folder`, `Photo`, or `Photo Slideshow`):
     - Automatically detect whether the selected file or folder is a **video** source or **photo** source.
     - **Important Folder Rule:** If the user selects a folder containing videos (or all-video contents), enforce video-mode behavior consistently across both Desktop and Lockscreen — restrict selection/filtering to supported video files and ensure video controls apply cleanly without treating a video folder as an image slideshow.
   - **Image duration (seconds)** (`Adw.SpinRow`, e.g., `3–3600s`, default `30s`):
     - Subtitle: *How long each photo remains visible before advancing to the next image.*
     - **Sensitivity Rule:** **Gray out (`set_sensitive(false)`) whenever the active Source is a video** (single video or video folder).
   - **Scaling mode** (`Adw.ComboRow` — options: **Cover**, **Fit**, **Stretch**, default **Cover**):
     - Subtitle: *How the wallpaper fills the screen: Cover crops to fill, Fit preserves the full frame, and Stretch fills without preserving aspect ratio.*
   - **Video volume** (`Adw.SpinRow` or `Gtk.Scale` row `0–100%`, default `0%`):
     - Subtitle: *Audio playback level for video wallpapers (set to 0 to keep muted).*
     - **Sensitivity Rule:** Active when the active Source is a **video**; **gray out (`set_sensitive(false)`) whenever the active Source is a photo/slideshow or unset**.

2. **Playlist** (`Adw.PreferencesGroup` — title: **Playlist**, description: *Control playback ordering and starting item for folder playlists and slideshows.*)
   - **Order** (`Adw.ComboRow` — options: **Sequential**, **Shuffle**, **Random**):
     - Subtitle: *Choose whether folder items play in order, as a non-repeating shuffle, or randomly.*
   - **Start with** (`Adw.ComboRow` — options: **Random**, **First by name**, **Last played**):
     - Subtitle: *Select which item begins playback when the wallpaper starts or reloads.*
   - *(Automatically grey out or show helpful disabled state when a single static image is selected and playlist ordering does not apply; keep active for folders/multi-item sources.)*

3. **Events** (`Adw.PreferencesGroup` — title: **Events**, description: *Configure playback end behavior, fallback handling, and power saving rules.*)
   - **On playback end** (`Adw.ComboRow` — options: **Loop** *(default)*, **Pause**, **Next file**):
     - Subtitle: *What happens when a video finishes playing: repeat the current video, pause on the final frame, or advance to the next video.*
     - *(Keep active for video sources; gray out for photo-only sources. If `Next file` is chosen on a single video, behave cleanly without stalling.)*
   - **Action on blank** (`Adw.ComboRow` / setting — default: **Show cached video screenshot**; optional alternatives such as **System wallpaper** or **Dark fallback**):
     - Subtitle: *Fallback displayed if a video source goes blank, stalls, or fails to load. Automatically captures a high-quality frame beforehand for instant startup and seamless fallback.*
     - **Required behavior:** Whenever a video is selected or loaded, automatically capture and store a high-quality screenshot of the video. Use that screenshot **both** as the instant pre-load poster at startup/reboot/enable (before the video starts playing) **and** as the fallback if playback ever goes blank or errors out.
   - **Stop on battery** (`Adw.SwitchRow`):
     - Subtitle: *Pause live video or slideshow playback and display the cached static frame whenever the device is running on battery and not charging.*

---

### Tab 3: **Lockscreen**
Includes its **own independent** **Source** (with **Image duration**, **Scaling mode**, **Video volume** and exact same auto-detection & sensitivity rules), **Playlist** (**Order**, **Start with**), and **Events** (**On playback end**, **Action on blank**, **Stop on battery**) groups using separate lockscreen GSettings keys, **PLUS**:

4. **Password Prompt** (`Adw.PreferencesGroup` — title: **Password Prompt**, description: *Adjust playback, dimming, blur, and transition timing when entering your unlock password.*)
   - **Pause during password prompt** (`Adw.SwitchRow`):
     - Subtitle: *Pause video or slideshow playback while the password input prompt is shown.*
   - **Dim during password prompt** (`Adw.SwitchRow`):
     - Subtitle: *Darken the lockscreen wallpaper behind the password entry to improve readability.*
   - **Dim intensity** (`Adw.SpinRow`, range **`1` to `100`**, default e.g. `45`):
     - Subtitle: *Strength of the dimming overlay applied during the password prompt (1–100).*
     - **Sensitivity Rule:** Sensitive only when **Dim during password prompt** is enabled.
   - **Blur during password prompt** (`Adw.SwitchRow`):
     - Subtitle: *Apply a background blur to the lockscreen wallpaper while the password prompt is active.*
   - **Blur radius** (`Adw.SpinRow`, e.g. range `1` to `100`, default e.g. `24`):
     - Subtitle: *Blur strength applied to the lockscreen wallpaper during the password prompt.*
     - **Sensitivity Rule:** Sensitive only when **Blur during password prompt** is enabled.
   - **Transition animation speed (ms)** (`Adw.SpinRow`, **default `400`**, **minimum `250`**, **maximum `1000`**, step `25` or `50`):
     - Subtitle: *Duration of the transition animation between the normal lockscreen and the password prompt (250–1000 ms).*

---

### Tab 4: **About**
Match **gWidgets**' `About` page structure:
- **Application info group** (`gLiveWall`, subtitle explaining it is the companion live wallpaper extension built for desktop & lockscreen integration alongside **gWidgets**).
- **Version** row (`metadata['version-name']` / `metadata.version`).
- **Links:** Source repository, Issue tracker, and a direct link/reference to **gWidgets** (`https://github.com/serious-capybara/gwidgets`).
- **License / Credits:** GNU GPL v3.0.

---

## 6. Local Installer, Documentation & `.gitignore`

Make sure to create all supporting project files:
1. **`local/install.sh` (Executable Local Development Installer):**
   - Create `local/install.sh` (`chmod +x`) that:
     1. Compiles the GSettings schema (`glib-compile-schemas "${SOURCE_DIR}/schemas/"`).
     2. Atomically copies only the runtime extension files (`compatibility.js`, `core`, `desktop`, `extension.js`, `LICENSE`, `locale`, `lockscreen`, `logger.js`, `metadata.json`, `playback`, `preferences`, `prefs.js`, `schemas`, `stylesheet.css`, etc. — excluding dev-only files like `local`, `README.md`, `PLAN.md`, `.git`) into `~/.local/share/gnome-shell/extensions/glivewall@serious-capybara/`.
     3. Reloads the extension cleanly using `gnome-extensions disable glivewall@serious-capybara` and `gnome-extensions enable glivewall@serious-capybara`.
2. **`.gitignore`:**
   - Ensure `local` (the `local/` folder containing `install.sh`) is listed in `.gitignore` so local development helper scripts are never committed unintentionally.
3. **`README.md`:**
   - Create a thorough, well-structured `README.md` in the repository root that includes:
     - `gLiveWall` header with `<img src="./icon.svg" ... />`.
     - Overview highlighting Desktop & Lockscreen live video/slideshow support, startup screenshot caching, power/password-prompt intelligence, and seamless **gWidgets** companion integration.
     - Supported GNOME Shell versions (**45–51**) and any runtime dependencies (e.g., GStreamer plugins / `ffmpeg` if used for video decoding or screenshot extraction).
     - Overview of all Preferences tabs (**General**, **Desktop**, **Lockscreen**, **About**).
     - Manual installation steps (cloning, `glib-compile-schemas`, copying files to `~/.local/share/gnome-shell/extensions/glivewall@serious-capybara/`, enabling via `gnome-extensions enable`) — without referencing the gitignored `local/install.sh` in user-facing README instructions.
     - Credits and GNU GPL v3.0 license section.

---

## 7. Schema, Translations & Verification Checklist

Before finishing implementation:
1. Define all keys cleanly in `schemas/org.gnome.shell.extensions.glivewall.gschema.xml` with strict ranges/choices (`250–1000` for lockscreen transition speed, `1–100` for dim intensity, valid enums for scaling mode, playlist order, start-with, playback-end, and action-on-blank) and compile with `glib-compile-schemas --strict`.
2. Verify **every single file** in the project is **under 1000 lines**.
3. Verify all JS modules parse cleanly in `gjs` (`Reflect.parse(..., {target: 'module'})`) and instantiate all 4 preference pages in `gjs` (`Adw`/`Gtk`) with zero runtime errors, verifying all sensitivity rules (video grays out Image duration; photo grays out Video volume; dim/blur toggles control their intensity fields).
4. Verify no `St`/`Clutter`/`Shell` imports exist in `prefs.js` or `preferences/*`, and verify full `disable()` cleanup in `extension.js`.
5. Confirm `icon.svg`, `README.md`, `.gitignore` (containing `local`), and executable `local/install.sh` are all present and accurate.
