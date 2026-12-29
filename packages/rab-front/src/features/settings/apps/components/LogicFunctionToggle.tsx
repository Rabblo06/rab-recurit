export function LogicFunctionToggle({ label, on, onChange, disabled = false }: { label: string; on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="cfa-toggle" disabled={disabled} onClick={() => !disabled && onChange(!on)}>
      <span />
    </button>
  );
}
