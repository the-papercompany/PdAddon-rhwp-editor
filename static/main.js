/**
 * 한글문서 에디터 — 로컬 번들 rhwp-studio + @rhwp/editor (v0.9.2)
 *
 * - 상단 네이티브 툴바(ctx.toolbarEl): 저장/다른 이름으로/내려받기/새 문서/소속 논문/목록
 * - 중앙 캔버스: same-origin iframe으로 rhwp-studio 임베드, 단축키(Ctrl/Cmd+S) 연동, 드롭존
 * - 우측 인스펙터: 새 문서, 로컬 파일 열기, 검색·형식 필터·정렬, 서재 첨부목록
 * - 공존 원칙: 기본(auto) 모드에서 rhwp_viewer가 활성 상태이면 연결 문서 열기를 등록하지 않음
 */
Paperdana.addons.define('rhwp_editor', (api) => {
  'use strict';

  const ADDON_ID = 'rhwp_editor';
  const ADDON_VERSION = '0.1.0';
  const DEFAULT_APP_TITLE = '한글문서 에디터';
  const PREFS_STORAGE_KEY = 'pd_addon_rhwp_editor_prefs_v1';
  const HWP_EXTS = new Set(['hwp', 'hwpx', 'hml']);
  const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
  const MOD_KEY = IS_MAC ? 'Cmd' : 'Ctrl';

  const esc = api.esc;

  function resolveVersionQuery() {
    try {
      const scripts = document.querySelectorAll(`script[src*="/static/addons/${ADDON_ID}/main.js"]`);
      const last = scripts.length ? scripts[scripts.length - 1] : null;
      if (last && last.src) {
        const u = new URL(last.src, window.location.origin);
        const v = u.searchParams.get('v');
        if (v) return `?v=${encodeURIComponent(v)}`;
      }
    } catch (_) {}
    return `?v=${encodeURIComponent(ADDON_VERSION)}`;
  }

  const VER_QUERY = resolveVersionQuery();
  const EDITOR_SDK_URL = `/static/addons/${ADDON_ID}/vendor/rhwp-editor/index.js${VER_QUERY}`;
  const STUDIO_URL = `${window.location.origin}/api/x/${ADDON_ID}/studio/index.html${VER_QUERY}`;

  let editorSdkMod = null;
  let editorSdkPromise = null;
  let studioInstance = null;
  let studioMountPromise = null;
  let studioKeyTarget = null;
  let studioClickTarget = null;
  let themeObserver = null;
  let unregisterAttachmentViewer = null;

  // 최초 실행 시(사용자가 직접 변경하기 전) rhwp-studio에 적용할 기본 프리셋
  const DEFAULT_STUDIO_PRESET_VER = 1;
  const DEFAULT_STUDIO_PRESET = {
    theme: { skin: 'flat', skinChosen: true }, // 보기 > 테마 > 모던(flat) + Paperdana 라이트/다크 연동
    view: { toolbarBasic: false },             // 기본 도구 상자 접기
  };

  let inspHost = null;
  let inspPanel = null;
  let keyListenerBound = false;
  let prefsLoaded = false;
  let dirtyPollTimer = 0;
  let targetSearchTimer = 0;
  let docLoadSeq = 0;
  let activeFetchAbort = null;
  let stageDragDepth = 0;

  const prefs = {
    renderer: 'auto',           // 'auto' | 'canvas2d' | 'canvaskit'
    default_save_ext: 'hwpx',   // 'hwpx' | 'hwp'
    open_link_mode: 'auto',     // 'auto' | 'always' | 'off'
    auto_close_inspector: false,
    show_menu: true,
    show_statusbar: true,
    show_rulers: false,         // 가로·세로 눈금자 기본 OFF
  };

  const st = {
    pageCtx: null,
    pageActive: false,
    stageEl: null,
    frameHostEl: null,
    attachments: [],
    loadingList: false,
    filterQuery: '',
    filterExt: 'all',           // 'all' | 'hwpx' | 'hwp' | 'hml'
    sortBy: 'updated',          // 'updated' | 'name' | 'size'
    selectedPaperIds: new Set(),
    confirmedOverwriteKeys: new Set(),
    // 현재 열린 문서 메타
    sourceKind: 'new',          // 'new' | 'local' | 'paper' | 'collection'
    attId: null,
    paperId: null,
    collectionId: null,
    activeAttachmentKey: '',
    docName: '새 문서.hwpx',
    docExt: 'hwpx',
    docUpdatedAt: '',
    docEpoch: null,
    docOwnerTitle: '',
    docLoaded: false,
    dirty: false,
    saving: false,
    loadingDoc: false,
    studioReady: false,
    studioError: '',
    // 서재 사본 저장 모달
    saveModalOpen: false,
    saveTargetsLoading: false,
    saveTargets: { papers: [], collections: [], totalPapers: 0, totalCollections: 0 },
    saveTargetQuery: '',
    saveTargetKind: 'collection',
    saveTargetId: null,
    saveFileName: '',
    saveFormat: 'hwpx',
    // 선택 리스너 해제
    unsubSel: null,
  };

  function pageAlive() {
    return !!(
      st.stageEl &&
      st.stageEl.isConnected &&
      st.frameHostEl &&
      st.frameHostEl.isConnected &&
      st.pageCtx &&
      typeof st.pageCtx.isAlive === 'function' &&
      st.pageCtx.isAlive()
    );
  }

  function inspectorAlive() {
    return !!(inspHost && inspHost.isConnected && api.inspector && api.inspector.isOpen && api.inspector.isOpen());
  }

  function loadPrefs() {
    if (prefsLoaded) return;
    prefsLoaded = true;
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (['auto', 'canvas2d', 'canvaskit'].includes(parsed.renderer)) prefs.renderer = parsed.renderer;
        if (['hwpx', 'hwp'].includes(parsed.default_save_ext)) prefs.default_save_ext = parsed.default_save_ext;
        if (['auto', 'always', 'off'].includes(parsed.open_link_mode)) prefs.open_link_mode = parsed.open_link_mode;
        if (typeof parsed.auto_close_inspector === 'boolean') prefs.auto_close_inspector = parsed.auto_close_inspector;
        if (typeof parsed.show_menu === 'boolean') prefs.show_menu = parsed.show_menu;
        if (typeof parsed.show_statusbar === 'boolean') prefs.show_statusbar = parsed.show_statusbar;
        if (typeof parsed.show_rulers === 'boolean') prefs.show_rulers = parsed.show_rulers;
      }
    } catch (_) {}
  }

  function writeLocalPrefs() {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
      return true;
    } catch (_) {
      return false;
    }
  }

  function isViewerAddonActive() {
    try {
      return !!(window.Addons && typeof window.Addons.isActive === 'function' && window.Addons.isActive('rhwp_viewer'));
    } catch (_) {
      return false;
    }
  }

  function canWriteLibrary() {
    try {
      if (api.canWrite && typeof api.canWrite === 'function') return !!api.canWrite();
    } catch (_) {}
    return true;
  }

  async function captureCurrentDocEpoch(studio) {
    if (!studio || typeof studio.getDocumentState !== 'function') {
      st.docEpoch = null;
      return null;
    }
    try {
      const info = await studio.getDocumentState();
      st.docEpoch = (info && typeof info.documentEpoch === 'number') ? info.documentEpoch : null;
      return st.docEpoch;
    } catch (_) {
      st.docEpoch = null;
      return null;
    }
  }

  function detachLibraryBindingOnExternalDocChange(info) {
    const wasLibrary = (st.sourceKind === 'paper' || st.sourceKind === 'collection') && !!st.attId;
    const fmt = (info && HWP_EXTS.has(info.format)) ? info.format : prefs.default_save_ext;
    st.sourceKind = 'local';
    st.attId = null;
    st.paperId = null;
    st.collectionId = null;
    st.activeAttachmentKey = '';
    st.docUpdatedAt = '';
    st.docOwnerTitle = '로컬 파일';
    st.docExt = fmt;
    st.docName = `편집 중인 문서.${fmt}`;
    st.docEpoch = (info && typeof info.documentEpoch === 'number') ? info.documentEpoch : null;
    st.dirty = !!(info && info.dirty);
    syncPageState();
    renderToolbar();
    renderInspectorList();
    if (wasLibrary) {
      api.toast('에디터 내부에서 다른 문서가 열려 기존 서재 첨부 연결을 해제했습니다.', 'info');
    }
  }

  function syncAttachmentOpener() {
    if (typeof unregisterAttachmentViewer === 'function') {
      try { unregisterAttachmentViewer(); } catch (_) {}
      unregisterAttachmentViewer = null;
    }
    if (!api.attachments || typeof api.attachments.registerViewer !== 'function') return;

    const mode = prefs.open_link_mode;
    const shouldRegister = mode === 'always' || (mode === 'auto' && !isViewerAddonActive());
    if (!shouldRegister) return;

    unregisterAttachmentViewer = api.attachments.registerViewer(
      ['hwp', 'hwpx', 'hml'],
      (info) => {
        if (!info || !info.id) return;
        if (prefs.open_link_mode === 'auto' && isViewerAddonActive()) {
          syncAttachmentOpener();
          return;
        }
        openAttachmentItem({
          kind: info.kind === 'collection' ? 'collection' : 'paper',
          id: Number(info.id),
          paper_id: info.paperId ? Number(info.paperId) : null,
          collection_id: info.collectionId ? Number(info.collectionId) : null,
          name: info.name || info.filename || `document.${info.ext || 'hwpx'}`,
          ext: info.ext || '',
          owner_title: info.ownerTitle || '',
          updated_at: '',
        });
      },
      { label: DEFAULT_APP_TITLE },
    );
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatShortDate(raw) {
    const s = String(raw || '').trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (!m) return '';
    const thisYear = String(new Date().getFullYear());
    return m[1] === thisYear ? `${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
  }

  function normalizeExt(name, fallback = 'hwpx') {
    const raw = String(name || '').trim();
    if (raw.includes('.')) {
      const lower = String(raw.split('.').pop() || '').toLowerCase();
      if (HWP_EXTS.has(lower)) return lower;
    }
    return HWP_EXTS.has(fallback) ? fallback : 'hwpx';
  }

  function replaceExt(name, newExt) {
    const base = String(name || '새 문서').trim() || '새 문서';
    const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
    return `${stem || '새 문서'}.${newExt}`;
  }

  function detectPaperdanaTheme() {
    const root = document.documentElement;
    const attr = (root.getAttribute('data-theme') || '').toLowerCase();
    if (attr === 'dark' || root.classList.contains('dark')) return 'dark';
    if (attr === 'light') return 'light';
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function syncRulersToStudio() {
    try {
      const frame = studioInstance && studioInstance.element;
      const doc = frame && frame.contentDocument;
      if (doc && doc.documentElement) {
        doc.documentElement.dataset.pdRulers = prefs.show_rulers ? 'on' : 'off';
      }
    } catch (_) {}
  }

  function syncThemeToStudio() {
    const mode = detectPaperdanaTheme();
    const SEED_KEY = 'pd_addon_rhwp_editor_studio_preset_ver';
    let activeSkin = DEFAULT_STUDIO_PRESET.theme.skin;
    try {
      const raw = localStorage.getItem('rhwp-settings');
      const obj = raw ? JSON.parse(raw) : {};
      const seededVer = Number(localStorage.getItem(SEED_KEY) || 0);
      const prevTheme = (obj && typeof obj.theme === 'object' && obj.theme) ? obj.theme : {};
      const nextTheme = Object.assign({}, prevTheme, { mode });
      if (!prevTheme.skinChosen || seededVer < DEFAULT_STUDIO_PRESET_VER) {
        nextTheme.skin = DEFAULT_STUDIO_PRESET.theme.skin;
        nextTheme.skinChosen = true;
      }
      activeSkin = nextTheme.skin || DEFAULT_STUDIO_PRESET.theme.skin;
      obj.theme = nextTheme;
      if (seededVer < DEFAULT_STUDIO_PRESET_VER) {
        const prevView = (obj && typeof obj.view === 'object' && obj.view) ? obj.view : {};
        obj.view = Object.assign({}, prevView, DEFAULT_STUDIO_PRESET.view);
        localStorage.setItem(SEED_KEY, String(DEFAULT_STUDIO_PRESET_VER));
      }
      localStorage.setItem('rhwp-settings', JSON.stringify(obj));
    } catch (_) {}
    try {
      const frame = studioInstance && studioInstance.element;
      const doc = frame && frame.contentDocument;
      if (doc && doc.documentElement) {
        doc.documentElement.dataset.themeMode = mode;
        doc.documentElement.dataset.themeEffective = mode;
        if (activeSkin) doc.documentElement.dataset.themeSkin = activeSkin;
        doc.documentElement.style.colorScheme = `only ${mode}`;
      }
    } catch (_) {}
    syncRulersToStudio();
  }

  function bindThemeObserver() {
    if (themeObserver) return;
    themeObserver = new MutationObserver(() => syncThemeToStudio());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
  }

  function disconnectThemeObserver() {
    if (themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  }

  function bindStudioKeyBridge(studio) {
    unbindStudioKeyBridge();
    try {
      const win = studio && studio.element && studio.element.contentWindow;
      const doc = studio && studio.element && studio.element.contentDocument;
      if (win) {
        win.addEventListener('keydown', onStudioKeyDown, true);
        studioKeyTarget = win;
      }
      if (doc) {
        doc.addEventListener('click', onStudioClick, true);
        studioClickTarget = doc;
      }
    } catch (_) {}
  }

  function unbindStudioKeyBridge() {
    if (studioKeyTarget) {
      try { studioKeyTarget.removeEventListener('keydown', onStudioKeyDown, true); } catch (_) {}
      studioKeyTarget = null;
    }
    if (studioClickTarget) {
      try { studioClickTarget.removeEventListener('click', onStudioClick, true); } catch (_) {}
      studioClickTarget = null;
    }
  }

  function dismissStudioMenus(doc) {
    try {
      if (doc) {
        doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
    } catch (_) {}
  }

  function onStudioClick(e) {
    if (!st.pageActive) return;
    const target = e.target && e.target.closest ? e.target.closest('[data-cmd]') : null;
    if (!target || target.classList.contains('disabled')) return;
    const cmd = String(target.dataset.cmd || '');
    if (cmd === 'file:save') {
      e.preventDefault();
      e.stopImmediatePropagation();
      dismissStudioMenus(studioClickTarget);
      saveOverwriteLibrary();
    } else if (cmd === 'file:save-as' || cmd === 'file:save-as-hwpx' || cmd === 'file:save-as-hwp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      dismissStudioMenus(studioClickTarget);
      const forcedFmt = cmd === 'file:save-as-hwp' ? 'hwp' : (cmd === 'file:save-as-hwpx' ? 'hwpx' : '');
      openSaveAsModal(forcedFmt);
    }
  }

  function onStudioKeyDown(e) {
    if (!st.pageActive) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 's') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (st.saveModalOpen) {
        if (!st.saving && st.saveTargetId) saveAsNewLibraryAttachment();
        return;
      }
      if (e.shiftKey) openSaveAsModal();
      else saveOverwriteLibrary();
    } else if (e.key === 'Escape' && st.saveModalOpen) {
      e.preventDefault();
      closeSaveAsModal();
    }
  }

  async function ensureEditorSdk() {
    if (editorSdkMod) return editorSdkMod;
    if (!editorSdkPromise) {
      editorSdkPromise = import(EDITOR_SDK_URL).then((mod) => {
        editorSdkMod = mod;
        return mod;
      }).catch((err) => {
        editorSdkPromise = null;
        throw err;
      });
    }
    return editorSdkPromise;
  }

  async function ensurePageOpen() {
    if (!api.page || typeof api.page.open !== 'function') return pageAlive();
    if (!st.pageActive || !pageAlive()) {
      await api.page.open({});
    }
    if (pageAlive()) return true;
    for (let i = 0; i < 30; i++) {
      if (pageAlive()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return pageAlive();
  }

  async function ensureStudioMounted() {
    if (studioInstance) return studioInstance;
    if (studioMountPromise) return studioMountPromise;
    if (!st.frameHostEl || !st.frameHostEl.isConnected) {
      throw new Error('에디터 영역이 준비되지 않았습니다.');
    }

    st.studioError = '';
    syncPageState();
    renderOverlayState();
    syncThemeToStudio();

    studioMountPromise = (async () => {
      const sdk = await ensureEditorSdk();
      if (!st.frameHostEl || !st.frameHostEl.isConnected) {
        throw new Error('에디터 화면이 닫혔습니다.');
      }
      st.frameHostEl.innerHTML = '';
      const studio = await sdk.createStudio(st.frameHostEl, {
        studioUrl: STUDIO_URL,
        renderer: prefs.renderer,
        width: '100%',
        height: '100%',
        chrome: {
          menu: prefs.show_menu,
          toolbar: true,
          statusbar: prefs.show_statusbar,
        },
      });
      studioInstance = studio;
      if (studio && studio.element) {
        studio.element.removeAttribute('title');
        studio.element.setAttribute('aria-label', DEFAULT_APP_TITLE);
      }
      st.studioReady = true;
      st.studioError = '';
      syncThemeToStudio();
      syncRulersToStudio();
      bindStudioKeyBridge(studio);
      await captureCurrentDocEpoch(studio);
      startDirtyPoller();
      syncPageState();
      renderOverlayState();
      renderToolbar();
      return studio;
    })().catch((err) => {
      st.studioReady = false;
      st.studioError = (err && err.message) ? err.message : '에디터를 열지 못했습니다.';
      syncPageState();
      renderOverlayState();
      throw err;
    }).finally(() => {
      studioMountPromise = null;
    });

    return studioMountPromise;
  }

  function destroyStudio() {
    stopDirtyPoller();
    unbindStudioKeyBridge();
    if (studioInstance) {
      try { studioInstance.destroy(); } catch (_) {}
      studioInstance = null;
    }
    st.studioReady = false;
  }

  function startDirtyPoller() {
    stopDirtyPoller();
    dirtyPollTimer = window.setInterval(async () => {
      if (!studioInstance || !st.pageActive || st.saving || st.loadingDoc) return;
      try {
        const info = await studioInstance.getDocumentState();
        if (
          info &&
          typeof info.documentEpoch === 'number' &&
          st.docEpoch !== null &&
          info.documentEpoch !== st.docEpoch
        ) {
          detachLibraryBindingOnExternalDocChange(info);
          return;
        }
        const nextDirty = !!(info && info.dirty);
        if (nextDirty !== st.dirty) {
          st.dirty = nextDirty;
          syncPageState();
          renderToolbar();
        }
      } catch (_) {}
    }, 1800);
  }

  function stopDirtyPoller() {
    if (dirtyPollTimer) {
      clearInterval(dirtyPollTimer);
      dirtyPollTimer = 0;
    }
  }

  async function refreshDirtyStateNow() {
    if (!studioInstance) return st.dirty;
    try {
      const info = await studioInstance.getDocumentState();
      st.dirty = !!(info && info.dirty);
      syncPageState();
    } catch (_) {}
    return st.dirty;
  }

  async function confirmAction({ title, body, confirmText = '계속', danger = false }) {
    if (typeof api.confirm === 'function') {
      return !!(await api.confirm({ title, body, confirmText, danger }));
    }
    return window.confirm(body);
  }

  async function confirmDiscardIfDirty() {
    const dirty = await refreshDirtyStateNow();
    if (!dirty) return true;
    return confirmAction({
      title: '변경 내용 버리기',
      body: `"${st.docName}"에 저장하지 않은 변경 내용이 있습니다. 계속할까요?`,
      confirmText: '계속',
      danger: true,
    });
  }

  function abortPendingFetch() {
    if (activeFetchAbort) {
      try { activeFetchAbort.abort(); } catch (_) {}
      activeFetchAbort = null;
    }
  }

  function syncPageState() {
    if (!st.pageCtx) return;
    const isLibraryDoc = (st.sourceKind === 'paper' || st.sourceKind === 'collection') && !!st.attId;
    const meta = isLibraryDoc
      ? (st.docOwnerTitle || (st.sourceKind === 'collection' ? '컬렉션 첨부' : '논문 첨부'))
      : (st.sourceKind === 'local' ? '로컬 파일' : '새 문서');
    try {
      if (typeof st.pageCtx.setTitle === 'function') {
        st.pageCtx.setTitle(st.docName || DEFAULT_APP_TITLE, meta);
      }
      if (typeof st.pageCtx.setDirty === 'function') {
        st.pageCtx.setDirty(st.dirty, st.dirty ? `"${st.docName}"에 저장하지 않은 변경 내용이 있습니다.` : '');
      }
      if (typeof st.pageCtx.setBusy === 'function') {
        st.pageCtx.setBusy(st.saving || st.loadingDoc || !st.studioReady);
      }
    } catch (_) {}
  }

  async function getProtectionInfo(studio) {
    if (!studio || typeof studio.getSaveProtectionState !== 'function') return null;
    try {
      return await studio.getSaveProtectionState();
    } catch (_) {
      return null;
    }
  }

  async function exportCurrentBytes(format, { verifyHwp = false } = {}) {
    const studio = await ensureStudioMounted();
    const fmt = HWP_EXTS.has(format) ? format : 'hwpx';
    if (fmt === 'hwp') {
      if (verifyHwp && typeof studio.exportHwpVerify === 'function') {
        const verify = await studio.exportHwpVerify().catch(() => null);
        if (verify && verify.recovered === false) {
          throw new Error('HWP 재저장 검증에 실패해 원본 보호를 위해 저장을 중단했습니다. HWPX 사본으로 저장해 주세요.');
        }
        if (
          verify &&
          Number(verify.pageCountBefore) > 0 &&
          Number(verify.pageCountAfter) !== Number(verify.pageCountBefore)
        ) {
          const ok = await confirmAction({
            title: '페이지 수 변경 확인',
            body: `재저장 검증 중 페이지 수가 달라졌습니다 (${verify.pageCountBefore}쪽 → ${verify.pageCountAfter}쪽).\n원본에 덮어쓸까요? 취소를 누르면 '다른 이름으로'로 사본을 남길 수 있습니다.`,
            confirmText: '덮어쓰기',
            danger: true,
          });
          if (!ok) {
            const err = new Error('저장 취소');
            err.userCancelled = true;
            throw err;
          }
        }
      }
      return await studio.exportHwp();
    }
    if (fmt === 'hml') {
      const state = await studio.getHmlSaveState().catch(() => null);
      if (state && state.hmlSavable === false) {
        throw new Error('HML로 저장할 수 없는 요소가 포함되어 있습니다. HWPX 또는 HWP로 저장해 주세요.');
      }
      return await studio.exportHml();
    }
    return await studio.exportHwpx();
  }

  async function saveOverwriteLibrary() {
    if (st.saving) return;
    if (!canWriteLibrary()) {
      api.toast('쓰기 권한이 없어 서재에 저장할 수 없습니다. 내려받기를 이용해 주세요.', 'error');
      return;
    }
    if ((st.sourceKind !== 'paper' && st.sourceKind !== 'collection') || !st.attId) {
      openSaveAsModal();
      return;
    }

    const studio = await ensureStudioMounted().catch((err) => {
      api.toast((err && err.message) || '에디터가 준비되지 않았습니다.', 'error');
      return null;
    });
    if (!studio) return;

    try {
      const stateInfo = await studio.getDocumentState();
      if (
        stateInfo &&
        typeof stateInfo.documentEpoch === 'number' &&
        st.docEpoch !== null &&
        stateInfo.documentEpoch !== st.docEpoch
      ) {
        detachLibraryBindingOnExternalDocChange(stateInfo);
        openSaveAsModal();
        return;
      }
    } catch (_) {}

    const protection = await getProtectionInfo(studio);
    if (protection && protection.requiresPasswordForSave) {
      api.toast('암호가 설정된 문서는 서재 덮어쓰기를 지원하지 않습니다. 암호 보호를 유지하려면 에디터 메뉴의 암호 저장을 이용해 주세요.', 'error');
      return;
    }

    const fmt = HWP_EXTS.has(st.docExt) ? st.docExt : prefs.default_save_ext;
    const key = `${st.sourceKind}:${st.attId}`;
    if (!st.confirmedOverwriteKeys.has(key)) {
      const hwp3Note = protection && protection.loadedFormat === 'hwp3'
        ? '\n(HWP 3.0 문서는 저장 시 HWP 5.0 형식으로 변환됩니다.)'
        : '';
      const ok = await confirmAction({
        title: '원본 파일 덮어쓰기',
        body: `"${st.docName}" 원본 파일에 덮어씁니다.${hwp3Note}\n일부 특수 서식은 다시 저장할 때 달라질 수 있습니다. 원본을 남기려면 '다른 이름으로'를 사용해 주세요.\n\n계속 덮어쓸까요?`,
        confirmText: '덮어쓰기',
        danger: true,
      });
      if (!ok) return;
      st.confirmedOverwriteKeys.add(key);
    }

    st.saving = true;
    syncPageState();
    renderToolbar();
    try {
      const bytes = await exportCurrentBytes(fmt, { verifyHwp: fmt === 'hwp' });
      const params = new URLSearchParams({
        ext: fmt,
        name: st.docName,
      });
      if (st.docUpdatedAt) params.set('expected_updated_at', st.docUpdatedAt);
      const url = `/api/x/${ADDON_ID}/attachments/${encodeURIComponent(st.sourceKind)}/${encodeURIComponent(st.attId)}?${params.toString()}`;
      const res = await api.fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
      if (res.status === 409) {
        const err = await res.json().catch(() => ({}));
        api.toast(err.detail || '외부에서 파일이 변경되어 덮어쓰지 않았습니다. 사본으로 저장해 주세요.', 'error');
        openSaveAsModal();
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `저장 실패 (HTTP ${res.status})`);
      }
      const saved = await res.json();
      st.docName = saved.name || st.docName;
      st.docExt = saved.ext || fmt;
      st.docUpdatedAt = saved.updated_at || st.docUpdatedAt;
      st.dirty = false;
      try {
        if (studioInstance && typeof studioInstance.notifySaved === 'function') {
          await studioInstance.notifySaved(st.docName);
        }
      } catch (_) {}
      api.toast(`"${st.docName}" 저장 완료`, 'success');
      fetchAttachments();
    } catch (err) {
      if (err && err.userCancelled) return;
      api.toast((err && err.message) || '저장 중 오류가 발생했습니다.', 'error');
    } finally {
      st.saving = false;
      syncPageState();
      renderToolbar();
    }
  }

  async function saveAsNewLibraryAttachment() {
    if (st.saving) return;
    if (!canWriteLibrary()) {
      api.toast('쓰기 권한이 없어 서재에 저장할 수 없습니다.', 'error');
      return;
    }
    const kind = st.saveTargetKind === 'collection' ? 'collection' : 'paper';
    const ownerId = Number(st.saveTargetId);
    if (!Number.isFinite(ownerId) || ownerId <= 0) {
      api.toast('저장할 논문 또는 컬렉션을 선택해 주세요.', 'error');
      return;
    }

    const studio = await ensureStudioMounted().catch((err) => {
      api.toast((err && err.message) || '에디터가 준비되지 않았습니다.', 'error');
      return null;
    });
    if (!studio) return;

    const protection = await getProtectionInfo(studio);
    if (protection && protection.requiresPasswordForSave) {
      const ok = await confirmAction({
        title: '암호 해제 저장 확인',
        body: '암호가 설정된 문서입니다. 서재 사본 저장은 암호가 해제된 상태로 저장됩니다. 계속할까요?',
        confirmText: '계속',
        danger: true,
      });
      if (!ok) return;
    }

    const fmt = HWP_EXTS.has(st.saveFormat) ? st.saveFormat : prefs.default_save_ext;
    const rawName = String(st.saveFileName || '').trim() || `새 문서.${fmt}`;
    const finalName = replaceExt(rawName, fmt);

    st.saving = true;
    syncPageState();
    renderSaveModal();
    renderToolbar();
    try {
      const bytes = await exportCurrentBytes(fmt, { verifyHwp: false });
      const url = `/api/x/${ADDON_ID}/attachments/${encodeURIComponent(kind)}/${encodeURIComponent(ownerId)}?name=${encodeURIComponent(finalName)}&ext=${encodeURIComponent(fmt)}`;
      const res = await api.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `사본 저장 실패 (HTTP ${res.status})`);
      }
      const saved = await res.json();
      st.sourceKind = kind;
      st.attId = Number(saved.id);
      st.paperId = saved.paper_id || null;
      st.collectionId = saved.collection_id || null;
      st.activeAttachmentKey = `${kind}:${saved.id}`;
      st.confirmedOverwriteKeys.add(st.activeAttachmentKey);
      st.docName = saved.name || finalName;
      st.docExt = saved.ext || fmt;
      st.docUpdatedAt = saved.updated_at || '';
      st.docOwnerTitle = saved.owner_title || '';
      st.dirty = false;
      st.saveModalOpen = false;
      await captureCurrentDocEpoch(studio);
      try {
        if (studioInstance && typeof studioInstance.notifySaved === 'function') {
          await studioInstance.notifySaved(st.docName);
        }
      } catch (_) {}
      api.toast(`"${st.docName}" 사본 저장 완료`, 'success');
      fetchAttachments();
    } catch (err) {
      if (err && err.userCancelled) return;
      api.toast((err && err.message) || '사본 저장 중 오류가 발생했습니다.', 'error');
    } finally {
      st.saving = false;
      syncPageState();
      renderSaveModal();
      renderToolbar();
      renderInspectorList();
    }
  }

  async function downloadLocalCopy(format) {
    if (st.saving) return;
    const fmt = HWP_EXTS.has(format) ? format : (HWP_EXTS.has(st.docExt) ? st.docExt : prefs.default_save_ext);
    st.saving = true;
    syncPageState();
    renderToolbar();
    try {
      const bytes = await exportCurrentBytes(fmt, { verifyHwp: false });
      const outName = replaceExt(st.docName || '새 문서', fmt);
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = outName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      api.toast(`"${outName}" 내려받기 완료`, 'success');
    } catch (err) {
      if (err && err.userCancelled) return;
      api.toast((err && err.message) || '내려받기 중 오류가 발생했습니다.', 'error');
    } finally {
      st.saving = false;
      syncPageState();
      renderToolbar();
    }
  }

  async function createNewDocument() {
    if (!(await confirmDiscardIfDirty())) return;
    if (!(await ensurePageOpen())) {
      api.toast('에디터 화면을 열지 못했습니다.', 'error');
      return;
    }
    st.loadingDoc = true;
    syncPageState();
    renderOverlayState();
    try {
      const studio = await ensureStudioMounted();
      await studio.commands.execute('file:new-doc', {}, { allowDialog: true });
      st.sourceKind = 'new';
      st.attId = null;
      st.paperId = null;
      st.collectionId = null;
      st.activeAttachmentKey = '';
      st.docExt = prefs.default_save_ext;
      st.docName = `새 문서.${st.docExt}`;
      st.docUpdatedAt = '';
      st.docOwnerTitle = '';
      st.docLoaded = true;
      st.dirty = false;
      await captureCurrentDocEpoch(studio);
      if (prefs.auto_close_inspector && inspectorAlive()) {
        api.inspector.close();
      }
    } catch (err) {
      api.toast((err && err.message) || '새 문서를 만들지 못했습니다.', 'error');
    } finally {
      st.loadingDoc = false;
      syncPageState();
      renderOverlayState();
      renderToolbar();
      renderInspectorList();
    }
  }

  async function openLocalFile(file) {
    if (!file) return;
    const ext = normalizeExt(file.name, '');
    if (!HWP_EXTS.has(ext)) {
      api.toast('HWP, HWPX, HML 파일만 열 수 있습니다.', 'error');
      return;
    }
    if (!(await confirmDiscardIfDirty())) return;
    if (!(await ensurePageOpen())) {
      api.toast('에디터 화면을 열지 못했습니다.', 'error');
      return;
    }
    const seq = ++docLoadSeq;
    st.loadingDoc = true;
    syncPageState();
    renderOverlayState();
    try {
      const studio = await ensureStudioMounted();
      const buf = await file.arrayBuffer();
      if (seq !== docLoadSeq) return;
      await studio.loadFile(new Uint8Array(buf), file.name, { skipUnsavedGuard: true, suppressDialogs: true });
      if (seq !== docLoadSeq) return;
      st.sourceKind = 'local';
      st.attId = null;
      st.paperId = null;
      st.collectionId = null;
      st.activeAttachmentKey = '';
      st.docName = file.name;
      st.docExt = ext;
      st.docUpdatedAt = '';
      st.docOwnerTitle = '로컬 파일';
      st.docLoaded = true;
      st.dirty = false;
      await captureCurrentDocEpoch(studio);
      if (prefs.auto_close_inspector && inspectorAlive()) {
        api.inspector.close();
      }
    } catch (err) {
      api.toast((err && err.message) || '파일을 열지 못했습니다.', 'error');
    } finally {
      if (seq === docLoadSeq) {
        st.loadingDoc = false;
        syncPageState();
        renderOverlayState();
        renderToolbar();
        renderInspectorList();
      }
    }
  }

  async function openAttachmentItem(item) {
    if (!item || !item.id) return;
    if (!(await confirmDiscardIfDirty())) return;
    if (!(await ensurePageOpen())) {
      api.toast('에디터 화면을 열지 못했습니다.', 'error');
      return;
    }
    abortPendingFetch();
    const seq = ++docLoadSeq;
    const controller = new AbortController();
    activeFetchAbort = controller;
    st.loadingDoc = true;
    syncPageState();
    renderOverlayState();
    try {
      const [studio, res] = await Promise.all([
        ensureStudioMounted(),
        api.fetch(`/api/x/${ADDON_ID}/attachments/${encodeURIComponent(item.kind)}/${encodeURIComponent(item.id)}/raw`, {
          signal: controller.signal,
        }),
      ]);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || `문서를 불러오지 못했습니다 (HTTP ${res.status}).`);
      }
      const headerUpdatedAt = (res.headers && res.headers.get && res.headers.get('X-Attachment-Updated-At')) || '';
      const buf = await res.arrayBuffer();
      if (seq !== docLoadSeq) return;
      await studio.loadFile(new Uint8Array(buf), item.name || 'document.hwpx', {
        skipUnsavedGuard: true,
        suppressDialogs: true,
      });
      if (seq !== docLoadSeq) return;
      st.sourceKind = item.kind === 'collection' ? 'collection' : 'paper';
      st.attId = Number(item.id);
      st.paperId = item.paper_id || null;
      st.collectionId = item.collection_id || null;
      st.activeAttachmentKey = `${st.sourceKind}:${st.attId}`;
      st.docName = item.name || 'document.hwpx';
      st.docExt = normalizeExt(st.docName, item.ext || 'hwpx');
      st.docUpdatedAt = headerUpdatedAt || item.updated_at || '';
      st.docOwnerTitle = item.owner_title || '';
      st.docLoaded = true;
      st.dirty = false;
      await captureCurrentDocEpoch(studio);
      if (prefs.auto_close_inspector && inspectorAlive()) {
        api.inspector.close();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      api.toast((err && err.message) || '첨부문서를 열지 못했습니다.', 'error');
    } finally {
      if (activeFetchAbort === controller) activeFetchAbort = null;
      if (seq === docLoadSeq) {
        st.loadingDoc = false;
        syncPageState();
        renderOverlayState();
        renderToolbar();
        renderInspectorList();
      }
    }
  }

  async function fetchAttachments() {
    st.loadingList = true;
    renderInspectorList();
    try {
      const res = await api.fetch(`/api/x/${ADDON_ID}/attachments`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      st.attachments = Array.isArray(data.items) ? data.items : [];
    } catch (_) {
      st.attachments = [];
    } finally {
      st.loadingList = false;
      renderInspectorList();
    }
  }

  async function fetchSaveTargets(query = '') {
    st.saveTargetsLoading = true;
    renderSaveModal();
    try {
      const q = encodeURIComponent(String(query || '').trim());
      const res = await api.fetch(`/api/x/${ADDON_ID}/targets?q=${q}&limit=60`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const papers = Array.isArray(data.papers) ? data.papers : [];
      const collections = Array.isArray(data.collections) ? data.collections : [];
      papers.sort((a, b) => {
        const aCur = st.paperId && Number(a.id) === Number(st.paperId) ? 2 : (st.selectedPaperIds.has(Number(a.id)) ? 1 : 0);
        const bCur = st.paperId && Number(b.id) === Number(st.paperId) ? 2 : (st.selectedPaperIds.has(Number(b.id)) ? 1 : 0);
        return bCur - aCur;
      });
      collections.sort((a, b) => {
        const aCur = st.collectionId && Number(a.id) === Number(st.collectionId) ? 1 : 0;
        const bCur = st.collectionId && Number(b.id) === Number(st.collectionId) ? 1 : 0;
        return bCur - aCur;
      });
      st.saveTargets = {
        papers,
        collections,
        totalPapers: Number.isFinite(Number(data.total_papers)) ? Number(data.total_papers) : papers.length,
        totalCollections: Number.isFinite(Number(data.total_collections)) ? Number(data.total_collections) : collections.length,
      };
      const curList = st.saveTargetKind === 'collection' ? st.saveTargets.collections : st.saveTargets.papers;
      const existsInList = curList.some((x) => Number(x.id) === Number(st.saveTargetId));
      if (!existsInList) {
        if (st.collectionId && st.saveTargets.collections.some((x) => Number(x.id) === Number(st.collectionId))) {
          st.saveTargetKind = 'collection';
          st.saveTargetId = st.collectionId;
        } else if (st.paperId && st.saveTargets.papers.some((x) => Number(x.id) === Number(st.paperId))) {
          st.saveTargetKind = 'paper';
          st.saveTargetId = st.paperId;
        } else if (st.selectedPaperIds.size > 0) {
          const firstSel = Array.from(st.selectedPaperIds)[0];
          if (st.saveTargets.papers.some((x) => Number(x.id) === Number(firstSel))) {
            st.saveTargetKind = 'paper';
            st.saveTargetId = firstSel;
          }
        }
        const nextList = st.saveTargetKind === 'collection' ? st.saveTargets.collections : st.saveTargets.papers;
        if (!nextList.some((x) => Number(x.id) === Number(st.saveTargetId))) {
          st.saveTargetId = nextList.length ? nextList[0].id : null;
        }
      }
    } catch (_) {
      st.saveTargets = { papers: [], collections: [], totalPapers: 0, totalCollections: 0 };
    } finally {
      st.saveTargetsLoading = false;
      renderSaveModal();
    }
  }

  function openSaveAsModal(forcedFmt = '') {
    if (!canWriteLibrary()) {
      api.toast('쓰기 권한이 없어 서재에 저장할 수 없습니다. 내려받기를 이용해 주세요.', 'error');
      return;
    }
    st.saveFormat = HWP_EXTS.has(forcedFmt) ? forcedFmt : (HWP_EXTS.has(st.docExt) ? st.docExt : prefs.default_save_ext);
    st.saveFileName = replaceExt(st.docName || '새 문서', st.saveFormat);
    st.saveTargetKind = st.paperId ? 'paper' : 'collection';
    st.saveTargetId = st.paperId || st.collectionId || null;
    st.saveTargetQuery = '';
    st.saveModalOpen = true;
    renderSaveModal(true);
    fetchSaveTargets('');
  }

  function closeSaveAsModal() {
    if (targetSearchTimer) {
      clearTimeout(targetSearchTimer);
      targetSearchTimer = 0;
    }
    st.saveModalOpen = false;
    renderSaveModal();
  }

  function bindKeyListener() {
    if (keyListenerBound) return;
    keyListenerBound = true;
    window.addEventListener('keydown', onHostKeyDown);
  }

  function removeKeyListener() {
    if (!keyListenerBound) return;
    keyListenerBound = false;
    window.removeEventListener('keydown', onHostKeyDown);
  }

  function onHostKeyDown(e) {
    if (!st.pageActive) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 's') {
      e.preventDefault();
      if (st.saveModalOpen) {
        if (!st.saving && st.saveTargetId) saveAsNewLibraryAttachment();
        return;
      }
      if (e.shiftKey) openSaveAsModal();
      else saveOverwriteLibrary();
    } else if (e.key === 'Escape' && st.saveModalOpen) {
      e.preventDefault();
      closeSaveAsModal();
    }
  }

  let moreMenuEl = null;
  let moreMenuCleanup = null;

  function closeMoreMenu() {
    if (moreMenuCleanup) {
      try { moreMenuCleanup(); } catch (_) {}
      moreMenuCleanup = null;
    }
    if (moreMenuEl) {
      moreMenuEl.remove();
      moreMenuEl = null;
    }
    const bar = (st.pageCtx && st.pageCtx.toolbarEl) || (st.stageEl && st.stageEl.querySelector('[data-rhwpe-dock]'));
    const btn = bar && bar.querySelector('[data-rhwpe-more]');
    if (btn) {
      btn.classList.remove('is-active');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function openMoreMenu(anchorBtn) {
    if (!anchorBtn) return;
    if (moreMenuEl) {
      closeMoreMenu();
      return;
    }
    const rect = anchorBtn.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = `addon-${ADDON_ID} ax-rhwpe-more-menu`;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '문서 작업 더보기');
    const docDisabled = (st.saving || !st.studioReady) ? 'disabled' : '';
    const newDisabled = (st.saving || st.loadingDoc) ? 'disabled' : '';
    menu.innerHTML = `
      <button type="button" class="ax-rhwpe-more-item" role="menuitem" data-rhwpe-download ${docDisabled}>
        ${api.icon('download', 14)}
        <span>파일 내려받기 (.${esc(st.docExt || 'hwpx')})</span>
      </button>
      <div class="ax-rhwpe-more-sep" role="separator"></div>
      <button type="button" class="ax-rhwpe-more-item" role="menuitem" data-rhwpe-new ${newDisabled}>
        ${api.icon('plus', 14)}
        <span>새 문서</span>
      </button>
    `;
    menu.style.top = `${Math.round(rect.bottom + 6)}px`;
    menu.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    document.body.appendChild(menu);
    moreMenuEl = menu;
    anchorBtn.classList.add('is-active');
    anchorBtn.setAttribute('aria-expanded', 'true');

    menu.querySelector('[data-rhwpe-download]')?.addEventListener('click', () => {
      closeMoreMenu();
      downloadLocalCopy(st.docExt);
    });
    menu.querySelector('[data-rhwpe-new]')?.addEventListener('click', () => {
      closeMoreMenu();
      createNewDocument();
    });

    const onDown = (ev) => {
      if (menu.contains(ev.target) || anchorBtn.contains(ev.target)) return;
      closeMoreMenu();
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        closeMoreMenu();
        anchorBtn.focus();
      }
    };
    const onDismiss = () => closeMoreMenu();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    moreMenuCleanup = () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
    };
  }

  function renderToolbar() {
    closeMoreMenu();
    const bar = (st.pageCtx && st.pageCtx.toolbarEl) || (st.stageEl && st.stageEl.querySelector('[data-rhwpe-dock]'));
    if (!bar) return;

    const isLibraryDoc = (st.sourceKind === 'paper' || st.sourceKind === 'collection') && !!st.attId;
    const writable = canWriteLibrary();
    const saveTip = !writable
      ? '쓰기 권한이 없어 서재에 저장할 수 없습니다'
      : (isLibraryDoc ? `원본 첨부에 저장 (${MOD_KEY}+S)` : `서재에 저장 (${MOD_KEY}+S)`);
    const saveAsTip = !writable
      ? '쓰기 권한이 없어 서재에 저장할 수 없습니다'
      : `사본으로 저장 (${MOD_KEY}+Shift+S)`;

    bar.innerHTML = `
      <div class="addon-${ADDON_ID} ax-rhwpe-toolbar">
        <button type="button" class="ax-rhwpe-dock-btn ax-rhwpe-dock-save ${st.dirty ? 'is-dirty' : ''}" data-rhwpe-save ${st.saving || !st.studioReady || !writable ? 'disabled' : ''} aria-label="${esc(saveTip)}" data-tooltip="${esc(saveTip)}">
          ${st.dirty ? '<span class="ax-rhwpe-dirty-dot" aria-hidden="true"></span>' : ''}
          ${api.icon('save-pen', 14)}
          <span class="ax-rhwpe-btn-label">${st.saving ? '저장 중…' : (isLibraryDoc ? '저장' : '서재에 저장')}</span>
        </button>
        <button type="button" class="ax-rhwpe-dock-btn" data-rhwpe-save-as ${st.saving || !st.studioReady || !writable ? 'disabled' : ''} aria-label="${esc(saveAsTip)}" data-tooltip="${esc(saveAsTip)}">
          ${api.icon('file-plus-corner', 14)}
          <span class="ax-rhwpe-btn-label">다른 이름으로</span>
        </button>
        <button type="button" class="ax-rhwpe-dock-btn ax-rhwpe-dock-icon" data-rhwpe-more aria-haspopup="menu" aria-expanded="false" aria-label="내보내기 및 새 문서" data-tooltip="더보기">
          ${api.icon('ellipsis', 15)}
        </button>
        ${st.paperId ? `<button type="button" class="ax-rhwpe-dock-btn" data-rhwpe-open-paper aria-label="소속 논문 열기">${api.icon('external-link', 14)}<span class="ax-rhwpe-btn-label">소속 논문</span></button>` : ''}
      </div>
    `;

    bar.querySelector('[data-rhwpe-save]')?.addEventListener('click', () => saveOverwriteLibrary());
    bar.querySelector('[data-rhwpe-save-as]')?.addEventListener('click', () => openSaveAsModal());
    bar.querySelector('[data-rhwpe-more]')?.addEventListener('click', (e) => openMoreMenu(e.currentTarget));
    bar.querySelector('[data-rhwpe-open-paper]')?.addEventListener('click', () => {
      if (st.paperId && api.paper && typeof api.paper.openDetail === 'function') {
        api.paper.openDetail(st.paperId, { newTab: true });
      }
    });
  }

  function renderOverlayState() {
    if (!st.stageEl) return;
    const ov = st.stageEl.querySelector('[data-rhwpe-overlay]');
    if (!ov) return;

    if (st.studioError) {
      ov.hidden = false;
      ov.innerHTML = `
        <div class="ax-rhwpe-status-card is-error">
          <div class="ax-rhwpe-status-title">에디터를 열지 못했습니다</div>
          <div class="ax-rhwpe-status-desc">${esc(st.studioError)}</div>
          <button type="button" class="ax-rhwpe-btn ax-rhwpe-btn-primary" data-rhwpe-retry>다시 시도</button>
        </div>
      `;
      ov.querySelector('[data-rhwpe-retry]')?.addEventListener('click', () => {
        destroyStudio();
        ensureStudioMounted().catch(() => {});
      });
      return;
    }

    if (!st.studioReady || st.loadingDoc) {
      ov.hidden = false;
      ov.innerHTML = `
        <div class="ax-rhwpe-status-card">
          <div class="ax-rhwpe-spinner" aria-hidden="true"></div>
          <div class="ax-rhwpe-status-title">${st.loadingDoc ? '문서 여는 중…' : '에디터 준비 중…'}</div>
          <div class="ax-rhwpe-status-desc">잠시만 기다려 주세요.</div>
        </div>
      `;
      return;
    }

    ov.hidden = true;
    ov.innerHTML = '';
  }

  function setStageDragVisual(active) {
    if (!st.stageEl) return;
    st.stageEl.classList.toggle('is-dragover', active);
    const dropOv = st.stageEl.querySelector('[data-rhwpe-drop-overlay]');
    if (dropOv) dropOv.hidden = !active;
  }

  function renderSaveModal(focusName = false) {
    if (!st.stageEl) return;
    const host = st.stageEl.querySelector('[data-rhwpe-modal]');
    if (!host) return;
    if (!st.saveModalOpen) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    host.hidden = false;
    const list = st.saveTargetKind === 'collection' ? st.saveTargets.collections : st.saveTargets.papers;

    host.innerHTML = `
      <div class="ax-rhwpe-modal-backdrop" data-rhwpe-modal-close></div>
      <div class="ax-rhwpe-modal-dialog" role="dialog" aria-modal="true" aria-label="다른 이름으로 저장">
        <div class="ax-rhwpe-modal-head">
          <h3>다른 이름으로 저장</h3>
        </div>
        <div class="ax-rhwpe-modal-body">
          <label class="ax-rhwpe-field">
            <span>파일 이름</span>
            <input type="text" class="ax-rhwpe-input" data-rhwpe-save-name value="${esc(st.saveFileName)}" placeholder="문서 이름.hwpx" />
          </label>
          <div class="ax-rhwpe-field">
            <span>형식</span>
            <div class="ax-rhwpe-seg" role="radiogroup" aria-label="저장 형식">
              <button type="button" class="ax-rhwpe-seg-btn ${st.saveFormat === 'hwpx' ? 'is-active' : ''}" data-rhwpe-fmt="hwpx">HWPX</button>
              <button type="button" class="ax-rhwpe-seg-btn ${st.saveFormat === 'hwp' ? 'is-active' : ''}" data-rhwpe-fmt="hwp">HWP</button>
              <button type="button" class="ax-rhwpe-seg-btn ${st.saveFormat === 'hml' ? 'is-active' : ''}" data-rhwpe-fmt="hml">HML</button>
            </div>
          </div>
          <div class="ax-rhwpe-field">
            <span>저장 위치</span>
            <div class="ax-rhwpe-seg" role="tablist" aria-label="저장 위치">
              <button type="button" class="ax-rhwpe-seg-btn ${st.saveTargetKind === 'collection' ? 'is-active' : ''}" data-rhwpe-kind="collection">컬렉션 (${st.saveTargets.totalCollections ?? st.saveTargets.collections.length})</button>
              <button type="button" class="ax-rhwpe-seg-btn ${st.saveTargetKind === 'paper' ? 'is-active' : ''}" data-rhwpe-kind="paper">논문 (${st.saveTargets.totalPapers ?? st.saveTargets.papers.length})</button>
            </div>
          </div>
          <div class="ax-rhwpe-search-wrap">
            ${api.icon('search', 13)}
            <input type="search" class="ax-rhwpe-search-input" data-rhwpe-target-search value="${esc(st.saveTargetQuery)}" placeholder="컬렉션, 논문, 저자, 학술지 검색…" />
          </div>
          <div class="ax-rhwpe-target-list">
            ${st.saveTargetsLoading
              ? '<div class="ax-rhwpe-empty">불러오는 중…</div>'
              : (list.length === 0
                ? '<div class="ax-rhwpe-empty">표시할 항목이 없습니다.</div>'
                : list.map((t) => `
                  <button type="button" class="ax-rhwpe-target-item ${Number(st.saveTargetId) === Number(t.id) ? 'is-selected' : ''}" data-rhwpe-target-id="${esc(String(t.id))}">
                    <div class="ax-rhwpe-target-title">${esc(t.title)}</div>
                    ${t.meta ? `<div class="ax-rhwpe-target-meta">${esc(t.meta)}</div>` : ''}
                  </button>
                `).join('') + (() => {
                  const total = st.saveTargetKind === 'collection'
                    ? (st.saveTargets.totalCollections ?? list.length)
                    : (st.saveTargets.totalPapers ?? list.length);
                  return total > list.length
                    ? `<div class="ax-rhwpe-target-hint">최근 ${list.length}건 표시 중 · 검색으로 전체 ${total}건에서 찾을 수 있습니다.</div>`
                    : '';
                })())}
          </div>
        </div>
        <div class="ax-rhwpe-modal-foot">
          <button type="button" class="ax-rhwpe-btn" data-rhwpe-modal-close>취소</button>
          <button type="button" class="ax-rhwpe-btn ax-rhwpe-btn-primary" data-rhwpe-save-confirm ${st.saving || !st.saveTargetId ? 'disabled' : ''}>
            ${api.icon('save-pen', 13)}<span>${st.saving ? '저장 중…' : '저장'}</span>
          </button>
        </div>
      </div>
    `;

    host.querySelectorAll('[data-rhwpe-modal-close]').forEach((el) => {
      el.addEventListener('click', () => closeSaveAsModal());
    });
    const nameInput = host.querySelector('[data-rhwpe-save-name]');
    nameInput?.addEventListener('input', (e) => {
      st.saveFileName = e.target.value;
    });
    nameInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !st.saving && st.saveTargetId) {
        e.preventDefault();
        saveAsNewLibraryAttachment();
      }
    });
    host.querySelectorAll('[data-rhwpe-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        st.saveFormat = btn.dataset.rhwpeFmt;
        st.saveFileName = replaceExt(st.saveFileName || st.docName, st.saveFormat);
        renderSaveModal();
      });
    });
    host.querySelectorAll('[data-rhwpe-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        st.saveTargetKind = btn.dataset.rhwpeKind;
        const nextList = st.saveTargetKind === 'collection' ? st.saveTargets.collections : st.saveTargets.papers;
        st.saveTargetId = nextList.length ? nextList[0].id : null;
        renderSaveModal();
      });
    });
    host.querySelector('[data-rhwpe-target-search]')?.addEventListener('input', (e) => {
      st.saveTargetQuery = e.target.value;
      if (targetSearchTimer) clearTimeout(targetSearchTimer);
      targetSearchTimer = window.setTimeout(() => fetchSaveTargets(st.saveTargetQuery), 220);
    });
    host.querySelectorAll('[data-rhwpe-target-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        st.saveTargetId = Number(btn.dataset.rhwpeTargetId);
        renderSaveModal();
      });
    });
    host.querySelector('[data-rhwpe-save-confirm]')?.addEventListener('click', () => saveAsNewLibraryAttachment());

    if (focusName && nameInput) {
      nameInput.focus();
      const dotIdx = nameInput.value.lastIndexOf('.');
      if (dotIdx > 0) nameInput.setSelectionRange(0, dotIdx);
      else nameInput.select();
    }
  }

  function mountStage(bodyEl, ctx) {
    loadPrefs();
    st.pageCtx = ctx;
    st.pageActive = true;
    if (ctx && typeof ctx.setInspector === 'function') {
      ctx.setInspector(() => openInspector());
    }
    stageDragDepth = 0;
    const hasNativeToolbar = !!(ctx && ctx.toolbarEl);
    bodyEl.innerHTML = `
      <section class="addon-${ADDON_ID} ax-rhwpe-stage" data-addon-dropzone="1">
        ${hasNativeToolbar ? '' : '<div class="ax-rhwpe-dock" data-rhwpe-dock></div>'}
        <div class="ax-rhwpe-canvas-wrap">
          <div class="ax-rhwpe-frame-host" data-rhwpe-frame-host></div>
          <div class="ax-rhwpe-overlay" data-rhwpe-overlay hidden></div>
          <div class="ax-rhwpe-drop-overlay" data-rhwpe-drop-overlay hidden>
            <div class="ax-rhwpe-status-card">
              ${api.icon('upload', 22)}
              <div class="ax-rhwpe-status-title">파일을 놓아 열기</div>
              <div class="ax-rhwpe-status-desc">HWP · HWPX · HML</div>
            </div>
          </div>
        </div>
        <div class="ax-rhwpe-modal" data-rhwpe-modal hidden></div>
      </section>
    `;
    st.stageEl = bodyEl.querySelector('.ax-rhwpe-stage');
    st.frameHostEl = bodyEl.querySelector('[data-rhwpe-frame-host]');

    st.stageEl.addEventListener('dragenter', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stageDragDepth++;
      setStageDragVisual(true);
    });
    st.stageEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    st.stageEl.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stageDragDepth = Math.max(0, stageDragDepth - 1);
      if (stageDragDepth === 0) setStageDragVisual(false);
    });
    st.stageEl.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stageDragDepth = 0;
      setStageDragVisual(false);
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) openLocalFile(file);
    });

    bindKeyListener();
    bindThemeObserver();
    syncPageState();
    renderToolbar();
    renderOverlayState();
    ensureStudioMounted().catch(() => {});
  }

  function syncSelectedPapers(explicitIds) {
    st.selectedPaperIds.clear();
    const ids = Array.isArray(explicitIds)
      ? explicitIds
      : (api.selection && typeof api.selection.paperIds === 'function' ? api.selection.paperIds() : []);
    (ids || []).forEach((id) => {
      const n = Number(id);
      if (Number.isFinite(n) && n > 0) st.selectedPaperIds.add(n);
    });
  }

  function bindSelectionListener() {
    if (st.unsubSel || !api.selection || typeof api.selection.onChange !== 'function') return;
    st.unsubSel = api.selection.onChange((ids) => {
      syncSelectedPapers(ids);
      renderInspectorList();
    });
  }

  function syncInspectorFooter() {
    if (!inspectorAlive() || !inspPanel || typeof inspPanel.setFooter !== 'function') return;
    const btns = [];
    if (!st.pageActive) {
      btns.push({
        label: '넓게 보기',
        align: 'left',
        kind: 'primary',
        onClick: () => ensurePageOpen(),
      });
    }
    btns.push({ label: '닫기', onClick: () => api.inspector.close() });
    inspPanel.setFooter(btns);
  }

  function openInspector() {
    if (!api.inspector || typeof api.inspector.open !== 'function') return;
    loadPrefs();
    bindSelectionListener();
    api.inspector.open({
      render(el, panel) {
        inspHost = el;
        inspPanel = panel || null;
        el.innerHTML = `
          <div class="addon-${ADDON_ID} ax-rhwpe-panel" data-addon-dropzone="1">
            <div class="ax-rhwpe-section">
              <div class="ax-rhwpe-quick-row">
                <button type="button" class="ax-rhwpe-btn ax-rhwpe-btn-primary ax-rhwpe-insp-new-btn" data-rhwpe-insp-new>
                  ${api.icon('file-plus-corner', 14)}<span>새 문서</span>
                </button>
              </div>
              <div class="ax-rhwpe-dropzone" data-rhwpe-dropzone tabindex="0" role="button" aria-label="파일 열기">
                <div class="ax-rhwpe-dropzone-title">${api.icon('upload', 14)}<span>파일 열기</span></div>
                <div class="ax-rhwpe-dropzone-sub">HWP · HWPX · HML 끌어놓기 또는 선택</div>
                <input type="file" accept=".hwp,.hwpx,.hml" data-rhwpe-file-input hidden />
              </div>
            </div>

            <div class="ax-rhwpe-section ax-rhwpe-section-grow">
              <div class="ax-rhwpe-section-head">
                <span class="ax-rhwpe-section-title">서재 연결 문서</span>
                <div class="ax-rhwpe-section-actions">
                  <span class="ax-rhwpe-count-badge" data-rhwpe-count>0</span>
                  <button type="button" class="ax-rhwpe-btn ax-rhwpe-btn-icon" data-rhwpe-refresh data-tooltip="목록 새로고침" aria-label="목록 새로고침">
                    ${api.icon('refresh-cw', 13)}
                  </button>
                </div>
              </div>
              <div class="ax-rhwpe-search-wrap">
                ${api.icon('search', 13)}
                <input type="search" class="ax-rhwpe-search-input" data-rhwpe-filter value="${esc(st.filterQuery)}" placeholder="파일명, 논문, 컬렉션 검색…" aria-label="연결 문서 검색" />
                <button type="button" class="ax-rhwpe-search-clear" data-rhwpe-filter-clear aria-label="검색어 지우기" ${st.filterQuery ? '' : 'hidden'}>
                  ${api.icon('x', 12)}
                </button>
              </div>
              <div class="ax-rhwpe-filter-row">
                <div class="ax-rhwpe-chip-group" role="group" aria-label="형식 필터">
                  <button type="button" class="ax-rhwpe-chip ${st.filterExt === 'all' ? 'is-active' : ''}" data-rhwpe-ext-filter="all">전체</button>
                  <button type="button" class="ax-rhwpe-chip ${st.filterExt === 'hwpx' ? 'is-active' : ''}" data-rhwpe-ext-filter="hwpx">HWPX</button>
                  <button type="button" class="ax-rhwpe-chip ${st.filterExt === 'hwp' ? 'is-active' : ''}" data-rhwpe-ext-filter="hwp">HWP</button>
                  <button type="button" class="ax-rhwpe-chip ${st.filterExt === 'hml' ? 'is-active' : ''}" data-rhwpe-ext-filter="hml">HML</button>
                </div>
                <select class="ax-rhwpe-sort-select" data-rhwpe-sort aria-label="정렬 기준">
                  <option value="updated" ${st.sortBy === 'updated' ? 'selected' : ''}>최근 수정순</option>
                  <option value="name" ${st.sortBy === 'name' ? 'selected' : ''}>이름순</option>
                  <option value="size" ${st.sortBy === 'size' ? 'selected' : ''}>크기순</option>
                </select>
              </div>
              <div class="ax-rhwpe-panel-list" data-rhwpe-list></div>
            </div>
          </div>
        `;

        const fileInput = el.querySelector('[data-rhwpe-file-input]');
        const dropzone = el.querySelector('[data-rhwpe-dropzone]');
        const filterInput = el.querySelector('[data-rhwpe-filter]');
        const clearBtn = el.querySelector('[data-rhwpe-filter-clear]');

        el.querySelector('[data-rhwpe-insp-new]')?.addEventListener('click', () => createNewDocument());
        el.querySelector('[data-rhwpe-refresh]')?.addEventListener('click', () => fetchAttachments());

        dropzone?.addEventListener('click', () => fileInput && fileInput.click());
        dropzone?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput && fileInput.click();
          }
        });
        dropzone?.addEventListener('dragover', (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.add('is-dragover');
        });
        dropzone?.addEventListener('dragleave', (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.remove('is-dragover');
        });
        dropzone?.addEventListener('drop', (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.remove('is-dragover');
          const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) openLocalFile(f);
        });

        fileInput?.addEventListener('change', (e) => {
          const f = e.target.files && e.target.files[0];
          e.target.value = '';
          if (f) openLocalFile(f);
        });

        filterInput?.addEventListener('input', (e) => {
          st.filterQuery = e.target.value || '';
          if (clearBtn) clearBtn.hidden = !st.filterQuery;
          renderInspectorList();
        });
        clearBtn?.addEventListener('click', () => {
          st.filterQuery = '';
          if (filterInput) {
            filterInput.value = '';
            filterInput.focus();
          }
          clearBtn.hidden = true;
          renderInspectorList();
        });

        el.querySelectorAll('[data-rhwpe-ext-filter]').forEach((btn) => {
          btn.addEventListener('click', () => {
            st.filterExt = btn.dataset.rhwpeExtFilter || 'all';
            el.querySelectorAll('[data-rhwpe-ext-filter]').forEach((b) => {
              b.classList.toggle('is-active', b.dataset.rhwpeExtFilter === st.filterExt);
            });
            renderInspectorList();
          });
        });

        el.querySelector('[data-rhwpe-sort]')?.addEventListener('change', (e) => {
          st.sortBy = e.target.value || 'updated';
          renderInspectorList();
        });

        syncInspectorFooter();
        renderInspectorList();
        renderToolbar();
        fetchAttachments();
      },
      onClose() {
        inspHost = null;
        inspPanel = null;
        renderToolbar();
      },
    });
  }

  function renderInspectorList() {
    if (!inspHost || !inspHost.isConnected) return;
    const listEl = inspHost.querySelector('[data-rhwpe-list]');
    const countEl = inspHost.querySelector('[data-rhwpe-count]');
    const refreshBtn = inspHost.querySelector('[data-rhwpe-refresh]');
    if (refreshBtn) refreshBtn.disabled = !!st.loadingList;
    if (!listEl) return;

    const q = st.filterQuery.trim().toLowerCase();
    const extFilter = st.filterExt;
    const filtered = st.attachments.filter((item) => {
      if (extFilter !== 'all' && String(item.ext || '').toLowerCase() !== extFilter) return false;
      if (!q) return true;
      return `${item.name} ${item.owner_title} ${item.owner_meta}`.toLowerCase().includes(q);
    });

    if (countEl) {
      const isFiltered = !!q || extFilter !== 'all';
      countEl.textContent = isFiltered
        ? `${filtered.length}/${st.attachments.length}`
        : String(st.attachments.length);
    }

    if (st.loadingList && st.attachments.length === 0) {
      listEl.innerHTML = '<div class="ax-rhwpe-empty">불러오는 중…</div>';
      return;
    }
    if (st.attachments.length === 0) {
      listEl.innerHTML = '<div class="ax-rhwpe-empty">서재에 연결 문서가 없습니다.</div>';
      return;
    }
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="ax-rhwpe-empty">일치하는 문서가 없습니다.</div>';
      return;
    }

    filtered.sort((a, b) => {
      const aSel = a.paper_id && st.selectedPaperIds.has(Number(a.paper_id)) ? 1 : 0;
      const bSel = b.paper_id && st.selectedPaperIds.has(Number(b.paper_id)) ? 1 : 0;
      if (bSel !== aSel) return bSel - aSel;
      if (st.sortBy === 'name') {
        return String(a.name || '').localeCompare(String(b.name || ''), 'ko');
      }
      if (st.sortBy === 'size') {
        return Number(b.file_size || 0) - Number(a.file_size || 0);
      }
      const timeCmp = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      if (timeCmp !== 0) return timeCmp;
      return Number(b.id || 0) - Number(a.id || 0);
    });

    listEl.innerHTML = filtered.map((item, idx) => {
      const key = `${item.kind}:${item.id}`;
      const active = key === st.activeAttachmentKey;
      const selectedPaper = item.paper_id && st.selectedPaperIds.has(Number(item.paper_id));
      const pill = active
        ? '<span class="ax-rhwpe-pill">열림</span>'
        : (selectedPaper ? '<span class="ax-rhwpe-pill">선택됨</span>' : '');
      const metaRight = [formatShortDate(item.updated_at), formatBytes(item.file_size)].filter(Boolean).join(' · ');
      return `
        <button type="button" class="ax-rhwpe-item ${active ? 'is-active' : ''} ${selectedPaper ? 'is-selected-paper' : ''}" data-rhwpe-item-idx="${idx}">
          <div class="ax-rhwpe-item-top">
            <span class="ax-rhwpe-ext">${esc((item.ext || '').toUpperCase())}</span>
            <span class="ax-rhwpe-item-name">${esc(item.name)}</span>
            ${pill}
          </div>
          <div class="ax-rhwpe-item-meta">
            <span>${esc(item.owner_title)}</span>
            ${metaRight ? `<span class="ax-rhwpe-item-size">${esc(metaRight)}</span>` : ''}
          </div>
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('[data-rhwpe-item-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = filtered[Number(btn.dataset.rhwpeItemIdx)];
        if (item) openAttachmentItem(item);
      });
    });
  }

  function renderSettings(el, panel) {
    loadPrefs();
    el.innerHTML = `
      <div class="settings-side-panel ssp-detail addon-panel addon-${ADDON_ID} ax-rhwpe-settings">
        <div class="settings-rows-group">
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">렌더링 엔진</span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwpe-set-select="renderer" aria-label="렌더링 엔진">
                <option value="auto" ${prefs.renderer === 'auto' ? 'selected' : ''}>자동</option>
                <option value="canvas2d" ${prefs.renderer === 'canvas2d' ? 'selected' : ''}>Canvas 2D</option>
                <option value="canvaskit" ${prefs.renderer === 'canvaskit' ? 'selected' : ''}>CanvasKit (Skia)</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">새 문서 기본 형식</span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwpe-set-select="default_save_ext" aria-label="새 문서 기본 형식">
                <option value="hwpx" ${prefs.default_save_ext === 'hwpx' ? 'selected' : ''}>HWPX</option>
                <option value="hwp" ${prefs.default_save_ext === 'hwp' ? 'selected' : ''}>HWP</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">연결 문서 열기</span>
            </div>
            <div class="settings-row-control">
              <select class="settings-select" data-rhwpe-set-select="open_link_mode" aria-label="연결 문서 열기">
                <option value="auto" ${prefs.open_link_mode === 'auto' ? 'selected' : ''}>자동 (뷰어 없을 때만)</option>
                <option value="always" ${prefs.open_link_mode === 'always' ? 'selected' : ''}>항상 에디터로 열기</option>
                <option value="off" ${prefs.open_link_mode === 'off' ? 'selected' : ''}>사용 안 함</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">문서 열 때 목록 닫기</span>
            </div>
            <div class="settings-row-control ax-rhwpe-switch-cell">
              <button type="button" class="pd-switch ${prefs.auto_close_inspector ? 'is-on' : ''}" role="switch" aria-checked="${prefs.auto_close_inspector}" aria-label="문서 열 때 목록 닫기" data-rhwpe-set-switch="auto_close_inspector">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">에디터 메뉴바 표시</span>
            </div>
            <div class="settings-row-control ax-rhwpe-switch-cell">
              <button type="button" class="pd-switch ${prefs.show_menu ? 'is-on' : ''}" role="switch" aria-checked="${prefs.show_menu}" aria-label="에디터 메뉴바 표시" data-rhwpe-set-switch="show_menu">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">에디터 상태표시줄 표시</span>
            </div>
            <div class="settings-row-control ax-rhwpe-switch-cell">
              <button type="button" class="pd-switch ${prefs.show_statusbar ? 'is-on' : ''}" role="switch" aria-checked="${prefs.show_statusbar}" aria-label="에디터 상태표시줄 표시" data-rhwpe-set-switch="show_statusbar">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title">눈금자 표시</span>
            </div>
            <div class="settings-row-control ax-rhwpe-switch-cell">
              <button type="button" class="pd-switch ${prefs.show_rulers ? 'is-on' : ''}" role="switch" aria-checked="${prefs.show_rulers}" aria-label="눈금자 표시" data-rhwpe-set-switch="show_rulers">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    el.querySelectorAll('[data-rhwpe-set-select]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const key = sel.dataset.rhwpeSetSelect;
        prefs[key] = sel.value;
        if (!writeLocalPrefs()) {
          api.toast('이 브라우저에 설정을 저장할 수 없습니다.', 'error');
          return;
        }
        if (key === 'renderer') {
          api.toast('렌더링 엔진 변경은 에디터를 다시 열면 적용됩니다.', 'info');
        } else if (key === 'open_link_mode') {
          syncAttachmentOpener();
          if (prefs.open_link_mode === 'always' && isViewerAddonActive()) {
            api.toast('한글문서 뷰어가 켜져 있으면 뷰어가 우선될 수 있습니다.', 'info');
          }
        }
      });
    });

    el.querySelectorAll('[data-rhwpe-set-switch]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.rhwpeSetSwitch;
        const on = !btn.classList.contains('is-on');
        prefs[key] = on;
        if (!writeLocalPrefs()) {
          prefs[key] = !on;
          api.toast('이 브라우저에 설정을 저장할 수 없습니다.', 'error');
          return;
        }
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', String(on));
        if ((key === 'show_menu' || key === 'show_statusbar') && studioInstance && studioInstance.chrome) {
          try {
            await studioInstance.chrome.set({ menu: prefs.show_menu, statusbar: prefs.show_statusbar });
          } catch (_) {}
        } else if (key === 'show_rulers') {
          syncRulersToStudio();
        }
      });
    });

    if (panel && typeof panel.setFooter === 'function') {
      panel.setFooter([{ label: '닫기', onClick: () => panel.close() }]);
    }
  }

  loadPrefs();
  syncAttachmentOpener();

  return {
    onLaunch(ctx) {
      const pid = (ctx && ctx.paperId) || (ctx && ctx.paperIds && ctx.paperIds[0]) || null;
      if (pid) syncSelectedPapers([pid]);
      else syncSelectedPapers();
      loadPrefs();
      syncAttachmentOpener();
      openInspector();
    },

    settingsPanel: {
      render: renderSettings,
    },

    pageView: {
      layout: 'canvas',
      toolbar_mode: 'docked',
      render(bodyEl, ctx) {
        mountStage(bodyEl, ctx);
      },
      onActivate(ctx) {
        st.pageCtx = ctx;
        st.pageActive = true;
        if (ctx && typeof ctx.setInspector === 'function') {
          ctx.setInspector(() => openInspector());
        }
        syncAttachmentOpener();
        syncThemeToStudio();
        syncPageState();
        renderToolbar();
        syncInspectorFooter();
      },
      openInspector() {
        openInspector();
      },
      onDeactivate() {
        st.pageActive = false;
        closeMoreMenu();
        syncInspectorFooter();
      },
      onRefresh() {
        fetchAttachments();
      },
      onClose() {
        st.pageActive = false;
        closeMoreMenu();
        stageDragDepth = 0;
        abortPendingFetch();
        docLoadSeq++;
        removeKeyListener();
        disconnectThemeObserver();
        closeSaveAsModal();
        destroyStudio();
        st.sourceKind = 'new';
        st.attId = null;
        st.paperId = null;
        st.collectionId = null;
        st.activeAttachmentKey = '';
        st.docName = `새 문서.${prefs.default_save_ext}`;
        st.docExt = prefs.default_save_ext;
        st.docEpoch = null;
        st.docUpdatedAt = '';
        st.docOwnerTitle = '';
        st.docLoaded = false;
        st.dirty = false;
        st.confirmedOverwriteKeys.clear();
        st.stageEl = null;
        st.frameHostEl = null;
        st.pageCtx = null;
        syncInspectorFooter();
        if (st.unsubSel) {
          try { st.unsubSel(); } catch (_) {}
          st.unsubSel = null;
        }
        renderInspectorList();
      },
    },
  };
});
