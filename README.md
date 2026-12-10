# gLiveWall

<img src="./icon.svg" width="128" height="128" alt="gLiveWall icon" align="right" onerror="this.style.display='none'"/>

A lightweight, high-performance live video and photo-slideshow wallpaper extension for both your **Desktop** and **Lockscreen** on **GNOME Shell 45–51**.

<img src="./preview.png" alt="gWidgets preview" align="center" onerror="this.style.display='none'"/>

**gLiveWall** is designed as the official companion backdrop extension to **[gWidgets](https://github.com/serious-capybara/gwidgets)** (`gwidgets@serious-capybara.com`). Its desktop layer sits cleanly above GNOME's static wallpaper actors and strictly below `gWidgets`' `.widget-layer`, keeping desktop widgets, drag-and-drop gestures, clicks, and Overview previews smooth and unobstructed.

---

## Key Features

- **Independent Desktop & Lockscreen Wallpapers:** Configure separate video files, video folders, single photos, or photo slideshows for your Desktop and Lockscreen.
- **Smart Folder Auto-Detection:** Selecting a file or folder automatically identifies video vs. photo mode. Any folder containing videos is strictly treated as a video playlist so video controls apply consistently without mixing videos into image slideshows.
- **Zero-Contention Startup & Poster Pre-Caching:** Whenever a video is selected, `gLiveWall` automatically extracts a high-quality still frame into `~/.cache/glivewall/`. On boot, login, or reload, this cached frame appears immediately while video decoding waits for your configured startup delay (`0–5000 ms`) so `gLiveWall` does not compete with GNOME Shell or `gWidgets`.
- **Automatic Blank & Stall Recovery:** If a video fails to load, errors out, or stalls, `gLiveWall` automatically falls back to your cached video screenshot, the GNOME system wallpaper, or a clean dark backdrop instead of leaving a blank screen.
- **Power & Screen Awareness:** Automatically pauses playback and timers when the monitor blanks/turns off, when suspending, when locked (pausing desktop playback while the lockscreen takes over), or when running on battery without AC power.
- **Lockscreen Password Prompt Polish:** Independently configure pausing, background dimming (`1–100`), blur (`1–100`), and smooth transition animation speed (`250–1000 ms`) when opening the unlock password prompt.
- **gWidgets Companion Integration:** Renders non-reactive, non-focusable desktop layers positioned below `.widget-layer` in `_backgroundGroup` and cleanly mirrors wallpapers into GNOME Overview and Workspace Animations without interfering with `gWidgets`.

---

## Requirements & Dependencies

1. **GNOME Shell:** Versions **45, 46, 47, 48, 49, 50, or 51**.
2. **GStreamer Runtime & Plugins (for live video playback):**
   - `gstreamer1.0` (`Gst`, `GstApp`, `GstVideo` GObject introspection typelibs)
   - `gst-plugins-base`, `gst-plugins-good`, and codec plugins (`gst-plugins-bad` / `gst-libav` / VA-API) for MP4, MKV, WebM, etc.
3. **Video Frame Extraction (for automatic startup/fallback poster caching):**
   - `ffmpeg` (preferred) or `gst-launch-1.0` (`gst-plugins-good` JPEG encoder).

---

## Preferences Overview

Open **gLiveWall** Preferences from GNOME Extensions (`gnome-extensions prefs glivewall@serious-capybara`) to configure four organized tabs:

- **General:** Toggle desktop and lockscreen live wallpapers independently, configure the startup video delay (`0–5000 ms`), toggle automatic video screenshot pre-caching, clear the local screenshot cache, or reset all settings to defaults.
- **Desktop:** Choose a video, photo, or folder source; set slideshow image duration (`3–3600 s`), scaling mode (**Cover**, **Fit**, **Stretch**), and video audio volume (`0–100%`); configure playlist ordering (**Sequential**, **Shuffle**, **Random**) and start item (**Random**, **First by name**, **Last played**); and choose playback end actions (**Loop**, **Pause**, **Next file**), blank fallbacks, and battery pause behavior.
- **Lockscreen:** Independent source, scaling, playlist, playback-end, fallback, and battery settings for the lockscreen, plus dedicated **Password Prompt** controls for pausing, dimming intensity, blur radius, and transition duration (`250–1000 ms`).
- **About:** Extension version, repository links, direct link to companion extension **gWidgets**, and license details.

---

## Manual Installation

```bash
git clone https://github.com/serious-capybara/glivewall.git
cd glivewall
glib-compile-schemas --strict schemas/
mkdir -p ~/.local/share/gnome-shell/extensions/glivewall@serious-capybara
cp -r compatibility.js core desktop extension.js icon.svg LICENSE locale lockscreen logger.js metadata.json playback preferences prefs.js schemas stylesheet.css ~/.local/share/gnome-shell/extensions/glivewall@serious-capybara/
```

Log out and back in if running a new Wayland session for the first time, then enable **gLiveWall**:

```bash
gnome-extensions enable glivewall@serious-capybara
```

---

## Credits

- **[serious-capybara](https://github.com/serious-capybara)** — Creator and maintainer of **gLiveWall**, built as the companion live wallpaper extension to **[gWidgets](https://github.com/serious-capybara/gwidgets)**.
- **[Google Antigravity](https://antigravity.google)** — AI development platform used to build, optimize, and refine **gLiveWall**.

---

## License

This project is licensed under the **GNU General Public License v3.0**. See [LICENSE](LICENSE) for details.
