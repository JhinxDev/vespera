import { useId, type ReactNode } from "react";

export interface FieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
}

interface FieldProps {
  label: ReactNode;
  /** Says how to fill it in. Stays next to the field. */
  hint?: ReactNode;
  /** Says what is wrong and what to do. Marks the field as invalid. */
  error?: ReactNode;
  /** Stands on the right of the label, such as a character count. */
  aside?: ReactNode;
  className?: string;
  /** Renders the input, select or textarea with these props, so that label and messages belong to it. */
  children: (control: FieldControlProps) => ReactNode;
}

/**
 * A label tied to its control, with a hint and an error message.
 *
 *     <Field label="Feed address" error={error}>
 *       {control => <input {...control} className="vsp-input vsp-field" value={url} onChange={...} />}
 *     </Field>
 */
export function Field({ label, hint, error, aside, className = "", children }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [error && errorId, hint && hintId].filter(Boolean).join(" ");
  return (
    <div className={className}>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-[var(--text-secondary)]">
          {label}
        </label>
        {aside && <span className="text-xs tabular-nums text-[var(--text-muted)]">{aside}</span>}
      </div>
      {children({ id, "aria-describedby": describedBy || undefined, "aria-invalid": error ? true : undefined })}
      {error && (
        <p id={errorId} className="mt-1 text-xs text-[var(--text-danger)]">
          {error}
        </p>
      )}
      {hint && (
        <p id={hintId} className="mt-1 text-xs text-[var(--text-muted)]">
          {hint}
        </p>
      )}
    </div>
  );
}
