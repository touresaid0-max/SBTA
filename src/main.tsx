import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { setupAppUpdates } from './utils/appUpdate';
import { installDateInputGuard } from './utils/dateInputGuard';

// Every date field of the app: year limited to 1900–2100 (a year typed 20269 blanked pages)
installDateInputGuard();

// Counter tabs stay open all day: each new version is shown (banner) as soon as it is deployed
setupAppUpdates();

// The app started: after a while, allow a new automatic recovery (see index.html) for a later
// redeploy. Not at once, so that a version still failing does not reload in a loop.
window.setTimeout(() => {
  try { sessionStorage.removeItem('sbta_boot_recover'); } catch { /* ignore */ }
}, 30_000);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
