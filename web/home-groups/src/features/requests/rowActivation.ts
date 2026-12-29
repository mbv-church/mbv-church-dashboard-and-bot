import type { MouseEvent } from 'react';

export function isRequestRowSurface(event: MouseEvent<HTMLLIElement>): boolean {
  return event.target instanceof Element && !event.target.closest('button, a, input, label, [data-row-control]');
}
