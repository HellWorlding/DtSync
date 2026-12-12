import React from 'react';
import { createRoot } from 'react-dom/client';
import { ConnectPage } from './App';
import { connect, createExtensionClient } from '../../src/auth';
import { readConfig } from '../../src/config';
import '../popup/popup.css';

const root = createRoot(document.getElementById('root')!);
const config = readConfig();

if (!config) {
  root.render(<main><p role="alert" className="error">빌드 설정(서비스 주소·공개 키·웹 주소)이 없습니다.</p></main>);
} else {
  const client = createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local);
  root.render(<React.StrictMode><ConnectPage
    connect={() => connect({
      client, redirectUrl: chrome.identity.getRedirectURL(), webUrl: config.webUrl,
      supabaseUrl: config.supabaseUrl, publishableKey: config.publishableKey,
      launch: url => chrome.identity.launchWebAuthFlow({ url, interactive: true }),
    })}
    // 연결이 끝나면 잠시 결과를 보여 준 뒤 탭을 닫는다.
    onDone={() => { setTimeout(() => window.close(), 1500); }} /></React.StrictMode>);
}
