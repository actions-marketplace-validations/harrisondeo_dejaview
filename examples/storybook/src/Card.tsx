import type { ReactNode } from 'react';
import { isChanged } from './variant';

export interface CardProps {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  /** Default 280px; use 'auto' to fill a layout. */
  width?: number | 'auto';
}

export function Card({ title, children, footer, width = 280 }: CardProps) {
  return (
    <div style={{ border: '1px solid #e2e2e2', borderRadius: 8, padding: isChanged ? 20 : 16, width, background: '#fff', boxSizing: 'border-box' }}>
      <h3 style={{ margin: '0 0 8px', fontSize: 16 }}>{title}</h3>
      <div style={{ color: '#444' }}>{children}</div>
      {footer && <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid #eee' }}>{footer}</div>}
    </div>
  );
}
