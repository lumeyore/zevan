import * as React from 'react';
import { cn } from '@/lib/utils';

const FIELD_BASE = 'zv-input-base';
const FIELD_ERR =
  'border-destructive/75 focus-visible:border-destructive focus-visible:ring-destructive/20';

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
        className={cn('flex h-8 py-1', FIELD_BASE, error && FIELD_ERR, className)}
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
          'block min-h-[4.75rem] py-2 font-mono',
          FIELD_BASE,
          error && FIELD_ERR,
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
