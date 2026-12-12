import React from 'react';
import { createRoot } from 'react-dom/client';
import { Popup } from './App';
import { connect, createExtensionClient } from '../../src/auth';
import { readConfig } from '../../src/config';
import { shortcutWarning, takeLastAction } from '../../src/selection';
import './popup.css';

const root = createRoot(document.getElementById('root')!);
const config = readConfig();

if (!config) {
  root.render(<main><p role="alert" className="error">빌드 설정(서비스 주소·공개 키·웹 주소)이 없습니다.</p></main>);
} else {
  const client = createExtensionClient(config.supabaseUrl, config.publishableKey, chrome.storage.local);
  const redirectUrl = chrome.identity.getRedirectURL();
  const loadNotices = async () => {
    const [last, shortcut] = await Promise.all([
      takeLastAction(chrome.storage.local, chrome.action), shortcutWarning(chrome.commands)]);
    return [last && (last.ok ? last.message : `우클릭 전송 실패: ${last.message}`), shortcut]
      .filter((text): text is string => Boolean(text));
  };
  root.render(<React.StrictMode><Popup client={client} clipboard={navigator.clipboard} webUrl={config.webUrl} loadNotices={loadNotices}
    connect={() => connect({
      client, redirectUrl, webUrl: config.webUrl, supabaseUrl: config.supabaseUrl, publishableKey: config.publishableKey,
      launch: url => chrome.identity.launchWebAuthFlow({ url, interactive: true }),
    })} /></React.StrictMode>);
}
