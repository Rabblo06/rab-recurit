export function LogicFunctionToggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="cfa-toggle" onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}
