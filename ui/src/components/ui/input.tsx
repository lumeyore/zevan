import * as React from 'react';
import { cn } from '@/lib/utils';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  // Activate error red border
  error?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, error, 'aria-invalid': ariaInvalid, ...props }, ref) => {
    return (
      <input
        type={type}
        aria-invalid={error ? true : ariaInvalid}
        className={cn(
          'flex h-8 w-full rounded-[8px] border border-border-strong bg-card-subtle px-2.5 py-1 text-[0.78125rem] text-foreground transition-colors placeholder:font-sans placeholder:text-ink-3/95 focus-visible:border-ring/50 focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50',
          error &&
            'border-destructive/75 focus-visible:border-destructive focus-visible:ring-destructive/20',
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);
Input.displayName = 'Input';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  // Activate error red border
  error?: boolean;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, error, 'aria-invalid': ariaInvalid, ...props }, ref) => {
    return (
      <textarea
        aria-invalid={error ? true : ariaInvalid}
        className={cn(
          'block min-h-[4.75rem] w-full rounded-[8px] border border-border-strong bg-card-subtle px-2.5 py-2 text-[0.75rem] font-mono text-foreground transition-colors placeholder:font-sans placeholder:text-ink-3/95 focus-visible:border-ring/50 focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50',
          error &&
            'border-destructive/75 focus-visible:border-destructive focus-visible:ring-destructive/20',
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);
Textarea.displayName = 'Textarea';

export interface LabelProps extends React.LabelHTMLAttributes<HTMLLabelElement> {
  // Render required asterisk indicator
  required?: boolean;
}

export function Label({ className, required, children, ...props }: LabelProps) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: generic form label wrapper; callers associate inputs via htmlFor or nesting
    <label
      className={cn('block text-[0.75rem] font-medium text-ink-2 select-none', className)}
      {...props}
    >
      {children}
      {required && (
        <span aria-hidden="true" className="ml-0.5 text-destructive">
          *
        </span>
      )}
    </label>
  );
}

export interface FieldErrorProps {
  // Inline validation error message
  message?: string | null;
  // Extra class name
  className?: string;
}

/** Render inline validation error text below an input */
export function FieldError({ message, className }: FieldErrorProps) {
  if (!message) return null;
  return (
    <p role="alert" className={cn('text-[0.6875rem] leading-snug text-destructive', className)}>
      {message}
    </p>
  );
}
