import { useState, useEffect, useRef } from 'react';
import {
  X, LogIn, LogOut, ExternalLink, User, Loader, CircleCheck,
  KeyRound, Lock, ShieldCheck, Copy, Check, SlidersHorizontal, Save,
} from 'lucide-react';
import {
  apiStatus, loginStart, loginStatus, loginCode, loginCancel, logout,
  kiroLoginStart, kiroLoginStatus, kiroLoginCancel, kiroLogout,
  customApiSaveConfig, customApiLogout,
  adminLogin, adminLogout,
} from '../services/ai';

const API_MODE_LABELS = {
  auto: 'Auto',
  codex_responses: 'Responses (/v1/responses)',
  chat_completions: 'Chat Completions',
  anthropic_messages: 'Anthropic (/v1/messages)',
};

export default function AccountSheet({ open, onClose, onChanged }) {
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [st, setSt] = useState(null);
  const [login, setLogin] = useState(null);       // proses login Antigravity (Google)
  const [kiroLogin, setKiroLogin] = useState(null); // proses login Kiro (Builder ID)
  const [editingApi, setEditingApi] = useState(false);
  const [apiForm, setApiForm] = useState({
    baseUrl: '',
    apiKey: '',
    defaultModel: 'gpt-6.1-sol',
    apiMode: 'auto',
    reasoningEffort: 'auto',
    tavilyApiKey: '',
    clearTavilyKey: false,
  });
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

  // ---- Provider API (Base URL + API Key) actions ----
  const openApiEditor = () => {
    setMsg('');
    setApiForm({
      baseUrl: '',
      apiKey: '',
      defaultModel: apiSt?.defaultModel || 'gpt-6.1-sol',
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
      const countNote = r.verifiedModelsCount ? ` (${r.verifiedModelsCount} model terdeteksi)` : '';
      setMsg(`✅ Konfigurasi API disimpan${countNote}.`);
      await refresh();
    } catch (e2) {
      handleApiError(e2, 'Gagal menyimpan konfigurasi API');
    } finally {
      setBusy(false);
    }
  };
  const doApiLogout = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await customApiLogout();
      setEditingApi(false);
      setMsg(r.ok ? `👋 API Key dihapus dari ${r.email}` : ('❌ ' + r.error));
      await refresh();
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
          <div className="account-section-label" style={{ marginTop: 8 }}>API (Direct Gateway)</div>
          <div className="account-card">
            <span className="account-avatar">{apiLoggedIn ? <CircleCheck size={22} color="#22c55e" /> : <KeyRound size={21} />}</span>
            <div className="account-info">
              <div className="account-name">
                {!st ? 'Memuat…' : apiLoggedIn ? `${apiSt.host} · ${apiSt.maskedKey}` : 'Belum diatur'}
              </div>
              <div className="account-sub">
                {!st
                  ? 'Memuat…'
                  : apiLoggedIn
                    ? `${API_MODE_LABELS[apiSt.apiMode] || 'Auto'} · Reasoning ${apiSt.reasoningEffort || 'auto'} · ${apiSt.tavilyConfigured ? `Tavily ${apiSt.maskedTavilyKey}` : 'Search: DuckDuckGo'}`
                    : 'OpenAI / Responses / Anthropic Gateway'}
              </div>
            </div>
          </div>

          {canManage && (
            editingApi ? (
              <form className="api-config-box" onSubmit={doSaveApi}>
                <div className="api-field">
                  <label className="api-field-label">Base URL</label>
                  <input
                    className="api-input"
                    type="password"
                    autoComplete="off"
                    required={!apiLoggedIn}
                    placeholder={
                      apiLoggedIn
                        ? `Kosongkan jika tetap (${apiSt.maskedBaseUrl || apiSt.host})`
                        : 'https://api.provider.com/v1'
                    }
                    value={apiForm.baseUrl}
                    onChange={(e) => setApiForm((p) => ({ ...p, baseUrl: e.target.value }))}
                  />
                </div>
                <div className="api-field">
                  <label className="api-field-label">API Key</label>
                  <input
                    className="api-input"
                    type="password"
                    autoComplete="off"
                    placeholder={apiLoggedIn ? `Kosongkan jika tetap (${apiSt.maskedKey})` : 'sk-...'}
                    value={apiForm.apiKey}
                    onChange={(e) => setApiForm((p) => ({ ...p, apiKey: e.target.value }))}
                  />
                </div>
                <div className="api-field">
                  <label className="api-field-label">Model Default</label>
                  <input
                    className="api-input"
                    type="text"
                    placeholder="gpt-6.1-sol"
                    value={apiForm.defaultModel}
                    onChange={(e) => setApiForm((p) => ({ ...p, defaultModel: e.target.value }))}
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
                    disabled={busy || (!apiLoggedIn && (!apiForm.baseUrl.trim() || !apiForm.apiKey.trim()))}
                  >
                    {busy ? <Loader size={16} className="spin" /> : <Save size={16} />} Simpan
                  </button>
                </div>
              </form>
            ) : apiLoggedIn ? (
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
