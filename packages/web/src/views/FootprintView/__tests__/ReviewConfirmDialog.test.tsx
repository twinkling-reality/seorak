// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RESOURCE_PREVENT_ACTIONS, type ResourceAction } from '@seorak/types';

import { FIXTURE_RESOURCES } from '../../../lib/footprint/footprintFixtures.js';
import ReviewConfirmDialog from '../ReviewConfirmDialog.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REVIEW = FIXTURE_RESOURCES.find((r) => r.label === '.codex/worktrees/reads-actions')!;

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

function render(onConfirm = vi.fn(), onCancel = vi.fn(), action: ResourceAction = 'trash') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ReviewConfirmDialog row={REVIEW} action={action} onConfirm={onConfirm} onCancel={onCancel} />,
    );
  });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === 'Move to Trash',
  )!;
  const cancel = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === 'Cancel',
  )!;
  return { dialog, boxes, confirm, cancel, onConfirm, onCancel };
}

describe('ReviewConfirmDialog', () => {
  it('lists every reason as its own box to tick', () => {
    const { dialog, boxes } = render();
    expect(boxes).toHaveLength(REVIEW.reasons.length);
    const text = dialog.textContent ?? '';
    expect(text).toContain('Has commits not merged');
    expect(text).toContain('Has commits on no remote');
    expect(text).toContain('Has uncommitted changes');
    expect(text).toContain(REVIEW.label);
    expect(boxes.every((b) => !b.checked)).toBe(true);
  });

  it('will not send until every reason is ticked', () => {
    const { boxes, confirm, onConfirm } = render();
    expect(confirm.disabled).toBe(true);
    act(() => boxes[0]!.click());
    act(() => boxes[1]!.click());
    expect(confirm.disabled).toBe(true);
    act(() => confirm.click());
    expect(onConfirm).not.toHaveBeenCalled();
    act(() => boxes[2]!.click());
    expect(confirm.disabled).toBe(false);
    act(() => confirm.click());
    expect(onConfirm).toHaveBeenCalledWith(['unmerged', 'unpushed', 'dirty']);
  });

  it('unticking one disables it again', () => {
    const { boxes, confirm } = render();
    for (const box of boxes) act(() => box.click());
    expect(confirm.disabled).toBe(false);
    act(() => boxes[1]!.click());
    expect(confirm.disabled).toBe(true);
  });

  it('cancels on Cancel and on Escape, sending nothing', () => {
    const { dialog, cancel, onCancel, onConfirm } = render();
    act(() => cancel.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('says what the action does', () => {
    const { dialog } = render();
    expect(dialog.textContent).toContain('Trash');
  });

  it('says a trashed item stays in the Trash, not that it could be lost', () => {
    const text = render().dialog.textContent ?? '';
    expect(text).toContain('This moves it to the Trash, where it stays until you empty it.');
    expect(text).not.toContain('could lose');
  });

  it('says what a removal or a stop could lose', () => {
    expect(render(vi.fn(), vi.fn(), 'remove_worktree').dialog.textContent).toContain(
      'Removing this could lose something. Tick each reason once you have checked it.',
    );
    act(() => root?.unmount());
    document.body.replaceChildren();
    expect(render(vi.fn(), vi.fn(), 'stop').dialog.textContent).toContain('Stopping this could lose work in progress.');
  });

  it.each(RESOURCE_PREVENT_ACTIONS)('never speaks of removing for the prevent action %s', (action) => {
    const text = render(vi.fn(), vi.fn(), action).dialog.textContent ?? '';
    expect(text).not.toMatch(/Removing|could lose/);
    expect(text).toContain('This item needs your review before Seorak changes how items like it are handled.');
  });
});
