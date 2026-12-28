/**
 * Accessible in-app confirmation dialog replacing window.confirm().
 *
 * Uses `#confirm-modal` (role="alertdialog", aria-modal="true"). Message and title
 * are always rendered with textContent so untrusted text is safe. Pressing Escape
 * in capture phase resolves only this dialog and stops it from closing underlying
 * modals. Falls back to window.confirm() when `#confirm-modal` is absent (e.g.,
 * minimal unit-test DOM fixtures).
 */
const ConfirmDialog = (() => {
  let pendingResolve = null;
  let bound = false;

  function elements() {
    const modal = document.getElementById("confirm-modal");
    if (!modal) return null;
    return {
      modal,
      title: document.getElementById("confirm-modal-title"),
      message: document.getElementById("confirm-modal-message"),
      confirmBtn: document.getElementById("btn-confirm-modal-ok"),
      cancelBtn: document.getElementById("btn-confirm-modal-cancel"),
      closeBtn: document.getElementById("btn-close-confirm-modal"),
    };
  }

  function finish(result) {
    const els = elements();
    if (els) els.modal.style.display = "none";
    const resolve = pendingResolve;
    pendingResolve = null;
    if (resolve) resolve(Boolean(result));
  }

  function bindOnce(els) {
    if (bound) return;
    bound = true;

    if (els.confirmBtn) els.confirmBtn.addEventListener("click", () => finish(true));
    if (els.cancelBtn) els.cancelBtn.addEventListener("click", () => finish(false));
    if (els.closeBtn) els.closeBtn.addEventListener("click", () => finish(false));
    els.modal.addEventListener("click", (e) => {
      if (e.target === els.modal) finish(false);
    });

    // Capture phase so Escape closes only the confirm dialog, not modals beneath it.
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !pendingResolve || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(false);
    }, true);
  }

  /**
   * @param {{title?: string, message: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean}} opts
   * @returns {Promise<boolean>}
   */
  function ask(opts) {
    const options = typeof opts === "string" ? { message: opts } : (opts || {});
    const message = String(options.message ?? "");
    const els = elements();
    if (!els) {
      return Promise.resolve(typeof window.confirm === "function" ? Boolean(window.confirm(message)) : false);
    }

    if (pendingResolve) finish(false);
    bindOnce(els);

    const t = (k, fallback) => (typeof i18n === "function" ? i18n(k) : fallback);
    if (els.title) els.title.textContent = String(options.title || t("confirmTitle", "Confirm"));
    if (els.message) els.message.textContent = message;
    if (els.confirmBtn) {
      els.confirmBtn.textContent = String(options.confirmLabel || t("confirmContinue", "Continue"));
      els.confirmBtn.classList.toggle("btn-danger", Boolean(options.danger));
    }
    if (els.cancelBtn) {
      els.cancelBtn.textContent = String(options.cancelLabel || t("btnCancel", "Cancel"));
    }

    els.modal.style.display = "flex";
    return new Promise((resolve) => {
      pendingResolve = resolve;
    });
  }

  return { ask };
})();

window.ConfirmDialog = ConfirmDialog;
