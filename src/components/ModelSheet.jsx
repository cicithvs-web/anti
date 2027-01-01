import { Check, RefreshCw, Lock, Unlock, SquarePen, X, KeyRound, Loader, ShieldCheck } from 'lucide-react';
import { memo, useEffect, useState } from 'react';
import BottomSheet from './BottomSheet';
import RippleButton from './RippleButton.jsx';
import { useLongPress } from '../hooks/useLongPress';
import { PROVIDERS } from '../data/models';

const ModelRow = memo(function ModelRow({ item, isSelected, isAdmin, onSelect, onLongPress }) {
  const lockedForUser = !!item.locked && !isAdmin;
  const handlers = useLongPress(
    () => onLongPress(item),
    () => {
      // User biasa mengetuk model yang digembok -> diam (tanpa memilih & tanpa pesan penjelasan)
      if (lockedForUser) return;
      onSelect(item);
    },
    480,
  );

  return (
    <button
      type="button"
      className={
        'btn-base model-row'
        + (isSelected && !lockedForUser ? ' active' : '')
        + (lockedForUser ? ' is-locked-user' : '')
      }
      {...handlers}
    >
      <div>
        <div className="model-name">
          <span>{item.name}</span>
          {item.badge && <span className="badge">{item.badge}</span>}
        </div>
        <div className="model-desc">{item.desc}</div>
      </div>
      <div className="model-right-icons">
        {item.locked && (
          <Lock
            size={lockedForUser ? 17 : 15}
            className={'model-lock-ico' + (isAdmin ? ' admin' : '')}
          />
        )}
        {isSelected && !lockedForUser && <Check size={18} className="model-check-ico" />}
      </div>
    </button>
  );
});

export default memo(function ModelSheet({
  open,
  onClose,
  provider = 'agy',
  lockedProvider = null,
  model,
  listsByProvider = {},
  refreshingByProvider = {},
  isAdmin = false,
  adminEnabled = false,
  onOpenProvider,
  onRefreshProvider,
  onChangeModel,
  onSwitchProviderNewChat,
  onLockAction,
  onUnlockAdmin,
}) {
  const [viewProvider, setViewProvider] = useState(provider);
  const [lockedPrompt, setLockedPrompt] = useState(null);
  const [actionModelId, setActionModelId] = useState(null);
  const [adminKey, setAdminKey] = useState('');
  const [adminErr, setAdminErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      const initial = lockedProvider || provider || 'agy';
      setViewProvider(initial);
      setLockedPrompt(null);
      setActionModelId(null);
      setAdminKey('');
      setAdminErr('');
      onOpenProvider?.(initial);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, lockedProvider, provider]);

  // Tombol Back Android menutup dialog popup dulu sebelum menutup ModelSheet
  useEffect(() => {
    if (!lockedPrompt && !actionModelId) return;
    const onBack = (e) => {
      e.preventDefault();
      if (actionModelId) setActionModelId(null);
      else setLockedPrompt(null);
    };
    window.addEventListener('antigpt:back', onBack);
    return () => window.removeEventListener('antigpt:back', onBack);
  }, [lockedPrompt, actionModelId]);

  const activeTabIndex = Math.max(0, PROVIDERS.findIndex((p) => p.id === viewProvider));
  const list = listsByProvider[viewProvider] || [];
  const refreshing = !!refreshingByProvider[viewProvider];
  const lockedLabel = PROVIDERS.find((p) => p.id === lockedProvider)?.label || lockedProvider;
  const viewProviderLabel = PROVIDERS.find((p) => p.id === viewProvider)?.label || viewProvider;

  const actionModel = actionModelId ? list.find((m) => m.id === actionModelId) || null : null;
  const hasAnyLockedInTab = list.some((m) => m.locked);

  const handleSelectTab = (p) => {
    if (lockedProvider && p.id !== lockedProvider) {
      setLockedPrompt(p);
      return;
    }
    setViewProvider(p.id);
    onOpenProvider?.(p.id);
  };

  const handleConfirmSwitchNewChat = () => {
    if (!lockedPrompt) return;
    const nextProv = lockedPrompt.id;
    setLockedPrompt(null);
    setViewProvider(nextProv);
    onSwitchProviderNewChat?.(nextProv);
    onOpenProvider?.(nextProv);
  };

  const handleOpenLongPress = (m) => {
    if (!isAdmin && !adminEnabled) return;
    setAdminKey('');
    setAdminErr('');
    setActionModelId(m.id);
  };

  const handleRunLockAction = async (action) => {
    if (!actionModel || busy) return;
    setBusy(true);
    try {
      await onLockAction?.({
        provider: viewProvider,
        action,
        modelId: actionModel.id,
        allModelIds: list.map((m) => m.id),
      });
      setActionModelId(null);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockSubmit = async (e) => {
    e.preventDefault();
    if (!adminKey.trim() || busy) return;
    setBusy(true);
    setAdminErr('');
    try {
      const r = await onUnlockAdmin?.(adminKey.trim());
      if (r?.ok) {
        setAdminKey('');
      } else {
        setAdminErr(r?.error || 'Kunci admin salah.');
      }
    } finally {
      setBusy(false);
    }
  };

  const providerTabs = (
    <div className="model-prov-wrap">
      <div
        className="lib-tabs-pill model-prov-pill"
        role="tablist"
        aria-label="Pilih Provider AI"
        style={{ gridTemplateColumns: `repeat(${PROVIDERS.length}, 1fr)` }}
      >
        <span
          className="lib-tab-slider"
          style={{
            width: `calc((100% - 8px) / ${PROVIDERS.length})`,
            transform: `translateX(${activeTabIndex * 100}%)`,
          }}
          aria-hidden="true"
        />
        {PROVIDERS.map((p) => {
          const isLockedOther = !!lockedProvider && p.id !== lockedProvider;
          const isActive = viewProvider === p.id;
          return (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={
                'lib-tab-btn'
                + (isActive ? ' active' : '')
                + (isLockedOther ? ' locked' : '')
              }
              onClick={() => handleSelectTab(p)}
            >
              <span>{p.label}</span>
              {isLockedOther && <Lock size={13} className="prov-lock-ico" />}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      <BottomSheet
        open={open}
        title="Model"
        onClose={onClose}
        subHeader={providerTabs}
        headerAction={onRefreshProvider && (
          <RippleButton
            className="icon-btn model-refresh-btn"
            onClick={() => onRefreshProvider(viewProvider)}
            disabled={refreshing}
            aria-label="Perbarui daftar model"
            title="Perbarui daftar model"
          >
            <RefreshCw size={18} className={refreshing ? 'spin' : ''} />
          </RippleButton>
        )}
      >
        {refreshing && <div className="model-sync-status shimmer">Memperbarui daftar model…</div>}
        <div className="card-list">
          {list.map((m) => (
            <ModelRow
              key={`${viewProvider}:${m.id}`}
              item={m}
              isSelected={viewProvider === provider && m.id === model}
              isAdmin={isAdmin}
              onSelect={(picked) => {
                onChangeModel(picked.id, viewProvider);
                onClose();
              }}
              onLongPress={handleOpenLongPress}
            />
          ))}
        </div>
      </BottomSheet>

      {/* Dialog kunci provider per obrolan */}
      {lockedPrompt && (
        <div className="app-dialog-overlay" onClick={() => setLockedPrompt(null)}>
          <div className="app-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="app-dialog-handle" />
            <div className="app-dialog-head">
              <span className="app-dialog-icon"><Lock size={20} /></span>
              <button
                type="button"
                className="app-dialog-close"
                onClick={() => setLockedPrompt(null)}
                aria-label="Tutup"
              >
                <X size={18} />
              </button>
            </div>
            <h2>Provider Dikunci di Obrolan Ini</h2>
            <p className="app-dialog-message">
              Obrolan ini sudah berjalan memakai <strong>{lockedLabel}</strong> sehingga sistem memorinya tidak dicampur dengan <strong>{lockedPrompt.label}</strong>. Mulai obrolan baru untuk beralih ke <strong>{lockedPrompt.label}</strong>?
            </p>
            <div className="app-dialog-actions">
              <button
                type="button"
                className="app-dialog-btn secondary"
                onClick={() => setLockedPrompt(null)}
              >
                Tetap di Sini
              </button>
              <button
                type="button"
                className="app-dialog-btn primary prov-newchat-btn"
                onClick={handleConfirmSwitchNewChat}
              >
                <SquarePen size={16} />
                <span>Obrolan Baru</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dialog tekan lama (long-press): kelola gembok model (Admin) */}
      {actionModel && (
        <div className="app-dialog-overlay" onClick={() => setActionModelId(null)}>
          <div className="app-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="app-dialog-handle" />
            <div className="app-dialog-head">
              <span className="app-dialog-icon">
                {actionModel.locked ? <Lock size={20} /> : <ShieldCheck size={20} />}
              </span>
              <button
                type="button"
                className="app-dialog-close"
                onClick={() => setActionModelId(null)}
                aria-label="Tutup"
              >
                <X size={18} />
              </button>
            </div>
            <h2>{actionModel.name}</h2>

            {isAdmin ? (
              <>
                <p className="app-dialog-message">
                  {actionModel.locked
                    ? 'Model ini sedang dikunci untuk pengguna biasa (Admin tetap bebas memakainya).'
                    : 'Atur akses model ini untuk pengguna biasa:'}
                </p>
                <div className="model-lock-menu">
                  <button
                    type="button"
                    className="account-btn primary"
                    disabled={busy}
                    onClick={() => handleRunLockAction(actionModel.locked ? 'unlock' : 'lock')}
                  >
                    {busy ? (
                      <Loader size={18} className="spin" />
                    ) : actionModel.locked ? (
                      <><Unlock size={18} /> Buka kunci model ini</>
                    ) : (
                      <><Lock size={18} /> Kunci model ini</>
                    )}
                  </button>

                  {list.length > 1 && (
                    <button
                      type="button"
                      className="account-btn"
                      disabled={busy}
                      onClick={() => handleRunLockAction('lock_others')}
                    >
                      <Lock size={17} /> Kunci semua lainnya di tab {viewProviderLabel}
                    </button>
                  )}

                  {hasAnyLockedInTab && (
                    <button
                      type="button"
                      className="account-btn"
                      disabled={busy}
                      onClick={() => handleRunLockAction('unlock_all')}
                    >
                      <Unlock size={17} /> Buka semua kunci di tab {viewProviderLabel}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <form onSubmit={handleUnlockSubmit}>
                <p className="app-dialog-message">
                  Masukkan kunci admin untuk mengunci atau membuka kunci model.
                </p>
                <input
                  className="app-dialog-input"
                  type="password"
                  autoComplete="off"
                  placeholder="Kunci admin"
                  value={adminKey}
                  onChange={(e) => { setAdminKey(e.target.value); if (adminErr) setAdminErr(''); }}
                />
                {adminErr && <div className="auth-error" style={{ marginTop: 8 }}>{adminErr}</div>}
                <div className="app-dialog-actions">
                  <button
                    type="button"
                    className="app-dialog-btn secondary"
                    onClick={() => setActionModelId(null)}
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    className="app-dialog-btn primary prov-newchat-btn"
                    disabled={busy || !adminKey.trim()}
                  >
                    {busy ? <Loader size={16} className="spin" /> : <KeyRound size={16} />}
                    <span>Buka Akses</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
});
