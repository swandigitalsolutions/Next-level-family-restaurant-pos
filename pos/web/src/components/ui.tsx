/**
 * The shared primitives. Everything is at least 48px tall because staff use
 * these one-handed, at speed, sometimes with wet hands.
 */
import { cloneElement, isValidElement, useId, type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { money } from "../lib/format";
import { useDialog } from "./useDialog";
import "./ui.css";

/* ── buttons ───────────────────────────────────────────────────────────── */

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export function Button({
  variant = "secondary",
  block,
  large,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; block?: boolean; large?: boolean }) {
  return (
    <button
      type="button"
      className={`ui-btn ui-btn-${variant}${block ? " is-block" : ""}${large ? " is-large" : ""} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/* ── surfaces ──────────────────────────────────────────────────────────── */

export function Card({ children, className = "", ...rest }: { children: ReactNode; className?: string } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`ui-card ${className}`} {...rest}>
      {children}
    </div>
  );
}

/** Bottom sheet on a phone, centred dialog from 720px. The default modal. */
export function Sheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const dialogRef = useDialog(open, onClose);

  if (!open) return null;
  /* Portalled to <body>. Rendered in place, any ancestor with a transform,
     filter or will-change (a route or list animation) becomes the containing
     block for this position:fixed backdrop, and the dialog opens centred on
     the whole scrolled page — far below the viewport. */
  return createPortal(
    <div className="ui-backdrop" onClick={onClose} role="presentation">
      <div
        ref={dialogRef}
        className="ui-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ui-sheet-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button type="button" className="ui-sheet-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="ui-sheet-body">{children}</div>
        {footer && <footer className="ui-sheet-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

/* ── form fields ───────────────────────────────────────────────────────── */

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  /* A function child gets the aria props to put on a control nested inside a wrapper (#68). */
  children: ReactNode | ((aria: { "aria-describedby"?: string; "aria-invalid"?: true }) => ReactNode);
}) {
  /* The hint or error sits OUTSIDE the <label>, so it is not read as part of
     the control's name, and is wired to it as its description instead
     (aria-describedby), with aria-invalid on an error. The label keeps
     display: contents (ui.css), so the layout is unchanged. */
  const id = useId();
  const note = error ?? hint;
  const noteId = note ? `${id}-note` : undefined;
  const control = typeof children === "function"
    ? children({ "aria-describedby": noteId, ...(error ? { "aria-invalid": true as const } : {}) })
    : isValidElement<Record<string, unknown>>(children)
    ? cloneElement(children, {
        "aria-describedby": [children.props["aria-describedby"], noteId].filter(Boolean).join(" ") || undefined,
        ...(error ? { "aria-invalid": true } : {}),
      })
    : children;
  return (
    <div className="ui-field">
      <label className="ui-field-wrap">
        <span className="ui-field-label">{label}</span>
        {control}
      </label>
      {error ? (
        <span className="ui-field-error" id={noteId}>{error}</span>
      ) : hint ? (
        <span className="ui-field-hint" id={noteId}>{hint}</span>
      ) : null}
    </div>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input className="ui-input" {...props} />;
}

export function Select({ children, ...rest }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className="ui-input" {...rest}>
      {children}
    </select>
  );
}

/** Big +/- stepper. Used for every quantity in the app. */
export function NumberStepper({
  value,
  onChange,
  min = 0,
  max = 999,
  ariaLabel,
}: {
  value: number;
  onChange: (next: number) => void;
  min?: number;
  max?: number;
  ariaLabel?: string;
}) {
  return (
    <div className="ui-stepper" role="group" aria-label={ariaLabel ?? "Quantity"}>
      <button type="button" onClick={() => onChange(Math.max(min, value - 1))} disabled={value <= min} aria-label="One less">
        −
      </button>
      <span className="num">{value}</span>
      <button type="button" onClick={() => onChange(Math.min(max, value + 1))} disabled={value >= max} aria-label="One more">
        +
      </button>
    </div>
  );
}

/* ── display ───────────────────────────────────────────────────────────── */

export function Money({ value, className = "" }: { value: number; className?: string }) {
  return <span className={`num ${className}`}>{money(value)}</span>;
}

export type PillTone = "neutral" | "new" | "working" | "ready" | "done" | "danger" | "warn";

export function Pill({ tone = "neutral", children }: { tone?: PillTone; children: ReactNode }) {
  return <span className={`ui-pill ui-pill-${tone}`}>{children}</span>;
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="ui-empty">
      <strong>{title}</strong>
      {hint && <span>{hint}</span>}
    </div>
  );
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return (
    <div className="ui-spinner" role="status">
      <span className="ui-spinner-dot" />
      <span>{label}…</span>
    </div>
  );
}

/** Errors say what went wrong and offer the way out, never just "Error". */
export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="ui-error" role="alert">
      <span>{message}</span>
      {onRetry && (
        <Button variant="ghost" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Toast({ message, tone = "ok" }: { message: string; tone?: "ok" | "error" }) {
  /* Portalled for the same reason as Sheet: a toast is position:fixed and must
     sit on the viewport, not on whatever animated container rendered it. */
  return createPortal(
    <div className={`ui-toast ui-toast-${tone}`} role="status">
      {message}
    </div>,
    document.body,
  );
}

/** Horizontal filter chips with counts — the pattern used on every board. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  scroll,
}: {
  options: Array<{ value: T; label: string; count?: number }>;
  value: T;
  onChange: (next: T) => void;
  /** A long row (menu categories): one line that scrolls by itself. */
  scroll?: boolean;
}) {
  return (
    <div className={scroll ? "ui-seg is-scroll" : "ui-seg"} role="tablist">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          className={value === opt.value ? "is-active" : ""}
          onClick={() => value !== opt.value && onChange(opt.value)} // U1: the active tab is not a change
        >
          {opt.label}
          {opt.count !== undefined && <em className="num">{opt.count}</em>}
        </button>
      ))}
    </div>
  );
}
