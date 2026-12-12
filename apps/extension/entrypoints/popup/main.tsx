import React from 'react';
import { createRoot } from 'react-dom/client';
import { Popup } from './App';
import { createExtensionClient } from '../../src/auth';
import { readConfig } from '../../src/config';
import './popup.css';

const root = createRoot(document.getElementById('root')!);
const config = readConfig();

if (!config) {
  root.render(<main><p role="alert" className="error">빌드 설정(서비스 주소·공개 키·웹 주소)이 없습니다.</p></main>);
} else {
  const client = createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local);
  root.render(<React.StrictMode><Popup client={client} clipboard={navigator.clipboard} webUrl={config.webUrl}
    openConnect={() => {
      void chrome.tabs.create({ url: chrome.runtime.getURL('/connect.html') });
      window.close();
    }} /></React.StrictMode>);
}
