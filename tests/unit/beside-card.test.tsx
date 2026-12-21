import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BesideCard } from '../../src/components/shared/BesideCard';

afterEach(() => { vi.unstubAllGlobals(); });

it('follows a moved anchor on re-render without rebuilding its size observer', () => {
  const observers = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor() { observers(); }
    observe() {}
    disconnect() {}
  });
  const anchor = document.createElement('div');
  let top = 100;
  anchor.getBoundingClientRect = () => new DOMRect(50, top, 100, 20);
  const card = (text: string) => (
    <BesideCard anchor={anchor} id="card" width={200} testId="card" onPointerEnter={() => {}} onPointerLeave={() => {}}>
      <p>{text}</p>
    </BesideCard>
  );
  const { rerender } = render(card('one'));
  expect(screen.getByTestId('card').style.top).toBe('100px');
  top = 160;
  rerender(card('two'));
  expect(screen.getByTestId('card').style.top).toBe('160px');
  expect(observers).toHaveBeenCalledTimes(1);
});
