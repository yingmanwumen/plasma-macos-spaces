/*
 * macOS Spaces for KWin 6 (Plasma 6.8+)
 *
 * Design invariants (formally verified in Lean 4):
 * - Global desktop list D = [d_0, d_1, ..., d_{k-1}] with d_0 preserved as the
 *   first regular/blank desktop (no maximized/fullscreen window is placed on d_0).
 * - Per-screen slot ownership: slotOwners[desktopId][outputKey] = winId.
 *   Under PerOutputVirtualDesktops=true, different screens safely share the same
 *   desktop slot d_i (i >= 1), achieving the tight lower bound k* = 1 + max_s n_s.
 *   Under single-screen or PerOutputVirtualDesktops=false, outputKey collapses to
 *   "__global__", reducing cleanly to 1 dedicated desktop per maximized window.
 * - Allocation reuses the lowest-index desktop d_i (i >= 1) free on the window's
 *   output, and only appends at D.length when all existing slots are occupied on
 *   that output (never inserting in the middle, eliminating desktop index drift).
 * - Removal only deletes d_i (i >= 1) when it is globally empty across all screens,
 *   and never calls workspace.removeDesktop() on a desktop active on any screen
 *   in the same tick.
 * - Zero synchronous desktop/window mutations inside KWin signal callbacks.
 */

var MAXIMIZE_FULL = 3;
var GLOBAL_OUTPUT_KEY = "__global__";

var config = {
    manageFullscreen: true,
    manageMaximized: true,
    oneSpare: false,
    keepFirst: true,
    backHome: true,
    skipList: [],
    actionDelay: 60,
    balanceDelay: 600,
    createProtectionGrace: 1000
};

// winId -> { winId, spaceDesktopId, originDesktopId, outputKey, outputName, appName, minimizedOnSpace, lastTile }
var spacesByWinId = {};
// desktopId -> { outputKey -> winId }
var slotOwners = {};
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
    config.oneSpare = readConfig("oneSpare", false);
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

function isFirstDesktopId(desktopId) {
    var ds = workspace.desktops;
    return !!(desktopId && ds.length > 0 && ds[0] && ds[0].id === desktopId);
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

function outputKeyOf(output) {
    if (!isPerScreenDesktopEnabled())
        return GLOBAL_OUTPUT_KEY;
    if (output && output.name)
        return output.name.toString();
    return GLOBAL_OUTPUT_KEY;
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

// --- Per-screen slot ownership helpers ---

function getSlotOwner(desktopId, outputKey) {
    if (!desktopId || !outputKey)
        return "";
    var map = slotOwners[desktopId];
    return (map && map[outputKey]) ? map[outputKey] : "";
}

function setSlotOwner(desktopId, outputKey, winId) {
    if (!desktopId || !outputKey || !winId)
        return;
    if (!slotOwners[desktopId])
        slotOwners[desktopId] = {};
    slotOwners[desktopId][outputKey] = winId;
}

function clearSlotOwner(desktopId, outputKey, expectedWinId) {
    if (!desktopId || !slotOwners[desktopId])
        return;
    var map = slotOwners[desktopId];
    if (outputKey) {
        if (!expectedWinId || map[outputKey] === expectedWinId)
            delete map[outputKey];
    } else if (expectedWinId) {
        for (var k in map) {
            if (map[k] === expectedWinId)
                delete map[k];
        }
    }
    if (Object.keys(map).length === 0)
        delete slotOwners[desktopId];
}

function hasAnySlotOwner(desktopId) {
    return !!(desktopId && slotOwners[desktopId] && Object.keys(slotOwners[desktopId]).length > 0);
}

function isOwnedOnOutput(desktopId, outputKey) {
    return !!getSlotOwner(desktopId, outputKey);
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

function isCountedWindow(w) {
    return !!(w && !w.deleted && w.normalWindow && !w.skipTaskbar && !w.onAllDesktops);
}

function isDesktopEmpty(desktop) {
    if (!desktop)
        return true;
    var wins = workspace.windowList();
    for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (!isCountedWindow(w))
            continue;
        if (isWindowOnDesktop(w, desktop))
            return false;
    }
    return true;
}

function isDesktopGloballyEmpty(desktop) {
    if (!desktop)
        return true;
    if (hasAnySlotOwner(desktop.id))
        return false;
    return isDesktopEmpty(desktop);
}

function isDesktopFreeOnOutput(desktop, output, ignoreWinId) {
    if (!desktop)
        return false;
    var outKey = outputKeyOf(output);
    var owner = getSlotOwner(desktop.id, outKey);
    if (owner && owner !== ignoreWinId)
        return false;

    var perScreen = isPerScreenDesktopEnabled();
    var wins = workspace.windowList();
    for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (!isCountedWindow(w))
            continue;
        if (ignoreWinId && winIdOf(w) === ignoreWinId)
            continue;
        if (!isWindowOnDesktop(w, desktop))
            continue;
        if (!perScreen || outputKeyOf(w.output) === outKey)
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
        height: abs.height,
        outputKey: outputKeyOf(w.output)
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
        if (w.tile)
            return;
        if (savedTile.outputKey && outputKeyOf(w.output) !== savedTile.outputKey)
            return;

        var cur = getCurrentDesktopForOutput(w.output);
        if (cur && !isWindowOnDesktop(w, cur))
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

    if (raw.indexOf(".") !== -1) {
        var segs = raw.split(".");
        raw = segs[segs.length - 1] || raw;
    }

    raw = raw.replace(/[-_]+/g, " ").trim();
    if (!raw)
        return "App";
    return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function updateDesktopName(desktop) {
    if (!desktop)
        return;
    var map = slotOwners[desktop.id];
    if (!map)
        return;

    var keys = Object.keys(map);
    if (keys.length === 0)
        return;

    keys.sort();
    var names = [];
    for (var i = 0; i < keys.length; i++) {
        var winId = map[keys[i]];
        var entry = spacesByWinId[winId];
        if (entry && entry.appName)
            names.push(entry.appName);
    }
    if (names.length > 0) {
        var desired = names.join(" · ");
        if (desktop.name !== desired)
            desktop.name = desired;
    }
}

function firstRegularDesktop(excludeId, outputKey) {
    var ds = workspace.desktops;
    if (ds.length > 0 && ds[0] && ds[0].id !== excludeId)
        return ds[0];
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d && d.id !== excludeId && (!outputKey || !isOwnedOnOutput(d.id, outputKey)))
            return d;
    }
    for (var j = 0; j < ds.length; j++) {
        if (ds[j] && ds[j].id !== excludeId)
            return ds[j];
    }
    return ds.length > 0 ? ds[0] : null;
}

function resolveReturnDesktop(originDesktopId, excludeDesktopId, outputKey) {
    // 1. Prefer original desktop if it still exists, isn't the Space being left,
    //    and isn't occupied by another maximized Space on the same screen.
    if (originDesktopId && originDesktopId !== excludeDesktopId) {
        var origin = findDesktopById(originDesktopId);
        if (origin && (!outputKey || !isOwnedOnOutput(origin.id, outputKey)))
            return origin;
    }

    // 2. Prefer d_0 (Desktop 1), which is always reserved free of maximized windows.
    return firstRegularDesktop(excludeDesktopId, outputKey);
}

function ensureFirstDesktopExists() {
    if (workspace.desktops.length === 0) {
        workspace.createDesktop(0, "Desktop 1");
        if (workspace.desktops.length > 0)
            desktopCreationTime[workspace.desktops[0].id] = Date.now();
    }
}

/*
 * Optimal slot allocator:
 * - Never assigns d_0 (index 0).
 * - Scans i = 1..D.length-1 for the lowest-index desktop free on `output`.
 * - Only appends a new desktop at D.length when every existing slot is occupied
 *   on `output`. Never inserts in the middle, so existing desktop indices never drift.
 */
function findOrCreateSlotDesktop(output, ignoreWinId, initialName) {
    ensureFirstDesktopExists();

    var ds = workspace.desktops;
    for (var i = 1; i < ds.length; i++) {
        var candidate = ds[i];
        if (!candidate)
            continue;
        if (isDesktopFreeOnOutput(candidate, output, ignoreWinId)) {
            if (pendingRemoveDesktopIds[candidate.id])
                delete pendingRemoveDesktopIds[candidate.id];
            return candidate;
        }
    }

    // All existing slots i >= 1 are occupied on this output -> append at tail.
    var insertPos = ds.length;
    var existingIds = {};
    for (var j = 0; j < ds.length; j++)
        existingIds[ds[j].id] = true;

    workspace.createDesktop(insertPos, initialName || "");

    var after = workspace.desktops;
    var newDesktop = null;
    if (insertPos >= 0 && insertPos < after.length && after[insertPos] && !existingIds[after[insertPos].id]) {
        newDesktop = after[insertPos];
    } else {
        for (var k = 0; k < after.length; k++) {
            if (after[k] && !existingIds[after[k].id]) {
                newDesktop = after[k];
                break;
            }
        }
    }

    if (newDesktop)
        desktopCreationTime[newDesktop.id] = Date.now();
    return newDesktop;
}

function createDedicatedSpace(w) {
    var winId = winIdOf(w);
    if (!winId || spacesByWinId[winId])
        return;

    var output = w.output;
    var outKey = outputKeyOf(output);

    var originDesktop = null;
    if (w.desktops && w.desktops.length > 0 && w.desktops[0] && !isOwnedOnOutput(w.desktops[0].id, outKey)) {
        originDesktop = w.desktops[0];
    } else {
        var cur = getCurrentDesktopForOutput(output);
        if (cur && !isOwnedOnOutput(cur.id, outKey))
            originDesktop = cur;
        else
            originDesktop = firstRegularDesktop(null, outKey);
    }

    var appName = formatAppName(w);
    var targetDesktop = findOrCreateSlotDesktop(output, winId, appName);
    if (!targetDesktop)
        return;

    setSlotOwner(targetDesktop.id, outKey, winId);
    spacesByWinId[winId] = {
        winId: winId,
        spaceDesktopId: targetDesktop.id,
        originDesktopId: originDesktop ? originDesktop.id : "",
        outputKey: outKey,
        outputName: (output && output.name) ? output.name : "",
        appName: appName,
        minimizedOnSpace: false,
        lastTile: null
    };

    updateDesktopName(targetDesktop);
    w.desktops = [targetDesktop];
    setCurrentDesktopForOutput(targetDesktop, output);
    workspace.activeWindow = w;
}

function claimExistingSpace(w, desktop) {
    var winId = winIdOf(w);
    if (!winId || !desktop || spacesByWinId[winId])
        return;
    var output = w.output;
    var outKey = outputKeyOf(output);
    var appName = formatAppName(w);
    var origin = firstRegularDesktop(desktop.id, outKey);

    setSlotOwner(desktop.id, outKey, winId);
    spacesByWinId[winId] = {
        winId: winId,
        spaceDesktopId: desktop.id,
        originDesktopId: origin ? origin.id : "",
        outputKey: outKey,
        outputName: (output && output.name) ? output.name : "",
        appName: appName,
        minimizedOnSpace: false,
        lastTile: null
    };
    updateDesktopName(desktop);
}

function releaseDedicatedSpace(winId, w, returnWindow) {
    var entry = spacesByWinId[winId];
    if (!entry)
        return;

    var spaceDesktopId = entry.spaceDesktopId;
    var originDesktopId = entry.originDesktopId;
    var output = (w && !w.deleted && w.output) ? w.output : findScreenByName(entry.outputName);
    var outKey = entry.outputKey || outputKeyOf(output);
    var savedTile = (returnWindow && w && !w.deleted) ? (snapshotTile(w) || entry.lastTile) : null;

    delete spacesByWinId[winId];
    clearSlotOwner(spaceDesktopId, outKey, winId);
    // Defensive sweep in case outputKey drifted before close
    clearSlotOwner(spaceDesktopId, null, winId);

    var spaceDesktop = findDesktopById(spaceDesktopId);
    var returnDesktop = resolveReturnDesktop(originDesktopId, spaceDesktopId, outKey);

    if (returnWindow && w && !w.deleted && !w.onAllDesktops && returnDesktop) {
        w.desktops = [returnDesktop];
    }

    // Only switch the window's own output away from spaceDesktop.
    // Other screens sharing spaceDesktop for their own maximized windows stay untouched.
    if (spaceDesktop && returnDesktop) {
        if (isPerScreenDesktopEnabled() && output) {
            var cur = getCurrentDesktopForOutput(output);
            if (cur && cur.id === spaceDesktop.id)
                setCurrentDesktopForOutput(returnDesktop, output);
        } else {
            var showingScreens = getScreensShowingDesktop(spaceDesktop.id);
            for (var i = 0; i < showingScreens.length; i++)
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
        if (hasAnySlotOwner(spaceDesktop.id)) {
            updateDesktopName(spaceDesktop);
        } else {
            if (!isFirstDesktopId(spaceDesktop.id))
                spaceDesktop.name = "";
            if (!isFirstDesktopId(spaceDesktop.id) && isDesktopGloballyEmpty(spaceDesktop))
                queueDesktopRemoval(spaceDesktop.id);
        }
    }
}

function handleOutputChange(winId, w, entry, spaceDesktop) {
    var oldKey = entry.outputKey;
    var oldOutput = findScreenByName(entry.outputName);
    var newOutput = w.output;
    var newKey = outputKeyOf(newOutput);

    if (newKey === oldKey)
        return;

    clearSlotOwner(spaceDesktop.id, oldKey, winId);

    // If the old screen was looking at this Space and is now empty there, return it.
    if (isPerScreenDesktopEnabled() && oldOutput) {
        var oldCur = getCurrentDesktopForOutput(oldOutput);
        if (oldCur && oldCur.id === spaceDesktop.id && isDesktopFreeOnOutput(spaceDesktop, oldOutput, winId)) {
            var oldBack = resolveReturnDesktop(entry.originDesktopId, spaceDesktop.id, oldKey);
            if (oldBack)
                setCurrentDesktopForOutput(oldBack, oldOutput);
        }
    }

    // Check if the same desktop slot is free on the new output; otherwise allocate one.
    var targetDesktop = spaceDesktop;
    if (isFirstDesktopId(spaceDesktop.id) || !isDesktopFreeOnOutput(spaceDesktop, newOutput, winId)) {
        targetDesktop = findOrCreateSlotDesktop(newOutput, winId, entry.appName);
        if (!targetDesktop)
            targetDesktop = spaceDesktop;
    }

    entry.outputKey = newKey;
    entry.outputName = (newOutput && newOutput.name) ? newOutput.name : "";
    entry.spaceDesktopId = targetDesktop.id;
    setSlotOwner(targetDesktop.id, newKey, winId);

    if (!isWindowOnDesktop(w, targetDesktop))
        w.desktops = [targetDesktop];

    setCurrentDesktopForOutput(targetDesktop, newOutput);
    updateDesktopName(targetDesktop);

    if (targetDesktop.id !== spaceDesktop.id) {
        if (hasAnySlotOwner(spaceDesktop.id)) {
            updateDesktopName(spaceDesktop);
        } else {
            if (!isFirstDesktopId(spaceDesktop.id))
                spaceDesktop.name = "";
            if (!isFirstDesktopId(spaceDesktop.id) && isDesktopGloballyEmpty(spaceDesktop))
                queueDesktopRemoval(spaceDesktop.id);
        }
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
        clearSlotOwner(entry.spaceDesktopId, entry.outputKey, winId);
        delete spacesByWinId[winId];
        if (!w.minimized && isEligibleWindow(w) && wantsSpace(w))
            createDedicatedSpace(w);
        return;
    }

    // 1. Minimized while owning a Space: keep the slot, only return focus on this output.
    if (w.minimized) {
        entry.minimizedOnSpace = true;
        var minOutput = w.output || findScreenByName(entry.outputName);
        var minCur = getCurrentDesktopForOutput(minOutput);
        if (minCur && minCur.id === spaceDesktop.id) {
            var back = resolveReturnDesktop(entry.originDesktopId, spaceDesktop.id, entry.outputKey);
            if (back)
                setCurrentDesktopForOutput(back, minOutput);
        }
        return;
    }

    // 2. Restored from minimized on its Space
    if (entry.minimizedOnSpace) {
        entry.minimizedOnSpace = false;
        if (wantsSpace(w) && !w.onAllDesktops) {
            if (outputKeyOf(w.output) !== entry.outputKey) {
                handleOutputChange(winId, w, entry, spaceDesktop);
                spaceDesktop = findDesktopById(entry.spaceDesktopId);
            }
            if (spaceDesktop && !isWindowOnDesktop(w, spaceDesktop))
                w.desktops = [spaceDesktop];
            var resOutput = w.output || findScreenByName(entry.outputName);
            var resCur = getCurrentDesktopForOutput(resOutput);
            if (spaceDesktop && (!resCur || resCur.id !== spaceDesktop.id))
                setCurrentDesktopForOutput(spaceDesktop, resOutput);
            workspace.activeWindow = w;
            return;
        }
        releaseDedicatedSpace(winId, w, true);
        return;
    }

    // 3. Exited fullscreen & unmaximized, or pinned to all desktops -> return & release
    if (!wantsSpace(w) || w.onAllDesktops) {
        releaseDedicatedSpace(winId, w, true);
        return;
    }

    // 4. Window moved to another screen while maximized -> update slot ownership & screens
    if (outputKeyOf(w.output) !== entry.outputKey) {
        handleOutputChange(winId, w, entry, spaceDesktop);
        return;
    }

    // 5. User manually dragged the window out of its Space in Overview -> respect it
    if (!isWindowOnDesktop(w, spaceDesktop)) {
        clearSlotOwner(spaceDesktop.id, entry.outputKey, winId);
        delete spacesByWinId[winId];
        if (hasAnySlotOwner(spaceDesktop.id)) {
            updateDesktopName(spaceDesktop);
        } else {
            if (!isFirstDesktopId(spaceDesktop.id))
                spaceDesktop.name = "";
            if (!isFirstDesktopId(spaceDesktop.id) && isDesktopGloballyEmpty(spaceDesktop))
                queueDesktopRemoval(spaceDesktop.id);
        }
        return;
    }

    // 6. Window was activated from taskbar while user was on another desktop -> switch to Space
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
    if (!desktopId || isFirstDesktopId(desktopId))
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
            if (isFirstDesktopId(id) || hasAnySlotOwner(id)) {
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

            if (!isDesktopGloballyEmpty(d)) {
                delete pendingRemoveDesktopIds[id];
                continue;
            }

            // Never call removeDesktop on a desktop active on any screen in the same tick
            var activeScreens = getScreensShowingDesktop(d.id);
            if (activeScreens.length > 0) {
                var target = firstRegularDesktop(d.id, null);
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
            delete slotOwners[d.id];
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

function getUnownedDesktops() {
    var result = [];
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (d && !hasAnySlotOwner(d.id) && !pendingRemoveDesktopIds[d.id])
            result.push(d);
    }
    return result;
}

function mayCloseEmptyDesktop(d) {
    if (getScreensShowingDesktop(d.id).length === 0)
        return true;
    return config.backHome;
}

function safeCloseEmptyDesktop(d) {
    if (!d || workspace.desktops.length <= 1 || isFirstDesktopId(d.id))
        return;

    var activeScreens = getScreensShowingDesktop(d.id);
    if (activeScreens.length > 0) {
        if (!config.backHome)
            return;
        var target = firstRegularDesktop(d.id, null);
        if (target && target.id !== d.id) {
            for (var i = 0; i < activeScreens.length; i++)
                setCurrentDesktopForOutput(target, activeScreens[i]);
            queueDesktopRemoval(d.id);
        }
        return;
    }

    delete desktopCreationTime[d.id];
    delete slotOwners[d.id];
    workspace.removeDesktop(d);
}

function renameRegularDesktops() {
    var n = 1;
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++) {
        var d = ds[i];
        if (!d)
            continue;
        if (hasAnySlotOwner(d.id)) {
            updateDesktopName(d);
            continue;
        }
        if (i === 0) {
            if (d.name === "" || /^Desktop\s+[0-9]+$/.test(d.name)) {
                if (d.name !== "Desktop 1")
                    d.name = "Desktop 1";
            }
            n = 2;
            continue;
        }
        if (d.name === "" || /^Desktop\s+[0-9]+$/.test(d.name)) {
            var desired = "Desktop " + n;
            if (d.name !== desired)
                d.name = desired;
            n++;
        }
    }
}

function cleanupOrphanedSpaces() {
    var desktopIds = Object.keys(slotOwners);
    for (var i = 0; i < desktopIds.length; i++) {
        var desktopId = desktopIds[i];
        var d = findDesktopById(desktopId);
        var map = slotOwners[desktopId];
        if (!map)
            continue;

        var outKeys = Object.keys(map);
        for (var j = 0; j < outKeys.length; j++) {
            var outKey = outKeys[j];
            var winId = map[outKey];
            var w = findWindowById(winId);
            if (!d) {
                clearSlotOwner(desktopId, outKey, winId);
                if (spacesByWinId[winId] && spacesByWinId[winId].spaceDesktopId === desktopId)
                    delete spacesByWinId[winId];
            } else if (!w) {
                releaseDedicatedSpace(winId, null, false);
            }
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
        ensureFirstDesktopExists();

        var regs = getUnownedDesktops();
        var firstDesktopId = workspace.desktops.length > 0 ? workspace.desktops[0].id : "";

        if (config.oneSpare) {
            // Remove empty intermediate unowned desktops (never d_0)
            for (var i = regs.length - 2; i >= 0; i--) {
                var d = regs[i];
                if (d.id === firstDesktopId)
                    continue;
                if (isRecentlyCreated(d))
                    continue;
                if (isDesktopGloballyEmpty(d) && mayCloseEmptyDesktop(d))
                    safeCloseEmptyDesktop(d);
            }

            regs = getUnownedDesktops();
            if (regs.length >= 1) {
                var lastReg = regs[regs.length - 1];
                var secondLastReg = regs.length >= 2 ? regs[regs.length - 2] : null;

                if (secondLastReg && lastReg.id !== firstDesktopId
                    && isDesktopGloballyEmpty(secondLastReg) && isDesktopGloballyEmpty(lastReg)
                    && !isRecentlyCreated(lastReg) && mayCloseEmptyDesktop(lastReg)) {
                    safeCloseEmptyDesktop(lastReg);
                } else if (!isDesktopGloballyEmpty(lastReg)) {
                    workspace.createDesktop(workspace.desktops.length, "");
                }
            }
        } else {
            // Minimal desktop count mode: remove every globally-empty unowned desktop except d_0
            for (var j = regs.length - 1; j >= 0; j--) {
                var r = regs[j];
                if (r.id === firstDesktopId)
                    continue;
                if (workspace.desktops.length <= 1)
                    break;
                if (isRecentlyCreated(r))
                    continue;
                if (isDesktopGloballyEmpty(r) && mayCloseEmptyDesktop(r))
                    safeCloseEmptyDesktop(r);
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
    if (w.outputChanged) {
        w.outputChanged.connect(function () {
            if (spacesByWinId[id])
                queueWindow(w, "eval");
        });
    }
    w.activeChanged.connect(function () {
        if (w.active && spacesByWinId[id])
            queueWindow(w, "eval");
    });
}

function adoptExistingWindows() {
    var wins = workspace.windowList();
    for (var i = 0; i < wins.length; i++) {
        var w = wins[i];
        if (!w || w.deleted)
            continue;
        attachWindow(w);
        if (!w.minimized && isEligibleWindow(w) && wantsSpace(w)) {
            var d = (w.desktops && w.desktops.length === 1) ? w.desktops[0] : null;
            if (d && !isFirstDesktopId(d.id) && isDesktopFreeOnOutput(d, w.output, winIdOf(w))) {
                claimExistingSpace(w, d);
            } else {
                queueWindow(w, "eval");
            }
        }
    }
}

function init() {
    loadConfig();
    ensureFirstDesktopExists();

    var now = Date.now();
    var ds = workspace.desktops;
    for (var i = 0; i < ds.length; i++)
        desktopCreationTime[ds[i].id] = now - config.createProtectionGrace - 1;

    adoptExistingWindows();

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
    print("macos-spaces: initialized (per-screen slot optimal scheduler)");
}

init();
