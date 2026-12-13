/*
 * macOS Spaces for KWin 6 (Plasma 6.8+)
 *
 * Design invariants:
 * - Zero synchronous desktop/window mutations inside KWin signal callbacks.
 * - No onAllDesktops animation hacks.
 * - Never move or delete a dedicated Space when its window is minimized;
 *   only switch focus back to the origin desktop until restored or closed.
 * - Never call workspace.removeDesktop() on workspace.currentDesktop in the
 *   same tick; switch away first and remove on a deferred tick.
 * - Dedicated App Spaces and regular desktops are strictly separated inside
 *   a single serialized scheduler.
 */

var MAXIMIZE_FULL = 3;

var config = {
    manageFullscreen: true,
    manageMaximized: true,
    oneSpare: true,
    keepFirst: true,
    backHome: true,
    skipList: [],
    actionDelay: 60,
    balanceDelay: 600,
    createProtectionGrace: 1000
};

// winId -> { winId, spaceDesktopId, originDesktopId, appName, minimizedOnSpace }
var spacesByWinId = {};
// desktopId -> winId
var ownedDesktopIds = {};
// desktopId -> timestamp when queued for deferred removal
var pendingRemoveDesktopIds = {};
// desktopId -> timestamp when first seen
var desktopCreationTime = {};
// winId -> true (signal handlers already connected)
var attachedWindows = {};
// winId -> "eval" | "closed"
var pendingWindowEvents = {};

var reconcileTimer = null;
var balanceTimer = null;
var removeTimer = null;
var busy = false;

function loadConfig() {
    config.manageFullscreen = readConfig("manageFullscreen", true);
    config.manageMaximized = readConfig("manageMaximized", true);
    config.oneSpare = readConfig("oneSpare", true);
    config.keepFirst = readConfig("keepFirst", true);
    config.backHome = readConfig("backHome", true);
    config.actionDelay = Math.max(20, readConfig("actionDelay", 60));
    config.balanceDelay = Math.max(100, readConfig("balanceDelay", 600));
    config.createProtectionGrace = Math.max(0, readConfig("createProtectionGrace", 1000));

    var rawSkip = readConfig(
        "skipWindows",
        "lattedock, latte-dock, touchegg, spectacle, wemeet, dwarfort, xwaylandvideobridge"
    );
    config.skipList = [];
    if (typeof rawSkip === "string" && rawSkip.length > 0) {
        var parts = rawSkip.split(",");
        for (var i = 0; i < parts.length; i++) {
            var token = parts[i].trim().toLowerCase();
            if (token.length > 0)
                config.skipList.push(token);
        }
    }
}

function winIdOf(w) {
    return w && w.internalId ? w.internalId.toString() : "";
}

function findWindowById(id) {
    var wins = workspace.windowList();
    for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (w && !w.deleted && winIdOf(w) === id)
            return w;
    }
    return null;
}

function findDesktopById(id) {
    if (!id)
        return null;
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        if (ds[i] && ds[i].id === id)
            return ds[i];
    }
    return null;
}

function indexOfDesktop(id) {
    if (!id)
        return -1;
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        if (ds[i] && ds[i].id === id)
            return i;
    }
    return -1;
}

function hasPerScreenDesktopApi() {
    return typeof workspace.currentDesktopForScreen === "function"
        && typeof workspace.setCurrentDesktopForScreen === "function"
        && typeof workspace.screens !== "undefined";
}

function isPerScreenDesktopEnabled() {
    return hasPerScreenDesktopApi()
        && typeof options !== "undefined"
        && !!options.perOutputVirtualDesktops;
}

function findScreenByName(name) {
    if (!name || typeof workspace.screens === "undefined")
        return null;
    var screens = workspace.screens;
    for (var i = 0; i < screens.length; i++) {
        if (screens[i] && screens[i].name === name)
            return screens[i];
    }
    return null;
}

function getCurrentDesktopForOutput(output) {
    if (isPerScreenDesktopEnabled() && output) {
        try {
            var d = workspace.currentDesktopForScreen(output);
            if (d)
                return d;
        } catch (e) {}
    }
    return workspace.currentDesktop;
}

function setCurrentDesktopForOutput(desktop, output) {
    if (!desktop)
        return;
    if (isPerScreenDesktopEnabled() && output) {
        try {
            workspace.setCurrentDesktopForScreen(desktop, output);
            return;
        } catch (e) {}
    }
    workspace.currentDesktop = desktop;
}

function getScreensShowingDesktop(desktopId) {
    var result = [];
    if (!desktopId)
        return result;
    if (isPerScreenDesktopEnabled()) {
        var screens = workspace.screens;
        for (var i = 0; i < screens.length; i++) {
            var s = screens[i];
            if (!s)
                continue;
            try {
                var cur = workspace.currentDesktopForScreen(s);
                if (cur && cur.id === desktopId)
                    result.push(s);
            } catch (e) {}
        }
        return result;
    }
    if (workspace.currentDesktop && workspace.currentDesktop.id === desktopId)
        result.push(null);
    return result;
}

function isOwnedSpace(desktopId) {
    return !!(desktopId && ownedDesktopIds[desktopId]);
}

function isWindowOnDesktop(w, desktop) {
    if (!w || !desktop || !w.desktops)
        return false;
    for (var i = 0; i < w.desktops.length; i++) {
        if (w.desktops[i] && w.desktops[i].id === desktop.id)
            return true;
    }
    return false;
}

function isDesktopEmpty(desktop) {
    if (!desktop)
        return true;
    var wins = workspace.windowList();
    for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (!w || w.deleted || !w.normalWindow || w.skipTaskbar || w.onAllDesktops)
            continue;
        if (isWindowOnDesktop(w, desktop))
            return false;
    }
    return true;
}

function isSkippedWindow(w) {
    var cls = (w.resourceClass || "").toString().toLowerCase();
    var name = (w.resourceName || "").toString().toLowerCase();
    var cap = (w.caption || "").toString().toLowerCase();

    if (cap === "picture-in-picture" || cap === "画中画")
        return true;

    for (var i = 0; i < config.skipList.length; i++) {
        var token = config.skipList[i];
        if ((cls && cls.indexOf(token) !== -1) || (name && name.indexOf(token) !== -1))
            return true;
    }
    return false;
}

function isEligibleWindow(w) {
    if (!w || w.deleted)
        return false;
    if (!w.normalWindow)
        return false;
    if (w.specialWindow || w.desktopWindow || w.dock || w.dialog || w.popupWindow
        || w.utility || w.splash || w.notification || w.osd || w.appletPopup
        || w.menu || w.toolbar || w.tooltip || w.modal)
        return false;
    if (w.transient || w.skipTaskbar || w.skipPager || w.onAllDesktops)
        return false;
    if (isSkippedWindow(w))
        return false;
    return true;
}

function wantsSpace(w) {
    if (!w || w.deleted)
        return false;
    if (w.tile)
        return false;
    if (config.manageFullscreen && w.fullScreen)
        return true;
    if (config.manageMaximized && w.maximizeMode === MAXIMIZE_FULL)
        return true;
    return false;
}

function snapshotTile(w) {
    if (!w || w.deleted || !w.tile)
        return null;
    var rel = w.tile.relativeGeometry;
    var abs = w.tile.absoluteGeometry;
    if (!rel || !abs)
        return null;
    return {
        rx: rel.x,
        ry: rel.y,
        rw: rel.width,
        rh: rel.height,
        x: abs.x,
        y: abs.y,
        width: abs.width,
        height: abs.height
    };
}

function near(a, b) {
    return Math.abs(a - b) < 0.03;
}

function reapplyTile(winId, savedTile) {
    if (!savedTile)
        return;
    var t = new QTimer();
    t.interval = 60;
    t.singleShot = true;
    t.timeout.connect(function () {
        var w = findWindowById(winId);
        if (!w || w.deleted || w.minimized || wantsSpace(w))
            return;
        // If KWin already kept the tile on the destination desktop, do not toggle it off
        if (w.tile)
            return;

        workspace.activeWindow = w;
        var rx = savedTile.rx, ry = savedTile.ry, rw = savedTile.rw, rh = savedTile.rh;
        if (near(rx, 0) && near(ry, 0) && near(rw, 0.5) && near(rh, 1)) {
            workspace.slotWindowQuickTileLeft();
        } else if (near(rx, 0.5) && near(ry, 0) && near(rw, 0.5) && near(rh, 1)) {
            workspace.slotWindowQuickTileRight();
        } else if (near(rx, 0) && near(ry, 0) && near(rw, 1) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileTop();
        } else if (near(rx, 0) && near(ry, 0.5) && near(rw, 1) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileBottom();
        } else if (near(rx, 0) && near(ry, 0) && near(rw, 0.5) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileTopLeft();
        } else if (near(rx, 0.5) && near(ry, 0) && near(rw, 0.5) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileTopRight();
        } else if (near(rx, 0) && near(ry, 0.5) && near(rw, 0.5) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileBottomLeft();
        } else if (near(rx, 0.5) && near(ry, 0.5) && near(rw, 0.5) && near(rh, 0.5)) {
            workspace.slotWindowQuickTileBottomRight();
        } else {
            w.frameGeometry = {
                x: savedTile.x,
                y: savedTile.y,
                width: savedTile.width,
                height: savedTile.height
            };
        }
    });
    t.start();
}

function formatAppName(w) {
    var raw = (w.resourceClass || w.resourceName || w.caption || "App").toString().trim();
    if (!raw)
        return "App";

    // Strip reverse-DNS prefixes like org.mozilla.firefox or org.kde.konsole
    if (raw.indexOf(".") !== -1) {
        var segs = raw.split(".");
        raw = segs[segs.length - 1] || raw;
    }

    raw = raw.replace(/[-_]+/g, " ").trim();
    if (!raw)
        return "App";
    return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function firstRegularDesktop(excludeId) {
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d && d.id !== excludeId && !isOwnedSpace(d.id))
            return d;
    }
    for (var j = 0; j < ds.length; j++) {
        if (ds[j] && ds[j].id !== excludeId)
            return ds[j];
    }
    return ds.length > 0 ? ds[0] : null;
}

function resolveReturnDesktop(originDesktopId, excludeDesktopId) {
    // 1. Prefer original desktop if it still exists and isn't the Space being left
    if (originDesktopId && originDesktopId !== excludeDesktopId) {
        var origin = findDesktopById(originDesktopId);
        if (origin && !isOwnedSpace(origin.id))
            return origin;
    }

    // 2. macOS fallback: nearest regular desktop to the left of the Space
    var spaceIdx = indexOfDesktop(excludeDesktopId);
    var ds = workspace.desktops;
    if (spaceIdx > 0) {
        for (var i = spaceIdx - 1; i >= 0; i--) {
            if (ds[i] && ds[i].id !== excludeDesktopId && !isOwnedSpace(ds[i].id))
                return ds[i];
        }
    }

    // 3. First regular desktop (Desktop 1)
    return firstRegularDesktop(excludeDesktopId);
}

function computeInsertPosition(originDesktop) {
    var ds = workspace.desktops;
    var pos = ds.length;

    if (originDesktop) {
        var idx = indexOfDesktop(originDesktop.id);
        if (idx !== -1)
            pos = idx + 1;
    }

    // Keep trailing empty spare desktop at the far right when oneSpare is enabled
    if (config.oneSpare && ds.length >= 1) {
        var last = ds[ds.length - 1];
        if (last && !isOwnedSpace(last.id) && isDesktopEmpty(last) && pos >= ds.length)
            pos = ds.length - 1;
    }

    if (pos < 1 && ds.length >= 1)
        pos = 1;
    if (pos > ds.length)
        pos = ds.length;
    return pos;
}

function createDedicatedSpace(w) {
    var winId = winIdOf(w);
    if (!winId || spacesByWinId[winId])
        return;

    var originDesktop = null;
    if (w.desktops && w.desktops.length > 0 && w.desktops[0] && !isOwnedSpace(w.desktops[0].id)) {
        originDesktop = w.desktops[0];
    } else {
        var cur = getCurrentDesktopForOutput(w.output);
        if (cur && !isOwnedSpace(cur.id))
            originDesktop = cur;
        else
            originDesktop = firstRegularDesktop(null);
    }

    var insertPos = computeInsertPosition(originDesktop);
    var appName = formatAppName(w);

    var existingIds = {};
    var before = workspace.desktops;
    for (var i = 0; i < before.length; i++)
        existingIds[before[i].id] = true;

    workspace.createDesktop(insertPos, appName);

    var newDesktop = null;
    var after = workspace.desktops;
    if (insertPos >= 0 && insertPos < after.length && after[insertPos] && !existingIds[after[insertPos].id]) {
        newDesktop = after[insertPos];
    } else {
        for (var j = 0; j < after.length; j++) {
            if (after[j] && !existingIds[after[j].id]) {
                newDesktop = after[j];
                break;
            }
        }
    }

    if (!newDesktop)
        return;

    desktopCreationTime[newDesktop.id] = Date.now();
    ownedDesktopIds[newDesktop.id] = winId;
    spacesByWinId[winId] = {
        winId: winId,
        spaceDesktopId: newDesktop.id,
        originDesktopId: originDesktop ? originDesktop.id : "",
        outputName: (w.output && w.output.name) ? w.output.name : "",
        appName: appName,
        minimizedOnSpace: false,
        lastTile: null
    };

    w.desktops = [newDesktop];
    setCurrentDesktopForOutput(newDesktop, w.output);
    workspace.activeWindow = w;
}

function releaseDedicatedSpace(winId, w, returnWindow) {
    var entry = spacesByWinId[winId];
    if (!entry)
        return;

    var spaceDesktopId = entry.spaceDesktopId;
    var originDesktopId = entry.originDesktopId;
    var output = (w && !w.deleted && w.output) ? w.output : findScreenByName(entry.outputName);
    var savedTile = (returnWindow && w && !w.deleted) ? (snapshotTile(w) || entry.lastTile) : null;
    delete spacesByWinId[winId];
    delete ownedDesktopIds[spaceDesktopId];

    var spaceDesktop = findDesktopById(spaceDesktopId);
    var returnDesktop = resolveReturnDesktop(originDesktopId, spaceDesktopId);

    if (returnWindow && w && !w.deleted && !w.onAllDesktops && returnDesktop) {
        w.desktops = [returnDesktop];
    }

    if (spaceDesktop && returnDesktop) {
        var showingScreens = getScreensShowingDesktop(spaceDesktop.id);
        for (var i = 0; i < showingScreens.length; i++) {
            setCurrentDesktopForOutput(returnDesktop, showingScreens[i]);
        }
    }

    if (returnWindow && w && !w.deleted && !w.minimized && returnDesktop) {
        var activeCur = getCurrentDesktopForOutput(output);
        if (activeCur && activeCur.id === returnDesktop.id)
            workspace.activeWindow = w;
    }

    if (savedTile && returnWindow && w && !w.deleted && !w.minimized) {
        reapplyTile(winId, savedTile);
    }

    if (spaceDesktop) {
        queueDesktopRemoval(spaceDesktop.id);
    }
}

function handleWindowEvent(winId, kind) {
    var entry = spacesByWinId[winId];

    if (kind === "closed") {
        if (entry)
            releaseDedicatedSpace(winId, null, false);
        delete attachedWindows[winId];
        return;
    }

    var w = findWindowById(winId);
    if (!w) {
        if (entry)
            releaseDedicatedSpace(winId, null, false);
        delete attachedWindows[winId];
        return;
    }

    if (!entry) {
        if (!w.minimized && isEligibleWindow(w) && wantsSpace(w))
            createDedicatedSpace(w);
        return;
    }

    var spaceDesktop = findDesktopById(entry.spaceDesktopId);
    if (!spaceDesktop) {
        delete spacesByWinId[winId];
        delete ownedDesktopIds[entry.spaceDesktopId];
        return;
    }

    // 1. Minimized while owning a Space: NEVER move window or delete Space here.
    //    Just switch focus back to the origin desktop.
    if (w.minimized) {
        entry.minimizedOnSpace = true;
        var minOutput = w.output || findScreenByName(entry.outputName);
        var minCur = getCurrentDesktopForOutput(minOutput);
        if (minCur && minCur.id === spaceDesktop.id) {
            var back = resolveReturnDesktop(entry.originDesktopId, spaceDesktop.id);
            if (back)
                setCurrentDesktopForOutput(back, minOutput);
        }
        return;
    }

    // 2. Restored from minimized on its Space
    if (entry.minimizedOnSpace) {
        entry.minimizedOnSpace = false;
        if (wantsSpace(w) && !w.onAllDesktops) {
            if (!isWindowOnDesktop(w, spaceDesktop))
                w.desktops = [spaceDesktop];
            var resOutput = w.output || findScreenByName(entry.outputName);
            var resCur = getCurrentDesktopForOutput(resOutput);
            if (!resCur || resCur.id !== spaceDesktop.id)
                setCurrentDesktopForOutput(spaceDesktop, resOutput);
            workspace.activeWindow = w;
            return;
        }
        // Unmaximized while minimized -> release Space cleanly
        releaseDedicatedSpace(winId, w, true);
        return;
    }

    // 3. Exited fullscreen & unmaximized, or pinned to all desktops -> return & release
    if (!wantsSpace(w) || w.onAllDesktops) {
        releaseDedicatedSpace(winId, w, true);
        return;
    }

    // 4. User manually dragged the window out of its Space in Overview -> respect it
    if (!isWindowOnDesktop(w, spaceDesktop)) {
        delete spacesByWinId[winId];
        delete ownedDesktopIds[spaceDesktop.id];
        queueDesktopRemoval(spaceDesktop.id);
        return;
    }

    // 5. Window was activated from taskbar while user was on another desktop -> switch to Space
    if (w.active) {
        var actOutput = w.output || findScreenByName(entry.outputName);
        var actCur = getCurrentDesktopForOutput(actOutput);
        if (actCur && actCur.id !== spaceDesktop.id)
            setCurrentDesktopForOutput(spaceDesktop, actOutput);
    }
}

function processPendingWindowEvents() {
    if (busy) {
        scheduleReconcile();
        return;
    }

    var snapshot = pendingWindowEvents;
    pendingWindowEvents = {};

    busy = true;
    try {
        for (var winId in snapshot) {
            handleWindowEvent(winId, snapshot[winId]);
        }
    } finally {
        busy = false;
    }

    scheduleBalance();
}

function queueDesktopRemoval(desktopId) {
    if (!desktopId)
        return;
    pendingRemoveDesktopIds[desktopId] = Date.now();
    scheduleDeferredRemoval(120);
}

function processDeferredRemovals() {
    if (busy) {
        scheduleDeferredRemoval(120);
        return;
    }

    var ids = Object.keys(pendingRemoveDesktopIds);
    if (ids.length === 0)
        return;

    busy = true;
    var needRetry = false;
    try {
        for (var i = 0; i < ids.length; i++) {
            var id = ids[i];
            if (isOwnedSpace(id)) {
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            var d = findDesktopById(id);
            if (!d) {
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            if (workspace.desktops.length <= 1) {
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            if (!isDesktopEmpty(d)) {
                // Another window now lives here; keep it as a regular desktop
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            // Never call removeDesktop on a desktop active on any screen in the same tick
            var activeScreens = getScreensShowingDesktop(d.id);
            if (activeScreens.length > 0) {
                var target = resolveReturnDesktop(null, d.id);
                if (target && target.id !== d.id) {
                    for (var s = 0; s < activeScreens.length; s++)
                        setCurrentDesktopForOutput(target, activeScreens[s]);
                    needRetry = true;
                    continue;
                }
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            delete pendingRemoveDesktopIds[id];
            delete desktopCreationTime[d.id];
            workspace.removeDesktop(d);
        }
    } finally {
        busy = false;
    }

    if (needRetry)
        scheduleDeferredRemoval(120);
    else
        scheduleBalance();
}

function isRecentlyCreated(desktop) {
    if (config.createProtectionGrace <= 0)
        return false;
    var created = desktopCreationTime[desktop.id];
    if (created === undefined)
        return false;
    return (Date.now() - created) < config.createProtectionGrace;
}

function getRegularDesktops() {
    var result = [];
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d && !isOwnedSpace(d.id) && !pendingRemoveDesktopIds[d.id])
            result.push(d);
    }
    return result;
}

function mayCloseRegularDesktop(d) {
    if (getScreensShowingDesktop(d.id).length === 0)
        return true;
    return config.backHome;
}

function safeCloseRegularDesktop(d) {
    if (!d || workspace.desktops.length <= 1)
        return;

    var activeScreens = getScreensShowingDesktop(d.id);
    if (activeScreens.length > 0) {
        if (!config.backHome)
            return;
        var target = firstRegularDesktop(d.id);
        if (target && target.id !== d.id) {
            for (var i = 0; i < activeScreens.length; i++)
                setCurrentDesktopForOutput(target, activeScreens[i]);
            queueDesktopRemoval(d.id);
        }
        return;
    }

    delete desktopCreationTime[d.id];
    workspace.removeDesktop(d);
}

function renameRegularDesktops() {
    var n = 1;
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (!d || isOwnedSpace(d.id))
            continue;
        if (d.name === "" || /^Desktop\s+[0-9]+$/.test(d.name)) {
            var desired = "Desktop " + n;
            if (d.name !== desired)
                d.name = desired;
            n++;
        }
    }
}

function cleanupOrphanedSpaces() {
    var ownedIds = Object.keys(ownedDesktopIds);
    for (var i = 0; i < ownedIds.length; i++) {
        var desktopId = ownedIds[i];
        var winId = ownedDesktopIds[desktopId];
        var w = findWindowById(winId);
        var d = findDesktopById(desktopId);
        if (!d) {
            delete ownedDesktopIds[desktopId];
            if (spacesByWinId[winId] && spacesByWinId[winId].spaceDesktopId === desktopId)
                delete spacesByWinId[winId];
        } else if (!w) {
            releaseDedicatedSpace(winId, null, false);
        }
    }
}

function balanceDesktops() {
    if (busy) {
        scheduleBalance();
        return;
    }

    busy = true;
    try {
        cleanupOrphanedSpaces();

        var regs = getRegularDesktops();
        if (regs.length === 0) {
            // Ensure at least one regular desktop exists (macOS always has Desktop 1)
            workspace.createDesktop(0, "Desktop 1");
            regs = getRegularDesktops();
        }

        var firstRegId = regs.length > 0 ? regs[0].id : "";

        if (config.oneSpare) {
            // Remove empty intermediate regular desktops
            for (var i = regs.length - 2; i >= 0; i--) {
                var d = regs[i];
                if (config.keepFirst && d.id === firstRegId)
                    continue;
                if (isRecentlyCreated(d))
                    continue;
                if (isDesktopEmpty(d) && mayCloseRegularDesktop(d))
                    safeCloseRegularDesktop(d);
            }

            regs = getRegularDesktops();
            if (regs.length >= 1) {
                var lastReg = regs[regs.length - 1];
                var secondLastReg = regs.length >= 2 ? regs[regs.length - 2] : null;

                if (secondLastReg && isDesktopEmpty(secondLastReg) && isDesktopEmpty(lastReg)
                    && !isRecentlyCreated(lastReg) && mayCloseRegularDesktop(lastReg)) {
                    safeCloseRegularDesktop(lastReg);
                } else if (!isDesktopEmpty(lastReg)) {
                    workspace.createDesktop(workspace.desktops.length, "");
                }
            }
        } else {
            for (var j = regs.length - 1; j >= 0; j--) {
                var r = regs[j];
                if (config.keepFirst && r.id === firstRegId)
                    continue;
                if (regs.length <= 1)
                    break;
                if (isRecentlyCreated(r))
                    continue;
                if (isDesktopEmpty(r) && mayCloseRegularDesktop(r))
                    safeCloseRegularDesktop(r);
            }
        }

        renameRegularDesktops();
    } finally {
        busy = false;
    }
}

function recordNewDesktops() {
    var now = Date.now();
    var activeIds = {};
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        activeIds[d.id] = true;
        if (!(d.id in desktopCreationTime))
            desktopCreationTime[d.id] = now;
    }
    for (var id in desktopCreationTime) {
        if (!activeIds[id])
            delete desktopCreationTime[id];
    }
}

function scheduleReconcile() {
    if (reconcileTimer) {
        reconcileTimer.stop();
        reconcileTimer = null;
    }
    reconcileTimer = new QTimer();
    reconcileTimer.interval = config.actionDelay;
    reconcileTimer.singleShot = true;
    reconcileTimer.timeout.connect(function () {
        reconcileTimer = null;
        processPendingWindowEvents();
    });
    reconcileTimer.start();
}

function scheduleDeferredRemoval(delay) {
    if (removeTimer) {
        removeTimer.stop();
        removeTimer = null;
    }
    removeTimer = new QTimer();
    removeTimer.interval = delay || 120;
    removeTimer.singleShot = true;
    removeTimer.timeout.connect(function () {
        removeTimer = null;
        processDeferredRemovals();
    });
    removeTimer.start();
}

function scheduleBalance(delay) {
    if (balanceTimer) {
        balanceTimer.stop();
        balanceTimer = null;
    }
    balanceTimer = new QTimer();
    balanceTimer.interval = (delay !== undefined && delay !== null) ? delay : config.balanceDelay;
    balanceTimer.singleShot = true;
    balanceTimer.timeout.connect(function () {
        balanceTimer = null;
        balanceDesktops();
    });
    balanceTimer.start();
}

function queueWindow(w, kind) {
    var id = winIdOf(w);
    if (!id)
        return;
    // "closed" takes priority over "eval"
    if (pendingWindowEvents[id] === "closed")
        return;
    pendingWindowEvents[id] = kind;
    scheduleReconcile();
}

function attachWindow(w) {
    if (!w || w.deleted)
        return;
    var id = winIdOf(w);
    if (!id || attachedWindows[id])
        return;
    attachedWindows[id] = true;

    w.maximizedChanged.connect(function () {
        queueWindow(w, "eval");
    });
    if (typeof w.tileChanged === "function") {
        w.tileChanged.connect(function () {
            var entry = spacesByWinId[id];
            if (entry) {
                var snap = snapshotTile(w);
                if (snap)
                    entry.lastTile = snap;
                queueWindow(w, "eval");
            }
        });
    }
    w.fullScreenChanged.connect(function () {
        queueWindow(w, "eval");
    });
    w.minimizedChanged.connect(function () {
        queueWindow(w, "eval");
    });
    w.closed.connect(function () {
        queueWindow(w, "closed");
    });
    w.desktopsChanged.connect(function () {
        if (spacesByWinId[id])
            queueWindow(w, "eval");
        scheduleBalance();
    });
    w.activeChanged.connect(function () {
        if (w.active && spacesByWinId[id])
            queueWindow(w, "eval");
    });
}

function init() {
    loadConfig();

    var now = Date.now();
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++)
        desktopCreationTime[ds[i].id] = now - config.createProtectionGrace - 1;

    var wins = workspace.windowList();
    for (var j = 0; j < wins.length; j++)
        attachWindow(wins[j]);

    workspace.windowAdded.connect(function (w) {
        if (!w || w.deleted)
            return;
        attachWindow(w);
        if (isEligibleWindow(w) && wantsSpace(w))
            queueWindow(w, "eval");
        if (w.normalWindow)
            scheduleBalance();
    });

    workspace.windowRemoved.connect(function (w) {
        if (!w)
            return;
        var id = winIdOf(w);
        if (id && spacesByWinId[id])
            queueWindow(w, "closed");
        if (w.normalWindow)
            scheduleBalance();
    });

    workspace.desktopsChanged.connect(function () {
        recordNewDesktops();
        scheduleBalance();
    });

    workspace.currentDesktopChanged.connect(function () {
        scheduleBalance();
    });

    if (typeof options !== "undefined" && options.configChanged) {
        options.configChanged.connect(function () {
            loadConfig();
            scheduleBalance();
        });
    }

    scheduleBalance();
    print("macos-spaces: initialized");
}

init();
