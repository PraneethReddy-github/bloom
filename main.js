// Bloom main process: an always-interactive bud window plus a fullscreen click-through overlay.
'use strict';
const { app, BrowserWindow, screen, ipcMain, globalShortcut, Tray, Menu, shell, clipboard, dialog, desktopCapturer, nativeImage, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const store = require('./config');
const converters = require('./converters');
const { Garden, AVATARS } = require('./garden');

const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

app.setName('bloom');
if (IS_LINUX) app.commandLine.appendSwitch('enable-transparent-visuals');

let budWin = null;
let overlay = null;
let settingsWin = null;
let onboardWin = null;
let tray = null;
let cfg = null;
let isQuitting = false;

// What the overlay currently needs from the OS.
const uiFlags = { ringOpen: false, uiActive: false, displayOnly: false };

// ---- bud window ----
// The window is the bud's hit region, so the bud never needs click-through management.
const BUD_PAD = 18;
const budWinSize = () => cfg.bud.size + BUD_PAD * 2;

function defaultBudCenter() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + Math.round(wa.width / 2), y: wa.y + Math.round(wa.height / 2) };
}

function budCenter() {
  if (!budWin) return defaultBudCenter();
  const b = budWin.getBounds();
  return { x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) };
}

function clampCenterToDisplay(cx, cy) {
  const d = screen.getDisplayNearestPoint({ x: Math.round(cx), y: Math.round(cy) });
  const m = cfg.bud.size / 2 + 4;
  return {
    x: Math.max(d.bounds.x + m, Math.min(d.bounds.x + d.bounds.width - m, cx)),
    y: Math.max(d.bounds.y + m, Math.min(d.bounds.y + d.bounds.height - m, cy))
  };
}

function placeBud(cx, cy) {
  const s = budWinSize();
  const c = clampCenterToDisplay(cx, cy);
  budWin.setBounds({ x: Math.round(c.x - s / 2), y: Math.round(c.y - s / 2), width: s, height: s });
  broadcastBudPos();
}

let persistTimer = null;
function persistBud() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const c = budCenter();
    cfg.bud.x = c.x; cfg.bud.y = c.y;
    store.save(cfg);
  }, 500);
}

// The overlay spans the union of every display, so ring coordinates are display-independent.
function unionBounds() {
  const ds = screen.getAllDisplays();
  const x1 = Math.min(...ds.map(d => d.bounds.x));
  const y1 = Math.min(...ds.map(d => d.bounds.y));
  const x2 = Math.max(...ds.map(d => d.bounds.x + d.bounds.width));
  const y2 = Math.max(...ds.map(d => d.bounds.y + d.bounds.height));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}
let ovBounds = null;

function ensureOverlayBounds() {
  if (!overlay || overlay.isDestroyed()) return;
  const u = unionBounds();
  if (!ovBounds || u.x !== ovBounds.x || u.y !== ovBounds.y || u.width !== ovBounds.width || u.height !== ovBounds.height) {
    ovBounds = u;
    overlay.setBounds(u);
  }
}

function broadcastBudPos() {
  if (!overlay || overlay.isDestroyed() || !ovBounds) return;
  const c = budCenter();
  overlay.webContents.send('bud-pos', { x: c.x - ovBounds.x, y: c.y - ovBounds.y });
}

function createBudWin() {
  const s = budWinSize();
  const c = (cfg.bud.x != null && cfg.bud.y != null)
    ? clampCenterToDisplay(cfg.bud.x, cfg.bud.y) : defaultBudCenter();
  budWin = new BrowserWindow({
    x: Math.round(c.x - s / 2), y: Math.round(c.y - s / 2), width: s, height: s,
    transparent: true, frame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, skipTaskbar: true, hasShadow: false,
    type: 'toolbar',
    // focusable:false so clicking the bud never steals focus from the app the
    // user is typing in — that's what lets dictation paste land at their cursor
    // and read-aloud grab their real selection. The overlay owns ring keyboard nav.
    alwaysOnTop: true, focusable: IS_LINUX, show: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  // On Linux, creating the window with focusable:false makes it an override-redirect X window,
  // and KWin never hands it drags from native-Wayland apps (Dolphin). So create it as a normal
  // window and drop focusability afterwards: drags arrive, clicks still never steal focus.
  if (IS_LINUX) budWin.setFocusable(false);
  budWin.setAlwaysOnTop(true, 'screen-saver');
  budWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  budWin.setMenuBarVisibility(false);
  budWin.loadFile('renderer/bud.html');
  // Stay hidden behind the onboarding cards until they're done.
  budWin.once('ready-to-show', () => { if (!cfg.bud.hidden && cfg.seenOnboarding) revealBud(); });
  budWin.on('closed', () => { budWin = null; });
}

// ---- onboarding window ----
function createOnboardWin() {
  if (onboardWin && !onboardWin.isDestroyed()) { onboardWin.show(); onboardWin.focus(); return; }
  onboardWin = new BrowserWindow({
    width: 620, height: 600, center: true, resizable: false, frame: false,
    backgroundColor: '#000000', skipTaskbar: false, title: 'Welcome to Bloom',
    icon: windowIcon() || undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  onboardWin.setMenuBarVisibility(false);
  onboardWin.loadFile('renderer/onboard.html');
  onboardWin.once('ready-to-show', () => { onboardWin.show(); onboardWin.focus(); updateDock(); });
  onboardWin.on('closed', () => {
    onboardWin = null;
    updateDock();
    // Dismissed without finishing — still hand off so the bud isn't stranded off-screen.
    if (!cfg.seenOnboarding) finishOnboarding();
  });
}

function finishOnboarding() {
  cfg.seenOnboarding = true;
  store.save(cfg);
  broadcast('config-changed', cfg);
  if (onboardWin && !onboardWin.isDestroyed()) onboardWin.close();
  if (cfg.bud.x == null || cfg.bud.y == null) { const c = defaultBudCenter(); placeBud(c.x, c.y); }
  if (!cfg.bud.hidden) revealBud();
}

// Conceal via click-through + CSS opacity, never by unmapping (setOpacity is a Linux no-op).
function concealBud() {
  budWin?.setIgnoreMouseEvents(true);
  budWin?.webContents.send('bud-conceal', true);
}
function revealBud() {
  if (!budWin) return;
  budWin.setIgnoreMouseEvents(false);
  budWin.webContents.send('bud-conceal', false);
  if (!budWin.isVisible()) { budWin.showInactive(); budWin.setSkipTaskbar(true); }
}

// ---- overlay ----
function createOverlay() {
  ovBounds = unionBounds();
  overlay = new BrowserWindow({
    ...ovBounds,
    transparent: true, frame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, skipTaskbar: true, hasShadow: false,
    type: 'toolbar',
    alwaysOnTop: true, focusable: true, show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
      // the overlay plays the timer chimes and never sees a click first
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.setMenuBarVisibility(false);
  overlay.setIgnoreMouseEvents(true);
  const q = new URLSearchParams();
  if (process.env.BLOOM_WALLPAPER) q.set('wallpaper', process.env.BLOOM_WALLPAPER);
  overlay.loadFile('renderer/index.html', { query: Object.fromEntries(q) });
  // Stay mapped forever to avoid WM map/unmap animations; re-assert setSkipTaskbar since Linux drops the hint on map.
  overlay.once('ready-to-show', () => { overlay.showInactive(); overlay.setSkipTaskbar(true); });
  if (process.env.BLOOM_DEVTOOLS) overlay.webContents.openDevTools({ mode: 'detach' });
  overlay.on('closed', () => { overlay = null; if (!isQuitting) app.quit(); });

  // Keep the union in sync when monitors are added/removed/rearranged.
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(ev, () => { ovBounds = null; ensureOverlayBounds(); broadcastBudPos(); });
  }
}

// Single authority for overlay visibility/interactivity: a pure function of uiFlags.
function applyOverlayState() {
  if (!overlay || overlay.isDestroyed()) return;
  budWin?.webContents.send('ui-flags', { ringOpen: uiFlags.ringOpen });
  const { ringOpen, uiActive, displayOnly } = uiFlags;
  if (ringOpen || uiActive) {
    ensureOverlayBounds();
    broadcastBudPos();
    if (!overlay.isVisible()) overlay.showInactive();
    overlay.setIgnoreMouseEvents(false);
    overlay.focus();
  } else if (displayOnly) {     // toasts / scroll-chip: visible but click-through
    ensureOverlayBounds();
    broadcastBudPos();
    if (!overlay.isVisible()) overlay.showInactive();
    // A peek has to take real clicks — Accept/Decline live on the cards. The
    // `forward` option is Windows/macOS only, so on Linux a click-through overlay
    // receives no pointer events at all and the cards would be inert decoration.
    // Interactivity is therefore scoped tightly to the peek: the user has already
    // held the cursor on the bud to ask for it, and the overlay drops back to
    // click-through the moment the pointer leaves the cards.
    if (peeking && notifs.length) overlay.setIgnoreMouseEvents(false);
    else overlay.setIgnoreMouseEvents(true, { forward: true });
    budWin?.moveTop();
  } else {
    // Idle: stay mapped, go click-through, hand focus back to the user.
    overlay.setIgnoreMouseEvents(true);
    if (overlay.isFocused()) overlay.blur();
  }
}

// Bloom lives as a floating bud + tray app: no dock/taskbar presence normally.
// The macOS dock icon (one per app) only appears while a real window — Settings
// or onboarding — is open, and it shows the Bloom mark, not a stray default icon.
// (bud/overlay/voice windows already skipTaskbar, so Windows/Linux need nothing more.)
function updateDock() {
  if (process.platform !== 'darwin' || !app.dock) return;
  const anyReal = [settingsWin, onboardWin].some(w => w && !w.isDestroyed() && w.isVisible());
  if (anyReal) {
    const ico = windowIcon();
    if (ico) { try { app.dock.setIcon(ico); } catch { /* icon optional */ } }
    app.dock.show();
  } else {
    app.dock.hide();
  }
}

// `cmd` is an optional follow-up the tab acts on once mounted (e.g. 'new-preset').
function createSettings(tab, cmd) {
  const handoff = () => {
    if (tab) settingsWin.webContents.send('settings-tab', tab);
    if (cmd) settingsWin.webContents.send('settings-cmd', cmd);
  };
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show(); settingsWin.focus();
    updateDock();
    handoff();
    return;
  }
  const saved = cfg.settingsBounds;
  settingsWin = new BrowserWindow({
    width: saved?.width || 1000, height: saved?.height || 720,
    x: saved?.x, y: saved?.y,
    minWidth: 820, minHeight: 560,
    backgroundColor: '#0b0b0c',
    frame: false,               // custom titlebar and window controls
    alwaysOnTop: false,         // normal window so the OS dock stays above it
    autoHideMenuBar: true,
    title: 'Bloom Settings',
    icon: windowIcon() || undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  settingsWin.loadFile('renderer/settings.html');
  const winIco = windowIcon();
  if (winIco) { try { settingsWin.setIcon(winIco); } catch { /* no-op on some platforms */ } }
  settingsWin.webContents.once('did-finish-load', handoff);
  settingsWin.once('ready-to-show', updateDock);
  settingsWin.on('close', () => {
    if (!settingsWin || settingsWin.isDestroyed()) return;
    cfg.settingsBounds = settingsWin.getBounds();
    store.save(cfg);
  });
  settingsWin.on('closed', () => { settingsWin = null; updateDock(); });
}

function broadcast(channel, data) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, data);
  }
}

// ---- tray ----
function createTray(dataURL) {
  const img = nativeImage.createFromDataURL(dataURL).resize({ width: 22, height: 22 });
  if (!tray) tray = new Tray(img); else tray.setImage(img);
  tray.setToolTip('Bloom — your desktop, one bloom away');
  const menu = Menu.buildFromTemplate([
    { label: 'Open Ring', click: () => summonRing() },
    { label: 'Command Palette', click: () => summonPalette() },
    { type: 'separator' },
    { label: 'Edit Actions', click: () => createSettings('actions') },
    { label: 'Settings', click: () => createSettings() },
    { type: 'separator' },
    { label: 'Quit Bloom', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => summonRing());
}

let lastTrayIcon = null;

let appIconCache;
function appIcon() {
  if (appIconCache !== undefined) return appIconCache;
  appIconCache = null;
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'resources', 'icon.png'));
    if (img && !img.isEmpty()) appIconCache = img;
  } catch { /* fall back to the tray mark below */ }
  return appIconCache;
}
// Window icons: the real mark if it is there, the tray glyph only as a last resort.
function windowIcon() {
  const real = appIcon();
  if (real) return real;
  if (!lastTrayIcon) return null;
  try { const i = nativeImage.createFromDataURL(lastTrayIcon); return i.isEmpty() ? null : i; } catch { return null; }
}

function blankIcon() {
  return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+P+/HgAFhAJ/wlseKgAAAABJRU5ErkJggg==';
}

// ---- summoning ----
let ghostRestore = null; // bud center to restore after a ghost summon

function summonRing() {
  if (!overlay) return;
  if (!cfg.seenOnboarding) { createOnboardWin(); return; }
  if (uiFlags.ringOpen) { overlay.webContents.send('close-ring'); return; }
  if (cfg.bud.hidden) {
    // Ghost: anchor the ring at the cursor; the overlay draws the bud there.
    ghostRestore = budCenter();
    const pt = screen.getCursorScreenPoint();
    placeBud(pt.x, pt.y);
  }
  uiFlags.ringOpen = true;      // optimistic, so the window is visible for the bloom animation
  applyOverlayState();
  const c = budCenter();
  overlay.webContents.send('summon-ring', { budLocal: { x: c.x - ovBounds.x, y: c.y - ovBounds.y } });
}

// Work area of the bud's display in overlay-local coords, so the palette centers on that screen.
function budDisplayRectLocal() {
  const c = budCenter();
  const d = screen.getDisplayNearestPoint({ x: Math.round(c.x), y: Math.round(c.y) });
  const wa = d.workArea;
  return { x: wa.x - ovBounds.x, y: wa.y - ovBounds.y, width: wa.width, height: wa.height };
}

function summonPalette() {
  if (!overlay) return;
  uiFlags.uiActive = true;
  applyOverlayState();
  overlay.webContents.send('summon-palette', { rect: budDisplayRectLocal() });
}

function summonFocusPrompt() {
  if (!overlay) return false;
  uiFlags.uiActive = true;
  applyOverlayState();
  overlay.webContents.send('focus-custom', { rect: budDisplayRectLocal() });
  return true;
}

function endGhost() {
  if (ghostRestore && cfg.bud.hidden) {
    placeBud(ghostRestore.x, ghostRestore.y);
    budWin?.hide();
  }
  ghostRestore = null;
}

// ---- voice: dictation (STT) + read-aloud (TTS) ----
// A hidden window owns the mic + Web Speech synthesis; the main process owns
// the Whisper model (transformers.js), text injection, and selection capture.
let voiceWin = null;
let voiceState = 'idle';          // idle | listening | transcribing | speaking
let whisper = null;               // lazy transformers.js pipeline
let whisperLoading = null;

function createVoiceWin() {
  voiceWin = new BrowserWindow({
    width: 260, height: 120, show: false, frame: false, skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  });
  voiceWin.loadFile('renderer/voice.html');
  voiceWin.on('closed', () => { voiceWin = null; });
}

function setVoiceState(s, level = 0) {
  voiceState = s;
  budWin?.webContents.send('voice-ui', { state: s, level });
}

// A small overlay toast, reusing the exec-feedback channel.
function voiceToast(note, ok = true) {
  if (!overlay) return;
  uiFlags.displayOnly = true; applyOverlayState();
  overlay.webContents.send('exec-feedback', { nodeId: null, label: 'Voice', ok, note });
}

// Which OS tool can synthesize a Ctrl/Cmd chord into the focused app.
// Linux splits X11 (xdotool) vs Wayland (wtype/ydotool).
function inputTool() {
  if (IS_WIN) return 'powershell';
  if (!IS_LINUX) return 'osascript';                 // macOS
  const wayland = !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland';
  if (wayland) {
    // Any of these tools can work; the cascade in sendChord tries them in order.
    if (hasBin('wtype') || hasBin('ydotool') || hasBin('xdotool')) return 'wayland';
    return null;
  }
  return hasBin('xdotool') ? 'xdotool' : null;
}

const MISSING_TOOL_MSG = IS_LINUX
  ? 'Copied — press Ctrl+V (install xdotool on X11, or wtype on Wayland, to auto-paste)'
  : 'Copied — press Ctrl+V to paste';

// Synthesize Ctrl/Cmd + key ('v' paste, 'c' copy) into whatever app holds focus.
// ponytail: OS keystroke sim is the only portable "get selection / paste" path.
async function sendChord(key) {
  const t = inputTool();
  await sleep(120);
  switch (t) {
    case 'powershell': return run(`powershell -c "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('^${key}')"`);
    case 'osascript': return run(`osascript -e 'tell application "System Events" to keystroke "${key}" using command down'`);
    case 'xdotool': return run(`xdotool key --clearmodifiers ctrl+${key}`);
    case 'wayland': {
      // Cascade: try every available tool until one succeeds.
      // wtype needs zwp_virtual_keyboard_v1 (not all compositors expose it).
      if (hasBin('wtype')) {
        const res = await run(`wtype -M ctrl -k ${key} -m ctrl`);
        if (res.ok) return res;
      }
      // ydotool works at the kernel evdev level — bypasses the compositor entirely.
      if (hasBin('ydotool')) {
        const c = key === 'v' ? 47 : 46;
        const res = await run(`ydotool key 29:1 ${c}:1 ${c}:0 29:0`);
        if (res.ok) return res;
      }
      // xdotool via XWayland — works for X11 apps running under Wayland.
      if (hasBin('xdotool')) {
        const res = await run(`xdotool key --clearmodifiers ctrl+${key}`);
        if (res.ok) return res;
      }
      return { ok: false, error: MISSING_TOOL_MSG };
    }
    default: return { ok: false, error: MISSING_TOOL_MSG };
  }
}

// Copy the focused app's selection and read it off the clipboard, restoring the
// user's clipboard afterward. Returns the text, '' if nothing was selected, or
// null if no input tool is available.
async function grabSelection() {
  // On Linux (X11 & Wayland), highlighted text automatically goes to the primary selection.
  // Reading it directly avoids faking a Ctrl+C chord, which often fails on Wayland compositors.
  if (IS_LINUX) {
    const primary = clipboard.readText('selection');
    if (primary) return primary.trim();

    // Electron's primary selection reads through XWayland and misses native Wayland
    // selections. wl-paste reads the real Wayland primary selection directly.
    if (hasBin('wl-paste')) {
      try {
        const wp = cp.spawnSync('wl-paste', ['--primary', '--no-newline'], { timeout: 1000, encoding: 'utf8' });
        const wpt = (wp.stdout || '').trim();
        if (wp.status === 0 && wpt) return wpt;
      } catch { /* fall through to Ctrl+C */ }
    }
  }

  const prev = clipboard.readText();
  clipboard.writeText('');                           // clear so an empty selection is detectable
  const r = await sendChord('c');
  await sleep(160);
  const sel = clipboard.readText();
  clipboard.writeText(prev);                         // restore the user's clipboard
  return r.ok ? sel.trim() : null;
}

function toggleDictation() {
  if (!voiceWin) return;
  if (voiceState === 'listening') { stopDictation(); return; }
  if (voiceState !== 'idle') return;            // busy transcribing/speaking
  setVoiceState('listening');
  voiceWin.webContents.send('voice-cmd', { action: 'start' });
}

function stopDictation() {
  if (voiceState !== 'listening') return;
  setVoiceState('transcribing');
  voiceWin?.webContents.send('voice-cmd', { action: 'stop' });
}

// Paste the transcript at the user's cursor. The bud is non-focusable, so their
// app kept focus — the clipboard+paste lands where they were typing. If no paste
// tool is available the text stays on the clipboard for a manual Ctrl+V.
async function injectText(text) {
  text = (text || '').trim();
  setVoiceState('idle');
  if (!text) { voiceToast('No speech detected'); return; }
  clipboard.writeText(text);                        // always leave the transcript on the clipboard
  // Electron's clipboard goes through XWayland; also push to native Wayland clipboard
  // so a manual Ctrl+V always works even if automated paste fails.
  if (IS_LINUX && hasBin('wl-copy')) {
    try { cp.spawnSync('wl-copy', ['--', text], { timeout: 2000 }); } catch { /* best effort */ }
  }
  const r = await sendChord('v');
  voiceToast(r.ok ? 'Pasted — also copied to clipboard' : (r.error || MISSING_TOOL_MSG), r.ok);
}

// OS-level text-to-speech. Chromium's speechSynthesis has no voices on Linux
// without speech-dispatcher, so we speak via the OS engine everywhere for
// reliability: spd-say/espeak (Linux), say (macOS), System.Speech (Windows).
let ttsChild = null;
function stopOsSpeak() {
  if (!ttsChild) return;
  try { ttsChild.kill(); } catch { /* already gone */ }
  ttsChild = null;
  // spd-say is only a client — the speechd daemon keeps talking after the kill
  // unless we cancel explicitly. Other engines (say/espeak/SAPI) die with the child.
  if (IS_LINUX && hasBin('spd-say')) { try { cp.spawn('spd-say', ['-C'], { stdio: 'ignore' }); } catch { /* best effort */ } }
}
function osSpeak(text, rate, voice) {
  return new Promise((resolve) => {
    stopOsSpeak();
    const clean = String(text).replace(/[\r\n]+/g, ' ').slice(0, 4000);
    let cmd, args, useStdin = false;
    if (IS_WIN) {
      const r = Math.max(-10, Math.min(10, Math.round((rate - 1) * 5)));
      const pick = voice ? `$s.SelectVoice('${String(voice).replace(/'/g, "''")}');` : '';
      cmd = 'powershell';
      args = ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; ${pick} $s.Rate=${r}; $s.Speak([Console]::In.ReadToEnd())`];
      useStdin = true;                                          // pass text via stdin (avoids escaping)
    } else if (!IS_LINUX) {                                     // macOS
      cmd = 'say'; args = ['-r', String(Math.round(175 * rate))];
      if (voice) args.push('-v', voice);
      args.push(clean);
    } else if (hasBin('spd-say')) {
      const r = Math.max(-100, Math.min(100, Math.round((rate - 1) * 100)));
      cmd = 'spd-say'; args = ['-w', '-r', String(r)];
      if (voice) args.push('-t', voice);                        // speech-dispatcher voice type
      args.push(clean);                                         // spawn passes text safely (no shell)
    } else {
      const bin = firstBin(['espeak-ng', 'espeak']);
      if (!bin) return resolve({ ok: false, error: 'No TTS engine — install speech-dispatcher or espeak-ng' });
      cmd = bin; args = ['-s', String(Math.round(175 * rate)), clean];
    }
    // Backstop: if the engine hangs (e.g. a broken audio sink), never leave the
    // orb stuck "speaking" — kill and resolve after a generous, length-based cap.
    const capMs = Math.min(120000, Math.max(8000, clean.length * 90));
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); ttsChild = null; resolve(r); };
    const timer = setTimeout(() => { stopOsSpeak(); finish({ ok: true }); }, capMs);
    try {
      ttsChild = cp.spawn(cmd, args, { stdio: [useStdin ? 'pipe' : 'ignore', 'ignore', 'ignore'] });
      ttsChild.on('error', (e) => finish({ ok: false, error: e.message }));
      ttsChild.on('exit', () => finish({ ok: true }));
      if (useStdin) { ttsChild.stdin.write(clean); ttsChild.stdin.end(); }
    } catch (e) { finish({ ok: false, error: e.message }); }
  });
}

// Read the current selection aloud. Shows the "reading" indicator the instant it
// is triggered (before grabbing the selection or starting speech), so there's no
// silent wait. The bud is non-focusable, so the selection in the user's app is intact.
async function speakSelection() {
  if (voiceState === 'speaking') { stopOsSpeak(); setVoiceState('idle'); return; }   // hold again to stop
  if (voiceState !== 'idle') return;
  setVoiceState('speaking');                       // instant orb feedback
  voiceToast('Reading selection…');                // instant toast
  const sel = await grabSelection();
  if (sel === null) { setVoiceState('idle'); voiceToast(IS_LINUX ? 'Could not read selection — try selecting text again' : 'Read-aloud unavailable', false); return; }
  if (!sel) { setVoiceState('idle'); voiceToast('Select some text first, then hold the bud', false); return; }
  const r = await osSpeak(sel, cfg.voice.ttsRate || 1, cfg.voice.ttsVoice);
  setVoiceState('idle');
  if (!r.ok) voiceToast(r.error || 'Read-aloud failed', false);
}

function stopSpeaking() {
  if (voiceState !== 'speaking') return;
  stopOsSpeak();
  setVoiceState('idle');
}

// Enumerate the OS TTS voices so Settings can offer a picker.
async function listVoices() {
  if (IS_WIN) {
    const r = await new Promise(res => cp.exec(`powershell -NoProfile -Command "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | %{ $_.VoiceInfo.Name }"`, (e, out) => res(e ? '' : out)));
    return r.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(n => ({ id: n, label: n }));
  }
  if (!IS_LINUX) {                                             // macOS: `say -v '?'` → "Name  lang  # sample"
    const r = await new Promise(res => cp.exec(`say -v '?'`, (e, out) => res(e ? '' : out)));
    return r.split('\n').map(line => {
      const m = line.match(/^(.+?)\s{2,}([a-z]{2}[_-][A-Z]{2})/);
      return m ? { id: m[1].trim(), label: `${m[1].trim()} (${m[2]})` } : null;
    }).filter(Boolean);
  }
  // Linux/speech-dispatcher: the 8 standard voice types work across output modules.
  if (hasBin('spd-say')) return [
    { id: 'male1', label: 'Male 1' }, { id: 'male2', label: 'Male 2' }, { id: 'male3', label: 'Male 3' },
    { id: 'female1', label: 'Female 1' }, { id: 'female2', label: 'Female 2' }, { id: 'female3', label: 'Female 3' },
    { id: 'child_male', label: 'Child (male)' }, { id: 'child_female', label: 'Child (female)' }
  ];
  return [];
}

// Lazy-load the Whisper pipeline (downloads the model on first use, then cached).
async function getWhisper() {
  if (whisper) return whisper;
  if (whisperLoading) return whisperLoading;
  whisperLoading = (async () => {
    const { pipeline, env } = await import('@xenova/transformers');
    env.localModelPath = path.join(__dirname, 'models');
    env.allowLocalModels = true;
    env.allowRemoteModels = true;
    env.cacheDir = path.join(store.DIR, 'models');   // persist remote models here
    whisper = await pipeline('automatic-speech-recognition', cfg.voice.model || 'Xenova/whisper-base.en');
    return whisper;
  })();
  return whisperLoading;
}

// ---- focus timer (pomodoro) ----
let focusTimer = { phase: 'idle', paused: false, endAt: 0, leftMs: 0, focusMin: 0, breakMin: 0, taskId: null };
let focusTick = null;

const clampMin = (v, dflt, max) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : dflt;
};

function focusSnapshot() {
  const t = focusTimer;
  const totalMin = t.phase === 'break' ? t.breakMin : t.focusMin;
  const task = t.taskId ? (cfg.tasks || []).find(x => x.id === t.taskId) : null;
  return {
    phase: t.phase, paused: t.paused,
    remainMs: t.phase === 'idle' ? 0 : (t.paused ? t.leftMs : Math.max(0, t.endAt - Date.now())),
    totalMs: totalMin * 60000,
    focusMin: t.focusMin, breakMin: t.breakMin,
    taskId: t.taskId, taskText: task ? task.text : ''
  };
}
function pushFocus() { broadcast('focus-status', focusSnapshot()); }

// Phase changes ring, they don't talk. The overlay owns playback (it's the one
// renderer that is always alive and never throttled).
function focusChime(which) {
  const s = cfg.focus?.sounds || {};
  const tone = s[which];
  if (!tone || tone === 'silent') return;
  overlay?.webContents.send('play-sound', { tone, volume: s.volume ?? 0.7 });
}

function focusStart(focusMin, breakMin, taskId) {
  const f = clampMin(focusMin, 25, 180) || 25;
  const b = clampMin(breakMin, 5, 90);
  focusTimer = { phase: 'focus', paused: false, endAt: Date.now() + f * 60000, leftMs: 0, focusMin: f, breakMin: b, taskId: taskId || null };
  cfg.focus = { ...cfg.focus, lastPreset: { focusMin: f, breakMin: b } };
  store.save(cfg);
  clearInterval(focusTick);
  focusTick = setInterval(focusTickOnce, 1000);
  pushFocus();
}

function focusTickOnce() {
  if (focusTimer.paused || focusTimer.phase === 'idle') return;
  if (Date.now() >= focusTimer.endAt) focusPhaseEnd();
  else pushFocus();
}

function focusPhaseEnd() {
  const t = focusTimer;
  if (t.phase === 'focus' && t.breakMin > 0 && cfg.focus?.autoStartBreak !== false) {
    t.phase = 'break';
    t.endAt = Date.now() + t.breakMin * 60000;
    pushFocus();
    focusChime('focusEnd');
    return;
  }
  const wasBreak = t.phase === 'break';
  focusStop(true);
  focusChime(wasBreak ? 'breakEnd' : 'focusEnd');
}

function focusPause() {
  const t = focusTimer;
  if (t.phase === 'idle') return false;
  if (t.paused) { t.endAt = Date.now() + t.leftMs; t.paused = false; }
  else { t.leftMs = Math.max(0, t.endAt - Date.now()); t.paused = true; }
  pushFocus();
  return true;
}

function focusStop(silent) {
  clearInterval(focusTick); focusTick = null;
  const wasRunning = focusTimer.phase !== 'idle';
  focusTimer = { phase: 'idle', paused: false, endAt: 0, leftMs: 0, focusMin: 0, breakMin: 0, taskId: null };
  pushFocus();
  return wasRunning;
}

// ---- auto-update (electron-updater; GitHub releases via the build's publish config) ----
// Modeled on ternix: lazy-require so a build without the optional dep degrades to
// "up to date", autoDownload off (download is an explicit user action), and every
// updater event is forwarded to the renderer on one 'update-status' channel.
// Kept in step with electron-builder.json's publish block.
const RELEASE_REPO = { owner: 'Praneethreddy-github', repo: 'bloom' };
let autoUpdater = null;
function getUpdater() {
  if (autoUpdater) return autoUpdater;
  try {
    autoUpdater = require('electron-updater').autoUpdater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    const push = (event, info) => broadcast('update-status', { event, info });
    autoUpdater.on('checking-for-update', () => push('checking'));
    autoUpdater.on('update-available', (info) => { push('available', { version: info?.version, notes: info?.releaseNotes, date: info?.releaseDate }); voiceToast(`Bloom ${info?.version || ''} available — open Settings › About to update`); });
    autoUpdater.on('update-not-available', () => push('none'));
    autoUpdater.on('error', (err) => push('error', { message: String(err?.message || err) }));
    autoUpdater.on('download-progress', (p) => push('progress', { percent: p?.percent, bytesPerSecond: p?.bytesPerSecond }));
    autoUpdater.on('update-downloaded', (info) => push('downloaded', { version: info?.version, notes: info?.releaseNotes, date: info?.releaseDate }));
  } catch { return null; }        // optional dep absent (e.g. unpackaged run)
  return autoUpdater;
}
function applyUpdateChannel(up) {
  up.allowPrerelease = (cfg.updates?.channel || 'stable') === 'beta';
}
async function checkForUpdates(silent) {
  const up = getUpdater();
  if (!up) { if (!silent) broadcast('update-status', { event: 'error', info: { message: 'Updater unavailable (run a packaged build)' } }); return; }
  applyUpdateChannel(up);
  try {
    const result = await up.checkForUpdates();
    if (!result && !silent) broadcast('update-status', { event: 'error', info: { message: 'Updates are available in installed builds of Bloom.' } });
  }
  catch (e) { if (!silent) broadcast('update-status', { event: 'error', info: { message: String(e?.message || e) } }); }
}

// ---- shortcuts ----
let hotkeyFailures = {};       // key ('toggleRing' | 'qf:<nodeId>') -> accelerator
function registerShortcuts() {
  globalShortcut.unregisterAll();
  hotkeyFailures = {};
  const tryReg = (key, accel, fn) => {
    if (!accel) return;
    let ok = false;
    try { ok = globalShortcut.register(accel, fn); } catch { ok = false; }  // invalid accelerator
    if (!ok) hotkeyFailures[key] = accel;
  };
  tryReg('toggleRing', cfg.hotkeys.toggleRing, () => summonRing());
  tryReg('palette', cfg.hotkeys.palette, () => summonPalette());
  tryReg('dictate', cfg.hotkeys.dictate, () => toggleDictation());
  tryReg('speak', cfg.hotkeys.speak, () => speakSelection());
  for (const [nodeId, accel] of Object.entries(cfg.quickfire || {})) {
    if (!store.findNode(cfg.root, nodeId)) continue;       // node is gone; nothing to fire
    tryReg('qf:' + nodeId, accel, () => {
      const node = store.findNode(cfg.root, nodeId);
      if (node) execute(node);
    });
  }
  broadcast('hotkey-status', hotkeyFailures);
}

// Bindings that point at nodes which no longer exist would register a global
// shortcut that silently does nothing, and hold the combination hostage.
function pruneQuickfire() {
  const qf = cfg.quickfire || {};
  let changed = false;
  for (const id of Object.keys(qf)) {
    if (qf[id] && !store.findNode(cfg.root, id)) { delete qf[id]; changed = true; }
  }
  return changed;
}

// ---- shell helpers ----
const binCache = new Map();
function hasBin(name) {
  if (binCache.has(name)) return binCache.get(name);
  let ok = false;
  try {
    const r = cp.spawnSync(IS_WIN ? 'where' : 'which', [name], { timeout: 3000 });
    ok = r.status === 0;
  } catch { ok = false; }
  binCache.set(name, ok);
  return ok;
}
function firstBin(list) { return list.find(hasBin) || null; }
function expandHome(p) {
  if (!p) return p;
  return p.replace(/^~(?=$|\/|\\)/, os.homedir());
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function launch(cmd, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = cp.spawn(cmd, { shell: true, detached: !IS_WIN, stdio: 'ignore', ...opts });
    } catch (e) { return resolve({ ok: false, error: e.message }); }
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    child.once('error', (e) => done({ ok: false, error: e.message }));
    child.once('exit', (code) => {
      if (code === 127) done({ ok: false, error: 'command not found' });
      else if (code !== 0) done({ ok: false, error: `exited with code ${code}` });
      else done({ ok: true });
    });
    setTimeout(() => { try { child.unref(); } catch { } done({ ok: true }); }, 1600);
  });
}

function run(cmd, opts = {}) {
  return new Promise((resolve) => {
    cp.exec(cmd, { timeout: opts.timeout || 120000, ...opts }, (err, _stdout, stderr) => {
      if (err) resolve({ ok: false, error: (stderr || err.message || '').trim().slice(-300) || 'failed' });
      else resolve({ ok: true });
    });
  });
}

async function confirmDialog(title, detail) {
  const win = settingsWin && settingsWin.isFocused() ? settingsWin : (overlay?.isVisible() ? overlay : null);
  const opts = {
    type: 'warning',
    buttons: ['Cancel', 'Continue'],
    defaultId: 0, cancelId: 0,
    title: 'Bloom', message: title, detail, noLink: true
  };
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 1;
}

// ---- browsers ----
const BROWSERS = {
  chrome: { linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'], win: 'start "" chrome', profile: (p) => `--profile-directory="${p}"`, newWin: '--new-window' },
  chromium: { linux: ['chromium', 'chromium-browser'], win: 'start "" chromium', profile: (p) => `--profile-directory="${p}"`, newWin: '--new-window' },
  edge: { linux: ['microsoft-edge', 'microsoft-edge-stable'], win: 'start "" msedge', profile: (p) => `--profile-directory="${p}"`, newWin: '--new-window' },
  brave: { linux: ['brave-browser', 'brave'], win: 'start "" brave', profile: (p) => `--profile-directory="${p}"`, newWin: '--new-window' },
  firefox: { linux: ['firefox'], win: 'start "" firefox', profile: (p) => `-P "${p}"`, newWin: '--new-window' }
};

async function openUrls(params) {
  const urls = (params.urls || []).filter(Boolean);
  if (!urls.length) return { ok: false, error: 'no URLs configured' };
  const which = params.browser || 'default';
  if (which === 'default') {
    for (const u of urls) await shell.openExternal(u);
    return { ok: true };
  }
  const b = BROWSERS[which];
  if (!b) return { ok: false, error: `unknown browser "${which}"` };
  const args = [];
  if (params.profile) args.push(b.profile(params.profile));
  if (params.newWindow) args.push(b.newWin);
  const quoted = urls.map(u => `"${u}"`).join(' ');
  if (IS_WIN) return launch(`${b.win} ${args.join(' ')} ${quoted}`);
  const bin = firstBin(b.linux);
  if (!bin) return { ok: false, error: `${which} is not installed` };
  return launch(`${bin} ${args.join(' ')} ${quoted}`);
}

// ---- terminal ----
const LINUX_TERMS = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'alacritty', 'kitty', 'xterm'];

async function openTerminal(params) {
  const cwd = expandHome(params.cwd || '~') || os.homedir();
  let cmd = (params.command || '').trim();
  if (params.admin) {
    const yes = await confirmDialog('Run elevated?', `This terminal command will run with sudo:\n${cmd || '(interactive shell)'}`);
    if (!yes) return { ok: false, error: 'cancelled' };
    if (cmd) cmd = `sudo ${cmd}`;
  }
  if (IS_WIN) {
    const inner = cmd ? ` powershell -NoExit -Command "${cmd.replace(/"/g, '\\"')}"` : '';
    if (hasBin('wt')) return launch(`wt -d "${cwd}"${inner}`);
    return launch(`start cmd /K "cd /d "${cwd}"${cmd ? ` && ${cmd}` : ''}"`);
  }
  const want = params.terminal && params.terminal !== 'default' ? params.terminal : (process.env.TERMINAL || null);
  const term = (want && hasBin(want)) ? want : firstBin(LINUX_TERMS);
  if (!term) return { ok: false, error: 'no terminal emulator found' };
  const shellCmd = cmd ? `bash -lc '${cmd.replace(/'/g, `'\\''`)}; exec bash'` : null;
  switch (path.basename(term)) {
    case 'gnome-terminal': return launch(`gnome-terminal --working-directory="${cwd}"${shellCmd ? ` -- ${shellCmd}` : ''}`);
    case 'konsole': return launch(`konsole --workdir "${cwd}"${shellCmd ? ` -e ${shellCmd}` : ''}`);
    case 'xfce4-terminal': return launch(`xfce4-terminal --working-directory="${cwd}"${shellCmd ? ` -x ${shellCmd}` : ''}`);
    default: return launch(`${term}${shellCmd ? ` -e ${shellCmd}` : ''}`, { cwd });
  }
}

// ---- system toggles ----
async function gsettingsFlip(schema, key, a, b) {
  const r = await new Promise(res => cp.exec(`gsettings get ${schema} ${key}`, (e, out) => res(e ? null : out.trim())));
  if (r === null) return { ok: false, error: 'gsettings unavailable' };
  const next = r.includes(a) ? b : a;
  return run(`gsettings set ${schema} ${key} ${next}`);
}

async function systemToggle(params) {
  const t = params.toggle;
  const destructive = ['sleep', 'restart', 'shutdown'];
  if (destructive.includes(t) || params.confirm) {
    const yes = await confirmDialog(`${t[0].toUpperCase() + t.slice(1)}?`, `Bloom is about to run "${t}".`);
    if (!yes) return { ok: false, error: 'cancelled' };
  }
  const L = !IS_WIN;
  switch (t) {
    case 'lock':
      if (IS_WIN) return run('rundll32.exe user32.dll,LockWorkStation');
      return run('dbus-send --type=method_call --dest=org.gnome.ScreenSaver /org/gnome/ScreenSaver org.gnome.ScreenSaver.Lock')
        .then(r => r.ok ? r : run('dbus-send --type=method_call --dest=org.freedesktop.ScreenSaver /ScreenSaver org.freedesktop.ScreenSaver.Lock'))
        .then(r => r.ok ? r : run('loginctl lock-session'));
    case 'dark_theme':
      if (IS_WIN) return run(`powershell -c "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; $v=(Get-ItemProperty -Path $k -Name AppsUseLightTheme).AppsUseLightTheme; $n=1-$v; Set-ItemProperty -Path $k -Name AppsUseLightTheme -Value $n; Set-ItemProperty -Path $k -Name SystemUsesLightTheme -Value $n"`);
      return gsettingsFlip('org.gnome.desktop.interface', 'color-scheme', "'prefer-dark'", "'default'");
    case 'night_light':
      if (IS_WIN) return launch('start ms-settings:nightlight');
      return gsettingsFlip('org.gnome.settings-daemon.plugins.color', 'night-light-enabled', 'true', 'false');
    case 'mute':
      if (IS_WIN) return mediaKeyWin(173);
      if (hasBin('pactl')) return run('pactl set-sink-mute @DEFAULT_SINK@ toggle');
      return run('amixer -q set Master toggle');
    case 'volume_up':
      if (IS_WIN) return mediaKeyWin(175);
      if (hasBin('pactl')) return run('pactl set-sink-volume @DEFAULT_SINK@ +5%');
      return run('amixer -q set Master 5%+');
    case 'volume_down':
      if (IS_WIN) return mediaKeyWin(174);
      if (hasBin('pactl')) return run('pactl set-sink-volume @DEFAULT_SINK@ -5%');
      return run('amixer -q set Master 5%-');
    case 'wifi_on': return L ? run('nmcli radio wifi on') : run('netsh interface set interface "Wi-Fi" enabled');
    case 'wifi_off': return L ? run('nmcli radio wifi off') : run('netsh interface set interface "Wi-Fi" disabled');
    case 'bt_on': return L ? run('bluetoothctl power on') : launch('start ms-settings:bluetooth');
    case 'bt_off': return L ? run('bluetoothctl power off') : launch('start ms-settings:bluetooth');
    case 'dnd_on': return L ? run('gsettings set org.gnome.desktop.notifications show-banners false') : launch('start ms-settings:quiethours');
    case 'dnd_off': return L ? run('gsettings set org.gnome.desktop.notifications show-banners true') : launch('start ms-settings:quiethours');
    case 'show_desktop':
      if (IS_WIN) return run(`powershell -c "(New-Object -ComObject Shell.Application).MinimizeAll()"`);
      if (hasBin('wmctrl')) return run('wmctrl -k on');
      if (hasBin('xdotool')) return run('xdotool key super+d');
      return { ok: false, error: 'needs wmctrl or xdotool' };
    case 'sleep': return IS_WIN ? run('powershell.exe -NoProfile -Command "Add-Type -Assembly System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState(\'Suspend\', $false, $false)"') : run('systemctl suspend');
    case 'restart': return IS_WIN ? run('shutdown /r /t 0') : run('systemctl reboot');
    case 'shutdown': return IS_WIN ? run('shutdown /s /t 0') : run('systemctl poweroff');
    default: return { ok: false, error: `unknown toggle "${t}"` };
  }
}

// ponytail: SendKeys media chars is the classic no-dependency Windows trick;
// swap for a tiny native helper if it proves flaky.
function mediaKeyWin(code) {
  return run(`powershell -c "$w=New-Object -ComObject WScript.Shell; $w.SendKeys([char]${code})"`);
}

async function mediaKey(params) {
  const k = params.key;
  if (IS_WIN) {
    const codes = { playpause: 179, next: 176, prev: 177, volup: 175, voldown: 174, mute: 173 };
    return codes[k] ? mediaKeyWin(codes[k]) : { ok: false, error: `unknown key "${k}"` };
  }
  if (['volup', 'voldown', 'mute'].includes(k)) {
    return systemToggle({ toggle: k === 'volup' ? 'volume_up' : k === 'voldown' ? 'volume_down' : 'mute' });
  }
  if (!hasBin('playerctl')) return { ok: false, error: 'playerctl not installed' };
  const map = { playpause: 'play-pause', next: 'next', prev: 'previous' };
  return run(`playerctl ${map[k] || k}`);
}

// ---- executor ----
async function execute(node) {
  if (typeof node === 'string') node = store.findNode(cfg.root, node);
  if (!node) return { ok: false, error: 'action not found' };
  if (node.enabled === false) return { ok: false, error: 'action is disabled' };
  const p = node.params || {};
  let result;
  try {
    switch (node.type) {
      case 'launch_app': {
        if (p.focusIfRunning && IS_LINUX && hasBin('wmctrl') && node.label) {
          const r = await run(`wmctrl -a "${node.label}"`);
          if (r.ok) { result = { ok: true }; break; }
        }
        result = await launch(p.command);
        break;
      }
      case 'open_url': result = await openUrls(p); break;
      case 'terminal': result = await openTerminal(p); break;
      case 'system_toggle': result = await systemToggle(p); break;
      case 'media': result = await mediaKey(p); break;
      case 'snippet': {
        clipboard.writeText(p.text || '');
        result = { ok: true, note: 'Copied to clipboard' };
        break;
      }
      case 'open_path': {
        const err = await shell.openPath(expandHome(p.path || ''));
        result = err ? { ok: false, error: err } : { ok: true };
        break;
      }
      case 'script': {
        const file = expandHome(p.file || '');
        if (!fs.existsSync(file)) { result = { ok: false, error: `script not found: ${file}` }; break; }
        const ext = path.extname(file).toLowerCase();
        const runner = ext === '.py' ? (IS_WIN ? 'python' : 'python3')
          : ext === '.ps1' ? 'powershell -ExecutionPolicy Bypass -File'
            : ext === '.bat' || ext === '.cmd' ? 'cmd /c'
              : 'bash';
        result = await run(`${runner} "${file}" ${p.args || ''}`);
        break;
      }
      case 'webhook': {
        if (!p.url) { result = { ok: false, error: 'no URL set' }; break; }
        try {
          const res = await fetch(p.url, {
            method: p.method || 'GET',
            body: p.method === 'POST' ? (p.body || '') : undefined,
            signal: AbortSignal.timeout(10000)
          });
          result = res.ok ? { ok: true, note: `HTTP ${res.status}` } : { ok: false, error: `HTTP ${res.status}` };
        } catch (e) { result = { ok: false, error: e.cause?.code || e.message }; }
        break;
      }
      case 'macro': {
        const steps = p.steps || [];
        result = { ok: true };
        for (let i = 0; i < steps.length; i++) {
          const s = steps[i];
          if (s.action === 'wait') { await sleep(Math.min(s.ms || 0, 30000)); continue; }
          const r = await execute({ id: `${node.id}#${i}`, type: s.action, label: `${node.label} · step ${i + 1}`, params: s, enabled: true });
          if (!r.ok) { result = { ok: false, error: `step ${i + 1} (${s.action}): ${r.error}` }; break; }
        }
        break;
      }
      case 'focus': {
        const cmd = p.cmd || 'start';
        if (cmd === 'start') {
          focusStart(p.focusMin, p.breakMin, p.taskId);
          result = { ok: true, note: `Focus ${focusTimer.focusMin} / ${focusTimer.breakMin}` };
        } else if (cmd === 'pause') {
          result = focusPause()
            ? { ok: true, note: focusTimer.paused ? 'Timer paused' : 'Timer resumed' }
            : { ok: false, error: 'no timer is running' };
        } else if (cmd === 'stop') {
          result = focusStop() ? { ok: true, note: 'Timer stopped' } : { ok: false, error: 'no timer is running' };
        } else if (cmd === 'custom') {
          if (!summonFocusPrompt()) createSettings('focus', 'new-preset');
          result = { ok: true };
        } else result = { ok: false, error: `unknown focus command "${cmd}"` };
        break;
      }
      case 'bloom': {
        if (p.cmd === 'settings') { createSettings(); result = { ok: true }; }
        else if (p.cmd === 'palette') { summonPalette(); result = { ok: true }; }
        else if (p.cmd === 'tasks') { createSettings('focus', 'tasks'); result = { ok: true }; }
        else if (p.cmd === 'studio') result = await openStudio(null);
        else result = { ok: false, error: `unknown bloom command "${p.cmd}"` };
        break;
      }
      case 'convert': result = await convertFile(p); break;
      case 'folder': result = { ok: false, error: 'folders open rings, they do not execute' }; break;
      default: result = { ok: false, error: `unknown action type "${node.type}"` };
    }
  } catch (e) {
    result = { ok: false, error: e.message };
  }
  broadcast('exec-feedback', { nodeId: node.id, label: node.label, ok: result.ok, error: result.error, note: result.note });
  return result;
}

// ---- file conversion ----
// HTML -> PDF needs a layout engine, and Electron already ships one.
async function printPdf(html) {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    return await win.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
  } finally { win.destroy(); }
}

// Toast in the overlay (reuses the exec-feedback channel).
function fileToast(text, ok = true) {
  if (!overlay) return;
  uiFlags.displayOnly = true; applyOverlayState();
  overlay.webContents.send('exec-feedback', { nodeId: ok ? '__convert' : null, label: 'Convert', ok, note: text, error: ok ? undefined : text });
}

const human = n => n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const sizeOf = f => { try { const st = fs.statSync(f); return st.isFile() ? st.size : 0; } catch { return 0; } };

// Results of recent runs, newest last, so "Undo last conversion" can move them to the trash.
const undoStack = [];
const remember = outs => { undoStack.push(outs); if (undoStack.length > 10) undoStack.shift(); };
async function undoLast() {
  const outs = undoStack.pop();
  if (!outs) { fileToast('Nothing to undo', false); return { ok: false }; }
  for (const f of outs) { try { await shell.trashItem(f); } catch { /* already gone */ } }
  fileToast(`Moved ${outs.length > 1 ? outs.length + ' files' : path.basename(outs[0])} to the trash`);
  return { ok: true };
}

// A small password dialog; resolves with the text, or null if cancelled.
function askPassword() {
  return new Promise(resolve => {
    const win = new BrowserWindow({
      width: 380, height: 210, resizable: false, minimizable: false, maximizable: false, frame: false, alwaysOnTop: true,
      backgroundColor: '#0b0b0c', title: 'Bloom', skipTaskbar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
    });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    let answer = null;
    const onDone = (e, v) => { if (e.sender === win.webContents) { answer = v; win.close(); } };
    ipcMain.on('prompt-done', onDone);
    win.on('closed', () => { ipcMain.removeListener('prompt-done', onDone); resolve(answer); });
    win.loadFile('renderer/prompt.html');
  });
}

// One file or a batch, any menu entry. Studio entries open the editor instead of writing a file.
async function convertFile(p) {
  const srcs = (p.paths && p.paths.length ? p.paths : p.path ? [p.path] : []).filter(Boolean);
  if (!srcs.length || !p.op) return { ok: false, error: 'nothing to convert' };
  if (p.op === 'studio') return openStudio(srcs[0], p.arg);
  const c = cfg.convert || {};
  const opts = { printPdf, outDir: c.outDir, quality: c.quality, pdfDpi: c.pdfDpi };
  if (p.op === 'protect') {
    opts.password = await askPassword();
    if (!opts.password) return { ok: true };
  }
  const label = srcs.length > 1 ? `${srcs.length} files` : path.basename(srcs[0]);
  fileToast(`Working on ${label}…`);
  try {
    const outs = srcs.length > 1 ? await converters.runMany(srcs, p.op, p.arg, opts) : [await converters.run(srcs[0], p.op, p.arg, opts)];
    remember(outs);
    shell.showItemInFolder(outs[0]);
    fileToast(resultNote(srcs, outs));
    return { ok: true };
  } catch (e) {
    fileToast(`${label}: ${e.message}`, false);
    return { ok: false, error: e.message };
  }
}

// "Saved a.jpg in Pictures · 2.4 MB → 610 KB (75% smaller)", noting when the name was already taken.
function resultNote(srcs, outs) {
  const out = outs[0], where = path.basename(path.dirname(out));
  if (outs.length > 1) return `Saved ${outs.length} files in ${where}`;
  const st = fs.existsSync(out) && fs.statSync(out);
  if (st && st.isDirectory()) return `Saved ${path.basename(out)} (${fs.readdirSync(out).length} files)`;
  const taken = / \(\d+\)$/.test(path.basename(out, path.extname(out)));
  const a = srcs.length === 1 ? sizeOf(srcs[0]) : 0, b = sizeOf(out);
  const delta = a && b ? ` · ${human(a)} → ${human(b)}${b < a ? ` (${Math.round((1 - b / a) * 100)}% smaller)` : ''}` : '';
  return `Saved ${path.basename(out)} in ${where}${taken ? ' (name was taken)' : ''}${delta}`;
}

// ---- studio (image editor window) ----
const studios = new Map();   // webContents id -> what that window was opened with
// Reads the image a Studio window will edit. Returns the fields the window entry needs.
async function studioJob(src) {
  if (/\.pdf$/i.test(src)) {   // page editor: Studio keeps a list of source files, page 0 being the PDF itself
    const pages = await converters.pdfPageCount(src);
    return { src, kind: 'pdf', pages, sources: [{ path: src, kind: 'pdf', pages }], origSize: sizeOf(src) };
  }
  const data = await converters.studioBytes(src);
  const meta = await converters.imageMeta(src).catch(() => ({ fields: {}, gps: null }));
  return { src, ...data, meta, origSize: sizeOf(src) };
}

// src may be null: Studio then opens empty, ready for a file to be dropped or picked.
async function openStudio(src, tool) {
  let job = { src: null };
  if (src) {
    try { job = await studioJob(src); }
    catch (e) { fileToast(`${path.basename(src)}: ${e.message}`, false); return { ok: false, error: e.message }; }
  }
  const win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 880, minHeight: 560, backgroundColor: '#0b0b0c', frame: false,
    autoHideMenuBar: true, title: 'Bloom Studio', icon: windowIcon() || undefined,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  const id = win.webContents.id;
  studios.set(id, { ...job, tool });
  win.on('closed', () => { for (const x of (studios.get(id)?.sources || [])) converters.releasePdf(x.path); studios.delete(id); });
  win.loadFile('renderer/studio.html');
  return { ok: true };
}

// ---- app list ----
async function listApps() {
  const apps = [];
  if (IS_LINUX) {
    const dirs = ['/usr/share/applications', '/usr/local/share/applications', path.join(os.homedir(), '.local/share/applications')];
    for (const dir of dirs) {
      let files = [];
      try { files = fs.readdirSync(dir).filter(f => f.endsWith('.desktop')); } catch { continue; }
      for (const f of files) {
        try {
          const txt = fs.readFileSync(path.join(dir, f), 'utf8');
          if (/^NoDisplay=true/m.test(txt)) continue;
          const name = txt.match(/^Name=(.+)$/m)?.[1];
          let exec = txt.match(/^Exec=(.+)$/m)?.[1];
          if (!name || !exec) continue;
          exec = exec.replace(/%[fFuUdDnNickvm]/g, '').trim();
          apps.push({ name, command: exec });
        } catch { /* skip broken entries */ }
      }
    }
  } else {
    const roots = [
      path.join(process.env.APPDATA || '', 'Microsoft/Windows/Start Menu/Programs'),
      path.join(process.env.ProgramData || 'C:/ProgramData', 'Microsoft/Windows/Start Menu/Programs')
    ];
    const walk = (dir, depth) => {
      if (depth > 2) return;
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.name.endsWith('.lnk')) apps.push({ name: e.name.replace(/\.lnk$/, ''), command: `start "" "${full}"` });
      }
    };
    for (const r of roots) walk(r, 0);
  }
  const seen = new Set();
  return apps.filter(a => !seen.has(a.name) && seen.add(a.name)).sort((a, b) => a.name.localeCompare(b.name));
}

// ---- autostart ----
const AUTOSTART_FILE = path.join(os.homedir(), '.config', 'autostart', 'bloom.desktop');
function setAutostart(enabled) {
  if (IS_WIN) { app.setLoginItemSettings({ openAtLogin: enabled }); return true; }
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
      const exec = app.isPackaged ? `${process.execPath} --no-sandbox` : `${process.execPath} ${app.getAppPath()} --no-sandbox`;
      // NoDisplay + StartupWMClass keep Bloom a background service, not a launchable app.
      fs.writeFileSync(AUTOSTART_FILE,
        `[Desktop Entry]\nType=Application\nName=Bloom\nComment=Radial action launcher\n` +
        `Exec=${exec}\nTerminal=false\nNoDisplay=true\nStartupWMClass=bloom\n` +
        `X-GNOME-Autostart-enabled=true\n`);
    } else if (fs.existsSync(AUTOSTART_FILE)) fs.unlinkSync(AUTOSTART_FILE);
    return true;
  } catch { return false; }
}
function getAutostart() {
  if (IS_WIN) return app.getLoginItemSettings().openAtLogin;
  return fs.existsSync(AUTOSTART_FILE);
}

// ---- garden ----
// The LAN layer lives in garden.js; main only owns the wiring: persistence, the
// notification queue, and which window hears about what.
const garden = new Garden();

function gardenPersist(patchObj) {
  gardenPersistInto(cfg, patchObj);
  store.save(cfg);
}

// Merge cfg.garden rather than replacing it: garden owns id/name/public in there,
// but the object also carries preferences it knows nothing about.
function gardenPersistInto(target, patchObj) {
  const { garden: g, ...rest } = patchObj;
  Object.assign(target, rest);
  target.garden = { ...(target.garden || {}), ...g };
}

// Garden owns these keys. A renderer patch that carried them would race the live
// conversation state and silently drop messages that landed mid-edit.
const GARDEN_KEYS = ['garden', 'gardenSchema', 'gardenPeople', 'gardenChats', 'gardenUnread', 'gardenInbox', 'gardenOutbox'];
function stripGardenKeys(partial) {
  if (!partial || typeof partial !== 'object') return partial;
  let copy = null;
  for (const k of GARDEN_KEYS) {
    if (k in partial) { copy = copy || { ...partial }; delete copy[k]; }
  }
  return copy || partial;
}
// store.patch() hands back a brand-new cfg object, so garden's live state has to be
// written back onto it or the next save would persist a stale snapshot.
function reattachGarden() {
  gardenPersistInto(cfg, garden.snapshot());
}

function initGarden() {
  garden.start(cfg, {
    persist: gardenPersist,
    readTasks: () => cfg.tasks || []
  });
  garden.on('peers', peers => broadcast('garden-peers', peers));
  garden.on('data', d => broadcast('garden-data', d));
  garden.on('notify', n => pushNotif(n));
}

// ---- notifications ----
// One queue, owned by main, so the bud (which shows the pulse) and the overlay
// (which shows the cards) can never disagree about what is still unseen. Nothing
// is marked seen until the user actually rests the cursor on the bud and reads it.
const NOTIF_CAP = 20;
let notifs = [];
let peeking = false;

function notifState() {
  return { count: notifs.length, peeking };
}

function pushNotifState() {
  const s = notifState();
  budWin?.webContents.send('notif-state', s);
  overlay?.webContents.send('notif-state', s);
}

function pushNotif(n) {
  // Do not disturb silences the interruption, not the message: it still lands in
  // the conversation and still counts as unread, it just never surfaces itself.
  if (cfg.notifications?.dnd) return;
  // Reading the thread in Settings is already an acknowledgement — don't stack a
  // toast on top of the conversation the user is looking at.
  if (settingsFocusedOn(n.peerId)) return;

  notifs.push(n);
  if (notifs.length > NOTIF_CAP) notifs = notifs.slice(-NOTIF_CAP);

  if (!uiFlags.ringOpen && !uiFlags.uiActive) { uiFlags.displayOnly = true; applyOverlayState(); }
  overlay?.webContents.send('notif-push', { notif: n, peeking });
  pushNotifState();
}

function settingsFocusedOn(peerId) {
  if (!settingsWin || settingsWin.isDestroyed() || !settingsWin.isVisible() || !settingsWin.isFocused()) return false;
  return gardenViewing.tab === 'garden' && gardenViewing.peerId === peerId;
}
// Settings reports which conversation is on screen so notifications for it stay quiet.
const gardenViewing = { tab: null, peerId: null };

const PEEK_MAX_MS = 45000;
let peekCapTimer = null;

function setPeek(on) {
  on = !!on;
  if (on === peeking) return;
  peeking = on;
  clearTimeout(peekCapTimer); peekCapTimer = null;
  if (on) {
    if (!notifs.length) { peeking = false; return; }
    // Nothing should hold a peek open this long. If some path ever loses its
    // mouseleave, close it rather than leave the overlay taking clicks; the
    // notifications stay unread, so nothing is lost by being cautious.
    peekCapTimer = setTimeout(() => { peekCapTimer = null; endPeek(); }, PEEK_MAX_MS);
    if (!uiFlags.ringOpen && !uiFlags.uiActive) uiFlags.displayOnly = true;
    overlay?.webContents.send('notif-peek', { on: true, list: notifs });
  } else {
    overlay?.webContents.send('notif-peek', { on: false, list: [] });
  }
  applyOverlayState();     // interactivity follows the peek, both ways
  pushNotifState();
}

// The peek is held open by two independent surfaces — the bud and the cards
// themselves — because the cursor has to cross the gap between them. Closing waits
// out a short grace so that trip never reads as "left".
const peekHold = { bud: false, cards: false };
let peekOffTimer = null;

function setPeekSource(src, on, keep) {
  peekHold[src] = !!on;
  if (peekHold.bud || peekHold.cards) {
    clearTimeout(peekOffTimer); peekOffTimer = null;
    setPeek(true);
    return;
  }
  // keep: the peek is being closed by a press or a drag, not by the user finishing
  // with it. Take the cards away but leave the notifications — and the pulse — alone.
  if (keep) {
    clearTimeout(peekOffTimer); peekOffTimer = null;
    setPeek(false);
    return;
  }
  if (peekOffTimer) return;
  peekOffTimer = setTimeout(() => {
    peekOffTimer = null;
    if (peekHold.bud || peekHold.cards) return;
    const wasOpen = peeking;
    setPeek(false);
    if (wasOpen) markNotifsSeen();   // read and dismissed, in one gesture
  }, 340);
}

// The ring taking over the screen must not count as reading anything, so this
// closes the peek but leaves the queue — and the pulse — intact.
function abortPeek() {
  if (!peeking && !peekOffTimer) return;
  endPeek();
}

// A completed read: the peek was open, and the cursor left it. Only this clears the
// pulse — a drag, a click, or a cursor that merely passed over the bud does not.
function markNotifsSeen() {
  if (!notifs.length) return;
  notifs = [];
  endPeek();
}

function dropNotif(id) {
  const before = notifs.length;
  notifs = notifs.filter(n => n.id !== id);
  if (notifs.length === before) return;
  if (!notifs.length) { endPeek(); return; }
  overlay?.webContents.send('notif-peek', { on: peeking, list: notifs });
  pushNotifState();
}

// Emptying the queue has to close the peek too. Leaving `peeking` set would keep a
// fullscreen, now-cardless overlay taking clicks — every press anywhere on screen
// would vanish into it — so every path that drains the queue funnels through here.
function endPeek() {
  clearTimeout(peekOffTimer); peekOffTimer = null;
  clearTimeout(peekCapTimer); peekCapTimer = null;
  peekHold.bud = peekHold.cards = false;
  peeking = false;
  overlay?.webContents.send('notif-peek', { on: false, list: [] });
  applyOverlayState();
  pushNotifState();
}

// ---- ipc ----
function wireIPC() {
  ipcMain.handle('get-config', () => cfg);
  // ---- garden ipc ----
  // Every mutation goes through garden so there is exactly one writer for chat state.
  ipcMain.handle('garden-data', () => garden.data());
  ipcMain.handle('garden-send-message', (_e, { peerId, text }) => garden.sendMessage(peerId, text));
  ipcMain.handle('garden-send-task', (_e, { peerId, task }) => garden.sendTask(peerId, task || {}));
  ipcMain.handle('garden-request-matrix', (_e, { peerId }) => garden.requestMatrix(peerId));
  ipcMain.handle('garden-answer-task', async (_e, { inboxId, accepted, q }) => {
    const r = await garden.answerTask(inboxId, accepted, q);
    if (r.ok && accepted) {
      // Land the task in the local matrix here rather than in the renderer, so an
      // accept sticks even if Settings is closed the moment after the click.
      const list = Array.isArray(cfg.tasks) ? cfg.tasks.slice() : [];
      const id = 'gd-' + Math.random().toString(36).slice(2, 9);
      list.push({
        id, text: r.item.title, desc: r.item.desc || '', q: q || r.item.preferredQ,
        done: false, created: Date.now(),
        fromId: r.item.fromId, fromName: r.item.fromName   // who to tell when it is done
      });
      cfg = store.patch({ tasks: list });
      reattachGarden();
      broadcast('config-changed', cfg);
    }
    return r;
  });
  ipcMain.handle('garden-mark-read', (_e, { peerId }) => garden.markRead(peerId));
  ipcMain.handle('garden-report-done', (_e, { peerId, title }) => garden.reportDone(peerId, title));
  ipcMain.handle('garden-ack-key', (_e, { peerId }) => garden.ackKey(peerId));
  ipcMain.handle('garden-clear-chat', (_e, { peerId }) => garden.clearChat(peerId));
  ipcMain.handle('garden-forget-peer', (_e, { peerId }) => garden.forgetPeer(peerId));
  ipcMain.handle('garden-set-name', (_e, name) => { garden.setName(name); return garden.identity(); });
  ipcMain.handle('garden-set-public', (_e, pub) => { garden.setPublic(pub); return garden.identity(); });
  ipcMain.handle('garden-set-avatar', (_e, a) => { garden.setAvatar(a); return garden.identity(); });
  ipcMain.handle('garden-avatars', () => AVATARS);
  ipcMain.on('garden-viewing', (_e, v) => {
    gardenViewing.tab = v?.tab || null;
    gardenViewing.peerId = v?.peerId || null;
  });

  // ---- notification ipc ----
  ipcMain.handle('notif-list', () => ({ list: notifs, ...notifState() }));
  ipcMain.on('notif-open', (_e, { id, peerId }) => {
    dropNotif(id);
    // Settings is about to cover the cursor, so no mouseleave will ever arrive to
    // close the peek. End it here, keeping whatever is still unread — and its pulse.
    endPeek();
    createSettings('garden', 'garden-peer:' + peerId);
  });
  ipcMain.on('notif-dismiss', (_e, { id }) => dropNotif(id));
  ipcMain.on('notif-seen', () => markNotifsSeen());
  ipcMain.on('notif-hover', (_e, on) => setPeekSource('cards', !!on));

  ipcMain.handle('patch-config', (_e, partial) => {
    partial = stripGardenKeys(partial);
    if (partial && partial.__reset) {
      cfg = store.defaults();
      cfg.seenOnboarding = true;
      store.save(cfg);
      garden.hydrate(cfg);   // a reset clears conversations too, and mints a new identity
    } else {
      const hadHotkeys = JSON.stringify([cfg.hotkeys, cfg.quickfire]);
      const hadSize = cfg.bud.size;
      const hadRoot = cfg.root;
      cfg = store.patch(partial);
      // A profile switch swaps the whole tree, so re-check every binding against it.
      const rootSwapped = cfg.root !== hadRoot && partial && partial.root;
      if (rootSwapped) pruneQuickfire();
      if (rootSwapped || JSON.stringify([cfg.hotkeys, cfg.quickfire]) !== hadHotkeys) registerShortcuts();
      if (cfg.bud.size !== hadSize && budWin) {
        const c = budCenter();
        placeBud(c.x, c.y); // resize the window around the same center
      }
      reattachGarden();   // store.patch() returned a fresh object; put garden's live state back on it
      // Switching it on should clear whatever is already glowing, or the pulse
      // outlives the decision that was meant to stop it.
      if (cfg.notifications?.dnd) { notifs = []; endPeek(); }
      garden.setDnd(cfg.notifications?.dnd === true);
    }
    broadcast('config-changed', cfg);
    return cfg;
  });

  ipcMain.handle('save-tree', (_e, root) => {
    if (root && root.id === 'root') {
      cfg.root = root;
      // A deleted action must not leave a pin or a global shortcut pointing at it.
      cfg.pinnedIds = (cfg.pinnedIds || []).filter(id => store.findNode(cfg.root, id));
      if (pruneQuickfire()) registerShortcuts();
      store.save(cfg);
      broadcast('config-changed', cfg);
    }
    return cfg;
  });

  ipcMain.handle('execute', (_e, node) => execute(node));
  ipcMain.handle('list-apps', () => listApps());
  ipcMain.handle('studio-load', e => {
    const j = studios.get(e.sender.id);
    if (j && !j.src) return { empty: true };
    if (j && j.kind === 'pdf') return { kind: 'pdf', name: path.basename(j.src), ext: 'pdf', origSize: j.origSize, pages: j.pages, tool: j.tool };
    return j && { name: path.basename(j.src), ext: path.extname(j.src).slice(1).toLowerCase(), bytes: j.bytes, mime: j.mime, origSize: j.origSize, tool: j.tool, meta: j.meta };
  });
  ipcMain.handle('studio-save', (e, o) => {
    const j = studios.get(e.sender.id);
    if (!j) return { ok: false, error: 'window is no longer linked to a file' };
    try {
      const dir = converters.outDirFor(j.src, cfg.convert || {});
      const out = converters.uniquePath(dir, `${path.basename(j.src, path.extname(j.src))}-${o.edited ? 'edited' : 'compressed'}`, o.ext);
      fs.writeFileSync(out, Buffer.from(o.bytes));
      remember([out]);
      shell.showItemInFolder(out);
      return { ok: true, note: resultNote([j.src], [out]) };
    } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('studio-op', async (e, op) => {
    const j = studios.get(e.sender.id);
    if (!j || !['strip-gps', 'strip-meta'].includes(op)) return { ok: false, error: 'not available' };
    try {
      const out = await converters.run(j.src, op, undefined, { outDir: (cfg.convert || {}).outDir });
      remember([out]);
      shell.showItemInFolder(out);
      return { ok: true, note: resultNote([j.src], [out]) };
    } catch (err) { return { ok: false, error: err.message }; }
  });
  // Studio's own "Open…" and drop target: swap the file behind this window, then it reloads itself.
  ipcMain.handle('studio-open', async (e, picked) => {
    const j = studios.get(e.sender.id), win = BrowserWindow.fromWebContents(e.sender);
    if (!j) return { ok: false };
    let file = picked;
    if (!file) {
      const r = await dialog.showOpenDialog(win, { title: 'Open an image or PDF', properties: ['openFile'],
        filters: [{ name: 'Images and PDFs', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'svg', 'ico', 'heic', 'heif', 'tif', 'tiff', 'pdf'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: false };
      file = r.filePaths[0];
    }
    if (!/\.pdf$/i.test(file) && !converters.menuFor(file).some(n => n.op === 'bgremove')) return { ok: false, error: 'Studio opens images and PDFs' };
    try { for (const x of (j.sources || [])) converters.releasePdf(x.path); studios.set(e.sender.id, { ...(await studioJob(file)), tool: j.tool }); return { ok: true }; }
    catch (err) { return { ok: false, error: err.message }; }
  });
  // ---- Studio page editor ----
  ipcMain.handle('pdf-thumb', (e, o) => {
    const s = studios.get(e.sender.id)?.sources?.[o.src];
    return s && Number.isInteger(o.index) ? converters.pageThumb(s.path, s.kind, o.index, Math.min(900, Math.max(120, o.width | 0))) : null;
  });
  // Adds files as new page sources. Used by both the picker and drops onto the page grid.
  async function addSources(j, files) {
    const added = [], errors = [];
    for (const f of files) {
      try {
        const isPdf = /\.pdf$/i.test(f);
        if (!isPdf && !converters.menuFor(f).some(n => n.op === 'bgremove')) throw new Error('not a PDF or image');
        const pages = isPdf ? await converters.pdfPageCount(f) : 1;
        j.sources.push({ path: f, kind: isPdf ? 'pdf' : 'image', pages });
        added.push({ src: j.sources.length - 1, name: path.basename(f), pages });
      } catch (err) { errors.push(`${path.basename(f)}: ${err.message}`); }
    }
    return { added, errors };
  }
  ipcMain.handle('pdf-add', async e => {
    const j = studios.get(e.sender.id), win = BrowserWindow.fromWebContents(e.sender);
    if (!j || !j.sources) return { added: [], errors: [] };
    // "All files" is listed too: some pickers match extensions case-sensitively and would grey out IMG_01.JPG.
    const r = await dialog.showOpenDialog(win, { title: 'Add pages from…', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDFs and images', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp', 'heic', 'tif', 'tiff', 'PDF', 'PNG', 'JPG', 'JPEG', 'WEBP'] }, { name: 'All files', extensions: ['*'] }] });
    return addSources(j, r.canceled ? [] : r.filePaths);
  });
  ipcMain.handle('pdf-add-files', (e, files) => {
    const j = studios.get(e.sender.id);
    return j && j.sources && Array.isArray(files) ? addSources(j, files.filter(f => typeof f === 'string').slice(0, 50)) : { added: [], errors: [] };
  });
  ipcMain.handle('pdf-save', async (e, o) => {
    const j = studios.get(e.sender.id);
    if (!j || !j.sources) return { ok: false, error: 'window is no longer linked to a file' };
    const pages = Array.isArray(o.pages) ? o.pages : [];
    const valid = pages.length && pages.every(p => { const s = j.sources[p.src]; return s && Number.isInteger(p.idx) && p.idx >= 0 && p.idx < s.pages && Number.isInteger(p.rot) && p.rot % 90 === 0; });
    if (!valid) return { ok: false, error: pages.length ? 'invalid page list' : 'no pages left to save' };
    try {
      const buf = await converters.buildPdf(pages, j.sources);
      const dir = converters.outDirFor(j.src, cfg.convert || {});
      const out = converters.uniquePath(dir, `${path.basename(j.src, path.extname(j.src))}-${o.part ? 'pages' : 'edited'}`, 'pdf');
      fs.writeFileSync(out, buf);
      remember([out]);
      shell.showItemInFolder(out);
      return { ok: true, note: resultNote([j.src], [out]) };
    } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('convert-undo', () => undoLast());
  ipcMain.handle('open-settings', (_e, tab, cmd) => createSettings(tab, cmd));
  ipcMain.handle('quit', () => app.quit());
  ipcMain.handle('get-version', () => app.getVersion());
  ipcMain.handle('set-autostart', (_e, v) => setAutostart(!!v));
  ipcMain.handle('get-autostart', () => getAutostart());
  ipcMain.handle('relaunch-onboarding', () => {
    cfg.seenOnboarding = false;
    store.save(cfg);
    broadcast('config-changed', cfg);
    createOnboardWin();
  });
  ipcMain.on('onboarding-done', () => finishOnboarding());

  // Custom window controls for the frameless settings window.
  ipcMain.on('win-min', e => BrowserWindow.fromWebContents(e.sender)?.minimize());
  ipcMain.on('win-max', e => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return;
    w.isMaximized() ? w.unmaximize() : w.maximize();
  });
  ipcMain.on('win-close', e => BrowserWindow.fromWebContents(e.sender)?.close());

  ipcMain.handle('capture', async () => {
    try {
      const disp = screen.getDisplayNearestPoint(budCenter());
      const { width, height } = disp.size;
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(width / 2), height: Math.round(height / 2) }
      });
      const src = sources.find(s => String(s.display_id) === String(disp.id)) || sources[0];
      if (!src) return null;
      const u = ovBounds || unionBounds();
      // Rect of this display inside the overlay's union coordinate space.
      return {
        dataURL: src.thumbnail.toDataURL(),
        rect: { x: disp.bounds.x - u.x, y: disp.bounds.y - u.y, width: disp.bounds.width, height: disp.bounds.height }
      };
    } catch { return null; }
  });

  ipcMain.handle('export-config', async () => {
    const r = await dialog.showSaveDialog(settingsWin || undefined, {
      title: 'Export Bloom configuration',
      defaultPath: path.join(os.homedir(), 'bloom-config.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, error: 'cancelled' };
    try { fs.writeFileSync(r.filePath, JSON.stringify(cfg, null, 2)); return { ok: true, path: r.filePath }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('import-config', async () => {
    const r = await dialog.showOpenDialog(settingsWin || undefined, {
      title: 'Import Bloom configuration',
      filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile']
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, error: 'cancelled' };
    try {
      const incoming = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
      if (!incoming || !incoming.root) return { ok: false, error: 'not a Bloom config (missing root)' };
      cfg = store.merge(store.defaults(), incoming);
      store.save(cfg);
      registerShortcuts();
      broadcast('config-changed', cfg);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // Overlay → main: what the overlay needs from the OS right now.
  let ringConfirmed = false;
  ipcMain.on('ui-state', (_e, s) => {
    uiFlags.ringOpen = !!s.ringOpen;
    uiFlags.uiActive = !!s.uiActive;
    uiFlags.displayOnly = !!s.displayOnly;
    if (s.ringOpen) abortPeek();
    if (s.ringOpen && !ringConfirmed) {
      ringConfirmed = true;
      setTimeout(() => { if (ringConfirmed) concealBud(); }, 60); // after the overlay paints its bud
    } else if (!s.ringOpen && ringConfirmed) {
      ringConfirmed = false;
      endGhost();
      if (!cfg.bud.hidden) revealBud();
    }
    if (!uiFlags.ringOpen) endGhost();
    applyOverlayState();
  });

  // Bud window → main: semantic input events.
  ipcMain.on('bud-cmd', (_e, m) => {
    switch (m.cmd) {
      case 'open-ring': summonRing(); break;
      case 'pop': overlay?.webContents.send('pop-ring'); break;
      case 'dictate-toggle': toggleDictation(); break;
      case 'dictate-stop': stopDictation(); break;
      case 'speak': speakSelection(); break;
      case 'speak-stop': stopSpeaking(); break;

      case 'ctx': {
        uiFlags.uiActive = true; applyOverlayState();
        overlay?.webContents.send('show-ctx');
        break;
      }
      case 'wheel': {
        if (cfg.behavior.scrollCycle === false) break;
        if (!uiFlags.ringOpen && !uiFlags.uiActive) { uiFlags.displayOnly = true; applyOverlayState(); }
        overlay?.webContents.send('chip-wheel', { dir: m.dir });
        break;
      }
      case 'chip-run': overlay?.webContents.send('chip-run'); break;
      case 'focus-hover': {
        if (focusTimer.phase === 'idle') break;
        if (m.on && !uiFlags.ringOpen && !uiFlags.uiActive) { uiFlags.displayOnly = true; applyOverlayState(); }
        overlay?.webContents.send('focus-tip', { on: !!m.on, ...focusSnapshot() });
        break;
      }
      // The bud only asks to peek once the cursor has genuinely settled on it;
      // a drag or a tap never gets here, so neither can consume a notification.
      case 'notif-peek': setPeekSource('bud', m.on, m.keep); break;
      case 'notif-seen': markNotifsSeen(); break;
      case 'key': overlay?.webContents.send('bud-key', { key: m.key, shift: !!m.shift }); break;
      case 'drag': placeBud(m.cx, m.cy); break;
      case 'drag-end': {
        let { cx, cy } = m;
        if (cfg.behavior.edgeSnap !== false) {
          const d = screen.getDisplayNearestPoint({ x: Math.round(cx), y: Math.round(cy) });
          const margin = 16 + cfg.bud.size / 2, snap = 34;
          if (cx - d.bounds.x < snap + cfg.bud.size / 2) cx = d.bounds.x + margin;
          else if (d.bounds.x + d.bounds.width - cx < snap + cfg.bud.size / 2) cx = d.bounds.x + d.bounds.width - margin;
          if (cy - d.bounds.y < snap + cfg.bud.size / 2) cy = d.bounds.y + margin;
          else if (d.bounds.y + d.bounds.height - cy < snap + cfg.bud.size / 2) cy = d.bounds.y + d.bounds.height - margin;
        }
        placeBud(cx, cy);
        persistBud();
        break;
      }
      case 'drop': {
        const paths = (m.paths || [m.path]).filter(Boolean);
        if (paths.length) summonFileRing(paths);
        break;
      }
      // A file is hovering over the bud: bloom the convert targets so it can be dropped on one.
      case 'drag-hover': {
        const mimes = m.mimes || [m.mime];
        const menu = mimes.length > 1 ? converters.menuForMany(mimes) : converters.menuFor(mimes[0]);
        if (menu.length && !uiFlags.ringOpen) summonConvertRing(menu);
        break;
      }
    }
  });

  // Hidden voice window → main. State/level animate the orb; result gets injected.
  ipcMain.on('voice-event', (_e, ev) => {
    switch (ev.type) {
      case 'level': if (voiceState === 'listening') setVoiceState('listening', ev.value); break;
      case 'listening': setVoiceState('listening'); break;    // mic actually live
      case 'result': injectText(ev.text); break;
      case 'error':
        setVoiceState('idle');
        voiceToast(ev.message || 'Voice error', false);
        break;
    }
  });

  // Transcribe 16kHz mono Float32 PCM → text, via the Whisper pipeline.
  ipcMain.handle('transcribe', async (_e, pcm) => {
    try {
      const model = await getWhisper();
      const audio = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm);
      // chunk_length_s enables long-form transcription — without it Whisper only
      // sees the first 30s and returns empty text for longer clips.
      const out = await model(audio, { language: cfg.voice.language || 'en', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
      return { text: (out?.text || '').trim() };
    } catch (e) {
      return { error: e.message || String(e) };
    }
  });

  // Updates: check / download / install, plus current version for the About page.
  ipcMain.handle('focus-get', () => focusSnapshot());
  ipcMain.handle('pick-sound', async () => {
    const r = await dialog.showOpenDialog(settingsWin || undefined, {
      title: 'Choose a sound',
      properties: ['openFile'],
      filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'] }]
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.on('preview-sound', (_e, o) => overlay?.webContents.send('play-sound', o));
  ipcMain.handle('focus-start', (_e, o) => { focusStart(o?.focusMin, o?.breakMin, o?.taskId); return focusSnapshot(); });
  ipcMain.handle('focus-pause', () => { focusPause(); return focusSnapshot(); });
  ipcMain.handle('focus-stop', () => { focusStop(); return focusSnapshot(); });

  ipcMain.handle('get-templates', () => store.templateList());
  ipcMain.handle('apply-template', (_e, o) => {
    const key = o && o.key;
    const chosen = store.templateList().find(t => t.key === key);
    const tpl = store.buildTemplate(key);
    if (!tpl || !chosen) return cfg;
    // Every template is written into Profiles, so the two not chosen stay one click away.
    // A name that already exists is someone's edited copy — never clobber it with the pristine one.
    const saved = { ...(cfg.profiles?.saved || {}) };
    // Park the live setup under its own name first, or applying a template from a
    // re-run of onboarding would drop whatever they had built.
    if (cfg.profiles?.active) saved[cfg.profiles.active] = { root: cfg.root, pinnedIds: cfg.pinnedIds || [] };
    for (const t of store.templateList()) {
      if (saved[t.label]) continue;
      const b = store.buildTemplate(t.key);
      saved[t.label] = { root: b.root, pinnedIds: b.pinnedIds };
    }
    const live = saved[chosen.label] || tpl;      // prefer their edited copy over a fresh template
    // appearance is deliberately absent: the accent is one global setting, so a
    // profile switch never repaints the app out from under you.
    Object.assign(cfg, {
      profiles: { active: chosen.label, saved },
      root: live.root, pinnedIds: live.pinnedIds || []
    });
    store.save(cfg);
    broadcast('config-changed', cfg);
    return cfg;
  });

  // Notes for a version that is already installed. electron-updater only reports on
  // versions newer than yours, so being up to date otherwise means seeing nothing at all.
  ipcMain.handle('release-notes', async (_e, version) => {
    const { owner, repo } = RELEASE_REPO;
    const v = String(version || app.getVersion()).replace(/^v/, '');
    const urls = [
      `https://api.github.com/repos/${owner}/${repo}/releases/tags/v${v}`,
      `https://api.github.com/repos/${owner}/${repo}/releases/tags/${v}`
    ];
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'Bloom' },
          signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) continue;
        const j = await res.json();
        if (j && j.body && j.body.trim()) {
          return { version: (j.tag_name || v).replace(/^v/, ''), notes: j.body, date: j.published_at || null };
        }
      } catch { /* offline or rate-limited — fall through */ }
    }
    // Fallback to local RELEASE_NOTES.md if GitHub API body is empty, offline, or rate-limited
    try {
      const fs = require('fs');
      const path = require('path');
      const localPath = path.join(__dirname, 'RELEASE_NOTES.md');
      if (fs.existsSync(localPath)) {
        const notes = fs.readFileSync(localPath, 'utf8');
        return { version: v, notes, date: null };
      }
    } catch { /* ignore */ }
    return null;
  });

  ipcMain.handle('update-check', () => checkForUpdates(false));
  ipcMain.handle('update-download', async () => {
    const up = getUpdater(); if (!up) return;
    applyUpdateChannel(up);
    try { await up.downloadUpdate(); }
    catch (e) { broadcast('update-status', { event: 'error', info: { message: String(e?.message || e) } }); }
  });
  ipcMain.on('update-install', () => { const up = getUpdater(); if (up) up.quitAndInstall(); });

  // Voices for the Settings read-aloud picker.
  ipcMain.handle('list-voices', () => listVoices().catch(() => []));
  // Speak a short sample when the user picks a voice in Settings.
  ipcMain.on('preview-voice', (_e, voice) => { osSpeak('Hi — this is how I sound.', cfg.voice.ttsRate || 1, voice); });

  ipcMain.on('tray-icon', (_e, dataURL) => {
    lastTrayIcon = dataURL;
    try { createTray(dataURL); } catch { /* tray unavailable in some sandboxes */ }
    // Only needed when the packaged mark is missing — otherwise the windows already have it.
    if (appIcon()) return;
    try {
      const img = nativeImage.createFromDataURL(dataURL);
      for (const w of [settingsWin, onboardWin]) if (w && !w.isDestroyed()) w.setIcon(img);
    } catch { /* setIcon is a no-op on some platforms */ }
  });
}

function summonFileRing(paths) {
  if (!overlay) return;
  const menu = paths.length > 1 ? converters.menuForMany(paths) : converters.menuFor(paths[0]);
  uiFlags.ringOpen = true;
  applyOverlayState();
  const c = budCenter();
  overlay.webContents.send('summon-ring', {
    budLocal: { x: c.x - ovBounds.x, y: c.y - ovBounds.y },
    filePaths: paths,
    menu
  });
}

// Mid-drag the path is still hidden from us, so the ring waits and the overlay reads the file on drop.
function summonConvertRing(menu) {
  if (!overlay) return;
  uiFlags.ringOpen = true;
  applyOverlayState();
  const c = budCenter();
  overlay.webContents.send('summon-ring', { budLocal: { x: c.x - ovBounds.x, y: c.y - ovBounds.y }, menu, dropMode: true });
}

// ---- boot ----
// Electron's single-instance lock creates a socket/lock file in the app's userData
// directory. On Linux, a crash or unclean shutdown can leave a stale lock behind,
// preventing the app from relaunching until the next reboot clears the socket.
// We clean up stale locks by checking whether the "other instance" is actually alive.
function clearStaleLock() {
  // Electron stores lock files under the userData path. On Linux, the lock is a
  // symlink (SingletonLock) whose target encodes the PID of the holder. If that
  // process is dead, the lock is stale and safe to remove.
  try {
    const userDataPath = app.getPath('userData');
    const lockFile = path.join(userDataPath, 'SingletonLock');
    if (!fs.existsSync(lockFile)) return false;
    const target = fs.readlinkSync(lockFile); // e.g. "hostname-12345"
    const pidMatch = target.match(/-(\d+)$/);
    if (!pidMatch) return false;
    const pid = parseInt(pidMatch[1], 10);
    // Check if the process is still alive. kill(pid, 0) throws if the process
    // doesn't exist; it does nothing if it does.
    try { process.kill(pid, 0); return false; } // process is alive — lock is valid
    catch { /* process is dead — lock is stale */ }
    // Remove stale lock files so requestSingleInstanceLock() succeeds.
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      const f = path.join(userDataPath, name);
      try { fs.unlinkSync(f); } catch { /* already gone or dir — fine */ }
    }
    // Also check for scoped_dir* subdirectories with singleton files
    try {
      for (const entry of fs.readdirSync(userDataPath)) {
        if (!entry.startsWith('scoped_dir')) continue;
        const scopedDir = path.join(userDataPath, entry);
        for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
          try { fs.unlinkSync(path.join(scopedDir, name)); } catch { /* fine */ }
        }
      }
    } catch { /* best effort */ }
    return true; // we cleaned up
  } catch { return false; }
}

let gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Before giving up, check whether the lock is stale (holder process is dead).
  if (clearStaleLock()) {
    gotLock = app.requestSingleInstanceLock();
  }
  if (!gotLock) {
    app.quit();
  }
}

if (gotLock) {
  app.on('second-instance', () => summonRing());

  app.whenReady().then(async () => {
    cfg = store.load();
    // Start with no dock icon (macOS); updateDock() reveals it while a real window is open.
    if (process.platform === 'darwin') app.dock?.hide();
    // First run only: default launch-at-login on; afterwards the user's Settings toggle wins.
    if (!cfg.autostartDefaulted) {
      cfg.autostartDefaulted = true;
      setAutostart(true);
      store.save(cfg);
    }
    initGarden();
    garden.setDnd(cfg.notifications?.dnd === true);
    wireIPC();
    registerShortcuts();
    // Let the hidden voice window use the microphone without prompting.
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media' || perm === 'audioCapture'));
    session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media' || perm === 'audioCapture');
    // X11 transparency needs a beat after ready before creating windows
    if (IS_LINUX) await sleep(300);
    createOverlay();
    createBudWin();
    createVoiceWin();
    if (!cfg.seenOnboarding) createOnboardWin();
    try { createTray(blankIcon()); } catch { /* no tray in this environment */ }
    if (store.recoveredFrom) {
      setTimeout(() => {
        uiFlags.displayOnly = true; applyOverlayState();
        overlay?.webContents.send('exec-feedback', {
          nodeId: null, label: 'Config', ok: true,
          note: `Restored from backup (${store.recoveredFrom}) after an unclean shutdown`
        });
      }, 2500);
    }
    // Quietly check for updates a few seconds after launch.
    if (cfg.updates?.autoCheck !== false) setTimeout(() => checkForUpdates(true), 4000);
  });

  // Tell the network we're leaving instead of letting peers time us out, and flush
  // any debounced chat writes before the process goes.
  app.on('before-quit', () => {
    isQuitting = true;
    garden.stop();
  });
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    // Explicitly release the single-instance lock so the lock file is cleaned up.
    // Without this, a stale lock can prevent relaunch on Linux until reboot.
    app.releaseSingleInstanceLock();
  });
  app.on('window-all-closed', () => { if (!isQuitting) app.quit(); });
}
