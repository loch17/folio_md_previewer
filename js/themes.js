/**
 * js/themes.js — Global themes, per-module independent themes, custom colors, & typography studio.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'md_work_themes_v2';

  const THEME_PRESETS = {
    'claude-light': { bg: '#faf9f5', fg: '#141413', dark: false },
    'claude-dark': { bg: '#262626', fg: '#f0efea', dark: true },
    light: { bg: '#ffffff', fg: '#24292f', dark: false },
    dark: { bg: '#1e1e1e', fg: '#d4d4d4', dark: true },
    sepia: { bg: '#fdf6e3', fg: '#5b4636', dark: false },
    forest: { bg: '#1b2b24', fg: '#dce8e0', dark: true },
    ocean: { bg: '#0d2b38', fg: '#e0fbfc', dark: true },
  };

  const PANEL_ID_MAP = {
    toolbar: 'toolbar',
    toc: 'sidebar',
    editor: 'editor-panel',
    preview: 'preview-panel',
  };

  const DEFAULT_TYPOGRAPHY = {
    fontFamily: 'sans',
    fontSize: 16,
    lineHeight: 1.75,
    readingWidth: 820,
  };

  const FONT_STACKS = {
    sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    serif: '"Source Han Serif SC", "Noto Serif SC", Georgia, "Times New Roman", serif',
    mono: '"JetBrains Mono", "Cascadia Code", Consolas, Menlo, monospace',
  };

  function getDefaultState() {
    return {
      global: 'claude-light',
      panels: {
        toolbar: { preset: 'inherit', bg: '', fg: '' },
        toc: { preset: 'inherit', bg: '', fg: '' },
        editor: { preset: 'inherit', bg: '', fg: '' },
        preview: { preset: 'inherit', bg: '', fg: '' },
      },
      typography: { ...DEFAULT_TYPOGRAPHY },
    };
  }

  let state = getDefaultState();
  let onThemeChangeCallback = null;

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const def = getDefaultState();
        state = {
          global: THEME_PRESETS[parsed.global] ? parsed.global : def.global,
          panels: { ...def.panels, ...(parsed.panels || {}) },
          typography: { ...def.typography, ...(parsed.typography || {}) },
        };
      }
    } catch (_) {
      state = getDefaultState();
    }
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // ignore storage quota errors
    }
  }

  function isPreviewDark() {
    const prevPreset = state.panels.preview?.preset || 'inherit';
    const eff = prevPreset === 'inherit' ? state.global : prevPreset;
    const presetInfo = THEME_PRESETS[eff];
    if (state.panels.preview?.bg) {
      return isHexDark(state.panels.preview.bg);
    }
    return presetInfo ? presetInfo.dark : false;
  }

  function isHexDark(hex) {
    const m = String(hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m) return false;
    const num = parseInt(m[1], 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum < 0.5;
  }

  function apply() {
    const globalTheme = state.global || 'claude-light';
    document.body.setAttribute('data-global-theme', globalTheme);

    Object.keys(PANEL_ID_MAP).forEach((key) => {
      const panelData = state.panels[key] || { preset: 'inherit', bg: '', fg: '' };
      const preset = panelData.preset || 'inherit';
      const el = document.getElementById(PANEL_ID_MAP[key]);
      if (!el) return;

      el.setAttribute('data-panel-theme', preset);
      if (panelData.bg) {
        el.style.setProperty('--panel-bg', panelData.bg);
      } else {
        el.style.removeProperty('--panel-bg');
      }
      if (panelData.fg) {
        el.style.setProperty('--panel-fg', panelData.fg);
      } else {
        el.style.removeProperty('--panel-fg');
      }
    });

    // Typography CSS variables
    const typo = state.typography || DEFAULT_TYPOGRAPHY;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--md-font-family', FONT_STACKS[typo.fontFamily] || FONT_STACKS.sans);
    rootStyle.setProperty('--md-font-size', `${typo.fontSize || 16}px`);
    rootStyle.setProperty('--md-line-height', String(typo.lineHeight || 1.75));
    rootStyle.setProperty('--reading-width', `${typo.readingWidth || 820}px`);

    syncControls();
    global.MdApi?.syncThemeBranding?.(document.body);
    if (typeof onThemeChangeCallback === 'function') {
      onThemeChangeCallback({ globalTheme, previewDark: isPreviewDark() });
    }
  }

  function syncControls() {
    const globalSelect = document.getElementById('select-global-theme');
    if (globalSelect) {
      globalSelect.value = state.global;
    }

    document.querySelectorAll('[data-global-theme-card]').forEach((card) => {
      const active = card.dataset.globalThemeCard === state.global;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    document.querySelectorAll('[data-theme-select]').forEach((select) => {
      const key = select.dataset.themeSelect;
      if (state.panels[key]) {
        select.value = state.panels[key].preset || 'inherit';
      }
    });

    document.querySelectorAll('[data-color-bg]').forEach((input) => {
      const key = input.dataset.colorBg;
      const p = state.panels[key];
      if (!p) return;
      const eff = p.preset === 'inherit' ? state.global : p.preset;
      input.value = p.bg || (THEME_PRESETS[eff] ? THEME_PRESETS[eff].bg : '#faf9f5');
    });

    document.querySelectorAll('[data-color-fg]').forEach((input) => {
      const key = input.dataset.colorFg;
      const p = state.panels[key];
      if (!p) return;
      const eff = p.preset === 'inherit' ? state.global : p.preset;
      input.value = p.fg || (THEME_PRESETS[eff] ? THEME_PRESETS[eff].fg : '#141413');
    });

    const typo = state.typography || DEFAULT_TYPOGRAPHY;
    const fontSel = document.getElementById('typo-font');
    const sizeRange = document.getElementById('typo-size');
    const sizeVal = document.getElementById('typo-size-val');
    const lhRange = document.getElementById('typo-lineheight');
    const lhVal = document.getElementById('typo-lineheight-val');
    const widthRange = document.getElementById('typo-width');
    const widthVal = document.getElementById('typo-width-val');

    if (fontSel) fontSel.value = typo.fontFamily || 'sans';
    if (sizeRange) sizeRange.value = String(typo.fontSize || 16);
    if (sizeVal) sizeVal.textContent = `${typo.fontSize || 16}px`;
    if (lhRange) lhRange.value = String(typo.lineHeight || 1.75);
    if (lhVal) lhVal.textContent = String(typo.lineHeight || 1.75);
    if (widthRange) widthRange.value = String(typo.readingWidth || 820);
    if (widthVal) widthVal.textContent = `${typo.readingWidth || 820}px`;
  }

  function setGlobalTheme(themeName) {
    if (!THEME_PRESETS[themeName]) return;
    state.global = themeName;
    apply();
    save();
  }

  function resetAll() {
    state = getDefaultState();
    apply();
    save();
  }

  function importState(nextState) {
    if (!nextState || typeof nextState !== 'object') return false;
    const def = getDefaultState();
    const mergedPanels = { ...def.panels };
    if (nextState.panels && typeof nextState.panels === 'object') {
      Object.keys(PANEL_ID_MAP).forEach((k) => {
        const p = nextState.panels[k];
        if (p && typeof p === 'object') {
          mergedPanels[k] = {
            preset: p.preset === 'inherit' || THEME_PRESETS[p.preset] ? p.preset : 'inherit',
            bg: typeof p.bg === 'string' ? p.bg : '',
            fg: typeof p.fg === 'string' ? p.fg : '',
          };
        }
      });
    }
    const typoIn = nextState.typography && typeof nextState.typography === 'object' ? nextState.typography : {};
    state = {
      global: THEME_PRESETS[nextState.global] ? nextState.global : def.global,
      panels: mergedPanels,
      typography: {
        fontFamily: FONT_STACKS[typoIn.fontFamily] ? typoIn.fontFamily : def.typography.fontFamily,
        fontSize: Number(typoIn.fontSize) || def.typography.fontSize,
        lineHeight: Number(typoIn.lineHeight) || def.typography.lineHeight,
        readingWidth: Number(typoIn.readingWidth) || def.typography.readingWidth,
      },
    };
    apply();
    save();
    return true;
  }

  function bindEvents(onChange) {
    onThemeChangeCallback = onChange || null;
    load();
    apply();

    const globalSelect = document.getElementById('select-global-theme');
    if (globalSelect) {
      globalSelect.addEventListener('change', (e) => setGlobalTheme(e.target.value));
    }

    document.querySelectorAll('[data-global-theme-card]').forEach((card) => {
      card.addEventListener('click', () => {
        setGlobalTheme(card.dataset.globalThemeCard);
      });
    });

    const btnReset = document.getElementById('btn-reset-themes');
    if (btnReset) {
      btnReset.addEventListener('click', () => {
        resetAll();
      });
    }

    document.querySelectorAll('[data-theme-select]').forEach((select) => {
      select.addEventListener('change', (e) => {
        const key = e.target.dataset.themeSelect;
        if (!state.panels[key]) state.panels[key] = { preset: 'inherit', bg: '', fg: '' };
        state.panels[key].preset = e.target.value;
        state.panels[key].bg = '';
        state.panels[key].fg = '';
        apply();
        save();
      });
    });

    document.querySelectorAll('[data-color-bg]').forEach((input) => {
      input.addEventListener('input', (e) => {
        const key = e.target.dataset.colorBg;
        if (!state.panels[key]) state.panels[key] = { preset: 'inherit', bg: '', fg: '' };
        state.panels[key].bg = e.target.value;
        apply();
        save();
      });
    });

    document.querySelectorAll('[data-color-fg]').forEach((input) => {
      input.addEventListener('input', (e) => {
        const key = e.target.dataset.colorFg;
        if (!state.panels[key]) state.panels[key] = { preset: 'inherit', bg: '', fg: '' };
        state.panels[key].fg = e.target.value;
        apply();
        save();
      });
    });

    document.querySelectorAll('[data-color-clear]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const key = e.currentTarget.dataset.colorClear;
        if (state.panels[key]) {
          state.panels[key].bg = '';
          state.panels[key].fg = '';
        }
        apply();
        save();
      });
    });

    const fontSel = document.getElementById('typo-font');
    const sizeRange = document.getElementById('typo-size');
    const lhRange = document.getElementById('typo-lineheight');
    const widthRange = document.getElementById('typo-width');

    if (fontSel) {
      fontSel.addEventListener('change', (e) => {
        state.typography.fontFamily = e.target.value;
        apply();
        save();
      });
    }
    if (sizeRange) {
      sizeRange.addEventListener('input', (e) => {
        state.typography.fontSize = Number(e.target.value);
        apply();
        save();
      });
    }
    if (lhRange) {
      lhRange.addEventListener('input', (e) => {
        state.typography.lineHeight = Number(e.target.value);
        apply();
        save();
      });
    }
    if (widthRange) {
      widthRange.addEventListener('input', (e) => {
        state.typography.readingWidth = Number(e.target.value);
        apply();
        save();
      });
    }
  }

  global.MdThemes = {
    THEME_PRESETS,
    PANEL_ID_MAP,
    bindEvents,
    setGlobalTheme,
    resetAll,
    importState,
    isPreviewDark,
    getState: () => state,
  };
})(typeof window !== 'undefined' ? window : globalThis);
