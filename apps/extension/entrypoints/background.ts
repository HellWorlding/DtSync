import { createExtensionClient } from '../src/auth';
import { readConfig } from '../src/config';
import { MENU_ID, registerMenus, sendSelection, showResult } from '../src/selection';
import {
  actOnReminder, OCCURRENCE_ALARM_PREFIX, parseOccurrenceKey, reconcile, SYNC_ALARM, SYNC_MESSAGE, SYNC_PERIOD_MINUTES,
  type DeliveryDeps,
} from '../src/reminders/delivery';

const remindersEnabled = import.meta.env.VITE_REMINDERS_ENABLED === 'true';

function reminderDeps(): DeliveryDeps | null {
  const config = readConfig();
  if (!config) return null;
  return {
    client: createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local, { autoRefreshToken: false }),
    area: chrome.storage.local,
    now: () => Date.now(),
    chrome: {
      alarms: chrome.alarms,
      notifications: {
        create: (id, options) => chrome.notifications.create(id, options),
        clear: id => chrome.notifications.clear(id),
        getPermissionLevel: () => chrome.notifications.getPermissionLevel(),
      },
      windows: {
        create: options => chrome.windows.create(options),
        remove: id => chrome.windows.remove(id),
      },
      windowUrl: (occurrenceId, seq) => chrome.runtime.getURL(`/reminder.html?occurrence=${encodeURIComponent(occurrenceId)}&seq=${seq}`),
      iconUrl: chrome.runtime.getURL('/icon-128.png'),
    },
  };
}

function syncReminders() {
  const deps = reminderDeps();
  return deps ? reconcile(deps) : Promise.resolve('signed-out' as const);
}

export default defineBackground(() => {
  // 리스너는 작업자가 깨어날 때마다 최상위에서 다시 붙인다. 메뉴 등록은 설치·업데이트 때만 한다.
  chrome.runtime.onInstalled.addListener(() => { void registerMenus(chrome.contextMenus); });

  chrome.contextMenus.onClicked.addListener(info => {
    if (info.menuItemId !== MENU_ID) return;
    void (async () => {
      const config = readConfig();
      const result = config
        ? await sendSelection({
          // 작업자는 짧게 살아 있으므로 자동 새로 고침 타이머를 두지 않는다. 만료는 보낼 때 새로 고친다.
          client: createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local, { autoRefreshToken: false }),
          area: chrome.storage.local,
          selectionText: info.selectionText,
        })
        : { ok: false as const, reason: 'send' as const, message: '빌드 설정이 없습니다.' };
      await showResult(result, chrome.action, chrome.storage.local);
    })();
  });

  if (!remindersEnabled) return;

  // 알람: 화면에 띄우고 닫는 일은 이 작업자만 한다. 팝업·알람 창은 동작한 뒤 동기화만 요청한다.
  const startSync = () => {
    void chrome.alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_PERIOD_MINUTES });
    void syncReminders();
  };
  // Chrome을 완전히 껐다 켜면 놓친 알람을 이때 띄운다.
  chrome.runtime.onStartup.addListener(startSync);
  chrome.runtime.onInstalled.addListener(startSync);
  // 절전에서 깨어나면 밀린 알람이 한꺼번에 울린다. 서버가 알람마다 최신 미완료 한 건만 남긴다.
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === SYNC_ALARM || alarm.name.startsWith(OCCURRENCE_ALARM_PREFIX)) void syncReminders();
  });
  // 연결이 돌아오면 바로 다시 묻는다.
  self.addEventListener('online', () => { void syncReminders(); });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== SYNC_MESSAGE) return false;
    syncReminders().then(result => sendResponse(result), () => sendResponse('offline'));
    return true;
  });

  chrome.notifications.onButtonClicked.addListener((id, buttonIndex) => {
    const key = parseOccurrenceKey(id);
    const deps = reminderDeps();
    if (!key || !deps) return;
    void actOnReminder({ ...deps, requestSync: () => reconcile(deps) }, key.occurrenceId, key.seq, buttonIndex === 0 ? 'done' : 'snooze');
  });
  // 알림 본문을 누르면 같은 건을 창으로 연다. 처리는 창이나 확장 팝업에서 한다.
  chrome.notifications.onClicked.addListener(id => {
    const key = parseOccurrenceKey(id);
    if (!key) return;
    void chrome.windows.create({
      url: chrome.runtime.getURL(`/reminder.html?occurrence=${encodeURIComponent(key.occurrenceId)}&seq=${key.seq}`),
      type: 'popup', width: 380, height: 280, focused: true,
    });
  });
});
