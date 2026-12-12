import { createExtensionClient } from '../src/auth';
import { readConfig } from '../src/config';
import { MENU_ID, registerMenus, sendSelection, showResult } from '../src/selection';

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
});
