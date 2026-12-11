import { isChanged } from './variant';

export interface ButtonProps {
  label: string;
  variant?: 'primary' | 'secondary' | 'danger';
  size?: 'small' | 'medium';
  disabled?: boolean;
}

const colours = {
  primary: isChanged ? '#16a34a' : '#2563eb',
  secondary: '#6b7280',
  danger: '#dc2626',
};

export function Button({ label, variant = 'primary', size = 'medium', disabled = false }: ButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      style={{
        background: colours[variant],
        color: '#fff',
        border: 0,
        borderRadius: 6,
        padding: size === 'small' ? '4px 10px' : '8px 16px',
        fontSize: size === 'small' ? 12 : 14,
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? 'not-allowed' : 'pointer',
        transition: 'background 200ms',
      }}
    >
      {label}
    </button>
  );
}
