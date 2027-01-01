import { lazy, Suspense, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { MessageCircleQuestion, Loader } from 'lucide-react';
import './App.css';
import Header from './components/Header';
import Welcome from './components/Welcome';
import ChatInput from './components/ChatInput';
import Drawer from './components/Drawer';
import AttachSheet from './components/AttachSheet';
import ModelSheet from './components/ModelSheet';
import QuestionSheet from './components/QuestionSheet';
import AuthGate from './components/AuthGate';
import { isEditableImage } from './services/imageEdit';

const preloadChatView = () => import('./components/ChatView');
const ChatView = lazy(preloadChatView);
const SettingsSheet = lazy(() => import('./components/SettingsSheet'));
const AccountSheet = lazy(() => import('./components/AccountSheet'));
const ImageEditor = lazy(() => import('./components/ImageEditor'));
const ImageLightbox = lazy(() => import('./components/ImageLightbox'));
const LibraryView = lazy(() => import('./components/LibraryView'));
import { installNativeImeBridge } from './utils/nativeIme';
import {
  applyThoughtToParts, applyStepToParts, applyDeltaToParts, appendFooterToParts, finalizePartsOnDone,
} from './utils/messageParts';
import { useChats, newId } from './hooks/useChats';
import {
  apiStatus, authCheck, AUTH_EVENT, startChatStream, resumeChatStream, formatDone,
  stopChat as apiStopChat, prewarmChat, answerQuestion as apiAnswerQuestion, deleteChatOnServer, cachedModels, loadModels,
  getAdminChats, getAdminChat, updateAdminChat, sleepAdminChat, updateModelLocks, adminLogin,
} from './services/ai';
import {
  MODELS, KIRO_MODELS, API_MODELS, DEFAULT_PROVIDER, DEFAULT_MODEL, DEFAULT_KIRO_MODEL, DEFAULT_API_MODEL, DEFAULT_UPLOAD_LIMITS,
} from './data/models';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

export default function App() {
  const { chats, createChat, addMessage, updateLastMessage, updateLastUserMessage, togglePin, renameChat, setChatModel, deleteChat } = useChats();
  const [authed, setAuthed] = useState(null); // null = cek, false = minta token, true = boleh
  const [activeId, setActiveId] = useState(null);
  const [activeSection, setActiveSection] = useState('chat'); // 'chat' | 'artifacts' | 'droply'
  const [libRefreshTick, setLibRefreshTick] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheet, setSheet] = useState(null); // 'attach' | 'model' | null
  // provider & model default untuk chat BARU (= pilihan terakhir saat mulai obrolan baru)
  const [provider, setProvider] = useState(() => {
    const saved = localStorage.getItem('provider');
    return saved === 'kiro' || saved === 'api' ? saved : DEFAULT_PROVIDER;
  });
  const [model, setModel] = useState(() => localStorage.getItem('model') || DEFAULT_MODEL);
  const [kiroModel, setKiroModel] = useState(() => localStorage.getItem('kiro_model') || DEFAULT_KIRO_MODEL);
  const [apiModel, setApiModel] = useState(() => localStorage.getItem('api_model') || DEFAULT_API_MODEL);
  const [models, setModels] = useState(() => cachedModels('agy')?.list || MODELS);
  const [kiroModels, setKiroModels] = useState(() => cachedModels('kiro')?.list || KIRO_MODELS);
  const [apiModels, setApiModels] = useState(() => cachedModels('api')?.list || API_MODELS);
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const [kiroModelsRefreshing, setKiroModelsRefreshing] = useState(false);
  const [apiModelsRefreshing, setApiModelsRefreshing] = useState(false);
  const [attachments, setAttachments] = useState([]);
  const [attachError, setAttachError] = useState('');
  // Foto yang sedang dibuka di editor: { item, index } — index null = foto baru, angka = lampiran yang diedit ulang
  const [editing, setEditing] = useState(null);
  // Lampiran gambar yang sedang dibuka di lightbox (objek lampiran, bukan index, supaya aman saat daftar berubah)
  const [preview, setPreview] = useState(null);
  // status proses per chat (bukan global), supaya tombol stop tidak ikut ke chat lain
  const [loadingIds, setLoadingIds] = useState(() => new Set());
  // pertanyaan interaktif AI (ask_question) yang sedang menunggu jawaban per chat: { [chatId]: question }
  const [pendingQuestions, setPendingQuestions] = useState({});
  // ID pertanyaan yang sedang diminimize user agar bisa membaca chat sebelum menjawab
  const [dismissedQuestionId, setDismissedQuestionId] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [mountedLazy, setMountedLazy] = useState({ settings: false, account: false });
  const [account, setAccount] = useState(null);
  const appRef = useRef(null);
  const edgeSwipeRef = useRef(null);
  // Daftar chat dari VPS khusus mode admin (disimpan di memori saja, TIDAK pernah ditulis ke localStorage)
  const [adminChats, setAdminChats] = useState([]);
  const [adminRefreshing, setAdminRefreshing] = useState(false);
  const [loadingChatId, setLoadingChatId] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') || 'system');
  const [font, setFont] = useState(() => localStorage.getItem('font') || 'Default');
  const abortRef = useRef(new Map()); // chatId -> { controller, isServer }
  const draftChatIdRef = useRef(null); // pre-allocated ID untuk prewarm obrolan baru saat user mulai mengetik
  const prewarmKeyRef = useRef('');    // dedupe panggilan prewarm yang identik
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const localChatsRef = useRef(chats);
  localChatsRef.current = chats;
  const adminChatsRef = useRef(adminChats);
  adminChatsRef.current = adminChats;
  const isAdminView = !!account?.isAdmin && !!account?.adminEnabled;
  const isAdminViewRef = useRef(isAdminView);
  isAdminViewRef.current = isAdminView;
  const visibleChats = isAdminView ? adminChats : chats;
  const activeQuestion = activeId ? (pendingQuestions[activeId] || null) : null;
  const questionOpen = !!activeQuestion && dismissedQuestionId !== activeQuestion.id;
  const questionOpenRef = useRef({ open: false, id: null });
  questionOpenRef.current = { open: questionOpen, id: activeQuestion?.id || null };
  const setChatLoading = useCallback((id, on) => setLoadingIds(prev => {
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  }), []);
  const clearChatQuestion = useCallback((id, qid = null) => {
    setPendingQuestions(prev => {
      if (!prev[id]) return prev;
      if (qid && prev[id].id !== qid) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const updateAdminChatState = useCallback((id, fn) => {
    setAdminChats(cs => cs.map(c => (c.id === id ? fn(c) : c)));
  }, []);

  const storeAddMessage = useCallback((id, msg, isServer) => {
    if (isServer) {
      updateAdminChatState(id, c => ({
        ...c,
        messages: [...(c.messages || []), { id: newId(), ...msg }],
        updatedAt: Date.now(),
        loaded: true,
      }));
    } else {
      addMessage(id, msg);
    }
  }, [addMessage, updateAdminChatState]);

  const storeUpdateLastMessage = useCallback((id, fn, isServer) => {
    if (isServer) {
      updateAdminChatState(id, c => {
        const list = c.messages || [];
        if (!list.length) return c;
        const ms = list.slice();
        ms[ms.length - 1] = fn(ms[ms.length - 1]);
        return { ...c, messages: ms, updatedAt: Date.now() };
      });
    } else {
      updateLastMessage(id, fn);
    }
  }, [updateLastMessage, updateAdminChatState]);

  const storeUpdateLastUserMessage = useCallback((id, fn, isServer) => {
    if (isServer) {
      updateAdminChatState(id, c => {
        const list = c.messages || [];
        const k = list.map(m => m.role).lastIndexOf('user');
        if (k < 0) return c;
        const ms = list.slice();
        ms[k] = fn(ms[k]);
        return { ...c, messages: ms };
      });
    } else {
      updateLastUserMessage(id, fn);
    }
  }, [updateLastUserMessage, updateAdminChatState]);

  // ---- auth ----
  useEffect(() => {
    authCheck().then(r => setAuthed(!!r.authed)).catch(() => setAuthed(false));
    const onAuth = () => setAuthed(false);
    window.addEventListener(AUTH_EVENT, onAuth);
    return () => window.removeEventListener(AUTH_EVENT, onAuth);
  }, []);

  // Terapkan tema ke <html>, sinkronkan <meta name="theme-color">, dan kabari APK Android (status/nav bar)
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    localStorage.setItem('theme', theme);
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const syncChrome = () => {
      const dark = theme === 'dark' || (theme === 'system' && !!mq?.matches);
      const bg = dark ? '#171614' : '#faf9f5';
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', bg);
      try { window.AntiGPTNative?.setTheme?.(bg, dark); } catch {}
    };
    syncChrome();
    if (theme === 'system' && mq?.addEventListener) {
      mq.addEventListener('change', syncChrome);
      return () => mq.removeEventListener('change', syncChrome);
    }
  }, [theme]);

  // Sinkronisasi animasi keyboard (IME) per-frame dari APK Android
  useEffect(() => installNativeImeBridge(), []);

  // Preload chunk ChatView + Markdown di waktu luang setelah layar awal tampil agar buka chat tetap instan
  useEffect(() => {
    if (authed !== true) return;
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => { preloadChatView().catch(() => {}); }, { timeout: 1500 });
      return () => window.cancelIdleCallback?.(id);
    }
    const t = setTimeout(() => { preloadChatView().catch(() => {}); }, 350);
    return () => clearTimeout(t);
  }, [authed]);

  // Handler tombol Back Android (dipanggil oleh APK native sebelum keluar)
  const uiLayersRef = useRef({});
  uiLayersRef.current = { editing, preview, questionOpen, activeQuestionId: activeQuestion?.id || null, settingsOpen, accountOpen, sheet, drawerOpen, activeSection };
  useEffect(() => {
    window.__antigptHandleBack = () => {
      const ev = new CustomEvent('antigpt:back', { cancelable: true });
      window.dispatchEvent(ev);
      if (ev.defaultPrevented) return true;
      const s = uiLayersRef.current;
      if (s.editing) { setEditing(null); return true; }
      if (s.preview) { setPreview(null); return true; }
      if (s.questionOpen && s.activeQuestionId) { setDismissedQuestionId(s.activeQuestionId); return true; }
      if (s.settingsOpen) { setSettingsOpen(false); return true; }
      if (s.accountOpen) { setAccountOpen(false); return true; }
      if (s.sheet) { setSheet(null); return true; }
      if (s.drawerOpen) { setDrawerOpen(false); return true; }
      if (s.activeSection !== 'chat') { setActiveSection('chat'); return true; }
      return false;
    };
    return () => { delete window.__antigptHandleBack; };
  }, []);

  // Terapkan gaya font ke <body>
  useEffect(() => {
    const map = { Default: '', Serif: 'var(--font-serif)', Mono: 'var(--font-mono)', Rounded: 'var(--font-round)' };
    document.body.style.fontFamily = map[font] || '';
    localStorage.setItem('font', font);
  }, [font]);

  // status backend/akun agy & kiro + daftar kunci model terbaru
  useEffect(() => {
    if (authed) apiStatus().then(setAccount).catch(() => {});
    else setAccount(null);
  }, [accountOpen, authed, sheet]);

  const refreshAdminChats = useCallback(async ({ silent = false } = {}) => {
    if (!isAdminViewRef.current) return;
    if (!silent) setAdminRefreshing(true);
    try {
      const r = await getAdminChats();
      if (!isAdminViewRef.current) return;
      if (r?.ok && Array.isArray(r.chats)) {
        setAccount(prev => (prev ? { ...prev, running: r.running, queued: r.queued, maxParallel: r.maxParallel } : prev));
        setAdminChats(prev => {
          const prevMap = new Map(prev.map(c => [c.id, c]));
          const seen = new Set();
          const merged = r.chats.map(item => {
            seen.add(item.id);
            const old = prevMap.get(item.id);
            const streamingLocally = abortRef.current.has(item.id);
            const keepMessages = !!old && (streamingLocally || old.loaded);
            return {
              ...item,
              // Pertahankan status live lokal jika tab ini sendiri sedang mem-follow stream-nya
              jobStatus: item.jobStatus || (streamingLocally ? (old?.jobStatus || 'running') : null),
              jobDetail: item.jobDetail || (streamingLocally ? old?.jobDetail : null),
              messages: keepMessages ? (old.messages || []) : (old?.messages || []),
              loaded: keepMessages ? !!old.loaded : false,
            };
          });
          // Pertahankan chat baru yang baru saja dimulai admin di tab ini sebelum folder sesi selesai dibuat
          for (const old of prev) {
            if (!seen.has(old.id) && abortRef.current.has(old.id)) merged.unshift(old);
          }
          return merged;
        });
      }
    } catch (e) {
      if (e?.status === 403) setAdminChats([]);
    } finally {
      if (!silent) setAdminRefreshing(false);
    }
  }, []);

  // Bersihkan seluruh data chat server dari memori segera saat keluar/kunci kembali mode admin
  useEffect(() => {
    if (authed && isAdminView) {
      refreshAdminChats();
      return;
    }
    for (const [id, entry] of [...abortRef.current.entries()]) {
      if (entry?.isServer) {
        entry.controller.abort('detach');
        abortRef.current.delete(id);
      }
    }
    setAdminChats([]);
    setLoadingChatId(null);
    const localIds = new Set(localChatsRef.current.map(c => c.id));
    setActiveId(prev => (prev && localIds.has(prev) ? prev : null));
    setLoadingIds(prev => {
      let changed = false;
      const next = new Set();
      for (const id of prev) {
        if (localIds.has(id)) next.add(id); else changed = true;
      }
      return changed ? next : prev;
    });
    setPendingQuestions(prev => {
      let changed = false;
      const next = {};
      for (const [id, q] of Object.entries(prev)) {
        if (localIds.has(id)) next[id] = q; else changed = true;
      }
      return changed ? next : prev;
    });
  }, [authed, isAdminView, refreshAdminChats]);

  // Segarkan daftar obrolan server secara berkala di mode admin (lebih cepat saat Drawer terbuka)
  useEffect(() => {
    if (!authed || !isAdminView) return;
    if (drawerOpen) refreshAdminChats({ silent: true });
    const ms = drawerOpen ? 8_000 : 25_000;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refreshAdminChats({ silent: true });
    }, ms);
    return () => clearInterval(t);
  }, [authed, isAdminView, drawerOpen, refreshAdminChats]);

  // daftar model per provider: dari cache sessionStorage (TTL 10 menit), diambil ulang kalau kadaluarsa / akun berganti / klik refresh
  const refreshModels = useCallback((prov = 'agy', force = false) => {
    const target = prov === 'kiro' ? 'kiro' : prov === 'api' ? 'api' : 'agy';
    if (target === 'api') {
      if (force) setApiModelsRefreshing(true);
      return loadModels({ provider: 'api', email: account?.api?.email ?? undefined, force })
        .then((list) => {
          if (list?.length) {
            setApiModels(list);
            if (account?.api?.configured) {
              setApiModel((cur) => (list.some((m) => m.id === cur) ? cur : list[0].id));
            }
          }
        })
        .catch(() => {})
        .finally(() => { if (force) setApiModelsRefreshing(false); });
    }
    if (target === 'kiro') {
      if (force) setKiroModelsRefreshing(true);
      return loadModels({ provider: 'kiro', email: account?.kiro?.email ?? undefined, force })
        .then((list) => {
          if (list?.length) {
            setKiroModels(list);
            if (account?.kiro?.loggedIn) {
              setKiroModel((cur) => (list.some((m) => m.id === cur) ? cur : list[0].id));
            }
          }
        })
        .catch(() => {})
        .finally(() => { if (force) setKiroModelsRefreshing(false); });
    }
    if (force) setModelsRefreshing(true);
    return loadModels({ provider: 'agy', email: account?.email ?? undefined, force })
      .then((list) => {
        if (list?.length) {
          setModels(list);
          if (account?.loggedIn) {
            setModel((cur) => (list.some((m) => m.id === cur) ? cur : list[0].id));
          }
        }
      })
      .catch(() => {})
      .finally(() => { if (force) setModelsRefreshing(false); });
  }, [account?.email, account?.loggedIn, account?.kiro?.email, account?.kiro?.loggedIn, account?.api?.email, account?.api?.configured]);

  useEffect(() => {
    if (authed) {
      refreshModels('agy', false);
      refreshModels('kiro', false);
      refreshModels('api', false);
    }
  }, [authed, refreshModels]);

  const canManageModels = !!account && (!account.adminEnabled || !!account.isAdmin);
  const hasServerLocks = Array.isArray(account?.lockedModels);
  const lockedSet = useMemo(() => new Set(account?.lockedModels || []), [account?.lockedModels]);

  const decoratedModels = useMemo(
    () => models.map((m) => ({ ...m, locked: hasServerLocks ? lockedSet.has(`agy:${m.id}`) : !!m.locked })),
    [models, hasServerLocks, lockedSet],
  );
  const decoratedKiroModels = useMemo(
    () => kiroModels.map((m) => ({ ...m, locked: hasServerLocks ? lockedSet.has(`kiro:${m.id}`) : !!m.locked })),
    [kiroModels, hasServerLocks, lockedSet],
  );
  const decoratedApiModels = useMemo(
    () => apiModels.map((m) => ({ ...m, locked: hasServerLocks ? lockedSet.has(`api:${m.id}`) : !!m.locked })),
    [apiModels, hasServerLocks, lockedSet],
  );

  const active = visibleChats.find(c => c.id === activeId);
  const isChatLocked = !!(active && ((active.messages?.length || 0) > 0 || active.serverChat));
  const chatProvider = active ? (active.provider || 'agy') : provider;
  const chatModel = active?.model || (chatProvider === 'kiro' ? kiroModel : chatProvider === 'api' ? apiModel : model);
  const activeModelList = chatProvider === 'kiro'
    ? decoratedKiroModels
    : chatProvider === 'api'
      ? decoratedApiModels
      : decoratedModels;
  const fallbackModelList = chatProvider === 'kiro' ? KIRO_MODELS : chatProvider === 'api' ? API_MODELS : MODELS;
  const rawModelName = activeModelList.find(m => m.id === chatModel)?.name
    || fallbackModelList.find(m => m.id === chatModel)?.name
    || chatModel;
  const modelName = chatProvider === 'kiro' && chatModel === 'auto' ? 'Kiro · Auto' : rawModelName;

  // Jika user biasa sedang memilih model yang dikunci oleh Admin, otomatis geser ke model pertama yang terbuka
  useEffect(() => {
    if (!account || canManageModels) return;
    const curAgyLocked = decoratedModels.find((m) => m.id === model)?.locked;
    if (curAgyLocked) {
      const openAgy = decoratedModels.find((m) => !m.locked);
      if (openAgy && openAgy.id !== model) setModel(openAgy.id);
    }
    const curKiroLocked = decoratedKiroModels.find((m) => m.id === kiroModel)?.locked;
    if (curKiroLocked) {
      const openKiro = decoratedKiroModels.find((m) => !m.locked);
      if (openKiro && openKiro.id !== kiroModel) setKiroModel(openKiro.id);
    }
    const curApiLocked = decoratedApiModels.find((m) => m.id === apiModel)?.locked;
    if (curApiLocked) {
      const openApi = decoratedApiModels.find((m) => !m.locked);
      if (openApi && openApi.id !== apiModel) setApiModel(openApi.id);
    }
    if (active?.model) {
      const p = active.provider || 'agy';
      const list = p === 'kiro' ? decoratedKiroModels : p === 'api' ? decoratedApiModels : decoratedModels;
      if (list.find((m) => m.id === active.model)?.locked) {
        const fallback = list.find((m) => !m.locked);
        if (fallback && fallback.id !== active.model) {
          setChatModel(active.id, fallback.id);
        }
      }
    }
  }, [account, canManageModels, decoratedModels, decoratedKiroModels, decoratedApiModels, model, kiroModel, apiModel, active, setChatModel]);

  useEffect(() => { localStorage.setItem('provider', provider); }, [provider]);
  useEffect(() => { localStorage.setItem('model', model); }, [model]);
  useEffect(() => { localStorage.setItem('kiro_model', kiroModel); }, [kiroModel]);
  useEffect(() => { localStorage.setItem('api_model', apiModel); }, [apiModel]);

  const handleModelLockAction = async ({ provider: prov, action, modelId, allModelIds }) => {
    const r = await updateModelLocks({ provider: prov, action, modelId, allModelIds });
    if (r?.ok && Array.isArray(r.lockedModels)) {
      setAccount((prev) => (prev ? { ...prev, lockedModels: r.lockedModels } : prev));
    }
    return r;
  };

  const handleUnlockAdminFromModels = async (key) => {
    const r = await adminLogin(key);
    if (r?.ok) {
      const fresh = await apiStatus().catch(() => null);
      if (fresh) setAccount(fresh);
    }
    return r;
  };

  const changeModel = (id, selectedProvider = chatProvider) => {
    const nextProv = selectedProvider === 'kiro' ? 'kiro' : selectedProvider === 'api' ? 'api' : 'agy';
    if (!isChatLocked) setProvider(nextProv);
    if (nextProv === 'kiro') setKiroModel(id);
    else if (nextProv === 'api') setApiModel(id);
    else setModel(id);

    if (!active) return;
    if (isAdminView) {
      updateAdminChatState(active.id, c => ({ ...c, model: id }));
      updateAdminChat(active.id, { model: id }).catch(() => {});
    } else {
      setChatModel(active.id, id, isChatLocked ? undefined : nextProv);
    }
  };

  const switchProviderOnNewChat = (nextProv) => {
    const cleanProv = nextProv === 'kiro' ? 'kiro' : nextProv === 'api' ? 'api' : 'agy';
    setProvider(cleanProv);
    setActiveSection('chat');
    setActiveId(null);
    setDrawerOpen(false);
  };

  // ---- stop: hentikan job di server + putus stream di browser ----
  const stopChat = (id) => {
    if (!id) return;
    try { window.AntiGPTNative?.unwatchJob?.(id); } catch {}
    apiStopChat(id).catch(() => {});
    abortRef.current.get(id)?.controller.abort();
    if (isAdminViewRef.current) {
      setTimeout(() => refreshAdminChats({ silent: true }), 600);
    }
  };

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      if (questionOpenRef.current.open) {
        event.preventDefault();
        setDismissedQuestionId(questionOpenRef.current.id);
        return;
      }
      const id = activeIdRef.current;
      if (id && abortRef.current.has(id)) {
        event.preventDefault();
        stopChat(id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const newChat = () => {
    draftChatIdRef.current = null;
    prewarmKeyRef.current = '';
    setActiveSection('chat');
    setActiveId(null);
    setDrawerOpen(false);
  };

  // Pre-warm container + sesi `agy acp` untuk obrolan aktif (termasuk tepat setelah Ganti Akun selesai)
  const triggerPrewarm = useCallback((targetId, { isDraft = false, prov = chatProvider, mdl = chatModel } = {}) => {
    if (!authed || prov !== 'agy' || !account?.loggedIn || !targetId) return;
    if (abortRef.current.has(targetId)) return;
    const key = `${account.email || ''}:${targetId}:${mdl || ''}:${isDraft ? '1' : '0'}`;
    if (prewarmKeyRef.current === key) return;
    prewarmKeyRef.current = key;
    prewarmChat({ chatId: targetId, provider: 'agy', model: mdl || '', isDraft });
  }, [authed, chatProvider, chatModel, account?.loggedIn, account?.email]);

  useEffect(() => {
    if (!authed || !activeId || chatProvider !== 'agy' || !account?.loggedIn) return;
    if (active && ((active.messages?.length || 0) > 0 || active.serverChat)) {
      triggerPrewarm(activeId, { isDraft: false, prov: 'agy', mdl: chatModel });
    }
  }, [authed, activeId, active, chatProvider, chatModel, account?.loggedIn, account?.email, triggerPrewarm]);

  // Saat user mulai mengetik / lampirkan file di layar Chat Baru, siapkan sandbox + `agy acp` lebih dulu di background
  const handlePrepareInput = useCallback((reason) => {
    if (chatProvider !== 'agy' || !account?.loggedIn) return;
    if (activeId) {
      triggerPrewarm(activeId, { isDraft: false, prov: 'agy', mdl: chatModel });
      return;
    }
    if (reason === 'type') {
      if (!draftChatIdRef.current) draftChatIdRef.current = newId();
      triggerPrewarm(draftChatIdRef.current, { isDraft: true, prov: 'agy', mdl: chatModel });
    }
  }, [activeId, chatProvider, chatModel, account?.loggedIn, triggerPrewarm]);

  useEffect(() => {
    if (!activeId && attachments.length > 0 && chatProvider === 'agy' && account?.loggedIn) {
      if (!draftChatIdRef.current) draftChatIdRef.current = newId();
      triggerPrewarm(draftChatIdRef.current, { isDraft: true, prov: 'agy', mdl: chatModel });
    }
  }, [activeId, attachments.length, chatProvider, chatModel, account?.loggedIn, triggerPrewarm]);

  // Ikuti job chat di server sampai `done`. Koneksi putus → sambung ulang otomatis (replay dari seq terakhir).
  // open(signal, onEvent) = request pertama (POST mulai job, atau GET resume).
  async function followJob(id, open, { resetOnFirstEvent = false, isServer = false, title = '' } = {}) {
    setChatLoading(id, true);
    const controller = new AbortController();
    const { signal } = controller;
    abortRef.current.set(id, { controller, isServer });
    const jobTitle = title
      || (isServer ? adminChatsRef.current : localChatsRef.current).find(c => c.id === id)?.title
      || '';
    try { window.AntiGPTNative?.watchJob?.(id, jobTitle, -1); } catch {}
    const upd = (fn) => storeUpdateLastMessage(id, m => (m.role === 'assistant' ? { ...m, ...fn(m) } : m), isServer);
    const updMeta = (patch) => { if (isServer) updateAdminChatState(id, c => ({ ...c, ...patch })); };
    const t0 = Date.now();
    let lastSeq = -1;
    let needReset = resetOnFirstEvent;

    // Coalesce event streaming (`delta` & `thought`) per animation frame (60/120fps) agar UI tetap mulus
    // tanpa pernah mengubah urutan kronologis terhadap `step` / `status` / `question` / `done`.
    let pendingStream = [];
    let flushRaf = 0;
    let flushTimer = 0;
    let lastMetaDetail = '';

    const cancelPendingFlush = () => {
      if (flushRaf) { cancelAnimationFrame(flushRaf); flushRaf = 0; }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; }
    };

    const flushStream = () => {
      cancelPendingFlush();
      if (!pendingStream.length) return;
      const batch = pendingStream;
      pendingStream = [];
      let finalStatus = null;
      upd(m => {
        let content = m.content || '';
        let steps = m.steps || [];
        let stepsCopied = false;
        let parts = m.parts;
        let status = m.status;
        for (const item of batch) {
          if (item.type === 'thought') {
            if (!stepsCopied) { steps = steps.slice(); stepsCopied = true; }
            const k = steps.findIndex(s => s.id === item.id);
            if (k >= 0) steps[k] = { ...steps[k], text: (steps[k].text || '') + item.text };
            else steps.push({ id: item.id, kind: 'think', label: 'Berpikir', text: item.text, status: 'running' });
            parts = applyThoughtToParts(parts, { id: item.id, text: item.text });
            status = 'Berpikir…';
          } else if (item.type === 'delta') {
            content += item.text;
            parts = applyDeltaToParts(parts, item.text);
            status = 'Menulis jawaban…';
          }
        }
        finalStatus = status;
        return { content, steps, parts, status };
      });
      if (isServer && finalStatus && finalStatus !== lastMetaDetail) {
        lastMetaDetail = finalStatus;
        updMeta({ jobStatus: 'running', jobDetail: finalStatus });
      }
    };

    const scheduleFlush = () => {
      if (flushRaf || flushTimer) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushTimer = setTimeout(flushStream, 80);
      } else {
        flushRaf = requestAnimationFrame(flushStream);
      }
    };

    const onEvent = (ev) => {
      if (typeof ev.seq === 'number') {
        if (ev.seq <= lastSeq) return; // event duplikat saat replay
        lastSeq = ev.seq;
        try { window.AntiGPTNative?.updateJobSeq?.(id, lastSeq); } catch {}
      }
      if (needReset) {
        needReset = false;
        cancelPendingFlush();
        pendingStream = [];
        lastMetaDetail = '';
        clearChatQuestion(id);
        upd(() => ({ content: '', steps: [], parts: [] }));
      }
      if (ev.type === 'thought') {
        const last = pendingStream[pendingStream.length - 1];
        if (last && last.type === 'thought' && last.id === ev.id) last.text += ev.text;
        else pendingStream.push({ type: 'thought', id: ev.id, text: ev.text });
        scheduleFlush();
        return;
      }
      if (ev.type === 'delta') {
        const last = pendingStream[pendingStream.length - 1];
        if (last && last.type === 'delta') last.text += ev.text;
        else pendingStream.push({ type: 'delta', text: ev.text });
        scheduleFlush();
        return;
      }

      // Event struktural selalu flush dulu potongan teks/thought sebelumnya agar urutan parts[] 100% persis
      flushStream();

      if (ev.type === 'uploads') {
        // tempel lokasi file di server ke lampiran pesan user (urutan sama dengan saat dikirim)
        storeUpdateLastUserMessage(id, m => {
          if (!m.attachments?.length || !Array.isArray(ev.files)) return m;
          // dicocokkan per urutan (nama dari server bisa beda encoding untuk nama non-ASCII)
          if (ev.files.length !== m.attachments.length) return m;
          return { ...m, attachments: m.attachments.map((a, k) => ({ ...a, stored: ev.files[k].stored })) };
        }, isServer);
        return;
      }
      if (ev.type === 'queued') {
        lastMetaDetail = 'Menunggu antrean…';
        upd(() => ({ status: 'Menunggu antrean…' }));
        updMeta({ jobStatus: 'queued', jobDetail: 'Menunggu antrean…' });
      } else if (ev.type === 'start') {
        lastMetaDetail = 'Berpikir…';
        upd(() => ({ status: 'Berpikir…' }));
        updMeta({ jobStatus: 'running', jobDetail: 'Berpikir…' });
      } else if (ev.type === 'status' && ev.text) {
        lastMetaDetail = ev.text;
        upd(() => ({ status: ev.text }));
        updMeta({ jobStatus: 'running', jobDetail: ev.text });
      } else if (ev.type === 'step') {
        const st = ev.step.status === 'running' ? ev.step.label : 'Berpikir…';
        lastMetaDetail = st;
        upd(m => {
          const steps = (m.steps || []).map(s => (s.kind === 'think' && s.status === 'running' ? { ...s, status: 'done' } : s));
          const k = steps.findIndex(s => s.id === ev.step.id);
          if (k >= 0) steps[k] = { ...steps[k], ...ev.step }; else steps.push(ev.step);
          const parts = applyStepToParts(m.parts, ev.step);
          return { steps, parts, status: st };
        });
        updMeta({ jobStatus: 'running', jobDetail: st });
      } else if (ev.type === 'question' && ev.question) {
        lastMetaDetail = 'Menunggu jawaban…';
        setPendingQuestions(prev => ({ ...prev, [id]: ev.question }));
        setDismissedQuestionId(prev => (prev === ev.question.id ? null : prev));
        upd(() => ({ status: 'Menunggu jawabanmu…' }));
        updMeta({ jobStatus: 'question', jobDetail: 'Menunggu jawaban…' });
      } else if (ev.type === 'question_done') {
        lastMetaDetail = 'Berpikir…';
        clearChatQuestion(id, ev.id);
        upd(() => ({ status: 'Berpikir…' }));
        updMeta({ jobStatus: 'running', jobDetail: 'Berpikir…' });
      }
    };

    const markCancelled = () => {
      flushStream();
      upd(m => ({
        content: m.content ? m.content + '\n\n⏹️ Proses dibatalkan.' : '⏹️ Proses dibatalkan.',
        parts: appendFooterToParts(m.parts, '⏹️ Proses dibatalkan.'),
        streaming: false, status: 'Dibatalkan', cancelled: true,
        durationSec: m.durationSec ?? Math.round((Date.now() - (m.startedAt || t0)) / 1000),
      }));
    };

    try {
      let res = await open(signal, onEvent);
      let tries = 0;
      while (!res.done && !res.none) {
        flushStream();
        if (++tries > 30) throw new Error('Koneksi terputus sebelum jawaban selesai');
        upd(() => ({ status: 'Menyambung ulang…' }));
        await sleep(Math.min(1000 * tries, 5000), signal);
        const before = lastSeq;
        try {
          res = await resumeChatStream({ chatId: id, since: lastSeq + 1, signal }, onEvent);
          // Selama stream masih hidup (termasuk ping), reset counter gagal reconnect
          if (res.alive || lastSeq > before) tries = 0;
        } catch (e) {
          if (e.name === 'AbortError' || e.status === 401) throw e;
          res = {};
        }
      }
      flushStream();
      if (res.none) {
        upd(m => ({
          content: m.content || 'Proses sebelumnya terputus. Kirim ulang pesan untuk melanjutkan.',
          parts: m.content
            ? finalizePartsOnDone(m.parts, { finalText: m.content })
            : appendFooterToParts(m.parts, 'Proses sebelumnya terputus. Kirim ulang pesan untuk melanjutkan.'),
          streaming: false, status: 'Proses terputus',
        }));
        return;
      }
      if (res.done.cancelled) { markCancelled(); return; }
      const reply = formatDone(res.done);
      upd(m => ({
        content: reply.text,
        parts: finalizePartsOnDone(m.parts, { finalText: reply.text, done: res.done }),
        streaming: false,
        durationSec: reply.durationSec ?? Math.round((Date.now() - (m.startedAt || t0)) / 1000),
      }));
    } catch (err) {
      flushStream();
      if (signal.aborted && signal.reason === 'detach') return;
      if (err.name === 'AbortError') markCancelled();
      else upd(m => ({
        content: (m.content ? m.content + '\n\n' : '') + 'Error: ' + err.message,
        parts: appendFooterToParts(m.parts, 'Error: ' + err.message),
        streaming: false,
        durationSec: Math.round((Date.now() - (m.startedAt || t0)) / 1000),
      }));
    } finally {
      cancelPendingFlush();
      if (abortRef.current.get(id)?.controller === controller) abortRef.current.delete(id);
      if (!(signal.aborted && signal.reason === 'detach')) {
        try { window.AntiGPTNative?.unwatchJob?.(id); } catch {}
        clearChatQuestion(id);
        setChatLoading(id, false);
        if (isServer && isAdminViewRef.current) {
          updateAdminChatState(id, c => ({ ...c, jobStatus: null, jobDetail: null }));
          refreshAdminChats({ silent: true });
        }
      }
    }
  }

  // Setelah refresh (mode user biasa): sambung ulang ke job yang masih berjalan di server
  const resumedRef = useRef(false);
  useEffect(() => {
    if (authed !== true || !account || isAdminView || resumedRef.current) return;
    resumedRef.current = true;
    for (const c of chats) {
      const last = c.messages[c.messages.length - 1];
      if (last?.role === 'assistant' && last.streaming) {
        updateLastMessage(c.id, m => ({ ...m, status: 'Menyambung ulang…' }));
        followJob(c.id, (signal, onEvent) => resumeChatStream({ chatId: c.id, since: 0, signal }, onEvent), { resetOnFirstEvent: true, isServer: false });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, account, isAdminView]);

  const loadAdminChat = useCallback(async (id) => {
    if (!id || !isAdminViewRef.current || abortRef.current.has(id)) return;
    const existing = adminChatsRef.current.find(c => c.id === id);
    if (!existing?.loaded) setLoadingChatId(id);
    try {
      const r = await getAdminChat(id);
      if (!isAdminViewRef.current || !r?.ok || !r.chat) return;
      if (abortRef.current.has(id)) return;
      setAdminChats(prev => {
        const exists = prev.some(c => c.id === id);
        const item = { ...r.chat, loaded: true };
        return exists ? prev.map(c => (c.id === id ? { ...c, ...item } : c)) : [item, ...prev];
      });
      if (r.chat.activeJob?.running && !abortRef.current.has(id)) {
        followJob(
          id,
          (signal, onEvent) => resumeChatStream({ chatId: id, since: 0, signal }, onEvent),
          { resetOnFirstEvent: true, isServer: true },
        );
      }
    } catch {}
    finally {
      setLoadingChatId(cur => (cur === id ? null : cur));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Jika user baru membuka kunci admin saat sedang melihat 1 chat, otomatis muat riwayatnya dari VPS
  useEffect(() => {
    if (!isAdminView || !activeId) return;
    const cur = adminChats.find(c => c.id === activeId);
    if (cur && !cur.loaded && loadingChatId !== activeId && !abortRef.current.has(activeId)) {
      loadAdminChat(activeId);
    }
  }, [isAdminView, activeId, adminChats, loadingChatId, loadAdminChat]);

  // Pilih obrolan di Drawer (di mode admin: muat riwayat dari VPS & sambung live jika sedang berjalan)
  const selectChat = (id) => {
    setActiveSection('chat');
    setActiveId(id);
    setDrawerOpen(false);
    if (isAdminViewRef.current) loadAdminChat(id);
  };

  // Saat user mengetuk notifikasi Android → buka langsung chat yang dimaksud & sambung/muat jawabannya
  const openChatFromNotification = useCallback((chatId) => {
    if (!chatId) return;
    setActiveSection('chat');
    setDrawerOpen(false);
    setSettingsOpen(false);
    setAccountOpen(false);
    setSheet(null);
    if (isAdminViewRef.current) {
      setActiveId(chatId);
      loadAdminChat(chatId);
      return;
    }
    const found = localChatsRef.current.find(c => c.id === chatId);
    if (!found) return;
    setActiveId(chatId);
    const last = found.messages?.[found.messages.length - 1];
    if (last?.role === 'assistant' && last.streaming && !abortRef.current.has(chatId)) {
      followJob(
        chatId,
        (signal, onEvent) => resumeChatStream({ chatId, since: 0, signal }, onEvent),
        { resetOnFirstEvent: true, isServer: false, title: found.title || '' },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAdminChat]);

  useEffect(() => {
    if (authed !== true) return;
    window.__antigptOpenChat = openChatFromNotification;
    try {
      const pending = window.AntiGPTNative?.consumePendingChatId?.();
      if (pending) openChatFromNotification(pending);
    } catch {}
    return () => {
      if (window.__antigptOpenChat === openChatFromNotification) delete window.__antigptOpenChat;
    };
  }, [authed, openChatFromNotification]);

  // Saat kembali dari background ke APK/tab → pastikan chat yang masih streaming segera tersambung ulang
  useEffect(() => {
    if (authed !== true) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (isAdminViewRef.current) {
        const aid = activeIdRef.current;
        if (aid && !abortRef.current.has(aid)) {
          const cur = adminChatsRef.current.find(c => c.id === aid);
          if (cur?.jobStatus) loadAdminChat(aid);
        }
        return;
      }
      for (const c of localChatsRef.current) {
        const last = c.messages?.[c.messages.length - 1];
        if (last?.role === 'assistant' && last.streaming && !abortRef.current.has(c.id)) {
          followJob(
            c.id,
            (signal, onEvent) => resumeChatStream({ chatId: c.id, since: 0, signal }, onEvent),
            { resetOnFirstEvent: true, isServer: false, title: c.title || '' },
          );
        }
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, loadAdminChat]);

  async function handleSend(input) {
    // ChatInput mengirim { text, files }; tetap dukung string biasa
    const text = typeof input === 'string' ? input : (input?.text ?? '');
    const files = input?.files || attachments;
    if ((!text.trim() && !files.length) || (activeId && loadingIds.has(activeId))) return;
    setAttachments([]);
    setAttachError('');
    const userMsg = { role: 'user', content: text, attachments: files.map(f => ({ name: f.name, type: f.type, size: f.size ?? f.file?.size })) };
    const useProvider = chatProvider;
    const useModel = chatModel;
    const isServer = isAdminView;

    let id = activeId;
    let chatTitle = active?.title || '';
    if (!id) {
      const preparedId = useProvider === 'agy' ? draftChatIdRef.current : null;
      draftChatIdRef.current = null;
      chatTitle = (text.replace(/\s+/g, ' ').trim() || files[0]?.name || 'Chat baru').slice(0, 60);
      if (isServer) {
        id = preparedId || newId();
        setAdminChats(cs => [{
          id, title: chatTitle, pinned: false, provider: useProvider, model: useModel, messages: [], updatedAt: Date.now(),
          serverChat: true, loaded: true, jobStatus: 'running', jobDetail: 'Menyiapkan…', jobStartedAt: Date.now(),
        }, ...cs]);
      } else {
        id = createChat(text || files[0]?.name || 'Chat baru', useModel, useProvider, preparedId);
      }
      setActiveId(id);
    } else if (isServer) {
      updateAdminChatState(id, c => ({ ...c, jobStatus: 'running', jobDetail: 'Menyiapkan…', jobStartedAt: Date.now() }));
    }
    storeAddMessage(id, userMsg, isServer);
    // placeholder jawaban AI: diisi bertahap oleh stream (langkah proses + teks kronologis)
    storeAddMessage(id, { role: 'assistant', content: '', steps: [], parts: [], streaming: true, status: 'Menyiapkan…', startedAt: Date.now() }, isServer);
    await followJob(id, (signal, onEvent) => startChatStream({ chatId: id, provider: useProvider, model: useModel, text, files, signal }, onEvent), { isServer, title: chatTitle });
  }

  const handleTogglePin = (id) => {
    if (isAdminView) {
      const cur = adminChatsRef.current.find(c => c.id === id);
      const next = !cur?.pinned;
      updateAdminChatState(id, c => ({ ...c, pinned: next }));
      updateAdminChat(id, { pinned: next }).catch(() => {});
    } else {
      togglePin(id);
    }
  };

  const handleRename = (id, title) => {
    if (isAdminView) {
      updateAdminChatState(id, c => ({ ...c, title }));
      updateAdminChat(id, { title }).catch(() => {});
    } else {
      renameChat(id, title);
    }
  };

  const handleSleepSandbox = async (id) => {
    try {
      await sleepAdminChat(id);
      refreshAdminChats({ silent: true });
    } catch {}
  };

  const handleDelete = (id) => {
    try { window.AntiGPTNative?.unwatchJob?.(id); } catch {}
    abortRef.current.get(id)?.controller.abort();
    clearChatQuestion(id);
    if (isAdminView) setAdminChats(cs => cs.filter(c => c.id !== id));
    deleteChat(id);
    if (id === activeId) setActiveId(null);
    // hapus container sandbox + folder sesi di server
    deleteChatOnServer(id).catch(() => {});
  };

  const handleAnswerQuestion = async (answers) => {
    if (!activeId || !activeQuestion) return;
    await apiAnswerQuestion({ chatId: activeId, questionId: activeQuestion.id, answers });
    clearChatQuestion(activeId, activeQuestion.id);
  };
  const handleSkipQuestion = async () => {
    if (!activeId || !activeQuestion) return;
    await apiAnswerQuestion({ chatId: activeId, questionId: activeQuestion.id, skip: true });
    clearChatQuestion(activeId, activeQuestion.id);
  };

  const uploadLimits = account?.limits || DEFAULT_UPLOAD_LIMITS;
  const pickAttachments = (picked) => {
    const maxFiles = uploadLimits.files || DEFAULT_UPLOAD_LIMITS.files;
    const maxMb = uploadLimits.fileSizeMb || DEFAULT_UPLOAD_LIMITS.fileSizeMb;
    const maxBytes = maxMb * 1024 * 1024;
    let totalBytes = attachments.reduce((sum, f) => sum + (f.size ?? f.file?.size ?? 0), 0);
    const accepted = [];
    const errors = [];
    for (const f of picked) {
      const sz = f.size ?? f.file?.size ?? 0;
      if (sz > maxBytes) {
        errors.push(`"${f.name}" melebihi ${maxMb} MB`);
        continue;
      }
      if (attachments.length + accepted.length >= maxFiles) {
        errors.push(`maksimal ${maxFiles} file per kirim`);
        break;
      }
      if (totalBytes + sz > maxBytes) {
        errors.push(`total ukuran melebihi ${maxMb} MB`);
        continue;
      }
      totalBytes += sz;
      accepted.push(f);
    }
    if (accepted.length) setAttachments(a => [...a, ...accepted]);
    if (errors.length) {
      const prefix = accepted.length ? 'Sebagian file dilewati: ' : 'File ditolak: ';
      setAttachError(prefix + [...new Set(errors)].join('; ') + '.');
    } else {
      setAttachError('');
    }
    return accepted.length;
  };

  // Foto tunggal dari kamera/galeri dibuka di editor dulu; selain itu langsung jadi lampiran.
  const handlePick = (picked, { source } = {}) => {
    if ((source === 'camera' || source === 'photo') && picked.length === 1 && isEditableImage(picked[0])) {
      setEditing({ item: picked[0], index: null });
    } else {
      pickAttachments(picked);
    }
  };

  const closePreview = useCallback(() => setPreview(null), []);

  const toAttachment = (file) => ({ name: file.name, type: file.type, size: file.size, file });

  const finishEdit = (file) => {
    const { index } = editing;
    setEditing(null);
    if (index === null) { pickAttachments([toAttachment(file)]); return; }
    const maxMb = uploadLimits.fileSizeMb || DEFAULT_UPLOAD_LIMITS.fileSizeMb;
    const others = attachments.reduce((sum, f, j) => (j === index ? sum : sum + (f.size ?? f.file?.size ?? 0)), 0);
    if (others + file.size > maxMb * 1024 * 1024) {
      setAttachError(`Hasil edit melebihi total ${maxMb} MB, lampiran tidak diubah.`);
      return;
    }
    setAttachments(a => a.map((f, j) => (j === index ? toAttachment(file) : f)));
    setAttachError('');
  };

  const failEdit = (msg) => {
    const { item, index } = editing;
    setEditing(null);
    if (index === null) {
      if (pickAttachments([item])) setAttachError(`${msg}, dikirim tanpa edit.`);
    } else {
      setAttachError(`${msg}.`);
    }
  };

  const loading = !!activeId && loadingIds.has(activeId);

  // Stabilkan callback utama agar React.memo pada Header, ChatInput, ChatView, Drawer, dan Sheet bekerja optimal saat streaming
  const handlersRef = useRef({});
  handlersRef.current = {
    handleSend, stopChat, newChat, selectChat, handleTogglePin, handleRename, handleDelete,
    handleSleepSandbox, handlePick, changeModel, switchProviderOnNewChat, handleModelLockAction,
    handleUnlockAdminFromModels, handleAnswerQuestion, handleSkipQuestion, refreshModels, refreshAdminChats,
  };
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  const openMenu = useCallback(() => setDrawerOpen(true), []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const closeSheet = useCallback(() => setSheet(null), []);
  const openAttach = useCallback(() => setSheet('attach'), []);
  const openModel = useCallback(() => setSheet('model'), []);
  const openSettings = useCallback(() => {
    setDrawerOpen(false);
    setMountedLazy(s => (s.settings ? s : { ...s, settings: true }));
    setSettingsOpen(true);
  }, []);
  const openAccount = useCallback(() => {
    setDrawerOpen(false);
    setMountedLazy(s => (s.account ? s : { ...s, account: true }));
    setAccountOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeAccount = useCallback(() => setAccountOpen(false), []);
  const openQuestion = useCallback(() => setDismissedQuestionId(null), []);
  const clearAttachError = useCallback(() => setAttachError(''), []);
  const removeAttachment = useCallback((i) => {
    setAttachments(a => a.filter((_, j) => j !== i));
    setAttachError('');
  }, []);
  const previewAttachment = useCallback((i) => {
    const item = attachmentsRef.current[i];
    if (item) setPreview(item);
  }, []);
  const goBackToChat = useCallback(() => setActiveSection('chat'), []);
  const refreshLibrary = useCallback(() => setLibRefreshTick(t => t + 1), []);
  const openSection = useCallback((sec) => { setActiveSection(sec); setDrawerOpen(false); }, []);
  const onNewChatStable = useCallback(() => handlersRef.current.newChat(), []);
  const onSendStable = useCallback((inp) => handlersRef.current.handleSend(inp), []);
  const onStopActiveStable = useCallback(() => handlersRef.current.stopChat(activeIdRef.current), []);
  const onStopChatStable = useCallback((id) => handlersRef.current.stopChat(id), []);
  const onSelectChatStable = useCallback((id) => handlersRef.current.selectChat(id), []);
  const onTogglePinStable = useCallback((id) => handlersRef.current.handleTogglePin(id), []);
  const onRenameStable = useCallback((id, t) => handlersRef.current.handleRename(id, t), []);
  const onDeleteStable = useCallback((id) => handlersRef.current.handleDelete(id), []);
  const onSleepSandboxStable = useCallback((id) => handlersRef.current.handleSleepSandbox(id), []);
  const onRefreshAdminStable = useCallback(() => handlersRef.current.refreshAdminChats(), []);
  const onPickStable = useCallback((picked, opts) => handlersRef.current.handlePick(picked, opts), []);
  const onOpenProviderStable = useCallback((prov) => handlersRef.current.refreshModels(prov, false), []);
  const onRefreshProviderStable = useCallback((prov) => handlersRef.current.refreshModels(prov, true), []);
  const onChangeModelStable = useCallback((id, prov) => handlersRef.current.changeModel(id, prov), []);
  const onSwitchProviderNewChatStable = useCallback((prov) => handlersRef.current.switchProviderOnNewChat(prov), []);
  const onLockActionStable = useCallback((arg) => handlersRef.current.handleModelLockAction(arg), []);
  const onUnlockAdminStable = useCallback((k) => handlersRef.current.handleUnlockAdminFromModels(k), []);
  const onMinimizeQuestionStable = useCallback(() => {
    const qid = questionOpenRef.current.id;
    if (qid) setDismissedQuestionId(qid);
  }, []);
  const onAnswerQuestionStable = useCallback((ans) => handlersRef.current.handleAnswerQuestion(ans), []);
  const onSkipQuestionStable = useCallback(() => handlersRef.current.handleSkipQuestion(), []);
  const onApiChangedStable = useCallback(() => handlersRef.current.refreshModels('api', true), []);

  // Geser dari tepi kiri layar ke kanan untuk membuka Drawer (nuansa aplikasi native mobile)
  const onAppTouchStart = useCallback((e) => {
    if (e.touches.length !== 1) return;
    const s = uiLayersRef.current;
    if (s.drawerOpen || s.sheet || s.settingsOpen || s.accountOpen || s.editing || s.preview || s.questionOpen) return;
    const target = e.target;
    if (target?.closest?.('pre, .md-table-wrap, .att-tray, .katex-display, input, textarea, [data-no-swipe]')) return;
    const t = e.touches[0];
    const left = appRef.current ? appRef.current.getBoundingClientRect().left : 0;
    if (t.clientX - left > 44) return;
    edgeSwipeRef.current = { x: t.clientX, y: t.clientY, at: performance.now() };
  }, []);

  const onAppTouchMove = useCallback((e) => {
    const sw = edgeSwipeRef.current;
    if (!sw || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - sw.x;
    const dy = t.clientY - sw.y;
    if (Math.abs(dy) > 26 && Math.abs(dy) > Math.abs(dx)) {
      edgeSwipeRef.current = null;
      return;
    }
    if (dx >= 56 && dx > Math.abs(dy) * 1.45 && performance.now() - sw.at < 700) {
      edgeSwipeRef.current = null;
      setDrawerOpen(true);
    }
  }, []);

  const onAppTouchEnd = useCallback(() => { edgeSwipeRef.current = null; }, []);

  const listsByProvider = useMemo(
    () => ({ agy: decoratedModels, kiro: decoratedKiroModels, api: decoratedApiModels }),
    [decoratedModels, decoratedKiroModels, decoratedApiModels],
  );
  const refreshingByProvider = useMemo(
    () => ({ agy: modelsRefreshing, kiro: kiroModelsRefreshing, api: apiModelsRefreshing }),
    [modelsRefreshing, kiroModelsRefreshing, apiModelsRefreshing],
  );

  if (authed === null) return <div className="app" />;
  if (authed === false) return <AuthGate onSuccess={() => setAuthed(true)} />;

  const headerTitle = activeSection === 'artifacts'
    ? 'Artefak'
    : activeSection === 'droply'
      ? 'Droply'
      : (active?.title ?? 'AntiGPT');

  return (
    <div
      ref={appRef}
      className="app"
      onTouchStart={onAppTouchStart}
      onTouchMove={onAppTouchMove}
      onTouchEnd={onAppTouchEnd}
      onTouchCancel={onAppTouchEnd}
    >
      <Header
        title={headerTitle}
        onMenu={openMenu}
        onNewChat={onNewChatStable}
        onBack={activeSection !== 'chat' ? goBackToChat : undefined}
        onRefresh={activeSection !== 'chat' ? refreshLibrary : undefined}
      />

      <main className="content">
        {activeSection !== 'chat' ? (
          <Suspense fallback={<div className="chat-loading-state"><Loader size={18} className="spin" /><span>Memuat…</span></div>}>
            <LibraryView
              scope={activeSection}
              chats={visibleChats}
              isAdminView={isAdminView}
              refreshTick={libRefreshTick}
              onOpenChat={onSelectChatStable}
            />
          </Suspense>
        ) : active ? (
          isAdminView && loadingChatId === active.id && !(active.messages?.length) ? (
            <div className="chat-loading-state">
              <Loader size={18} className="spin" />
              <span>Memuat riwayat obrolan…</span>
            </div>
          ) : (
            <Suspense fallback={<div className="chat-loading-state"><Loader size={18} className="spin" /><span>Memuat obrolan…</span></div>}>
              <ChatView
                messages={active.messages || []}
                chatId={active.id}
                hasPendingQuestion={!!activeQuestion}
                onOpenQuestion={openQuestion}
              />
            </Suspense>
          )
        ) : <Welcome />}
      </main>

      {activeSection === 'chat' && (
        <div className="input-wrap">
          {activeQuestion && !questionOpen && (
            <button
              type="button"
              className="question-banner"
              onClick={openQuestion}
            >
              <MessageCircleQuestion size={18} />
              <span className="question-banner-text">
                <strong>AI menunggu jawabanmu</strong>
                <small>{activeQuestion.fields?.[0]?.title || activeQuestion.message || 'Ketuk untuk menjawab'}</small>
              </span>
              <span className="question-banner-cta">Jawab</span>
            </button>
          )}
          <ChatInput
            isNewChat={!active}
            modelName={modelName} attachments={attachments}
            attachError={attachError} onClearAttachError={clearAttachError}
            onRemoveAttachment={removeAttachment}
            onPreviewAttachment={previewAttachment}
            onSend={onSendStable} onStop={onStopActiveStable} disabled={loading}
            onPrepare={handlePrepareInput}
            onOpenAttach={openAttach} onOpenModel={openModel}
          />
        </div>
      )}

      <Drawer
        open={drawerOpen} chats={visibleChats} activeId={activeId}
        activeSection={activeSection}
        isAdmin={isAdminView} loadingIds={loadingIds}
        onRefresh={onRefreshAdminStable} refreshing={adminRefreshing}
        onClose={closeDrawer}
        onSelect={onSelectChatStable}
        onOpenSection={openSection}
        onNewChat={onNewChatStable} onTogglePin={onTogglePinStable} onRename={onRenameStable}
        onDelete={onDeleteStable}
        onSleepSandbox={onSleepSandboxStable}
        onStopChat={onStopChatStable}
        onOpenSettings={openSettings}
        onOpenAccount={openAccount}
        loggedIn={!!(account?.loggedIn || account?.kiro?.loggedIn || account?.api?.configured)}
      />

      <AttachSheet open={sheet === 'attach'} onClose={closeSheet}
        limits={uploadLimits} onPick={onPickStable} />

      <Suspense fallback={null}>
        {preview && (
          <ImageLightbox item={preview} onClose={closePreview}
            onEdit={isEditableImage(preview) ? () => {
              const index = attachments.indexOf(preview);
              setPreview(null);
              if (index >= 0) setEditing({ item: preview, index });
            } : undefined} />
        )}

        {editing?.item && (
          <ImageEditor item={editing.item} onDone={finishEdit} onError={failEdit}
            onCancel={() => setEditing(null)} />
        )}
      </Suspense>

      <ModelSheet
        open={sheet === 'model'}
        onClose={closeSheet}
        provider={chatProvider}
        lockedProvider={isChatLocked ? chatProvider : null}
        model={chatModel}
        listsByProvider={listsByProvider}
        refreshingByProvider={refreshingByProvider}
        isAdmin={canManageModels}
        adminEnabled={!!account?.adminEnabled}
        onOpenProvider={onOpenProviderStable}
        onRefreshProvider={onRefreshProviderStable}
        onChangeModel={onChangeModelStable}
        onSwitchProviderNewChat={onSwitchProviderNewChatStable}
        onLockAction={onLockActionStable}
        onUnlockAdmin={onUnlockAdminStable}
      />

      <QuestionSheet
        open={questionOpen}
        question={activeQuestion}
        onMinimize={onMinimizeQuestionStable}
        onSubmit={onAnswerQuestionStable}
        onSkip={onSkipQuestionStable}
      />

      <Suspense fallback={null}>
        {(mountedLazy.settings || settingsOpen) && (
          <SettingsSheet
            open={settingsOpen} onClose={closeSettings}
            theme={theme} onChangeTheme={setTheme}
            font={font} onChangeFont={setFont}
            accountEmail={account?.email}
            kiroEmail={account?.kiro?.email}
            apiEmail={account?.api?.email}
            defaultProvider={chatProvider}
          />
        )}

        {(mountedLazy.account || accountOpen) && (
          <AccountSheet
            open={accountOpen}
            onClose={closeAccount}
            onChanged={setAccount}
            onApiChanged={onApiChangedStable}
          />
        )}
      </Suspense>
    </div>
  );
}
