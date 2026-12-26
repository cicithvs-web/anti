import { useState, useEffect, useRef } from 'react';
import {
  X, LogIn, LogOut, ExternalLink, User, Loader, CircleCheck,
  KeyRound, Lock, ShieldCheck, Copy, Check, SlidersHorizontal, Save,
  Plus, ArrowUp, ArrowDown, Trash2, Pencil, RotateCcw, Layers, ChevronDown, ChevronRight,
  Search, ListChecks,
} from 'lucide-react';
import {
  apiStatus, loginStart, loginStatus, loginCode, loginCancel, logout,
  kiroLoginStart, kiroLoginStatus, kiroLoginCancel, kiroLogout,
  customApiSaveConfig, customApiProbeModels, customApiUpsertProvider, customApiDeleteProvider,
  customApiReorderProvider, customApiResetHealth, customApiLogout,
  adminLogin, adminLogout,
} from '../services/ai';

const parseModelCsv = (raw) => {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[\s,;]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
};

const API_MODE_LABELS = {
  auto: 'Auto',
  codex_responses: 'Responses (/v1/responses)',
  chat_completions: 'Chat Completions',
  anthropic_messages: 'Anthropic (/v1/messages)',
};

export default function AccountSheet({ open, onClose, onChanged, onApiChanged }) {
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [st, setSt] = useState(null);
  const [login, setLogin] = useState(null);       // proses login Antigravity (Google)
  const [kiroLogin, setKiroLogin] = useState(null); // proses login Kiro (Builder ID)
  const [editingApi, setEditingApi] = useState(false);
  const [apiForm, setApiForm] = useState({
    baseUrl: '',
    apiKey: '',
    defaultModel: '',
    allowedModels: '',
    showAllModels: false,
    fallbackModels: '',
    apiMode: 'auto',
    reasoningEffort: 'auto',
    tavilyApiKey: '',
    clearTavilyKey: false,
  });
  const [showProvidersPanel, setShowProvidersPanel] = useState(false);
  const [editingProvider, setEditingProvider] = useState(null); // null | { isNew, existingName, ... }
  const [providerForm, setProviderForm] = useState({
    name: '',
    baseUrl: '',
    apiKey: '',
    models: '',
    apiMode: 'auto',
    reasoningEffort: 'auto',
  });
  const [probePicker, setProbePicker] = useState(null); // null | { target: 'default'|'provider', loading, error, models, query }
  const [msg, setMsg] = useState('');
  const [code, setCode] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [adminKey, setAdminKey] = useState('');
  const [adminErr, setAdminErr] = useState('');
  const [busy, setBusy] = useState(false);
  const pollRef = useRef(null);
  const kiroPollRef = useRef(null);

  const refresh = async () => {
    try {
      const s = await apiStatus();
      setSt(s);
      setLogin(s.login || null);
      setKiroLogin(s.kiro?.login || null);
      onChanged?.(s);
    } catch {}
  };

  const stopPoll = () => { clearInterval(pollRef.current); pollRef.current = null; };
  const stopKiroPoll = () => { clearInterval(kiroPollRef.current); kiroPollRef.current = null; };

  const startPoll = () => {
    stopPoll();
    pollRef.current = setInterval(async () => {
      try {
        const r = await loginStatus();
        if (r.active) { setLogin(r.active); return; }
        stopPoll();
        setLogin(null);
        const res = r.result;
        if (res?.status === 'success') setMsg(`✅ Login Antigravity berhasil sebagai ${res.email}`);
        else if (res?.status === 'timeout') setMsg('⏰ ' + res.error);
        else if (res?.status === 'failed') setMsg('❌ ' + res.error);
        else if (res?.status === 'cancelled') setMsg('Login Antigravity dibatalkan.');
        refresh();
      } catch (e) {
        if (e?.status === 403) { stopPoll(); setLogin(null); refresh(); }
      }
    }, 1500);
  };

  const startKiroPoll = () => {
    stopKiroPoll();
    kiroPollRef.current = setInterval(async () => {
      try {
        const r = await kiroLoginStatus();
        if (r.active) { setKiroLogin(r.active); return; }
        stopKiroPoll();
        setKiroLogin(null);
        const res = r.result;
        if (res?.status === 'success') setMsg(`✅ Login Kiro berhasil sebagai ${res.email}`);
        else if (res?.status === 'timeout') setMsg('⏰ ' + res.error);
        else if (res?.status === 'failed') setMsg('❌ ' + res.error);
        else if (res?.status === 'cancelled') setMsg('Login Kiro dibatalkan.');
        refresh();
      } catch (e) {
        if (e?.status === 403) { stopKiroPoll(); setKiroLogin(null); refresh(); }
      }
    }, 1500);
  };

  useEffect(() => {
    if (open) {
      setMounted(true);
      setMsg('');
      setAdminErr('');
      setAdminKey('');
      setEditingApi(false);
      setEditingProvider(null);
      setProbePicker(null);
      refresh();
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)));
      return () => cancelAnimationFrame(raf);
    }
    setVisible(false);
    const t = setTimeout(() => setMounted(false), 320);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (open && login) startPoll();
    return stopPoll;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, !!login]);

  useEffect(() => {
    if (open && kiroLogin) startKiroPoll();
    return stopKiroPoll;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, !!kiroLogin]);

  if (!mounted) return null;

  const canManage = !!st && (!st.adminEnabled || !!st.isAdmin);
  const loggedIn = st?.loggedIn;
  const kiroSt = st?.kiro;
  const kiroLoggedIn = !!kiroSt?.loggedIn;
  const apiSt = st?.api;
  const apiLoggedIn = !!apiSt?.configured;

  const handleApiError = (e, fallback) => {
    setMsg('❌ ' + (e?.body?.error || fallback));
    if (e?.status === 403) refresh();
  };

  const doUnlockAdmin = async (e) => {
    e.preventDefault();
    if (!adminKey.trim() || busy) return;
    setBusy(true); setAdminErr(''); setMsg('');
    try {
      const r = await adminLogin(adminKey.trim());
      if (r.ok) {
        setAdminKey('');
        await refresh();
      } else {
        setAdminErr(r.error || 'Kunci admin salah.');
      }
    } finally { setBusy(false); }
  };

  const doLockAdmin = async () => {
    setBusy(true); setMsg(''); setAdminErr('');
    try {
      stopPoll();
      stopKiroPoll();
      await adminLogout();
      setLogin(null);
      setKiroLogin(null);
      await refresh();
    } finally { setBusy(false); }
  };

  // ---- Antigravity (agy) actions ----
  const doLogin = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await loginStart();
      if (!r.ok) setMsg(r.error || 'Gagal memulai login');
      setLogin({ status: r.status || 'preparing', url: r.url || null });
    } catch (e) { handleApiError(e, 'Gagal memulai login'); }
    finally { setBusy(false); }
  };
  const doCancel = async () => {
    try { await loginCancel(); stopPoll(); setLogin(null); setMsg('Login Antigravity dibatalkan.'); refresh(); }
    catch (e) { handleApiError(e, 'Gagal membatalkan login'); }
  };
  const doCode = async () => {
    if (!code.trim()) return;
    try {
      const r = await loginCode(code); setCode('');
      setMsg(r.ok ? 'Kode dikirim, menunggu konfirmasi…' : '❌ ' + r.error);
    } catch (e) { handleApiError(e, 'Gagal mengirim kode'); }
  };
  const doLogout = async () => {
    setBusy(true);
    try { const r = await logout(); setMsg(r.ok ? `👋 Logout Antigravity dari ${r.email}` : r.error); await refresh(); }
    catch (e) { handleApiError(e, 'Gagal logout'); }
    finally { setBusy(false); }
  };

  // ---- Kiro CLI (Builder ID) actions ----
  const doKiroLogin = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await kiroLoginStart();
      if (!r.ok) {
        setMsg('❌ ' + (r.error || 'Gagal memulai login Kiro'));
        return;
      }
      setKiroLogin({ status: r.status || 'preparing', url: r.url || null, code: r.code || null });
    } catch (e) { handleApiError(e, 'Gagal memulai login Kiro'); }
    finally { setBusy(false); }
  };
  const doKiroCancel = async () => {
    try {
      await kiroLoginCancel();
      stopKiroPoll();
      setKiroLogin(null);
      setMsg('Login Kiro dibatalkan (akun sebelumnya tetap terjaga).');
      refresh();
    } catch (e) { handleApiError(e, 'Gagal membatalkan login Kiro'); }
  };
  const doKiroLogout = async () => {
    setBusy(true);
    try {
      const r = await kiroLogout();
      setMsg(r.ok ? `👋 Logout Kiro dari ${r.email}` : ('❌ ' + r.error));
      await refresh();
    } catch (e) { handleApiError(e, 'Gagal logout Kiro'); }
    finally { setBusy(false); }
  };
  const copyKiroCode = async () => {
    if (!kiroLogin?.code) return;
    try {
      await navigator.clipboard.writeText(kiroLogin.code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1600);
    } catch {}
  };

  // ---- Provider API (Base URL + API Key + Whitelist + Fallback & Multi-Provider) actions ----
  const openProbePicker = async (target) => {
    setProbePicker({ target, loading: true, error: '', models: [], query: '' });
    try {
      const payload = target === 'provider'
        ? {
            providerName: editingProvider?.isNew ? '' : providerForm.name.trim().toLowerCase(),
            baseUrl: providerForm.baseUrl.trim(),
            apiKey: providerForm.apiKey.trim(),
          }
        : {
            baseUrl: apiForm.baseUrl.trim(),
            apiKey: apiForm.apiKey.trim(),
          };
      const r = await customApiProbeModels(payload);
      if (!r?.ok) {
        setProbePicker({ target, loading: false, error: r?.error || 'Gagal mengambil /models.', models: [], query: '' });
        return;
      }
      setProbePicker({ target, loading: false, error: '', models: r.models || [], query: '' });
    } catch (e2) {
      setProbePicker({
        target,
        loading: false,
        error: e2?.body?.error || 'Gagal mengambil daftar /models.',
        models: [],
        query: '',
      });
    }
  };
  const toggleModelInCsv = (fieldValue, modelId) => {
    const cur = parseModelCsv(fieldValue);
    const exists = cur.includes(modelId);
    const next = exists ? cur.filter((x) => x !== modelId) : [...cur, modelId];
    return next.join(', ');
  };
  const openApiEditor = () => {
    setMsg('');
    setEditingProvider(null);
    setProbePicker(null);
    setApiForm({
      baseUrl: '',
      apiKey: '',
      defaultModel: apiSt?.defaultModel || '',
      allowedModels: (apiSt?.allowedModels || []).join(', '),
      showAllModels: !!apiSt?.showAllModels,
      fallbackModels: (apiSt?.fallbackModels || []).join(', '),
      apiMode: apiSt?.apiMode || 'auto',
      reasoningEffort: apiSt?.reasoningEffort || 'auto',
      tavilyApiKey: '',
      clearTavilyKey: false,
    });
    setEditingApi(true);
  };
  const doSaveApi = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      const r = await customApiSaveConfig({
        baseUrl: apiForm.baseUrl.trim(),
        apiKey: apiForm.apiKey.trim(),
        defaultModel: apiForm.defaultModel.trim(),
        allowedModels: apiForm.allowedModels,
        showAllModels: !!apiForm.showAllModels,
        fallbackModels: apiForm.fallbackModels,
        apiMode: apiForm.apiMode,
        reasoningEffort: apiForm.reasoningEffort,
        tavilyApiKey: apiForm.tavilyApiKey.trim(),
        clearTavilyKey: Boolean(apiForm.clearTavilyKey && !apiForm.tavilyApiKey.trim()),
      });
      if (!r.ok) {
        setMsg('❌ ' + (r.error || 'Gagal menyimpan konfigurasi API.'));
        return;
      }
      setEditingApi(false);
      setProbePicker(null);
      const modeNote = apiForm.showAllModels
        ? ' (menampilkan semua /models)'
        : ` (${parseModelCsv([apiForm.defaultModel, apiForm.allowedModels].join(',')).length} model diizinkan)`;
      setMsg(`✅ Konfigurasi API disimpan${modeNote}.`);
      await refresh();
      onApiChanged?.();
    } catch (e2) {
      handleApiError(e2, 'Gagal menyimpan konfigurasi API');
    } finally {
      setBusy(false);
    }
  };
  const openAddProvider = () => {
    setMsg('');
    setEditingApi(false);
    setProbePicker(null);
    setShowProvidersPanel(true);
    setProviderForm({
      name: '',
      baseUrl: '',
      apiKey: '',
      models: '',
      apiMode: 'auto',
      reasoningEffort: 'auto',
    });
    setEditingProvider({ isNew: true });
  };
  const openEditProvider = (prov) => {
    setMsg('');
    setEditingApi(false);
    setProbePicker(null);
    setShowProvidersPanel(true);
    setProviderForm({
      name: prov.name,
      baseUrl: '',
      apiKey: '',
      models: (prov.models || []).join(', '),
      apiMode: prov.apiMode || 'auto',
      reasoningEffort: prov.reasoningEffort || 'auto',
    });
    setEditingProvider({ isNew: false, prov });
  };
  const doSaveProvider = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      const r = await customApiUpsertProvider({
        name: providerForm.name.trim().toLowerCase(),
        baseUrl: providerForm.baseUrl.trim(),
        apiKey: providerForm.apiKey.trim(),
        models: providerForm.models,
        apiMode: providerForm.apiMode,
        reasoningEffort: providerForm.reasoningEffort,
      });
      if (!r.ok) {
        setMsg('❌ ' + (r.error || 'Gagal menyimpan provider cadangan.'));
        return;
      }
      setEditingProvider(null);
      setProbePicker(null);
      const countNote = r.verifiedModelsCount ? ` (${r.verifiedModelsCount} model terdeteksi di server)` : '';
      setMsg(`✅ Provider cadangan "${r.name}" disimpan${countNote}.`);
      await refresh();
      onApiChanged?.();
    } catch (e2) {
      handleApiError(e2, 'Gagal menyimpan provider cadangan');
    } finally {
      setBusy(false);
    }
  };
  const doDeleteProvider = async (name) => {
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      const r = await customApiDeleteProvider(name);
      if (editingProvider?.prov?.name === name) {
        setEditingProvider(null);
        setProbePicker(null);
      }
      setMsg(r.ok ? `🗑️ Provider cadangan "${name}" dihapus.` : ('❌ ' + r.error));
      await refresh();
      onApiChanged?.();
    } catch (e2) {
      handleApiError(e2, 'Gagal menghapus provider cadangan');
    } finally {
      setBusy(false);
    }
  };
  const doMoveProvider = async (name, dir) => {
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      const r = await customApiReorderProvider(name, dir);
      if (!r.ok) setMsg('❌ ' + (r.error || 'Gagal mengubah urutan.'));
      await refresh();
    } catch (e2) {
      handleApiError(e2, 'Gagal mengubah urutan provider');
    } finally {
      setBusy(false);
    }
  };
  const doResetHealth = async () => {
    if (busy) return;
    setBusy(true); setMsg('');
    try {
      await customApiResetHealth();
      setMsg('✅ Cooldown circuit breaker berhasil direset.');
      await refresh();
    } catch (e2) {
      handleApiError(e2, 'Gagal mereset cooldown');
    } finally {
      setBusy(false);
    }
  };
  const doApiLogout = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await customApiLogout();
      setEditingApi(false);
      setProbePicker(null);
      setMsg(r.ok ? `👋 API Key utama dihapus dari ${r.email}` : ('❌ ' + r.error));
      await refresh();
      onApiChanged?.();
    } catch (e) {
      handleApiError(e, 'Gagal menghapus konfigurasi API');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className={'settings-overlay' + (visible ? ' open' : '')} onClick={onClose} />
      <div className={'settings-sheet' + (visible ? ' open' : '')}>
        <div className="settings-page">
          <div className="settings-handle" />
          <div className="settings-head">
            <span className="settings-title">Akun Provider</span>
            <button className="settings-close" onClick={onClose} type="button" aria-label="Tutup"><X size={18} /></button>
          </div>

          {/* 1. Kartu Status Antigravity */}
          <div className="account-section-label">Antigravity (agy)</div>
          <div className="account-card">
            <span className="account-avatar">{loggedIn ? <CircleCheck size={22} color="#22c55e" /> : <User size={22} />}</span>
            <div className="account-info">
              <div className="account-name">{loggedIn ? st.email : (st ? 'Belum login' : 'Memuat…')}</div>
              <div className="account-sub">
                {st ? `Google OAuth · antrean ${st.running}/${st.maxParallel}${st.queued ? ` · ${st.queued} menunggu` : ''}` : 'Memuat…'}
              </div>
            </div>
          </div>

          {canManage && (
            login ? (
              <div className="account-actions-group">
                {!login.url ? (
                  <div className="account-status"><Loader size={16} className="spin" /> Menyiapkan link login Google…</div>
                ) : (
                  <>
                    <div className="account-status"><Loader size={16} className="spin" /> Menunggu kamu login di Google…</div>
                    <a className="account-btn primary" href={login.url} target="_blank" rel="noreferrer">
                      <ExternalLink size={18} /> Buka halaman login Google
                    </a>
                    <div className="key-row" style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                      <input
                        className="key-input"
                        placeholder="Kode otorisasi (kalau diminta)"
                        value={code}
                        onChange={e => setCode(e.target.value)}
                        style={{ flex: 1, padding: 12, borderRadius: 12, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)' }}
                      />
                      <button className="account-btn" style={{ width: 'auto', marginBottom: 0 }} onClick={doCode}><KeyRound size={16} /></button>
                    </div>
                  </>
                )}
                <button className="account-btn danger" onClick={doCancel}><X size={18} /> Batalkan</button>
              </div>
            ) : loggedIn ? (
              <div className="account-btn-row">
                <button className="account-btn" disabled={busy} onClick={doLogin}><LogIn size={17} /> Ganti akun</button>
                <button className="account-btn danger" disabled={busy} onClick={doLogout}>
                  {busy ? <Loader size={17} className="spin" /> : <LogOut size={17} />} Logout
                </button>
              </div>
            ) : (
              <button className="account-btn primary" disabled={busy} onClick={doLogin}>
                {busy ? <Loader size={18} className="spin" /> : <LogIn size={18} />} Login dengan Google
              </button>
            )
          )}

          {/* 2. Kartu Status Kiro CLI */}
          <div className="account-section-label" style={{ marginTop: 8 }}>Kiro CLI</div>
          <div className="account-card">
            <span className="account-avatar">{kiroLoggedIn ? <CircleCheck size={22} color="#22c55e" /> : <User size={22} />}</span>
            <div className="account-info">
              <div className="account-name">
                {!st ? 'Memuat…' : !kiroSt?.installed ? 'Belum terpasang' : (kiroLoggedIn ? kiroSt.email : 'Belum login')}
              </div>
              <div className="account-sub">
                {!st
                  ? 'Memuat…'
                  : kiroLoggedIn
                    ? `${kiroSt.authMethod || 'Builder ID'} · Aktif`
                    : 'AWS Builder ID (Device Flow)'}
              </div>
            </div>
          </div>

          {canManage && kiroSt?.installed && (
            kiroLogin ? (
              <div className="account-actions-group">
                {!kiroLogin.url ? (
                  <div className="account-status"><Loader size={16} className="spin" /> Menyiapkan kode aktivasi Builder ID…</div>
                ) : (
                  <>
                    <div className="account-status"><Loader size={16} className="spin" /> Menunggu konfirmasi di AWS Builder ID…</div>
                    {kiroLogin.code && (
                      <div className="kiro-code-box">
                        <span className="kiro-code-label">Kode Perangkat:</span>
                        <strong className="kiro-code-val">{kiroLogin.code}</strong>
                        <button type="button" className="kiro-code-copy" onClick={copyKiroCode} title="Salin kode">
                          {copiedCode ? <Check size={15} /> : <Copy size={15} />}
                        </button>
                      </div>
                    )}
                    <a className="account-btn primary" href={kiroLogin.url} target="_blank" rel="noreferrer">
                      <ExternalLink size={18} /> Buka halaman aktivasi Builder ID
                    </a>
                  </>
                )}
                <button className="account-btn danger" onClick={doKiroCancel}><X size={18} /> Batalkan</button>
              </div>
            ) : kiroLoggedIn ? (
              <div className="account-btn-row">
                <button className="account-btn" disabled={busy} onClick={doKiroLogin}><LogIn size={17} /> Ganti akun</button>
                <button className="account-btn danger" disabled={busy} onClick={doKiroLogout}>
                  {busy ? <Loader size={17} className="spin" /> : <LogOut size={17} />} Logout
                </button>
              </div>
            ) : (
              <button className="account-btn primary" disabled={busy} onClick={doKiroLogin}>
                {busy ? <Loader size={18} className="spin" /> : <LogIn size={18} />} Login dengan Builder ID
              </button>
            )
          )}

          {/* 3. Kartu Status Provider API */}
          <div className="account-section-label" style={{ marginTop: 8 }}>API (Direct Gateway · Multi-Provider)</div>
          <div className="account-card">
            <span className="account-avatar">{apiLoggedIn ? <CircleCheck size={22} color="#22c55e" /> : <KeyRound size={21} />}</span>
            <div className="account-info">
              <div className="account-name">
                {!st ? 'Memuat…' : apiSt?.defaultConfigured ? `${apiSt.host} · ${apiSt.maskedKey}` : apiLoggedIn ? apiSt.email : 'Belum diatur'}
              </div>
              <div className="account-sub">
                {!st
                  ? 'Memuat…'
                  : apiLoggedIn
                    ? `${API_MODE_LABELS[apiSt.apiMode] || 'Auto'} · ${apiSt.defaultModel || '-'} · ${apiSt.showAllModels ? 'semua /models' : `${parseModelCsv([apiSt.defaultModel, ...(apiSt.allowedModels || [])].join(',')).length} model whitelist`}${apiSt.fallbackModels?.length ? ` (+${apiSt.fallbackModels.length} fb)` : ''}${apiSt.providerCount ? ` · ${apiSt.providerCount} cadangan` : ''} · ${apiSt.tavilyConfigured ? `Tavily ${apiSt.maskedTavilyKey}` : 'Search: DDG'}`
                    : 'OpenAI / Responses / Anthropic Gateway'}
              </div>
            </div>
          </div>

          {canManage && (
            editingApi ? (
              <form className="api-config-box" onSubmit={doSaveApi}>
                <div className="api-field">
                  <label className="api-field-label">Base URL (Utama)</label>
                  <input
                    className="api-input"
                    type="password"
                    autoComplete="off"
                    required={!apiSt?.defaultConfigured}
                    placeholder={
                      apiSt?.defaultConfigured
                        ? `Kosongkan jika tetap (${apiSt.maskedBaseUrl || apiSt.host})`
                        : 'https://api.provider.com/v1'
                    }
                    value={apiForm.baseUrl}
                    onChange={(e) => setApiForm((p) => ({ ...p, baseUrl: e.target.value }))}
                  />
                </div>
                <div className="api-field">
                  <label className="api-field-label">API Key (Utama)</label>
                  <input
                    className="api-input"
                    type="password"
                    autoComplete="off"
                    placeholder={apiSt?.defaultConfigured ? `Kosongkan jika tetap (${apiSt.maskedKey})` : 'sk-...'}
                    value={apiForm.apiKey}
                    onChange={(e) => setApiForm((p) => ({ ...p, apiKey: e.target.value }))}
                  />
                </div>
                <div className="api-field">
                  <label className="api-field-label">Model Default</label>
                  <input
                    className="api-input"
                    type="text"
                    required
                    placeholder="contoh: qwen4-35b-a3b-uncensored"
                    value={apiForm.defaultModel}
                    onChange={(e) => setApiForm((p) => ({ ...p, defaultModel: e.target.value }))}
                  />
                  {(() => {
                    const choices = parseModelCsv([apiForm.defaultModel, apiForm.allowedModels].join(','));
                    if (choices.length <= 1) return null;
                    return (
                      <div className="api-default-chips">
                        {choices.map((id) => {
                          const active = apiForm.defaultModel.trim() === id;
                          return (
                            <button
                              key={id}
                              type="button"
                              className={'api-choice-chip' + (active ? ' active' : '')}
                              onClick={() => setApiForm((p) => ({ ...p, defaultModel: id }))}
                            >
                              {id}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>
                <div className="api-field">
                  <div className="api-field-row">
                    <label className="api-field-label">Daftar Model Utama (pisah koma)</label>
                    <button
                      type="button"
                      className="api-inline-action"
                      onClick={() => (probePicker?.target === 'default' ? setProbePicker(null) : openProbePicker('default'))}
                    >
                      <ListChecks size={13} />
                      {probePicker?.target === 'default' ? 'Tutup /models' : 'Pilih dari /models'}
                    </button>
                  </div>
                  <input
                    className="api-input"
                    type="text"
                    placeholder="model tambahan yang boleh dipilih di tab API"
                    value={apiForm.allowedModels}
                    onChange={(e) => setApiForm((p) => ({ ...p, allowedModels: e.target.value }))}
                  />
                  {probePicker?.target === 'default' && (
                    <div className="api-probe-box">
                      <div className="api-probe-head">
                        <div className="api-probe-search">
                          <Search size={13} />
                          <input
                            type="text"
                            placeholder="Cari model dari /models…"
                            value={probePicker.query}
                            onChange={(e) => setProbePicker((p) => ({ ...p, query: e.target.value }))}
                          />
                        </div>
                        <button type="button" className="api-icon-btn" onClick={() => setProbePicker(null)} aria-label="Tutup">
                          <X size={13} />
                        </button>
                      </div>
                      {probePicker.loading ? (
                        <div className="api-probe-msg"><Loader size={14} className="spin" /> Mengambil /models…</div>
                      ) : probePicker.error ? (
                        <div className="api-probe-msg err">{probePicker.error}</div>
                      ) : (
                        <div className="api-probe-list">
                          {probePicker.models
                            .filter((m) => {
                              const q = probePicker.query.trim().toLowerCase();
                              return !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q);
                            })
                            .map((m) => {
                              const selectedList = parseModelCsv(apiForm.allowedModels);
                              const isDefault = apiForm.defaultModel.trim() === m.id;
                              const checked = selectedList.includes(m.id);
                              return (
                                <div key={m.id} className={'api-probe-row' + (checked || isDefault ? ' selected' : '')}>
                                  <button
                                    type="button"
                                    className="api-probe-pick"
                                    onClick={() => setApiForm((p) => ({ ...p, allowedModels: toggleModelInCsv(p.allowedModels, m.id) }))}
                                  >
                                    <span className={'api-probe-check' + (checked ? ' on' : '')}>
                                      {checked ? <Check size={11} /> : null}
                                    </span>
                                    <span className="api-probe-id">{m.id}</span>
                                  </button>
                                  <button
                                    type="button"
                                    className={'api-probe-def' + (isDefault ? ' active' : '')}
                                    onClick={() => setApiForm((p) => ({ ...p, defaultModel: m.id }))}
                                  >
                                    {isDefault ? 'Default' : 'Jadikan Default'}
                                  </button>
                                </div>
                              );
                            })}
                        </div>
                      )}
                    </div>
                  )}
                  <label className="api-check-row">
                    <input
                      type="checkbox"
                      checked={!!apiForm.showAllModels}
                      onChange={(e) => setApiForm((p) => ({ ...p, showAllModels: e.target.checked }))}
                    />
                    <span>Tampilkan semua model dari /models</span>
                  </label>
                  <div className="api-field-hint">
                    {apiForm.showAllModels
                      ? 'Aktif: seluruh model di gateway akan muncul bebas di tab API (hati-hati risiko pilih model mahal).'
                      : 'Nonaktif (disarankan): tab API hanya menampilkan Model Default, Daftar Model Utama, & Provider Cadangan.'}
                  </div>
                </div>
                <div className="api-field">
                  <label className="api-field-label">Fallback Models Default (otomatis jika error, pisah koma)</label>
                  <input
                    className="api-input"
                    type="text"
                    placeholder="opsional, terpisah dari daftar model utama"
                    value={apiForm.fallbackModels}
                    onChange={(e) => setApiForm((p) => ({ ...p, fallbackModels: e.target.value }))}
                  />
                </div>
                <div className="api-config-grid">
                  <div className="api-field">
                    <label className="api-field-label">Protokol</label>
                    <select
                      className="api-select"
                      value={apiForm.apiMode}
                      onChange={(e) => setApiForm((p) => ({ ...p, apiMode: e.target.value }))}
                    >
                      <option value="auto">Auto</option>
                      <option value="codex_responses">Responses (/v1/responses)</option>
                      <option value="chat_completions">Chat Completions</option>
                      <option value="anthropic_messages">Anthropic (/v1/messages)</option>
                    </select>
                  </div>
                  <div className="api-field">
                    <label className="api-field-label">Reasoning</label>
                    <select
                      className="api-select"
                      value={apiForm.reasoningEffort}
                      onChange={(e) => setApiForm((p) => ({ ...p, reasoningEffort: e.target.value }))}
                    >
                      <option value="auto">Auto</option>
                      <option value="none">None (Mati)</option>
                      <option value="low">Low (Cepat)</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="xhigh">XHigh</option>
                      <option value="max">Max</option>
                    </select>
                  </div>
                </div>
                <div className="api-field">
                  <div className="api-field-row">
                    <label className="api-field-label">Tavily API Key (Web Search)</label>
                    {apiSt?.tavilyConfigured && !apiForm.tavilyApiKey.trim() && (
                      <button
                        type="button"
                        className="api-inline-clear"
                        onClick={() => setApiForm((p) => ({ ...p, clearTavilyKey: !p.clearTavilyKey }))}
                      >
                        {apiForm.clearTavilyKey ? 'Batal hapus' : 'Hapus Tavily'}
                      </button>
                    )}
                  </div>
                  <input
                    className="api-input"
                    type="password"
                    autoComplete="off"
                    placeholder={
                      apiForm.clearTavilyKey
                        ? 'Akan dihapus (kembali ke DuckDuckGo)'
                        : apiSt?.tavilyConfigured
                          ? `Kosongkan jika tetap (${apiSt.maskedTavilyKey})`
                          : 'Opsional: tvly-... (bisa pisah koma)'
                    }
                    value={apiForm.tavilyApiKey}
                    onChange={(e) => setApiForm((p) => ({ ...p, tavilyApiKey: e.target.value, clearTavilyKey: false }))}
                  />
                </div>
                <div className="account-btn-row" style={{ marginTop: 4, marginBottom: 0 }}>
                  <button type="button" className="account-btn" disabled={busy} onClick={() => setEditingApi(false)}>
                    <X size={16} /> Batal
                  </button>
                  <button
                    type="submit"
                    className="account-btn primary"
                    disabled={busy || !apiForm.defaultModel.trim() || (!apiSt?.defaultConfigured && (!apiForm.baseUrl.trim() || !apiForm.apiKey.trim()))}
                  >
                    {busy ? <Loader size={16} className="spin" /> : <Save size={16} />} Simpan
                  </button>
                </div>
              </form>
            ) : apiSt?.defaultConfigured ? (
              <div className="account-btn-row">
                <button className="account-btn" type="button" disabled={busy} onClick={openApiEditor}>
                  <SlidersHorizontal size={16} /> Ubah API
                </button>
                <button className="account-btn danger" type="button" disabled={busy} onClick={doApiLogout}>
                  {busy ? <Loader size={17} className="spin" /> : <LogOut size={17} />} Hapus Key
                </button>
              </div>
            ) : (
              <button className="account-btn primary" type="button" disabled={busy} onClick={openApiEditor}>
                <KeyRound size={17} /> Atur Base URL & API Key
              </button>
            )
          )}

          {/* Panel Fallback Chain & Multi-Provider Cadangan */}
          {apiSt && (apiSt.chainPreview?.length > 1 || apiSt.providerCount > 0 || canManage) && (
            <div className="api-providers-wrap">
              <button
                type="button"
                className="api-providers-toggle"
                onClick={() => setShowProvidersPanel((v) => !v)}
              >
                <span className="api-providers-toggle-left">
                  <Layers size={15} />
                  <span>Fallback & Provider Cadangan</span>
                  <span className="api-count-badge">
                    {apiSt.providerCount || 0} provider · {apiSt.chainPreview?.length || 0} rantai
                  </span>
                </span>
                {showProvidersPanel ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </button>

              {showProvidersPanel && (
                <div className="api-providers-body">
                  {/* Pratinjau Rantai Fallback Aktif */}
                  {apiSt.chainPreview?.length > 0 && (
                    <div className="api-chain-box">
                      <div className="api-field-row">
                        <span className="api-field-label">Urutan Rantai Fallback Aktif</span>
                        {canManage && apiSt.anyCooling && (
                          <button type="button" className="api-inline-action" disabled={busy} onClick={doResetHealth}>
                            <RotateCcw size={12} /> Reset Cooldown
                          </button>
                        )}
                      </div>
                      <div className="api-chain-list">
                        {apiSt.chainPreview.map((item) => (
                          <span key={item.spec} className={'api-chain-chip' + (item.healthy ? '' : ' cooling')}>
                            <span className={'api-health-dot' + (item.healthy ? ' ok' : ' warn')} />
                            <strong>#{item.order}</strong> {item.label}
                            {!item.healthy && item.cooldownSec > 0 ? ` (${item.cooldownSec}s)` : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Daftar Provider Cadangan */}
                  {(apiSt.providers || []).length > 0 ? (
                    <div className="api-prov-list">
                      {apiSt.providers.map((prov, idx) => (
                        <div key={prov.name} className="api-prov-item">
                          <div className="api-prov-head">
                            <div className="api-prov-title">
                              <span className={'api-health-dot' + (prov.healthy ? ' ok' : ' warn')} />
                              <span className="api-prov-order">#{prov.order}</span>
                              <strong>{prov.name}</strong>
                              <span className="api-prov-host">{prov.host} · {prov.maskedKey}</span>
                            </div>
                            {canManage && (
                              <div className="api-prov-actions">
                                <button
                                  type="button"
                                  className="api-icon-btn"
                                  title="Naikkan prioritas"
                                  disabled={busy || idx === 0}
                                  onClick={() => doMoveProvider(prov.name, 'up')}
                                >
                                  <ArrowUp size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="api-icon-btn"
                                  title="Turunkan prioritas"
                                  disabled={busy || idx === apiSt.providers.length - 1}
                                  onClick={() => doMoveProvider(prov.name, 'down')}
                                >
                                  <ArrowDown size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="api-icon-btn"
                                  title="Edit provider"
                                  disabled={busy}
                                  onClick={() => openEditProvider(prov)}
                                >
                                  <Pencil size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="api-icon-btn danger"
                                  title="Hapus provider"
                                  disabled={busy}
                                  onClick={() => doDeleteProvider(prov.name)}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            )}
                          </div>
                          <div className="api-prov-meta">
                            {API_MODE_LABELS[prov.apiMode] || 'Auto'} · Reasoning {prov.reasoningEffort || 'auto'}
                            {!prov.healthy && prov.cooldownSec > 0 ? ` · Cooldown ${prov.cooldownSec}s` : ''}
                          </div>
                          {prov.models?.length > 0 ? (
                            <div className="api-prov-models">
                              {prov.models.map((m) => (
                                <span key={m} className="api-model-pill">{m}</span>
                              ))}
                            </div>
                          ) : (
                            <div className="api-prov-meta" style={{ color: '#f59e0b' }}>
                              Belum ada model fallback diatur (edit untuk menambahkan model).
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="api-prov-empty">
                      Belum ada provider cadangan. Tambahkan provider cadangan agar AI otomatis failover saat provider utama sibuk/limit.
                    </div>
                  )}

                  {/* Form Tambah / Edit Provider Cadangan */}
                  {canManage && (
                    editingProvider ? (
                      <form className="api-config-box" style={{ marginTop: 8, marginBottom: 0 }} onSubmit={doSaveProvider}>
                        <div className="api-field">
                          <label className="api-field-label">
                            {editingProvider.isNew ? 'Nama Provider Cadangan (huruf kecil, tanpa spasi)' : `Edit Provider "${providerForm.name}"`}
                          </label>
                          <input
                            className="api-input"
                            type="text"
                            required
                            disabled={!editingProvider.isNew}
                            placeholder="contoh: xingchi, openrouter, deepseek"
                            value={providerForm.name}
                            onChange={(e) => setProviderForm((p) => ({ ...p, name: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') }))}
                          />
                        </div>
                        <div className="api-field">
                          <label className="api-field-label">Base URL</label>
                          <input
                            className="api-input"
                            type="password"
                            autoComplete="off"
                            required={editingProvider.isNew}
                            placeholder={
                              editingProvider.isNew
                                ? 'https://api.cadangan.com/v1'
                                : `Kosongkan jika tetap (${editingProvider.prov?.maskedBaseUrl || editingProvider.prov?.host})`
                            }
                            value={providerForm.baseUrl}
                            onChange={(e) => setProviderForm((p) => ({ ...p, baseUrl: e.target.value }))}
                          />
                        </div>
                        <div className="api-field">
                          <label className="api-field-label">API Key</label>
                          <input
                            className="api-input"
                            type="password"
                            autoComplete="off"
                            required={editingProvider.isNew}
                            placeholder={
                              editingProvider.isNew
                                ? 'sk-...'
                                : `Kosongkan jika tetap (${editingProvider.prov?.maskedKey})`
                            }
                            value={providerForm.apiKey}
                            onChange={(e) => setProviderForm((p) => ({ ...p, apiKey: e.target.value }))}
                          />
                        </div>
                        <div className="api-field">
                          <div className="api-field-row">
                            <label className="api-field-label">Daftar Model Fallback (pisah koma)</label>
                            <button
                              type="button"
                              className="api-inline-action"
                              onClick={() => (probePicker?.target === 'provider' ? setProbePicker(null) : openProbePicker('provider'))}
                            >
                              <ListChecks size={13} />
                              {probePicker?.target === 'provider' ? 'Tutup /models' : 'Pilih dari /models'}
                            </button>
                          </div>
                          <input
                            className="api-input"
                            type="text"
                            placeholder="contoh: gpt-6.1-sol, claude-sonnet-4-5"
                            value={providerForm.models}
                            onChange={(e) => setProviderForm((p) => ({ ...p, models: e.target.value }))}
                          />
                          {probePicker?.target === 'provider' && (
                            <div className="api-probe-box">
                              <div className="api-probe-head">
                                <div className="api-probe-search">
                                  <Search size={13} />
                                  <input
                                    type="text"
                                    placeholder="Cari model dari /models…"
                                    value={probePicker.query}
                                    onChange={(e) => setProbePicker((p) => ({ ...p, query: e.target.value }))}
                                  />
                                </div>
                                <button type="button" className="api-icon-btn" onClick={() => setProbePicker(null)} aria-label="Tutup">
                                  <X size={13} />
                                </button>
                              </div>
                              {probePicker.loading ? (
                                <div className="api-probe-msg"><Loader size={14} className="spin" /> Mengambil /models…</div>
                              ) : probePicker.error ? (
                                <div className="api-probe-msg err">{probePicker.error}</div>
                              ) : (
                                <div className="api-probe-list">
                                  {probePicker.models
                                    .filter((m) => {
                                      const q = probePicker.query.trim().toLowerCase();
                                      return !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q);
                                    })
                                    .map((m) => {
                                      const checked = parseModelCsv(providerForm.models).includes(m.id);
                                      return (
                                        <div key={m.id} className={'api-probe-row' + (checked ? ' selected' : '')}>
                                          <button
                                            type="button"
                                            className="api-probe-pick"
                                            onClick={() => setProviderForm((p) => ({ ...p, models: toggleModelInCsv(p.models, m.id) }))}
                                          >
                                            <span className={'api-probe-check' + (checked ? ' on' : '')}>
                                              {checked ? <Check size={11} /> : null}
                                            </span>
                                            <span className="api-probe-id">{m.id}</span>
                                          </button>
                                        </div>
                                      );
                                    })}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="api-config-grid">
                          <div className="api-field">
                            <label className="api-field-label">Protokol</label>
                            <select
                              className="api-select"
                              value={providerForm.apiMode}
                              onChange={(e) => setProviderForm((p) => ({ ...p, apiMode: e.target.value }))}
                            >
                              <option value="auto">Auto</option>
                              <option value="codex_responses">Responses</option>
                              <option value="chat_completions">Chat Completions</option>
                              <option value="anthropic_messages">Anthropic</option>
                            </select>
                          </div>
                          <div className="api-field">
                            <label className="api-field-label">Reasoning</label>
                            <select
                              className="api-select"
                              value={providerForm.reasoningEffort}
                              onChange={(e) => setProviderForm((p) => ({ ...p, reasoningEffort: e.target.value }))}
                            >
                              <option value="auto">Auto</option>
                              <option value="none">None</option>
                              <option value="low">Low</option>
                              <option value="medium">Medium</option>
                              <option value="high">High</option>
                              <option value="xhigh">XHigh</option>
                              <option value="max">Max</option>
                            </select>
                          </div>
                        </div>
                        <div className="account-btn-row" style={{ marginTop: 4, marginBottom: 0 }}>
                          <button type="button" className="account-btn" disabled={busy} onClick={() => setEditingProvider(null)}>
                            <X size={15} /> Batal
                          </button>
                          <button
                            type="submit"
                            className="account-btn primary"
                            disabled={busy || !providerForm.name.trim() || (editingProvider.isNew && (!providerForm.baseUrl.trim() || !providerForm.apiKey.trim()))}
                          >
                            {busy ? <Loader size={15} className="spin" /> : <Save size={15} />} Simpan
                          </button>
                        </div>
                      </form>
                    ) : (
                      <button type="button" className="account-btn" style={{ marginTop: 8, marginBottom: 0 }} disabled={busy} onClick={openAddProvider}>
                        <Plus size={16} /> Tambah Provider Cadangan
                      </button>
                    )
                  )}
                </div>
              )}
            </div>
          )}

          {/* Form buka kunci admin bersama */}
          {st && !canManage && (
            <form className="admin-lock-box" onSubmit={doUnlockAdmin}>
              <div className="admin-lock-head">
                <Lock size={16} />
                <span>Pengelolaan akun dikunci. Masukkan kunci admin untuk mengatur Antigravity, Kiro, atau API.</span>
              </div>
              <input
                className="auth-input"
                type="password"
                autoComplete="off"
                placeholder="Kunci admin"
                value={adminKey}
                onChange={(e) => { setAdminKey(e.target.value); if (adminErr) setAdminErr(''); }}
              />
              {adminErr && <div className="auth-error">{adminErr}</div>}
              <button className="account-btn primary" type="submit" disabled={busy || !adminKey.trim()}>
                {busy ? <Loader size={18} className="spin" /> : <KeyRound size={17} />} Buka kunci akun
              </button>
            </form>
          )}

          {canManage && st.adminEnabled && !login && !kiroLogin && (
            <button className="account-btn admin-relock" type="button" disabled={busy} onClick={doLockAdmin}>
              <ShieldCheck size={16} /> Kunci kembali akses akun
            </button>
          )}

          {msg && <div className="account-status">{msg}</div>}
          {canManage && (
            <div className="account-hint">
              Sesi login lama otomatis di-backup dan dipulihkan bila proses ganti akun dibatalkan atau gagal.
            </div>
          )}
        </div>
      </div>
    </>
  );
}
