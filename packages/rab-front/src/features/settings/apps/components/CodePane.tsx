import { useRef, useState, type ReactNode } from 'react';
import { IconCopy, IconPlayerPlay } from '@tabler/icons-react';

/**
 * A numbered, syntax-coloured text editor without a code-editor dependency: a transparent <textarea> (the only editable
 * and accessible layer) over an aria-hidden <pre> that paints the same text. Colouring is display only; the text is
 * never evaluated in the browser. All content renders as React text nodes (escaped), never as HTML.
 */
const TOKENS =
  /(\/\/.*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b(?:export|async|const|await|return|function|true|false|null)\b|\b(?:number|string|boolean|object|Promise)\b|\b\d+(?:\.\d+)?\b)/g;

function paint(text: string): ReactNode[] {
  return text.split(TOKENS).map((token, i) => {
    if (i % 2 === 0) return token;
    const kind = token.startsWith('//')
      ? 'comment'
      : /^["'`]/.test(token)
        ? 'string'
        : /^\d/.test(token)
          ? 'number'
          : /^(number|string|boolean|object|Promise)$/.test(token)
            ? 'type'
            : 'keyword';
    return (
      <span className={`lf-${kind}`} translate="no" key={i}>
        {token}
      </span>
    );
  });
}

export function CodePane({
  label,
  value,
  onChange,
  height,
  heading,
  actions,
  resizable = false,
  maxLength = 16_000,
}: {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  height: number;
  heading?: ReactNode;
  actions?: ReactNode;
  resizable?: boolean;
  maxLength?: number;
}) {
  const canvas = useRef<HTMLPreElement | null>(null);
  const gutter = useRef<HTMLDivElement | null>(null);
  const drag = useRef<number | null>(null);
  const [size, setSize] = useState(height);
  const [line, setLine] = useState(0);
  const clamp = (v: number) => setSize(Math.max(80, Math.min(720, v)));
  const lines = value.split('\n');
  const follow = (el: HTMLElement) => {
    if (canvas.current) canvas.current.style.transform = `translate(${-el.scrollLeft}px, ${-el.scrollTop}px)`;
    if (gutter.current) gutter.current.style.transform = `translateY(${-el.scrollTop}px)`;
  };
  return (
    <div className="lf-pane">
      <div className="cfa-box">
        <div className="cfa-box-heading">
          {heading ?? <span>{label}</span>}
          {actions}
        </div>
        <div className="lf-buffer" style={{ height: size }}>
          <div className="lf-gutter" aria-hidden="true">
            <div ref={gutter}>
              {lines.map((_, i) => (
                <div data-current={i === line} key={i}>
                  {i + 1}
                </div>
              ))}
            </div>
          </div>
          <div className="lf-text">
            <pre ref={canvas} aria-hidden={onChange ? true : undefined}>
              {lines.map((text, i) => (
                <div translate="no" data-current={i === line} key={i}>
                  {text ? paint(text) : '\u200b'}
                </div>
              ))}
            </pre>
            {onChange ? (
              <textarea
                aria-label={label}
                value={value}
                wrap="off"
                maxLength={maxLength}
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                onChange={(e) => onChange(e.target.value)}
                onSelect={(e) => {
                  const el = e.currentTarget;
                  setLine(el.value.slice(0, el.selectionStart).split('\n').length - 1);
                }}
                onScroll={(e) => follow(e.currentTarget)}
                onKeyDown={(e) => {
                  // Keep the indentation of the line (and indent after an opening bracket) on Enter.
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const before = value.slice(0, start).split('\n').pop() ?? '';
                  const indent = (before.match(/^\s*/)?.[0] ?? '') + (/[{[(]\s*$/.test(before) ? '  ' : '');
                  if (!indent) return;
                  e.preventDefault();
                  const cursor = start + 1 + indent.length;
                  onChange(value.slice(0, start) + '\n' + indent + value.slice(el.selectionEnd));
                  requestAnimationFrame(() => el.setSelectionRange(cursor, cursor));
                }}
              />
            ) : (
              <output className="visually-hidden" aria-live="polite">
                {value}
              </output>
            )}
          </div>
        </div>
      </div>
      {resizable && (
        <div
          className="lf-resize"
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={`Resize ${label.toLowerCase()}`}
          aria-valuemin={80}
          aria-valuemax={720}
          aria-valuenow={size}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              clamp(size + (e.key === 'ArrowUp' ? -16 : 16));
            }
          }}
          onPointerDown={(e) => {
            drag.current = e.clientY - size;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (drag.current !== null) clamp(e.clientY - drag.current);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        />
      )}
    </div>
  );
}

export function TestPanels({
  input,
  onInput,
  busy,
  onRun,
  output,
  onCopyFailed,
}: {
  input: string;
  onInput: (v: string) => void;
  busy: boolean;
  onRun: () => void;
  output: string;
  onCopyFailed: () => void;
}) {
  const [copied, setCopied] = useState('');
  return (
    <>
      <CodePane
        label="Input"
        value={input}
        onChange={onInput}
        height={100}
        resizable
        maxLength={8000}
        actions={
          <button type="button" className="cfa-primary" disabled={busy} aria-busy={busy} onClick={onRun}>
            <IconPlayerPlay size={14} aria-hidden="true" />
            {busy ? 'Running…' : 'Run Function'}
          </button>
        }
      />
      <CodePane
        label="Output"
        value={output || 'Enter an input above, then press "Run Function".'}
        height={150}
        resizable
        actions={
          <button
            type="button"
            className="cfa-icon"
            disabled={!output}
            aria-label="Copy output"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(output);
                setCopied(output);
              } catch {
                onCopyFailed();
              }
            }}
          >
            {output && output === copied ? 'Copied' : <IconCopy size={14} aria-hidden="true" />}
          </button>
        }
      />
    </>
  );
}
