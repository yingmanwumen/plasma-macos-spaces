# macOS Spaces

[English](README.md) | 中文

用于 KDE Plasma 6 的 KWin 脚本，在 Linux 上实现贴近 macOS Mission Control / Spaces 的体验：全屏和全向最大化窗口自动进入独立虚拟桌面（Space），并内置安全异步调度与常规桌面动态管理。

## 环境要求

- KDE Plasma 6.0+（KWin 6，Wayland 或 X11）
- 多显示器独立 Space（类似 macOS「显示器具有单独的空间」）：需 KDE Plasma 6.7 / 6.8+ 并开启每屏独立虚拟桌面（见[多显示器配置](#多显示器配置)）

## 安装

### 从 Release 安装

在 [Releases](https://github.com/yingmanwumen/plasma-macos-spaces/releases) 下载 `com.ymwm.macosspaces.kwinscript`，执行：

```bash
kpackagetool6 -t KWin/Script -i com.ymwm.macosspaces.kwinscript
```

覆盖升级：

```bash
kpackagetool6 -t KWin/Script -u com.ymwm.macosspaces.kwinscript
```

也可以在 **系统设置 → 窗口管理 → KWin 脚本 → 从文件安装...** 中选择下载的 `.kwinscript` 文件。

### 从源码安装

```bash
git clone https://github.com/yingmanwumen/plasma-macos-spaces.git
kpackagetool6 -t KWin/Script -i plasma-macos-spaces
```

### 使用

1. 打开 **系统设置 → 窗口管理 → KWin 脚本**。
2. 勾选启用 **macOS Spaces** 并点击 **应用**。
   - 如果之前启用过 `temporary-virtual-desktops`、`macsimize6` 等管理虚拟桌面的脚本，建议先停用以避免脚本之间互相删除桌面。
3. 将任意普通窗口最大化或全屏：
   - 脚本会在当前桌面右侧新建一个以应用名命名的专属 Space（如 `Firefox`、`Konsole`）并自动切过去。
   - 退出全屏、取消最大化或关闭窗口时，自动切回原桌面并回收空 Space。
   - 在专属 Space 中对最大化窗口执行半屏平铺（如 `Meta+Left` / `Meta+Right`）时，会自动移回原桌面并保留半屏/四分屏平铺状态与尺寸。
   - 最大化状态下最小化窗口时，不会删除 Space，仅切回原桌面；还原时再切回该 Space。

## 多显示器配置

在 KDE Plasma 6.7 / 6.8+ 下，如果你使用多个物理显示器，建议开启 **每屏独立虚拟桌面**，这样在一块屏幕上全屏/最大化进 Space 时只会切换该屏幕，不会影响其他显示器当前画面（与 macOS 的「显示器具有单独的空间」一致）：

- **图形界面**：打开 **系统设置 → 窗口管理 → 虚拟桌面**（或 **窗口行为**），开启每个屏幕独立的虚拟桌面选项。
- **命令行开启**（写入 `~/.config/kwinrc` 的 `[Windows]` 节）：
  ```bash
  kwriteconfig6 --file kwinrc --group Windows --key PerOutputVirtualDesktops true
  qdbus6 org.kde.KWin /KWin org.kde.KWin.reconfigure
  ```

检测到 `PerOutputVirtualDesktops=true` 时，`macOS Spaces` 会自动改用 KWin 原生的按屏接口（`currentDesktopForScreen` / `setCurrentDesktopForScreen`），仅切换窗口所在物理屏，并在回收桌面时检查所有屏幕的当前桌面避免误删；在不支持该特性的旧版 Plasma 6 上则自动回退为全局虚拟桌面模式。

## 配置项

在 **系统设置 → 窗口管理 → KWin 脚本** 中点击 **macOS Spaces** 的配置按钮。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| 全屏窗口使用独立 Space | 开启 | 窗口全屏（`F11` 或应用全屏）时自动进入专属 Space |
| 全向最大化窗口使用独立 Space | 开启 | 全向最大化（`maximizeMode === 3`）时进入专属 Space；半屏平铺不受影响 |
| 排除应用 | `lattedock, latte-dock, touchegg, spectacle, wemeet, dwarfort, xwaylandvideobridge` | 逗号分隔的窗口类名/名称忽略列表（自动忽略画中画窗口） |
| 末尾保留一个空白备用桌面 | 开启 | 在常规桌面末尾始终保留一个空桌面 |
| 不删除桌面 1 | 开启 | 桌面 1 即使为空也不删除 |
| 当前空桌面被清理时回到桌面 1 | 开启 | 当前所在的空常规桌面被回收时自动切回桌面 1 |
| Space 切换防抖延迟 | `60 ms` | 执行 Space 状态切换前的异步防抖时间（`20`–`500 ms`） |
| 空桌面清理延迟 | `600 ms` | 清理空常规桌面与重排 `Desktop N` 编号的延迟（`100`–`5000 ms`） |
| 新建桌面保护期 | `1000 ms` | 新建常规桌面在此时间内不会被自动回收（`0`–`10000 ms`） |

## 实现说明

- **零同步重入**：`maximizedChanged`、`fullScreenChanged`、`minimizedChanged`、`tileChanged`、`closed` 信号回调内仅记录窗口 ID，所有虚拟桌面变更均在防抖 `QTimer` 中串行执行，执行时按 `internalId` 重新查找存活窗口。
- **最小化防崩**：专属 Space 中的窗口最小化时不修改 `window.desktops`、不删除桌面，规避 Firefox 最大化后最小化触发 `kwin_wayland` 崩溃的问题。
- **无 `onAllDesktops` hack**：直接切换桌面并依赖 KWin 原生虚拟桌面切换动画，不临时修改常驻桌面状态。
- **先切后删**：绝不在当前激活桌面上同帧调用 `workspace.removeDesktop()`，先切离当前桌面并在下一拍延迟删除。
- **平铺状态保留**：移出 Space 前捕获 `window.tile` 几何信息，若跨桌面移动导致 KWin 解绑 tile，则在目标桌面上延迟重新应用原生平铺槽位。

## 卸载

先在 **系统设置 → 窗口管理 → KWin 脚本** 中取消勾选 **macOS Spaces**，然后执行：

```bash
kpackagetool6 -t KWin/Script -r com.ymwm.macosspaces
```

## 参考项目与背景

本脚本参考并整合了以下现有 KWin 脚本的思路，同时针对它们在 KDE Plasma 6 Wayland 下的实际问题进行了重写：

- **macsimize6** / **fullscreenToNewDesktop** / **fullscreenify**
  - **最大化后再最小化导致 `kwin_wayland` 崩溃**：在 `maximizedChanged` / `minimizedChanged` 等 KWin 信号回调里同步修改虚拟桌面（`createDesktop` / `removeDesktop`）和 `window.desktops`，在 Firefox 等 Wayland CSD 应用最大化后再最小化时容易触发 KWin 重入/悬空状态，导致合成器崩溃重启。
  - **`onAllDesktops` 伪动画 hack 的副作用**：通过临时设置 `window.onAllDesktops = true` 模拟桌面切换动画会清空 `window.desktops`，叠加最小化/还原操作极易引发状态错乱，还迫使其他桌面管理脚本增加脆弱的保护期绕行逻辑。
  - **快捷键半屏平铺丢失尺寸**：在专属 Space 中对最大化窗口按 `Meta+Left` / `Meta+Right` 时，跨桌面迁移窗口会导致 KWin 解绑原桌面上的 `window.tile`，出现窗口移出 Space 但尺寸未缩小或失去平铺状态的问题。
- **Temporary Virtual Desktops**（`temporary-virtual-desktops`，作者 Berlioz-Ubiquitus / wsdfhjxc）
  - 本脚本常规桌面的动态管理机制（`oneSpare`、`keepFirst`、`backHome`、`Desktop N` 自动重编号及新建保护期）参考自该项目。
  - **双脚本并行竞态**：将空桌面清理脚本与全屏 Space 脚本同时启用时，两个脚本会在重叠的定时器里并发调用 `createDesktop` / `removeDesktop` 并争抢 `workspace.currentDesktop`（例如退出 Space 想回原桌面时被 `backHome` 拉回桌面 1，或新建 Space 时 `oneSpare` 额外多建空桌面）。将两者收口到同一个串行调度器中即可彻底消除竞态。

## License

[MIT](LICENSE)
