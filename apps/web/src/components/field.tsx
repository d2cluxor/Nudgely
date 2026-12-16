export function Field({
  id,
  label,
  type = 'text',
  autoComplete,
  hint,
  defaultValue,
  required = true,
  minLength,
  maxLength,
  pattern,
}: {
  id: string;
  label: string;
  type?: string;
  autoComplete?: string;
  hint?: string;
  defaultValue?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={id}
        type={type}
        autoComplete={autoComplete}
        required={required}
        defaultValue={defaultValue}
        minLength={minLength}
        maxLength={maxLength}
        pattern={pattern}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs"
      />
      {hint ? (
        <p id={`${id}-hint`} className="mt-1 text-sm text-fg-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
