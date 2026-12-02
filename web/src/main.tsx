import { render } from 'preact';
import './styles/pixel.css';
import './ui/fx/theme.ts';
import { App } from './ui/App.tsx';
import { Tray } from './ui/Tray.tsx';
import { initLocal } from './local.ts';

// Read the view before initLocal() strips the query string.
const view = new URLSearchParams(location.search).get('view');
initLocal();
if (view === 'tray') {
  document.documentElement.classList.add('tray-mode');
  render(<Tray />, document.getElementById('app')!);
} else {
  render(<App />, document.getElementById('app')!);
}
