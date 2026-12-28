import { describe, it, expect, beforeEach, vi } from 'vitest';
import { loadScript } from './load-script.js';

function mountModal() {
  document.body.innerHTML = `
    <div id="confirm-modal" class="modal-overlay" role="alertdialog" aria-modal="true" style="display: none;">
      <h2 id="confirm-modal-title"></h2>
      <button id="btn-close-confirm-modal" type="button">x</button>
      <p id="confirm-modal-message"></p>
      <button id="btn-confirm-modal-cancel" type="button"></button>
      <button id="btn-confirm-modal-ok" type="button"></button>
    </div>
    <div id="other-modal" class="modal-overlay" style="display: flex;"></div>
  `;
}

describe('ConfirmDialog', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    loadScript('confirm_dialog.js', ['ConfirmDialog']);
  });

  it('resolves true when the confirm button is clicked', async () => {
    mountModal();
    const p = ConfirmDialog.ask({
      title: 'Delete',
      message: 'Remove <img src=x> item?',
      confirmLabel: 'Yes',
      cancelLabel: 'No',
      danger: true,
    });

    expect(document.getElementById('confirm-modal').style.display).toBe('flex');
    expect(document.getElementById('confirm-modal-title').textContent).toBe('Delete');
    // Message must be plain text, never injected as HTML.
    expect(document.getElementById('confirm-modal-message').textContent).toBe('Remove <img src=x> item?');
    expect(document.getElementById('confirm-modal-message').querySelector('img')).toBeNull();
    expect(document.getElementById('btn-confirm-modal-ok').classList.contains('btn-danger')).toBe(true);

    document.getElementById('btn-confirm-modal-ok').click();
    expect(await p).toBe(true);
    expect(document.getElementById('confirm-modal').style.display).toBe('none');
  });

  it('resolves false on cancel, close, and backdrop click', async () => {
    mountModal();
    const p1 = ConfirmDialog.ask({ message: 'One' });
    expect(document.getElementById('btn-confirm-modal-ok').classList.contains('btn-danger')).toBe(false);
    document.getElementById('btn-confirm-modal-cancel').click();
    expect(await p1).toBe(false);

    const p2 = ConfirmDialog.ask({ message: 'Two' });
    document.getElementById('btn-close-confirm-modal').click();
    expect(await p2).toBe(false);

    const p3 = ConfirmDialog.ask({ message: 'Three' });
    const modal = document.getElementById('confirm-modal');
    modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(await p3).toBe(false);
  });

  it('closes only itself on Escape and stops propagation', async () => {
    mountModal();
    const bubbleListener = vi.fn();
    window.addEventListener('keydown', bubbleListener);
    try {
      const p = ConfirmDialog.ask({ message: 'Esc test' });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(await p).toBe(false);
      expect(bubbleListener).not.toHaveBeenCalled();
      expect(document.getElementById('other-modal').style.display).toBe('flex');
    } finally {
      window.removeEventListener('keydown', bubbleListener);
    }
  });

  it('falls back to window.confirm when #confirm-modal is absent', async () => {
    globalThis.confirm = vi.fn(() => true);
    expect(await ConfirmDialog.ask({ message: 'Fallback?' })).toBe(true);
    expect(globalThis.confirm).toHaveBeenCalledWith('Fallback?');
  });
});
