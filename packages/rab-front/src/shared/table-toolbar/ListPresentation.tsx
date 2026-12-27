import { motion, useReducedMotion } from 'framer-motion';
import { motionTokens } from '../components/arc/motion-tokens';
import { Pagination } from '../components/arc/pagination/pagination';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconTable } from '@tabler/icons-react';
import Popover from '../components/Popover';
import { LIST_PAGE_SIZE } from './pageSize';
import './list-view-select.css';

/** A compact view selector, using the same server-filter state as the full filter popover. */
export function ListViewSelect({ label, value, options, onChange }: {
  label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void;
}) {
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const typeahead = useRef({ text: '', at: 0 });
  const id = useId();
  const [highlight,setHighlight]=useState<{x:number;y:number;width:number;height:number}|null>(null);
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  const active = Math.min(activeIndex, options.length - 1);
  useEffect(()=>{if(!open){setHighlight(null);return;}const frame=requestAnimationFrame(()=>{const node=optionRefs.current[active];if(node)setHighlight({x:node.offsetLeft,y:node.offsetTop,width:node.offsetWidth,height:node.offsetHeight});});return ()=>cancelAnimationFrame(frame);},[open,active]);
  const reveal = (index = selectedIndex) => { setActiveIndex(index); setOpen(true); typeahead.current.text = ''; };
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  const choose = (index: number) => {
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
    close();
  };
  useEffect(() => { if (open) optionRefs.current[active]?.scrollIntoView?.({ block: 'nearest' }); }, [open, active]);

  return <div className="list-view-selector">
    <button ref={trigger} type="button" className="list-view-trigger" role="combobox" aria-label={label}
      value={value} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && options[active] ? `${id}-${active}` : undefined} disabled={!options.length}
      onClick={() => open ? close() : reveal()}
      onKeyDown={event => {
        if (event.key === 'Tab') { setOpen(false); return; }
        if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(); return; }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (!open) reveal();
          else setActiveIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault(); reveal(event.key === 'Home' ? 0 : options.length - 1);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); if (open) choose(active); else reveal();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          const now = Date.now();
          const text = (now - typeahead.current.at < 700 ? typeahead.current.text : '') + event.key.toLocaleLowerCase();
          typeahead.current = { text, at: now };
          const index = options.findIndex(option => option.label.toLocaleLowerCase().startsWith(text));
          if (index >= 0) { setActiveIndex(index); setOpen(true); }
        }
      }}>
      <IconTable size={15} aria-hidden="true"/><span>{options[selectedIndex]?.label ?? label}</span><IconChevronDown size={12} aria-hidden="true"/>
    </button>
    <Popover open={open} onClose={close} anchorRef={trigger} minWidth={224} className="list-view-popover" role="presentation" animated>
      <div id={id} role="listbox" aria-label={label} className="list-view-options">
        {highlight && <motion.span className="list-view-highlight" initial={false} animate={highlight} transition={reduced ? {duration:0} : motionTokens.spring.morph} aria-hidden="true"/>}
        {options.map((option, index) => <button key={option.value} ref={node => { optionRefs.current[index] = node; }}
          id={`${id}-${index}`} type="button" role="option" tabIndex={-1} aria-selected={value === option.value}
          className={`list-view-option${active === index ? ' is-active' : ''}`}
          onMouseEnter={() => setActiveIndex(index)} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
          <><IconTable size={15} aria-hidden="true"/><span>{option.label}</span></>{value === option.value && <IconCheck size={13} aria-hidden="true"/>}
        </button>)}
      </div>
    </Popover>
  </div>;
}

/**
 * Only counts returned by the API. `pageSize` is the `limit` the list was requested with (or the one the server echoed
 * back) — Phase C1: every table names it explicitly (`LIST_PAGE_SIZE`, 50) instead of relying on a server default.
 */
/**
 * A list's footer. `total` is the exact count when the server sent one; `null` on a later page of a list that counts on
 * page 1 only (owner decision 60): the footer then says "N of many" (rows up to the end of this page) and the pager
 * follows the server's `hasMore` instead of a page count. `pageRows` is the number of rows on the current page.
 */
export function RecordFooter({ total, page = 1, onPage, pageSize = LIST_PAGE_SIZE, loaded, hasMore, pageRows, children }: {
  total: number | null; page?: number; onPage?: (page: number) => void; pageSize?: number; loaded?: number; hasMore?: boolean; pageRows?: number; children?: ReactNode;
}) {
  const [countVisible, setCountVisible] = useState(false);
  const known = typeof total === 'number';
  const pages = known ? Math.max(1, Math.ceil(total / Math.max(1, pageSize))) : null;
  const shownUpTo = (page - 1) * pageSize + (pageRows ?? 0);
  const canGoNext = pages !== null ? page < pages : hasMore === true;
  return <div className="list-footer">
    <span>{known ? `${total.toLocaleString()} record${total === 1 ? '' : 's'}` : `${shownUpTo.toLocaleString()} of many`}</span>
    {onPage && pages !== null && pages > 1 && <div className="record-pagination"><Pagination page={page} pageCount={pages} onPageChange={onPage} /><span className="visually-hidden">Page {page} of {pages}</span></div>}
    {onPage && pages === null && (page > 1 || canGoNext) && <div className="record-pagination">
      <button className="btn-icon" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}><IconChevronLeft size={14} /></button>
      <span>Page {page}</span>
      <button className="btn-icon" aria-label="Next page" disabled={!canGoNext} onClick={() => onPage(page + 1)}><IconChevronRight size={14} /></button>
    </div>}
    <div className="record-calculation">{children}
      {countVisible && <span role="status">{loaded === undefined ? 'Count all' : 'Count on page'} <strong>{loaded ?? (known ? total : 'many')}</strong></span>}
      <button onClick={() => setCountVisible(value => !value)} aria-expanded={countVisible}>Calculate <IconChevronDown size={12} /></button>
    </div>
  </div>;
}

/** HTTP status of a failed list request, when the server answered at all. */
export function listErrorStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

/**
 * React Query `retry` for list requests: a permanent refusal (401/403/404) is never repeated; any other failure follows the
 * QueryClient's own configured default (React Query's 3 retries unless the app or a test configured otherwise).
 */
export function useRetryUnlessPermanent(): (failureCount: number, error: unknown) => boolean {
  const fallback = useQueryClient().getDefaultOptions().queries?.retry;
  return (failureCount, error) => {
    const status = listErrorStatus(error);
    if (status === 401 || status === 403 || status === 404) return false;
    // A list past fetchAllPages' page cap is just as permanent: a retry would walk all 200 pages again.
    if ((error as Error | undefined)?.name === 'ListTooLargeError') return false;
    if (typeof fallback === 'function') return Boolean((fallback as (n: number, e: unknown) => boolean)(failureCount, error));
    if (typeof fallback === 'number') return failureCount < fallback;
    if (typeof fallback === 'boolean') return fallback;
    return failureCount < 3;
  };
}

/**
 * A list that failed to load. Pass `error` to tell the person WHY: a permission refusal (403) and a missing operational
 * workspace (404) are permanent and offer no pointless Retry; anything else is temporary and can be retried.
 */
export function ListError({ retry, error }: { retry: () => unknown; error?: unknown }) {
  const status = listErrorStatus(error);
  if (status === 403) {
    return <div className="list-error" role="alert"><p className="feedback-error">You don’t have permission to view these records.</p><p>Ask an administrator if you need access. Your data has not been changed.</p></div>;
  }
  if (status === 404) {
    return <div className="list-error" role="alert"><p className="feedback-error">No operational workspace is available for your account yet.</p><p>Set up or join a workspace to see these records. Your data has not been changed.</p></div>;
  }
  return <div className="list-error" role="alert"><p className="feedback-error">We couldn’t load these records.</p><p>Your data has not been changed.</p><button className="btn btn-outline" onClick={() => retry()}>Retry</button></div>;
}
