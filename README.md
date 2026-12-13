# macOS Spaces

English | [中文](README.zh.md)

A KDE Plasma 6 KWin script that brings macOS Mission Control / Spaces behavior to Linux: fullscreen and fully maximized windows automatically move into their own dedicated virtual desktop spaces, with safe asynchronous scheduling and built-in dynamic regular desktop management.

## Requirements

- KDE Plasma 6.0+ (KWin 6, Wayland or X11)
- For macOS-style independent Spaces across multiple monitors: KDE Plasma 6.7 / 6.8+ with per-output virtual desktops enabled (see [Multi-Monitor Setup](#multi-monitor-setup))

## Installation

### From Release

Download `com.ymwm.macosspaces.kwinscript` from [Releases](https://github.com/yingmanwumen/plasma-macos-spaces/releases), then install it with `kpackagetool6`:

```bash
kpackagetool6 -t KWin/Script -i com.ymwm.macosspaces.kwinscript
```

To upgrade an existing installation:

```bash
kpackagetool6 -t KWin/Script -u com.ymwm.macosspaces.kwinscript
```

Alternatively, open **System Settings → Window Management → KWin Scripts → Install from File...** and select the `.kwinscript` file.

### From Source

```bash
git clone https://github.com/yingmanwumen/plasma-macos-spaces.git
kpackagetool6 -t KWin/Script -i plasma-macos-spaces
```

### Usage

1. Open **System Settings → Window Management → KWin Scripts**.
2. Enable **macOS Spaces** and click **Apply**.
   - If you previously used `temporary-virtual-desktops`, `macsimize6`, or similar virtual desktop scripts, disable them to avoid conflicting desktop removals.
3. Maximize or fullscreen any normal window:
   - A dedicated Space named after the application (e.g. `Firefox`, `Konsole`) is inserted immediately to the right of the window's current desktop.
   - Exiting fullscreen, unmaximizing, or closing the window returns focus to the original desktop and removes the empty Space.
   - Quick-tiling a maximized window (e.g. `Meta+Left` / `Meta+Right`) returns it to the original desktop and preserves the half/quarter tile geometry.
   - Minimizing a maximized window keeps its Space intact and switches back to the original desktop until restored or closed.

## Multi-Monitor Setup

On KDE Plasma 6.7 / 6.8+, enable **per-screen virtual desktops** so entering a fullscreen/maximized Space on one monitor switches only that monitor without affecting your other displays (matching macOS's *"Displays have separate Spaces"*):

- **System Settings**: open **System Settings → Window Management → Virtual Desktops** (or **Window Behavior**) and enable independent virtual desktops per screen.
- **Or via CLI** (`~/.config/kwinrc`, `[Windows]` section):
  ```bash
  kwriteconfig6 --file kwinrc --group Windows --key PerOutputVirtualDesktops true
  qdbus6 org.kde.KWin /KWin org.kde.KWin.reconfigure
  ```

When `PerOutputVirtualDesktops=true` is enabled, `macOS Spaces` automatically uses KWin's per-screen APIs (`currentDesktopForScreen` / `setCurrentDesktopForScreen`) to switch and return only the window's output, and protects desktops currently visible on any monitor from accidental deletion. On older Plasma 6 releases without per-output desktops, it falls back gracefully to global virtual desktops.

## Configuration

Open **System Settings → Window Management → KWin Scripts** and click the configure button on **macOS Spaces**.

| Option | Default | Description |
| --- | --- | --- |
| Dedicated Space for fullscreen windows | On | Move fullscreen (`F11` / app fullscreen) windows into their own Space |
| Dedicated Space for fully maximized windows | On | Move fully maximized windows (`maximizeMode === 3`) into their own Space; half-tiled windows are unaffected |
| Excluded applications | `lattedock, latte-dock, touchegg, spectacle, wemeet, dwarfort, xwaylandvideobridge` | Comma-separated window class/name substrings to ignore (Picture-in-Picture windows are also ignored automatically) |
| Keep one spare empty desktop at the end | On | Maintain one empty regular desktop at the far right |
| Never remove Desktop 1 | On | Keep Desktop 1 even when empty |
| Return to Desktop 1 when an active empty desktop is removed | On | Automatically return to Desktop 1 when the current regular desktop is cleaned up |
| Space transition debounce | `60 ms` | Async debounce delay before applying Space transitions (`20`–`500 ms`) |
| Empty desktop cleanup delay | `600 ms` | Delay before balancing empty regular desktops and renumbering `Desktop N` (`100`–`5000 ms`) |
| New desktop grace period | `1000 ms` | Protection window before newly created regular desktops can be auto-removed (`0`–`10000 ms`) |

## Implementation Notes

- **Zero synchronous re-entrancy**: KWin signal handlers (`maximizedChanged`, `fullScreenChanged`, `minimizedChanged`, `tileChanged`, `closed`) only enqueue window IDs; all desktop topology mutations run serially inside debounced `QTimer` callbacks and re-fetch live windows by `internalId`.
- **Safe minimize handling**: Minimizing a window on a dedicated Space never mutates `window.desktops` or removes the desktop during `minimizedChanged`, avoiding `kwin_wayland` crashes seen with Firefox maximize-then-minimize transitions.
- **No `onAllDesktops` animation hacks**: Relies on native KWin virtual desktop switch animations instead of temporarily toggling sticky window state.
- **Switch-before-remove**: Never calls `workspace.removeDesktop()` on `workspace.currentDesktop` in the same tick; switches away first and removes on a deferred tick.
- **Quick-tile preservation**: Captures `window.tile` geometry before moving a window out of its Space and re-applies the native KWin quick-tile slot on the destination desktop if KWin detaches the tile across desktops.

## Uninstall

Disable **macOS Spaces** in **System Settings → Window Management → KWin Scripts**, then run:

```bash
kpackagetool6 -t KWin/Script -r com.ymwm.macosspaces
```

## References & Background

This script was written to address stability and coordination issues encountered when using existing KWin scripts on KDE Plasma 6 Wayland:

- **macsimize6** / **fullscreenToNewDesktop** / **fullscreenify**
  - **KWin Wayland crashes on maximize → minimize**: Mutating virtual desktops (`createDesktop` / `removeDesktop`) and `window.desktops` synchronously inside KWin signal callbacks (such as `maximizedChanged` / `minimizedChanged`) can crash and restart `kwin_wayland`, especially with Wayland CSD clients like Firefox when minimizing a maximized window.
  - **`onAllDesktops` pseudo-animation side effects**: Temporarily setting `window.onAllDesktops = true` to simulate desktop-switch animations clears `window.desktops`, creating state races during rapid minimize/restore transitions and requiring fragile grace-period workarounds in other scripts.
  - **Quick-tile detachment**: Moving a maximized window out of its dedicated desktop via `Meta+Left` / `Meta+Right` causes KWin to drop `window.tile` across desktops, leaving the window un-tiled or stuck at full-screen size.
- **Temporary Virtual Desktops** (`temporary-virtual-desktops`, by Berlioz-Ubiquitus / wsdfhjxc)
  - Inspired the regular desktop lifecycle options (`oneSpare`, `keepFirst`, `backHome`, `Desktop N` renumbering, and creation grace period).
  - **Dual-script desktop races**: Running a separate empty-desktop cleaner alongside a macOS-style Space script causes both scripts to call `createDesktop` / `removeDesktop` and change `workspace.currentDesktop` concurrently (e.g. `backHome` jumping to Desktop 1 while a Space exits back to its origin desktop, or `oneSpare` spawning extra desktops when a Space is created). Unifying both in a single serialized scheduler eliminates these conflicts.

## License

[MIT](LICENSE)
