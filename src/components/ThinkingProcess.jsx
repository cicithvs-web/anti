import { memo, useEffect, useRef, useState } from 'react';
import {
  Terminal, FileText, FilePen, Globe, Wrench, Loader,
  ChevronRight, MessageCircleQuestion, Clock,
} from 'lucide-react';

const ICON = {
  terminal: Terminal,
  read: FileText,
  edit: FilePen,
  web: Globe,
  question: MessageCircleQuestion,
  tool: Wrench,
};

export const fmtDur = (s) => (s == null ? '' : s < 60 ? `${Math.round(s)} dtk` : `${Math.floor(s / 60)} mnt ${Math.round(s % 60)} dtk`);

const cleanThought = (t) => String(t || '').replace(/\n{3,}/g, '\n\n').trim();

// Ambil 1 baris ringkasan ala aplikasi Claude dari isi thought / tool di dalam fase proses ini
function firstThoughtHeadline(steps) {
  for (const s of steps) {
    if (s.kind !== 'think') continue;
    const raw = cleanThought(s.text);
    if (!raw) continue;
    const line = raw
      .split('\n')
      .map((l) => l.replace(/^[\s#>*\-•]+/, '').replace(/\*\*|__|`/g, '').trim())
      .find((l) => l.length > 0);
    if (line) return line;
  }
  return '';
}

function summarizeProcess(steps, { isLive, liveStatus }) {
  const runningTool = [...steps].reverse().find((s) => s.kind !== 'think' && s.status === 'running');
  const tools = steps.filter((s) => s.kind !== 'think');
  const thoughtHeadline = firstThoughtHeadline(steps);

  if (isLive) {
    if (runningTool) {
      return {
        label: runningTool.label || liveStatus || 'Menjalankan alat…',
        countNote: tools.length > 1 ? `${tools.length} langkah` : '',
        Icon: ICON[runningTool.kind] || Wrench,
        spinning: true,
      };
    }
    const latestThought = [...steps].reverse().find((s) => s.kind === 'think' && cleanThought(s.text));
    const liveHeadline = latestThought ? firstThoughtHeadline([latestThought]) : '';
    return {
      label: liveHeadline || liveStatus || 'Berpikir…',
      countNote: tools.length > 0 ? `${tools.length} langkah` : '',
      Icon: Clock,
      spinning: false,
    };
  }

  // Selesai / sudah dilipat: persis gaya 1 baris Claude
  if (!thoughtHeadline && tools.length === 1) {
    const only = tools[0];
    return {
      label: only.label || 'Langkah selesai',
      countNote: only.duration != null ? fmtDur(only.duration) : '',
      Icon: ICON[only.kind] || Wrench,
      spinning: false,
    };
  }

  if (thoughtHeadline) {
    return {
      label: thoughtHeadline,
      countNote: tools.length > 0 ? `${tools.length} langkah` : '',
      Icon: Clock,
      spinning: false,
    };
  }

  if (tools.length > 1) {
    const lastTool = tools[tools.length - 1];
    return {
      label: lastTool.label || 'Proses selesai',
      countNote: `${tools.length} langkah`,
      Icon: ICON[lastTool.kind] || Clock,
      spinning: false,
    };
  }

  return {
    label: 'Proses berpikir',
    countNote: '',
    Icon: Clock,
    spinning: false,
  };
}

// Blok proses berpikir & pemakaian tool bergaya Claude:
// - Mendukung mode fase kronologis (`steps` + `isLive` + `hasFollowingPart`)
// - Tetap kompatibel penuh dengan pesan lama yang hanya mengirim prop `msg`
export default memo(function ThinkingProcess({
  msg,
  steps: propSteps,
  isLive: propIsLive,
  hasFollowingPart: propHasFollowing,
  status: propStatus,
  hasPendingQuestion,
  onOpenQuestion,
}) {
  const isPartMode = Array.isArray(propSteps);
  const steps = isPartMode ? propSteps : (msg?.steps || []);
  const liveStatus = isPartMode ? propStatus : msg?.status;
  const isLive = isPartMode
    ? Boolean(propIsLive)
    : Boolean(msg?.streaming) && !Boolean(msg?.content && String(msg.content).trim());
  const hasFollowing = isPartMode
    ? Boolean(propHasFollowing)
    : Boolean(msg?.content && String(msg.content).trim());

  const hasWaitingQ = Boolean(
    hasPendingQuestion &&
    steps.some((s) => (s.tool === 'ask_question' || s.tool === 'ask_user') && s.status === 'running')
  );

  // Fase yang sedang aktif di bagian bawah terbuka otomatis; fase lama / setelah teks lanjut otomatis melipat jadi 1 baris rapi
  const [collapsed, setCollapsed] = useState(() => (!isLive || hasFollowing) && !hasWaitingQ);
  const [bodyMounted, setBodyMounted] = useState(() => !((!isLive || hasFollowing) && !hasWaitingQ));
  const [bodyOpen, setBodyOpen] = useState(() => !((!isLive || hasFollowing) && !hasWaitingQ));
  const [expandedTool, setExpandedTool] = useState(null);
  const userToggledRef = useRef(false);
  const prevRef = useRef({ isLive, hasFollowing, hasWaitingQ });

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { isLive, hasFollowing, hasWaitingQ };
    if (hasWaitingQ && !prev.hasWaitingQ) {
      setCollapsed(false);
      return;
    }
    if (userToggledRef.current) return;
    if ((!prev.hasFollowing && hasFollowing) || (prev.isLive && !isLive)) {
      setCollapsed(true);
    } else if (!prev.isLive && isLive && !hasFollowing) {
      setCollapsed(false);
    }
  }, [isLive, hasFollowing, hasWaitingQ]);

  useEffect(() => {
    if (!collapsed) {
      setBodyMounted(true);
      const raf = requestAnimationFrame(() => setBodyOpen(true));
      return () => cancelAnimationFrame(raf);
    }
    setBodyOpen(false);
    const t = setTimeout(() => setBodyMounted(false), 240);
    return () => clearTimeout(t);
  }, [collapsed]);

  if (!isPartMode && !msg) return null;

  // Belum ada langkah sama sekali (awal mulai berpikir)
  if (steps.length === 0) {
    if (!isLive) return null;
    return (
      <div className="proc-live-only">
        <Clock size={15} className="pulse" />
        <span className="shimmer">{liveStatus || 'Berpikir…'}</span>
      </div>
    );
  }

  const summary = summarizeProcess(steps, { isLive, liveStatus });
  const HeadIcon = summary.Icon;
  const lastStep = steps[steps.length - 1];
  const lastRunning = lastStep && lastStep.kind !== 'think' && lastStep.status === 'running';

  return (
    <div className={'proc-inline' + (isLive ? ' live' : '')}>
      <button
        type="button"
        className={'proc-head' + (isLive ? ' live' : '')}
        onClick={() => {
          userToggledRef.current = true;
          setCollapsed((c) => !c);
        }}
        aria-expanded={!collapsed}
      >
        <span className="proc-head-ico">
          {summary.spinning ? (
            <Loader size={14} className="spin" />
          ) : (
            <HeadIcon size={15} className={isLive ? 'pulse' : ''} />
          )}
        </span>
        <span className={'proc-head-text' + (isLive ? ' shimmer' : '')}>
          {summary.label}
        </span>
        {summary.countNote && <span className="proc-head-count">· {summary.countNote}</span>}
        <ChevronRight size={15} className={'proc-chev' + (collapsed ? '' : ' open')} />
      </button>

      {bodyMounted && (
        <div className={'proc-collapse' + (bodyOpen ? ' open' : '')}>
          <div className="proc-collapse-inner">
            <div className="proc-timeline">
              {steps.map((s) => {
                if (s.kind === 'think') {
                  const text = cleanThought(s.text);
                  return (
                    <div key={s.id} className="proc-step proc-step-think">
                      <div className="proc-thought-full">
                        {text || (
                          <>
                            Berpikir{s.duration != null ? ` · ${fmtDur(s.duration)}` : ''}
                            {s.thinkingTokens ? ` · ${s.thinkingTokens} token` : ''}
                          </>
                        )}
                      </div>
                    </div>
                  );
                }

                const Ico = ICON[s.kind] || Wrench;
                const waitingQ = (s.tool === 'ask_question' || s.tool === 'ask_user') && s.status === 'running' && hasPendingQuestion;
                const isOpen = expandedTool === s.id;
                const canClick = waitingQ || !!s.output;

                return (
                  <div key={s.id} className="proc-step proc-step-tool">
                    <button
                      type="button"
                      className={'proc-tool-btn' + (waitingQ ? ' waiting' : '')}
                      disabled={!canClick}
                      onClick={() => {
                        if (waitingQ) onOpenQuestion?.();
                        else if (s.output) setExpandedTool(isOpen ? null : s.id);
                      }}
                    >
                      <span className="proc-tool-ico">
                        {s.status === 'running' ? <Loader size={14} className="spin" /> : <Ico size={14} />}
                      </span>
                      <span className="proc-tool-label">{s.label}</span>
                      <span className="proc-tool-meta">
                        {waitingQ ? 'Jawab' : s.status === 'running' ? 'berjalan…' : fmtDur(s.duration)}
                      </span>
                      {s.output && !waitingQ && (
                        <ChevronRight size={14} className={'proc-tool-chev' + (isOpen ? ' open' : '')} />
                      )}
                    </button>
                    {isOpen && s.output && <pre className="proc-output">{s.output}</pre>}
                  </div>
                );
              })}

              {isLive && !lastRunning && (
                <div className="proc-step proc-live">
                  <Clock size={13} className="pulse" />
                  <span className="shimmer">{liveStatus || 'Berpikir…'}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
