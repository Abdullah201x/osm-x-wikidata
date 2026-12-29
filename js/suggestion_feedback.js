/**
 * "This suggestion is wrong" reports.
 *
 * A mapper picks a reason in the inspector; the report goes to /api/v1/feedback under their OSM login,
 * and the suggestion leaves this browser's list. The mark remembers which fix was rejected, so a
 * different suggestion for the same element after a data refresh is shown again.
 */
const SuggestionFeedback = {
  STORAGE_KEY: "osm_wd_rejected_suggestions",

  REASONS: {
    candidate: ["not_same_place", "other"],
    missing_backlink: ["not_same_place", "other"],
    broken_osm_tag: ["link_is_right", "wrong_fix", "other"],
    conflict: ["link_is_right", "wrong_fix", "other"],
    missing_tags: ["wrong_fix", "other"],
    no_item: ["has_item", "not_notable", "other"],
    brand_tags: ["other_brand", "wrong_fix", "other"],
    place_issue: ["not_same_place", "wrong_fix", "other"],
  },

  LABELS: {
    link_is_right: "wrongLinkIsRight",
    wrong_fix: "wrongFix",
    not_same_place: "wrongNotSamePlace",
    has_item: "wrongHasItem",
    not_notable: "wrongNotNotable",
    other_brand: "wrongOtherBrand",
    other: "wrongOther",
  },

  /** The reportable suggestion in a forward tuple or a reverse finding, or null when it holds none. */
  suggestionOf(item) {
    if (Array.isArray(item)) {
      const ref = item[4] === 1 && /^([nwr])(\d+)$/.exec(item[8] || "");
      return ref ? { osm_type: ref[1], osm_id: Number(ref[2]), qid: `Q${item[0]}`, kind: "candidate" } : null;
    }
    if (!item?.suggested_fix || !this.REASONS[item.kind]) return null;
    return { osm_type: item.osm_type, osm_id: item.osm_id, qid: item.qid, kind: item.kind };
  },

  keyOf(item) {
    const s = this.suggestionOf(item);
    if (!s) return "";
    const fix = Array.isArray(item) ? {} : item.suggested_fix;
    return [s.osm_type + s.osm_id, s.qid, s.kind, fix.action, fix.to_tag].filter(Boolean).join(":");
  },

  /** Keys of the suggestions this mapper rejected. */
  rejected() {
    try {
      return new Set(JSON.parse(localStorage.getItem(this.STORAGE_KEY)) || []);
    } catch {
      return new Set();
    }
  },

  _mark(item, on) {
    const keys = this.rejected();
    if (on) keys.add(this.keyOf(item));
    else keys.delete(this.keyOf(item));
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify([...keys]));
    } catch (e) {
      console.warn("Could not remember the rejected suggestion:", e);
    }
  },

  /** Inspector block: the reasons, or an undo for a suggestion opened again through a link. */
  html(item) {
    const suggestion = this.suggestionOf(item);
    // Sandbox (dev server) accounts are not real mappers; the API only knows production logins.
    if (!suggestion || OsmAuth.ENVIRONMENT === "dev") return "";
    if (this.rejected().has(this.keyOf(item))) {
      return `
        <div class="wrong-panel wrong-panel--marked">
          <span>${escapeHtml(i18n("wrongMarked"))}</span>
          <button type="button" class="btn" data-wrong-undo>${escapeHtml(i18n("wrongUndo"))}</button>
        </div>`;
    }
    const buttons = this.REASONS[suggestion.kind]
      .map((r) => `<button type="button" class="btn" data-wrong-reason="${r}">${escapeHtml(i18n(this.LABELS[r]))}</button>`)
      .join("");
    return `
      <details class="wrong-panel">
        <summary>${escapeHtml(i18n("wrongTitle"))}</summary>
        <p>${escapeHtml(i18n("wrongDesc"))}</p>
        <div class="wrong-reasons">${buttons}</div>
      </details>`;
  },

  /** @param {(item: any, rejected: boolean) => void} onChange  runs after the API accepted the change */
  wire(panel, item, onChange) {
    panel.querySelectorAll("[data-wrong-reason]").forEach((btn) => {
      btn.addEventListener("click", () => this._submit(panel, item, btn.dataset.wrongReason, onChange));
    });
    panel.querySelector("[data-wrong-undo]")?.addEventListener("click", () => this._undo(item, "other", onChange));
  },

  async _submit(panel, item, reason, onChange) {
    if (!OsmAuth.isLoggedIn()) {
      const login = await ConfirmDialog.ask({
        title: i18n("loginOsm"),
        message: `${i18n("wrongNeedLogin")}\n\n${i18n("loginOsmNowPrompt")}`,
        confirmLabel: i18n("confirmLogin"),
      });
      if (login) OsmAuth.startLogin();
      return;
    }
    const buttons = panel.querySelectorAll("[data-wrong-reason]");
    buttons.forEach((b) => { b.disabled = true; });
    const saved = await this._send(item, reason, false, () => this._submit(panel, item, reason, onChange));
    buttons.forEach((b) => { b.disabled = false; });
    if (!saved) return;

    this._mark(item, true);
    onChange(item, true);
    Notify.success(i18n("wrongSaved"), {
      timeout: 10000,
      action: { label: i18n("wrongUndo"), onClick: () => this._undo(item, reason, onChange) },
    });
  },

  async _undo(item, reason, onChange) {
    if (!(await this._send(item, reason, true, () => this._undo(item, reason, onChange)))) return;
    this._mark(item, false);
    onChange(item, false);
  },

  /** Posts the report or its withdrawal. Shows the error itself; returns whether it was accepted. */
  async _send(item, reason, withdraw, retry) {
    let status = 0;
    try {
      const res = await fetch("/api/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${localStorage.getItem("osm_access_token")}`,
        },
        body: JSON.stringify({ ...this.suggestionOf(item), reason, withdraw }),
      });
      if (res.ok) return true;
      status = res.status;
    } catch (e) {
      console.warn("Could not send the report:", e);
    }
    if (status === 401) Notify.error(i18n("tagRepairAuthExpired"));
    else if (status === 404) Notify.error(i18n("wrongOutdated"));
    else Notify.error(i18n("wrongFailed"), { action: { label: i18n("btnRetry"), onClick: retry } });
    return false;
  },
};

window.SuggestionFeedback = SuggestionFeedback;
