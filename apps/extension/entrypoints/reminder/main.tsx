import React from 'react';
import { createRoot } from 'react-dom/client';
import { ReminderWindow } from './App';
import { createExtensionClient } from '../../src/auth';
import { readConfig } from '../../src/config';
import { SYNC_MESSAGE } from '../../src/reminders/delivery';
import '../popup/popup.css';

const root = createRoot(document.getElementById('root')!);
const config = readConfig();
const params = new URLSearchParams(location.search);

if (!config) {
  root.render(<main><p role="alert" className="error">빌드 설정(서비스 주소·공개 키·웹 주소)이 없습니다.</p></main>);
} else {
  const client = createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local);
  root.render(<React.StrictMode><ReminderWindow client={client} area={chrome.storage.local}
    occurrenceId={params.get('occurrence')} seq={Number(params.get('seq'))}
    requestSync={() => chrome.runtime.sendMessage({ type: SYNC_MESSAGE })}
    close={() => window.close()} /></React.StrictMode>);
}
