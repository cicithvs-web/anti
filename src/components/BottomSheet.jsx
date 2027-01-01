import { memo, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import RippleButton from './RippleButton.jsx';

export default memo(function BottomSheet({ open, title, onClose, headerAction, subHeader, children }) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setVisible(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }
    setVisible(false);
    const t = setTimeout(() => setMounted(false), 320);
    return () => clearTimeout(t);
  }, [open]);

  if (!mounted) return null;

  return (
    <div className={'sheet-overlay' + (visible ? ' open' : '')} onClick={onClose}>
      <div className={'sheet' + (visible ? ' open' : '')} onClick={e => e.stopPropagation()}>
        <div className="sheet-top">
          <div className="sheet-handle" />
          <div className="sheet-header">
            <h3>{title}</h3>
            <div className="sheet-header-actions">
              {headerAction}
              <RippleButton className="icon-btn" onClick={onClose} aria-label="Tutup">
                <X size={20} />
              </RippleButton>
            </div>
          </div>
          {subHeader}
        </div>
        <div className="sheet-body">
          {children}
        </div>
      </div>
    </div>
  );
});
