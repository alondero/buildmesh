export function SegmentedRadio<T extends string | number>({ id, name, label, options, value, onChange, disabled }: {
  id: string;
  name: string;
  label: string;
  options: readonly { value: T; label: string; testId: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset id={id} aria-label={label}
      className="inline-flex max-w-full flex-wrap gap-0.5 rounded-md border border-border-default bg-bg-input p-0.5">
      {options.map(option => (
        <label key={option.value}
          className={`relative flex min-h-6 min-w-[48px] cursor-pointer items-center justify-center rounded-sm px-3 text-label transition-colors has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-[1.5px] has-[:focus-visible]:outline-accent-cyan has-[:disabled]:cursor-not-allowed ${
            value === option.value
              ? 'bg-bg-card-hover font-medium text-text-primary'
              : 'text-text-secondary hover:text-text-primary'
          }`}>
          <input type="radio" name={name} value={option.value} checked={value === option.value}
            disabled={disabled} onChange={() => onChange(option.value)}
            className="absolute inset-0 cursor-pointer opacity-0 disabled:cursor-not-allowed"
            data-testid={option.testId} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}
