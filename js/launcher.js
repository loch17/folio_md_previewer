/**
 * js/launcher.js — Startup workspace selector & mode launcher for Folio / Folio Slip.
 */
(function (global) {
  'use strict';

  const LS_THEMES = 'md_work_themes_v2';
  const $ = (id) => document.getElementById(id);

  const state = {
    mode: 'main', // 'main' | 'slip'
    recent: [],
    launching: false,
  };

  function syncThemeFromStorage() {
    let globalTheme = 'claude-light';
    try {
      const raw = localStorage.getItem(LS_THEMES);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.global) globalTheme = parsed.global;
      }
    } catch (_) {
      // ignore
    }
    document.body.setAttribute('data-global-theme', globalTheme);
  }

  function setStatus(msg = '', isError = false) {
    const el = $('launcher-status');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('is-error', Boolean(isError));
  }

  function setMode(mode) {
    state.mode = mode === 'slip' ? 'slip' : 'main';
    document.querySelectorAll('[data-launch-mode]').forEach((card) => {
      const selected = card.dataset.launchMode === state.mode;
      card.classList.toggle('is-selected', selected);
      card.setAttribute('aria-checked', selected ? 'true' : 'false');
    });
    const startBtn = $('btn-launcher-start');
    if (startBtn) {
      startBtn.textContent = state.mode === 'slip' ? 'Open Slip' : 'Open Folio';
    }
  }

  function renderRecentList(list) {
    const wrap = $('launcher-recent-wrap');
    const container = $('launcher-recent-list');
    if (!wrap || !container) return;

    const items = Array.isArray(list) ? list.filter(Boolean) : [];
    if (items.length === 0) {
      wrap.hidden = true;
      container.innerHTML = '';
      return;
    }

    wrap.hidden = false;
    container.innerHTML = '';
    items.slice(0, 6).forEach((fullPath) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'launcher-chip';
      const parts = fullPath.replace(/[\\/]+$/, '').split(/[\\/]/);
      const label = parts[parts.length - 1] || fullPath;
      chip.textContent = label;
      chip.title = fullPath;
      chip.addEventListener('click', () => {
        const input = $('launcher-root-input');
        if (input) {
          input.value = fullPath;
          setStatus('');
          input.focus();
        }
      });
      container.appendChild(chip);
    });
  }

  async function launch() {
    if (state.launching) return;
    const input = $('launcher-root-input');
    const startBtn = $('btn-launcher-start');
    const rootPath = (input ? input.value : '').trim();
    if (!rootPath) {
      setStatus('Please enter or select a workspace folder.', true);
      input?.focus();
      return;
    }

    state.launching = true;
    if (startBtn) startBtn.disabled = true;
    setStatus(state.mode === 'slip' ? 'Opening Folio Slip…' : 'Opening Folio…');

    try {
      await global.MdApi.launchSession(rootPath, state.mode);
    } catch (err) {
      setStatus(err?.message || 'Unable to open workspace folder.', true);
      state.launching = false;
      if (startBtn) startBtn.disabled = false;
      input?.focus();
    }
  }

  async function browseFolder() {
    const input = $('launcher-root-input');
    const current = (input ? input.value : '').trim() || null;
    try {
      const picked = await global.MdApi.pickWorkspaceFolder(current);
      if (picked && input) {
        input.value = picked;
        setStatus('');
      }
    } catch (err) {
      setStatus(err?.message || 'Could not open folder picker.', true);
    }
  }

  async function init() {
    syncThemeFromStorage();

    try {
      const info = await global.MdApi.getLauncherState();
      const input = $('launcher-root-input');
      if (input && info?.default_root) {
        input.value = info.default_root;
        input.select();
      }
      if (info?.last_mode === 'slip' || info?.last_mode === 'main') {
        setMode(info.last_mode);
      } else {
        setMode('main');
      }
      renderRecentList(info?.recent_workspaces || []);
    } catch (err) {
      setStatus(err?.message || 'Failed to load previous workspace.', true);
    }

    document.querySelectorAll('[data-launch-mode]').forEach((card) => {
      card.addEventListener('click', () => setMode(card.dataset.launchMode));
      card.addEventListener('dblclick', () => {
        setMode(card.dataset.launchMode);
        launch();
      });
    });

    $('btn-launcher-browse')?.addEventListener('click', browseFolder);
    $('btn-launcher-start')?.addEventListener('click', launch);
    $('launcher-root-input')?.addEventListener('input', () => setStatus(''));

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && document.activeElement?.id !== 'btn-launcher-browse') {
        e.preventDefault();
        launch();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})(typeof window !== 'undefined' ? window : globalThis);
