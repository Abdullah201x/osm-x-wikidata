/**
 * Changeset Batch & Staging Manager.
 * Allows users to freely stage multiple candidate items and upload them together
 * in a single, well-documented OSM Changeset.
 */

const BatchManager = {
  STORAGE_KEY: "osm_wd_staged_batch",
  /** Documented limit per changeset; anything beyond it stays queued for the next upload. */
  BATCH_CAP: 25,
  _progressTemplate: null,
  /** True while an upload runs, so reopening the modal cannot start a second one. */
  _uploading: false,

  getStagedItems() {
    try {
      const data = localStorage.getItem(this.STORAGE_KEY);
      return data ? JSON.parse(data) : [];
    } catch (e) {
      console.warn("Error reading staged batch:", e);
      return [];
    }
  },

  saveStagedItems(items) {
    try {
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(items));
      this.updateBadgeCount();
      window.dispatchEvent(new CustomEvent("osm-batch-updated", { detail: items }));
      return true;
    } catch (e) {
      console.error("Failed to save staged batch:", e);
      return false;
    }
  },

  isStaged(qid) {
    const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;
    const items = this.getStagedItems();
    return items.some(it => it.qid === cleanQid);
  },

  add(item, candidateRef, candidateName = "", extraTags = {}, countryCode = "") {
    const qid = `Q${item[0]}`;
    if (this.isStaged(qid)) {
      return false; // already added
    }

    const nameAr = item[5] || "";
    const nameEn = item[6] || "";
    let displayName = candidateName || nameAr || nameEn || qid;
    if (nameAr && nameEn && nameAr !== nameEn && !candidateName) {
      displayName = `${nameAr} (${nameEn})`;
    }

    const stagedItem = {
      qid: qid,
      osmRef: candidateRef || item[8],
      nameAr: nameAr,
      nameEn: nameEn,
      displayName: displayName,
      category: item[3],
      lat: item[1],
      lon: item[2],
      country: countryCode || (window.currentCountry || "sa"),
      extraTags: extraTags || {},
      stagedAt: Date.now()
    };

    if (!stagedItem.osmRef) {
      Notify.info(i18n("batchNeedsCandidate"));
      return false;
    }

    const items = this.getStagedItems();
    items.push(stagedItem);
    if (!this.saveStagedItems(items)) {
      Notify.error(i18n("batchStorageFull"));
      return false;
    }
    return true;
  },

  /** Country shared by all items, or "" (shown as GCC) when they span several. */
  batchCountry(items) {
    const codes = new Set(items.map(it => it.country));
    return codes.size === 1 ? items[0].country || "" : "";
  },

  remove(qid) {
    const cleanQid = qid.startsWith("Q") ? qid : `Q${qid}`;
    const items = this.getStagedItems().filter(it => it.qid !== cleanQid);
    this.saveStagedItems(items);
  },

  clear() {
    this.saveStagedItems([]);
  },

  count() {
    return this.getStagedItems().length;
  },

  updateBadgeCount() {
    const count = this.count();
    const badges = document.querySelectorAll(".batch-counter");
    badges.forEach(badge => {
      badge.innerText = count;
      if (count > 0) {
        badge.classList.add("has-items");
      } else {
        badge.classList.remove("has-items");
      }
    });

    const floatingBtn = document.getElementById("floating-batch-btn");
    if (floatingBtn) {
      if (count > 0) {
        floatingBtn.style.display = "flex";
      } else {
        floatingBtn.style.display = "none";
      }
    }
  },

  openModal() {
    const modal = document.getElementById("batch-modal");
    if (!modal) return;

    this.renderModalContent();
    modal.style.display = "flex";
  },

  closeModal() {
    const modal = document.getElementById("batch-modal");
    if (modal) modal.style.display = "none";
  },

  renderModalContent() {
    const items = this.getStagedItems();
    const t = TRANSLATIONS[window.currentLang || "ar"];

    const countEl = document.getElementById("batch-modal-count");
    if (countEl) countEl.innerText = items.length;

    const listContainer = document.getElementById("batch-items-list");
    const emptyState = document.getElementById("batch-modal-empty");
    const configSection = document.getElementById("batch-config-section");
    const uploadBtn = document.getElementById("btn-batch-upload-confirm");
    const clearBtn = document.getElementById("btn-batch-clear-all");

    if (!this._uploading) this.resetProgressBox();

    if (items.length === 0) {
      if (listContainer) listContainer.style.display = "none";
      if (configSection) configSection.style.display = "none";
      if (emptyState) emptyState.style.display = "flex";
      if (uploadBtn) uploadBtn.disabled = true;
      if (clearBtn) clearBtn.disabled = true;
      return;
    }

    if (emptyState) emptyState.style.display = "none";
    if (listContainer) listContainer.style.display = "flex";
    if (configSection) configSection.style.display = "block";
    if (uploadBtn) uploadBtn.disabled = this._uploading;
    if (clearBtn) clearBtn.disabled = this._uploading;

    // Render items list
    listContainer.innerHTML = items.map((it, idx) => {
      const ref = OsmAuth.parseOsmRef(it.osmRef);
      const oType = ref ? ref.type : "node";
      const oId = ref ? ref.id : it.osmRef;
      const osmUrl = `https://www.openstreetmap.org/${oType}/${oId}`;
      const wdUrl = `https://www.wikidata.org/wiki/${it.qid}`;

      return `
        <div class="batch-item-row" data-qid="${escapeHtml(it.qid)}">
          <div class="batch-item-left">
            <span class="batch-index-badge">${idx + 1}</span>
            <div class="batch-item-info">
              <div class="batch-item-title">${escapeHtml(it.displayName)}</div>
              <div class="batch-item-sub">
                <a href="${escapeHtml(wdUrl)}" target="_blank" rel="noopener" class="qid-link"><code>${escapeHtml(it.qid)}</code> ↗</a>
                <span class="batch-sep">➔</span>
                <a href="${escapeHtml(osmUrl)}" target="_blank" rel="noopener" class="osm-link"><code>${escapeHtml(it.osmRef)}</code> ↗</a>
                ${it.extraTags?.wikipedia ? `<span class="batch-tag-chip">wiki: ${escapeHtml(it.extraTags.wikipedia)}</span>` : ""}
              </div>
            </div>
          </div>
          <button class="btn-remove-batch-item" title="${t.btnRemoveFromBatch || 'Remove'}">&times;</button>
        </div>
      `;
    }).join("");

    listContainer.querySelectorAll(".batch-item-row").forEach(row => {
      row.querySelector(".btn-remove-batch-item").onclick = () => this.handleRemoveClick(row.dataset.qid);
    });

    // Auto-generate suggested comment
    const commentInput = document.getElementById("batch-comment-input");
    if (commentInput) {
      const batch = items.slice(0, this.BATCH_CAP);
      commentInput.value = OsmAuth.generateChangesetComment(batch, this.batchCountry(batch));
      this.updateCommentLength();
    }
  },

  resetProgressBox() {
    const progressBox = document.getElementById("batch-progress-box");
    if (!progressBox) return;
    if (this._progressTemplate !== null) {
      progressBox.innerHTML = this._progressTemplate;
    }
    progressBox.style.display = "none";
  },

  handleRemoveClick(qid) {
    this.remove(qid);
    this.renderModalContent();
    // Also re-render inspector drawer if currently showing this item
    if (window.selectedItem && `Q${window.selectedItem[0]}` === qid) {
      if (typeof window.selectItem === "function") {
        window.selectItem(window.selectedItem);
      }
    }
  },

  updateCommentLength() {
    const input = document.getElementById("batch-comment-input");
    const countEl = document.getElementById("batch-comment-char-count");
    if (input && countEl) {
      countEl.innerText = input.value.length;
    }
  },

  appendPresetChip(text) {
    const input = document.getElementById("batch-comment-input");
    if (!input) return;
    const current = input.value.trim();
    if (!current.includes(text)) {
      input.value = current ? `${current} ${text}` : text;
      this.updateCommentLength();
    }
  },

  async executeUpload() {
    if (this._uploading) return;
    const t = TRANSLATIONS[window.currentLang || "ar"];

    if (!OsmAuth.isLoggedIn()) {
      const doLogin = await ConfirmDialog.ask({
        title: i18n("loginOsm"),
        message: `${t.needLoginToLink}\n\n${i18n("loginOsmNowPrompt")}`,
        confirmLabel: i18n("confirmLogin"),
      });
      if (doLogin) {
        OsmAuth.startLogin();
      }
      return;
    }

    const staged = this.getStagedItems();
    if (staged.length === 0) return;
    const items = staged.slice(0, this.BATCH_CAP);

    const commentInput = document.getElementById("batch-comment-input");
    const comment = commentInput ? commentInput.value.trim() : "";

    let confirmMsg = i18n("confirmBatchUpload", { n: items.length });
    if (staged.length > items.length) {
      confirmMsg += `\n\n${i18n("batchCapNote", { cap: this.BATCH_CAP, rest: staged.length - items.length })}`;
    }

    if (!(await ConfirmDialog.ask({
      title: i18n("confirmTitle"),
      message: confirmMsg,
      confirmLabel: i18n("confirmContinue"),
    }))) return;

    // Show Progress Box
    const progressBox = document.getElementById("batch-progress-box");
    const uploadBtn = document.getElementById("btn-batch-upload-confirm");
    const clearBtn = document.getElementById("btn-batch-clear-all");

    this.resetProgressBox();
    const progressText = document.getElementById("batch-progress-text");
    const progressBar = document.getElementById("batch-progress-bar-fill");

    if (progressBox) progressBox.style.display = "block";
    if (uploadBtn) uploadBtn.disabled = true;
    if (clearBtn) clearBtn.disabled = true;

    this._uploading = true;
    try {
      const res = await OsmAuth.linkOsmElementsBatch(
        items,
        comment,
        this.batchCountry(items),
        (prog) => {
          if (progressText) progressText.innerText = prog.message;
          if (progressBar) {
            const pct = Math.round((prog.current / prog.total) * 100);
            progressBar.style.width = `${pct}%`;
          }
        }
      );

      // Mark all successful items as locally verified and update dataset status
      for (let r of res.results) {
        if (r.success) {
          LiveVerifier.markVerifiedLocally(r.qid, r.osmRef, r.name);
          if (typeof window.updateDatasetItemStatus === "function") {
            window.updateDatasetItemStatus(r.qid, 2, r.osmRef);
          }
        }
      }

      // Remove only uploaded items; failed ones stay for a retry. Re-read the queue, because
      // items may have been staged while the upload ran.
      const uploadedQids = new Set(res.results.filter(r => r.success).map(r => r.qid));
      this.saveStagedItems(this.getStagedItems().filter(it => !uploadedQids.has(it.qid)));
      this._uploading = false;
      if (this.count() > 0) this.renderModalContent();

      // Refresh map & stats immediately so pushed features disappear from map
      if (typeof window.refreshViewAfterPush === "function") {
        window.refreshViewAfterPush();
      } else {
        if (typeof window.renderSummaryStats === "function") window.renderSummaryStats();
        if (typeof window.applyFilters === "function") window.applyFilters();
        if (window.selectedItem && typeof window.selectItem === "function") {
          window.selectItem(window.selectedItem, null, true);
        }
      }

      // Show completion celebration in modal
      if (progressBox) {
        const failures = res.results.filter(r => !r.success);
        progressBox.style.display = "block";
        progressBox.innerHTML = `
          <div class="batch-success-box">
            <div class="batch-success-icon">${res.failCount > 0 ? icon("alert") : icon("check")}</div>
            <h4>${escapeHtml(res.failCount > 0 ? i18n("batchPartialTitle", { ok: res.successCount, failed: res.failCount }) : t.batchSuccessTitle)}</h4>
            ${res.failCount > 0
              ? `<p>${escapeHtml(i18n("batchFailedKept"))}</p>
                 <ul class="batch-failed-list">${failures.map(r =>
                   `<li><bdi>${escapeHtml(r.name || r.item?.displayName || r.qid)}</bdi>: <bdi>${escapeHtml(r.error)}</bdi></li>`).join("")}</ul>`
              : `<p>${t.batchSuccessMessage || "All items were linked in a single changeset on OSM."}</p>`}
            <div class="batch-success-links">
              <a href="${res.changesetUrl}" target="_blank" rel="noopener" class="btn btn-direct-link">
                OSM Changeset #${res.changesetId} ↗
              </a>
              <button class="btn btn-secondary-batch" id="batch-view-history-btn">
                ${icon("history")} ${t.viewChangesetInHistory || "View in History"}
              </button>
            </div>
            <div class="batch-success-stats">
              <span>✓ ${escapeHtml(i18n("batchLinkedCount", { n: res.successCount }))}</span>
              ${res.failCount > 0 ? `<span class="text-missing">✕ ${escapeHtml(i18n("batchFailedCount", { n: res.failCount }))}</span>` : ""}
            </div>
          </div>
        `;
        // Wired here, not inline: the CSP (script-src 'self') blocks inline event handlers.
        const historyBtn = progressBox.querySelector("#batch-view-history-btn");
        if (historyBtn) {
          historyBtn.addEventListener("click", () => {
            BatchManager.closeModal();
            HistoryManager.openModal();
          });
        }
      }

    } catch (err) {
      console.error("Batch upload failed:", err);
      if (progressText) {
        const expired = err.message === "AUTH_EXPIRED" || err.message === "NOT_AUTHENTICATED";
        const msg = expired ? i18n("tagRepairAuthExpired") : `${t.linkError} ${err.message}`;
        progressText.innerHTML = `<span class="text-missing">${icon("alert")} ${escapeHtml(msg)}</span>`;
      }
      if (uploadBtn) uploadBtn.disabled = false;
      if (clearBtn) clearBtn.disabled = false;
    } finally {
      this._uploading = false;
    }
  },

  init() {
    this.updateBadgeCount();

    const progressBox = document.getElementById("batch-progress-box");
    if (progressBox) this._progressTemplate = progressBox.innerHTML;

    // Wire Batch open buttons
    const openBtns = document.querySelectorAll(".btn-open-batch-modal");
    openBtns.forEach(btn => {
      btn.onclick = () => this.openModal();
    });

    const closeBtn = document.getElementById("btn-close-batch-modal");
    if (closeBtn) {
      closeBtn.onclick = () => this.closeModal();
    }

    const clearAllBtn = document.getElementById("btn-batch-clear-all");
    if (clearAllBtn) {
      clearAllBtn.onclick = async () => {
        const ok = await ConfirmDialog.ask({
          title: i18n("btnClearBatch"),
          message: i18n("confirmClearBatch"),
          confirmLabel: i18n("confirmClear"),
          danger: true,
        });
        if (ok) {
          this.clear();
          this.renderModalContent();
          // In reverse mode selectedItem is a reverse finding, which selectItem() cannot render.
          if (window.currentMode !== "reverse" && window.selectedItem && typeof window.selectItem === "function") {
            window.selectItem(window.selectedItem);
          }
        }
      };
    }

    const uploadBtn = document.getElementById("btn-batch-upload-confirm");
    if (uploadBtn) {
      uploadBtn.onclick = () => this.executeUpload();
    }

    const commentInput = document.getElementById("batch-comment-input");
    if (commentInput) {
      commentInput.oninput = () => this.updateCommentLength();
    }

    // Quick preset chips
    document.querySelectorAll(".batch-preset-chip").forEach(chip => {
      chip.onclick = () => {
        const val = chip.getAttribute("data-preset");
        if (val) this.appendPresetChip(val);
      };
    });

    // Listen to storage sync across tabs
    window.addEventListener("storage", (e) => {
      if (e.key === this.STORAGE_KEY) {
        this.updateBadgeCount();
      }
    });
  }
};

if (typeof window !== "undefined") {
  window.BatchManager = BatchManager;
}

