import { api } from './api.js';
import { ws } from './ws.js';
import { escapeHtml } from './utils.js';
import { icon } from './icons.js';
import { closeAllModals } from './ui.js';
import { destroySortables } from './sortable.js';
import { renderLogin } from './views/login.js';
import { renderDevices } from './views/devices.js';
import { renderDeviceDetail } from './views/deviceDetail.js';
import { renderContent } from './views/content.js';
import { renderPlaylists } from './views/playlists.js';
import { renderSchedules } from './views/schedules.js';
import { renderUsers } from './views/users.js';
import { renderGroups } from './views/groups.js';

const NAV_ITEMS = [
  { path: '/devices', label: 'Displays', icon: 'monitor' },
  { path: '/groups', label: 'Groups', icon: 'layers' },
  { path: '/content', label: 'Content', icon: 'image' },
  { path: '/playlists', label: 'Playlists', icon: 'playlist' },
  { path: '/schedules', label: 'Schedules', icon: 'calendar' },
  { path: '/users', label: 'Users', icon: 'users', adminOnly: true },
];

const SIDEBAR_KEY = 'anyscreen_sidebar';
const autoCompact = window.matchMedia('(max-width: 1100px)');
const app = document.getElementById('app');
let navigationId = 0;

function parseHash() {
  const hash = location.hash.replace(/^#/, '') || '/devices';
  const [path, ...rest] = hash.split('/').filter(Boolean);
  return { path: `/${path || 'devices'}`, params: rest };
}

function storedCompact() {
  try { return localStorage.getItem(SIDEBAR_KEY) === 'compact'; } catch { return false; }
}

function applyCompact() {
  const layout = app.querySelector('.layout');
  if (!layout) return;
  layout.classList.toggle('is-auto-compact', autoCompact.matches);
  layout.classList.toggle('is-compact', autoCompact.matches || storedCompact());
  const toggle = layout.querySelector('[data-collapse]');
  if (toggle) toggle.setAttribute('aria-expanded', String(!layout.classList.contains('is-compact')));
}

function navItems(user) {
  return NAV_ITEMS.filter((item) => !item.adminOnly || user?.role === 'admin');
}

function buildShell(user) {
  const items = navItems(user);
  const role = user?.role ? user.role.charAt(0).toUpperCase() + user.role.slice(1) : '';

  app.innerHTML = `
    <div class="layout" data-user="${escapeHtml(user?.id ?? '')}">
      <aside class="sidebar" aria-label="Main navigation">
        <a class="sidebar-brand" href="#/devices" aria-label="Anyscreen">
          <img class="brand-logo" src="/logo.svg" alt="" />
          <span class="brand-name">Anyscreen</span>
        </a>
        <nav class="sidebar-nav">
          ${items.map((item) => `
            <a class="nav-item" href="#${item.path}" data-path="${item.path}" data-tooltip="${item.label}" aria-label="${item.label}">
              ${icon(item.icon)}<span class="nav-label">${item.label}</span>
            </a>`).join('')}
        </nav>
        <div class="sidebar-footer">
          <button type="button" class="nav-item collapse-toggle" data-collapse data-tooltip="Expand" aria-label="Toggle sidebar">
            ${icon('panelLeft')}<span class="nav-label">Collapse</span>
          </button>
          <div class="user-card">
            <span class="user-role">${escapeHtml(role)}</span>
            <span class="user-email" title="${escapeHtml(user?.email ?? '')}">${escapeHtml(user?.email ?? '')}</span>
          </div>
          <button type="button" class="nav-item" data-logout data-tooltip="Sign out" aria-label="Sign out">
            ${icon('logOut')}<span class="nav-label">Sign out</span>
          </button>
        </div>
      </aside>
      <header class="topbar">
        <a class="topbar-brand" href="#/devices"><img class="brand-logo" src="/logo.svg" alt="" /><span>Anyscreen</span></a>
        <div class="topbar-user">
          <button type="button" class="icon-btn" data-logout aria-label="Sign out" title="Sign out">${icon('logOut', 18)}</button>
        </div>
      </header>
      <main class="main" id="main-scroll">
        <div class="page" id="main"></div>
      </main>
      <nav class="tabbar" aria-label="Main navigation">
        ${items.map((item) => `
          <a class="tab-item" href="#${item.path}" data-path="${item.path}" aria-label="${item.label}">
            ${icon(item.icon, 22)}<span>${item.label}</span>
          </a>`).join('')}
      </nav>
    </div>
  `;

  app.querySelector('[data-collapse]').addEventListener('click', () => {
    try { localStorage.setItem(SIDEBAR_KEY, storedCompact() ? 'expanded' : 'compact'); } catch { }
    applyCompact();
  });
  app.querySelectorAll('[data-logout]').forEach((btn) => btn.addEventListener('click', () => {
    api.setToken(null);
    api.setUser(null);
    ws.disconnect();
    navigate('/login');
  }));
  applyCompact();
}

function layoutShell(activePath, keepScroll) {
  const user = api.getUser();
  const layout = app.querySelector('.layout');
  if (!layout || layout.dataset.user !== (user?.id ?? '')) buildShell(user);

  app.querySelectorAll('[data-path]').forEach((link) => {
    const active = link.dataset.path === activePath;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  const scroller = document.getElementById('main-scroll');
  const previous = document.getElementById('main');
  const page = document.createElement('div');
  page.className = 'page';
  page.id = 'main';
  if (keepScroll) page.style.minHeight = `${previous.offsetHeight}px`;
  previous.replaceWith(page);
  if (!keepScroll) {
    scroller.scrollTop = 0;
    window.scrollTo(0, 0);
  }
  return page;
}

async function route({ keepScroll = false } = {}) {
  const id = ++navigationId;
  const { path, params } = parseHash();
  destroySortables();
  closeAllModals();

  if (path === '/login') {
    ws.clearListeners();
    app.innerHTML = '';
    renderLogin(app, () => navigate('/devices'));
    return;
  }

  if (!api.getToken()) {
    navigate('/login');
    return;
  }

  if (!api.getUser()) {
    try {
      const { user } = await api.get('/auth/me');
      if (id !== navigationId) return;
      api.setUser(user);
    } catch {
      if (id === navigationId) navigate('/login');
      return;
    }
  }

  ws.ensureConnected();
  ws.clearListeners();
  const main = layoutShell(path, keepScroll);

  try {
    if (path === '/devices' && params.length === 0) await renderDevices(main);
    else if (path === '/devices' && params.length === 1) await renderDeviceDetail(main, params[0]);
    else if (path === '/groups') await renderGroups(main);
    else if (path === '/content') await renderContent(main);
    else if (path === '/playlists') await renderPlaylists(main, params[0]);
    else if (path === '/schedules') await renderSchedules(main);
    else if (path === '/users') await renderUsers(main);
    else main.innerHTML = '<div class="empty-state">Page not found</div>';
  } catch (err) {
    if (main.isConnected) main.innerHTML = `<div class="error-banner">${escapeHtml(err.message)}</div>`;
  } finally {
    main.style.minHeight = '';
  }
}

export function refreshPage() {
  return route({ keepScroll: true });
}

export function navigate(path) {
  location.hash = `#${path}`;
}

autoCompact.addEventListener('change', applyCompact);
window.addEventListener('hashchange', () => route());
route();
