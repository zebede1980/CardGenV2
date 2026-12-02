// Image Handling Methods — extends CharacterGeneratorApp prototype
Object.assign(CharacterGeneratorApp.prototype, {

  // Read the prompt guidance field (steering hint for AI prompt generation)
  _getGuidance() {
    return document.getElementById("prompt-guidance")?.value?.trim() || "";
  },

  // ── 🎨 Look row (✨ Prompt Builder, Character Gen host) ──
  // The active Look is stored as a JSON string (api.image.activeLook) plus the
  // dropdown id it came from (api.image.activeLookId); see prompt-look.js.
  renderCharacterLookRow() {
    const nameEl = document.getElementById("character-look-name");
    const sumEl = document.getElementById("character-look-summary");
    const clearBtn = document.getElementById("character-look-clear-btn");
    const editBtn = document.getElementById("character-look-edit-btn");
    if (!nameEl || !window.PromptLook) return;
    const look = window.apiHandler?.getActiveLook?.();
    if (look) {
      const n = window.PromptLook.countPicks(look);
      nameEl.textContent = `🎨 Look: ${look.name || "Custom look"}`;
      sumEl.textContent = `${window.PromptLook.summary(look)}${n ? ` · ${n} choice${n === 1 ? "" : "s"}` : ""} · replaces Style Preset & Mood`;
      if (clearBtn) clearBtn.style.display = "";
      if (editBtn) editBtn.textContent = "✨ Edit";
    } else {
      nameEl.textContent = "🎨 Look: none";
      sumEl.textContent = "Using the Style Preset and Mood. ✨ Build steers the look in detail.";
      if (clearBtn) clearBtn.style.display = "none";
      if (editBtn) editBtn.textContent = "✨ Build";
    }
  },

  openCharacterPromptBuilder() {
    if (!this.currentCharacter?.description) {
      this.showNotification("Generate or load a character first — the card is what the picture is of", "warning");
      return;
    }
    const refNotes = document.getElementById("reference-image-description")?.value?.trim();
    const description = refNotes
      ? `${this.currentCharacter.description}\n\nReference image details:\n${refNotes}`
      : this.currentCharacter.description;
    const look = window.apiHandler.getActiveLook();

    window.promptBuilder.open({
      host: "character",
      subject: {
        kind: "card",
        name: this.currentCharacter.name,
        description,
        cardType: this.currentCharacter.cardType || document.getElementById("card-type-select")?.value || "single",
        direction: this._getGuidance(),
      },
      look,
      lookId: look ? this.config.get("api.image.activeLookId") || "custom" : "",
      model: this.config.get("api.image.model") || firstImageModelWithCapability("generate", this.config) || "",
      shape: this.config.get("api.image.aspectRatio") || "1:1",
      onUse: ({ prompt, takes, look: usedLook, lookId, subject, generate }) => this._applyCharacterBuild({ prompt, takes, look: usedLook, lookId, subject, generate }),
    });
  },

  _applyCharacterBuild({ prompt, takes, look, lookId, subject, generate }) {
    this.config.set("api.image.activeLook", look ? JSON.stringify(look) : "");
    this.config.set("api.image.activeLookId", look ? lookId || "custom" : "");
    this.renderCharacterLookRow();

    const guidance = document.getElementById("prompt-guidance");
    if (guidance && subject && typeof subject.direction === "string") guidance.value = subject.direction.slice(0, 200);

    const textarea = document.getElementById("custom-image-prompt");
    if (textarea) {
      textarea.value = prompt;
      textarea.closest("details")?.setAttribute("open", "");
      window.updatePromptCharCount?.();
    }
    if (this.currentCharacter) this.currentCharacter.imagePrompt = prompt;
    const editor = document.getElementById("image-prompt-editor");
    if (editor) editor.style.display = "block";

    if (generate && takes?.length) this._generateCharacterTakes(takes);
    else if (generate) this.handleRegenerateImage();
    else this.showNotification("Prompt ready in ✏️ Final Prompt Preview — Generate when you're happy", "success");
  },

  // 🖼️ Generate all from the Prompt Builder's takes: one portrait per take,
  // side by side in the same pick-one modal as Gen 4, with Keep current first.
  // Picking one makes it the card's image and puts its prompt in the Final
  // Prompt; the others go to history, as with Gen 4.
  async _generateCharacterTakes(takes) {
    if (!this.config.get("api.image.baseUrl") || !this.config.get("api.image.apiKey")) {
      this.showNotification("Please configure image API settings first", "warning");
      return;
    }
    const model = this.config.get("api.image.model") || firstImageModelWithCapability("generate", this.config);
    if (!model) {
      this.showNotification("No active image model selected", "warning");
      return;
    }
    const character = this.currentCharacter;
    const cardType = character?.cardType || document.getElementById("card-type-select")?.value || "single";

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    const loadingText = loading?.querySelector("p");
    if (modalTitle) modalTitle.innerHTML = "🖼️ Drawing your takes";
    if (loadingText) loadingText.textContent = `Drawing ${takes.length} takes with ${model}… this might take a minute.`;
    grid.innerHTML = "";
    if (loading) loading.style.display = "block";

    const results = await Promise.all(takes.map(async (take, index) => {
      try {
        const imageUrl = await window.apiHandler.generateImage(character.description, character.name, take.prompt, model, cardType);
        let displayUrl = imageUrl;
        if (imageUrl && !imageUrl.startsWith("blob:") && !imageUrl.startsWith("data:")) {
          const response = await (window.authFetch || fetch)(`/api/proxy-image?url=${encodeURIComponent(imageUrl)}`);
          if (response.ok) displayUrl = URL.createObjectURL(await response.blob());
        }
        return { url: displayUrl, prompt: take.prompt, model, label: take.label, index };
      } catch (err) {
        console.error(`Take "${take.label}" failed:`, err);
        return { error: err.message, label: take.label, index };
      }
    }));
    if (loading) loading.style.display = "none";

    const valid = results.filter(r => r.url);
    const failed = results.filter(r => r.error);
    if (!valid.length) {
      this.closeImageOptionsModal();
      this.showNotification(`None of the takes could be drawn: ${failed[0]?.error || "unknown error"}`, "error");
      return;
    }

    this._pendingCandidateUrls = valid.map(r => r.url);
    if (modalTitle) modalTitle.innerHTML = "🖼️ Choose a take";
    this._insertCurrentImageCard(grid, this._pendingCandidateUrls);
    valid.forEach((res) => {
      const wrapper = document.createElement("div");
      wrapper.style.cssText = "cursor:pointer;border:2px solid transparent;border-radius:0.5rem;overflow:hidden;transition:border-color 0.2s;background-color:var(--surface-color);";
      wrapper.onmouseenter = () => (wrapper.style.border = "2px solid var(--accent)");
      wrapper.onmouseleave = () => (wrapper.style.border = "2px solid transparent");
      wrapper.onclick = () => this.selectImageOption(res.url, res.prompt, res.model, valid);
      wrapper.innerHTML = `
        <img src="${res.url}" style="width:100%;height:auto;display:block;" alt="${escapeHtml(res.label)}">
        <div style="padding:0.5rem;text-align:center;font-size:0.8rem;color:var(--text-secondary);background:rgba(0,0,0,0.1);border-top:1px solid var(--border);font-family:monospace;">${escapeHtml(res.label)} · ${escapeHtml(res.model)}</div>
      `;
      grid.appendChild(wrapper);
    });
    this._makeImageGalleryable(grid, valid.map(r => ({ url: r.url, prompt: r.prompt, model: r.model, label: r.label })));
    this.openImageOptionsModal();
    if (failed.length) {
      this.showNotification(`${valid.length} of ${takes.length} takes drawn — "${failed[0].label}" failed: ${failed[0].error}`, "warning");
    } else {
      this.showNotification(`${valid.length} takes drawn — tap the one you want`, "success");
    }
  },

  clearCharacterLook() {
    this.config.set("api.image.activeLook", "");
    this.config.set("api.image.activeLookId", "");
    this.renderCharacterLookRow();
    this.showNotification("Look cleared — back to the Style Preset and Mood", "info");
  },

  // Fetches any image URL (blob:, data:, or remote http(s)) and returns it as
  // a base64 data: URL. Remote http(s) URLs are routed through
  // /api/proxy-image (same as every other remote-result fetch in the app,
  // e.g. Playground's Edit/Combine tabs) — fetching them directly fails with
  // a CORS error on hosts that don't send Access-Control-Allow-Origin, like
  // nano-gpt's Cloudflare R2 result URLs.
  async _urlToDataUrl(url) {
    if (url.startsWith("data:")) return url;
    const fetchUrl = url.startsWith("blob:") ? url : `/api/proxy-image?url=${encodeURIComponent(url)}`;
    const resp = await (window.authFetch || fetch)(fetchUrl);
    const blob = await resp.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result);
      reader.onerror = () => reject(new Error("Failed to convert the result image to a data URL"));
      reader.readAsDataURL(blob);
    });
  },

  async generateImage(skipSave = false) {
    const imageContainer = document.getElementById("image-content");

    const customPromptTextarea = document.getElementById("custom-image-prompt");
    const customPrompt = customPromptTextarea?.value?.trim();
    const guidance = document.getElementById("prompt-guidance")?.value?.trim() || "";
    const referenceImageDescription = document
      .getElementById("reference-image-description")
      ?.value?.trim();

    window.updatePromptCharCount();

    if (this.currentImageUrl) {
      console.log("📥 Archiving previous image URL:", this.currentImageUrl);
      this._archiveCurrentImage();
    }

    const imageDescriptionInput = referenceImageDescription
      ? `${this.currentCharacter.description}\n\nReference image details:\n${referenceImageDescription}`
      : this.currentCharacter.description;
    const effectivePrompt = customPrompt || null;
    const cardType = this.currentCharacter?.cardType || document.getElementById("card-type-select")?.value || "single";

    const imageResult = await this.imageGenerator.generateAndDisplayImage(
      imageDescriptionInput,
      this.currentCharacter.name,
      imageContainer,
      effectivePrompt,
      cardType,
      guidance,
    );

    this.currentImageUrl = imageResult.url || imageResult;

    if (
      !customPrompt &&
      customPromptTextarea &&
      window.apiHandler.lastGeneratedImagePrompt
    ) {
      customPromptTextarea.value = window.apiHandler.lastGeneratedImagePrompt;
    }

    if (!skipSave) {
      await this.saveCardToLibrary();
      await this.refreshLibraryViews();
    }
  },

  _setActiveImageModel(model) {
    if (!model) return;
    this.config.set("api.image.model", model);
    const activeImageModelSelect = document.getElementById("active-image-model");
    if (activeImageModelSelect) activeImageModelSelect.value = model;
  },

  /**
   * The portrait step of creating a new character, shared by Generate,
   * Generate 4 and Inspire Me. Uses the first model marked 🪄 Generate. If that
   * is a local ComfyUI model and the attempt fails (usually because the PC is
   * off), it tries once more with the hosted fallback from Settings. The retry
   * reuses the prompt already written, so the text model isn't asked twice.
   */
  async generateNewCharacterImage({ resetStyle = true } = {}) {
    // A card run on the proxy drew (or tried to draw) the portrait already:
    // show its result rather than paying for a second one (card-runs.js).
    const served = this._serverPortrait;
    if (served) {
      this._serverPortrait = null;
      if (served.status !== "done") throw new Error(served.error || "The server could not draw the portrait");
      await this._adoptServerPortrait(served.historyId);
      return;
    }

    // A text-to-image job, so the first 🪄 model rather than the first model
    // in the list, which could be image-to-image and have no source to work from.
    const preferred = firstImageModelWithCapability("generate", this.config);
    this._setActiveImageModel(preferred);
    if (resetStyle) {
      this.config.set("api.image.style", "realistic");
      const styleSelect = document.getElementById("image-style");
      if (styleSelect) styleSelect.value = "realistic";
      // Mood resets with the style, so a mood picked for one card doesn't
      // quietly carry into every new one.
      this.config.set("api.image.mood", "");
      const moodSelect = document.getElementById("image-mood");
      if (moodSelect) moodSelect.value = "";
    }
    // A Look outlives the card it was set for and replaces the Style Preset,
    // so say when one is shaping a new character's portrait.
    const activeLook = window.apiHandler?.getActiveLook?.();
    if (activeLook) {
      this.showStreamMessage(`🎨 Using Look: ${activeLook.name || "Custom look"} (clear it under Image → 🎨 Look to go back to the Style Preset)\n`);
    }
    if (window.apiHandler) window.apiHandler.lastGeneratedImagePrompt = null;

    try {
      await this.generateImage(true);
    } catch (error) {
      const fallback = this.config.get("api.image.localFallbackModel");
      const stopped = window.apiHandler?.userStopRequested || error.message?.includes("Generation stopped by user");
      if (!isLocalImageModel(preferred) || !fallback || isLocalImageModel(fallback) || stopped) throw error;

      console.warn(`[image] ${preferred} failed, falling back to ${fallback}:`, error.message);
      this.showStreamMessage(`🖥️ Local GPU unavailable — using ${fallback} instead...\n`);
      const prompt = window.apiHandler?.lastGeneratedImagePrompt;
      const customPromptTextarea = document.getElementById("custom-image-prompt");
      if (prompt && customPromptTextarea && !customPromptTextarea.value.trim()) {
        customPromptTextarea.value = prompt;
      }
      this._setActiveImageModel(fallback);
      await this.generateImage(true);
    }
  },

  async handleRegenerateImage() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    const imageApiBase = this.config.get("api.image.baseUrl");
    const imageApiKey = this.config.get("api.image.apiKey");

    if (!imageApiBase || !imageApiKey) {
      this.showNotification(
        "Please configure image API settings first",
        "warning",
      );
      return;
    }

    const promptEditor = document.getElementById("image-prompt-editor");
    const customPromptTextarea = document.getElementById("custom-image-prompt");

    const refDescForPrompt = document
      .getElementById("reference-image-description")
      ?.value?.trim();
    const descriptionForPrompt = refDescForPrompt
      ? `${this.currentCharacter.description}\n\nReference image details:\n${refDescForPrompt}`
      : this.currentCharacter.description;
    const cardType = this.currentCharacter?.cardType || document.getElementById("card-type-select")?.value || "single";

    if (promptEditor && customPromptTextarea) {
      if (!customPromptTextarea.value.trim()) {
        try {
          this.showNotification("Generating image prompt...", "info");
          const defaultPrompt = await window.apiHandler.generateImagePrompt(
            descriptionForPrompt,
            this.currentCharacter.name,
            cardType,
            this._getGuidance(),
          );
          customPromptTextarea.value = defaultPrompt;
          if (this.currentCharacter) this.currentCharacter.imagePrompt = defaultPrompt;
          window.updatePromptCharCount();
        } catch (error) {
          console.error("Failed to generate image prompt:", error);
          const fallbackPrompt = window.apiHandler.buildDirectImagePrompt(
            descriptionForPrompt,
            this.currentCharacter.name,
          );
          customPromptTextarea.value = fallbackPrompt;
          if (this.currentCharacter) this.currentCharacter.imagePrompt = fallbackPrompt;
          window.updatePromptCharCount();
        }
      }
      promptEditor.style.display = "block";
    }

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "🖼️ Review Generated Image";

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");

    const loadingText = loading.querySelector("p");
    if (loadingText)
      loadingText.textContent = "Generating image... this might take a minute.";

    // Archive current image now so it's captured regardless of what the user picks
    if (this.currentImageUrl) {
      this._archiveCurrentImage();
    }

    grid.innerHTML = "";
    loading.style.display = "block";

    try {
      const customPrompt = customPromptTextarea?.value?.trim();
      const referenceImageDescription = document
        .getElementById("reference-image-description")
        ?.value?.trim();

      const imageDescriptionInput = referenceImageDescription
        ? `${this.currentCharacter.description}\n\nReference image details:\n${referenceImageDescription}`
        : this.currentCharacter.description;

      const effectivePrompt = customPrompt || null;

      const model = this.config.get("api.image.model") || "";

      const imageUrl = await window.apiHandler.generateImage(
        imageDescriptionInput,
        this.currentCharacter.name,
        effectivePrompt,
        model,
        cardType,
        undefined,
        this._getGuidance(),
      );

      let displayUrl = imageUrl;
      if (
        imageUrl &&
        !imageUrl.startsWith("blob:") &&
        !imageUrl.startsWith("data:")
      ) {
        const proxyUrl = `/api/proxy-image?url=${encodeURIComponent(imageUrl)}`;
        const response = await (window.authFetch || fetch)(proxyUrl);
        if (response.ok) {
          const blob = await response.blob();
          displayUrl = URL.createObjectURL(blob);
        }
      }

      loading.style.display = "none";

      // Show current image first so user can compare
      this._insertCurrentImageCard(grid, [displayUrl]);
      if (this.currentImageUrl) {
        const mt = document.querySelector("#image-options-modal .modal-title");
        if (mt) mt.innerHTML = "🖼️ Compare & Choose";
      }

      const wrapper = document.createElement("div");
      wrapper.style.cursor = "pointer";
      wrapper.style.border = "2px solid transparent";
      wrapper.style.borderRadius = "0.5rem";
      wrapper.style.overflow = "hidden";
      wrapper.style.transition = "border-color 0.2s";
      wrapper.style.backgroundColor = "var(--surface-color)";
      wrapper.style.width = "100%";

      wrapper.onmouseenter = () =>
        (wrapper.style.border = "2px solid var(--accent)");
      wrapper.onmouseleave = () =>
        (wrapper.style.border = "2px solid transparent");

      const finalPrompt =
        customPromptTextarea?.value?.trim() ||
        window.apiHandler.lastGeneratedImagePrompt;
      wrapper.onclick = () =>
        this.selectImageOption(displayUrl, finalPrompt, model, [
          { url: displayUrl },
        ]);

      wrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--accent);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">NEW</div>
        <img src="${displayUrl}" style="width: 100%; height: auto; display: block;" alt="Generated Image">
        <div style="padding: 1rem; text-align: center; background: rgba(0,0,0,0.1); border-top: 1px solid var(--border);">
            <button class="btn-primary" style="width: 100%;">Use New Image</button>
        </div>
      `;
      wrapper.style.position = "relative";
      grid.appendChild(wrapper);

      // Wire gallery trigger
      const galleryImages = [{ url: displayUrl, prompt: finalPrompt || "", model: model || "", label: "New" }];
      this._makeImageGalleryable(grid, galleryImages);

      this.openImageOptionsModal();
      this.showNotification(`Image generated! Compare and choose.`, "success");
    } catch (error) {
      console.error("Image regeneration error:", error);
      loading.style.display = "none";
      this.closeImageOptionsModal();
      this.showNotification(
        `Image regeneration failed: ${error.message}`,
        "error",
      );
    }
  },


  async handleGenerateFourPrompts() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    const imageApiBase = this.config.get("api.image.baseUrl");
    const imageApiKey = this.config.get("api.image.apiKey");

    if (!imageApiBase || !imageApiKey) {
      this.showNotification("Please configure image API settings first", "warning");
      return;
    }

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "🖼️ Choose Styles for Variations";

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    const loadingText = loading.querySelector("p");
    if (loadingText) loadingText.textContent = "Generating style variations... this might take a minute.";

    loading.style.display = "none";

    // Grab options from main dropdown or fallback
    const mainStyleSelect = document.getElementById("image-style");
    let styleOptionsHtml = '';
    if (mainStyleSelect) {
      styleOptionsHtml = mainStyleSelect.innerHTML;
    } else {
      const styles = ["", "realistic", "anime", "hand-drawn-anime", "painted-anime", "grunge-anime", "waifu", "comic", "cinematic", "fantasy", "cyberpunk", "3d-render", "watercolor", "pixel", "oil-painting", "concept-art", "sci-fi"];
      styleOptionsHtml = styles.map(s => `<option value="${s}">${s === "" ? 'Default / None' : s}</option>`).join('');
    }

    const mainMoodSelect = document.getElementById("image-mood");
    let moodOptionsHtml = '';
    if (mainMoodSelect) {
      moodOptionsHtml = mainMoodSelect.innerHTML;
    } else {
      const moods = ["", "bright-cheerful", "dark-gothic", "somber-melancholic", "romantic-soft", "energetic-dynamic", "mysterious-eerie", "sexy-seductive", "epic-heroic", "dreamy-ethereal", "gritty-cinematic"];
      moodOptionsHtml = moods.map(s => `<option value="${s}">${s === "" ? 'Default / None' : s}</option>`).join('');
    }

    grid.innerHTML = `
      <div style="grid-column: 1 / -1; display: flex; flex-direction: column; gap: 1.5rem; padding: 1.5rem; background: var(--surface-color); border-radius: 0.5rem; border: 1px solid var(--border);">
        <p style="margin: 0; color: var(--text-primary); font-weight: 500;">Select up to 4 styles and moods for your image variations:</p>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem;">
          <div style="display: flex; gap: 0.5rem;">
            <select id="style-choice-0" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              ${styleOptionsHtml}
            </select>
            <select id="mood-choice-0" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              ${moodOptionsHtml}
            </select>
          </div>
          <div style="display: flex; gap: 0.5rem;">
            <select id="style-choice-1" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              <option value="SKIP">-- Skip --</option>
              ${styleOptionsHtml}
            </select>
            <select id="mood-choice-1" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              ${moodOptionsHtml}
            </select>
          </div>
          <div style="display: flex; gap: 0.5rem;">
            <select id="style-choice-2" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              <option value="SKIP">-- Skip --</option>
              ${styleOptionsHtml}
            </select>
            <select id="mood-choice-2" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              ${moodOptionsHtml}
            </select>
          </div>
          <div style="display: flex; gap: 0.5rem;">
            <select id="style-choice-3" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              <option value="SKIP">-- Skip --</option>
              ${styleOptionsHtml}
            </select>
            <select id="mood-choice-3" class="content-box" style="flex: 1; padding: 0.5rem; color: var(--text-primary); background-color: var(--bg-color); border: 1px solid var(--border); border-radius: 0.25rem;">
              ${moodOptionsHtml}
            </select>
          </div>
        </div>
        <button id="start-generate-styles-btn" class="btn-primary" style="align-self: flex-start; padding: 0.5rem 2rem;">Generate Images</button>
      </div>
    `;

    // Initialize defaults
    const currentStyle = this.config.get("api.image.style");
    if (currentStyle !== undefined) {
      const firstSelect = document.getElementById("style-choice-0");
      if (firstSelect) firstSelect.value = currentStyle;
    }
    
    const currentMood = this.config.get("api.image.mood");
    if (currentMood !== undefined) {
      const firstMoodSelect = document.getElementById("mood-choice-0");
      if (firstMoodSelect) firstMoodSelect.value = currentMood;
    }

    // Set 1,2,3 to SKIP explicitly
    [1, 2, 3].forEach(i => {
        const sel = document.getElementById(`style-choice-${i}`);
        if (sel) sel.value = "SKIP";
    });

    const startBtn = document.getElementById("start-generate-styles-btn");
    startBtn.onclick = async () => {
      const selectedVariations = [0, 1, 2, 3]
        .map(i => ({
          style: document.getElementById(`style-choice-${i}`)?.value,
          mood: document.getElementById(`mood-choice-${i}`)?.value
        }))
        .filter(v => v.style !== undefined && v.style !== "SKIP");

      if (selectedVariations.length === 0) {
        this.showNotification("Please select at least one style.", "warning");
        return;
      }

      // Start Generation
      grid.innerHTML = "";
      loading.style.display = "block";
      if (modalTitle) modalTitle.innerHTML = "🖼️ Choose an Image Option";

      const model = this.config.get("api.image.model") || firstImageModelWithCapability("generate", this.config);
      if (!model) {
        loading.style.display = "none";
        this.showNotification("No active image model selected", "warning");
        return;
      }

      try {
        const cardType = this.currentCharacter?.cardType || document.getElementById("card-type-select")?.value || "single";
        
        // Find if they selected the same style+mood multiple times to ensure we push for more variety
        const variationCounts = {};
        selectedVariations.forEach(v => {
          const key = `${v.style}-${v.mood}`;
          variationCounts[key] = (variationCounts[key] || 0) + 1;
        });

        // If the user already has a generated/typed prompt in the textarea, use it as guidance
        // so the LLM uses it as the core idea but rewrites it in the selected style
        const customPromptTextarea = document.getElementById("custom-image-prompt");
        const existingPrompt = customPromptTextarea?.value?.trim();

        const promises = selectedVariations.map(async (variation, index) => {
          const style = variation.style;
          const mood = variation.mood;
          const countKey = `${style}-${mood}`;
          
          try {
            let specificGuidance = this._getGuidance() || "";
            if (existingPrompt) {
              specificGuidance = `Base the image heavily on this idea: "${existingPrompt}"\n\n` + specificGuidance;
            }
            
            // If they selected the same variation multiple times, we need to force the LLM to give us variety
            if (variationCounts[countKey] > 1) {
                const variationHint = `This is variation ${index + 1}. Ensure the composition, pose, camera angle, or framing is distinctly unique compared to other variations.`;
                specificGuidance = specificGuidance ? `${specificGuidance}\n\n${variationHint}` : variationHint;
            }

            // 1. Generate a unique prompt for this specific style and variation
            const generatedPrompt = await window.apiHandler.generateImagePrompt(
              this.currentCharacter.description,
              this.currentCharacter.name,
              cardType,
              specificGuidance,
              style,
              mood
            );

            // 2. Generate the image using this unique prompt
            const imageUrl = await window.apiHandler.generateImage(
              this.currentCharacter.description,
              this.currentCharacter.name,
              generatedPrompt,
              model,
              cardType,
              style
            );

            let displayUrl = imageUrl;
            if (imageUrl && !imageUrl.startsWith("blob:") && !imageUrl.startsWith("data:")) {
              const proxyUrl = `/api/proxy-image?url=${encodeURIComponent(imageUrl)}`;
              const response = await (window.authFetch || fetch)(proxyUrl);
              if (response.ok) {
                const blob = await response.blob();
                displayUrl = URL.createObjectURL(blob);
              }
            }
            let label = style === "" ? "Default" : style;
            if (mood !== "") label += ` / ${mood}`;
            return { url: displayUrl, prompt: generatedPrompt, model, label, index, styleUsed: style, moodUsed: mood };
          } catch (err) {
            console.error(`Variation "${style}" (mood: ${mood}) failed:`, err);
            return null;
          }
        });

        const results = await Promise.all(promises);
        loading.style.display = "none";

        const validResults = results.filter((r) => r !== null);
        if (validResults.length === 0) throw new Error("All image generations failed.");

        // Track all pending candidates
        const newBlobUrls4p = validResults.map(r => r.url);
        this._pendingCandidateUrls = newBlobUrls4p;

        if (modalTitle) modalTitle.innerHTML = "🖼️ Choose an Image Variation";

        // Prepend current image for comparison
        this._insertCurrentImageCard(grid, newBlobUrls4p);

        validResults.forEach((res) => {
          const wrapper = document.createElement("div");
          wrapper.style.cursor = "pointer";
          wrapper.style.border = "2px solid transparent";
          wrapper.style.borderRadius = "0.5rem";
          wrapper.style.overflow = "hidden";
          wrapper.style.transition = "border-color 0.2s";
          wrapper.style.backgroundColor = "var(--surface-color)";
          wrapper.onmouseenter = () => (wrapper.style.border = "2px solid var(--accent)");
          wrapper.onmouseleave = () => (wrapper.style.border = "2px solid transparent");
          
          wrapper.onclick = () => {
            const styleSelect = document.getElementById("image-style");
            if (styleSelect) styleSelect.value = res.styleUsed;
            const moodSelect = document.getElementById("image-mood");
            if (moodSelect) moodSelect.value = res.moodUsed;
            
            if (styleSelect || moodSelect) this.saveAPISettings(); // from CharacterGeneratorApp
            this.selectImageOption(res.url, res.prompt, res.model, validResults);
          };
          
          wrapper.innerHTML = `
            <img src="${res.url}" style="width:100%;height:auto;display:block;" alt="${res.label}">
            <div style="padding:0.5rem;text-align:center;font-size:0.8rem;color:var(--text-secondary);background:rgba(0,0,0,0.1);border-top:1px solid var(--border);font-family:monospace;">${res.label} · ${res.model}</div>
          `;
          grid.appendChild(wrapper);
        });

        // Wire gallery triggers
        const galleryImages4p = validResults.map(r => ({ url: r.url, prompt: r.prompt || "", model: r.model || "", label: r.label || `Option ${r.index + 1}` }));
        this._makeImageGalleryable(grid, galleryImages4p);

        this.openImageOptionsModal();
        this.showNotification(`Generated ${validResults.length} style variations!`, "success");
      } catch (error) {
        loading.style.display = "none";
        this.showNotification(`Failed to generate images: ${error.message}`, "error");
      }
    };
  },

  // ⚔️ Compare Models: the same character drawn by several models side by
  // side, so the user can pick a winner. Each model gets a prompt written to
  // its own Settings preferences (Prompt Length, Flux) — models that share
  // those preferences share one prompt, so where prompts can be equal the
  // comparison is between models rather than between prompts.
  async handleCompareModels() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    const candidates = getImageModelsWithCapability("generate", this.config);
    if (candidates.length < 2) {
      this.showNotification("Mark at least two models 🪄 Generate in ⚙️ Settings → Image API to compare them.", "warning", 6000);
      return;
    }

    // Last run's picks, else the local GPU models (free to run), else the first three.
    const saved = (this.config.get("api.image.compareModels") || []).filter(m => candidates.includes(m));
    const local = candidates.filter(m => m.startsWith("local/"));
    const preselected = new Set(saved.length >= 2 ? saved : local.length >= 2 ? local : candidates.slice(0, 3));
    const MAX_MODELS = 4;
    const modelSettings = this.config.get("api.image.modelSettings") || {};
    const lengthPrefOf = (model) => modelSettings[model]?.promptLengthPref || "detailed";

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "⚔️ Compare Models";
    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    loading.style.display = "none";
    grid.innerHTML = "";

    const panel = document.createElement("div");
    panel.style.cssText = "grid-column:1 / -1;display:flex;flex-direction:column;gap:1rem;padding:1.5rem;background:var(--surface-color);border-radius:0.5rem;border:1px solid var(--border);";
    panel.innerHTML = `
      <p style="margin:0;color:var(--text-primary);font-weight:500;">Pick up to ${MAX_MODELS} models to draw this character:</p>
      <div class="compare-models-list" style="display:flex;flex-direction:column;gap:0.4rem;max-height:40vh;overflow-y:auto;"></div>
      <p style="margin:0;font-size:0.8rem;color:var(--text-secondary);">Each model's prompt follows its Prompt Length in ⚙️ Settings → Image API. An edited prompt in the prompt box is used as the starting point.</p>
      <button class="btn-primary compare-models-start" style="align-self:flex-start;padding:0.5rem 2rem;">Generate</button>
    `;
    const list = panel.querySelector(".compare-models-list");
    candidates.forEach(model => {
      const row = document.createElement("label");
      row.style.cssText = "display:flex;align-items:center;gap:0.6rem;cursor:pointer;color:var(--text-primary);";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = model;
      cb.checked = preselected.has(model);
      const name = document.createElement("span");
      name.style.cssText = "font-family:monospace;overflow-wrap:anywhere;";
      name.textContent = model;
      const pref = document.createElement("span");
      pref.style.cssText = "font-size:0.75rem;color:var(--text-secondary);white-space:nowrap;";
      pref.textContent = `${lengthPrefOf(model)} prompt`;
      row.append(cb, name, pref);
      list.appendChild(row);
    });
    grid.appendChild(panel);

    panel.querySelector(".compare-models-start").onclick = () => {
      const chosen = [...list.querySelectorAll("input:checked")].map(cb => cb.value);
      if (chosen.length < 2) {
        this.showNotification("Pick at least two models to compare.", "warning");
        return;
      }
      if (chosen.length > MAX_MODELS) {
        this.showNotification(`Pick at most ${MAX_MODELS} models.`, "warning");
        return;
      }
      this.config.set("api.image.compareModels", chosen);
      this._runModelComparison(chosen);
    };
  },

  async _runModelComparison(models) {
    const character = this.currentCharacter;
    const modal = document.getElementById("image-options-modal");
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    const grid = document.getElementById("image-options-grid");
    if (modalTitle) modalTitle.innerHTML = "⚔️ Compare Models — click the winner";
    grid.innerHTML = "";
    // Side by side even on a phone — comparing means seeing them together;
    // 🔍 opens any one full size. closeImageOptionsModal puts the columns back.
    if (!grid.dataset.defaultColumns) grid.dataset.defaultColumns = grid.style.gridTemplateColumns;
    grid.style.gridTemplateColumns = "repeat(auto-fit, minmax(min(120px, 100%), 1fr))";

    const cardType = character.cardType || document.getElementById("card-type-select")?.value || "single";
    const referenceImageDescription = document.getElementById("reference-image-description")?.value?.trim();
    const description = referenceImageDescription
      ? `${character.description}\n\nReference image details:\n${referenceImageDescription}`
      : character.description;
    const guidance = this._getGuidance();
    const basePrompt = document.getElementById("custom-image-prompt")?.value?.trim() || "";
    const modelSettings = this.config.get("api.image.modelSettings") || {};

    // Results that have landed, shared by reference with the keep-current card
    // and _pendingCandidateUrls, so closing the modal or keeping the current
    // image archives whatever has finished so far.
    const landedUrls = [];
    const landed = [];
    this._pendingCandidateUrls = landedUrls;

    const cards = new Map(models.map(model => {
      const card = document.createElement("div");
      card.style.cssText = "border:2px solid transparent;border-radius:0.5rem;overflow:hidden;transition:border-color 0.2s;background:var(--surface-color);position:relative;display:flex;flex-direction:column;";
      card.innerHTML = `
        <div class="compare-body" style="min-height:12rem;display:flex;align-items:center;justify-content:center;padding:1rem;text-align:center;color:var(--text-secondary);font-size:0.85rem;">⏳ Writing prompt…</div>
        <div class="compare-label" style="padding:0.5rem;text-align:center;font-size:0.8rem;color:var(--text-secondary);background:rgba(0,0,0,0.1);border-top:1px solid var(--border);font-family:monospace;overflow-wrap:anywhere;"></div>
      `;
      card.querySelector(".compare-label").textContent = model;
      grid.appendChild(card);
      return [model, card];
    }));
    this._insertCurrentImageCard(grid, landedUrls);

    // A result only goes into the grid while this comparison is still the one
    // on screen; once the user has picked, kept, closed, or moved on, it goes
    // to the card's history instead (or is dropped if the card has changed).
    const isLive = (card) => this._pendingCandidateUrls === landedUrls && card.isConnected && modal?.classList.contains("show");
    const archiveLate = (url) => {
      if (this._pendingCandidateUrls === landedUrls) this._pendingCandidateUrls = null;
      if (this.currentCharacter !== character) return;
      this._addToHistory(url);
      this.saveCardToLibrary().then(() => this.refreshLibraryViews()).catch(e => console.warn("Saving a late comparison image to history failed:", e));
    };
    const setStatus = (model, text) => {
      const body = cards.get(model)?.querySelector(".compare-body");
      if (body) body.textContent = text;
    };

    // One prompt per distinct set of prompt preferences.
    const groupKey = (model) => `${modelSettings[model]?.promptLengthPref || "detailed"}|${modelSettings[model]?.isFlux ? 1 : 0}`;
    const groups = new Map();
    models.forEach(model => {
      const key = groupKey(model);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(model);
    });
    const prompts = new Map();
    await Promise.all([...groups.values()].map(async (groupModels) => {
      const [first] = groupModels;
      const isShort = (modelSettings[first]?.promptLengthPref || "detailed") === "short";
      let prompt = null;
      try {
        if (basePrompt) {
          prompt = isShort ? await window.apiHandler.truncateImagePrompt(basePrompt) : basePrompt;
        } else {
          prompt = await window.apiHandler.generateImagePrompt(description, character.name, cardType, guidance, undefined, undefined, first);
        }
      } catch (err) {
        console.error(`Compare Models: prompt for ${groupModels.join(", ")} failed:`, err);
        groupModels.forEach(model => setStatus(model, `❌ Prompt failed: ${err.message}`));
      }
      groupModels.forEach(model => prompts.set(model, prompt));
    }));

    // Every image request goes out together: a single local GPU queues them
    // anyway, and they all clear its health check before the first model load
    // starts stalling it.
    await Promise.all(models.map(async (model) => {
      const prompt = prompts.get(model);
      const card = cards.get(model);
      // Closed or replaced while the prompts were being written: don't spend a
      // generation nobody is waiting for.
      if (!prompt || !isLive(card)) return;
      setStatus(model, "🎨 Generating…");
      try {
        const imageUrl = await window.apiHandler.generateImage(description, character.name, prompt, model, cardType, undefined, guidance);
        const url = await this._fetchAsDisplayUrl(imageUrl);
        if (!isLive(card)) {
          archiveLate(url);
          return;
        }
        const result = { url, prompt, model, label: model };
        landed.push(result);
        landedUrls.push(url);

        card.style.cursor = "pointer";
        card.onmouseenter = () => (card.style.border = "2px solid var(--accent)");
        card.onmouseleave = () => (card.style.border = "2px solid transparent");
        card.onclick = () => this.selectImageOption(url, prompt, model, landed);
        const body = card.querySelector(".compare-body");
        body.style.cssText = "";
        body.innerHTML = "";
        const img = document.createElement("img");
        img.src = url;
        img.alt = model;
        img.style.cssText = "width:100%;height:auto;display:block;";
        body.appendChild(img);
        card.querySelector(".compare-label").textContent = `${model} · ${groupKey(model).split("|")[0]} prompt (${prompt.length} chars)`;

        const zoomBtn = document.createElement("button");
        zoomBtn.className = "gallery-zoom-trigger";
        zoomBtn.innerHTML = "🔍";
        zoomBtn.title = "View in gallery";
        zoomBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.openGallery(landed, landed.indexOf(result));
        });
        card.appendChild(zoomBtn);
      } catch (err) {
        console.error(`Compare Models: ${model} failed:`, err);
        if (isLive(card)) setStatus(model, `❌ ${err.message}`);
      }
    }));

    if (this._pendingCandidateUrls === landedUrls && modal?.classList.contains("show")) {
      if (landed.length === 0) {
        if (modalTitle) modalTitle.innerHTML = "⚔️ Compare Models — every model failed";
        this.showNotification("Every model failed — see each card for why.", "error", 6000);
      } else {
        this.showNotification(`${landed.length} of ${models.length} models finished — click the winner.`, "success");
      }
    }
  },

  // A generated image as something the browser can show without a remote
  // round-trip: remote URLs are fetched through the proxy into a blob URL.
  async _fetchAsDisplayUrl(imageUrl) {
    if (!imageUrl || imageUrl.startsWith("blob:") || imageUrl.startsWith("data:")) return imageUrl;
    const response = await (window.authFetch || fetch)(`/api/proxy-image?url=${encodeURIComponent(imageUrl)}`);
    if (!response.ok) return imageUrl;
    return URL.createObjectURL(await response.blob());
  },

  async handleForgeImage() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    const forgeEnabled = this.config.get("api.image.localForge.enabled");
    const forgeUrl = this.config.get("api.image.localForge.url") || "http://127.0.0.1:7860";

    if (!forgeEnabled) {
      this.showNotification(
        "Local Forge is not enabled. Go to ⚙️ Settings → Image API Settings → Local WebUI Forge and toggle it on.",
        "warning",
        6000,
      );
      return;
    }

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = `🔧 Local Forge`;

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    const loadingText = loading.querySelector("p");
    if (loadingText) loadingText.textContent = `Generating locally via Forge (${forgeUrl})… this may take a minute.`;

    grid.innerHTML = "";
    loading.style.display = "block";

    try {
      // Reuse the existing prompt if one is in the textarea, otherwise generate via text API
      const customPromptTextarea = document.getElementById("custom-image-prompt");
      let imagePrompt = customPromptTextarea?.value?.trim();
      const cardType = this.currentCharacter?.cardType || document.getElementById("card-type-select")?.value || "single";
      if (!imagePrompt) {
        this.showNotification("Building image prompt…", "info");
        try {
          imagePrompt = await window.apiHandler.generateImagePrompt(
            this.currentCharacter.description,
            this.currentCharacter.name,
            cardType,
            this._getGuidance(),
          );
          if (customPromptTextarea) {
            customPromptTextarea.value = imagePrompt;
            if (this.currentCharacter) this.currentCharacter.imagePrompt = imagePrompt;
            window.updatePromptCharCount();
          }
        } catch (e) {
          imagePrompt = window.apiHandler.buildDirectImagePrompt(
            this.currentCharacter.description,
            this.currentCharacter.name,
          );
        }
      }

      const blobUrl = await window.apiHandler.generateForgeImage(imagePrompt);

      loading.style.display = "none";

      // Archive to history immediately — don't rely on the modal being
      // closed later to sweep it up via _pendingCandidateUrls. If the user
      // closed this modal while Forge was generating (or never revisits
      // it), the image must still land in history rather than being lost.
      // (Removed again in selectImageOption if the user picks it as current.)
      this._addToHistory(blobUrl);

      // Track pending candidate
      this._pendingCandidateUrls = [blobUrl];

      // Show current image for comparison if one exists
      this._insertCurrentImageCard(grid, [blobUrl]);
      if (this.currentImageUrl) {
        const mt = document.querySelector("#image-options-modal .modal-title");
        if (mt) mt.innerHTML = `🔧 Compare & Choose — Local Forge`;
      }

      const wrapper = document.createElement("div");
      wrapper.style.cssText = "cursor:pointer;border:2px solid transparent;border-radius:0.5rem;overflow:hidden;transition:border-color 0.2s;background:var(--surface-color);width:100%;position:relative;";
      wrapper.onmouseenter = () => (wrapper.style.border = "2px solid var(--accent)");
      wrapper.onmouseleave = () => (wrapper.style.border = "2px solid transparent");
      wrapper.onclick = () => this.selectImageOption(blobUrl, imagePrompt, `local-forge`, [{ url: blobUrl }]);

      wrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--accent);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">NEW</div>
        <img src="${blobUrl}" style="width: 100%; height: auto; display: block;" alt="Forge generated image">
        <div style="padding: 1rem; text-align: center; background: rgba(0,0,0,0.1); border-top: 1px solid var(--border);">
          <button class="btn-primary" style="width: 100%;">Use This Image</button>
          <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.4rem;">🔧 Local Forge · ${forgeUrl}</div>
        </div>
      `;
      grid.appendChild(wrapper);

      // Wire gallery trigger
      this._makeImageGalleryable(grid, [{ url: blobUrl, prompt: imagePrompt || "", model: "local-forge", label: "Local Forge" }]);

      this.openImageOptionsModal();
      this.showNotification("Local Forge image generated! Compare and choose.", "success");
    } catch (error) {
      console.error("Forge image error:", error);
      loading.style.display = "none";
      this.closeImageOptionsModal();
      this.showNotification(`🔧 Forge failed: ${error.message}`, "error");
    }
  },

  // Sends the current portrait + a plain-language instruction to an
  // image-to-image model (e.g. flux-2-pro-image-to-image, flux-kontext),
  // aiming to keep the character consistent while changing pose/outfit/style.
  async handleEditImage() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }
    if (!this.currentImageUrl) {
      this.showNotification("Please generate or upload an image first", "warning");
      return;
    }

    const instructionEl = document.getElementById("image-edit-instruction");
    const instruction = instructionEl?.value?.trim();
    if (!instruction) {
      this.showNotification("Describe what you want to change first", "warning");
      instructionEl?.focus();
      return;
    }

    const imageApiBase = this.config.get("api.image.baseUrl");
    const imageApiKey = this.config.get("api.image.apiKey");
    if (!imageApiBase || !imageApiKey) {
      this.showNotification("Please configure image API settings first", "warning");
      return;
    }
    const editModel = this.config.get("api.image.editModel") || "flux-2-pro-image-to-image";

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "✨ Edit Image";

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    const loadingText = loading.querySelector("p");
    if (loadingText) loadingText.textContent = `Editing image with ${editModel}… this may take a minute.`;

    grid.innerHTML = "";
    loading.style.display = "block";

    try {
      const sourceBlob = await this.imageGenerator.convertToBlob(this.currentImageUrl);
      const imageBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("Failed to read current image"));
        reader.readAsDataURL(sourceBlob);
      });

      const resultUrl = await window.apiHandler.editImage({ imageBase64, instruction, model: editModel });

      // Convert remote result to a blob URL via proxy for CORS-safe display
      let blobUrl = resultUrl;
      if (!resultUrl.startsWith("blob:") && !resultUrl.startsWith("data:")) {
        const proxyUrl = `/api/proxy-image?url=${encodeURIComponent(resultUrl)}`;
        const response = await (window.authFetch || fetch)(proxyUrl);
        if (response.ok) blobUrl = URL.createObjectURL(await response.blob());
      }

      loading.style.display = "none";

      this._insertCurrentImageCard(grid, [blobUrl]);
      if (this.currentImageUrl) {
        const mt = document.querySelector("#image-options-modal .modal-title");
        if (mt) mt.innerHTML = "✨ Compare & Choose — Edited Image";
      }

      const wrapper = document.createElement("div");
      wrapper.style.cssText = "cursor:pointer;border:2px solid transparent;border-radius:0.5rem;overflow:hidden;transition:border-color 0.2s;background:var(--surface-color);width:100%;position:relative;";
      wrapper.onmouseenter = () => (wrapper.style.border = "2px solid var(--accent)");
      wrapper.onmouseleave = () => (wrapper.style.border = "2px solid transparent");
      // Deliberately not using the shared selectImageOption() here: it overwrites
      // the "custom-image-prompt" textarea (the full character image prompt)
      // with whatever's passed as the prompt, and switches api.image.model to
      // match — both wrong for an edit model, which isn't meant to become the
      // default text-to-image model or replace the card's real image prompt.
      wrapper.onclick = async () => {
        this._pendingCandidateUrls = null;
        this.closeImageOptionsModal();
        if (this.currentImageUrl && this.currentImageUrl !== blobUrl) {
          this._archiveCurrentImage();
        }
        this.currentImageUrl = blobUrl;
        const imageContainer = document.getElementById("image-content");
        if (imageContainer) {
          imageContainer.innerHTML = window.imageGenerator.formatImageForDisplay(blobUrl);
        }
        this.showNotification("Edited image selected and saved to card!", "success");
        await this.saveCardToLibrary();
        await this.refreshLibraryViews();
      };

      wrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--accent);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">NEW</div>
        <img src="${blobUrl}" style="width: 100%; height: auto; display: block;" alt="Edited image">
        <div style="padding: 1rem; text-align: center; background: rgba(0,0,0,0.1); border-top: 1px solid var(--border);">
          <button class="btn-primary" style="width: 100%;">Use This Image</button>
          <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.4rem;">✨ ${editModel}</div>
        </div>
      `;
      grid.appendChild(wrapper);

      this._makeImageGalleryable(grid, [{ url: blobUrl, prompt: instruction, model: editModel, label: "Edited" }]);

      this.openImageOptionsModal();
      this.showNotification("Image edited! Compare and choose.", "success");
    } catch (error) {
      console.error("Image edit error:", error);
      loading.style.display = "none";
      this.closeImageOptionsModal();
      this.showNotification(`✨ Edit failed: ${error.message}`, "error", 6000);
    }
  },

  // Same image-to-image editing as handleEditImage(), but for the pre-card
  // reference image (this.referenceImageDataUrl) instead of a card's portrait.
  // Kept as its own function rather than a target-branch of handleEditImage()
  // because the "current vs edited" compare step there leans on card-coupled
  // helpers (_insertCurrentImageCard's history archiving, saveCardToLibrary)
  // that don't apply — there's no card yet. Builds its own lightweight
  // current/new comparison instead, and re-describes the image on accept
  // (same as the crop/in-fill reference paths).
  async handleEditReferenceImage() {
    if (!this.referenceImageDataUrl) {
      this.showNotification("Upload or paste a reference image first", "warning");
      return;
    }

    const instructionEl = document.getElementById("reference-image-edit-instruction");
    const instruction = instructionEl?.value?.trim();
    if (!instruction) {
      this.showNotification("Describe what you want to change first", "warning");
      instructionEl?.focus();
      return;
    }

    const imageApiBase = this.config.get("api.image.baseUrl");
    const imageApiKey = this.config.get("api.image.apiKey");
    if (!imageApiBase || !imageApiKey) {
      this.showNotification("Please configure image API settings first", "warning");
      return;
    }
    const editModel = this.config.get("api.image.editModel") || "flux-2-pro-image-to-image";

    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "✨ Edit Reference Image";

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    const loadingText = loading.querySelector("p");
    if (loadingText) loadingText.textContent = `Editing image with ${editModel}… this may take a minute.`;

    grid.innerHTML = "";
    loading.style.display = "block";

    try {
      // Reference image is already a data: URL — no blob conversion needed.
      const imageBase64 = this.referenceImageDataUrl;
      const originalUrl = this.referenceImageDataUrl;

      // An edit of the reference image is not a portrait of the card on
      // screen, so it must not be saved as one if this page goes away.
      this._noImageLanding = true;
      let resultUrl;
      try {
        resultUrl = await window.apiHandler.editImage({ imageBase64, instruction, model: editModel });
      } finally {
        this._noImageLanding = false;
      }

      let blobUrl = resultUrl;
      if (!resultUrl.startsWith("blob:") && !resultUrl.startsWith("data:")) {
        const proxyUrl = `/api/proxy-image?url=${encodeURIComponent(resultUrl)}`;
        const response = await (window.authFetch || fetch)(proxyUrl);
        if (response.ok) blobUrl = URL.createObjectURL(await response.blob());
      }

      loading.style.display = "none";

      // "Current" card — keep the original reference image as-is.
      const currentWrapper = document.createElement("div");
      currentWrapper.style.cssText = "cursor:pointer;border:2px solid var(--success);border-radius:0.5rem;overflow:hidden;transition:box-shadow 0.2s;background:var(--surface-color);position:relative;";
      currentWrapper.onmouseenter = () => { currentWrapper.style.boxShadow = "0 0 0 4px rgba(31,157,102,0.22)"; };
      currentWrapper.onmouseleave = () => { currentWrapper.style.boxShadow = ""; };
      currentWrapper.onclick = () => {
        this.closeImageOptionsModal();
        this.showNotification("Keeping original reference image.", "info");
      };
      currentWrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--success);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">CURRENT</div>
        <img src="${originalUrl}" style="width:100%;height:auto;display:block;" alt="Current reference image">
        <div style="padding:0.75rem;text-align:center;background:rgba(31,157,102,0.08);border-top:1px solid var(--border);">
          <button class="btn-outline" style="width:100%;border-color:var(--success);color:var(--success);">✓ Keep This</button>
        </div>
      `;
      grid.appendChild(currentWrapper);

      const mt = document.querySelector("#image-options-modal .modal-title");
      if (mt) mt.innerHTML = "✨ Compare & Choose — Edited Reference Image";

      // "New" card — the edited result.
      const newWrapper = document.createElement("div");
      newWrapper.style.cssText = "cursor:pointer;border:2px solid transparent;border-radius:0.5rem;overflow:hidden;transition:border-color 0.2s;background:var(--surface-color);width:100%;position:relative;";
      newWrapper.onmouseenter = () => (newWrapper.style.border = "2px solid var(--accent)");
      newWrapper.onmouseleave = () => (newWrapper.style.border = "2px solid transparent");
      newWrapper.onclick = async () => {
        this.closeImageOptionsModal();

        // Result needs to be a real data: URL (not blob:/remote) so it can be
        // re-sent to the vision model for re-description.
        let dataUrl = blobUrl;
        if (!dataUrl.startsWith("data:")) {
          const resp = await (window.authFetch || fetch)(blobUrl);
          const blob = await resp.blob();
          dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(new Error("Failed to convert edited image to a data URL"));
            reader.readAsDataURL(blob);
          });
        }

        this.referenceImageDataUrl = dataUrl;
        if (typeof this.updateReferenceImagePreview === "function") {
          this.updateReferenceImagePreview(dataUrl);
        }
        if (typeof this.updateCropButtonVisibility === "function") this.updateCropButtonVisibility();

        this.showNotification("Reference image updated. Re-describing…", "success");

        if (typeof this.apiHandler?.describeReferenceImage === "function") {
          try {
            const descriptionField = document.getElementById("reference-image-description");
            const hint = descriptionField?.value?.trim() || "";
            const imageDescription = await this.apiHandler.describeReferenceImage(dataUrl, hint);
            if (descriptionField) descriptionField.value = imageDescription;
            this.showNotification("Reference image description updated", "success");
          } catch (descErr) {
            console.error("Re-describe after edit failed:", descErr);
            this.showNotification(`Could not re-describe image: ${descErr.message}`, "warning");
          }
        }
      };
      newWrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--accent);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">NEW</div>
        <img src="${blobUrl}" style="width: 100%; height: auto; display: block;" alt="Edited reference image">
        <div style="padding: 1rem; text-align: center; background: rgba(0,0,0,0.1); border-top: 1px solid var(--border);">
          <button class="btn-primary" style="width: 100%;">Use This Image</button>
          <div style="font-size: 0.75rem; color: var(--text-secondary); margin-top: 0.4rem;">✨ ${editModel}</div>
        </div>
      `;
      grid.appendChild(newWrapper);

      this._makeImageGalleryable(grid, [{ url: blobUrl, prompt: instruction, model: editModel, label: "Edited" }], 'reference');

      this.openImageOptionsModal();
      this.showNotification("Image edited! Compare and choose.", "success");
    } catch (error) {
      console.error("Reference image edit error:", error);
      loading.style.display = "none";
      this.closeImageOptionsModal();
      this.showNotification(`✨ Edit failed: ${error.message}`, "error", 6000);
    }
  },

  // Prepends a "Current Image" keep-card into the grid so the user can compare
  // newBlobUrls — URLs of the freshly generated candidate images
  _insertCurrentImageCard(grid, newBlobUrls = []) {
    if (!this.currentImageUrl) return;
    const currentUrl = this.currentImageUrl;

    const wrapper = document.createElement("div");
    wrapper.style.cssText = "cursor:pointer;border:2px solid var(--success);border-radius:0.5rem;overflow:hidden;transition:box-shadow 0.2s;background:var(--surface-color);position:relative;";
    wrapper.onmouseenter = () => { wrapper.style.boxShadow = "0 0 0 4px rgba(31,157,102,0.22)"; };
    wrapper.onmouseleave = () => { wrapper.style.boxShadow = ""; };
    wrapper.onclick = async () => {
      // Clear pending tracker since we are handling them now
      this._pendingCandidateUrls = null;

      // Archive the newly generated candidate images rather than discarding them
      if (Array.isArray(newBlobUrls)) {
        newBlobUrls.forEach(url => {
          if (url && url !== currentUrl) this._addToHistory(url);
        });
      }
      this.closeImageOptionsModal();
      this.showNotification("Keeping current image. New image(s) archived in history.", "info");

      await this.saveCardToLibrary();
      await this.refreshLibraryViews();
    };
    wrapper.innerHTML = `
      <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--success);color:#fff;font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;letter-spacing:0.04em;">CURRENT</div>
      <img src="${currentUrl}" style="width:100%;height:auto;display:block;" alt="Current image">
      <div style="padding:0.75rem;text-align:center;background:rgba(31,157,102,0.08);border-top:1px solid var(--border);">
        <button class="btn-outline" style="width:100%;border-color:var(--success);color:var(--success);">✓ Keep This</button>
      </div>
    `;
    grid.insertBefore(wrapper, grid.firstChild);
  },

  openImageOptionsModal() {
    const modal = document.getElementById("image-options-modal");
    if (modal) {
      modal.classList.add("show");
      document.body.style.overflow = "hidden";
    }
  },

  closeImageOptionsModal() {
    const modal = document.getElementById("image-options-modal");
    if (modal) {
      modal.classList.remove("show");
      document.body.style.overflow = "";
    }
    const grid = document.getElementById("image-options-grid");
    if (grid?.dataset.defaultColumns) grid.style.gridTemplateColumns = grid.dataset.defaultColumns;

    // If candidate images were generated and modal closed without selection,
    // archive them to history so nothing is lost!
    if (this._pendingCandidateUrls && Array.isArray(this._pendingCandidateUrls) && this._pendingCandidateUrls.length > 0) {
      const candidates = [...this._pendingCandidateUrls];
      this._pendingCandidateUrls = null;
      let addedAny = false;
      candidates.forEach(url => {
        if (url && url !== this.currentImageUrl) {
          this._addToHistory(url);
          addedAny = true;
        }
      });
      if (addedAny) {
        this.saveCardToLibrary().then(() => this.refreshLibraryViews()).catch(e => console.warn("Auto-save history on modal close failed:", e));
      }
    }
  },

  async selectImageOption(selectedUrl, selectedPrompt, selectedModel, allResults) {
    this._pendingCandidateUrls = null;
    this.closeImageOptionsModal();

    // The chosen image may already be in history (e.g. Local Forge archives
    // its candidate eagerly so it's never lost) — it's about to become the
    // current image, so it shouldn't also show up as a history entry.
    if (this.imageHistoryUrls) {
      const idx = this.imageHistoryUrls.indexOf(selectedUrl);
      if (idx !== -1) {
        this.imageHistoryUrls.splice(idx, 1);
        this.updateImageHistoryButton();
      }
    }

    // Archive the image being replaced
    if (this.currentImageUrl && this.currentImageUrl !== selectedUrl) {
      this._archiveCurrentImage();
    }

    this.currentImageUrl = selectedUrl;

    // Archive all other generated images that weren't chosen
    if (Array.isArray(allResults)) {
      allResults.forEach((res) => {
        const u = (res && typeof res === "object") ? res.url : res;
        if (u && u !== selectedUrl) {
          this._addToHistory(u);
        }
      });
    }

    const imageContainer = document.getElementById("image-content");
    if (imageContainer) {
      imageContainer.innerHTML =
        window.imageGenerator.formatImageForDisplay(selectedUrl);
    }

    const customPromptTextarea = document.getElementById("custom-image-prompt");
    if (customPromptTextarea) {
      customPromptTextarea.value = selectedPrompt;
      window.updatePromptCharCount();
    }

    const activeImageModelSelect = document.getElementById("active-image-model");
    if (activeImageModelSelect) {
      activeImageModelSelect.value = selectedModel;
      this.config.set("api.image.model", selectedModel);
    }

    this.showNotification("Image selected and saved to card!", "success");

    await this.saveCardToLibrary();
    await this.refreshLibraryViews();
  },

  async handleRegeneratePrompt() {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    const customPromptTextarea = document.getElementById("custom-image-prompt");
    const promptEditor = document.getElementById("image-prompt-editor");
    const regeneratePromptBtn = document.getElementById("draft-prompt-btn");

    if (!customPromptTextarea || !promptEditor) {
      this.showNotification("Prompt editor not found", "error");
      return;
    }

    if (regeneratePromptBtn) {
      regeneratePromptBtn.disabled = true;
      regeneratePromptBtn.textContent = "⏳...";
    }

    try {
      this.showNotification("Regenerating image prompt...", "info");
      const newPrompt = await window.apiHandler.generateImagePrompt(
        this.currentCharacter.description,
        this.currentCharacter.name,
        this.currentCharacter.cardType || document.getElementById("card-type-select")?.value || "single",
        this._getGuidance(),
      );
      customPromptTextarea.value = newPrompt;
      if (this.currentCharacter) this.currentCharacter.imagePrompt = newPrompt;
      window.updatePromptCharCount();
      this.showNotification("Image prompt regenerated!", "success");
    } catch (error) {
      console.error("Failed to regenerate image prompt:", error);
      const fallbackPrompt = window.apiHandler.buildDirectImagePrompt(
        this.currentCharacter.description,
        this.currentCharacter.name,
      );
      customPromptTextarea.value = fallbackPrompt;
      if (this.currentCharacter) this.currentCharacter.imagePrompt = fallbackPrompt;
      window.updatePromptCharCount();
      this.showNotification("Using fallback prompt generation", "warning");
    } finally {
      if (regeneratePromptBtn) {
        regeneratePromptBtn.disabled = false;
        regeneratePromptBtn.textContent = "📝 Draft Prompt";
      }
    }

    promptEditor.style.display = "block";
  },

  async handleImageUpload(event) {
    const file = event.target.files[0];
    if (!file) return;
    try {
      await this.applyImageFileToCharacter(file);
    } finally {
      event.target.value = "";
    }
  },

  // Shared by the file-input Upload flow (handleImageUpload) and the
  // "📋 Paste" modal (initPasteImageModal) — applies a File as the
  // character's current image, archiving whatever was there before.
  async applyImageFileToCharacter(file) {
    if (!file) return;

    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    try {
      if (!file.type.startsWith("image/")) {
        throw new Error("Please select an image file");
      }

      if (this.currentImageUrl) {
        this._archiveCurrentImage();
      }

      this.currentImageUrl = URL.createObjectURL(file);

      const imageContainer = document.getElementById("image-content");
      imageContainer.innerHTML = `
        <div class="image-container">
          <img src="${this.currentImageUrl}" alt="${this.currentCharacter.name}" class="generated-image">
        </div>
      `;

      this.showNotification("Image uploaded successfully!", "success");
      await this.saveCardToLibrary();
      await this.refreshLibraryViews();
    } catch (error) {
      console.error("Image upload error:", error);
      this.showNotification(`Image upload failed: ${error.message}`, "error");
    }
  },

  async handleWebImageImport(imageUrl) {
    if (!this.currentCharacter) {
      this.showNotification("Please generate a character first", "warning");
      return;
    }

    try {
      this.showNotification("Importing image...", "info");
      
      if (this.currentImageUrl) {
        this._archiveCurrentImage();
      }

      // Proxy the image request to bypass CORS
      const response = await window.authFetch(`/api/proxy-image?url=${encodeURIComponent(imageUrl)}`);
      
      if (!response.ok) {
        throw new Error("Failed to fetch image");
      }
      
      const blob = await response.blob();
      this.currentImageUrl = URL.createObjectURL(blob);

      const imageContainer = document.getElementById("image-content");
      imageContainer.innerHTML = `
        <div class="image-container">
          <img src="${this.currentImageUrl}" alt="${this.currentCharacter.name}" class="generated-image">
        </div>
      `;

      this.showNotification("Image imported successfully!", "success");
      await this.saveCardToLibrary();
      await this.refreshLibraryViews();
    } catch (error) {
      console.error("Image import error:", error);
      this.showNotification(`Image import failed: ${error.message}`, "error");
    }
  },

  async handleReferenceImageUpload(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    await this.processReferenceImageFile(file);
    if (event.target) event.target.value = "";
  },

  // Pulls an image File out of a paste event, trying clipboardData.files
  // first and falling back to .items (some browsers/paste sources only
  // populate one or the other).
  _extractPastedImageFile(event) {
    if (!event.clipboardData) return null;
    if (event.clipboardData.files && event.clipboardData.files.length) {
      const f = event.clipboardData.files[0];
      if (f.type && f.type.startsWith("image/")) return f;
    }
    if (event.clipboardData.items && event.clipboardData.items.length) {
      for (const item of event.clipboardData.items) {
        if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) return f;
        }
      }
    }
    return null;
  },

  // Safety net for the "paste zone" input fields (see #reference-paste-zone /
  // #playground-drop-zone in index.html) — on some WebKit versions a pasted
  // image can still leave stray text/content behind even with
  // event.preventDefault() called, since that only reliably suppresses the
  // *file* insertion, not always every side effect. Snaps each zone back to
  // its placeholder shortly after any paste, regardless of whether that
  // paste actually contained an image.
  _resetPasteZones() {
    document.querySelectorAll("[data-paste-zone-placeholder]").forEach(zone => {
      const placeholder = zone.dataset.pasteZonePlaceholder;
      if ("value" in zone) {
        if (zone.value !== placeholder) zone.value = placeholder;
      } else if (zone.textContent !== placeholder) {
        zone.textContent = placeholder;
      }
    });
  },

  // These are real <input> fields (not contenteditable divs) specifically so
  // this works: selecting all of a zone's placeholder text the moment it
  // gains focus makes iOS/Safari show its native Paste bubble immediately,
  // instead of the user having to manually long-press and drag selection
  // handles across a full sentence — that's what made pasting on iPad
  // genuinely awkward before.
  _initPasteZoneAutoSelect() {
    document.querySelectorAll("[data-paste-zone-placeholder]").forEach(zone => {
      if (typeof zone.select === "function") {
        zone.addEventListener("focus", () => zone.select());
      }
    });
  },

  async handleReferenceImagePaste(event) {
    setTimeout(() => this._resetPasteZones(), 0);
    const file = this._extractPastedImageFile(event);
    if (!file) return;

    event.preventDefault();
    event.stopPropagation();
    await this.processReferenceImageFile(file);
  },

  async processReferenceImageFile(file) {
    try {
      this.imageGenerator.validateImageFile(file);

      const dataUrl = await this.prepareReferenceImageForVision(file);
      await this.applyReferenceImageDataUrl(dataUrl);
    } catch (error) {
      console.error("Reference image handling failed:", error);
      this.showNotification(
        `Reference image analysis failed: ${error.message}`,
        "warning",
      );
    }
  },

  // Everything that happens to an image once it *is* the reference image:
  // preview, crop/edit affordances, and the vision pass that fills in the
  // description. Split out from processReferenceImageFile so an image that
  // never was a File can take the same path — the Playground library sends
  // saved images straight here (see sendPlaygroundImageToNewCharacter).
  async applyReferenceImageDataUrl(dataUrl) {
    this.referenceImageDataUrl = dataUrl;
    this.updateReferenceImagePreview(dataUrl);
    if (typeof this.updateCropButtonVisibility === "function") this.updateCropButtonVisibility();
    const editSection = document.getElementById("reference-image-edit-section");
    if (editSection) editSection.style.display = "block";

    const descriptionField = document.getElementById(
      "reference-image-description",
    );
    const hint = descriptionField?.value?.trim() || "";

    this.showNotification("Analyzing reference image...", "info");
    const imageDescription = await this.apiHandler.describeReferenceImage(
      dataUrl,
      hint,
    );
    if (descriptionField) {
      descriptionField.value = imageDescription;
    }
    this.showNotification("Reference image description generated", "success");
  },

  // Defaults suit the vision model, which gains nothing past 1024px. The
  // Playground passes larger values: its image is what gets edited and
  // enhanced, so detail lost here is lost for good.
  async prepareReferenceImageForVision(file, { maxSide = 1024, quality = 0.82 } = {}) {
    const sourceDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result);
      reader.onerror = () =>
        reject(new Error("Failed to read reference image file"));
      reader.readAsDataURL(file);
    });

    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Couldn't decode this image. The browser may not support its format; try JPEG, PNG or WebP"));
      image.src = sourceDataUrl;
    });

    const ratio = Math.min(maxSide / img.width, maxSide / img.height, 1);
    const targetWidth = Math.max(1, Math.round(img.width * ratio));
    const targetHeight = Math.max(1, Math.round(img.height * ratio));

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

    return canvas.toDataURL("image/jpeg", quality);
  },

  updateReferenceImagePreview(dataUrl) {
    const preview = document.getElementById("reference-image-preview");
    if (!preview) return;

    preview.style.display = "block";
    preview.innerHTML = `<img src="${dataUrl}" alt="Reference image" style="width: 100%; display: block;" />`;
  },

  async handleFetchImageModels() {
    const statusEl = document.getElementById("fetch-models-status");
    const container = document.getElementById("image-models-container");

    if (!statusEl || !container) return;

    statusEl.textContent = "Fetching...";
    statusEl.style.color = "var(--text-secondary)";

    try {
      this.config.loadFromForm();
      const models = await this.apiHandler.fetchModels("image");

      // Models the proxy runs on the owner's own GPU aren't in the provider's
      // list, so a fetch would otherwise drop them. Best-effort: a proxy
      // without a local GPU configured just returns none.
      try {
        const localRes = await (window.authFetch || fetch)("/api/image/local-models");
        if (localRes.ok) models.unshift(...((await localRes.json()).data || []));
      } catch (e) {
        console.warn("Couldn't list local GPU models:", e);
      }

      if (models && models.length > 0) {
        const currentSelected = new Set(
          this.config.get("api.image.models") || [],
        );

        // A fetch adds to the list, never removes from it. Models added by hand,
        // or ones the provider has stopped listing, stay at the top, still
        // ticked. Otherwise the next save drops them and prunes their marks.
        const fetchedIds = new Set(models.map((m) => m.id));
        const kept = [...currentSelected]
          .filter((id) => !fetchedIds.has(id))
          .map((id) => ({ id }));
        models.unshift(...kept);

        container.innerHTML = models
          .map((m) => renderImageModelRow(m.id, currentSelected.has(m.id), this.config, m))
          .join("");

        const searchInput = document.getElementById("image-model-search");
        if (searchInput) searchInput.style.display = "block";

        statusEl.textContent = `Found ${models.length} models`;
        statusEl.style.color = "var(--success)";
        this.refreshImageModelDropdowns();
      } else {
        // The container is left alone: its rows are the saved model list, and
        // replacing them with a message means the next save stores an empty one.
        statusEl.textContent = "No models found";
        statusEl.style.color = "var(--warning)";
      }
    } catch (error) {
      statusEl.textContent = `Failed to fetch: ${error.message}`;
      statusEl.style.color = "var(--error)";
    }
  },

  // Every dropdown whose contents depend on the model list or on the per-model
  // capability marks. Called after any change to either, so ticking "✨ Edit"
  // on a model in Settings puts it in the Playground's Edit list immediately
  // instead of on the next page load.
  refreshImageModelDropdowns() {
    this.updateActiveModelsDropdown();
    populateImageModelSelect(
      document.getElementById("image-edit-model"),
      "edit",
      "api.image.editModel",
      this.config,
    );
    populateLocalFallbackSelect(document.getElementById("image-local-fallback-model"), this.config);
    this._updatePlaygroundGenerateModelDropdown?.();
    this._updatePlaygroundEditModelDropdown?.();
    this._updatePlaygroundCombineModelDropdown?.();
    this._updatePlaygroundReimagineModelDropdown?.();
  },

  // The Character Generator's portrait model. Filtered to models marked
  // 🪄 Generate: this is a pure text-to-image call (api-image.js generateImage),
  // so an image-to-image model picked here doesn't fail — it quietly produces a
  // portrait that ignores half of what it was asked for. Falls back to listing
  // everything, flagged, when nothing is marked, same as every other dropdown.
  updateActiveModelsDropdown() {
    const select = document.getElementById("active-image-model");
    if (!select) return;

    const result = populateImageModelSelect(
      select,
      "generate",
      "api.image.model",
      this.config,
      { emptyOptionLabel: "Default Model" },
    );
    renderImageModelHint(
      document.getElementById("active-image-model-hint"),
      "generate",
      result,
      this.config,
    );
  },

  // ── History helpers ────────────────────────────────────────────────────────

  _clearImageHistory() {
    if (this.imageHistoryUrls && Array.isArray(this.imageHistoryUrls)) {
      this.imageHistoryUrls.forEach((url) => {
        if (url && typeof url === "string" && url.startsWith("blob:")) {
          try { URL.revokeObjectURL(url); } catch (_) {}
        }
      });
    }
    this.imageHistoryUrls = [];
    this._pendingCandidateUrls = null;
    this.updateImageHistoryButton();
  },

  _resetCharacterMediaState() {
    if (this.currentImageUrl && typeof this.currentImageUrl === "string" && this.currentImageUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(this.currentImageUrl); } catch (_) {}
    }
    this.currentImageUrl = null;
    this.currentCardId = null;
    this._lastStoredId = null;
    this._clearImageHistory();
  },

  // Single entry-point for adding a URL to the in-memory archive.
  // Deduplicates, enforces the 20-item cap, and refreshes the button.
  _addToHistory(url) {
    if (!url) return;
    if (!this.imageHistoryUrls) this.imageHistoryUrls = [];
    if (this.imageHistoryUrls.includes(url)) return; // already in history
    this.imageHistoryUrls.push(url);
    if (this.imageHistoryUrls.length > 20) {
      const oldest = this.imageHistoryUrls.shift();
      if (oldest && typeof oldest === "string" && oldest.startsWith("blob:")) {
        try { URL.revokeObjectURL(oldest); } catch (_) {}
      }
    }
    this.updateImageHistoryButton();
  },

  // Archive the current card image (called before replacing it with a new one).
  _archiveCurrentImage() {
    if (this.currentImageUrl) {
      this._addToHistory(this.currentImageUrl);
    }
  },

  updateImageHistoryButton() {
    const btn = document.getElementById("image-history-btn");
    if (btn) {
      const count = this.imageHistoryUrls ? this.imageHistoryUrls.length : 0;
      if (count > 0) {
        btn.style.display = "inline-flex";
        btn.style.alignItems = "center";
        btn.style.justifyContent = "center";
        btn.textContent = `🕰️ History (${count})`;
      } else {
        btn.style.display = "none";
      }
    }
    if (typeof this.updateCropButtonVisibility === "function") {
      this.updateCropButtonVisibility();
    }
  },

  showImageHistory() {
    if (!this.imageHistoryUrls || this.imageHistoryUrls.length === 0) {
      this.showNotification("No image history available for this card.", "info");
      return;
    }
    this.openImageOptionsModal();
    const modalTitle = document.querySelector("#image-options-modal .modal-title");
    if (modalTitle) modalTitle.innerHTML = "🕰️ Image History (Compare & Choose)";

    const grid = document.getElementById("image-options-grid");
    const loading = document.getElementById("image-options-loading");
    if (loading) loading.style.display = "none";
    grid.innerHTML = "";

    const validResults = this.imageHistoryUrls.map((url, i) => ({ url, label: `Archived Image ${i + 1}` }));

    // The Character Gallery is a saved-card feature (see isRealCard in
    // character-gallery-panel.js) — "h_" is the placeholder id used before a
    // card is actually saved, so Move to Gallery has nothing to add to yet.
    const canMoveToGallery = !!this.currentCardId && !String(this.currentCardId).startsWith("h_");

    this._insertCurrentImageCard(grid, []);

    validResults.forEach((res, index) => {
      const wrapper = document.createElement("div");
      wrapper.style.cursor = "pointer";
      wrapper.style.border = "2px solid transparent";
      wrapper.style.borderRadius = "0.5rem";
      wrapper.style.overflow = "hidden";
      wrapper.style.transition = "border-color 0.2s";
      wrapper.style.backgroundColor = "var(--surface-color)";
      wrapper.style.position = "relative";
      wrapper.onmouseenter = () => (wrapper.style.border = "2px solid var(--accent)");
      wrapper.onmouseleave = () => (wrapper.style.border = "2px solid transparent");
      wrapper.onclick = () => this.restoreImageFromHistory(res.url, index);

      wrapper.innerHTML = `
        <div style="position:absolute;top:0.5rem;left:0.5rem;background:var(--bg-color);color:var(--text-primary);font-size:0.7rem;font-weight:700;padding:0.2rem 0.55rem;border-radius:999px;z-index:1;border:1px solid var(--border);">ARCHIVE</div>
        <img src="${res.url}" style="width:100%;height:auto;display:block;" alt="${res.label}">
        <div style="padding:1rem;text-align:center;background:rgba(0,0,0,0.1);border-top:1px solid var(--border);display:flex;flex-direction:column;gap:0.5rem;">
          <button class="btn-primary" style="width:100%;">Restore Image</button>
          ${canMoveToGallery ? `<button type="button" class="btn-outline history-to-gallery-btn" style="width:100%;">🖼️ Move to Gallery</button>` : ""}
        </div>
      `;
      if (canMoveToGallery) {
        const galleryBtn = wrapper.querySelector(".history-to-gallery-btn");
        if (galleryBtn) {
          galleryBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            this.moveHistoryImageToGallery(res.url);
          });
        }
      }
      grid.appendChild(wrapper);
    });

    this._makeImageGalleryable(grid, validResults.map(r => ({ url: r.url, label: r.label })));
  },

  // Moves an archived image out of History and into the Character Gallery
  // (character-gallery-panel.js) instead of just discarding it once
  // something better gets restored over it. Looks the URL up by value
  // rather than trusting a captured array index, since the grid can be
  // re-rendered (e.g. by another Move to Gallery click) while this modal is
  // still open.
  async moveHistoryImageToGallery(url) {
    if (!this.currentCardId || !this.imageHistoryUrls) return;
    try {
      const dataUrl = await this._urlToDataUrl(url);
      await this.storage.addGalleryImage(this.currentCardId, dataUrl);

      const idx = this.imageHistoryUrls.indexOf(url);
      if (idx !== -1) this.imageHistoryUrls.splice(idx, 1);
      if (url.startsWith("blob:")) {
        try { URL.revokeObjectURL(url); } catch (_) {}
      }
      this.updateImageHistoryButton();
      if (typeof this._renderCharacterGalleryPanel === "function") await this._renderCharacterGalleryPanel();

      this.showNotification("Moved to gallery", "success");

      // Rebuild the open History modal to drop the now-moved card, or close
      // it outright once nothing is left to show.
      if (this.imageHistoryUrls.length > 0) {
        this.showImageHistory();
      } else {
        this.closeImageOptionsModal();
      }
    } catch (e) {
      console.error("Failed to move history image to gallery:", e);
      this.showNotification(`Failed to move image to gallery: ${e.message}`, "error");
    }
  },

  async restoreImageFromHistory(selectedUrl, historyIndex) {
    this.closeImageOptionsModal();

    // Swap: put current image back into history at the same slot, remove restored one
    if (!this.imageHistoryUrls) this.imageHistoryUrls = [];
    if (this.currentImageUrl) {
      this.imageHistoryUrls[historyIndex] = this.currentImageUrl;
    } else {
      this.imageHistoryUrls.splice(historyIndex, 1);
    }

    this.currentImageUrl = selectedUrl;

    const imageContainer = document.getElementById("image-content");
    if (imageContainer) {
      imageContainer.innerHTML = window.imageGenerator?.formatImageForDisplay 
        ? window.imageGenerator.formatImageForDisplay(selectedUrl)
        : `<div class="image-container"><img src="${selectedUrl}" alt="Restored Image" class="generated-image"></div>`;
    }

    this.showNotification("Image restored from history!", "success");
    this.updateImageHistoryButton();

    await this.saveCardToLibrary();
    await this.refreshLibraryViews();
  },

  async handleStyleImageFile(file) {
    try {
      const extractBtn = document.getElementById("extract-style-btn");
      if (extractBtn) extractBtn.textContent = "⏳...";

      this.imageGenerator.validateImageFile(file);
      const dataUrl = await this.prepareReferenceImageForVision(file);

      this.showNotification("Analyzing style from image...", "info");
      const styleDescription = await this.apiHandler.extractStyleFromImage(dataUrl);

      const customStyleInput = document.getElementById("custom-image-style-input");
      if (customStyleInput) {
          customStyleInput.value = styleDescription;
          this.saveAPISettings();
      }

      this.showNotification("Style extracted successfully!", "success");
    } catch (error) {
      console.error("Style extraction failed:", error);
      this.showNotification(`Style extraction failed: ${error.message}`, "error");
    } finally {
      const extractBtn = document.getElementById("extract-style-btn");
      if (extractBtn) extractBtn.textContent = "🖼️ Extract";
    }
  },

  // ═══ PASTE IMAGE MODAL ═══
  // Opened by the "📋 Paste" button — completely independent of the Upload button.
  initPasteImageModal() {
    const pasteBtn     = document.getElementById("paste-image-btn");
    const modal        = document.getElementById("paste-image-modal");
    const closeBtn     = document.getElementById("paste-modal-close-btn");
    const cancelBtn    = document.getElementById("paste-modal-cancel-btn");
    const submitBtn    = document.getElementById("paste-modal-submit-btn");
    const previewWrap  = document.getElementById("paste-modal-preview-wrap");
    const previewImg   = document.getElementById("paste-modal-preview-img");
    const fileInfo     = document.getElementById("paste-modal-file-info");
    const dropzone     = document.getElementById("paste-modal-dropzone");
    const clipboardBtn = document.getElementById("paste-modal-clipboard-btn");

    if (!modal || !pasteBtn) return;

    let pendingFile = null;
    const canReadClipboard = !!(navigator.clipboard && typeof navigator.clipboard.read === "function");
    if (clipboardBtn) clipboardBtn.style.display = canReadClipboard ? "" : "none";

    const openModal = () => {
      pendingFile = null;
      this._resetPasteZones();
      if (previewWrap) previewWrap.style.display = "none";
      if (dropzone) dropzone.style.display = "";
      if (submitBtn) submitBtn.disabled = true;
      if (previewImg) previewImg.src = "";
      modal.style.display = "flex";
      document.body.style.overflow = "hidden";
    };

    const closeModal = () => {
      modal.style.display = "none";
      document.body.style.overflow = "";
      pendingFile = null;
    };

    const showPreview = (file) => {
      if (!file || !file.type.startsWith("image/")) {
        this.showNotification("Please paste a valid image (PNG, JPG, WebP)", "warning");
        return;
      }
      pendingFile = file;
      if (previewImg)  previewImg.src = URL.createObjectURL(file);
      if (fileInfo)    fileInfo.textContent = `${file.name || "Clipboard Image"} (${(file.size / 1048576).toFixed(2)} MB)`;
      if (previewWrap) previewWrap.style.display = "flex";
      if (dropzone)    dropzone.style.display = "none";
      if (submitBtn)   submitBtn.disabled = false;
    };

    // clipboard.read() must be called straight from the tap (no await before
    // it) or Safari refuses it as not user-initiated.
    if (clipboardBtn) {
      clipboardBtn.addEventListener("click", async () => {
        let items;
        try {
          items = await navigator.clipboard.read();
        } catch (error) {
          // NotAllowedError: the user dismissed iOS's Paste bubble or refused permission.
          if (error?.name !== "NotAllowedError") console.warn("Clipboard read failed:", error);
          this.showNotification(error?.name === "NotAllowedError"
            ? "Paste wasn't allowed. Tap 📋 again and choose Paste, or press and hold the box below."
            : "Couldn't read the clipboard. Press and hold the box below, then Paste.", "warning", 6000);
          return;
        }
        for (const item of items || []) {
          const type = (item.types || []).find((t) => t.startsWith("image/"));
          if (!type) continue;
          try {
            const blob = await item.getType(type);
            showPreview(new File([blob], `clipboard.${type.split("/")[1] || "png"}`, { type }));
          } catch (error) {
            console.warn("Clipboard image read failed:", error);
            this.showNotification("Couldn't read that picture. Press and hold the box below, then Paste.", "warning", 6000);
          }
          return;
        }
        this.showNotification("There's no picture on the clipboard. Copy one first (press and hold it, then Copy).", "warning", 6000);
      });
    }

    pasteBtn.addEventListener("click", openModal);
    if (closeBtn)  closeBtn.addEventListener("click", closeModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

    if (submitBtn) {
      submitBtn.addEventListener("click", async () => {
        if (!pendingFile) return;
        const file = pendingFile;
        closeModal();
        await this.applyImageFileToCharacter(file);
      });
    }

    // Capture phase (unlike every other paste zone on the page, which is
    // now scoped to its own field via a plain bubble-phase listener) because
    // this modal has no dedicated input to focus — its dropzone is a plain
    // div, so the paste can land on document/body. Capture + preventDefault
    // + stopImmediatePropagation guarantees this fires first and nothing
    // else (e.g. handleReferenceImagePaste) also receives it while open.
    // The long-press box (#paste-modal-zone) is a paste zone too; this
    // listener stops the event before the zone's own reset could run, so it
    // snaps the box back itself.
    document.addEventListener("paste", (e) => {
      if (modal.style.display !== "flex") return;
      setTimeout(() => this._resetPasteZones(), 0);
      const file = this._extractPastedImageFile(e);
      if (!file) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      showPreview(file);
    }, { capture: true });

    // Escape to close
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && modal.style.display === "flex") closeModal();
    });
  },

});
