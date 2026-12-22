import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';

/**
 * W4 (owner task 2026-12-22, "only draw visible rows on long tables"). A payroll month or a payroll run can hold
 * thousands of rows, all loaded at once, so only the rows in view (plus an overscan) are put in the DOM.
 *
 * Kept deliberately narrow:
 * - Lists of up to VIRTUALIZE_ABOVE_ROWS rows render every row exactly as before (same DOM, no ARIA additions).
 * - The page's own `.page-scroll` body stays the scroller; nothing about the page layout changes. The table's offset
 *   inside it is passed to the virtualizer as `scrollMargin`.
 * - Fail open: no `.page-scroll` ancestor, or the page is being printed, means every row is rendered.
 * - Table semantics stay: the rows are real `<tr>`s, the gaps are `aria-hidden` spacer rows, and the table carries
 *   `aria-rowcount` with `aria-rowindex` on each row so assistive technology knows the true size.
 * - The row that holds keyboard focus is always kept rendered, so focus is never dropped by scrolling away.
 * - Column widths are measured from the first drawn window and then held (`table-layout: fixed`), so they do not jump
 *   as different rows scroll in; they are measured again when the row set or the scroller's width changes.
 * - Selection, select-all, bulk actions and exports never read the DOM: callers keep working on their data arrays.
 * - Scrolling is passive: the virtualizer adds only passive listeners on the scroller (`scroll`, `scrollend`,
 *   `touchstart/end/cancel`, and `wheel` in Safari), never calls preventDefault/stopPropagation and sends no requests.
 *   The idle sign-out tracker (shared/lib/user-activity.ts) listens on window in the capture phase, so it sees every
 *   wheel/touch/key input exactly as before; the virtualizer's own scrollTop corrections are not input events.
 */
export const VIRTUALIZE_ABOVE_ROWS = 100;
/** `--table-row-height` (index.css). Rows are measured once drawn; this is only the first estimate. */
export const VIRTUAL_ROW_ESTIMATE_PX = 40;
/** Rows drawn beyond each edge of the viewport, so a fast scroll does not show blank space. */
export const VIRTUAL_OVERSCAN_ROWS = 12;
const PAGE_SCROLLER = '.page-scroll';

export interface VirtualRowProps {
  'data-index'?: number;
  'aria-rowindex'?: number;
  ref?: (el: HTMLTableRowElement | null) => void;
}

export interface VirtualTableRows {
  virtualized: boolean;
  /** Put on the `<table>`. */
  tableRef: (el: HTMLTableElement | null) => void;
  tableProps: { 'aria-rowcount'?: number; style?: CSSProperties };
  /** Put first inside the `<table>`: the held column widths, or nothing. */
  colgroup: ReactNode;
  /** Put on the header `<tr>`. */
  headerRowProps: { 'aria-rowindex'?: number };
  /** Spread on the `<tbody>`: tracks which row holds focus. */
  bodyProps: { onFocus?: (e: FocusEvent<HTMLElement>) => void; onBlur?: (e: FocusEvent<HTMLElement>) => void };
  /** Renders the rows to draw, in order, with spacer rows for the gaps. */
  renderRows: (row: (index: number, props: VirtualRowProps) => ReactNode) => ReactNode[];
}

function spacer(key: string, height: number, columns: number): ReactNode {
  return (
    <tr key={key} aria-hidden="true" className="virtual-row-spacer" style={{ height }}>
      <td colSpan={columns} style={{ height, padding: 0, border: 0, maxWidth: 'none' }} />
    </tr>
  );
}

export function useVirtualTableRows({ count, getRowKey, columns, resetKey = '' }: {
  /** Number of data rows (not counting the header). */
  count: number;
  /** The record key of row `index` (stable per record, the same key the row is rendered with). Keep it memoised on the data. */
  getRowKey: (index: number) => string;
  /** Number of columns, for the spacer rows' colSpan. */
  columns: number;
  /** Changes whenever the row set is re-filtered or re-sorted; column widths are then measured again. */
  resetKey?: string;
}): VirtualTableRows {
  const [table, setTable] = useState<HTMLTableElement | null>(null);
  const [printing, setPrinting] = useState(false);
  const [scrollMargin, setScrollMargin] = useState(0);
  const [colWidths, setColWidths] = useState<number[] | null>(null);
  const [widthKey, setWidthKey] = useState(resetKey);
  // The record (not the position) that holds focus, so it stays drawn even when a refetch, sort or filter moves it.
  const focusedKey = useRef<string | null>(null);

  const scroller = table?.closest<HTMLElement>(PAGE_SCROLLER) ?? null;
  // Before the table is mounted the scroller is unknown: assume the normal page and draw only the first window, so a
  // 5,000-row month never renders in full just to be thrown away. A missing scroller after mount draws every row.
  const virtualized = count > VIRTUALIZE_ABOVE_ROWS && !printing && (table === null || scroller !== null);

  if (resetKey !== widthKey) {
    setWidthKey(resetKey);
    setColWidths(null);
  }

  // Re-created when the data changes (getRowKey is memoised on it), so a moved focused row is found again.
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const key = focusedKey.current;
    if (key === null) return indexes;
    let focused = -1;
    for (let i = 0; i < range.count; i++) if (getRowKey(i) === key) { focused = i; break; }
    if (focused >= 0 && !indexes.includes(focused)) {
      indexes.push(focused);
      indexes.sort((a, b) => a - b);
    }
    return indexes;
  }, [getRowKey]);

  const virtualizer = useVirtualizer<HTMLElement, HTMLTableRowElement>({
    count,
    enabled: virtualized,
    getScrollElement: () => scroller,
    estimateSize: () => VIRTUAL_ROW_ESTIMATE_PX,
    // Measured heights follow the record, not the position, across sorts and filters.
    getItemKey: getRowKey,
    // A row that measures 0 (not laid out yet) keeps the estimate instead of collapsing the window onto every row.
    measureElement: (el) => el.getBoundingClientRect().height || VIRTUAL_ROW_ESTIMATE_PX,
    overscan: VIRTUAL_OVERSCAN_ROWS,
    scrollMargin,
    rangeExtractor,
    initialRect: { width: 0, height: typeof window === 'undefined' ? 0 : window.innerHeight },
  });

  // The table's offset inside the scroller: everything above it on the page (tabs, toolbar, other cards).
  useLayoutEffect(() => {
    if (!virtualized || !scroller || !table) return;
    const body = table.tBodies[0];
    if (!body) return;
    const offset = body.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    if (Math.abs(offset - scrollMargin) > 0.5) setScrollMargin(offset);
  });

  // Hold the column widths of the first drawn window, so they do not jitter while scrolling.
  useLayoutEffect(() => {
    if (!virtualized) {
      if (colWidths) setColWidths(null);
      return;
    }
    if (colWidths || !table) return;
    const cells = table.tHead?.rows[0]?.cells;
    if (!cells?.length) return;
    const widths = Array.from(cells, (cell) => cell.getBoundingClientRect().width);
    if (widths.every((w) => w > 0)) setColWidths(widths);
  });

  // A different scroller width (window resize, side panel) means different natural widths: measure again.
  useEffect(() => {
    if (!virtualized || !scroller || typeof ResizeObserver === 'undefined') return;
    let width = scroller.clientWidth;
    const observer = new ResizeObserver(() => {
      if (scroller.clientWidth === width) return;
      width = scroller.clientWidth;
      setColWidths(null);
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [virtualized, scroller]);

  // Printing shows every row, as before.
  useEffect(() => {
    const before = () => flushSync(() => setPrinting(true));
    const after = () => setPrinting(false);
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('beforeprint', before);
      window.removeEventListener('afterprint', after);
    };
  }, []);

  const bodyProps: VirtualTableRows['bodyProps'] = virtualized ? {
    onFocus: (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>('tr[data-index]');
      const index = row ? Number(row.dataset.index) : NaN;
      focusedKey.current = Number.isInteger(index) && index < count ? getRowKey(index) : null;
    },
    onBlur: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) focusedKey.current = null;
    },
  } : {};

  const renderRows: VirtualTableRows['renderRows'] = (row) => {
    if (!virtualized) return Array.from({ length: count }, (_, index) => row(index, {}));
    const items = virtualizer.getVirtualItems();
    const out: ReactNode[] = [];
    if (items.length === 0) {
      // The scroller has no height yet (not laid out, or hidden): draw the first window rather than nothing.
      const first = Math.min(count, VIRTUAL_OVERSCAN_ROWS * 2);
      for (let index = 0; index < first; index++) out.push(row(index, { 'data-index': index, 'aria-rowindex': index + 2 }));
      if (count > first) out.push(spacer('spacer-end', (count - first) * VIRTUAL_ROW_ESTIMATE_PX, columns));
      return out;
    }
    let end = scrollMargin;
    for (const item of items) {
      if (item.start - end > 0.5) out.push(spacer(`spacer-${item.index}`, item.start - end, columns));
      out.push(row(item.index, { 'data-index': item.index, 'aria-rowindex': item.index + 2, ref: virtualizer.measureElement }));
      end = item.end;
    }
    const tail = virtualizer.getTotalSize() + scrollMargin - end;
    if (tail > 0.5) out.push(spacer('spacer-end', tail, columns));
    return out;
  };

  return {
    virtualized,
    tableRef: setTable,
    tableProps: virtualized ? { 'aria-rowcount': count + 1, ...(colWidths ? { style: { tableLayout: 'fixed' } } : {}) } : {},
    colgroup: virtualized && colWidths ? <colgroup>{colWidths.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup> : null,
    headerRowProps: virtualized ? { 'aria-rowindex': 1 } : {},
    bodyProps,
    renderRows,
  };
}
