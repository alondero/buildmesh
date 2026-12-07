import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { ProbeViewTabs, ProbeViewTabPanel, ProbeFilterSegments } from '../../src/components/Probe/ProbeChoiceStrip';

afterEach(cleanup);

const ITEMS = [
  { id: 'alpha', label: 'Alpha' },
  { id: 'beta', label: 'Beta' },
  { id: 'gamma', label: 'Gamma' },
] as const;

function ControlledTabs(props: { glyphItems?: boolean; controlsPanel?: boolean; counts?: boolean }) {
  const [value, setValue] = useState<string>('alpha');
  const items = ITEMS.map((item, index) => ({
    ...item,
    count: props.counts ? index + 1 : undefined,
    ...(props.glyphItems && item.id === 'gamma'
      ? { glyph: (props2: { className?: string }) => <svg data-testid="gamma-glyph" className={props2.className} />, hint: 'the third view' }
      : {}),
  }));
  return <>
    <ProbeViewTabs id="demo" label="Demo views" items={items} value={value} onChange={setValue} controlsPanel={props.controlsPanel} />
    <ProbeViewTabPanel id="demo" activeTab={value} data-testid="demo-panel">
      <p>Panel content</p>
    </ProbeViewTabPanel>
  </>;
}

function ControlledSegments() {
  const [value, setValue] = useState<string>('open');
  return <ProbeFilterSegments label="Demo state" items={[{ id: 'open', label: 'Open' }, { id: 'closed', label: 'Closed' }]} value={value} onChange={setValue} />;
}

describe('ProbeViewTabs', () => {
  it('exposes tablist semantics with the active tab selected and roving tabindex', () => {
    render(<ControlledTabs />);
    const tabs = screen.getAllByRole('tab');
    expect(screen.getByRole('tablist', { name: 'Demo views' })).toBeTruthy();
    expect(tabs.map(tab => tab.textContent)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('tabIndex')).toBe('0');
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(tabs[1].getAttribute('tabIndex')).toBe('-1');
  });

  it('wires both sides of the tab/panel relationship without caller ARIA', () => {
    render(<ControlledTabs />);
    const alpha = screen.getAllByRole('tab')[0];
    expect(alpha.id).toBe('demo-tab-alpha');
    expect(alpha.getAttribute('aria-controls')).toBe('demo-panel');
    const panel = screen.getByTestId('demo-panel');
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe('demo-tab-alpha');
    fireEvent.click(screen.getAllByRole('tab')[1]);
    expect(panel.getAttribute('aria-labelledby')).toBe('demo-tab-beta');
  });

  it('omits aria-controls when selection navigates an external panel', () => {
    render(<ControlledTabs controlsPanel={false} />);
    expect(screen.getAllByRole('tab')[0].getAttribute('aria-controls')).toBeNull();
  });

  it('activates on arrow keys with wrap-around and moves focus to the selection', () => {
    render(<ControlledTabs />);
    const tabs = screen.getAllByRole('tab');
    (tabs[0] as HTMLElement).focus();
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].getAttribute('tabIndex')).toBe('0');
    expect(tabs[0].getAttribute('tabIndex')).toBe('-1');
    fireEvent.keyDown(tabs[1], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('supports Home and End', () => {
    render(<ControlledTabs />);
    const tabs = screen.getAllByRole('tab');
    (tabs[0] as HTMLElement).focus();
    fireEvent.keyDown(tabs[0], { key: 'End' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('paints the navigation active state with the accent recipe and quietens inactive tabs', () => {
    render(<ControlledTabs />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].className).toContain('bg-accent-cyan/15');
    expect(tabs[0].className).toContain('border-accent-cyan/40');
    expect(tabs[0].className).toContain('text-text-primary');
    expect(tabs[1].className).toContain('border-transparent');
    expect(tabs[1].className).toContain('text-text-secondary');
    expect(tabs[0].className).toContain('text-label');
    expect(tabs[0].className).toContain('min-h-[24px]');
  });

  it('renders counts as the parenthesised suffix', () => {
    render(<ControlledTabs counts />);
    expect(screen.getAllByRole('tab')[0].textContent).toBe('Alpha (1)');
  });

  it('renders glyph items glyph-only with the label as accessible name and trails them behind a divider', () => {
    render(<ControlledTabs glyphItems counts />);
    const gamma = screen.getAllByRole('tab')[2];
    expect(gamma.getAttribute('aria-label')).toBe('Gamma (3)');
    expect(gamma.getAttribute('title')).toBe('Gamma (3) — the third view');
    expect(gamma.textContent).not.toContain('Gamma');
    expect(gamma.querySelector('[data-testid="gamma-glyph"]')).toBeTruthy();
    expect(screen.getByRole('tablist').querySelector('[aria-hidden="true"]')).toBeTruthy();
  });

  it('assigns stable test ids from the base id', () => {
    render(<ControlledTabs />);
    expect(screen.getByTestId('demo-view-alpha')).toBeTruthy();
    expect(screen.getByTestId('demo-view-gamma')).toBeTruthy();
  });
});

describe('ProbeFilterSegments', () => {
  it('exposes radiogroup semantics with radio items and checked state', () => {
    render(<ControlledSegments />);
    expect(screen.getByRole('radiogroup', { name: 'Demo state' })).toBeTruthy();
    const radios = screen.getAllByRole('radio');
    expect(radios.map(radio => radio.textContent)).toEqual(['Open', 'Closed']);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(radios[0].getAttribute('tabIndex')).toBe('0');
    expect(radios[1].getAttribute('aria-checked')).toBe('false');
    expect(radios[1].getAttribute('tabIndex')).toBe('-1');
    expect(radios[0].getAttribute('aria-pressed')).toBeNull();
  });

  it('selects on click and on arrow keys with wrap-around, moving focus', () => {
    render(<ControlledSegments />);
    const radios = screen.getAllByRole('radio');
    fireEvent.click(radios[1]);
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    (radios[1] as HTMLElement).focus();
    fireEvent.keyDown(radios[1], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(radios[0]);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(radios[0], { key: 'End' });
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: 'Home' });
    expect(document.activeElement).toBe(radios[0]);
  });

  it('paints the quiet filter active state, never the navigation accent', () => {
    render(<ControlledSegments />);
    const radios = screen.getAllByRole('radio');
    expect(radios[0].className).toContain('bg-bg-card');
    expect(radios[0].className).toContain('text-text-primary');
    expect(radios[0].className).not.toContain('accent-cyan/15');
    expect(radios[0].className).not.toContain('accent-cyan/20');
    expect(radios[1].className).toContain('text-text-secondary');
    expect(radios[0].className).toContain('text-label');
    expect(radios[0].className).toContain('min-h-[24px]');
  });
});
