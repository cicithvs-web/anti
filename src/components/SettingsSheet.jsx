import { useState, useEffect, useCallback, useRef } from 'react';
import {
  Moon, Type, Gauge, ChevronRight, X, Sun, Monitor, Clock,
  CalendarDays, RefreshCw, Smartphone, Bell, BellOff, Sparkles, Coins, Wallet,
} from 'lucide-react';
import { cachedQuota, isQuotaPending, loadQuota } from '../services/ai';
import { PROVIDERS } from '../data/models';

const THEMES = [
  { id: 'light', label: 'Terang', icon: Sun },
  { id: 'dark', label: 'Gelap', icon: Moon },
  { id: 'system', label: 'Sistem', icon: Monitor },
];

const FONTS = ['Default', 'Serif', 'Mono', 'Rounded'];

function Card({ icon: Icon, title, subtitle, onClick, right }) {
  return (
    <button className="settings-card" onClick={onClick} type="button">
      <span className="settings-card-icon"><Icon size={20} /></span>
      <span className="settings-card-body">
        <span className="settings-card-title">{title}</span>
        {subtitle && <span className="settings-card-sub">{subtitle}</span>}
      </span>
      {right ?? <ChevronRight size={18} className="settings-chevron" />}
    </button>
  );
}

function ThemeCard({ theme, active, onSelect }) {
  const Icon = theme.icon;
  return (
    <button type="button" className={'theme-opt' + (active ? ' active' : '')} onClick={onSelect}>
      <span className="theme-preview"><Icon size={16} /></span>
      <span className="theme-label">{theme.label}</span>
    </button>
  );
}

const WIN = { '5h': '5 jam', weekly: '1 minggu' };
const FRESH_PREFETCH_MS = 10_000;

function fmtReset(iso) {
  const ms = new Date(iso) - Date.now();
  if (!(ms > 0)) return 'segera';
  const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4);
  return d ? `${d} hari ${h} jam` : h ? `${h} jam ${m} menit` : `${m} menit`;
}

function fmtKiroReset(dateStr) {
  if (!dateStr) return '-';
  const dt = new Date(/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? `${dateStr}T00:00:00Z` : dateStr);
  if (Number.isNaN(dt.getTime())) return dateStr;
  const tgl = dt.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const sisa = fmtReset(dt.toISOString());
  return sisa === 'segera' ? tgl : `${tgl} (${sisa})`;
}

function fmtCredits(n) {
  const v = Number(n) || 0;
  if (Number.isInteger(v)) return v.toLocaleString('id-ID');
  return v.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtUpdatedAgo(at, now) {
  if (!at) return '';
  const sec = Math.max(0, Math.floor((now - at) / 1000));
  if (sec < 15) return 'Baru saja diperbarui';
  if (sec < 60) return `Diperbarui ${sec} dtk lalu`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `Diperbarui ${min} mnt lalu`;
  return `Diperbarui ${Math.floor(min / 60)} jam lalu`;
}

function QuotaSkeleton() {
  return (
    <>
      {[0, 1].map((g) => (
        <section key={g} className="limit-group" aria-hidden="true">
          <div className="skel skel-title" />
          {[0, 1].map((r) => (
            <div key={r} className="limit-row">
              <span className="skel skel-icon" />
              <span className="limit-body" style={{ flex: 1, gap: 6 }}>
                <span className="skel skel-line" style={{ width: '52%' }} />
                <span className="skel skel-bar" />
                <span className="skel skel-line" style={{ width: '38%', height: 10 }} />
              </span>
            </div>
          ))}
        </section>
      ))}
    </>
  );
}

function fmtCompactNum(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toLocaleString('id-ID', { maximumFractionDigits: 2 })}M`;
  if (v >= 1000) return `${(v / 1000).toLocaleString('id-ID', { maximumFractionDigits: 1 })}K`;
  return v.toLocaleString('id-ID');
}

function LimitPanel({ onBack, accountEmail, kiroEmail, apiEmail, initialProvider = 'agy' }) {
  const [tab, setTab] = useState(() => (initialProvider === 'kiro' ? 'kiro' : initialProvider === 'api' ? 'api' : 'agy'));
  const activeEmail = tab === 'kiro' ? kiroEmail : tab === 'api' ? apiEmail : accountEmail;

  const [agyData, setAgyData] = useState(() => {
    const c = cachedQuota(accountEmail, 'agy');
    return { groups: c?.groups || null, at: c?.at || null };
  });
  const [kiroData, setKiroData] = useState(() => {
    const c = cachedQuota(kiroEmail, 'kiro');
    return { usage: c?.usage || null, at: c?.at || null };
  });
  const [apiData, setApiData] = useState(() => {
    const c = cachedQuota(apiEmail, 'api');
    return { usage: c?.usage || null, at: c?.at || null };
  });
  const [refreshingMap, setRefreshingMap] = useState({ agy: false, kiro: false, api: false });
  const [errMap, setErrMap] = useState({ agy: '', kiro: '', api: '' });
  const [now, setNow] = useState(() => Date.now());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const fetchProviderQuota = useCallback((prov, force = true) => {
    const targetEmail = prov === 'kiro' ? kiroEmail : prov === 'api' ? apiEmail : accountEmail;
    setRefreshingMap((prev) => ({ ...prev, [prov]: true }));
    setErrMap((prev) => ({ ...prev, [prov]: '' }));

    loadQuota({ provider: prov, email: targetEmail, refresh: force })
      .then((r) => {
        if (!aliveRef.current) return;
        if (r.needLogin) {
          if (prov === 'kiro') setKiroData({ usage: null, at: null });
          else if (prov === 'api') setApiData({ usage: null, at: null });
          else setAgyData({ groups: null, at: null });
          setErrMap((prev) => ({
            ...prev,
            [prov]: prov === 'kiro'
              ? 'Login Kiro dulu lewat menu Akun untuk melihat sisa Credit.'
              : prov === 'api'
                ? 'Atur Base URL & API Key dulu lewat menu Akun untuk melihat saldo API.'
                : 'Login Antigravity dulu lewat menu Akun untuk melihat limit asli.',
          }));
        } else if (!r.ok) {
          setErrMap((prev) => ({ ...prev, [prov]: r.error || 'Gagal mengambil kuota terbaru.' }));
        } else if (prov === 'kiro') {
          setKiroData({ usage: r.usage || null, at: r.at || Date.now() });
          setNow(Date.now());
        } else if (prov === 'api') {
          setApiData({ usage: r.usage || null, at: r.at || Date.now() });
          setNow(Date.now());
        } else {
          setAgyData({ groups: r.groups || [], at: r.at || Date.now() });
          setNow(Date.now());
        }
      })
      .catch(() => {
        if (aliveRef.current) {
          setErrMap((prev) => ({ ...prev, [prov]: 'Gagal mengambil kuota terbaru.' }));
        }
      })
      .finally(() => {
        if (aliveRef.current) {
          setRefreshingMap((prev) => ({ ...prev, [prov]: false }));
        }
      });
  }, [accountEmail, kiroEmail, apiEmail]);

  useEffect(() => {
    const c = cachedQuota(activeEmail, tab);
    if (tab === 'kiro') {
      if (c) setKiroData({ usage: c.usage, at: c.at });
      else setKiroData({ usage: null, at: null });
    } else if (tab === 'api') {
      if (c) setApiData({ usage: c.usage, at: c.at });
      else setApiData({ usage: null, at: null });
    } else if (c) {
      setAgyData({ groups: c.groups, at: c.at });
    } else {
      setAgyData({ groups: null, at: null });
    }

    const recentlyFetched = c?.at && Date.now() - c.at <= FRESH_PREFETCH_MS && !isQuotaPending(tab);
    if (recentlyFetched) {
      setRefreshingMap((prev) => ({ ...prev, [tab]: false }));
      setErrMap((prev) => ({ ...prev, [tab]: '' }));
      return;
    }
    fetchProviderQuota(tab, true);
  }, [tab, activeEmail, fetchProviderQuota]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const tabIndex = Math.max(0, PROVIDERS.findIndex((p) => p.id === tab));
  const refreshing = !!refreshingMap[tab];
  const err = errMap[tab] || '';
  const hasPayload = tab === 'kiro' ? !!kiroData.usage : tab === 'api' ? !!apiData.usage : !!agyData.groups;
  const updatedAt = tab === 'kiro' ? kiroData.at : tab === 'api' ? apiData.at : agyData.at;

  const statusText = refreshing
    ? (hasPayload ? 'Memperbarui kuota terbaru…' : 'Mengambil kuota…')
    : err && hasPayload
      ? `${err} · ${fmtUpdatedAgo(updatedAt, now)}`
      : fmtUpdatedAgo(updatedAt, now);

  const kiroUsage = kiroData.usage;
  const kiroBreakdowns = kiroUsage?.usageBreakdowns || [];
  const kiroBonus = kiroUsage?.bonusCredits || [];
  const kiroAddOns = (kiroUsage?.addOnCredits || []).filter((a) => a.isActive);

  return (
    <div className="settings-page">
      <div className="settings-page-head">
        <button className="settings-back" onClick={onBack} type="button" aria-label="Kembali">
          <ChevronRight size={20} style={{ transform: 'rotate(180deg)' }} />
        </button>
        <span className="settings-page-title">Limit</span>
        <button
          className="settings-refresh"
          onClick={() => fetchProviderQuota(tab, true)}
          type="button"
          disabled={refreshing}
          aria-label="Perbarui kuota"
          title="Perbarui kuota"
        >
          <RefreshCw size={16} className={refreshing ? 'spin' : ''} />
        </button>
      </div>

      {/* Tab kapsul pemilih provider Limit */}
      <div className="limit-prov-wrap">
        <div
          className="lib-tabs-pill"
          role="tablist"
          aria-label="Provider Limit"
          style={{ gridTemplateColumns: `repeat(${PROVIDERS.length}, 1fr)` }}
        >
          <span
            className="lib-tab-slider"
            style={{
              width: `calc((100% - 8px) / ${PROVIDERS.length})`,
              transform: `translateX(${tabIndex * 100}%)`,
            }}
            aria-hidden="true"
          />
          {PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={tab === p.id}
              className={'lib-tab-btn' + (tab === p.id ? ' active' : '')}
              onClick={() => setTab(p.id)}
            >
              <span>{p.label}</span>
            </button>
          ))}
        </div>
      </div>

      {statusText && (
        <div className={'limit-status' + (refreshing ? ' shimmer' : '')}>{statusText}</div>
      )}

      {err && !hasPayload && (
        <div className="limit-empty">{err}</div>
      )}

      {!hasPayload && refreshing && <QuotaSkeleton />}

      {tab === 'agy' && agyData.groups && agyData.groups.length === 0 && !refreshing && !err && (
        <div className="limit-empty">Data kuota Antigravity tidak tersedia.</div>
      )}

      {tab === 'agy' && (agyData.groups || []).map((g) => (
        <section key={g.name} className="limit-group">
          <div className="limit-group-name">
            {g.name === 'Gemini Models' ? 'Gemini' : g.name === 'Claude and GPT models' ? 'Claude & GPT' : g.name}
          </div>
          {[...g.buckets].sort((a, b) => (a.window === '5h' ? -1 : 1)).map((b) => {
            const pct = Math.round((b.remaining_fraction ?? 0) * 100);
            return (
              <div key={b.id} className="limit-row">
                <span className="limit-icon">{b.window === 'weekly' ? <CalendarDays size={18} /> : <Clock size={18} />}</span>
                <span className="limit-body" style={{ flex: 1 }}>
                  <span className="limit-label">{WIN[b.window] || b.window} · sisa {pct}%</span>
                  <span style={{ display: 'block', height: 6, borderRadius: 3, background: 'var(--border)', margin: '6px 0', overflow: 'hidden' }}>
                    <span style={{ display: 'block', height: '100%', width: pct + '%', borderRadius: 3, background: pct > 50 ? '#22c55e' : pct > 20 ? '#f59e0b' : '#ef4444', transition: 'width .6s ease' }} />
                  </span>
                  <span className="limit-desc">Reset dalam {fmtReset(b.reset_time)}</span>
                </span>
              </div>
            );
          })}
        </section>
      ))}

      {tab === 'kiro' && kiroUsage && (
        <>
          <section className="limit-group">
            <div className="limit-group-head">
              <span className="limit-group-name">
                {kiroUsage.planName && kiroUsage.planName !== 'Unknown' ? kiroUsage.planName : 'Kiro Plan'}
              </span>
              {kiroEmail && <span className="limit-plan-email">{kiroEmail}</span>}
            </div>
            {kiroBreakdowns.length === 0 ? (
              <div className="limit-row">
                <span className="limit-desc">Tidak ada rincian kuota pada paket ini.</span>
              </div>
            ) : kiroBreakdowns.map((b, idx) => {
              const used = Math.max(0, Number(b.used) || 0);
              const limit = Math.max(0, Number(b.limit) || 0);
              const hasLimit = !!b.hasLimit && limit > 0;
              const remaining = hasLimit ? Math.max(0, limit - used) : 0;
              const remainPct = hasLimit ? Math.max(0, Math.min(100, ((limit - used) / limit) * 100)) : 100;
              const barPct = Math.round(remainPct * 10) / 10;
              return (
                <div key={b.resourceType || idx} className="limit-row">
                  <span className="limit-icon"><Coins size={18} /></span>
                  <span className="limit-body" style={{ flex: 1 }}>
                    <span className="limit-label">
                      {hasLimit
                        ? `${b.displayName || 'Credits'} · sisa ${fmtCredits(remaining)} / ${fmtCredits(limit)} (${Math.round(remainPct)}%)`
                        : `${b.displayName || 'Credits'} · terpakai ${fmtCredits(used)}`}
                    </span>
                    {hasLimit && (
                      <span style={{ display: 'block', height: 6, borderRadius: 3, background: 'var(--border)', margin: '6px 0', overflow: 'hidden' }}>
                        <span style={{
                          display: 'block',
                          height: '100%',
                          width: `${barPct}%`,
                          borderRadius: 3,
                          background: remainPct > 50 ? '#22c55e' : remainPct > 20 ? '#f59e0b' : '#ef4444',
                          transition: 'width .6s ease',
                        }} />
                      </span>
                    )}
                    <span className="limit-desc">
                      Terpakai {fmtCredits(used)} Credit · Reset {fmtKiroReset(kiroUsage.billingCycleReset)}
                    </span>
                  </span>
                </div>
              );
            })}
          </section>

          {(kiroBonus.length > 0 || kiroAddOns.length > 0) && (
            <section className="limit-group">
              <div className="limit-group-name">Credit Tambahan & Bonus</div>
              {kiroBonus.map((bc, i) => {
                const used = Math.max(0, Number(bc.used) || 0);
                const total = Math.max(0, Number(bc.total || bc.limit) || 0);
                const rem = Math.max(0, total - used);
                return (
                  <div key={`bonus-${i}`} className="limit-row">
                    <span className="limit-icon"><Sparkles size={18} /></span>
                    <span className="limit-body" style={{ flex: 1 }}>
                      <span className="limit-label">Bonus · sisa {fmtCredits(rem)} / {fmtCredits(total)}</span>
                      {bc.expiresAt && <span className="limit-desc">Berlaku hingga {fmtKiroReset(bc.expiresAt)}</span>}
                    </span>
                  </div>
                );
              })}
              {kiroAddOns.map((ac, i) => {
                const used = Math.max(0, Number(ac.used) || 0);
                const total = Math.max(0, Number(ac.total) || 0);
                const rem = Math.max(0, total - used);
                return (
                  <div key={`addon-${i}`} className="limit-row">
                    <span className="limit-icon"><Sparkles size={18} /></span>
                    <span className="limit-body" style={{ flex: 1 }}>
                      <span className="limit-label">Add-on · sisa {fmtCredits(rem)} / {fmtCredits(total)}</span>
                      {ac.expiresAt && <span className="limit-desc">Berlaku hingga {fmtKiroReset(ac.expiresAt)}</span>}
                    </span>
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}

      {tab === 'api' && apiData.usage && (() => {
        const u = apiData.usage;
        const unitPrefix = u.unit === 'USD' ? '$' : '';
        const unitSuffix = u.unit && u.unit !== 'USD' ? ` ${u.unit}` : ' USD';
        const hasCap = u.supported && u.limit !== null && u.limit !== undefined && Number(u.limit) > 0 && !u.unlimited;
        const limitVal = hasCap ? Number(u.limit) : 0;
        const remVal = u.remaining !== null && u.remaining !== undefined ? Number(u.remaining) : limitVal;
        const usedVal = Number(u.used) || 0;
        const pct = hasCap ? Math.max(0, Math.min(100, (remVal / limitVal) * 100)) : 100;
        const barPct = Math.round(pct * 10) / 10;

        return (
          <section className="limit-group">
            <div className="limit-group-head">
              <span className="limit-group-name">{u.planName || 'Saldo API'}</span>
              {u.host && <span className="limit-plan-email">{u.host}</span>}
            </div>
            {!u.supported ? (
              <div className="limit-row">
                <span className="limit-icon"><Wallet size={18} /></span>
                <span className="limit-body" style={{ flex: 1 }}>
                  <span className="limit-label">Koneksi API Aktif</span>
                  <span className="limit-desc">{u.note || 'Gateway tidak menyediakan endpoint info saldo.'}</span>
                </span>
              </div>
            ) : (
              <div className="limit-row">
                <span className="limit-icon"><Wallet size={18} /></span>
                <span className="limit-body" style={{ flex: 1 }}>
                  <span className="limit-label">
                    {hasCap
                      ? `Sisa ${unitPrefix}${fmtCredits(remVal)} / ${unitPrefix}${fmtCredits(limitVal)}${unitSuffix} (${Math.round(pct)}%)`
                      : u.remaining !== null && u.remaining !== undefined
                        ? `Saldo ${unitPrefix}${fmtCredits(remVal)}${unitSuffix}`
                        : 'Tanpa Batas (Unlimited)'}
                  </span>
                  {hasCap && (
                    <span style={{ display: 'block', height: 6, borderRadius: 3, background: 'var(--border)', margin: '6px 0', overflow: 'hidden' }}>
                      <span style={{
                        display: 'block',
                        height: '100%',
                        width: `${barPct}%`,
                        borderRadius: 3,
                        background: pct > 50 ? '#22c55e' : pct > 20 ? '#f59e0b' : '#ef4444',
                        transition: 'width .6s ease',
                      }} />
                    </span>
                  )}
                  <span className="limit-desc">
                    Terpakai {unitPrefix}{fmtCredits(usedVal)}{unitSuffix}
                    {u.mode ? ` · Mode ${u.mode}` : ''}
                    {u.expiresAt ? ` · Berlaku hingga ${fmtKiroReset(u.expiresAt)}` : ''}
                  </span>
                  {(u.today || u.total) && (
                    <div className="api-stat-grid">
                      {u.today && (
                        <div className="api-stat-card">
                          <small>Hari Ini</small>
                          <strong>
                            {u.today.requests !== undefined ? `${fmtCompactNum(u.today.requests)} req` : ''}
                            {u.today.totalTokens !== undefined ? ` · ${fmtCompactNum(u.today.totalTokens)} tok` : ''}
                            {u.today.cost !== undefined ? ` (${unitPrefix}${fmtCredits(u.today.cost)})` : ''}
                          </strong>
                        </div>
                      )}
                      {u.total && (
                        <div className="api-stat-card">
                          <small>Total Pemakaian</small>
                          <strong>
                            {u.total.requests !== undefined ? `${fmtCompactNum(u.total.requests)} req` : ''}
                            {u.total.totalTokens !== undefined ? ` · ${fmtCompactNum(u.total.totalTokens)} tok` : ''}
                            {u.total.cost !== undefined && u.total.requests === undefined ? `${unitPrefix}${fmtCredits(u.total.cost)}${unitSuffix}` : ''}
                          </strong>
                        </div>
                      )}
                    </div>
                  )}
                </span>
              </div>
            )}
          </section>
        );
      })()}
    </div>
  );
}

function readNativeNotifState() {
  try {
    if (typeof window === 'undefined' || typeof window.AntiGPTNative?.getNotificationState !== 'function') return null;
    const raw = window.AntiGPTNative.getNotificationState();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function SettingsSheet({
  open,
  onClose,
  theme,
  onChangeTheme,
  font,
  onChangeFont,
  accountEmail,
  kiroEmail,
  apiEmail,
  defaultProvider = 'agy',
}) {
  const [page, setPage] = useState('main'); // 'main' | 'font' | 'limit'
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [notifState, setNotifState] = useState(() => readNativeNotifState());

  useEffect(() => {
    if (!open) return;
    setNotifState(readNativeNotifState());
    const onChanged = (st) => {
      if (st && typeof st === 'object') setNotifState(st);
      else setNotifState(readNativeNotifState());
    };
    window.__antigptNotifStateChanged = onChanged;
    return () => {
      if (window.__antigptNotifStateChanged === onChanged) delete window.__antigptNotifStateChanged;
    };
  }, [open]);

  const toggleNotif = () => {
    if (!notifState) return;
    const activeNow = !!notifState.enabled && !!notifState.granted && notifState.systemEnabled !== false;
    try {
      window.AntiGPTNative?.setNotificationsEnabled?.(!activeNow);
      setTimeout(() => setNotifState(readNativeNotifState()), 120);
    } catch {}
  };

  // Prefetch kuota Antigravity & Kiro di belakang layar saat sheet Pengaturan dibuka
  useEffect(() => {
    if (!open) return;
    if (accountEmail) {
      const c = cachedQuota(accountEmail, 'agy');
      if (!c?.at || Date.now() - c.at > FRESH_PREFETCH_MS) {
        loadQuota({ provider: 'agy', email: accountEmail, refresh: true }).catch(() => {});
      }
    }
    if (kiroEmail) {
      const ck = cachedQuota(kiroEmail, 'kiro');
      if (!ck?.at || Date.now() - ck.at > FRESH_PREFETCH_MS) {
        loadQuota({ provider: 'kiro', email: kiroEmail, refresh: true }).catch(() => {});
      }
    }
    if (apiEmail) {
      const ca = cachedQuota(apiEmail, 'api');
      if (!ca?.at || Date.now() - ca.at > FRESH_PREFETCH_MS) {
        loadQuota({ provider: 'api', email: apiEmail, refresh: true }).catch(() => {});
      }
    }
  }, [open, accountEmail, kiroEmail, apiEmail]);

  useEffect(() => {
    if (open) {
      setMounted(true);
      const raf = requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)));
      return () => cancelAnimationFrame(raf);
    }
    setVisible(false);
    const t = setTimeout(() => { setMounted(false); setPage('main'); }, 320);
    return () => clearTimeout(t);
  }, [open]);

  if (!mounted) return null;

  const close = () => { onClose(); setTimeout(() => setPage('main'), 250); };

  return (
    <>
      <div className={'settings-overlay' + (visible ? ' open' : '')} onClick={close} />
      <div className={'settings-sheet' + (visible ? ' open' : '')}>
        {page === 'main' && (
          <div className="settings-page">
            <div className="settings-handle" />
            <div className="settings-head">
              <span className="settings-title">Pengaturan</span>
              <button className="settings-close" onClick={close} type="button" aria-label="Tutup"><X size={18} /></button>
            </div>

            <Card icon={Moon} title="Mode warna" subtitle={THEMES.find(t => t.id === theme)?.label} right={false} />
            <div className="theme-row">
              {THEMES.map(t => (
                <ThemeCard key={t.id} theme={t} active={theme === t.id} onSelect={() => onChangeTheme(t.id)} />
              ))}
            </div>

            <Card icon={Type} title="Gaya font" subtitle={font} onClick={() => setPage('font')} />
            <Card icon={Gauge} title="Limit" subtitle="Kuota pemakaian Antigravity, Kiro & API" onClick={() => setPage('limit')} />
            {notifState?.supported && (() => {
              const active = !!notifState.enabled && !!notifState.granted && notifState.systemEnabled !== false;
              const denied = !!notifState.enabled && (!notifState.granted || notifState.systemEnabled === false);
              const sub = active
                ? 'Aktif · Beri tahu saat AI selesai di latar belakang'
                : denied
                  ? 'Izin belum aktif · Ketuk untuk mengizinkan'
                  : 'Nonaktif';
              return (
                <Card
                  icon={active ? Bell : BellOff}
                  title="Notifikasi"
                  subtitle={sub}
                  onClick={toggleNotif}
                  right={(
                    <span className={'settings-switch' + (active ? ' on' : '')} aria-hidden="true">
                      <span className="settings-switch-thumb" />
                    </span>
                  )}
                />
              );
            })()}
            {typeof window !== 'undefined' && !window.AntiGPTNative && !/AntiGPT-Android/i.test(navigator.userAgent) && (
              <Card
                icon={Smartphone}
                title="Aplikasi Android (.apk)"
                subtitle="Unduh & pasang AntiGPT di HP"
                onClick={() => { window.location.href = '/download'; }}
              />
            )}
          </div>
        )}

        {page === 'font' && (
          <div className="settings-page">
            <div className="settings-page-head">
              <button className="settings-back" onClick={() => setPage('main')} type="button" aria-label="Kembali">
                <ChevronRight size={20} style={{ transform: 'rotate(180deg)' }} />
              </button>
              <span className="settings-page-title">Gaya font</span>
            </div>
            {FONTS.map(f => (
              <button key={f} type="button" className={'settings-option' + (font === f ? ' active' : '')} onClick={() => onChangeFont(f)}>
                <span className="settings-option-label">{f}</span>
                {font === f && <span className="settings-check">✓</span>}
              </button>
            ))}
          </div>
        )}

        {page === 'limit' && (
          <LimitPanel
            onBack={() => setPage('main')}
            accountEmail={accountEmail}
            kiroEmail={kiroEmail}
            apiEmail={apiEmail}
            initialProvider={defaultProvider}
          />
        )}
      </div>
    </>
  );
}
