import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useSearchParams } from 'react-router';
import type { JobStatus } from '../../../shared/schemas';
import type { HealthTone, SiteHealth } from '../lib/siteHealth';
import { Icon } from './Icon';

export function Card({
  title,
  action,
  children,
  id,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  /** An anchor, for a link that should land on this card (/settings#backups). */
  id?: string;
}) {
  return (
    <div className="panel-card" id={id}>
      {(title || action) && (
        <div className="panel-card-header">
          <h2 className="panel-card-title">{title}</h2>
          {action}
        </div>
      )}
      <div className="panel-card-body">{children}</div>
    </div>
  );
}

export function Button({
  children,
  onClick,
  type = 'button',
  variant = 'primary',
  disabled,
  busy = false,
  small,
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: 'button' | 'submit';
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  /**
   * What this button started is still running: a spinner stands in for the label, at the
   * label's width, and clicks do nothing. Not `disabled`, so the button keeps its colour and
   * keyboard focus stays on it.
   */
  busy?: boolean;
  small?: boolean;
  /** Also what a disabled button says about why it is disabled. */
  title?: string;
}) {
  const base = small ? 'px-2.5 py-1 text-xs' : 'px-3.5 py-2 text-sm';
  const styles = {
    primary: 'button-primary',
    secondary: 'bg-surface text-neutral-800 border border-neutral-300 hover:bg-neutral-50',
    danger: 'bg-red-600 text-white hover:bg-red-500 disabled:bg-red-300',
    ghost: 'text-neutral-600 hover:bg-neutral-100',
  }[variant];
  return (
    <button
      type={type}
      // preventDefault: a busy submit button must not send its form a second time.
      onClick={busy ? (e) => e.preventDefault() : onClick}
      disabled={disabled && !busy}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      title={title}
      className={`${base} ${styles} inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-colors disabled:cursor-not-allowed ${busy ? 'relative cursor-progress' : ''}`}
    >
      {busy ? (
        <>
          {/* Transparent rather than gone: it holds the width, and screen readers still read it. */}
          <span className="inline-flex items-center gap-2 opacity-0">{children}</span>
          <span className="absolute inset-0 flex items-center justify-center">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-current/25 border-t-current" />
          </span>
        </>
      ) : (
        children
      )}
    </button>
  );
}

/**
 * A button that picks a file to send, busy while it goes, with how far it has gone beside it: a
 * busy Button draws its label clear under the spinner, so a percentage in the label is never seen.
 * `percent`: null while nothing goes up.
 */
export function UploadButton({
  accept,
  onFile,
  percent,
  children,
  small,
  variant = 'secondary',
}: {
  accept: string;
  onFile: (file: File) => void;
  percent: number | null;
  children: ReactNode;
  small?: boolean;
  variant?: 'primary' | 'secondary';
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        className="hidden"
        accept={accept}
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Emptied, so the same file chosen again (after a failed upload, or a Cancel) is a change too.
          e.target.value = '';
          if (file) onFile(file);
        }}
      />
      <Button small={small} variant={variant} busy={percent !== null} onClick={() => input.current?.click()}>
        {children}
      </Button>
      {percent !== null && <span className={`${small ? 'text-xs' : 'text-sm'} tabular-nums text-neutral-500`}>{`Uploading ${percent} %`}</span>}
    </>
  );
}

const STATUS_COLORS: Record<string, string> = {
  running: 'bg-emerald-100 text-emerald-800',
  succeeded: 'bg-emerald-100 text-emerald-800',
  active: 'bg-emerald-100 text-emerald-800',
  provisioning: 'bg-amber-100 text-amber-800',
  queued: 'bg-amber-100 text-amber-800',
  stopped: 'bg-neutral-200 text-neutral-700',
  canceled: 'bg-neutral-200 text-neutral-700',
  error: 'bg-red-100 text-red-800',
  failed: 'bg-red-100 text-red-800',
  deleting: 'bg-red-100 text-red-800',
  live: 'bg-sky-100 text-sky-800',
  dev: 'bg-violet-100 text-violet-800',
  move: 'bg-sky-100 text-sky-800',
  unreachable: 'bg-red-100 text-red-800',
  ok: 'bg-emerald-100 text-emerald-800',
};

/** `label` shows other words in `status`'s colour, such as a mail status in a job's. */
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return (
    <span
      className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${STATUS_COLORS[status] ?? 'bg-neutral-200 text-neutral-700'}`}
    >
      {label ?? status}
    </span>
  );
}

const JOB_TONES: Record<JobStatus, string> = {
  queued: 'bg-amber-100 text-amber-800',
  running: 'bg-sky-100 text-sky-800',
  succeeded: 'bg-emerald-100 text-emerald-800',
  failed: 'bg-red-100 text-red-800',
  canceled: 'bg-neutral-200 text-neutral-700',
};

/**
 * A job's status. Its own badge rather than StatusBadge, which sites share: a running site is
 * the healthy green one, while a running job is work under way - blue, with the pulsing dot
 * SiteHealthBadge uses for "busy". `stopping` = a cancel was asked for and the job has not
 * reached a safe point to stop at yet.
 */
export function JobStatusBadge({ status, stopping = false }: { status: JobStatus; stopping?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${JOB_TONES[status] ?? 'bg-neutral-200 text-neutral-700'}`}
      >
        {status === 'running' && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-current" />}
        {status}
      </span>
      {stopping && status === 'running' && <span className="text-[11px] text-neutral-500">stopping…</span>}
    </span>
  );
}

/**
 * A row of mutually exclusive choices - a filter's scope, a form's mode - where a select
 * would hide the options that are the point of showing it.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  small = false,
  muted = false,
  label,
  disabled = false,
}: {
  options: readonly { id: T; label: ReactNode; title?: string }[];
  value: T;
  onChange: (id: T) => void;
  small?: boolean;
  /**
   * One grey track with the chosen option raised on it (`.segmented-muted`), instead of the
   * chosen option in the accent colour: for a choice beside a page's primary button, where an
   * accent-coloured option would look like a second primary button.
   */
  muted?: boolean;
  /** What the group chooses, for screen readers. */
  label?: string;
  disabled?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className={muted ? 'segmented-muted' : 'flex flex-wrap items-center gap-1.5'}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          title={option.title}
          disabled={disabled}
          onClick={() => onChange(option.id)}
          className={`font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${small ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-sm'} ${
            muted ? '' : value === option.id ? 'rounded-lg button-primary' : 'rounded-lg bg-neutral-100 text-neutral-600 hover:bg-neutral-200'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Close an open menu on a press outside it, on Escape, and on Back or Forward, which change
 * the folder under it. A menu at the pointer also closes when the page moves beneath it.
 */
export function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void, atPointer = false) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
    };
    const onAway = () => closeRef.current();
    const moves = atPointer ? (['resize', 'blur'] as const) : [];
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onAway);
    for (const type of moves) window.addEventListener(type, onAway);
    if (atPointer) document.addEventListener('scroll', onAway, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onAway);
      for (const type of moves) window.removeEventListener(type, onAway);
      if (atPointer) document.removeEventListener('scroll', onAway, true);
    };
  }, [ref, open, atPointer]);
}

/**
 * A filter of several choices behind one button: a box for each, ticked while it shows. `hidden`
 * lists the ones left out, so that a choice added later shows until it is unticked. The button
 * says what shows: `every`, one by its name, 3 groups, No groups. `Only` beside a choice shows
 * that one alone.
 */
export function CheckMenu<T extends string | number>({
  label,
  every,
  options,
  hidden,
  onChange,
}: {
  /** What the menu filters, plural: "Groups". */
  label: string;
  /** The button's words while nothing is left out: "All groups". Spelled out, as the docs name it. */
  every: string;
  options: readonly { id: T; label: string }[];
  hidden: readonly T[];
  onChange: (hidden: T[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // How far the menu moves sideways to stay in the window: it opens under the button's right edge,
  // and a toolbar that wraps on a phone can put that edge near the window's left one.
  const [shift, setShift] = useState(0);
  const applied = useRef(0);
  applied.current = shift;
  useDismiss(ref, open, () => setOpen(false));
  const fit = useCallback(() => {
    const rect = menu.current?.getBoundingClientRect();
    if (!rect) return;
    const margin = 8;
    const edge = document.documentElement.clientWidth - margin;
    // Where it would be with no shift.
    const left = rect.left - applied.current;
    const right = rect.right - applied.current;
    setShift(left < margin ? margin - left : right > edge ? edge - right : 0);
  }, []);
  // On every render while open: choosing Only renames the button, which can move it or wrap the toolbar.
  useLayoutEffect(() => {
    if (open) fit();
  });
  useEffect(() => {
    if (!open) return;
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [open, fit]);
  const left = new Set(hidden);
  const shown = options.filter((o) => !left.has(o.id));
  const noun = label.toLowerCase();
  const summary =
    shown.length === options.length ? every : shown.length === 0 ? `No ${noun}` : shown.length === 1 ? shown[0]!.label : `${shown.length} ${noun}`;
  const filtered = shown.length < options.length;
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`${label}: ${summary}`}
        onClick={() => setOpen((v) => !v)}
        className={`check-menu-button ${filtered ? 'check-menu-filtered' : ''}`}
      >
        <span className="max-w-48 truncate">{summary}</span>
        <span className="shrink-0 opacity-60">
          <Icon name="chevron" size={14} />
        </span>
      </button>
      {open && (
        <div
          ref={menu}
          role="group"
          aria-label={label}
          style={shift ? { transform: `translateX(${shift}px)` } : undefined}
          className="absolute right-0 z-30 mt-1 max-h-96 w-max max-w-[calc(100vw-16px)] min-w-56 overflow-y-auto rounded-lg border border-neutral-200 bg-surface py-1 shadow-lg"
        >
          {options.map((o) => (
            <div key={String(o.id)} className="group/opt flex items-center gap-2 px-3 py-1.5 text-sm text-neutral-700 hover:bg-neutral-100">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={!left.has(o.id)} onChange={() => onChange(toggled(hidden, o.id))} />
                <span className="truncate">{o.label}</span>
              </label>
              <button
                type="button"
                onClick={() => onChange(options.filter((x) => x.id !== o.id).map((x) => x.id))}
                className="check-menu-only text-xs text-neutral-500 opacity-0 hover:text-neutral-900 focus:opacity-100 group-hover/opt:opacity-100"
              >
                Only
              </button>
            </div>
          ))}
          {filtered && (
            <div className="mt-1 border-t border-neutral-100 px-3 pt-1.5 pb-0.5">
              <button type="button" onClick={() => onChange([])} className="text-sm font-medium text-neutral-700 hover:text-neutral-900">
                Show all
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** `list` with `item` taken out, or added at its end when it was not in it. */
export function toggled<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

/** Reachability of one thing the panel talks to: a server, a mail relay. Sites use SiteHealthBadge. */
export function UpDot({ up }: { up: boolean | null }) {
  const color = up === null ? 'bg-neutral-300' : up ? 'bg-emerald-500' : 'bg-red-500';
  const label = up === null ? 'unknown' : up ? 'up' : 'down';
  return <span title={label} className={`inline-block h-2.5 w-2.5 rounded-full ${color}`} />;
}

const HEALTH_TONES: Record<HealthTone, string> = {
  ok: 'bg-emerald-100 text-emerald-800',
  busy: 'bg-amber-100 text-amber-800',
  idle: 'bg-neutral-200 text-neutral-700',
  bad: 'bg-red-100 text-red-800',
  unknown: 'bg-neutral-100 text-neutral-500',
};

/**
 * The single answer to "is this site serving?" - dot and word in one badge, so there is
 * no second indicator left to disagree with it. The dot is `currentColor`, which is how
 * it keeps working against the dark theme's own emerald/red/amber ramps.
 */
export function SiteHealthBadge({ health }: { health: SiteHealth }) {
  return (
    <span
      title={[health.detail, health.fix].filter(Boolean).join(' ')}
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${HEALTH_TONES[health.tone]}`}
    >
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-current ${health.tone === 'busy' ? 'animate-pulse' : ''}`} />
      {health.label}
    </span>
  );
}

export function StatTile({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="panel-card stat-tile">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

/**
 * How wide the control may get. Almost nothing a panel asks for is long, and a full-width
 * box for a port or a username reads as a bug - so the default is capped and the few fields
 * that really do hold a path, a domain list or a key opt out.
 */
const FIELD_WIDTHS = {
  sm: 'max-w-56',
  md: 'max-w-sm',
  lg: 'max-w-xl',
  full: '',
} as const;

export function Field({
  label,
  children,
  hint,
  width = 'md',
}: {
  label: string;
  children: ReactNode;
  hint?: ReactNode;
  width?: keyof typeof FIELD_WIDTHS;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-neutral-700">{label}</span>
      <div className={`field-control ${FIELD_WIDTHS[width]}`}>{children}</div>
      {hint && <span className="measure mt-1 block text-xs text-neutral-500">{hint}</span>}
    </label>
  );
}

/**
 * A text field or a menu, as wide as its column. Its look is `.field-input` in styles.css, under the
 * utilities, so a class added where it is used wins: `w-auto`, `w-56`, `py-1`.
 */
export const inputClass = 'field-input';

/** The same look without the full width, for a number or a choice inside a sentence. */
export const compactInputClass =
  'rounded-lg border border-neutral-300 bg-surface px-2.5 py-1.5 text-sm text-neutral-900 focus:border-neutral-500 focus:outline-none';

/**
 * `busy` = this switch is waiting on the server. It shows its own spinner and refuses
 * further clicks, so a toggle that costs a round trip never has to report progress
 * somewhere else on the page.
 */
export function Toggle({
  checked,
  onChange,
  label,
  disabled,
  busy,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      disabled={disabled || busy}
      className="flex items-start gap-2 text-left text-sm text-neutral-700 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${checked ? 'bg-emerald-500' : 'bg-neutral-300'}`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-4.5' : 'translate-x-0.5'}`}
        />
      </span>
      {label}
      {busy && <Spinner />}
    </button>
  );
}

/** Open dialogs, innermost last: Escape closes the one on top, not every one under it. */
const openModals: object[] = [];

export function Modal({
  title,
  onClose,
  children,
  wide = false,
  dismissible = true,
  sheet = false,
  narrow = false,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** For a dialog that holds a document (a pasted recipe) rather than a few fields. */
  wide?: boolean;
  /**
   * false = a click beside the dialog and Escape leave it open, for a form holding work that
   * a stray click would throw away. The close button and Cancel still close it.
   */
  dismissible?: boolean;
  /**
   * A panel the full height of the window, on its right, for a form longer than a dialog
   * holds - a site's whole protection - with the page it belongs to still in view beside it.
   */
  sheet?: boolean;
  /** A sheet for a form as narrow as a settings card (a site's backup settings), not a page of rows. */
  narrow?: boolean;
  /** Under the content, and in a sheet always in view: the buttons of a long form. */
  footer?: ReactNode;
}) {
  const latest = useRef({ onClose, dismissible });
  latest.current = { onClose, dismissible };
  // Where the press started: a text selection dragged out of the dialog ends with a click
  // on the backdrop, and must not close it.
  const pressedBackdrop = useRef(false);
  useEffect(() => {
    const token = {};
    openModals.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || openModals[openModals.length - 1] !== token || !latest.current.dismissible) return;
      latest.current.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      openModals.splice(openModals.indexOf(token), 1);
    };
  }, []);
  const close = (
    <button type="button" onClick={onClose} aria-label="Close" className="text-neutral-400 hover:text-neutral-700">
      ✕
    </button>
  );
  return (
    <div
      className={`fixed inset-0 z-50 flex bg-black/40 ${sheet ? 'justify-end' : 'items-center justify-center p-4'}`}
      onMouseDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (dismissible && pressedBackdrop.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={
          sheet
            ? `modal-panel modal-sheet flex h-full w-full ${narrow ? 'max-w-2xl' : 'max-w-4xl'} flex-col bg-surface shadow-xl`
            : `modal-panel max-h-[90vh] w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} overflow-y-auto rounded-xl bg-surface p-6 shadow-xl`
        }
        // A dialog opened from a clickable row is still that row's child in React's tree.
        onClick={(e) => e.stopPropagation()}
      >
        {sheet ? (
          <>
            <div className="flex items-center justify-between gap-4 border-b border-neutral-200 px-6 py-4">
              <h3 className="text-base font-semibold">{title}</h3>
              {close}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div>
            {footer && <div className="border-t border-neutral-200 px-6 py-3">{footer}</div>}
          </>
        ) : (
          <>
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-semibold">{title}</h3>
              {close}
            </div>
            {children}
            {footer && <div className="mt-5">{footer}</div>}
          </>
        )}
      </div>
    </div>
  );
}

/** Destructive confirmation; optionally requires typing the site name. */
export function ConfirmDialog({
  title,
  message,
  confirmWord,
  confirmLabel = 'Confirm',
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  message: ReactNode;
  confirmWord?: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const armed = !confirmWord || typed === confirmWord;
  return (
    <Modal title={title} onClose={onClose}>
      <div className="space-y-4 text-sm text-neutral-700">
        <div>{message}</div>
        {children}
        {confirmWord && (
          <Field label={`Type "${confirmWord}" to confirm`}>
            <input className={inputClass} value={typed} onChange={(e) => setTyped(e.target.value)} />
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={!armed}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * A value to copy. `secret` is the loud one, for something shown once and never again;
 * `plain` is for a DNS record or a key that is public anyway, where amber reads as a
 * warning that is not there. `sm` is for a value someone reads before typing it elsewhere.
 */
export function CopyField({
  value,
  tone = 'secret',
  size = 'xs',
}: {
  value: string;
  tone?: 'secret' | 'plain';
  size?: 'xs' | 'sm';
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div
      className={`flex items-center gap-2 rounded-lg border p-2 ${
        tone === 'secret' ? 'border-amber-300 bg-amber-50' : 'border-neutral-200 bg-neutral-50'
      }`}
    >
      <code className={`flex-1 overflow-x-auto ${size === 'sm' ? 'text-sm' : 'text-xs'}`}>{value}</code>
      <Button
        small
        variant="secondary"
        onClick={() => {
          void navigator.clipboard.writeText(value);
          setCopied(true);
        }}
      >
        {copied ? 'Copied!' : 'Copy'}
      </Button>
    </div>
  );
}

/**
 * The "this leaves the panel" glyph, for links that open a new tab. Inline rather than a
 * dependency; it inherits currentColor so it dims and highlights with the text it follows.
 */
export function ExternalLinkIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="inline-block shrink-0 align-[-0.05em]"
      aria-hidden
    >
      <path d="M14 4h6v6" />
      <path d="M20 4 11 13" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </svg>
  );
}

/**
 * A plain link that leaves the panel in a new tab. It takes its size and colour from the text
 * around it and only darkens on hover, so a row of them reads as quiet as the line it sits in.
 * The underline stays under the words: in a flex box it reaches the text but not the glyph.
 */
export function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      className="inline-flex items-center gap-1 underline decoration-neutral-300 underline-offset-2 transition-colors hover:text-neutral-900"
      href={href}
      target="_blank"
      rel="noreferrer noopener"
    >
      {children}
      <ExternalLinkIcon />
    </a>
  );
}

/**
 * A link dressed as a button, for one that leaves the panel in a new tab. Both kinds carry a
 * border - transparent on the primary - so a pair of them stand the same height side by side.
 */
export function OutButton({ href, primary, children }: { href: string; primary?: boolean; children: ReactNode }) {
  const tone = primary
    ? 'button-primary border-transparent'
    : 'border-neutral-300 bg-surface text-neutral-800 hover:bg-neutral-50';
  return (
    <a
      className={`${tone} inline-flex items-center gap-2 rounded-lg border px-5 py-2.5 text-sm font-medium transition-colors`}
      href={href}
      target="_blank"
      rel="noreferrer noopener"
    >
      {children}
      <ExternalLinkIcon />
    </a>
  );
}

/** Named pass/fail lines: server verification, mail records, a remote connection test. */
export function ChecksList({
  checks,
}: {
  checks: { name: string; ok: boolean; detail: string; warn?: boolean; skipped?: boolean; raw?: string }[];
}) {
  return (
    <ul className="space-y-1.5 text-sm">
      {checks.map((c) => {
        const [glyph, color, label] = c.skipped
          ? ['–', 'text-neutral-400', 'not run']
          : !c.ok
            ? ['✗', 'text-red-600', 'failed']
            : c.warn
              ? ['!', 'font-bold text-amber-600', 'warning']
              : ['✓', 'text-emerald-600', 'ok'];
        return (
          <li key={c.name} className="flex items-start gap-2">
            <span className={`inline-block w-3 shrink-0 text-center ${color}`} aria-label={label}>
              {glyph}
            </span>
            <span className="min-w-0">
              <span className="font-medium">{c.name}</span>
              <span className="ml-2 text-neutral-500">{c.detail}</span>
              {c.raw && <span className="mt-0.5 block break-words font-mono text-xs text-neutral-500">{c.raw}</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="measure mx-auto py-8 text-center text-sm text-neutral-500">{children}</div>;
}

export function Spinner() {
  return (
    <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-neutral-300 border-t-neutral-800" />
  );
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  return <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{message}</div>;
}

/**
 * The open tab of a page, kept in the URL as `?tab=` so a reload, Back or a link
 * (`/mail?tab=queue`) opens it. The first tab is the bare URL; a URL naming no tab the page has
 * opens `fallback`. Switching drops the other parameters: they belong to the tab being left.
 */
export function useTabParam<T extends string>(tabs: readonly { id: T }[], fallback: T = tabs[0]!.id): [T, (id: T) => void] {
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab = tabs.find((t) => t.id === asked)?.id ?? fallback;
  const setTab = (id: T) => {
    if (id !== tab) setParams(id === tabs[0]!.id ? {} : { tab: id });
  };
  return [tab, setTab];
}

/** A page's tabs keep the open one in the URL with useTabParam; a dialog's keep it in state. */
export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  /** A label is text, or text with a marker after it (a tab holding changes not saved yet). */
  tabs: readonly { id: T; label: ReactNode }[];
  active: T;
  onChange: (id: T) => void;
}) {
  // A row wider than the page - Settings' seven on a phone - scrolls sideways on its own instead
  // of making the whole page wider. The scroller overlaps the outer border by a pixel, so the
  // active tab's underline still covers it: a scroller clips at its own edge.
  const row = useRef<HTMLDivElement>(null);
  // ...and keeps the active tab in view, a link to the last one included. Sideways only: the
  // page itself may be on its way to an anchor further down.
  useEffect(() => {
    const el = row.current;
    const tab = el?.querySelector<HTMLElement>('[data-active]');
    if (!el || !tab || el.scrollWidth <= el.clientWidth) return;
    el.scrollLeft = tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2;
  }, [active]);
  return (
    <div className="border-b border-neutral-200">
      <div ref={row} className="relative -mb-px flex gap-1 overflow-x-auto">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            data-active={active === t.id ? '' : undefined}
            onClick={() => onChange(t.id)}
            className={`shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium transition-colors ${
              active === t.id
                ? 'border-neutral-900 text-neutral-900'
                : 'border-transparent text-neutral-500 hover:text-neutral-800'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
    </div>
  );
}
