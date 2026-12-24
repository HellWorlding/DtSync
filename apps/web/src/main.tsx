import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './style.css';
import './apple-design.css';

// Refuse to run inside another site's frame, where clicks could be redirected.
// Hosting should also send frame-ancestors 'none'; this covers hosts that do not.
if (window.top !== window.self) {
  document.body.textContent = 'DTSync는 다른 페이지 안에서 열 수 없습니다.';
} else {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode><App /></React.StrictMode>,
  );
}
