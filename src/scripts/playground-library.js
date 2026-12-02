// Playground Image Library — the images the user chose to keep from the Image
// Playground, held on the server rather than downloaded to whichever device
// happened to be in hand. Saving used to mean a browser download, which meant
// an image made on a phone was stranded there; these live under the account, so
// the same pile is there on every device.
//
// Storage mirrors the character gallery (see character-gallery-panel.js and the
// /api/storage/playground-images routes): a row in the database for the
// metadata, the bytes on the proxy's disk, and an authenticated URL per image.
Object.assign(CharacterGeneratorApp.prototype, {

  // Images are behind requireAuth, and an <img> tag cannot send an
  // Authorization header — hence the ?token=, exactly as the character gallery
  // does it.
  _playgroundLibraryImageUrl(row) {
    const token = window.cardgenAuth?.getToken() || localStorage.getItem("cardgen_auth_token") || "";
    return `${row.url}?token=${encodeURIComponent(token)}`;
  },

  // Fetched through authFetch rather than by pointing _urlToDataUrl at the URL:
  // that helper sends anything non-data/blob through /api/proxy-image, which is
  // for fetching *other people's* servers, not our own authenticated routes.
  async _playgroundLibraryDataUrl(row) {
    const res = await (window.authFetch || fetch)(row.url);
    if (!res.ok) throw new Error(`Could not load the image (${res.status})`);
    const blob = await res.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result);
      reader.onerror = () => reject(new Error("Could not read the image"));
      reader.readAsDataURL(blob);
    });
  },

  // Saves whatever is passed as a data URL. Used by the 💾 on each history
  // thumbnail and by the Save button under the working image.
  async savePlaygroundImageToLibrary(dataUrl, label = "", promptOverride = undefined) {
    if (!dataUrl) return null;
    if (!this.storage?.savePlaygroundImage) {
      this.showNotification("Image library is unavailable", "error");
      return null;
    }
    try {
      // The prompt/instruction that produced it is the one bit of context worth
      // keeping — a grid of faces with no idea how any of them was made is a
      // much less useful pile than one you can read back.
      const prompt = promptOverride !== undefined && promptOverride !== null
        ? promptOverride
        : this._playgroundPromptForLabel(label);
      const row = await this.storage.savePlaygroundImage(dataUrl, { label, prompt });
      this.showNotification("Saved to your image library", "success");
      // Only refresh what is on screen; the library tab renders from scratch
      // each time it is opened anyway.
      if (this._pgActiveTab === "library" && this._pgLibraryView !== "recent") this.renderPlaygroundLibrary();
      return row;
    } catch (error) {
      console.error("Playground library save failed:", error);
      this.showNotification(`Save failed: ${error.message}`, "error", 6000);
      return null;
    }
  },

  // Best guess at the text behind an image, from whichever Playground panel
  // made it — the label ("Generated (…)", "Edited (…)", "Combined (…)") says
  // which box to read.
  _playgroundPromptForLabel(label) {
    const from = (id) => document.getElementById(id)?.value?.trim() || "";
    if (label.startsWith("Generated")) return from("playground-generate-prompt");
    if (label.startsWith("Edited")) return from("playground-edit-instruction");
    if (label.startsWith("Combined")) return from("playground-combine-instruction");
    if (label.startsWith("Enhanced")) return from("playground-upscale-instruction");
    return "";
  },

  // 💾 Saved (the library proper) or 🕘 Recent (everything made in the last
  // few days, kept by the proxy). Both render into the same grid.
  _initPlaygroundLibraryViews() {
    if (this._pgLibraryViewsReady) return;
    this._pgLibraryViewsReady = true;
    this._pgLibraryView = "saved";
    for (const view of ["saved", "recent"]) {
      document.getElementById(`pg-library-view-${view}`)?.addEventListener("click", () => {
        if (this._pgLibraryView === view) return;
        this._pgLibraryView = view;
        this.renderPlaygroundLibrary();
      });
    }
  },

  _syncPlaygroundLibraryViewButtons() {
    for (const view of ["saved", "recent"]) {
      const btn = document.getElementById(`pg-library-view-${view}`);
      if (!btn) continue;
      const on = this._pgLibraryView === view;
      btn.classList.toggle("btn-primary", on);
      btn.classList.toggle("btn-outline", !on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
  },

  async renderPlaygroundLibrary() {
    const grid = document.getElementById("playground-library-grid");
    const status = document.getElementById("playground-library-status");
    if (!grid) return;
    this._initPlaygroundLibraryViews();
    this._syncPlaygroundLibraryViewButtons();
    const recent = this._pgLibraryView === "recent";
    const intro = document.getElementById("playground-library-intro");
    if (intro) {
      intro.textContent = recent
        ? "Every picture the Playground made recently, kept for a few days without pressing 💾. Use 💾 Keep on one to move it into Saved for good."
        : "Images you have kept with 💾. Click one to view it full-screen; 🎭 clears the Character Generator and starts a brand-new character from it.";
    }
    // A slow list for one view must not land on top of the other.
    const renderToken = (this._pgLibraryRenderToken || 0) + 1;
    this._pgLibraryRenderToken = renderToken;

    if (status) {
      status.style.display = "block";
      status.style.color = "";
      status.textContent = recent ? "Loading recent pictures…" : "Loading your saved images…";
    }
    grid.innerHTML = "";

    let rows;
    let keepDays = 3;
    try {
      if (recent) {
        const listing = await this.storage.listPlaygroundRecent();
        keepDays = listing.keepDays || keepDays;
        rows = (listing.items || []).map(item => ({ ...item, recent: true, label: this._playgroundRecentLabel(item) }));
      } else {
        rows = await (this.storage?.listPlaygroundImages?.() ?? []);
      }
    } catch (error) {
      if (renderToken !== this._pgLibraryRenderToken) return;
      // A failed load must never look like an empty library — see
      // listPlaygroundImages in storage.js. Offers a retry rather than leaving
      // the tab stuck, since the usual cause is a flaky mobile connection.
      console.error("Playground library load failed:", error);
      grid.innerHTML = "";
      this._playgroundLibraryRows = [];
      if (status) {
        status.style.display = "block";
        status.style.color = "var(--error)";
        status.textContent = `Could not load ${recent ? "recent pictures" : "your library"}: ${error.message}. `;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "btn-small";
        retry.textContent = "Try again";
        retry.addEventListener("click", () => this.renderPlaygroundLibrary());
        status.appendChild(retry);
      }
      return;
    }

    if (renderToken !== this._pgLibraryRenderToken) return;
    this._playgroundLibraryRows = rows;
    grid.innerHTML = "";

    if (status) {
      if (rows.length === 0) {
        status.style.display = "block";
        status.textContent = recent
          ? `Nothing from the last ${keepDays} days yet. Every picture the Playground makes shows up here for ${keepDays} days.`
          : "Nothing saved yet. Use 💾 on an image in the Playground to keep it here.";
        return;
      }
      status.style.display = recent ? "block" : "none";
      if (recent) status.textContent = `${rows.length} picture${rows.length === 1 ? "" : "s"} from the last ${keepDays} days, newest first.`;
    }

    rows.forEach((row, index) => grid.appendChild(this._buildPlaygroundLibraryTile(row, index)));
  },

  _buildPlaygroundLibraryTile(row, index) {
    const url = this._playgroundLibraryImageUrl(row);
    const when = row.createdAt ? new Date(row.createdAt).toLocaleString() : "";
    const caption = [row.label, when].filter(Boolean).join(" · ");

    const tile = document.createElement("div");
    tile.style.cssText = `
      border: 1px solid var(--border); border-radius: 0.6rem; overflow: hidden;
      display: flex; flex-direction: column;
    `;
    tile.innerHTML = `
      <div data-pg-view style="cursor: zoom-in; aspect-ratio: 1 / 1; overflow: hidden;">
        <img src="${escapeHtml(url)}" alt="${escapeHtml(row.label || "Saved image")}" loading="lazy"
             style="width: 100%; height: 100%; object-fit: cover; display: block;">
      </div>
      <div style="padding: 0.4rem 0.5rem; font-size: 0.7rem; color: var(--text-secondary); word-break: break-word;">
        ${escapeHtml(caption)}
      </div>
      ${row.prompt ? `<div title="${escapeHtml(row.prompt)}" style="padding: 0 0.5rem 0.4rem; font-size: 0.7rem; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(row.prompt)}</div>` : ""}
      <div style="display: flex; gap: 0.25rem; padding: 0 0.4rem 0.45rem; flex-wrap: wrap; margin-top: auto;">
        <button type="button" data-pg-reopen class="btn-small" title="Bring this back into the Playground as the working image">✏️ Edit</button>
        ${row.recent ? `<button type="button" data-pg-keep class="btn-small" title="Keep this one in your library for good">💾 Keep</button>` : ""}
        <button type="button" data-pg-newchar class="btn-small" title="Start a new character from this image">🎭 New character</button>
        <button type="button" data-pg-download class="btn-small" title="Download to this device">⬇</button>
        <button type="button" data-pg-delete class="btn-small" title="${row.recent ? "Remove from Recent" : "Delete from your library"}">🗑️</button>
      </div>
    `;

    tile.querySelector("[data-pg-view]")?.addEventListener("click", () => this.openPlaygroundLibraryViewer(index));
    tile.querySelector("[data-pg-reopen]")?.addEventListener("click", () => this.reopenPlaygroundLibraryImage(row));
    tile.querySelector("[data-pg-newchar]")?.addEventListener("click", () => this.sendPlaygroundImageToNewCharacter(row));
    tile.querySelector("[data-pg-download]")?.addEventListener("click", () => this.downloadPlaygroundLibraryImage(row));
    tile.querySelector("[data-pg-delete]")?.addEventListener("click", () => this.deletePlaygroundLibraryImage(row));
    const keepBtn = tile.querySelector("[data-pg-keep]");
    keepBtn?.addEventListener("click", () => this.keepPlaygroundRecentImage(row, keepBtn));
    return tile;
  },

  _playgroundRecentLabel(item) {
    const verb = { generate: "Generated", edit: "Edited", reimagine: "Reimagined", extend: "Extended", enhance: "Enhanced", combine: "Combined" }[item.tool] || "Made";
    return item.model ? `${verb} (${item.model})` : verb;
  },

  // Copies a Recent picture into Saved; it stays in Recent until it expires.
  async keepPlaygroundRecentImage(row, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Keeping…";
    }
    let saved = null;
    try {
      const dataUrl = await this._playgroundLibraryDataUrl(row);
      saved = await this.savePlaygroundImageToLibrary(dataUrl, row.label, row.prompt || "");
    } catch (error) {
      console.error("Keeping a recent picture failed:", error);
      this.showNotification(`Could not keep it: ${error.message}`, "error", 6000);
    }
    if (btn) {
      btn.disabled = !!saved;
      btn.textContent = saved ? "✓ Kept" : "💾 Keep";
    }
  },

  // Full-screen viewing reuses the app's existing lightbox, which already has
  // zoom, keyboard/swipe navigation and a download button — see openGallery().
  openPlaygroundLibraryViewer(startIndex = 0) {
    const rows = this._playgroundLibraryRows || [];
    if (rows.length === 0) return;
    const images = rows.map((row) => ({ id: row.id, url: this._playgroundLibraryImageUrl(row) }));
    this.openGallery(images, startIndex, "playgroundLibrary");
  },

  downloadPlaygroundLibraryImage(row) {
    const a = document.createElement("a");
    a.href = this._playgroundLibraryImageUrl(row);
    a.download = `playground-${row.recent ? "recent" : "image"}-${row.id}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    this.showNotification("Image download started", "info");
  },

  async deletePlaygroundLibraryImage(row) {
    const question = row.recent
      ? "Remove this picture from Recent? It cannot be brought back."
      : "Delete this image from your library? This cannot be undone.";
    if (!confirm(question)) return;
    try {
      if (row.recent) await this.storage.deletePlaygroundRecent(row.id);
      else await this.storage.deletePlaygroundImage(row.id);
      this.showNotification("Image deleted", "success");
      await this.renderPlaygroundLibrary();
    } catch (error) {
      console.error("Playground library delete failed:", error);
      this.showNotification(`Delete failed: ${error.message}`, "error", 6000);
    }
  },

  // Puts a saved image back on the workbench. Until this existed the library
  // was a one-way door — an image could start a new *character* but could not be
  // picked up and edited further, so "come back to this tomorrow and keep
  // working on it" meant re-downloading and re-uploading it by hand.
  //
  // Loads it as the working image exactly as an upload does, history reset,
  // seeded with the prompt that made it so ↻ still works on it.
  async reopenPlaygroundLibraryImage(row) {
    if (this.playgroundImageUrl && !confirm("Replace the current Playground image? Versions you have not saved will be lost.")) {
      return;
    }

    let dataUrl;
    try {
      dataUrl = await this._playgroundLibraryDataUrl(row);
    } catch (error) {
      console.error("Playground library → workbench failed:", error);
      this.showNotification(`Could not load that image: ${error.message}`, "error", 6000);
      return;
    }

    this.playgroundImageUrl = dataUrl;
    this.updatePlaygroundImagePreview(dataUrl);
    if (typeof this.updateCropButtonVisibility === "function") this.updateCropButtonVisibility();

    this.playgroundHistory = [];
    this._addPlaygroundHistoryEntry(
      dataUrl,
      row.label || "From library",
      row.prompt ? { tool: "edit", model: "", prompt: row.prompt } : null,
    );

    this._setPlaygroundToolTab("edit");
    this.showNotification("Loaded into the Playground.", "success");
  },

  // The point of the library: a saved image becomes the starting point for a
  // brand-new character. Clears whatever is on the Character Generator screen,
  // drops the image in as the reference image, and runs the same vision pass an
  // upload would have — so by the time the user is looking at the tab, the
  // description field is already filling itself in.
  async sendPlaygroundImageToNewCharacter(row) {
    await this._startNewCharacterFromImage(() => this._playgroundLibraryDataUrl(row));
  },

  // The working image itself, without a trip through the library. It stays
  // in the Playground as it is.
  async sendPlaygroundWorkingImageToNewCharacter() {
    const url = this.playgroundImageUrl;
    if (!url) return;
    await this._startNewCharacterFromImage(() => this._urlToDataUrl(url));
  },

  async _startNewCharacterFromImage(loadDataUrl) {
    if (!confirm("Start a new character from this image? Anything unsaved on the Character Generator screen will be cleared.")) {
      return;
    }

    let dataUrl;
    try {
      dataUrl = await loadDataUrl();
    } catch (error) {
      console.error("Playground → new character failed:", error);
      this.showNotification(`Could not load that image: ${error.message}`, "error", 6000);
      return;
    }

    // Clicking the real tab button rather than toggling display by hand: every
    // other view hangs its own show/hide listeners off these buttons (see
    // initPlaygroundTab), so this is what keeps them all in agreement.
    document.getElementById("tab-cardgen")?.click();
    if (typeof this.resetCharacterForm === "function") this.resetCharacterForm();

    try {
      await this.applyReferenceImageDataUrl(dataUrl);
    } catch (error) {
      console.error("Reference image analysis failed:", error);
      this.showNotification(`Reference image analysis failed: ${error.message}`, "warning", 6000);
    }
  },

  // ── A card's portrait, edited in the Playground and saved back ────────────
  // Character Gen → 🎨 Playground makes the portrait the working image and
  // remembers which card it came from (the link). "✓ Save to <name>" then puts
  // the working image back as that card's portrait, the same way 📁 Upload does.
  // The link is kept in localStorage, so after Safari discards the tab a
  // picture reopened from 📚 Library → Recent can still be saved back.

  _PORTRAIT_LINK_KEY: "cardgen.playgroundPortrait.v1",
  _PORTRAIT_LINK_MAX_AGE_MS: 24 * 60 * 60 * 1000,

  _initPlaygroundPortraitLink() {
    try {
      const saved = JSON.parse(localStorage.getItem(this._PORTRAIT_LINK_KEY) || "null");
      if (saved?.name && Date.now() - (saved.at || 0) < this._PORTRAIT_LINK_MAX_AGE_MS) this._pgPortraitLink = saved;
      else localStorage.removeItem(this._PORTRAIT_LINK_KEY);
    } catch (_) {}
    document.getElementById("playground-edit-portrait-btn")?.addEventListener("click", () => this.sendPortraitToPlayground());
    document.getElementById("save-to-card-playground-btn")?.addEventListener("click", () => this.savePlaygroundImageToCard());
    document.getElementById("playground-portrait-unlink-btn")?.addEventListener("click", () => this._setPlaygroundPortraitLink(null));
    this._syncPlaygroundPortraitLink();
  },

  _setPlaygroundPortraitLink(link) {
    this._pgPortraitLink = link;
    try {
      if (link) localStorage.setItem(this._PORTRAIT_LINK_KEY, JSON.stringify(link));
      else localStorage.removeItem(this._PORTRAIT_LINK_KEY);
    } catch (_) {}
    this._syncPlaygroundPortraitLink();
  },

  _syncPlaygroundPortraitLink() {
    const bar = document.getElementById("playground-portrait-link");
    if (!bar) return;
    const link = this._pgPortraitLink;
    bar.style.display = link && this.playgroundImageUrl ? "flex" : "none";
    if (!link) return;
    document.getElementById("playground-portrait-link-text").textContent = `🎭 For ${link.name}'s portrait`;
    const btn = document.getElementById("save-to-card-playground-btn");
    // The line beside it names the card in full; a long name would push ✕ onto a line of its own.
    if (btn && !this._pgSavingToCard) btn.textContent = link.name.length > 16 ? "✓ Save to card" : `✓ Save to ${link.name}`;
  },

  async sendPortraitToPlayground() {
    const url = this.currentImageUrl;
    const character = this.currentCharacter;
    if (!url || !character) return;
    if (this.playgroundImageUrl && !confirm("Replace the current Playground image? Versions you have not saved will be lost.")) {
      return;
    }

    let dataUrl;
    try {
      dataUrl = await this._urlToDataUrl(url);
    } catch (error) {
      console.error("Portrait → Playground failed:", error);
      this.showNotification(`Could not load the portrait: ${error.message}`, "error", 6000);
      return;
    }

    const name = character.name || "this character";
    this._setPlaygroundPortraitLink({
      name,
      cardId: this.currentCardId || null,
      storedId: this._lastStoredId || null,
      at: Date.now(),
    });

    this.playgroundImageUrl = dataUrl;
    this.playgroundHistory = [];
    this._addPlaygroundHistoryEntry(dataUrl, `${name}'s portrait`);
    this.updatePlaygroundImagePreview(dataUrl);
    if (typeof this.updateCropButtonVisibility === "function") this.updateCropButtonVisibility();

    document.getElementById("tab-playground")?.click();
    this._setPlaygroundToolTab("edit");
    this.showNotification(`${name}'s portrait is in the Playground. Tap ✓ Save to ${name} when you're happy with it.`, "info", 6000);
  },

  // Is the linked card the one open in Character Gen? By id, not name: a
  // name can be retyped, and two cards can share one.
  _portraitLinkIsOpen(link) {
    if (!this.currentCharacter) return false;
    return (!!link.cardId && this.currentCardId === link.cardId)
      || (!!link.storedId && this._lastStoredId === link.storedId);
  },

  async savePlaygroundImageToCard() {
    const link = this._pgPortraitLink;
    const url = this.playgroundImageUrl;
    if (!link || !url || this._pgSavingToCard) return;

    const btn = document.getElementById("save-to-card-playground-btn");
    this._pgSavingToCard = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ Saving…";
    }
    try {
      if (!this._portraitLinkIsOpen(link)) {
        // Newest stored copy first: it has the portrait history as it now stands.
        const id = link.storedId || link.cardId;
        if (!id) throw new Error(`open ${link.name} in Character Gen first`);
        if (this.currentCharacter && !confirm(
          `Character Gen has ${this.currentCharacter.name || "another character"} open. Open ${link.name} there instead and give it this picture? Anything unsaved there will be lost.`)) {
          return;
        }
        if (!(await this.loadCardIntoEditor(id, { quiet: true }))) {
          throw new Error(`${link.name} couldn't be found any more`);
        }
      }

      const dataUrl = await this._urlToDataUrl(url);
      const blob = await (await fetch(dataUrl)).blob();
      const file = new File([blob], "portrait.png", { type: blob.type || "image/png" });
      await this.applyImageFileToCharacter(file);

      // Each save stores a new History copy; follow it, so the next save finds the card open.
      this._setPlaygroundPortraitLink({
        ...link,
        cardId: this.currentCardId || link.cardId,
        storedId: this._lastStoredId || link.storedId,
        at: Date.now(),
      });
      document.getElementById("tab-cardgen")?.click();
      this.showNotification(`✓ ${link.name} has the new portrait. The old one is in 🕰️ History.`, "success", 6000);
    } catch (error) {
      console.error("Playground → card portrait failed:", error);
      this.showNotification(`Could not save it to ${link.name}: ${error.message}`, "error", 6000);
    } finally {
      this._pgSavingToCard = false;
      if (btn) btn.disabled = false;
      this._syncPlaygroundPortraitLink();
    }
  },

});
